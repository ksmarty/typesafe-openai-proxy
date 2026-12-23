/**
 * Talking back to hass_local_openai_llm in the shape it already understands:
 * OpenAI chat completions, either JSON or server-sent events.
 */

import type { ServerResponse } from 'node:http';

import { ACTION_VERBS } from './actions.js';
import { cachedCatalog } from './catalog.js';
import { ROUTER_MODEL, loadConfig, upstreamApiKey, type Config } from './config.js';
import { issuedCalls, stats } from './state.js';
import { coerceToolArguments, offeredToolSchemas, refusalSpeech, type ParamSchema } from './toolargs.js';
import { spokenToolResult } from './toolsuite.js';
import type { Catalog, CatalogEntity, OpenAIChatRequest } from './types.js';
import { fetchWithTimeout, uid } from './util.js';

export interface ChunkOptions {
  model: string;
  stream: boolean;
  id: string;
}

export function completionId(): string {
  return `chatcmpl-${uid('c').slice(2)}`;
}

export function jsonResponse(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function chunk(options: ChunkOptions, delta: Record<string, unknown>, finish?: string): string {
  return JSON.stringify({
    id: options.id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: options.model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
}

function sseHead(response: ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
}

export function respondText(options: ChunkOptions, text: string, response: ServerResponse): void {
  if (!options.stream) {
    jsonResponse(response, 200, {
      id: options.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: options.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    return;
  }
  sseHead(response);
  response.write(`data: ${chunk(options, { role: 'assistant' })}\n\n`);
  if (text) response.write(`data: ${chunk(options, { content: text })}\n\n`);
  response.write(`data: ${chunk(options, {}, 'stop')}\n\n`);
  response.write('data: [DONE]\n\n');
  response.end();
}

export interface PreparedCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Answer with one or more tool calls.
 *
 * Home Assistant executes every call in the reply, in order, and sends one tool result
 * per call, so a request that names two rooms can be satisfied in a single turn instead
 * of one room per turn.
 */
export function respondToolCalls(
  options: ChunkOptions,
  calls: PreparedCall[],
  response: ServerResponse,
): void {
  const payload = calls.map((call) => ({
    id: call.id,
    type: 'function' as const,
    function: { name: call.name, arguments: call.args },
  }));

  if (!options.stream) {
    jsonResponse(response, 200, {
      id: options.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: options.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: null, tool_calls: payload },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    return;
  }
  sseHead(response);
  response.write(`data: ${chunk(options, { role: 'assistant' })}\n\n`);
  response.write(
    `data: ${chunk(options, {
      tool_calls: payload.map((call, index) => ({ index, ...call })),
    })}\n\n`,
  );
  response.write(`data: ${chunk(options, {}, 'tool_calls')}\n\n`);
  response.write('data: [DONE]\n\n');
  response.end();
}

/**
 * The body to send on. The client's `model` is normally passed through untouched,
 * but the proxy's own model name is not a model the inference server has: a
 * request that used it to opt into the fast path and then fell through to the
 * backend must be forwarded under the configured upstream model.
 */
function bodyForUpstream(rawBody: string, request: OpenAIChatRequest, active: Config): string {
  const requested = (request.model ?? '').trim();
  if (requested && requested !== ROUTER_MODEL) return rawBody;
  const model = (active.upstream.model ?? '').trim();
  if (!model) return rawBody;
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    return JSON.stringify({ ...parsed, model });
  } catch {
    return rawBody;
  }
}

/**
 * What came back from the model server.
 *
 * `forwardUpstream` hands the bytes to Home Assistant unchanged, and this is the copy the
 * dashboard gets: the text the model wrote, and any tool calls it asked for. It is parsed
 * from the stream as it passes, so streaming still works.
 */
export interface ForwardedAnswer {
  text?: string;
  calls?: { tool: string; args?: Record<string, unknown> | string }[];
  status?: number;
  model?: string;
  error?: string;
}

/** A long answer does not get more useful once it is stored in a trace row. */
const REPLY_LIMIT = 4000;
/** Enough to parse the response without holding a whole generation in memory. */
const CAPTURE_LIMIT = 512 * 1024;

interface HeldCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Check every tool call in one upstream reply against the offered schemas.
 *
 * All of them or none: Home Assistant runs each call in the reply, so a reply carrying
 * one malformed call is refused whole rather than half-run.
 */
function checkCalls(
  calls: HeldCall[],
  schemas: Map<string, ParamSchema>,
): { ok: true; calls: { id: string; name: string; args: string }[] } | { ok: false; reason: string } {
  const checked: { id: string; name: string; args: string }[] = [];
  for (const [index, call] of calls.entries()) {
    const result = coerceToolArguments(call.name, call.args, schemas);
    if (!result.ok) return { ok: false, reason: `${result.name || 'a tool call'}: ${result.reason}` };
    checked.push({ id: call.id || `call_${index}`, name: result.name, args: result.arguments });
  }
  return { ok: true, calls: checked };
}

/** A plain JSON completion, checked and rewritten before it is handed on. */
function rewriteJsonAnswer(
  raw: string,
  schemas: Map<string, ParamSchema>,
): { body: string; answer: ForwardedAnswer } {
  const answer = parseJsonAnswer(raw);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { body: raw, answer };
  }
  const choices = Array.isArray(parsed.choices) ? (parsed.choices as Record<string, unknown>[]) : [];
  const message = choices[0]?.message as Record<string, unknown> | undefined;
  const rawCalls = Array.isArray(message?.tool_calls) ? (message!.tool_calls as Record<string, unknown>[]) : [];
  if (!message || !rawCalls.length) return { body: raw, answer };

  const held: HeldCall[] = rawCalls.map((call, index) => {
    const fn = call?.function as Record<string, unknown> | undefined;
    return {
      id: typeof call?.id === 'string' && call.id ? call.id : `call_${index}`,
      name: typeof fn?.name === 'string' ? fn.name : '',
      args:
        typeof fn?.arguments === 'string'
          ? fn.arguments
          : fn?.arguments && typeof fn.arguments === 'object'
            ? JSON.stringify(fn.arguments)
            : '',
    };
  });

  // Nothing offered means nothing to check against: hand the reply over untouched.
  const checked = checkCalls(held, schemas);
  if (!checked.ok) {
    const speech = refusalSpeech(checked.reason);
    const refused = {
      ...parsed,
      choices: [{ index: 0, message: { role: 'assistant', content: speech }, finish_reason: 'stop' }],
    };
    return { body: JSON.stringify(refused), answer: { text: clip(speech) } };
  }

  message.tool_calls = checked.calls.map((call) => ({
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.args },
  }));
  const body = JSON.stringify(parsed);
  return { body, answer: parseJsonAnswer(body) };
}

/**
 * A streamed completion, checked on the way past.
 *
 * Content deltas are written through the moment they arrive. Tool-call deltas are held
 * because their arguments only become whole once assembled — and they are checked before
 * the client can act on them, then written out corrected (or replaced by a refusal).
 */
function relaySse(
  result: ReadableStream<Uint8Array>,
  response: ServerResponse,
  options: ChunkOptions,
  schemas: Map<string, ParamSchema>,
): Promise<ForwardedAnswer> {
  return (async () => {
    const reader = result.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let buffered = '';
    let template: Record<string, unknown> | undefined;
    let finished: string | undefined;
    const tail: string[] = [];
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const emit = (line: string) => response.write(`${line}\n`);
    const writeEvent = (payload: string) => response.write(`data: ${payload}\n\n`);
    const wire = (delta: Record<string, unknown>, reason: string | null): string =>
      JSON.stringify({
        ...(template ?? { id: options.id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: options.model }),
        choices: [{ index: 0, delta, finish_reason: reason }],
      });

    const processLine = (line: string): void => {
      if (!line.startsWith('data:')) {
        emit(line);
        return;
      }
      const payload = line.slice(5).trim();
      if (!payload) {
        emit(line);
        return;
      }
      if (payload === '[DONE]') return; // re-emitted once, at the end
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        emit(line);
        return;
      }
      template = parsed;
      const choices = Array.isArray(parsed.choices) ? (parsed.choices as Record<string, unknown>[]) : [];
      const choice = choices[0];
      if (!choice) {
        // Usage and similar side chunks come after the answer; they go out at the end.
        tail.push(payload);
        return;
      }
      const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined;
      const toolCalls = Array.isArray(delta?.tool_calls) ? (delta!.tool_calls as Record<string, unknown>[]) : [];
      if (toolCalls.length && delta) {
        for (const call of toolCalls) {
          const index = typeof call.index === 'number' ? call.index : calls.size;
          const current = calls.get(index) ?? { id: '', name: '', args: '' };
          if (typeof call.id === 'string' && call.id) current.id = call.id;
          const fn = call.function as Record<string, unknown> | undefined;
          if (typeof fn?.name === 'string') current.name = fn.name;
          if (typeof fn?.arguments === 'string') current.args += fn.arguments;
          calls.set(index, current);
        }
        const rest = { ...delta };
        delete rest.tool_calls;
        if (!Object.keys(rest).length) return; // the chunk was only tool-call deltas
        emit(`data: ${JSON.stringify({ ...parsed, choices: [{ ...choice, delta: rest }] })}`);
        return;
      }
      if (choice.finish_reason) {
        finished = JSON.stringify(parsed);
        return;
      }
      emit(line);
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (raw.length < CAPTURE_LIMIT) raw += text;
      buffered += text;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        processLine(buffered.slice(0, newline).replace(/\r$/, ''));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    }
    buffered += decoder.decode();
    if (buffered) processLine(buffered.replace(/\r$/, ''));

    const parsedAnswer = parseSseAnswer(raw.slice(0, CAPTURE_LIMIT));
    const held: HeldCall[] = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call]) => ({ id: call.id || `call_${index}`, name: call.name, args: call.args }));

    if (!held.length) {
      if (finished) writeEvent(finished);
      for (const payload of tail) writeEvent(payload);
      response.write('data: [DONE]\n\n');
      response.end();
      return parsedAnswer;
    }

    const checked = checkCalls(held, schemas);
    if (!checked.ok) {
      const speech = refusalSpeech(checked.reason);
      writeEvent(wire({ content: speech }, 'stop'));
      for (const payload of tail) writeEvent(payload);
      response.write('data: [DONE]\n\n');
      response.end();
      const text = parsedAnswer.text ? `${parsedAnswer.text} ${speech}` : speech;
      return { ...(parsedAnswer.model ? { model: parsedAnswer.model } : {}), text: clip(text) };
    }

    const payload = checked.calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.args },
    }));
    writeEvent(wire({ tool_calls: payload }, null));
    writeEvent(finished ?? wire({}, 'tool_calls'));
    for (const side of tail) writeEvent(side);
    response.write('data: [DONE]\n\n');
    response.end();

    const described = callsFrom(checked.calls.map((call) => ({ name: call.name, arguments: call.args })));
    return {
      ...(parsedAnswer.text ? { text: parsedAnswer.text } : {}),
      ...(parsedAnswer.model ? { model: parsedAnswer.model } : {}),
      ...described,
    };
  })();
}

/** Hand the request, untouched, to the inference server hass_local_openai_llm used to use. */
export async function forwardUpstream(
  request: OpenAIChatRequest,
  rawBody: string,
  response: ServerResponse,
  /** Overridden by the tests; the server always uses the saved configuration. */
  override?: Config,
): Promise<ForwardedAnswer | undefined> {
  const active = override ?? loadConfig();
  const options: ChunkOptions = {
    model: request.model ?? 'proxy',
    stream: Boolean(request.stream),
    id: completionId(),
  };

  if (!active.upstream.baseUrl) {
    stats.errors += 1;
    respondText(
      options,
      'This request needs your model server, and the proxy has none configured. ' +
        'Open the dashboard → Settings → Fallback inference server and set its URL.',
      response,
    );
    return { error: 'no upstream base URL configured' };
  }

  const url = `${active.upstream.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body = bodyForUpstream(rawBody, request, active);
  const key = upstreamApiKey(active);
  try {
    const upstream = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: request.stream ? 'text/event-stream' : 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body,
      },
      active.upstream.timeoutMs,
    );

    if (!upstream.ok || !upstream.body) {
      stats.errors += 1;
      const text = await upstream.text().catch(() => '');
      const hint =
        (upstream.status === 400 || upstream.status === 404) && /model/i.test(text)
          ? ' Set the model name for forwarded requests in Settings → Fallback inference server.'
          : '';
      respondText(
        options,
        `The inference server returned ${upstream.status}. ${text.slice(0, 200)}${hint}`,
        response,
      );
      return {
        status: upstream.status,
        error: text.slice(0, 300) || `inference server returned ${upstream.status}`,
      };
    }

    const contentType =
      upstream.headers.get('content-type') ??
      (request.stream ? 'text/event-stream; charset=utf-8' : 'application/json');
    const headers = { 'content-type': contentType, 'cache-control': 'no-store' };
    const schemas = offeredToolSchemas(rawBody);

    if (contentType.includes('text/event-stream')) {
      response.writeHead(upstream.status, headers);
      const answer = await relaySse(upstream.body, response, options, schemas);
      return { ...answer, status: upstream.status };
    }

    // A plain JSON completion is read whole so its tool calls can be checked before Home
    // Assistant receives them; there is no streaming to preserve on this path.
    const raw = await upstream.text();
    const rewritten = rewriteJsonAnswer(raw, schemas);
    response.writeHead(upstream.status, headers);
    response.end(rewritten.body);
    return { ...rewritten.answer, status: upstream.status };
  } catch (error) {
    stats.errors += 1;
    const message = error instanceof Error ? error.message : String(error);
    respondText(options, `The inference server is unreachable: ${message}`, response);
    return { error: message };
  }
}

/** A non-streaming completion: one JSON object with the whole message. */
function parseJsonAnswer(raw: string): ForwardedAnswer {
  try {
    const parsed = JSON.parse(raw) as {
      model?: string;
      choices?: {
        message?: {
          content?: unknown;
          tool_calls?: { function?: { name?: unknown; arguments?: unknown } }[];
        };
      }[];
    };
    const message = parsed.choices?.[0]?.message;
    return {
      ...(typeof message?.content === 'string' && message.content.trim()
        ? { text: clip(message.content) }
        : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...callsFrom((message?.tool_calls ?? []).map((call) => call.function)),
    };
  } catch {
    return {};
  }
}

/** A streamed completion: `data:` lines whose deltas accumulate into one message. */
function parseSseAnswer(raw: string): ForwardedAnswer {
  let text = '';
  let model: string | undefined;
  const partial = new Map<number, { tool: string; args: string }>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as {
        model?: string;
        choices?: {
          delta?: {
            content?: unknown;
            tool_calls?: { index?: number; function?: { name?: unknown; arguments?: unknown } }[];
          };
          message?: {
            content?: unknown;
            tool_calls?: { index?: number; function?: { name?: unknown; arguments?: unknown } }[];
          };
        }[];
      };
      if (parsed.model) model = parsed.model;
      const choice = parsed.choices?.[0];
      const chunk = choice?.delta ?? choice?.message;
      if (typeof chunk?.content === 'string') text += chunk.content;
      for (const call of chunk?.tool_calls ?? []) {
        const index = typeof call.index === 'number' ? call.index : partial.size;
        const current = partial.get(index) ?? { tool: '', args: '' };
        if (typeof call.function?.name === 'string') current.tool = call.function.name;
        if (typeof call.function?.arguments === 'string') current.args += call.function.arguments;
        partial.set(index, current);
      }
    } catch {
      // A malformed keep-alive line is not a reason to lose the answer.
    }
  }
  return {
    ...(text.trim() ? { text: clip(text) } : {}),
    ...(model ? { model } : {}),
    ...callsFrom([...partial.values()].map((call) => ({ name: call.tool, arguments: call.args }))),
  };
}

function callsFrom(
  calls: ({ name?: unknown; arguments?: unknown } | undefined)[],
): { calls?: { tool: string; args?: Record<string, unknown> | string }[] } {
  const described = calls
    .filter(
      (call): call is { name?: unknown; arguments?: unknown } =>
        Boolean(call) && typeof call?.name === 'string' && Boolean((call.name as string).trim()),
    )
    .map((call) => {
      const tool = (call.name as string).trim();
      const raw = typeof call.arguments === 'string' ? call.arguments.trim() : '';
      if (!raw) return { tool };
      try {
        const parsed = JSON.parse(raw) as unknown;
        return {
          tool,
          args:
            parsed && typeof parsed === 'object'
              ? (parsed as Record<string, unknown>)
              : raw.slice(0, 1000),
        };
      } catch {
        // The arguments were cut off mid-stream: keep what arrived rather than nothing.
        return { tool, args: raw.slice(0, 1000) };
      }
    });
  return described.length ? { calls: described } : {};
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > REPLY_LIMIT ? `${trimmed.slice(0, REPLY_LIMIT)}…` : trimmed;
}

/**
 * What to say after Home Assistant ran a tool call.
 *
 * Home Assistant's own intent response carries the speech it would have spoken, so
 * prefer that: it is localised and already phrased. The template is the fallback.
 */
type Slot = { name?: string; type?: string };

/** Split an Assist success/failure list into the entities and the areas it names. */
function namesOf(slots: Slot[] | undefined): { entities: string[]; areas: string[] } {
  const pick = (type: string) =>
    (slots ?? [])
      .filter((slot) => slot.type === type && typeof slot.name === 'string' && slot.name.trim())
      .map((slot) => (slot.name as string).trim());
  return { entities: pick('entity'), areas: pick('area') };
}

/** "a", "a and b", "a, b and c". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function speechFor(
  callId: string | undefined,
  toolContent: string | undefined,
  catalog: Catalog | null,
  /** Request language (`de`, `en-GB`, ...) - picks the template family to render with. */
  language?: string,
): string {
  const active = loadConfig();
  const info = callId ? issuedCalls.get(callId) : undefined;
  if (!info) return '';

  // A Tools for Assist tool answers in its own shape, which has no Home Assistant speech in
  // it. `get_route` is the one worth saying out loud: "it's 24 min to the airport, 14 miles".
  // Everything else in that suite (search results, forecasts, long text) is left to the
  // model, because reading it aloud is exactly what `speech.afterTool = 'upstream'` is for.
  const local = spokenToolResult(info.tool, info.args, toolContent, language);
  if (local) return local;

  if (toolContent) {
    try {
      const parsed = JSON.parse(toolContent) as Record<string, unknown>;
      if (parsed.success === false) return '';
      const result = parsed.result as Record<string, unknown> | undefined;
      const speech = result?.speech as Record<string, unknown> | undefined;
      const plain = speech?.plain as Record<string, unknown> | undefined;
      // HA's intent response carries the localised sentence plus the slots it
      // was rendered from; prefer the sentence, then rebuild from the slots.
      const spoken =
        (typeof plain?.speech === 'string' && plain.speech.trim()) ||
        (typeof result?.speech === 'string' && (result.speech as string).trim()) ||
        '';
      if (spoken) return spoken.endsWith('.') ? spoken : `${spoken}.`;
      const slots = (plain?.extra_slots ?? plain?.speech_slots ?? speech?.slots) as
        | { name?: string; action?: string }
        | undefined;
      if (slots?.action) {
        const phrase = `${slots.action} ${slots.name ?? ''}`.replace(/\s+/g, ' ').trim();
        return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}.`;
      }
      // The shape Assist actually hands over: the intent's response data itself, with
      // whatever it acted on listed under `data.success`. Its `speech` is often `{}`,
      // which is why a turn used to be answered with a bare "Done." After v0.1.27 the
      // entities it affected are named instead.
      const assist = parsed as {
        response_type?: string;
        data?: { success?: Slot[]; failed?: Slot[] };
      };
      if (assist.response_type) {
        const verb = ACTION_VERBS[info.action] ?? 'Done with';
        const succeeded = namesOf(assist.data?.success);
        if (succeeded.entities.length) return `${verb} ${joinNames(succeeded.entities)}.`;
        if (succeeded.areas.length) return `${verb} ${joinNames(succeeded.areas)}.`;
        const failed = namesOf(assist.data?.failed);
        if (failed.entities.length) return `I could not reach ${joinNames(failed.entities)}.`;
      }
    } catch {
      /* not JSON: fall back to the template */
    }
  }

  const key = (language ?? 'en').split('-')[0] ?? 'en';
  const template = active.speech.templates[key] ?? active.speech.templates.en;
  if (!template) return '';
  const verb = ACTION_VERBS[info.action] ?? 'Done with';
  const targetId = info.targets[0];
  const entity: CatalogEntity | undefined = catalog?.entities.find((candidate) => candidate.id === targetId);
  const label = entity ? entity.name : (targetId ?? '').replace(/^[a-z_]+\./, '').replace(/_/g, ' ');
  return template.done
    .replace('{action}', verb)
    .replace('{entity}', label || 'that')
    .replace(/\s+/g, ' ')
    .trim();
}

export const YES = /^\s*(yes|yeah|yep|yup|ok|okay|sure|do it|go ahead|confirm|please do|affirmative)\b/i;
export const NO = /^\s*(no|nope|nah|cancel|don'?t|stop|negative|forget it)\b/i;

/** Everything the follow-up round needs, resolved lazily. */
export function speechForLastTool(
  callId: string | undefined,
  content: string | undefined,
  language?: string,
): string {
  return speechFor(callId, content, cachedCatalog(), language);
}

/**
 * What to say after a turn that ran several calls.
 *
 * Home Assistant sends one tool result per call, so the round is spoken by joining what
 * each call came back with. Anything empty (a failure, a call it does not recognise) is
 * dropped rather than read out as a gap.
 */
export function speechForToolRound(
  results: { callId?: string; content?: string }[],
  language?: string,
): string {
  const catalog = cachedCatalog();
  const said = results
    .map((result) => speechFor(result.callId, result.content, catalog, language).trim())
    .filter((line) => line.length > 0);
  return [...new Set(said)].join(' ');
}
