import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';

import { judgeAddressee } from '../src/addressee.js';
import { catalogFromPrompt, clearCatalogCache } from '../src/catalog.js';
import { ROUTER_MODEL, defaultConfig, type Config } from '../src/config.js';
import { addresseeVerdict, runPipeline } from '../src/pipeline.js';
import { Q } from '../src/questions.js';
import { handleChatCompletions } from '../src/pipeline.js';
import { stats, trace } from '../src/state.js';
import type { Answer, OpenAITool } from '../src/types.js';

// The tolerant parser reads `- Name: domain.object_id (area: X)` as well as
// `- Name (domain.object_id): state`, so use the shape hass_local_openai_llm actually sends.
const PROMPT = [
  '# Available Devices',
  '- Kitchen Ceiling: light.kitchen_ceiling (area: Kitchen)',
  '- Living Room Lamp: light.living_room_lamp (area: Living Room)',
  '- Front Door: lock.front_door (area: Hall)',
].join('\n');

const HOME = catalogFromPrompt(PROMPT);

const TOOLS: OpenAITool[] = ['HassTurnOn', 'HassTurnOff', 'HassGetState'].map((name) => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object', properties: { name: { type: 'string' } }, required: [] } },
}));

function config(): Config {
  const base = defaultConfig();
  return {
    ...base,
    decision: { ...base.decision, backend: 'heuristic', baseUrl: '', historyTurns: 0, autoStart: true },
    catalog: { ...base.catalog, haUrl: '', haToken: '' },
  };
}

async function decide(text: string, override: Partial<Config> = {}) {
  clearCatalogCache();
  const active = { ...config(), ...override } as Config;
  return runPipeline(
    { model: 'test', messages: [{ role: 'user', content: text }], tools: TOOLS },
    text,
    PROMPT,
    active,
  );
}

// --- the local reader ------------------------------------------------------

test('a remark between people is not addressed to the assistant', () => {
  for (const text of [
    'did you see the game last night',
    'my wife says the door is still open',
    'I should probably fix that door at some point',
    'we need to get the boiler serviced',
    'it is getting late',
    'the neighbours are being loud again',
  ]) {
    const verdict = judgeAddressee(text, HOME);
    assert.equal(verdict.addressed, false, `"${text}" should read as a remark`);
  }
});

test('a request in any of its usual shapes is addressed', () => {
  for (const text of [
    'turn on the kitchen ceiling',
    'is the front door locked',
    'what is the temperature',
    'make it brighter',
    'thank you',
    'yes',
    'ignore that',
    'kitchen off',
  ]) {
    const verdict = judgeAddressee(text, HOME);
    assert.notEqual(verdict.addressed, false, `"${text}" must not be silenced`);
  }
});

test('a command with a verb is addressed even when it is short and names nothing', () => {
  assert.equal(judgeAddressee('close it', HOME).addressed, true);
  assert.equal(judgeAddressee('turn it off', HOME).addressed, true);
});

test('an unreadable sentence is left alone rather than silenced', () => {
  // The reader only says "no" when the sentence is plainly a remark; everything else is
  // "unknown", which means the request is forwarded exactly as before.
  const verdict = judgeAddressee('the thing about tuesdays', HOME);
  assert.equal(verdict.addressed, null);
});

test('an instruction verb only counts at the front, and a pronoun alone is not a remark', () => {
  // "run" in the middle of a sentence is narration, not a request aimed at the assistant.
  const middle = judgeAddressee('the sign said to run it twice', HOME);
  assert.equal(middle.addressed, null);
  assert.equal(middle.notAddressed, 0.5);
  // "close that door" opens with the verb, so it is an instruction even though "that" points
  // at something only the room can see.
  assert.equal(judgeAddressee('close that door', HOME).addressed, true);
  assert.equal(judgeAddressee('is it still on', HOME).addressed, true);
});

// --- the verdict -----------------------------------------------------------

test('either reader calling a remark silences the turn; only both wavering forwards it', () => {
  const active = config();
  const remark: Record<string, Answer> = { [Q.addressed]: { type: 'noul', noul: 0.1 } };
  const addressed: Record<string, Answer> = { [Q.addressed]: { type: 'noul', noul: 0.95 } };
  const wavering: Record<string, Answer> = { [Q.addressed]: { type: 'noul', noul: 0.5 } };

  // A confident model suffices: 0.1 addressed is a remark even on a command.
  assert.equal(addresseeVerdict(active, 'turn on the kitchen ceiling', HOME, remark).silent, true);
  // A confident model is not required: the local reader's "a plan between people" silences it.
  assert.equal(addresseeVerdict(active, 'we should fix that door', HOME, addressed).silent, true);
  // With neither reader calling it, a forwarded turn stays forwarded.
  assert.equal(addresseeVerdict(active, 'let us watch the game', HOME, addressed).silent, false);
  // Both wavering on a sentence the local reader reads as a plan: the local reader decides.
  assert.equal(addresseeVerdict(active, 'we should fix that door', HOME, wavering).silent, true);
  assert.equal(addresseeVerdict(active, 'did you see the game last night', HOME, wavering).silent, true);
  // Both wavering on a command: forwarded.
  assert.equal(addresseeVerdict(active, 'turn on the kitchen ceiling', HOME, wavering).silent, false);
});

test('switching listening off disables the judgement entirely', () => {
  const active = config();
  active.listening = { ...active.listening, enabled: false };
  const answers: Record<string, Answer> = { [Q.addressed]: { type: 'noul', noul: 0 } };
  assert.equal(addresseeVerdict(active, 'did you see the game', HOME, answers).silent, false);
});

test('the local reader can be switched off while the feature stays on', () => {
  const active = config();
  active.listening = { ...active.listening, local: false };
  assert.equal(addresseeVerdict(active, 'did you see the game last night', HOME).silent, false);
});

// --- the turn --------------------------------------------------------------

test('an overheard remark is answered with silence, not forwarded', async () => {
  const before = stats.ignored;
  const result = await decide('did you see the game last night');
  assert.equal(result.route.plan.kind, 'ignore', JSON.stringify(result.route.plan));
  assert.equal(result.route.plan.kind === 'ignore' ? result.route.plan.silence : '', '[pause:1.5s]');
  assert.match(result.entry.reason, /not addressed/);
  assert.equal(result.entry.route, 'ignore');
  assert.equal(stats.ignored, before + 1);
});

test('a command is still a command', async () => {
  const result = await decide('turn on the kitchen ceiling');
  assert.equal(result.route.plan.kind, 'tool', JSON.stringify(result.route.plan));
});

test('a request the fast path cannot read is still forwarded when it was addressed', async () => {
  const result = await decide('write me a poem about the sea');
  assert.equal(result.route.plan.kind, 'forward', JSON.stringify(result.route.plan));
});

test('an unclear fragment that names and asks for nothing is silenced instead of forwarded', async () => {
  const result = await decide('on the table');
  assert.equal(result.route.plan.kind, 'ignore', JSON.stringify(result.route.plan));
  assert.match(result.route.plan.kind === 'ignore' ? result.route.plan.reason : '', /unclear/);
});

test('a decided turn records the addressee reading without letting it override the plan', async () => {
  const result = await decide('turn on the kitchen ceiling');
  assert.equal(result.route.plan.kind, 'tool', JSON.stringify(result.route.plan));
  const gate = result.entry.gates.find((entry) => entry.question === Q.addressed);
  assert.ok(gate, JSON.stringify(result.entry.gates));
  assert.equal(gate?.passed, true);
  assert.match(gate?.note ?? '', /without the addressee gate/);
});

test('a pass-through install still silences a remark it overheard', async () => {
  clearCatalogCache();
  const active = config();
  // No decision backend at all, and the request named the router model: no model is asked on
  // this path, so the local reader is the only thing between an overheard sentence and the
  // model server.
  active.decision = { ...active.decision, backend: 'none' };
  const session = (content: string) => ({
    model: ROUTER_MODEL,
    messages: [{ role: 'user' as const, content }],
    tools: TOOLS,
  });
  const overheard = await runPipeline(session('did you see the game last night'), 'did you see the game last night', PROMPT, active);
  assert.equal(overheard.route.plan.kind, 'ignore', JSON.stringify(overheard.route.plan));

  const forwarded = await runPipeline(session('put the kettle on'), 'put the kettle on', PROMPT, active);
  assert.equal(forwarded.route.plan.kind, 'forward', JSON.stringify(forwarded.route.plan));
});

test('a turn that carries no tool schemas is still judged', async () => {
  clearCatalogCache();
  const session = (content: string) => ({
    model: 'gpt-4o',
    messages: [{ role: 'user' as const, content }],
    tools: [],
  });
  // Nothing can be called without tool schemas, so the request is forwarded as-is — but an
  // overheard remark still is not.
  const overheard = await runPipeline(
    session('my wife says the door is still open'),
    'my wife says the door is still open',
    PROMPT,
    config(),
  );
  assert.equal(overheard.route.plan.kind, 'ignore', JSON.stringify(overheard.route.plan));

  const forwarded = await runPipeline(session('write me a poem about the sea'), 'write me a poem about the sea', PROMPT, config());
  assert.equal(forwarded.route.plan.kind, 'forward', JSON.stringify(forwarded.route.plan));
});

// --- the response ----------------------------------------------------------

test('the silence text is what actually comes back over the wire', async () => {
  clearCatalogCache();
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
  const active = config();
  active.decision = { ...active.decision, backend: 'none' };
  const body = {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'did you see the game last night' }],
    tools: TOOLS,
  };
  await handleChatCompletions(body as never, JSON.stringify(body), response as never, active);
  assert.equal(state.status, 200);
  assert.match(state.body, /\[pause:1\.5s\]/, `expected the pause marker, got: ${state.body.slice(0, 300)}`);
  assert.match(state.body, /chat\.completion/);
  const entry = trace[trace.length - 1];
  assert.equal(entry?.route, 'ignore');
  assert.equal(entry?.utterance, 'did you see the game last night');
});


// --- acknowledgements --------------------------------------------------------

test('bare acknowledgements and sign-offs are silenced locally, not forwarded', async () => {
  for (const text of ['Yeah.', 'Oh, yeah.', 'Thank you.', 'Bye.', "We'll see you next time."]) {
    const result = await decide(text);
    assert.equal(result.route.plan.kind, 'ignore', `"${text}": ${JSON.stringify(result.route.plan)}`);
    assert.match(result.entry.reason, /acknowledgement/);
    assert.equal(result.entry.route, 'ignore');
  }
  // A sentence that uses the same words around a command is still a command, and a
  // question still goes where questions go.
  const command = await decide('turn on the kitchen ceiling');
  assert.equal(command.route.plan.kind, 'tool', JSON.stringify(command.route.plan));
});

// --- the addressee read in the trace ----------------------------------------

async function answerStub(answers: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: 'jev-test', answers, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1/systemone`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('a forwarded turn keeps the addressee reading in its trace, not only on refused ones', async () => {
  const stub = await answerStub({
    category: {
      type: 'choice',
      choice: 'command',
      probabilities: { command: 0.96, query: 0.02, information: 0.01, cancel: 0.0, unclear: 0.01 },
      confidence: 0.96,
    },
    compound: { type: 'noul', noul: 0.03 },
    scope: { type: 'choice', choice: 'not_a_target', probabilities: { not_a_target: 0.9 }, confidence: 0.9, margin: 0.8 },
    addressed: { type: 'noul', noul: 0.92 },
  });
  try {
    const result = await decide('Add toilet bowl cleaner to the shopping list.', {
      decision: {
        ...config().decision,
        backend: 'systemone',
        baseUrl: stub.url,
        model: 'jev-test',
        apiKey: '',
        cache: false,
      },
    });
    assert.equal(result.route.plan.kind, 'forward', JSON.stringify(result.route.plan));
    const gate = result.entry.gates.find((entry) => entry.question === Q.addressed);
    assert.ok(gate, 'the addressee reading is recorded on the forwarded trace');
    assert.equal(gate?.probability, 0.92);
    assert.equal(gate?.threshold, 0.25);
    assert.equal(gate?.passed, true);
    assert.match(gate?.note ?? '', /92%/);
  } finally {
    await stub.close();
  }
});
