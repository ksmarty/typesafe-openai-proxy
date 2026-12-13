/**
 * The weather, in the forecast service's words.
 *
 * Three things are pinned here: the reader (which sentences are a question about the weather
 * and which are about the house, a command, or another city), the answer (the summary the
 * service wrote, for the time frame that was asked about), and the failure path (no key, an
 * error, a timeout — the module answers nothing and the turn is forwarded as before).
 *
 * A stub Pirate Weather server stands in for the real one, so the shape of the reply is the
 * shape the API actually returns and no test depends on the network.
 */

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';

import { defaultConfig, type Config } from '../src/config.js';
import { clearCatalogCache } from '../src/catalog.js';
import { fastPathStatus, runPipeline } from '../src/pipeline.js';
import {
  clearWeatherCache,
  conditionPhrase,
  coordinatesFor,
  readWeatherQuestion,
  reportFromHomeAssistant,
  requestedSummaryLanguage,
  resetWeatherAnswerRotation,
  restOfDaySummary,
  summaryLanguage,
  unitsFor,
  weekSummary,
  weatherAnswer,
  weatherEnabled,
  weatherFor,
  weatherProvider,
  type WeatherReport,
} from '../src/weather.js';
import type { OpenAITool } from '../src/types.js';

/** A reply shaped like the real one, with the parts this feature reads. */
const REPORT: WeatherReport = {
  currently: { summary: 'Light Rain', temperature: 6.72, apparentTemperature: 3.65, icon: 'rain' },
  minutely: { summary: 'Flurries for the hour.' },
  hourly: { summary: 'Possible light rain until tonight and foggy starting tonight.' },
  daily: {
    summary: 'Light rain on Wednesday and Thursday, with highs dipping to 6°C on Tuesday.',
    data: [
      {
        summary: 'Possible light rain until night and foggy overnight.',
        temperatureHigh: 9.2,
        temperatureLow: 4.8,
      },
      { summary: 'Misty until afternoon, returning overnight.', temperatureHigh: 9.3, temperatureLow: 3.2 },
    ],
  },
  timezone: 'Europe/Amsterdam',
  flags: { units: 'si' },
};

// --- what is a question about the weather ---------------------------------

test('a question about the weather outside is read as one', () => {
  const expected: [string, string][] = [
    ['what is the weather like?', 'now'],
    ['whats the weather?', 'now'],
    ['how is the weather?', 'now'],
    ['is it raining?', 'now'],
    ['is it going to rain?', 'next_hour'],
    ['will it rain?', 'next_hour'],
    ['will it rain tomorrow?', 'tomorrow'],
    ['what is the forecast for tomorrow?', 'tomorrow'],
    ['is it going to rain today?', 'today'],
    ['what is the forecast?', 'now'],
    ['will it snow tonight?', 'tonight'],
    ['what is the weather this week?', 'week'],
    ['what is the forecast for the week ahead?', 'week'],
    ['is it going to rain in the next hour?', 'next_hour'],
    ['what is the weather like this afternoon?', 'rest_of_day'],
    ['is it windy outside?', 'now'],
    ['is it cold outside?', 'now'],
    ['rain tomorrow?', 'tomorrow'],
    ['so is it going to rain?', 'next_hour'],
    ['do you think it will snow tomorrow?', 'tomorrow'],
    ['how is it outside, rain or snow?', 'now'],
  ];
  for (const [text, subject] of expected) {
    const read = readWeatherQuestion(text);
    assert.ok(read, `"${text}" should be a weather question`);
    assert.equal(read!.subject, subject, `"${text}" should be about ${subject}`);
  }
});

test('a sentence that is about the house, a command or another city is not', () => {
  const house = ['Bedroom', 'Desk Lamp', 'Thermostat'];
  for (const text of [
    'is the bedroom warm?',
    'what is the temperature in the bedroom?',
    'is the thermostat set to 21?',
    'set the thermostat to 21 degrees',
    'close the blinds, it is sunny outside',
    'turn on the heating',
    'it is raining outside',
    'what is the weather in Amsterdam?',
    'what is the weather in London?',
    'is it raining in Paris?',
    'the weather was lovely yesterday',
    'what is the temperature?',
    // A weather word mentioned on the way to a different question is not the question.
    "and her hair, but there's no snow, so is it dandruff?",
    'my hair looks like snow, is it dandruff?',
    'the snow was awful yesterday, was it not?',
  ]) {
    assert.equal(readWeatherQuestion(text, house), null, `"${text}" should not be read as a weather question`);
  }
});

test('the summary language follows the request, and only when the service writes in it', () => {
  assert.equal(summaryLanguage('nl-NL'), 'nl');
  assert.equal(summaryLanguage('en'), 'en');
  assert.equal(summaryLanguage('zh-CN'), 'zh');
  assert.equal(summaryLanguage('xx'), 'en');
  assert.equal(summaryLanguage(undefined), 'en');
});

test('units follow the locale, and a pinned choice always wins', () => {
  const config = (units: string): Config['weather'] => ({ ...defaultConfig().weather, units });
  assert.equal(unitsFor(config('auto'), 'en-US'), 'us');
  assert.equal(unitsFor(config('auto'), 'nl-NL'), 'si');
  assert.equal(unitsFor(config('auto'), undefined), 'si');
  assert.equal(unitsFor(config('uk'), 'en-US'), 'uk');
});

test('coordinates come from the settings, else from Home Assistant', () => {
  const base = defaultConfig().weather;
  assert.deepEqual(coordinatesFor({ ...base, latitude: 52.37, longitude: 4.9 }, { latitude: 1, longitude: 2 }), {
    latitude: 52.37,
    longitude: 4.9,
  });
  assert.deepEqual(coordinatesFor(base, { latitude: 52.37, longitude: 4.9 }), { latitude: 52.37, longitude: 4.9 });
  assert.equal(coordinatesFor({ ...base, haZoneCoordinates: false }, { latitude: 52.37, longitude: 4.9 }), null);
  assert.equal(coordinatesFor(base, null), null);
  assert.equal(coordinatesFor(base, undefined), null);
});

// --- what is said ---------------------------------------------------------

test('a question about the weather now is the service’s summary plus the temperature', () => {
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'en' }),
    'Light Rain. Currently 7°, feeling like 4°.',
  );
});

test('the temperature sentence is omitted when the summary is all there is', () => {
  assert.equal(weatherAnswer({ currently: { summary: 'Overcast.' } }, { subject: 'now' }), 'Overcast.');
  assert.equal(weatherAnswer({}, { subject: 'now' }), null);
});

test('a summary without a full stop still reads as a sentence', () => {
  assert.equal(weatherAnswer({ currently: { summary: 'Overcast' } }, { subject: 'now' }), 'Overcast.');
});

test('rain in the next hour is the minutely summary', () => {
  assert.equal(weatherAnswer(REPORT, { subject: 'next_hour' }), 'Flurries for the hour.');
});

test('today and tonight are the day summary with its range', () => {
  const answer = weatherAnswer(REPORT, { subject: 'today', language: 'en' });
  assert.ok(answer);
  assert.match(answer!, /Possible light rain until night and foggy overnight\./);
  assert.match(answer!, /A high of 9° and a low of 5°\./);
});

test('tomorrow is tomorrow’s own summary', () => {
  const answer = weatherAnswer(REPORT, { subject: 'tomorrow', language: 'en' });
  assert.equal(answer, 'Misty until afternoon, returning overnight. A high of 9° and a low of 3°.');
});

test('the week ahead is the daily summary', () => {
  assert.equal(
    weatherAnswer(REPORT, { subject: 'week' }),
    'Light rain on Wednesday and Thursday, with highs dipping to 6°C on Tuesday.',
  );
});

test('the rest of the day is the hourly summary', () => {
  assert.equal(
    weatherAnswer(REPORT, { subject: 'rest_of_day' }),
    'Possible light rain until tonight and foggy starting tonight.',
  );
});

test('a language with no temperature template says less rather than mixing languages', () => {
  const answer = weatherAnswer(REPORT, { subject: 'now', language: 'ja' });
  assert.equal(answer, 'Light Rain.');
  const dutch = weatherAnswer(REPORT, { subject: 'now', language: 'nl' });
  assert.equal(dutch, 'Light Rain. Op dit moment 7°, gevoelstemperatuur 4°.');
});

test('a pinned summary language governs the temperature sentence too', () => {
  const base = defaultConfig().weather;
  // A French summary with an English question must not produce an English temperature line.
  assert.equal(requestedSummaryLanguage({ ...base, language: 'fr' }, 'en-US'), 'fr');
  assert.equal(requestedSummaryLanguage({ ...base, language: '' }, 'nl-NL'), 'nl');
  assert.equal(requestedSummaryLanguage({ ...base, language: '' }, undefined), 'en');
  assert.equal(requestedSummaryLanguage({ ...base, language: 'xx' }, 'en'), 'en');
});

test('the style decides how much is said, and never rewords the summary', () => {
  // The default: the service's sentence, then the temperature.
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'current' }),
    'Light Rain. Currently 7°, feeling like 4°.',
  );
  // The service's sentence alone.
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'summary' }), 'Light Rain.');
  // Right now, with the day either side of it.
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'full' }),
    'Light Rain. Currently 7°, feeling like 4°. A high of 9° and a low of 5°.',
  );
  // The number first, because that is what was really asked.
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'temperature_first' }),
    'Currently 7°, feeling like 4°. Light Rain.',
  );
  // An unknown style reads as the default rather than answering with nothing.
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'shouty' }),
    'Light Rain. Currently 7°, feeling like 4°.',
  );
});

test('a style adds no half sentence in a language with no temperature template', () => {
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'ja', style: 'full' }), 'Light Rain.');
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'ja', style: 'temperature_first' }), 'Light Rain.');
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'ja', style: 'summary' }), 'Light Rain.');
});

test('the other time frames follow the same style', () => {
  assert.equal(
    weatherAnswer(REPORT, { subject: 'today', language: 'en', style: 'summary' }),
    'Possible light rain until night and foggy overnight.',
  );
  assert.equal(
    weatherAnswer(REPORT, { subject: 'tomorrow', language: 'en', style: 'temperature_first' }),
    'A high of 9° and a low of 3°. Misty until afternoon, returning overnight.',
  );
  assert.equal(weatherAnswer(REPORT, { subject: 'next_hour', language: 'en', style: 'full' }), 'Flurries for the hour.');
});

test('the natural style says it the way a person would, and rotates the wording', () => {
  const natural = (variant: number) =>
    weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'natural', variant });
  assert.equal(natural(0), "Right now it's light rain, and it's 7° out — though it feels more like 4°.");
  assert.equal(natural(1), 'Light Rain at the moment. 7° outside, feeling closer to 4°.');
  assert.equal(natural(2), "Outside right now: Light Rain. It's 7°, and it feels like 4°.");
  // Three wordings, then it starts again rather than repeating the last one forever.
  assert.equal(natural(3), natural(0));
});

test('the natural style carries the day, tomorrow and the week in the same sentence', () => {
  const natural = (subject: 'today' | 'tonight' | 'tomorrow' | 'week' | 'next_hour' | 'rest_of_day', variant: number) =>
    weatherAnswer(REPORT, { subject, language: 'en', style: 'natural', variant });
  assert.equal(
    natural('today', 0),
    "Today it's possible light rain until night and foggy overnight, with a high of 9° and a low of 5°.",
  );
  assert.equal(
    natural('tomorrow', 1),
    'For tomorrow: Misty until afternoon, returning overnight. High of 9°, low of 3°.',
  );
  assert.equal(
    natural('week', 0),
    'Looking ahead: Light rain on Wednesday and Thursday, with highs dipping to 6°C on Tuesday.',
  );
  assert.equal(natural('rest_of_day', 1), 'Later today, possible light rain until tonight and foggy starting tonight.');
  assert.equal(natural('next_hour', 1), 'In the next hour, flurries for the hour.');
});

test('a natural answer never becomes a different language', () => {
  // Dutch has its own wording, and the temperature is part of the sentence.
  assert.equal(
    weatherAnswer(REPORT, { subject: 'now', language: 'nl', style: 'natural', variant: 1 }),
    'Light Rain op dit moment. 7° buiten, gevoelstemperatuur 4°.',
  );
  // Japanese has no natural templates, so it says the plain answer instead of nothing.
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'ja', style: 'natural' }), 'Light Rain.');
});

test('an unpinned natural answer moves on from one question to the next', () => {
  resetWeatherAnswerRotation();
  const first = weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'natural' });
  const second = weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'natural' });
  assert.ok(first && second);
  assert.notEqual(first, second, 'two questions in a row should not be answered identically');
  // And the rotation is resettable, so a test can pin it again.
  resetWeatherAnswerRotation();
  assert.equal(weatherAnswer(REPORT, { subject: 'now', language: 'en', style: 'natural' }), first);
});

// --- the service ----------------------------------------------------------

let stub: Server;
let baseUrl = '';
let requested: string[] = [];
let responder: (url: string, body?: string) => { status: number; body: string } = () => ({
  status: 200,
  body: JSON.stringify(REPORT),
});

before(async () => {
  stub = createServer((request, response) => {
    // The body is collected so a POST's payload can tell the responder what was asked.
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      requested.push(request.url ?? '');
      const { status, body } = responder(request.url ?? '', Buffer.concat(chunks).toString('utf8'));
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const address = stub.address();
  baseUrl = typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : '';
});

after(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

function weatherConfig(overrides: Partial<Config['weather']> = {}): Config {
  const base = defaultConfig();
  return {
    ...base,
    weather: {
      ...base.weather,
      apiKey: 'stub-key',
      latitude: 52.3702,
      longitude: 4.8952,
      baseUrl,
      cacheMs: 600000,
      ...overrides,
    },
  };
}

test('a forecast is asked for once and reused', async () => {
  clearWeatherCache();
  requested = [];
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  const config = weatherConfig();
  const first = await weatherFor(config, { language: 'en-US' });
  const second = await weatherFor(config, { language: 'en-US' });
  assert.ok(first);
  assert.equal(second, first, 'the same report should come back from the cache');
  assert.equal(requested.length, 1, 'only one request should have been made');
  assert.match(requested[0]!, /^\/forecast\/stub-key\/52\.3702,4\.8952/);
  assert.match(requested[0]!, /units=us/);
  assert.match(requested[0]!, /lang=en/);
});

test('nothing is asked for without a key', async () => {
  clearWeatherCache();
  requested = [];
  assert.equal(await weatherFor(weatherConfig({ apiKey: '' })), null);
  assert.equal(requested.length, 0);
});

test('an error from the service answers nothing, so the turn is forwarded', async () => {
  clearWeatherCache();
  requested = [];
  responder = () => ({ status: 401, body: '{"error":"bad key"}' });
  assert.equal(await weatherFor(weatherConfig(), { language: 'en' }), null);
  assert.equal(requested.length, 1);
});

test('an unreachable service answers nothing', async () => {
  clearWeatherCache();
  assert.equal(await weatherFor(weatherConfig({ baseUrl: 'http://127.0.0.1:9' }), { language: 'en' }), null);
});

// --- through the pipeline -------------------------------------------------

const TOOLS: OpenAITool[] = ['HassTurnOn', 'HassGetCurrentTime'].map((name) => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object', properties: { name: { type: 'string' } }, required: [] } },
}));

const PROMPT = ['# Available Devices', '- Desk Lamp: light.desk_lamp (area: Office)'].join('\n');

async function ask(text: string, overrides: Partial<Config['weather']> = {}, config?: Config) {
  clearCatalogCache();
  clearWeatherCache();
  const active = config ?? weatherConfig(overrides);
  return runPipeline(
    { model: 'test', messages: [{ role: 'user', content: text }], tools: TOOLS },
    text,
    PROMPT,
    active,
  );
}

test('the pipeline answers a weather question with no model call', async () => {
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  const result = await ask('is it going to rain?');
  assert.equal(result.route.plan.kind, 'text', JSON.stringify(result.route.gates));
  if (result.route.plan.kind !== 'text') return;
  assert.equal(result.route.plan.text, 'Flurries for the hour.');
  assert.equal(result.entry.timings?.decideMs, 0);
  assert.equal(result.entry.backend, 'off');
  assert.match(result.entry.reason, /forecast service, no model call/);
  assert.equal(result.entry.category, 'query');
});

test('a weather question is answered even with no decision backend, which is the point', async () => {
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  const base = weatherConfig();
  const off: Config = { ...base, decision: { ...base.decision, backend: 'none' } };
  const result = await ask('what is the weather like?', {}, off);
  assert.equal(result.route.plan.kind, 'text');
  if (result.route.plan.kind !== 'text') return;
  assert.match(result.route.plan.text, /Light Rain/);
  assert.equal(fastPathStatus(off).ready, false, 'the fast path is off, yet the weather is answered');
});

test('a remark that mentions the weather and ends in a question is not a weather question', async () => {
  responder = haResponder();
  // From a real house: the sentence mentions snow, ends in a question, and the question is about
  // dandruff. Answering it with the outside temperature is worse than not understanding it.
  const result = await ask("And her hair, but there's no snow, so is it dandruff?", {}, haConfig());
  assert.ok(!/\bweather:/.test(result.entry.reason), `answered from the weather: ${result.entry.reason}`);
  assert.ok(!/Home Assistant, no model call/.test(result.entry.reason), result.entry.reason);
  if (result.route.plan.kind === 'text') assert.ok(!/chance|degrees|°/.test(result.route.plan.text), result.route.plan.text);

  // The weather clause carried by its own question still answers.
  const real = await ask('so is it going to rain?', {}, haConfig());
  assert.equal(real.route.plan.kind, 'text', JSON.stringify(real.route.gates));
  assert.match(real.entry.reason, /weather: next_hour/);
});

test('a question about the house is left to the decision model', async () => {
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  const result = await ask('is the desk lamp on?');
  assert.notEqual(result.entry.reason, 'the time — spoken in words, no model call');
  assert.ok(!/\bforecast service\b/.test(result.entry.reason), 'the weather must not answer a device question');
});

test('the style setting reaches what is spoken', async () => {
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  const result = await ask('what is the weather like?', { style: 'summary' });
  assert.equal(result.route.plan.kind, 'text');
  if (result.route.plan.kind !== 'text') return;
  assert.equal(result.route.plan.text, 'Light Rain.');
});

test('the natural style setting reaches what is spoken, as a sentence', async () => {
  responder = () => ({ status: 200, body: JSON.stringify(REPORT) });
  resetWeatherAnswerRotation();
  const result = await ask('what is the weather like?', { style: 'natural' });
  assert.equal(result.route.plan.kind, 'text');
  if (result.route.plan.kind !== 'text') return;
  assert.match(result.route.plan.text, /4°/);
  assert.match(result.route.plan.text, /light rain|Light Rain/);
  assert.doesNotMatch(result.route.plan.text, /Currently 7°/, 'the natural style never says it the flat way');
});

test('with no key configured nothing is fetched and the question is forwarded', async () => {
  requested = [];
  const base = defaultConfig();
  const active: Config = {
    ...base,
    decision: { ...base.decision, backend: 'heuristic', baseUrl: '', historyTurns: 0, autoStart: true },
    catalog: { ...base.catalog, haUrl: '', haToken: '' },
  };
  const result = await ask('what is the weather like?', {}, active);
  assert.equal(requested.length, 0, 'no request should have been made');
  assert.ok(!/forecast service/.test(result.entry.reason));
});

// --- the weather, in Home Assistant's words --------------------------------

/**
 * A Home Assistant weather entity, in the shapes its API returns: a state with its attributes,
 * hourly forecasts for the rest of today and daily forecasts for the days ahead. The dates are
 * fixed so the weekday names and the "until" hours are part of the pinned answer.
 */
const HA_STATE = {
  entity_id: 'weather.home',
  state: 'rainy',
  attributes: { temperature: 6.5, apparent_temperature: 3.2, friendly_name: 'Home' },
};

const HA_HOURLY = [
  {
    datetime: '2026-12-07T13:00:00+00:00',
    condition: 'rainy',
    temperature: 6.1,
    precipitation_probability: 70,
  },
  { datetime: '2026-12-07T14:00:00+00:00', condition: 'rainy', temperature: 6.0 },
  { datetime: '2026-12-07T15:00:00+00:00', condition: 'cloudy', temperature: 6.2 },
  { datetime: '2026-12-07T16:00:00+00:00', condition: 'cloudy', temperature: 5.9 },
];

const HA_DAILY = [
  { datetime: '2026-12-08T07:00:00+00:00', condition: 'rainy', temperature: 9, templow: 4 },
  { datetime: '2026-12-09T07:00:00+00:00', condition: 'snowy', temperature: 2, templow: -1 },
];

/** A config whose weather comes from Home Assistant, at the stub's address. */
function haConfig(overrides: Partial<Config['weather']> = {}): Config {
  const base = defaultConfig();
  return {
    ...base,
    weather: {
      ...base.weather,
      provider: 'home_assistant',
      entity: 'weather.home',
      apiKey: '',
      cacheMs: 600000,
      ...overrides,
    },
    catalog: { ...base.catalog, haUrl: baseUrl, haToken: 'stub-token' },
  };
}

/** The stub answers a weather entity the way Home Assistant does. */
function haResponder(found: string = 'weather.home') {
  return (url: string, body?: string): { status: number; body: string } => {
    if (url === '/api/states') {
      return { status: 200, body: JSON.stringify([{ entity_id: 'light.desk' }, { entity_id: found }]) };
    }
    if (url === `/api/states/${found}`) return { status: 200, body: JSON.stringify(HA_STATE) };
    if (url === '/api/services/weather/get_forecasts?return_response') {
      const type = (JSON.parse(body ?? '{}') as { type?: string }).type;
      const forecast = type === 'daily' ? HA_DAILY : type === 'hourly' ? HA_HOURLY : [];
      return { status: 200, body: JSON.stringify({ service_response: { [found]: { forecast } } }) };
    }
    return { status: 404, body: '{}' };
  };
}

test('the source follows the settings, and a pinned choice is obeyed even when empty', () => {
  const withConfig = (weather: Partial<Config['weather']>, catalog: Partial<Config['catalog']> = {}): Config => ({
    ...defaultConfig(),
    weather: { ...defaultConfig().weather, ...weather },
    catalog: { ...defaultConfig().catalog, ...catalog },
  });
  const at = { haUrl: 'http://ha', haToken: 'token' };
  assert.equal(weatherProvider(withConfig({ provider: 'home_assistant' }, at)), 'home_assistant');
  // A house that chose Home Assistant does not fall back to posting its coordinates.
  assert.equal(weatherProvider(withConfig({ provider: 'home_assistant', apiKey: 'old-key' })), null);
  assert.equal(weatherProvider(withConfig({ provider: 'pirate', apiKey: 'k' })), 'pirate');
  assert.equal(weatherProvider(withConfig({ provider: 'pirate', entity: 'weather.home' }, at)), null);
  assert.equal(weatherProvider(withConfig({ entity: 'weather.home' }, at)), 'home_assistant');
  assert.equal(weatherProvider(withConfig({ entity: 'weather.home', apiKey: 'k' }, at)), 'home_assistant');
  // An unreachable Home Assistant is not a reason to stay silent when a key is configured.
  assert.equal(weatherProvider(withConfig({ entity: 'weather.home', apiKey: 'k' })), 'pirate');
  assert.equal(weatherProvider(withConfig({ apiKey: 'k' })), 'pirate');
  assert.equal(weatherProvider(withConfig({})), null);
  assert.ok(weatherEnabled(withConfig({ entity: 'weather.home' }, at)));
  assert.equal(weatherEnabled(withConfig({})), false);
});

test('a condition code is said in the report language, and an unknown one is still said', () => {
  assert.equal(conditionPhrase('rainy', 'en'), 'Rainy');
  assert.equal(conditionPhrase('Partlycloudy', 'en'), 'Partly cloudy');
  assert.equal(conditionPhrase('partly_cloudy', 'en'), 'Partly Cloudy', 'an unknown code is title-cased rather than dropped');
  assert.equal(conditionPhrase('rainy', 'nl'), 'Regenachtig');
  assert.equal(conditionPhrase('lightning-rainy', 'de'), 'Gewitter mit Regen');
  assert.equal(conditionPhrase('rainy', 'xx'), 'Rainy', 'a language without wording keeps the English one');
  assert.equal(conditionPhrase('unknown-storm', 'en'), 'Unknown-Storm');
  assert.equal(conditionPhrase('', 'en'), '');
});

test('the rest of today is folded into the few stretches that matter', () => {
  assert.equal(restOfDaySummary(HA_HOURLY, 'en'), 'Rainy until 14:00. Then cloudy.');
  assert.equal(restOfDaySummary(HA_HOURLY.slice(0, 2), 'en'), 'Rainy.');
  assert.equal(
    restOfDaySummary([...HA_HOURLY, { datetime: '2026-12-08T01:00:00+00:00', condition: 'sunny' }], 'en'),
    'Rainy until 14:00. Then cloudy.',
    "tomorrow's hours never belong in today's answer",
  );
  assert.equal(restOfDaySummary(HA_HOURLY, 'de'), 'Regnerisch bis 14:00. Dann Bewölkt.');
});

test('the week is named by weekdays, in the report language', () => {
  assert.equal(weekSummary(HA_DAILY, 'en'), 'Tuesday rainy, Wednesday snowy.');
  assert.equal(weekSummary(HA_DAILY, 'de'), 'Dienstag Regnerisch, Mittwoch Schnee.');
  const week = ['03', '04', '05', '06', '07', '08', '09'].map((day, index) => ({
    datetime: `2026-12-${day}T07:00:00+00:00`,
    condition: index % 2 ? 'sunny' : 'rainy',
  }));
  assert.equal(
    weekSummary(week, 'en'),
    'Thursday rainy, Friday sunny, Saturday rainy, Sunday sunny, Monday rainy.',
    'five days are the most a spoken answer can hold',
  );
});

test("the entity's state and forecasts become the same report the rest of the module reads", () => {
  const report = reportFromHomeAssistant(HA_STATE, { daily: HA_DAILY, hourly: HA_HOURLY }, 'en');
  assert.ok(report);
  assert.deepEqual(report!.currently, { summary: 'Rainy', temperature: 6.5, apparentTemperature: 3.2 });
  assert.equal(report!.hourly?.summary, 'Rainy until 14:00. Then cloudy.');
  assert.equal(report!.hourly?.data?.[0]?.summary, 'Rainy, 70% chance');
  assert.equal(report!.hourly?.data?.[1]?.summary, 'Rainy', 'a chance below a fifth is not worth saying');
  assert.equal(report!.hourly?.data?.[2]?.summary, 'Cloudy');
  assert.equal(report!.daily?.summary, 'Tuesday rainy, Wednesday snowy.');
  assert.deepEqual(report!.daily?.data?.[1], { summary: 'Snowy', temperatureHigh: 2, temperatureLow: -1 });
  assert.equal(
    reportFromHomeAssistant({ state: '', attributes: null }, {}, 'en'),
    null,
    'an entity with nothing to say answers nothing, so the question is forwarded',
  );
});

test('the entity is asked once and the report is reused', async () => {
  clearWeatherCache();
  requested = [];
  responder = haResponder();
  const config = haConfig();
  const first = await weatherFor(config, { language: 'en-US' });
  assert.ok(first);
  assert.equal(first!.currently?.summary, 'Rainy');
  assert.equal(first!.daily?.summary, 'Tuesday rainy, Wednesday snowy.');
  const second = await weatherFor(config, { language: 'en-US' });
  assert.equal(second, first, 'the same report should come back from the cache');
  assert.equal(requested.length, 3, 'state, daily forecast, hourly forecast');
  assert.deepEqual(requested, [
    '/api/states/weather.home',
    '/api/services/weather/get_forecasts?return_response',
    '/api/services/weather/get_forecasts?return_response',
  ]);
});

test('the entity is found when none is named, and the find is remembered', async () => {
  clearWeatherCache();
  requested = [];
  responder = haResponder('weather.outside');
  const config = haConfig({ entity: '' });
  const report = await weatherFor(config, { language: 'en' });
  assert.ok(report);
  assert.equal(report!.currently?.summary, 'Rainy');
  assert.equal(requested.length, 4, 'the lookup is one extra call');
  assert.equal(requested[0], '/api/states');
  const again = await weatherFor(config, { language: 'en' });
  assert.equal(again, report);
  assert.equal(requested.length, 4, 'the entity is not looked up twice');
});

test('a Home Assistant that answers an error forwards the question', async () => {
  clearWeatherCache();
  requested = [];
  responder = () => ({ status: 401, body: '{}' });
  assert.equal(await weatherFor(haConfig(), { language: 'en' }), null);
});

test('the pipeline answers a weather question from the entity, with no model call', async () => {
  responder = haResponder();
  const result = await ask('is it going to rain?', {}, haConfig());
  assert.equal(result.route.plan.kind, 'text', JSON.stringify(result.route.gates));
  if (result.route.plan.kind !== 'text') return;
  assert.equal(result.route.plan.text, 'Rainy, 70% chance.');
  assert.equal(result.entry.timings?.decideMs, 0);
  assert.equal(result.entry.backend, 'off');
  assert.match(result.entry.reason, /Home Assistant, no model call/);
  assert.equal(result.entry.category, 'query');

  const week = await ask('what is the weather this week?', {}, haConfig());
  assert.equal(week.route.plan.kind, 'text');
  if (week.route.plan.kind !== 'text') return;
  assert.equal(week.route.plan.text, 'Tuesday rainy, Wednesday snowy.');
});

test('the entity is answered in the language the request asked for', () => {
  // The reader decides what is a weather question in the user's words; the language of the
  // answer is chosen from the request, and the wording follows it.
  const report = reportFromHomeAssistant(HA_STATE, { hourly: HA_HOURLY, daily: HA_DAILY }, 'nl');
  assert.ok(report);
  assert.equal(report!.currently?.summary, 'Regenachtig');
  assert.equal(report!.hourly?.summary, 'Regenachtig tot 14:00. Daarna bewolkt.');
  assert.equal(report!.hourly?.data?.[0]?.summary, 'Regenachtig, 70% kans');
  assert.equal(report!.daily?.summary, 'dinsdag regenachtig, woensdag sneeuw.');
});
