/**
 * Matrix thread notifications.
 *
 * Every user utterance gets one thread in a dedicated room: the root carries the transcript,
 * the action/route is a reply, and the follow-up round (tool result + spoken answer) replies
 * in the same thread. Sending is fire-and-forget relative to the HTTP turn — a dead Synapse
 * must never slow or fail `/v1/chat/completions`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'trp-matrix-'));
process.env.DATA_DIR = dataDir;
process.env.MATRIX_ENABLED = 'true';
process.env.MATRIX_HOMESERVER = 'http://synapse.test';
process.env.MATRIX_ROOM_ID = '!room:matrix.test';
process.env.MATRIX_ACCESS_TOKEN = 'syt_testsecret_token_value_123456';

const { defaultConfig, loadConfig, publicConfig } = await import('../src/config.js');
const { allFields } = await import('../src/schema.js');
const {
  configureMatrix,
  flushMatrixNotifications,
  matrixStatus,
  resolveMatrixChannel,
} = await import('../src/matrix.js');
const { handleChatCompletions } = await import('../src/pipeline.js');
type TraceEntry = import('../src/types.js').TraceEntry;

const TOKEN = 'syt_testsecret_token_value_123456';

interface Sent {
  url: string;
  auth: string;
  content: Record<string, any>;
}

let sent: Sent[] = [];
let fetches = 0;
let mode: 'ok' | 'fail' | 'http500' = 'ok';
let eventCounter = 0;

async function fakeFetch(input: unknown, init?: RequestInit): Promise<Response> {
  fetches += 1;
  if (mode === 'fail') throw new Error(`connect ECONNREFUSED http://synapse.test (Bearer ${TOKEN})`);
  if (mode === 'http500') {
    return new Response(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'boom' }), { status: 500 });
  }
  sent.push({
    url: String(input),
    auth: String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''),
    content: JSON.parse(String(init?.body)) as Record<string, any>,
  });
  eventCounter += 1;
  return new Response(JSON.stringify({ event_id: `$event${eventCounter}` }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

let traceCounter = 0;

function entry(patch: Partial<TraceEntry> = {}): TraceEntry {
  traceCounter += 1;
  return {
    id: `matrix-test-${traceCounter}`,
    at: 1766700000000,
    utterance: '',
    route: 'text',
    reason: '',
    gates: [],
    ...patch,
  };
}

function reset(directory = mkdtempSync(join(tmpdir(), 'trp-matrix-state-'))): void {
  loadConfig(true);
  configureMatrix({ directory, fetch: fakeFetch as typeof fetch, retryDelayMs: 1 });
  sent = [];
  fetches = 0;
  eventCounter = 0;
  mode = 'ok';
}

function roots(): Sent[] {
  return sent.filter((item) => !item.content['m.relates_to']);
}

function replies(): Sent[] {
  return sent.filter((item) => Boolean(item.content['m.relates_to']));
}

test('matrix config: schema fields exist, defaults tolerate absence, env supplies values, token masked', () => {
  const keys = allFields().map((field) => field.key);
  for (const key of [
    'matrix.enabled',
    'matrix.homeserver',
    'matrix.roomId',
    'matrix.accessToken',
    'matrix.channelsFile',
    'matrix.channelKey',
  ]) {
    assert.ok(keys.includes(key), `missing schema field ${key}`);
  }
  const tokenField = allFields().find((field) => field.key === 'matrix.accessToken');
  assert.equal(tokenField?.type, 'password');

  const base = defaultConfig();
  assert.equal(base.matrix.enabled, false);
  assert.equal(base.matrix.homeserver, 'http://synapse:8008');

  const active = loadConfig(true);
  assert.equal(active.matrix.enabled, true);
  assert.equal(active.matrix.homeserver, 'http://synapse.test');
  assert.equal(active.matrix.roomId, '!room:matrix.test');
  assert.equal(active.matrix.accessToken, TOKEN);

  const channel = resolveMatrixChannel(active);
  assert.ok(channel);
  assert.equal(channel.roomId, '!room:matrix.test');
  assert.equal(channel.accessToken, TOKEN);

  const pub = publicConfig();
  assert.notEqual(pub.matrix.accessToken, TOKEN);
  assert.ok(!JSON.stringify(pub).includes(TOKEN));
  assert.ok(!JSON.stringify(matrixStatus(active)).includes(TOKEN));
});

test('matrix config: channels file resolves the dedicated channel key when direct fields are empty', () => {
  const directory = mkdtempSync(join(tmpdir(), 'trp-matrix-channels-'));
  const channelsFile = join(directory, 'matrix_channels.json');
  writeFileSync(
    channelsFile,
    JSON.stringify({
      'typesafe-proxy': {
        user_id: '@typesafe-proxy:matrix.notato.xyz',
        displayname: 'Typesafe Proxy',
        room_id: '!dedicated:matrix.notato.xyz',
        room_name: 'Typesafe Proxy',
        access_token: 'syt_fromchannelfile_123456',
        password: 'not-used',
      },
      other: { room_id: '!other:matrix.notato.xyz', access_token: 'syt_other_123456' },
    }),
  );
  const saved = { ...process.env };
  try {
    process.env.MATRIX_ROOM_ID = '';
    process.env.MATRIX_ACCESS_TOKEN = '';
    process.env.MATRIX_CHANNELS_FILE = channelsFile;
    process.env.MATRIX_CHANNEL_KEY = 'typesafe-proxy';
    const channel = resolveMatrixChannel(loadConfig(true));
    assert.ok(channel);
    assert.equal(channel.roomId, '!dedicated:matrix.notato.xyz');
    assert.equal(channel.accessToken, 'syt_fromchannelfile_123456');
    assert.equal(channel.homeserver, 'http://synapse.test');

    process.env.MATRIX_CHANNEL_KEY = 'missing-key';
    assert.equal(resolveMatrixChannel(loadConfig(true)), null);
  } finally {
    for (const key of ['MATRIX_ROOM_ID', 'MATRIX_ACCESS_TOKEN', 'MATRIX_CHANNELS_FILE', 'MATRIX_CHANNEL_KEY']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('a new utterance creates one thread root, the action is a threaded reply, and the follow-up lands in the same thread', async () => {
  reset();
  const root = entry({
    utterance: 'turn on the living room lamp',
    route: 'tool',
    reason: 'heuristic turn on',
    tool: 'HassTurnOn',
    args: { name: 'Living Room Lamp' },
    action: 'turn_on',
    target: 'Living Room Lamp',
    device: 'living-room-satellite',
    language: 'en',
  });
  // state.rememberTrace and pipeline updates call notifyTrace; drive it through the hooks.
  const matrix = await import('../src/matrix.js');
  (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace(root, []);
  await flushMatrixNotifications();

  assert.equal(roots().length, 1);
  assert.equal(replies().length, 1);
  const rootMessage = roots()[0]!;
  assert.ok(rootMessage.url.includes('/_matrix/client/v3/rooms/!room%3Amatrix.test/send/m.room.message/'));
  assert.equal(rootMessage.auth, `Bearer ${TOKEN}`);
  assert.equal(rootMessage.content.msgtype, 'm.text');
  assert.equal(rootMessage.content.format, 'org.matrix.custom.html');
  assert.ok(rootMessage.content.body.startsWith('🎙️ Transcript'));
  assert.ok(rootMessage.content.body.includes('turn on the living room lamp'));
  assert.ok(rootMessage.content.formatted_body.includes('<b>🎙️ Transcript</b>'));
  assert.ok(rootMessage.content.formatted_body.includes('<code>turn on the living room lamp</code>'));
  assert.ok(!rootMessage.content.body.includes(TOKEN));

  const rootEventId = '$event1';
  const action = replies()[0]!;
  assert.deepEqual(action.content['m.relates_to'], {
    rel_type: 'm.thread',
    event_id: rootEventId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootEventId },
  });
  assert.ok(action.content.body.includes('⚡ Action taken'));
  assert.ok(action.content.body.includes('Turn on · Living Room Lamp'));
  assert.ok(action.content.body.includes('Tool: HassTurnOn'));
  assert.ok(action.content.formatted_body.includes('<code>HassTurnOn</code>'));

  const round = entry({
    utterance: '',
    route: 'text',
    reason: 'answered tool result',
    said: 'Turned on the Living Room Lamp.',
    answersTurn: root.id,
    tool: 'HassTurnOn',
  });
  (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace(round, [root]);
  await flushMatrixNotifications();

  assert.equal(roots().length, 1, 'the follow-up must not open a second thread');
  assert.equal(replies().length, 2);
  const followUp = replies()[1]!;
  assert.equal(followUp.content['m.relates_to'].event_id, rootEventId);
  assert.ok(followUp.content.body.includes('Turned on the Living Room Lamp.'));
  assert.ok(followUp.content.body.includes('Tool: HassTurnOn') || followUp.content.body.includes('Tool'));

  // Same trace echoed again sends nothing new.
  (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace(round, [root]);
  await flushMatrixNotifications();
  assert.equal(sent.length, 3);
});

test('a root trace updated in place edits the action reply, dedupes identical content, and caps updates', async () => {
  reset();
  const matrix = await import('../src/matrix.js');
  const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;
  const item = entry({
    utterance: 'dim the desk lamp',
    route: 'tool',
    tool: 'HassLightSet',
    args: { brightness_pct: 30 },
    action: 'set_brightness',
    target: 'Desk Lamp',
  });
  notify(item, []);
  await flushMatrixNotifications();
  assert.equal(sent.length, 2, 'root + first action reply');

  notify(item, []);
  await flushMatrixNotifications();
  assert.equal(sent.length, 2, 'identical content is deduped');

  for (let index = 0; index < 8; index += 1) {
    item.said = `update ${index}`;
    notify(item, []);
    await flushMatrixNotifications();
  }
  assert.equal(roots().length, 1);
  assert.equal(replies().length, 4, 'initial + 3 updates, then capped');
  assert.ok(replies().at(-1)!.content.body.includes('update 2'));
});

test('routes render what happened: send, forward, clarify, confirm, ignore, refused', async () => {
  reset();
  const matrix = await import('../src/matrix.js');
  const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;

  const sendTurn = entry({
    utterance: 'text Sarah that I am late',
    route: 'send',
    reason: 'messaging',
    action: 'send_message',
    target: 'Sarah',
    said: 'Texted Sarah.',
  });
  notify(sendTurn, []);
  await flushMatrixNotifications();

  const forwardTurn = entry({
    utterance: 'what is the capital of France',
    route: 'forward',
    reason: 'not confident',
    upstreamReply: 'Paris.',
    upstreamCalls: [{ tool: 'HassTurnOn', args: { name: 'Lamp' } }],
    upstreamStatus: 200,
    said: 'Paris.',
  });
  notify(forwardTurn, []);
  const forwardFailed = entry({
    utterance: 'tell me a story',
    route: 'forward',
    reason: 'not confident',
    upstreamStatus: 500,
    error: 'upstream returned 500',
  });
  notify(forwardFailed, []);
  await flushMatrixNotifications();

  const clarifyTurn = entry({
    utterance: 'turn on the light',
    route: 'clarify',
    reason: 'two lamps called light',
    clarification: 'Which light? Kitchen or desk?',
  });
  notify(clarifyTurn, []);
  await flushMatrixNotifications();

  const confirmTurn = entry({
    utterance: 'unlock the front door',
    route: 'confirm',
    reason: 'dangerous action',
    clarification: 'Unlock the Front Door?',
  });
  notify(confirmTurn, []);
  await flushMatrixNotifications();

  const ignoreTurn = entry({
    utterance: 'cough',
    route: 'ignore',
    reason: 'remark from someone else',
  });
  notify(ignoreTurn, []);
  await flushMatrixNotifications();

  const refusedTurn = entry({
    utterance: 'do something disallowed',
    route: 'refused',
    reason: 'refused route',
    httpStatus: 400,
    error: 'The request was refused.',
  });
  notify(refusedTurn, []);
  await flushMatrixNotifications();

  const bodies = replies().map((item) => item.content.body).join('\n---\n');
  assert.ok(bodies.includes('Sarah'), 'send shows recipient');
  assert.ok(bodies.includes('Texted Sarah.'));
  assert.ok(bodies.includes('🤖 Forwarded to the model'));
  assert.ok(bodies.includes('⚠️ Model error'));
  assert.ok(bodies.includes('HTTP 500'));
  assert.ok(bodies.includes('HassTurnOn'));
  assert.ok(bodies.includes('Paris.'));
  assert.ok(bodies.includes('❓ Clarification'));
  assert.ok(bodies.includes('Which light? Kitchen or desk?'));
  assert.ok(bodies.includes('two lamps called light'));
  assert.ok(bodies.includes('❓ Confirmation needed'));
  assert.ok(bodies.includes('Unlock the Front Door?'));
  assert.ok(bodies.includes('🔇 Ignored'));
  assert.ok(bodies.includes('remark from someone else'));
  assert.ok(bodies.includes('⚠️ Refused'));
  assert.ok(bodies.includes('HTTP 400'));
  assert.equal(roots().length, 7);
  assert.equal(replies().length, 7);
  const rootIds = new Set(roots().map((item) => `$event${sent.indexOf(item) + 1}`));
  for (const reply of replies()) {
    assert.ok(rootIds.has(reply.content['m.relates_to'].event_id), 'reply points at one of this run\'s roots');
  }
});

test('secrets are redacted and long utterances are truncated', async () => {
  reset();
  const matrix = await import('../src/matrix.js');
  const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;
  const long = 'a'.repeat(6000);
  notify(
    entry({
      utterance: `my token is ${TOKEN} and api_key=supersecret123 and ${long}`,
      route: 'text',
      said: `bearer ${TOKEN}`,
    }),
    [],
  );
  await flushMatrixNotifications();
  const bodies = JSON.stringify(sent.map((item) => item.content));
  assert.ok(!bodies.includes(TOKEN));
  assert.ok(!bodies.includes('supersecret123'));
  assert.ok(bodies.includes('[redacted]'));
  const root = roots()[0]!;
  assert.ok(root.content.body.length < 5000, `body too long: ${root.content.body.length}`);
  assert.ok(root.content.body.includes('…'));
  assert.ok(root.content.formatted_body.includes('&lt;') === false);
  for (const item of sent) assert.ok(!item.content.body.includes(TOKEN));
});

test('a Matrix outage is retried with backoff, enters cooldown, and never blocks or leaks the token', async () => {
  reset();
  mode = 'fail';
  const matrix = await import('../src/matrix.js');
  const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;

  const started = Date.now();
  notify(entry({ utterance: 'turn off the lights', route: 'tool', tool: 'HassTurnOff', action: 'turn_off', target: 'Lights' }), []);
  const enqueueMs = Date.now() - started;
  assert.ok(enqueueMs < 50, `notifyTrace blocked for ${enqueueMs}ms`);

  await flushMatrixNotifications();
  assert.equal(fetches, 3, 'root fails on all MAX_ATTEMPTS; nothing else is attempted');
  const status = matrixStatus(loadConfig());
  assert.ok(status.enabled);
  assert.ok(status.lastError?.includes('send failed'));
  assert.ok(!status.lastError?.includes(TOKEN), 'error status must not leak the token');

  notify(entry({ utterance: 'another sentence', route: 'ignore', reason: 'noise' }), []);
  await flushMatrixNotifications();
  assert.equal(fetches, 3, 'cooldown suppresses sends during the outage window');

  mode = 'http500';
  reset();
  mode = 'http500';
  notify(entry({ utterance: 'check the weather', route: 'text', said: 'Sunny.' }), []);
  await flushMatrixNotifications();
  assert.equal(fetches, 3);
  assert.equal(sent.length, 0);
});

test('thread mappings persist across a restart and old mappings are pruned', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'trp-matrix-persist-'));
  reset(directory);
  const matrix = await import('../src/matrix.js');
  const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;

  const turn = entry({
    utterance: 'lock the front door',
    route: 'tool',
    tool: 'HassTurnOn',
    action: 'lock',
    target: 'Front Door',
  });
  notify(turn, []);
  await flushMatrixNotifications();
  const stateFile = join(directory, 'matrix-threads.json');
  assert.ok(existsSync(stateFile), 'thread state file written');
  const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
    threads: Record<string, { rootEventId: string; roomId: string; createdAt: number }>;
  };
  assert.equal(saved.threads[turn.id]?.rootEventId, '$event1');

  // Simulated restart: fresh in-memory state, same directory.
  configureMatrix({ directory, fetch: fakeFetch as typeof fetch, retryDelayMs: 1 });
  sent = [];
  const followUp = entry({ utterance: '', route: 'text', said: 'Locked the Front Door.', answersTurn: turn.id });
  notify(followUp, []);
  await flushMatrixNotifications();
  assert.equal(roots().length, 0, 'follow-up after restart must not open a new thread');
  assert.equal(replies().length, 1);
  assert.equal(replies()[0]!.content['m.relates_to'].event_id, '$event1');

  // Expired mappings are pruned when state loads: an old turn's follow-up creates a fresh root
  // only if it carries an utterance; without one it is dropped.
  const oldDir = mkdtempSync(join(tmpdir(), 'trp-matrix-ttl-'));
  mkdirSync(oldDir, { recursive: true });
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  writeFileSync(
    join(oldDir, 'matrix-threads.json'),
    JSON.stringify({
      version: 1,
      threads: {
        old: { roomId: '!room:matrix.test', rootEventId: '$old-root', createdAt: Date.now() - eightDays },
        fresh: { roomId: '!room:matrix.test', rootEventId: '$fresh-root', createdAt: Date.now() },
      },
    }),
  );
  configureMatrix({ directory: oldDir, fetch: fakeFetch as typeof fetch, retryDelayMs: 1 });
  sent = [];
  notify(entry({ id: 'follow-old', utterance: '', route: 'text', said: 'late', answersTurn: 'old' }), []);
  notify(entry({ id: 'follow-fresh', utterance: '', route: 'text', said: 'fresh', answersTurn: 'fresh' }), []);
  await flushMatrixNotifications();
  assert.equal(sent.length, 1, 'only the fresh mapping survives');
  assert.equal(sent[0]!.content['m.relates_to'].event_id, '$fresh-root');
});

test('disabled config sends nothing and a pipeline turn still answers', async () => {
  const saved = process.env.MATRIX_ENABLED;
  process.env.MATRIX_ENABLED = 'false';
  try {
    loadConfig(true);
    reset();
    const matrix = await import('../src/matrix.js');
    const notify = (matrix as unknown as { notifyTrace(e: TraceEntry, a?: TraceEntry[]): void }).notifyTrace;
    notify(entry({ utterance: 'turn on the lights', route: 'ignore', reason: 'off' }), []);
    await flushMatrixNotifications();
    assert.equal(fetches, 0);
    assert.equal(matrixStatus(loadConfig()).enabled, false);
  } finally {
    if (saved === undefined) delete process.env.MATRIX_ENABLED;
    else process.env.MATRIX_ENABLED = saved;
    loadConfig(true);
  }
});

test('pipeline integration: a heuristic tool turn creates one thread and its follow-up replies inside it', async () => {
  reset();
  const base = defaultConfig();
  const config = {
    ...base,
    decision: { ...base.decision, backend: 'heuristic' as const, baseUrl: '', historyTurns: 0, autoStart: true },
    catalog: { ...base.catalog, haUrl: '', haToken: '' },
    upstream: { ...base.upstream, baseUrl: '', apiKey: '', model: 'test-model' },
  };
  const state = { status: 0, body: '' };
  const response = {
    headersSent: false,
    writeHead(status: number) {
      state.status = status;
      (response as { headersSent: boolean }).headersSent = true;
      return response;
    },
    write(chunk: string) {
      state.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) state.body += chunk;
      return response;
    },
  };

  const request = {
    model: 'm',
    stream: false,
    tools: [
      {
        type: 'function' as const,
        function: { name: 'HassTurnOn', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
      },
    ],
    messages: [
      { role: 'system', content: 'Available Devices:\nLiving Room Lamp (light.living_room_lamp): off' },
      { role: 'user', content: 'turn on the living room lamp' },
    ],
  };
  await handleChatCompletions(request, JSON.stringify(request), response as never, config);
  await flushMatrixNotifications();

  const toolCalls = (JSON.parse(state.body) as { choices: { message: { tool_calls?: unknown[] } }[] }).choices[0]?.message
    .tool_calls;
  assert.ok(toolCalls && toolCalls.length > 0, 'heuristic returned a tool call');
  const toolCallId = (toolCalls[0] as { id: string }).id;
  assert.equal(roots().length, 1);
  assert.equal(roots()[0]!.content.body.includes('turn on the living room lamp'), true);
  assert.equal(replies().length, 1);
  const rootEventId = replies()[0]!.content['m.relates_to'].event_id;

  // Follow-up carrying the tool result as Home Assistant sends it.
  state.body = '';
  (response as { headersSent: boolean }).headersSent = false;
  const followUp = {
    model: 'm',
    stream: false,
    tools: request.tools,
    messages: [
      ...request.messages,
      { role: 'assistant', content: '', tool_calls: toolCalls },
      { role: 'tool', tool_call_id: toolCallId, content: 'Turned on the Living Room Lamp.' },
    ],
  };
  await handleChatCompletions(followUp, JSON.stringify(followUp), response as never, config);
  await flushMatrixNotifications();

  assert.equal(roots().length, 1, 'follow-up did not open a second thread');
  assert.equal(replies().length, 2);
  const roundReply = replies()[1]!;
  assert.equal(roundReply.content['m.relates_to'].event_id, rootEventId);
  assert.ok(roundReply.content.body.includes('Turned on the Living Room Lamp.'));

  // A new utterance in the same conversation opens a new thread.
  state.body = '';
  (response as { headersSent: boolean }).headersSent = false;
  const second = {
    ...followUp,
    messages: [
      ...followUp.messages,
      { role: 'assistant', content: 'Turned on the Living Room Lamp.' },
      { role: 'user', content: 'turn off the living room lamp' },
    ],
  };
  await handleChatCompletions(second, JSON.stringify(second), response as never, config);
  await flushMatrixNotifications();
  assert.equal(roots().length, 2);
  assert.equal(sent.filter((item) => !item.content['m.relates_to']).length, 2);
  // The second thread's action reply points at the second root, not the first.
  const secondRootIndex = sent.findIndex(
    (item) => !item.content['m.relates_to'] && item.content.body.includes('turn off the living room lamp'),
  );
  assert.ok(secondRootIndex >= 0);
  const secondRootEvent = `$event${secondRootIndex + 1}`;
  const laterReplies = sent
    .slice(secondRootIndex + 1)
    .filter((item) => item.content['m.relates_to']?.event_id === secondRootEvent);
  assert.ok(laterReplies.length > 0, 'second uttance has its own action reply');
});
