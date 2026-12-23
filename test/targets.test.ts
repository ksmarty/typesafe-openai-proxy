import assert from 'node:assert/strict';
import test from 'node:test';

import { catalogFromPrompt, mentionedTargets } from '../src/catalog.js';
import { defaultConfig, type Config } from '../src/config.js';
import { extract } from '../src/extract.js';
import { actionQuestion, buildQuestions, NO_AREA, NO_SINGLE_ENTITY, Q } from '../src/questions.js';
import { route } from '../src/router.js';
import { inventoryFor } from '../src/toolcall.js';
import type { Answer, Catalog, OpenAITool } from '../src/types.js';

const SLOTS = ['name', 'area', 'floor', 'domain', 'device_class'].reduce<Record<string, unknown>>(
  (all, slot) => ({ ...all, [slot]: { type: 'string' } }),
  {},
);

// The slots Home Assistant actually offers: without `domain` there is no whole-house call.
const TOOLS: OpenAITool[] = ['HassTurnOn', 'HassTurnOff', 'HassGetState'].map((name) => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object', properties: SLOTS, required: [] } },
}));

const HOME = catalogFromPrompt(
  [
    '## Kitchen',
    '- Kitchen Lights (light.kitchen_lights): off',
    '- Kitchen Ceiling (light.kitchen_ceiling): off',
    '## Living Room',
    '- Living Room Lights (light.living_room_lights): off',
    '- Living Room TV (media_player.living_room): off',
  ].join('\n'),
);

function config(): Config {
  const base = defaultConfig();
  return {
    ...base,
    decision: { ...base.decision, autoStart: true },
    // "Here" resolves through the area the device reports, exactly as configured.
    catalog: { ...base.catalog, haUrl: '', haToken: '', defaultArea: 'Living Room' },
  };
}

function routeFor(utterance: string, answers: Record<string, Answer>, options: { deviceId?: string; catalog?: Catalog } = {}) {
  const catalog = options.catalog ?? HOME;
  const extraction = extract(utterance, { entityNames: catalog.entities.map((entity) => entity.name) });
  const built = buildQuestions(catalog, extraction, { maxOptions: 40 });
  return route({
    utterance,
    catalog,
    answers,
    built,
    extraction,
    config: config(),
    inventory: inventoryFor(TOOLS),
    deviceId: options.deviceId,
  });
}

test('a device inside the room it names is one target, not two', () => {
  const targets = mentionedTargets(HOME, 'turn on the kitchen lights');
  assert.deepEqual(targets.map((entry) => entry.kind), ['area']);
  assert.equal(targets[0]?.name, 'Kitchen');
});

test('two rooms in one sentence are two targets', () => {
  const targets = mentionedTargets(HOME, 'turn on the kitchen and living room lights');
  assert.deepEqual(targets.map((entry) => entry.name).sort(), ['Kitchen', 'Living Room']);
});

test('a request for two rooms becomes one call per room, never one room only', () => {
  const result = routeFor('turn on the kitchen and living room lights', {
    [Q.category]: { type: 'choice', choice: 'command', probabilities: { command: 0.99 }, confidence: 0.99 },
    [Q.compound]: { type: 'noul', noul: 0.2 },
    [Q.scope]: { type: 'choice', choice: 'area', probabilities: { area: 0.92, single: 0.06 }, confidence: 0.92 },
    [Q.targetArea]: { type: 'choice', choice: 'area_kitchen', probabilities: { area_kitchen: 0.6, area_living_room: 0.4 }, confidence: 0.6 },
    [Q.targetDomain]: { type: 'choice', choice: 'light', probabilities: { light: 1 }, confidence: 1 },
    [actionQuestion('light')]: { type: 'choice', choice: 'turn_on', probabilities: { turn_on: 1 }, confidence: 1 },
  });
  assert.equal(result.plan.kind, 'calls');
  if (result.plan.kind !== 'calls') return;
  assert.equal(result.plan.calls.length, 2);
  assert.deepEqual(
    result.plan.calls.map((call) => call.args.area).sort(),
    ['Kitchen', 'Living Room'],
  );
});

test('"all the lights" is not pulled back into the room the device sits in', () => {
  const result = routeFor('turn on all the lights', {
    [Q.category]: { type: 'choice', choice: 'command', probabilities: { command: 0.99 }, confidence: 0.99 },
    [Q.compound]: { type: 'noul', noul: 0.05 },
    [Q.scope]: { type: 'choice', choice: 'whole_house', probabilities: { whole_house: 0.9, area: 0.05 }, confidence: 0.9 },
    [Q.hereRelative]: { type: 'noul', noul: 0.95 },
    [Q.targetArea]: { type: 'choice', choice: 'area_living_room', probabilities: { area_living_room: 0.7 }, confidence: 0.7 },
    [Q.targetDomain]: { type: 'choice', choice: 'light', probabilities: { light: 1 }, confidence: 1 },
    [actionQuestion('light')]: { type: 'choice', choice: 'turn_on', probabilities: { turn_on: 1 }, confidence: 1 },
  });
  assert.equal(result.plan.kind, 'tool');
  if (result.plan.kind !== 'tool') return;
  assert.equal(result.plan.tool, 'HassTurnOn');
  assert.equal((result.plan.args as Record<string, unknown>).area, undefined);
  assert.equal((result.plan.args as Record<string, unknown>).domain, 'light');
});

test('a plain room request still acts on the room', () => {
  const result = routeFor('turn on the kitchen ceiling', {
    [Q.category]: { type: 'choice', choice: 'command', probabilities: { command: 0.99 }, confidence: 0.99 },
    [Q.compound]: { type: 'noul', noul: 0.03 },
    [Q.scope]: { type: 'choice', choice: 'single', probabilities: { single: 0.9 }, confidence: 0.9 },
    [Q.targetEntity]: { type: 'choice', choice: 'e_kitchen_ceiling', probabilities: { e_kitchen_ceiling: 0.9 }, confidence: 0.9 },
    [Q.targetDomain]: { type: 'choice', choice: 'light', probabilities: { light: 1 }, confidence: 1 },
    [actionQuestion('light')]: { type: 'choice', choice: 'turn_on', probabilities: { turn_on: 1 }, confidence: 1 },
  });
  assert.equal(result.plan.kind, 'tool');
  if (result.plan.kind !== 'tool') return;
  assert.equal((result.plan.args as Record<string, unknown>).name, 'light.kitchen_ceiling');
});

test('"the lights" spoken in a room still means that room', () => {
  const result = routeFor('turn on the lights', {
    [Q.category]: { type: 'choice', choice: 'command', probabilities: { command: 0.99 }, confidence: 0.99 },
    [Q.compound]: { type: 'noul', noul: 0.07 },
    [Q.scope]: { type: 'choice', choice: 'whole_house', probabilities: { whole_house: 0.62, area: 0.37 }, confidence: 0.62 },
    [Q.hereRelative]: { type: 'noul', noul: 0.95 },
    [Q.targetArea]: { type: 'choice', choice: 'area_living_room', probabilities: { area_living_room: 0.58 }, confidence: 0.58 },
    [Q.targetDomain]: { type: 'choice', choice: 'light', probabilities: { light: 1 }, confidence: 1 },
    [actionQuestion('light')]: { type: 'choice', choice: 'turn_on', probabilities: { turn_on: 1 }, confidence: 1 },
  });
  assert.equal(result.plan.kind, 'tool');
  if (result.plan.kind !== 'tool') return;
  assert.equal((result.plan.args as Record<string, unknown>).area, 'Living Room');
});

// ---------------------------------------------------------------------------
// Lists: a to-do list is a target, whatever the scope question calls it
// ---------------------------------------------------------------------------

const LIST_HOME = catalogFromPrompt(
  [
    '## Kitchen',
    '- Kitchen Lights (light.kitchen_lights): off',
    '- Shopping list (todo.shopping_list): 2 items',
  ].join('\n'),
);

const LIST_TOOLS: OpenAITool[] = [
  {
    type: 'function',
    function: {
      name: 'HassListAddItem',
      description: 'Add an item to a list',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' }, item: { type: 'string' } },
        required: ['name', 'item'],
      },
    },
  },
];

function routeList(utterance: string, answers: Record<string, Answer>) {
  const extraction = extract(utterance, { entityNames: LIST_HOME.entities.map((entity) => entity.name) });
  const built = buildQuestions(LIST_HOME, extraction, { maxOptions: 40 });
  return route({
    utterance,
    catalog: LIST_HOME,
    answers,
    built,
    extraction,
    config: config(),
    inventory: inventoryFor(LIST_TOOLS),
  });
}

/** The answers production gave "Add Toilet Bowl Cleaner to the shopping list." (debug bundle). */
const LIST_ANSWERS: Record<string, Answer> = {
  [Q.category]: {
    type: 'choice',
    choice: 'command',
    probabilities: { command: 0.98, query: 0.01, unclear: 0.01 },
    confidence: 0.98,
  },
  [Q.compound]: { type: 'noul', noul: 0.03 },
  // A shopping list reads as paperwork, not a device, so the model says nothing is targeted —
  // and the gate passes on that answer. The device the sentence names is better evidence.
  [Q.scope]: {
    type: 'choice',
    choice: 'not_a_target',
    probabilities: { not_a_target: 0.57, single: 0.39, area: 0.03, whole_house: 0.01 },
    confidence: 0.57,
    margin: 0.18,
  },
  [Q.targetEntity]: {
    type: 'choice',
    choice: NO_SINGLE_ENTITY,
    probabilities: { [NO_SINGLE_ENTITY]: 0.7, e_shopping_list: 0.3 },
    confidence: 0.7,
  },
  [Q.targetDomain]: {
    type: 'choice',
    choice: 'todo',
    probabilities: { todo: 0.9, light: 0.08, media_player: 0.02 },
    confidence: 0.9,
  },
  [actionQuestion('todo')]: {
    type: 'choice',
    choice: 'add_item',
    probabilities: { add_item: 0.97, complete_item: 0.02, remove_item: 0.01 },
    confidence: 0.97,
  },
};

test('a list named outright is a target even when the scope answer says nothing is', () => {
  const result = routeList('add toilet bowl cleaner to the shopping list', LIST_ANSWERS);
  assert.equal(result.plan.kind, 'tool', `expected a call, got ${result.plan.kind}: ${result.reason}`);
  if (result.plan.kind !== 'tool') return;
  assert.equal(result.plan.tool, 'HassListAddItem');
  assert.deepEqual(result.plan.args, { name: 'todo.shopping_list', item: 'toilet bowl cleaner' });
  assert.equal(result.plan.domain, 'todo');
  const scopeGate = result.gates.find((gate) => gate.question === Q.scope);
  assert.match(scopeGate?.note ?? '', /device "Shopping List" named in the sentence/);
});

test('a sentence that names no device is still the model\'s to answer', () => {
  const result = routeList('add stamps to my list', LIST_ANSWERS);
  assert.equal(result.plan.kind, 'forward');
  assert.match(result.reason, /nothing in the home is targeted/);
});


// ---------------------------------------------------------------------------
// "Turn on the lights.": the scope answer was a hair under the line
// ---------------------------------------------------------------------------

const HERE_ANSWERS: Record<string, Answer> = {
  [Q.category]: { type: 'choice', choice: 'command', probabilities: { command: 0.97 }, confidence: 0.97 },
  [Q.compound]: { type: 'noul', noul: 0.04 },
  // The production trace: area .54, margin .10 — under threshold .55 and minMargin .15.
  [Q.scope]: { type: 'choice', choice: 'area', probabilities: { area: 0.54, single: 0.44, whole_house: 0.02 }, confidence: 0.54, margin: 0.1 },
  [Q.hereRelative]: { type: 'noul', noul: 0.92 },
  [Q.targetDomain]: { type: 'choice', choice: 'light', probabilities: { light: 0.99 }, confidence: 0.99 },
  [actionQuestion('light')]: { type: 'choice', choice: 'turn_on', probabilities: { turn_on: 0.98 }, confidence: 0.98 },
};

test('"turn on the lights" a hundredth under the line lands in the speaker\'s room', () => {
  const result = routeFor('turn on the lights', HERE_ANSWERS);
  assert.equal(result.plan.kind, 'tool', result.reason);
  if (result.plan.kind !== 'tool') return;
  assert.equal((result.plan.args as Record<string, unknown>).area, 'Living Room');
  const scopeGate = result.gates.find((entry) => entry.question === Q.scope);
  assert.match(scopeGate?.note ?? '', /here/);
});

test('the room comes from the satellite that heard it, not from the configured default', () => {
  // The device registry says this satellite sits in the Kitchen; the config says Living Room.
  const withDevice: Catalog = { ...HOME, devices: [{ id: 'sat-kitchen', name: 'Kitchen Satellite', areaId: 'area_kitchen' }] };
  const result = routeFor('turn on the lights', HERE_ANSWERS, { deviceId: 'sat-kitchen', catalog: withDevice });
  assert.equal(result.plan.kind, 'tool', result.reason);
  if (result.plan.kind !== 'tool') return;
  assert.equal((result.plan.args as Record<string, unknown>).area, 'Kitchen');
});

test('without a "here" signal a scope under the line is still the model\'s to decide', () => {
  const result = routeFor('turn on the lights', {
    ...HERE_ANSWERS,
    [Q.hereRelative]: { type: 'noul', noul: 0.1 },
  });
  assert.equal(result.plan.kind, 'forward');
});
