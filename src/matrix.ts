/**
 * Outbound Matrix notifications: one thread per spoken turn in a dedicated room.
 *
 * The proxy answers one spoken command across several HTTP requests — a decision that
 * emits a tool call, then Home Assistant's follow-up carrying the tool result — so a flat
 * room feed reads as unrelated fragments. The first request's utterance becomes the thread
 * root; every later trace of the same turn (a follow-up round, a confirmation, a send
 * result, an ignored remark) lands as a reply inside that thread.
 *
 * Sending is fire-and-forget relative to `/v1/chat/completions`: `notifyTrace` only
 * snapshots the trace into a bounded queue and schedules a short debounced drain. Synapse
 * being down, slow, or holding a bad token can never delay or fail a voice turn — the worst
 * outcome is a dropped notification and a rate-limited log line.
 *
 * Thread roots persist to `data/matrix-threads.json` with a temp-file rename so a restart
 * or a delayed follow-up still resolves the thread that was started before it. The map is
 * bounded by age and count.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig, type Config } from './config.js';
import type { TraceEntry } from './types.js';

/** A resolved Matrix bot+room pair, read from config or the shared channel registry. */
export interface MatrixChannel {
  homeserver: string;
  roomId: string;
  accessToken: string;
}

/** Shared channel registry row, as written by the notification bridges. */
interface ChannelFileRow {
  room_id?: unknown;
  access_token?: unknown;
  homeserver?: unknown;
}

interface ThreadRecord {
  roomId: string;
  rootEventId: string;
  createdAt: number;
}

interface LatestTrace {
  entry: TraceEntry;
  ancestors: TraceEntry[];
  revision: number;
}

interface MessageDraft {
  body: string;
  html: string;
}

interface RenderedLine {
  label?: string;
  value: string;
  code?: boolean;
}

const MAX_FIELD_LENGTH = 4000;
const MAX_QUEUE = 200;
const MAX_THREADS = 1000;
const THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SENT_RECORDS = 2000;
const MAX_UPDATES_PER_MESSAGE = 4;
const DEBOUNCE_MS = 400;
const SEND_TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 3;
const OUTAGE_COOLDOWN_MS = 30_000;
const LOG_THROTTLE_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const HOMESERVER_DEFAULT = 'http://synapse:8008';

const SECRET_VALUE_PATTERN =
  /(bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:access_)?token[=:]\s*["']?[A-Za-z0-9._~+/=-]{8,}|(?:api[-_]?key|password|secret)[=:]\s*["']?[^\s"']{4,}|syt_[A-Za-z0-9_=-]{6,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gi;

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

let directoryOverride: string | null = null;
let fetchImpl: typeof fetch = defaultFetch;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

const threads = new Map<string, ThreadRecord>();
const sent = new Map<string, { hash: string; count: number }>();
let stateLoaded = false;

const latest = new Map<string, LatestTrace>();
const queue: string[] = [];
const queued = new Set<string>();
let drainTimer: NodeJS.Timeout | null = null;
let activeDrain: Promise<void> | null = null;
let revisionCounter = 0;
let outageUntil = 0;
let lastError = '';
let lastErrorLogAt = 0;
let suppressedErrors = 0;

const delay = (ms: number): Promise<void> =>
  new Promise((resolveDelay) => {
    // Not unref'd on purpose: a send mid-backoff must keep its retry timer alive.
    setTimeout(resolveDelay, ms);
  });

function stateFilePath(): string {
  return resolve(directoryOverride ?? process.env.DATA_DIR ?? 'data', 'matrix-threads.json');
}

/** Settings a test (or a reconfigure) needs to point the notifier somewhere harmless. */
export function configureMatrix(
  options: { directory?: string | null; fetch?: typeof fetch; retryDelayMs?: number } = {},
): void {
  if ('directory' in options) {
    directoryOverride = options.directory ?? null;
    stateLoaded = false;
    threads.clear();
    sent.clear();
  }
  if ('fetch' in options) fetchImpl = options.fetch ?? defaultFetch;
  if (options.retryDelayMs !== undefined) retryDelayMs = options.retryDelayMs;
  if (drainTimer) {
    clearTimeout(drainTimer);
    drainTimer = null;
  }
  latest.clear();
  queue.length = 0;
  queued.clear();
  outageUntil = 0;
  lastError = '';
  lastErrorLogAt = 0;
  suppressedErrors = 0;
}

/**
 * Resolve the bot/room pair to post to.
 *
 * Direct config fields win over the shared channel registry: an operator who pastes a room
 * and token into the dashboard (or env) gets exactly that pair, while a container that
 * mounts the registry can keep the token out of its own config entirely.
 */
export function resolveMatrixChannel(config: Config): MatrixChannel | null {
  const matrix = config.matrix;
  if (!matrix) return null;
  const homeserver = (matrix.homeserver || HOMESERVER_DEFAULT).trim().replace(/\/+$/, '');
  const roomId = (matrix.roomId ?? '').trim();
  const accessToken = (matrix.accessToken ?? '').trim();
  if (roomId && accessToken) return { homeserver, roomId, accessToken };
  const channelsFile = (matrix.channelsFile ?? '').trim();
  const channelKey = (matrix.channelKey ?? '').trim();
  if (!channelsFile || !channelKey) return null;
  try {
    const parsed = JSON.parse(readFileSync(channelsFile, 'utf8')) as Record<string, unknown>;
    const row = parsed ? parsed[channelKey] : undefined;
    if (!row || typeof row !== 'object') return null;
    const channel = row as ChannelFileRow;
    const fileRoom = typeof channel.room_id === 'string' ? channel.room_id.trim() : '';
    const fileToken = typeof channel.access_token === 'string' ? channel.access_token.trim() : '';
    if (fileRoom && fileToken) return { homeserver, roomId: fileRoom, accessToken: fileToken };
  } catch {
    // A missing or unreadable registry is the same as no Matrix configuration.
  }
  return null;
}

/** True when an operator has asked for notifications and they can actually be sent. */
export function matrixEnabled(config: Config): boolean {
  return Boolean(config.matrix?.enabled) && resolveMatrixChannel(config) !== null;
}

/** Token-free status for `/api/status`. */
export function matrixStatus(config: Config = loadConfig()): {
  enabled: boolean;
  configured: boolean;
  queued: number;
  threads: number;
  lastError?: string;
} {
  const channel = resolveMatrixChannel(config);
  return {
    enabled: Boolean(config.matrix?.enabled),
    configured: channel !== null,
    queued: queue.length,
    threads: threads.size,
    ...(lastError ? { lastError } : {}),
  };
}

function logMatrixError(message: string): void {
  const now = Date.now();
  if (now - lastErrorLogAt < LOG_THROTTLE_MS) {
    suppressedErrors += 1;
    return;
  }
  const suppressed = suppressedErrors > 0 ? ` (${suppressedErrors} earlier suppressed)` : '';
  suppressedErrors = 0;
  lastErrorLogAt = now;
  console.warn(`matrix: ${message}${suppressed}`);
}

function loadState(): void {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const raw = readFileSync(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as { threads?: unknown };
    const entries = parsed && typeof parsed.threads === 'object' && parsed.threads !== null
      ? (parsed.threads as Record<string, unknown>)
      : {};
    for (const [id, value] of Object.entries(entries)) {
      if (!value || typeof value !== 'object') continue;
      const row = value as Record<string, unknown>;
      if (typeof row.roomId !== 'string' || typeof row.rootEventId !== 'string') continue;
      const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : 0;
      threads.set(id, { roomId: row.roomId, rootEventId: row.rootEventId, createdAt });
    }
  } catch {
    // First run, or a file Synapse state never wrote: start with an empty map.
  }
  pruneThreads();
}

function pruneThreads(now = Date.now()): void {
  for (const [id, record] of threads) {
    if (now - record.createdAt > THREAD_TTL_MS) threads.delete(id);
  }
  if (threads.size <= MAX_THREADS) return;
  const oldest = [...threads.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt);
  for (const [id] of oldest) {
    if (threads.size <= MAX_THREADS) break;
    threads.delete(id);
  }
}

/** Write the thread map atomically: a lone reader never sees a half-written file. */
export function flushMatrixState(): void {
  if (!stateLoaded) return;
  pruneThreads();
  const payload = { version: 1, savedAt: Date.now(), threads: Object.fromEntries(threads) };
  const path = stateFilePath();
  const temp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    logMatrixError(`could not save thread state: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function truncate(text: string, max = MAX_FIELD_LENGTH): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Strip secrets that could have been spoken, configured, or embedded in an error string. */
function redact(text: string, channel: MatrixChannel): string {
  let out = text;
  if (channel.accessToken.length >= 6) out = out.split(channel.accessToken).join('[redacted]');
  return out.replace(SECRET_VALUE_PATTERN, '[redacted]');
}

function summarizeValue(value: unknown, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return truncate(value.trim(), max);
  try {
    const json = JSON.stringify(value);
    return truncate(json ?? String(value), max);
  } catch {
    return truncate(String(value), max);
  }
}

function clean(text: string, channel: MatrixChannel, max = MAX_FIELD_LENGTH): string {
  return truncate(redact(text, channel), max);
}

/** The silence marker is an invisible word joiner; showing it would read as an empty line. */
function visible(text: string | undefined): string {
  return (text ?? '').replace(/[\u2060-\u2064\u200b-\u200f\ufeff]/g, '').trim();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildDraft(title: string, lines: RenderedLine[]): MessageDraft {
  const bodyParts = [title];
  const htmlParts = [`<b>${escapeHtml(title)}</b>`];
  for (const line of lines) {
    if (!line.value) continue;
    const escaped = escapeHtml(line.value).replace(/\n/g, '<br/>');
    const rendered = line.code ? `<code>${escaped}</code>` : escaped;
    bodyParts.push(line.label ? `${line.label}: ${line.value}` : line.value);
    htmlParts.push(line.label ? `<b>${escapeHtml(line.label)}:</b> ${rendered}` : rendered);
  }
  return { body: bodyParts.join('\n'), html: htmlParts.join('<br/>') };
}

function humanizeAction(action: string): string {
  const words = action.replace(/[_.]+/g, ' ').trim();
  if (!words) return '';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function phraseOf(action: string | undefined, target: string | undefined): string {
  return [action ? humanizeAction(action) : '', (target ?? '').trim()].filter(Boolean).join(' · ');
}

function renderTranscript(entry: TraceEntry, channel: MatrixChannel): MessageDraft {
  const lines: RenderedLine[] = [{ value: clean(entry.utterance.trim(), channel), code: true }];
  if (entry.language) lines.push({ label: 'Language', value: clean(entry.language, channel, 40) });
  if (entry.device) lines.push({ label: 'Device', value: clean(entry.device, channel, 120), code: true });
  lines.push({ label: 'Time', value: new Date(entry.at || Date.now()).toISOString() });
  return buildDraft('🎙️ Transcript', lines);
}

function toolCallLines(entry: TraceEntry, channel: MatrixChannel): RenderedLine[] {
  const lines: RenderedLine[] = [];
  if (entry.calls && entry.calls.length > 0) {
    entry.calls.forEach((call, index) => {
      const suffix = entry.calls!.length > 1 ? ` ${index + 1}` : '';
      lines.push({ label: `Tool${suffix}`, value: clean(call.tool, channel, 200), code: true });
      const args = summarizeValue(call.args, 800);
      if (args) lines.push({ label: `Arguments${suffix}`, value: clean(args, channel, 800), code: true });
    });
  } else if (entry.tool) {
    lines.push({ label: 'Tool', value: clean(entry.tool, channel, 200), code: true });
    const args = summarizeValue(entry.args, 800);
    if (args) lines.push({ label: 'Arguments', value: clean(args, channel, 800), code: true });
  }
  return lines;
}

/** The action/route message for a trace that is not a follow-up round. */
function renderAction(entry: TraceEntry, channel: MatrixChannel): MessageDraft | null {
  const lines: RenderedLine[] = [];
  const addText = (label: string | undefined, value: string | undefined, max = MAX_FIELD_LENGTH, code = false): void => {
    const text = value?.trim();
    if (!text) return;
    lines.push({ ...(label ? { label } : {}), value: clean(text, channel, max), ...(code ? { code } : {}) });
  };
  let title: string;
  switch (entry.route) {
    case 'tool':
    case 'calls': {
      title = entry.error ? '⚠️ Action failed' : '⚡ Action taken';
      addText(undefined, phraseOf(entry.action, entry.target), 300);
      lines.push(...toolCallLines(entry, channel));
      addText('Result', summarizeValue(entry.toolResult, 1200));
      addText('Response', entry.said);
      addText('Error', entry.error, 1000);
      if (lines.length === 0) addText('Reason', entry.reason, 500);
      break;
    }
    case 'send': {
      title = entry.error ? '⚠️ Message failed' : '✉️ Message';
      addText('Action', entry.action ? humanizeAction(entry.action) : undefined, 200);
      addText('Recipient', entry.target, 300);
      if (entry.tool) addText('Service', entry.tool, 200, true);
      const args = entry.args && typeof entry.args === 'object' ? (entry.args as Record<string, unknown>) : undefined;
      if (args && typeof args.message === 'string') addText('Message', args.message, 2000);
      else if (entry.args) addText('Arguments', summarizeValue(entry.args, 800), 800);
      addText('Response', entry.said);
      addText('Error', entry.error, 1000);
      if (lines.length === 0) addText('Reason', entry.reason, 500);
      break;
    }
    case 'forward': {
      title = entry.error && !entry.upstreamReply ? '⚠️ Model error' : '🤖 Forwarded to the model';
      addText('Model', entry.model, 200);
      if (entry.upstreamStatus && entry.upstreamStatus !== 200) {
        addText('Upstream status', `HTTP ${entry.upstreamStatus}`, 100);
      }
      if (entry.upstreamCalls && entry.upstreamCalls.length > 0) {
        entry.upstreamCalls.forEach((call, index) => {
          const args = summarizeValue(call.args, 600);
          const label = entry.upstreamCalls!.length > 1 ? `Tool call ${index + 1}` : 'Tool call';
          addText(label, args ? `${call.tool}(${args})` : call.tool, 900, true);
        });
      }
      addText('Reply', entry.upstreamReply);
      addText('Error', entry.error, 1000);
      if (lines.length === 0) addText(undefined, 'The request was forwarded to the upstream model.', 200);
      break;
    }
    case 'clarify':
    case 'confirm': {
      title = entry.route === 'confirm' ? '❓ Confirmation needed' : '❓ Clarification';
      const question = entry.clarification ?? entry.said;
      addText('Question', question, 2000);
      addText('Reason', entry.reason, 500);
      if (lines.length === 0) addText('Reason', entry.reason, 500);
      break;
    }
    case 'text': {
      const spoken = visible(entry.said);
      title = spoken ? '💬 Reply' : '🔇 Silent';
      addText('Response', spoken ? entry.said : undefined);
      addText('Reason', entry.reason, 500);
      break;
    }
    case 'ignore': {
      title = '🔇 Ignored';
      addText('Reason', entry.reason, 500);
      const spoken = visible(entry.said);
      if (spoken) addText('Speech', entry.said, 500);
      break;
    }
    case 'refused': {
      title = '⚠️ Refused';
      if (entry.httpStatus) addText('Status', `HTTP ${entry.httpStatus}`, 100);
      addText('Error', entry.error ?? 'The request was refused.', 1000);
      addText('Reason', entry.reason, 500);
      break;
    }
    default: {
      title = '📋 Update';
      addText('Route', String(entry.route), 100);
      addText('Reason', entry.reason, 500);
      addText('Response', entry.said);
      addText('Error', entry.error, 1000);
      break;
    }
  }
  if (lines.length === 0) return null;
  return buildDraft(title, lines);
}

/**
 * A follow-up round: the tool result / speech round answering an earlier trace, a confirmed
 * or declined action, or a forwarded answer after streaming. It reports what happened, so
 * it needs result, response and error more than it needs to restate the request.
 */
function renderRound(entry: TraceEntry, parent: TraceEntry | undefined, channel: MatrixChannel): MessageDraft {
  const lines: RenderedLine[] = [];
  const addText = (label: string | undefined, value: string | undefined, max = MAX_FIELD_LENGTH, code = false): void => {
    const text = value?.trim();
    if (!text) return;
    lines.push({ ...(label ? { label } : {}), value: clean(text, channel, max), ...(code ? { code } : {}) });
  };
  const spoken = visible(entry.said);
  const hasError = Boolean(entry.error);

  let title: string;
  if (entry.route === 'forward') {
    title = hasError && !entry.upstreamReply ? '⚠️ Model error' : '🤖 Model reply';
  } else if (entry.route === 'text') {
    title = spoken ? '💬 Response' : '🔇 Silent';
  } else if (entry.route === 'ignore') {
    title = '🔇 Ignored';
  } else if (entry.route === 'refused') {
    title = '⚠️ Refused';
  } else if (entry.route === 'clarify' || entry.route === 'confirm') {
    title = '❓ Follow-up question';
  } else {
    title = hasError ? '⚠️ Action failed' : '✅ Result';
  }

  if (parent) {
    addText(undefined, phraseOf(parent.action, parent.target), 300);
    const parentTools = parent.calls && parent.calls.length > 0
      ? parent.calls.map((call) => call.tool).join(', ')
      : parent.tool;
    if (parentTools) addText('Tool', parentTools, 300, true);
  }
  if (entry.httpStatus) addText('Status', `HTTP ${entry.httpStatus}`, 100);
  if (entry.toolResult !== undefined) addText('Tool result', summarizeValue(entry.toolResult, 1200), 1200, true);
  if (entry.upstreamCalls && entry.upstreamCalls.length > 0) {
    entry.upstreamCalls.forEach((call, index) => {
      const args = summarizeValue(call.args, 600);
      const label = entry.upstreamCalls!.length > 1 ? `Tool call ${index + 1}` : 'Tool call';
      addText(label, args ? `${call.tool}(${args})` : call.tool, 900, true);
    });
  }
  if (entry.upstreamStatus && entry.upstreamStatus !== 200) {
    addText('Upstream status', `HTTP ${entry.upstreamStatus}`, 100);
  }
  if (entry.clarification) addText('Question', entry.clarification, 1500);
  const contentBeforeReason = lines.length;
  if (spoken) addText('Response', entry.said);
  else if (entry.route === 'forward' && entry.upstreamReply) addText('Response', entry.upstreamReply);
  if (spoken && entry.upstreamReply && entry.upstreamReply !== entry.said) {
    addText('Model reply', entry.upstreamReply);
  }
  if (!spoken && !(entry.route === 'forward' && entry.upstreamReply) && (entry.route === 'text' || entry.route === 'ignore')) {
    addText('Response', '(silent)', 100);
  }
  if (entry.error) addText('Error', entry.error, 1000);
  const hasResult = Boolean(spoken || entry.upstreamReply || entry.error || entry.toolResult !== undefined || entry.clarification);
  if (entry.reason && (contentBeforeReason === 0 || !hasResult)) addText('Reason', entry.reason, 500);
  if (lines.length === 0) addText(undefined, '(no details recorded)', 100);
  return buildDraft(title, lines);
}

function hashDraft(draft: MessageDraft): string {
  let hash = 2166136261;
  const input = `${draft.body}\u0000${draft.html}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function errorDetailOf(text: string, channel: MatrixChannel): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof parsed.errcode === 'string') parts.push(parsed.errcode);
    if (typeof parsed.error === 'string' && parsed.error !== parsed.errcode) parts.push(parsed.error);
    if (parts.length > 0) return clean(parts.join(' '), channel, 200);
  } catch {
    // Not JSON: fall through to the raw body, truncated and redacted.
  }
  return clean(trimmed, channel, 200).replace(/\s+/g, ' ');
}

async function sendEvent(
  channel: MatrixChannel,
  roomId: string,
  draft: MessageDraft,
  relationRootId: string | undefined,
): Promise<{ ok: boolean; eventId?: string }> {
  if (Date.now() < outageUntil) return { ok: false };
  const txnId = `tsp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const url = `${channel.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: draft.body,
    format: 'org.matrix.custom.html',
    formatted_body: draft.html,
  };
  if (relationRootId) {
    content['m.relates_to'] = {
      rel_type: 'm.thread',
      event_id: relationRootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: relationRootId },
    };
  }
  const payload = JSON.stringify(content);
  let lastFailure = 'unknown error';
  let retryable = true;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await delay(retryDelayMs * 2 ** (attempt - 1));
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${channel.accessToken}`, 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      const text = await response.text().catch(() => '');
      if (response.ok) {
        try {
          const parsed = JSON.parse(text) as { event_id?: unknown };
          if (typeof parsed.event_id === 'string' && parsed.event_id) return { ok: true, eventId: parsed.event_id };
        } catch {
          // Handled below as a malformed success.
        }
        lastFailure = 'Matrix accepted the message but returned no event_id';
        retryable = false;
        break;
      }
      const detail = errorDetailOf(text, channel);
      lastFailure = detail ? `HTTP ${response.status} ${detail}` : `HTTP ${response.status}`;
      retryable = response.status === 429 || response.status >= 500;
      if (!retryable) break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastFailure = `network error: ${clean(message, channel, 200)}`;
      retryable = true;
    }
  }
  if (retryable) outageUntil = Date.now() + OUTAGE_COOLDOWN_MS;
  lastError = `send failed (${lastFailure})`;
  logMatrixError(`send to ${roomId} failed: ${lastFailure}`);
  return { ok: false };
}

async function ensureRoot(
  channel: MatrixChannel,
  turnId: string,
  source: TraceEntry,
): Promise<ThreadRecord | undefined> {
  loadState();
  const existing = threads.get(turnId);
  if (existing && existing.roomId === channel.roomId) return existing;
  const draft = renderTranscript(source, channel);
  const result = await sendEvent(channel, channel.roomId, draft, undefined);
  if (!result.ok || !result.eventId) return undefined;
  const record: ThreadRecord = { roomId: channel.roomId, rootEventId: result.eventId, createdAt: Date.now() };
  threads.set(turnId, record);
  pruneThreads();
  flushMatrixState();
  return record;
}

function rememberAlias(id: string, thread: ThreadRecord): void {
  const existing = threads.get(id);
  if (existing && existing.roomId === thread.roomId && existing.rootEventId === thread.rootEventId) return;
  threads.set(id, { roomId: thread.roomId, rootEventId: thread.rootEventId, createdAt: thread.createdAt });
  pruneThreads();
  flushMatrixState();
}

async function sendReply(
  channel: MatrixChannel,
  turnId: string,
  thread: ThreadRecord,
  key: string,
  draft: MessageDraft,
): Promise<void> {
  loadState();
  const dedupeKey = `${turnId}:${key}`;
  const hash = hashDraft(draft);
  const prior = sent.get(dedupeKey);
  if (prior) {
    if (prior.hash === hash) return;
    if (prior.count >= MAX_UPDATES_PER_MESSAGE) return;
  }
  const result = await sendEvent(channel, thread.roomId, draft, thread.rootEventId);
  if (!result.ok) return;
  sent.delete(dedupeKey);
  sent.set(dedupeKey, { hash, count: prior ? prior.count + 1 : 1 });
  while (sent.size > MAX_SENT_RECORDS) {
    const oldest = sent.keys().next().value;
    if (oldest === undefined) break;
    sent.delete(oldest);
  }
}

/**
 * Walk the answersTurn chain to the trace that started the thread.
 *
 * `ancestors` holds the trace and its parent links, nearest first. A chain that runs past
 * the snapshot (after a restart, or once the trace ring has evicted the parent) stops at
 * the first missing link and uses whatever utterance the last known trace carried.
 */
function resolveThread(
  entry: TraceEntry,
  ancestors: TraceEntry[],
): { turnId: string; rootSource?: TraceEntry } {
  let current: TraceEntry = entry;
  let index = 0;
  const seen = new Set<string>([entry.id]);
  while (current.answersTurn && !seen.has(current.answersTurn)) {
    const nextId = current.answersTurn;
    const candidate = ancestors[index];
    const next = candidate && candidate.id === nextId ? candidate : undefined;
    if (!next) {
      return { turnId: nextId, ...(current.utterance.trim() ? { rootSource: current } : {}) };
    }
    seen.add(nextId);
    current = next;
    index += 1;
  }
  return { turnId: current.id, rootSource: current };
}

async function ensureThreadFor(
  entry: TraceEntry,
  ancestors: TraceEntry[],
  channel: MatrixChannel,
): Promise<{ turnId: string; thread: ThreadRecord } | undefined> {
  loadState();
  if (!entry.answersTurn) {
    if (!entry.utterance.trim()) return undefined;
    const thread = await ensureRoot(channel, entry.id, entry);
    return thread ? { turnId: entry.id, thread } : undefined;
  }
  const direct = threads.get(entry.answersTurn) ?? threads.get(entry.id);
  if (direct && direct.roomId === channel.roomId) {
    return { turnId: entry.answersTurn, thread: direct };
  }
  const resolved = resolveThread(entry, ancestors);
  const existing = threads.get(resolved.turnId);
  if (existing && existing.roomId === channel.roomId) {
    return { turnId: resolved.turnId, thread: existing };
  }
  if (!resolved.rootSource || !resolved.rootSource.utterance.trim()) return undefined;
  const thread = await ensureRoot(channel, resolved.turnId, resolved.rootSource);
  return thread ? { turnId: resolved.turnId, thread } : undefined;
}

async function processTrace(traceId: string): Promise<void> {
  const record = latest.get(traceId);
  if (!record) return;
  const config = loadConfig();
  const channel = resolveMatrixChannel(config);
  if (!channel) return;
  const { entry, ancestors } = record;
  loadState();

  if (entry.answersTurn) {
    const source = await ensureThreadFor(entry, ancestors, channel);
    if (!source) return;
    rememberAlias(entry.id, source.thread);
    const parent = ancestors.find((candidate) => candidate.id === entry.answersTurn);
    const draft = renderRound(entry, parent, channel);
    await sendReply(channel, source.turnId, source.thread, `round:${entry.id}`, draft);
    return;
  }
  if (!entry.utterance.trim()) return;
  const thread = await ensureRoot(channel, entry.id, entry);
  if (!thread) return;
  const draft = renderAction(entry, channel);
  if (!draft) return;
  await sendReply(channel, entry.id, thread, `action:${entry.id}`, draft);
}

async function drainLoop(): Promise<void> {
  while (queue.length > 0) {
    const traceId = queue.shift() as string;
    queued.delete(traceId);
    const version = latest.get(traceId)?.revision;
    try {
      await processTrace(traceId);
    } catch (error) {
      lastError = `notification failed: ${error instanceof Error ? error.message : String(error)}`;
      logMatrixError(lastError);
    }
    const after = latest.get(traceId);
    if (after && after.revision !== version) {
      // A newer update landed while this snapshot was being posted; run it again so the
      // reply carries the final fields. The content hash keeps identical drafts unsent.
      if (!queued.has(traceId) && queue.length < MAX_QUEUE) {
        queue.push(traceId);
        queued.add(traceId);
      }
    } else {
      latest.delete(traceId);
    }
  }
}

function drain(): Promise<void> {
  if (activeDrain) return activeDrain;
  activeDrain = drainLoop().finally(() => {
    activeDrain = null;
  });
  return activeDrain;
}

function scheduleDrain(): void {
  if (drainTimer || activeDrain) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    void drain();
  }, DEBOUNCE_MS);
  drainTimer.unref?.();
}

/**
 * Queue a trace for notification. Safe to call from every `rememberTrace`/`updateTrace`:
 * it never throws, never awaits, and skips everything when Matrix is disabled.
 *
 * Repeated updates for one trace coalesce during the debounce window and are deduplicated
 * by content afterwards, so a trace patched several times produces one root transcript and
 * at most a few action replies — never a burst of near-identical room messages.
 */
export function notifyTrace(entry: TraceEntry, ancestors: TraceEntry[] = []): void {
  try {
    const config = loadConfig();
    if (!config.matrix || !config.matrix.enabled) return;
    if (!resolveMatrixChannel(config)) return;
    const snapshot: TraceEntry = { ...entry };
    const lineage = ancestors.map((ancestor) => ({ ...ancestor }));
    latest.delete(entry.id);
    latest.set(entry.id, { entry: snapshot, ancestors: lineage, revision: (revisionCounter += 1) });
    if (!queued.has(entry.id)) {
      while (queue.length >= MAX_QUEUE) {
        const dropped = queue.shift();
        if (dropped) {
          queued.delete(dropped);
          latest.delete(dropped);
        }
      }
      queue.push(entry.id);
      queued.add(entry.id);
    }
    if (latest.size > MAX_QUEUE * 2) {
      for (const key of latest.keys()) {
        if (latest.size <= MAX_QUEUE) break;
        if (!queued.has(key)) latest.delete(key);
      }
    }
    scheduleDrain();
  } catch {
    // Notifications are best-effort; a notification bug must never touch a voice turn.
  }
}

/** Wait until every queued trace has been processed (tests and graceful shutdown). */
export async function flushMatrixNotifications(): Promise<void> {
  for (;;) {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    if (activeDrain) {
      await activeDrain;
      continue;
    }
    if (queue.length === 0) return;
    await drain();
  }
}
