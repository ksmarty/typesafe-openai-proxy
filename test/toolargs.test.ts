import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';

import { defaultConfig } from '../src/config.js';
import { forwardUpstream } from '../src/respond.js';
import { coerceToolArguments, offeredToolSchemas } from '../src/toolargs.js';

const SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    area: { type: 'string' },
    domain: { type: 'string' },
    brightness: { type: 'number' },
  },
  required: ['name'],
};

const SCHEMAS = new Map([['HassTurnOn', SCHEMA]]);

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'HassTurnOn',
      description: 'Turn something on',
      parameters: SCHEMA,
    },
  },
];

test('arguments a model sent in the wrong shape are corrected when the fix is clear', () => {
  const call = coerceToolArguments('HassTurnOn', { name: 'Lamp', domain: ['light'], brightness: '128' }, SCHEMAS);
  assert.deepEqual(call, {
    ok: true,
    name: 'HassTurnOn',
    arguments: JSON.stringify({ name: 'Lamp', domain: 'light', brightness: 128 }),
  });

  // A number where a string was declared is how "remind me at 6" arrives.
  const hour = coerceToolArguments('HassTurnOn', { name: 'Lamp', area: 6 }, SCHEMAS);
  assert.equal(hour.ok, true);
  if (hour.ok) assert.deepEqual(JSON.parse(hour.arguments), { name: 'Lamp', area: '6' });
});

test('a call that cannot be made valid is refused with what was wrong', () => {
  const unknown = coerceToolArguments('HassTurnOn', { light: true }, SCHEMAS);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.reason, /unknown parameter "light"/);

  const missing = coerceToolArguments('HassTurnOn', { area: 'Kitchen' }, SCHEMAS);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /missing the required parameter "name"/);

  const wrong = coerceToolArguments('HassTurnOn', { name: ['a', 'b'] }, SCHEMAS);
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.reason, /"name" was a list where string was expected/);

  const notOffered = coerceToolArguments('HassExplode', {}, SCHEMAS);
  assert.equal(notOffered.ok, false);
  if (!notOffered.ok) assert.match(notOffered.reason, /not one of the tools offered/);
});

test('without a tool list in the request nothing is rejected', () => {
  assert.equal(coerceToolArguments('HassTurnOff', { anything: 1 }, new Map()).ok, true);
  assert.equal(offeredToolSchemas('{}').size, 0);
  assert.equal(offeredToolSchemas(JSON.stringify({ tools: TOOLS })).get('HassTurnOn')?.required?.[0], 'name');
});

// --- the wire ---------------------------------------------------------------

async function upstreamAnswering(body: string, contentType = 'application/json') {
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': contentType });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function fakeResponse() {
  const state = { status: 0, body: '' };
  const response = {
    headersSent: false,
    writeHead(status: number) {
      state.status = status;
      response.headersSent = true;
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
  return { state, response: response as never };
}

function configFor(url: string) {
  const base = defaultConfig();
  return { ...base, upstream: { ...base.upstream, baseUrl: url, apiKey: '', model: 'test-model' } };
}

const JSON_CALL = (args: string) =>
  JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'HassTurnOn', arguments: args } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });

const REQUEST = JSON.stringify({
  model: 'm',
  stream: false,
  tools: TOOLS,
  messages: [{ role: 'user', content: 'turn on the lights' }],
});

test('a plain completion gets its tool arguments corrected before Home Assistant sees them', async () => {
  const upstream = await upstreamAnswering(
    JSON_CALL(JSON.stringify({ name: 'Living Room', domain: ['light'], brightness: '80' })),
  );
  try {
    const { state, response } = fakeResponse();
    const body = JSON.parse(REQUEST);
    await forwardUpstream(body, REQUEST, response, configFor(upstream.url));
    const sent = JSON.parse(state.body) as { choices: { message: { tool_calls: { function: { arguments: string } }[] } }[] };
    const args = JSON.parse(sent.choices[0]!.message.tool_calls[0]!.function.arguments) as Record<string, unknown>;
    assert.deepEqual(args, { name: 'Living Room', domain: 'light', brightness: 80 });
  } finally {
    await upstream.close();
  }
});

test('a plain completion with a malformed call becomes a spoken refusal instead', async () => {
  const upstream = await upstreamAnswering(JSON_CALL(JSON.stringify({ light: 'Living Room' })));
  try {
    const { state, response } = fakeResponse();
    await forwardUpstream(JSON.parse(REQUEST), REQUEST, response, configFor(upstream.url));
    const sent = JSON.parse(state.body) as { choices: { message: { content?: string; tool_calls?: unknown } }[] };
    assert.equal(sent.choices[0]!.message.tool_calls, undefined);
    assert.match(sent.choices[0]!.message.content ?? '', /couldn't run that/);
    assert.match(sent.choices[0]!.message.content ?? '', /unknown parameter "light"/);
  } finally {
    await upstream.close();
  }
});

test('a streamed completion is rewritten on the way past', async () => {
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const sse =
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'HassTurnOn', arguments: '{"name":"Lamp","domain":' } }] }) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: '["light"]}' } }] }) +
    chunk({}, 'tool_calls') +
    'data: [DONE]\n\n';
  const upstream = await upstreamAnswering(sse, 'text/event-stream');
  try {
    const { state, response } = fakeResponse();
    await forwardUpstream({ ...JSON.parse(REQUEST), stream: true }, REQUEST, response, configFor(upstream.url));
    const lines = state.body.split('\n').filter((line) => line.startsWith('data:') && !line.includes('[DONE]'));
    const calls = lines
      .map((line) => JSON.parse(line.slice(5).trim()) as { choices: { delta: { tool_calls?: { function: { arguments: string } }[] } }[] })
      .flatMap((parsed) => parsed.choices[0]?.delta.tool_calls ?? []);
    assert.equal(calls.length, 1, state.body);
    assert.deepEqual(JSON.parse(calls[0]!.function.arguments), { name: 'Lamp', domain: 'light' });
    assert.match(state.body, /data: \[DONE\]/);
  } finally {
    await upstream.close();
  }
});

test('a streamed completion with a malformed call speaks the refusal and sends no tool call', async () => {
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const sse =
    chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'HassTurnOn', arguments: '{"light":true}' } }] }) +
    chunk({}, 'tool_calls') +
    'data: [DONE]\n\n';
  const upstream = await upstreamAnswering(sse, 'text/event-stream');
  try {
    const { state, response } = fakeResponse();
    await forwardUpstream({ ...JSON.parse(REQUEST), stream: true }, REQUEST, response, configFor(upstream.url));
    assert.doesNotMatch(state.body, /"tool_calls"/);
    assert.match(state.body, /couldn't run that/);
  } finally {
    await upstream.close();
  }
});
