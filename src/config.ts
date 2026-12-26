import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { allFields, clampSettings, getPath, isMaskedValue, maskSecrets, pruneInvalid, setPath } from './schema.js';

export type DecisionBackend = 'none' | 'systemone' | 'heuristic';

/**
 * One row of the message contacts: who is spoken, and where a message goes.
 *
 * The address is what `bluebubbles.send_message` takes for one recipient — an email address
 * or a phone number, the same two things iMessage, RCS and SMS are addressed by.
 */
export interface Contact {
  /** The spoken name, matched whole first and by its first word after that. */
  name: string;
  /** A phone number (`+15551234567`) or an email address (`sarah@example.com`). */
  address: string;
  /**
   * Other things this person answers to: "mom", a nickname, or the relationship Google knows
   * them by. Matched after every contact's own name, so an alias can never shadow a person.
   */
  aliases?: string[];
}

/** One line of "what to say" policy: silent or spoken for a matching intent. */
export interface SpeechRule {
  /** `HassTurnOn`, `light`, `turn_on`, `todo.add`, or `todo.*`. */
  match: string;
  /**
   * `speak`  - what Home Assistant said, or the template;
   * `silent` - nothing at all, but the rule still stops a later rule matching;
   * `custom` - `say`, with `{entity}` and `{action}` substituted.
   */
  mode: 'speak' | 'silent' | 'custom';
  /** Only for `mode: 'custom'`. */
  say?: string;
}

/**
 * What the assistant says, per language.
 *
 * `done`, `clarify` and `confirm` are spoken around an action; `yes`, `no`, `state` and
 * `unknown` are what a state question is answered with, so "is the door locked?" can be
 * told "Yes, it's locked." instead of reading the state back.
 */
export interface SpeechTemplates {
  /** After a call succeeded: `{action}` and `{entity}`. */
  done: string;
  /** When the request could be more than one thing: `{options}`. */
  clarify: string;
  /** Before a risky action: `{action}` and `{entity}`. */
  confirm: string;
  /** A state question whose answer is yes: `{entity}`, `{state}` (as asked), `{actual}`. */
  yes: string;
  /** The same question, answered no. */
  no: string;
  /** A state said plainly when the question was not a yes/no: `{entity}` and `{state}`. */
  state: string;
  /** An entity that is not reporting: `{entity}`. */
  unknown: string;
}

export interface DecisionThresholds {
  minMargin: number;
  actTerse: number;
  actExplicit: number;
  clarifyFloor: number;
  categoryQuery: number;
  categoryInformation: number;
  categoryCancel: number;
  categoryUnclear: number;
  queryKind: number;
  domain: number;
  entity: number;
  area: number;
  scope: number;
  scopeWholeHouse: number;
  actionProbability: number;
  noulRisky: number;
  noulCompound: number;
  noulHereRelative: number;
  riskyAction: number;
  riskyTarget: number;
}

export interface Config {
  server: {
    host: string;
    port: number;
    /** Optional bearer token the proxy requires. Empty disables the check. */
    apiKey: string;
  };  decision: {
    /**
     * Which decision model to use.
     *
     * `none` is the default and the honest one: with no backend configured the proxy
     * decides nothing and forwards every request, so installing it changes no behaviour
     * until you point it at a server. `systemone` talks to a typed decision model,
     * `heuristic` is the built-in offline matcher.
     */
    backend: DecisionBackend;
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    /**
     * When false (the default) the fast path only runs for a request whose model is
     * `ROUTER_MODEL`. The proxy is installed and observable, but decides nothing until
     * it is asked to — so pointing an existing client at it cannot change behaviour.
     */
    autoStart: boolean;
    /** How many options one question may offer (Ollama caps this at 26). */
    maxOptions: number;
    /** Ask before unlocking, opening a garage or disarming, however sure we are. */
    alwaysConfirmRisky: boolean;
    inlineEntityDescriptions: boolean;
    /** Keep the last N turns of the conversation in the decision state. */
    historyTurns: number;
    /** Reuse a decision for an identical sentence for this long; 0 disables it. */
    /** Reuse an identical decision until the exposed entities change. */
    cache: boolean;
    /** Keep that cache in the data directory so a restart does not lose it. */
    persistCache: boolean;
    /** Send the whole catalog in the state even when the entity question is narrowed. */
    maxEntities: number;
  };
  routing: {
    enabled: boolean;
    /** Send requests here even when Home Assistant's matcher would have handled them. */
    thresholds: DecisionThresholds;
    /** Percentage of requests sampled into the in-memory trace ring. */
    traceLimit: number;
  };
  /**
   * Telling the time.
   *
   * The proxy answers "what time is it?" itself, in words ("five twenty-two", "five
   * o'clock" on the hour, never a.m. or p.m.), because that is the only way to own the
   * wording and it needs no model call at all.
   */
  clock: {
    /**
     * The timezone to read the clock in, as an IANA name (`Europe/Amsterdam`). Empty means:
     * use the time Home Assistant reported in this request's system prompt — which is
     * already the home's own timezone — and fall back to the container's clock.
     */
    timezone: string;
  };
  /**
   * The weather, answered from a forecast service or from a Home Assistant weather entity.
   *
   * Pirate Weather is Dark Sky–compatible, so its reply carries written summaries — "Light
   * rain on Wednesday, with highs dipping to 6 °C" — and those sentences are what is spoken.
   * That is the whole reason for the service: the wording is already good, and owning it by
   * assembling condition codes would produce a worse sentence.
   *
   * A house with a Home Assistant weather entity (Met.no, OpenWeatherMap, a local station, a
   * template) already has the forecast without a second key, so that entity is an alternative
   * source rather than a replacement: its condition and forecast entries are assembled into
   * the same kind of report, and everything after that — subjects, styles, languages — is
   * unchanged. Nothing is fetched until one of the two sources is configured, and a question
   * the reader does not understand is forwarded as before.
   */
  weather: {
    /**
     * Which source answers. `auto` reads the Home Assistant entity when one is named and
     * falls back to Pirate Weather when only an API key is set; `pirate` and
     * `home_assistant` pin one of them.
     */
    provider: 'auto' | 'pirate' | 'home_assistant';
    /**
     * The Home Assistant weather entity, `weather.home`. Empty with the `home_assistant`
     * provider reads the first `weather.*` entity the state machine holds.
     */
    entity: string;
    /** The Pirate Weather key. Empty switches the Pirate Weather source off. */
    apiKey: string;
    /** Where the forecast is for. Both empty means Home Assistant's own `zone.home`, when a token is set. */
    latitude: number;
    longitude: number;
    /** Read the coordinates from Home Assistant's `zone.home`; on by default. */
    haZoneCoordinates: boolean;
    /** `auto` follows the locale Home Assistant sends, else `si`; or pin one of si/us/uk/ca. */
    units: string;
    /** Language of the written summaries. Empty follows the language of each request. */
    language: string;
    /**
     * How much is said: `current` (the default) speaks the summary and the temperature,
     * `summary` speaks only the service's own sentence, `full` adds the day's high and low,
     * `temperature_first` puts the number before the sky, and `natural` frames the same
     * forecast inside a spoken sentence and rotates the wording from one answer to the next.
     */
    style: string;
    /** How long one forecast is reused. Two questions a minute apart cost one request. */
    cacheMs: number;
    /** The API host, overridable for a self-hosted or mirrored service. */
    baseUrl: string;
    timeoutMs: number;
  };
  /**
   * Sports, read from the sensors the sports-ticker integration already publishes.
   *
   * The integration fetches ESPN itself and publishes the raw feed as the attributes of a
   * `sensor.espn_<league>_scoreboard_raw` entity, plus standings, rankings and next-game
   * sensors for whichever leagues are enabled. So there is nothing to configure per league
   * and nothing to expose to Assist: the proxy reads Home Assistant's state machine, which
   * already holds every one of them, and asks no model anything.
   *
   * Spoiler delay is honoured by default. If the house set one up, reading the raw sensor
   * would spoil a delayed game, which is the opposite of what it was for.
   */
  /**
   * Travel time, through the Tools for Assist integration.
   *
   * "How long to get to the airport?" is a `get_route` call, not something to reason about, so
   * the fast path reads it here and asks Home Assistant for the route without consulting the
   * model. The route itself is Google's, made afresh for every call with traffic-aware routing:
   * nothing about a journey is cached, here or in the integration, because a travel time that
   * is a minute old is a wrong travel time.
   *
   * It only acts when Home Assistant offers `get_route`, so a house without the integration is
   * unaffected.
   */
  travel: {
    /** Read travel questions here instead of leaving them to the model. */
    enabled: boolean;
    /**
     * `auto` lets the integration use the mode configured in Home Assistant. A journey the
     * sentence names itself ("… walking?", "… by bus?") always wins over this.
     */
    mode: 'auto' | 'DRIVE' | 'WALK' | 'BICYCLE' | 'TRANSIT' | 'TWO_WHEELER';
  };
  /**
   * The rest of the Tools for Assist suite: search, places, arithmetic, conversions.
   *
   * The same reasoning as `travel`: "what's 12 times 8?" and "how many grams in 8 ounces?" are
   * one call with known arguments, so the fast path asks the tool and saves the model round
   * trip. Their answers are not cached here either — the integration caches a web or YouTube
   * search for two hours at its own end, and whether that is fresh enough is its setting, not
   * this proxy's.
   */
  suite: {
    /** Read search, places, arithmetic and conversion sentences here. */
    enabled: boolean;
  };
  sports: {
    /** Answer score, standings and fixture questions locally. Off leaves every one to the model. */
    enabled: boolean;
    /** Only these league codes (comma separated: `nfl,epl`). Empty reads every league it finds. */
    leagues: string;
    /**
     * `respect` holds a game back by the sensor's own spoiler delay, `ignore` reads the raw
     * scoreboard even when a delayed one exists.
     */
    spoilerDelay: 'respect' | 'ignore';
    /** How long one state dump is reused. A scoreboard changes by the minute. */
    cacheMs: number;
    timeoutMs: number;
  };
  /**
   * Music, played on the speaker that was spoken to.
   *
   * "Play Taylor Swift" names no speaker, no media type and no provider, and all three are
   * worked out here: the speaker is where the sentence was heard, the media type follows from
   * the shape of the phrase ("X by Y" is an album, a bare name is an artist), and the service
   * is whichever one Home Assistant offers a tool for — Music Assistant when it is installed,
   * Home Assistant's own media search otherwise. A name the reader does not understand is
   * forwarded, so this changes nothing it cannot place.
   */
  music: {
    /** Read "play …" as a music request instead of leaving the sentence to the model. */
    enabled: boolean;
    /**
     * Which service plays: `auto` prefers Music Assistant, then a house script that plays
     * music, then the player's own play service; `music_assistant` and `script` require that
     * one; `assist` never uses either, leaving Home Assistant's own media search.
     */
    provider: 'auto' | 'music_assistant' | 'script' | 'assist';
    /**
     * What happens to whatever is already queued: `replace` clears the queue and plays,
     * `play` plays next, `next` queues it after the current track, `replace_next` clears
     * everything after the current track, `add` appends it.
     */
    enqueue: 'replace' | 'play' | 'next' | 'replace_next' | 'add';
    /**
     * What a bare artist name asks for: the artist (every provider plays an artist as their
     * top tracks), or an endless radio station built from them.
     */
    artist: 'artist' | 'radio';
  };
  /**
   * Reminders, read from the sentence instead of decided by a model.
   *
   * "Remind me to take out the trash in 30 minutes" carries a title and a time and nothing
   * else, so ha-reminders' own tool can be called without asking a model what the sentence
   * meant. This reads the five reminder intents (`ReminderCreate`, `ReminderList`,
   * `ReminderComplete`, `ReminderSnooze`, `ReminderDelete`) and converts what was said into
   * the slots the integration validates — "half an hour" to `minutes: 30`, "at 8" to the
   * next 8 o'clock as `time: "08:00"`. Anything it cannot place, such as a reminder with no
   * time at all, is forwarded like every other sentence.
   *
   * It only acts when Home Assistant offers the integration's tools, so a house without
   * ha-reminders is unaffected.
   */
  reminders: {
    /** Read reminder sentences here instead of leaving them to the model. */
    enabled: boolean;
  };
  /**
   * Timers, read from the sentence instead of decided by a model.
   *
   * Home Assistant keeps timers itself: `HassStartTimer`, `HassCancelTimer`,
   * `HassCancelAllTimers`, `HassIncreaseTimer`, `HassDecreaseTimer`, `HassPauseTimer`,
   * `HassUnpauseTimer` and `HassTimerStatus` are intents of the intent integration, and a
   * timer belongs to the `device_id` of the conversation that started it. A kiosk-satellite
   * registers itself as a timer device, so "set a pasta timer for 8 minutes" and "pause the
   * pasta timer" are answered here, on the kiosk that heard them.
   *
   * Several timers at once are supported: "set two timers for 10 minutes" and "set timers
   * for 5 and 10 minutes" become one call per timer in a single turn, and "cancel the 5 and
   * 10 minute timers" cancels both. A status question is left to the model, because only
   * Home Assistant's timer manager knows which timers are running.
   *
   * It only acts when Home Assistant offers the timer intents, so a house without them is
   * unaffected.
   */
  timers: {
    /** Read timer sentences here instead of leaving them to the model. */
    enabled: boolean;
  };
  /**
   * Pause, stop, skip and volume, and the television on and off.
   *
   * "Pause", "volume up", "next song", "turn the TV off" are commands with no names in them:
   * the player is the one already playing, or the one in the room that was mentioned, and Home
   * Assistant's own media intents do the rest. Music Assistant registers a media player per
   * speaker, so pausing that entity is pausing Music Assistant. A command with nothing playing,
   * or two players that are equally plausible, is forwarded rather than guessed.
   */
  media: {
    /** Read media commands here instead of leaving them to the model. */
    enabled: boolean;
  };
  /**
   * Messages, sent by name through ha-bluebubbles.
   *
   * "Text Sarah that I'm running late" names a person, not an entity, and ha-bluebubbles is a
   * transport: it registers `bluebubbles.send_message` and no LLM-API tool, so Home Assistant
   * never offers anything an Assist turn could call. The proxy therefore does the sending
   * itself — it reads the sentence, resolves the name against `contacts`, calls the service
   * over Home Assistant's websocket, and answers the turn with what it did.
   *
   * The contacts live here rather than in Home Assistant because it is the proxy that has to
   * turn a spoken name into an address; a helper entity in the house would need one more
   * automation to stay in step, and would be dead weight for everyone without the
   * integration.
   */
  messaging: {
    /** Read "text Sarah …" here instead of leaving it to the model. */
    enabled: boolean;
    /**
     * Ask before sending. A message cannot be unsent, so a house that shares an assistant
     * between several people may want the question — "Should I text Sarah …?" — first.
     */
    confirm: boolean;
    /** The service that sends: `bluebubbles.send_message` unless something wraps it. */
    service: string;
    /** Spoken names, and the phone number or email address each one means. */
    contacts: Contact[];
  };
  /**
   * Pulling the contacts list out of Google instead of typing it.
   *
   * The proxy cannot ship an OAuth client of its own — the secret would be everyone's — so this
   * is the user's client id and secret, and the redirect URI registered on it. The refresh token
   * arrives through the dashboard's Connect button and is stored like any other secret; nothing
   * is read from the account until it is there.
   */
  google: {
    /** OAuth client id, from the user's own Google Cloud project. */
    clientId: string;
    /** OAuth client secret for that id. */
    clientSecret: string;
    /** `https://…/api/google/callback` as registered on the client; empty uses this host. */
    redirectUri: string;
    /** Filled in by the consent flow. Clearing it disconnects. */
    refreshToken: string;
  };
  /**
   * Was that sentence meant for the assistant?
   *
   * A voice assistant hears the whole room, and anything the fast path declines is
   * forwarded to the model server, which will answer whatever text arrives. A remark
   * between two people therefore came back as a confident attempt at the house. This
   * section decides whether a turn is a request at all, and answers the ones that are
   * not with silence.
   */
  listening: {
    /** Silence turns that were not addressed to the assistant. */
    enabled: boolean;
    /**
     * How sure the judge has to be that the sentence was *not* addressed before it stays
     * quiet, as a probability. Higher is more cautious: 0.75 means a remark has to be
     * plainly a remark, and a model answer of 0.5 ("unsure") still gets forwarded.
     */
    confidence: number;
    /**
     * Read the sentence locally when no decision model answered it (a pass-through
     * install, the backend switched off, a model that is down).
     */
    local: boolean;
  };
  speech: {
    /**
     * What speaks the result of a tool call:
     * `upstream` - forward the follow-up turn to the inference server (any language),
     * `template` - compose a short sentence locally (fast, needs a template),
     * `empty`    - say nothing.
     */
    afterTool: 'upstream' | 'template' | 'empty';
    /**
     * What to send when the answer is "say nothing". Assist speaks whatever text comes back,
     * so a pause marker is how you get silence rather than a stray empty TTS job.
     */
    silence: string;
    /**
     * Per-call overrides, first match wins: a lamp does not need to be told it is on, a
     * shopping list does. Empty means every call follows `afterTool`.
     */
    rules: SpeechRule[];
    /** Seconds a confirmation question stays armed. */
    confirmSeconds: number;
    /** Per-language templates for what the assistant says. */
    templates: Record<string, SpeechTemplates>;
  };
  catalog: {
    /** `http://homeassistant.local:8123` - enables the structured catalog + live state. */
    haUrl: string;
    haToken: string;
    cacheMs: number;
    /** Area used for "turn on the lights" when no area is named. */
    defaultArea: string;
    /**
     * Keep only the entities Home Assistant exposes to Assist, instead of every entity
     * in the registry. Same list the voice assistant works from, so the decision model
     * sees what can actually be acted on.
     */
    exposedOnly: boolean;
  };
  upstream: {
    /** The inference server hass_local_openai_llm used to point at. Required. */
    baseUrl: string;
    apiKey: string;
    /**
     * Reuse `decision.apiKey` for forwarded requests when no upstream key is set.
     *
     * Both servers are often the same provider — OpenRouter serving the decision
     * model and the fallback model — so one key is enough, and it never has to be
     * copied out of a field the dashboard only shows twelve characters of.
     */
    apiKeyFromDecision: boolean;
    /**
     * Model name to send upstream when the request names the proxy's own model
     * (`typesafe-router`) or names nothing. Without it, a forwarded request asks
     * the inference server for a model called "typesafe-router", which does not
     * exist and comes back as a 400.
     */
    model: string;
    timeoutMs: number;
  };
  /**
   * Outbound Matrix thread notifications: one thread per spoken turn.
   *
   * The bot credentials default to reading the shared channel registry (`channelsFile` +
   * `channelKey`), so the token can live in the root-owned channels file and never in this
   * container's config; direct `roomId` + `accessToken` win when both are set.
   */
  matrix: {
    enabled: boolean;
    /** Homeserver base URL, as seen from inside the container. */
    homeserver: string;
    /** Direct room id; used together with `accessToken` when both are non-empty. */
    roomId: string;
    /** Direct bot access token. Masked wherever config is shown. */
    accessToken: string;
    /** Path to the shared channel registry JSON (e.g. `/notifications/matrix_channels.json`). */
    channelsFile: string;
    /** Key inside the channel registry (e.g. `typesafe-proxy`). */
    channelKey: string;
  };
}

export const DEFAULT_TEMPLATES: Record<string, SpeechTemplates> = {
  en: {
    done: '{action} {entity}.',
    clarify: 'Which one did you mean: {options}?',
    confirm: 'Do you want me to {action} the {entity}?',
    // A yes/no question gets a yes or a no first: "is the door locked?" is not answered well
    // by "The Front Door is locked." — the asker wants a decision, then the state.
    yes: "Yes, it's {state}.",
    no: "No, it's not {state}.",
    state: 'The {entity} is {state}.',
    unknown: "I can't read the state of the {entity} right now.",
  },
};

/** The templates for a language, falling back to English when it has none. */
export function speechTemplates(config: Config, language?: string): SpeechTemplates {
  const key = (language ?? 'en').split('-')[0] ?? 'en';
  return config.speech.templates[key] ?? config.speech.templates.en ?? DEFAULT_TEMPLATES.en!;
}

export const DEFAULT_THRESHOLDS: DecisionThresholds = {
  minMargin: 0.15,
  actTerse: 0.75,
  actExplicit: 0.5,
  clarifyFloor: 0.3,
  // Ported from the reference implementation's const.py, fitted to jev-1.13.0.
  categoryQuery: 0.45,
  categoryInformation: 0.55,
  categoryCancel: 0.6,
  categoryUnclear: 0.55,
  queryKind: 0.5,
  domain: 0.5,
  entity: 0.6,
  area: 0.55,
  scope: 0.55,
  scopeWholeHouse: 0.6,
  actionProbability: 0.55,
  noulRisky: 0.5,
  noulCompound: 0.7,
  noulHereRelative: 0.6,
  riskyAction: 0.85,
  riskyTarget: 0.75,
};

export function defaultConfig(): Config {
  return {
    server: { host: '0.0.0.0', port: Number(process.env.PORT) || 8080, apiKey: '' },
    decision: {
      backend: 'none',
      baseUrl: '',
      apiKey: '',
      model: '',
      timeoutMs: 8000,
      autoStart: false,
      maxOptions: 255,
      alwaysConfirmRisky: true,
      inlineEntityDescriptions: false,
      historyTurns: 2,
      cache: true,
      persistCache: true,
      maxEntities: 400,
    },
    routing: { enabled: true, thresholds: { ...DEFAULT_THRESHOLDS }, traceLimit: 50 },
    clock: { timezone: '' },
    weather: {
      provider: 'auto',
      entity: '',
      apiKey: '',
      latitude: 0,
      longitude: 0,
      haZoneCoordinates: true,
      units: 'auto',
      language: '',
      style: 'current',
      cacheMs: 600000,
      baseUrl: '',
      timeoutMs: 8000,
    },
    travel: { enabled: true, mode: 'auto' },
    suite: { enabled: true },
    sports: { enabled: true, leagues: '', spoilerDelay: 'respect', cacheMs: 30000, timeoutMs: 8000 },
    music: { enabled: true, provider: 'auto', enqueue: 'replace', artist: 'artist' },
    reminders: { enabled: true },
    timers: { enabled: true },
    media: { enabled: true },
    // On by default, and harmless: with no contacts configured the reader returns null on the
    // first line, so a house that never texts forwards exactly as it did. Adding a contact is
    // then enough to make "text Sarah …" work — a second switch to find first is how the
    // feature came out silent for someone who had already filled the list in.
    messaging: { enabled: true, confirm: true, service: 'bluebubbles.send_message', contacts: [] },
    // Empty means no import: the contacts editor then explains what to fill in, and typing a
    // name and number by hand keeps working exactly as it did.
    google: { clientId: '', clientSecret: '', redirectUri: '', refreshToken: '' },
    // On by default: an overheard remark answered with an action is the failure this
    // exists to prevent, and the judge declines to speak unless it is sure.
    listening: { enabled: true, confidence: 0.75, local: true },
    speech: {
      afterTool: 'template',
      confirmSeconds: 90,
      silence: '[pause:1.5s]',
      // The house nobody wants narrated: turning things on and off. Everything else —
      // a shopping list, a scene, a vacuum — still answers.
      rules: [
        { match: 'light', mode: 'silent' },
        { match: 'switch', mode: 'silent' },
        { match: 'fan', mode: 'silent' },
        { match: 'cover', mode: 'silent' },
        { match: 'climate', mode: 'silent' },
        { match: 'media_player', mode: 'silent' },
        // Music Assistant's own play service is the same kind of turn: the music starting is
        // the answer, and a sentence over the first bar of it is not.
        { match: 'music_assistant', mode: 'silent' },
      ],
      templates: structuredClone(DEFAULT_TEMPLATES),
    },
    catalog: { haUrl: '', haToken: '', cacheMs: 30000, defaultArea: '', exposedOnly: true },
    upstream: { baseUrl: '', apiKey: '', apiKeyFromDecision: false, model: '', timeoutMs: 120000 },
    matrix: {
      enabled: false,
      homeserver: 'http://synapse:8008',
      roomId: '',
      accessToken: '',
      channelsFile: '',
      channelKey: '',
    },
  };
}

const CONFIG_PATH = resolve(process.env.DATA_DIR || 'data', 'config.json');

/** Deep-merge saved values onto the defaults, so a partial file is fine. */
function merge<T>(base: T, override: unknown): T {
  if (override === null || override === undefined) return base;
  if (Array.isArray(base) || typeof base !== 'object') return override as T;
  if (typeof override !== 'object') return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    const current = (base as Record<string, unknown>)[key];
    out[key] = current !== undefined && typeof current === 'object' && !Array.isArray(current)
      ? merge(current, value)
      : value;
  }
  return out as T;
}

let cached: Config | null = null;

export function loadConfig(force = false): Config {
  if (cached && !force) return cached;
  const config = defaultConfig();
  try {
    if (existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as unknown;
      cached = merge(config, saved);
    } else {
      cached = config;
    }
  } catch {
    cached = config;
  }
  applyEnv(cached);
  return cached;
}

/** Env wins over the file, so a container can be configured without a volume. */
function applyEnv(config: Config): void {
  const env = process.env;
  if (env.PORT) config.server.port = Number(env.PORT);
  if (env.HOST) config.server.host = env.HOST;
  if (env.PROXY_API_KEY) config.server.apiKey = env.PROXY_API_KEY;
  if (env.UPSTREAM_BASE_URL) config.upstream.baseUrl = env.UPSTREAM_BASE_URL;
  if (env.UPSTREAM_API_KEY) config.upstream.apiKey = env.UPSTREAM_API_KEY;
  if (env.UPSTREAM_API_KEY_FROM_DECISION !== undefined && env.UPSTREAM_API_KEY_FROM_DECISION !== '') {
    config.upstream.apiKeyFromDecision = /^(1|true|yes|on)$/i.test(env.UPSTREAM_API_KEY_FROM_DECISION);
  }
  if (env.UPSTREAM_MODEL) config.upstream.model = env.UPSTREAM_MODEL;
  if (env.SYSTEMONE_BASE_URL) config.decision.baseUrl = env.SYSTEMONE_BASE_URL;
  if (env.SYSTEMONE_API_KEY) config.decision.apiKey = env.SYSTEMONE_API_KEY;
  if (env.SYSTEMONE_MODEL) config.decision.model = env.SYSTEMONE_MODEL;
  if (env.DECISION_BACKEND === 'systemone' || env.DECISION_BACKEND === 'heuristic' || env.DECISION_BACKEND === 'none') {
    config.decision.backend = env.DECISION_BACKEND;
  }
  if (env.AUTO_START !== undefined && env.AUTO_START !== '') {
    config.decision.autoStart = /^(1|true|yes|on)$/i.test(env.AUTO_START);
  }
  if (env.LISTENING !== undefined && env.LISTENING !== '') {
    config.listening.enabled = /^(1|true|yes|on)$/i.test(env.LISTENING);
  }
  if (env.LISTENING_LOCAL !== undefined && env.LISTENING_LOCAL !== '') {
    config.listening.local = /^(1|true|yes|on)$/i.test(env.LISTENING_LOCAL);
  }
  if (env.LISTENING_CONFIDENCE !== undefined && env.LISTENING_CONFIDENCE !== '') {
    const confidence = Number(env.LISTENING_CONFIDENCE);
    if (Number.isFinite(confidence)) config.listening.confidence = Math.min(1, Math.max(0, confidence));
  }
  if (env.HA_URL) config.catalog.haUrl = env.HA_URL;
  if (env.HA_TOKEN) config.catalog.haToken = env.HA_TOKEN;
  if (env.CLOCK_TIMEZONE) config.clock.timezone = env.CLOCK_TIMEZONE;
  if (env.WEATHER_API_KEY) config.weather.apiKey = env.WEATHER_API_KEY;
  if (
    env.WEATHER_PROVIDER === 'auto' ||
    env.WEATHER_PROVIDER === 'pirate' ||
    env.WEATHER_PROVIDER === 'home_assistant'
  ) {
    config.weather.provider = env.WEATHER_PROVIDER;
  }
  if (env.WEATHER_ENTITY) config.weather.entity = env.WEATHER_ENTITY;
  if (env.WEATHER_LATITUDE !== undefined && env.WEATHER_LATITUDE !== '') {
    const latitude = Number(env.WEATHER_LATITUDE);
    if (Number.isFinite(latitude)) config.weather.latitude = latitude;
  }
  if (env.WEATHER_LONGITUDE !== undefined && env.WEATHER_LONGITUDE !== '') {
    const longitude = Number(env.WEATHER_LONGITUDE);
    if (Number.isFinite(longitude)) config.weather.longitude = longitude;
  }
  if (env.WEATHER_UNITS) config.weather.units = env.WEATHER_UNITS;
  if (env.WEATHER_LANGUAGE) config.weather.language = env.WEATHER_LANGUAGE;
  if (env.WEATHER_STYLE) config.weather.style = env.WEATHER_STYLE;
  if (env.WEATHER_BASE_URL) config.weather.baseUrl = env.WEATHER_BASE_URL;
  if (env.SPORTS !== undefined && env.SPORTS !== '') {
    config.sports.enabled = /^(1|true|yes|on)$/i.test(env.SPORTS);
  }
  if (env.TRAVEL !== undefined && env.TRAVEL !== '') {
    config.travel.enabled = /^(1|true|yes|on)$/i.test(env.TRAVEL);
  }
  if (env.SUITE !== undefined && env.SUITE !== '') {
    config.suite.enabled = /^(1|true|yes|on)$/i.test(env.SUITE);
  }
  if (env.TRAVEL_MODE) {
    const mode = env.TRAVEL_MODE.toUpperCase();
    if (mode === 'AUTO') config.travel.mode = 'auto';
    else if (['DRIVE', 'WALK', 'BICYCLE', 'TRANSIT', 'TWO_WHEELER'].includes(mode)) {
      config.travel.mode = mode as Config['travel']['mode'];
    }
  }
  if (env.SPORTS_LEAGUES) config.sports.leagues = env.SPORTS_LEAGUES;
  if (env.SPORTS_SPOILER_DELAY === 'ignore' || env.SPORTS_SPOILER_DELAY === 'respect') {
    config.sports.spoilerDelay = env.SPORTS_SPOILER_DELAY;
  }
  if (env.MUSIC !== undefined && env.MUSIC !== '') {
    config.music.enabled = /^(1|true|yes|on)$/i.test(env.MUSIC);
  }
  if (
    env.MUSIC_PROVIDER === 'auto' ||
    env.MUSIC_PROVIDER === 'music_assistant' ||
    env.MUSIC_PROVIDER === 'script' ||
    env.MUSIC_PROVIDER === 'assist'
  ) {
    config.music.provider = env.MUSIC_PROVIDER;
  }
  if (
    env.MUSIC_ENQUEUE === 'replace' ||
    env.MUSIC_ENQUEUE === 'play' ||
    env.MUSIC_ENQUEUE === 'next' ||
    env.MUSIC_ENQUEUE === 'replace_next' ||
    env.MUSIC_ENQUEUE === 'add'
  ) {
    config.music.enqueue = env.MUSIC_ENQUEUE;
  }
  if (env.MUSIC_ARTIST === 'artist' || env.MUSIC_ARTIST === 'radio') config.music.artist = env.MUSIC_ARTIST;
  if (env.REMINDERS !== undefined && env.REMINDERS !== '') {
    config.reminders.enabled = /^(1|true|yes|on)$/i.test(env.REMINDERS);
  }
  if (env.TIMERS !== undefined && env.TIMERS !== '') {
    config.timers.enabled = /^(1|true|yes|on)$/i.test(env.TIMERS);
  }
  if (env.MEDIA !== undefined && env.MEDIA !== '') {
    config.media.enabled = /^(1|true|yes|on)$/i.test(env.MEDIA);
  }
  if (env.MESSAGING !== undefined && env.MESSAGING !== '') {
    config.messaging.enabled = /^(1|true|yes|on)$/i.test(env.MESSAGING);
  }
  if (env.MESSAGING_CONFIRM !== undefined && env.MESSAGING_CONFIRM !== '') {
    config.messaging.confirm = /^(1|true|yes|on)$/i.test(env.MESSAGING_CONFIRM);
  }
  if (env.MESSAGING_SERVICE) config.messaging.service = env.MESSAGING_SERVICE;
  // `Sarah=+15551234567,Bob=bob@example.com` — one row per `;`, `,` or newline, so a container
  // can carry the whole address book without a volume. A row without a `=` is skipped rather
  // than sending to a made-up address.
  if (env.MESSAGING_CONTACTS) {
    const contacts: Contact[] = [];
    for (const row of env.MESSAGING_CONTACTS.split(/[;\n]/)) {
      for (const part of row.split(',')) {
        const separator = part.indexOf('=');
        if (separator <= 0) continue;
        const name = part.slice(0, separator).trim();
        const address = part.slice(separator + 1).trim();
        if (name && address) contacts.push({ name, address });
      }
    }
    if (contacts.length > 0) config.messaging.contacts = contacts;
  }
  // The OAuth client and the token it produced. A container can carry all of them, so a
  // deployment that would rather not click Connect can be provisioned instead.
  if (env.GOOGLE_CLIENT_ID) config.google.clientId = env.GOOGLE_CLIENT_ID;
  if (env.GOOGLE_CLIENT_SECRET) config.google.clientSecret = env.GOOGLE_CLIENT_SECRET;
  if (env.GOOGLE_REDIRECT_URI) config.google.redirectUri = env.GOOGLE_REDIRECT_URI;
  if (env.GOOGLE_REFRESH_TOKEN) config.google.refreshToken = env.GOOGLE_REFRESH_TOKEN;
  if (env.MATRIX_ENABLED !== undefined && env.MATRIX_ENABLED !== '') {
    config.matrix.enabled = /^(1|true|yes|on)$/i.test(env.MATRIX_ENABLED);
  }
  if (env.MATRIX_HOMESERVER) config.matrix.homeserver = env.MATRIX_HOMESERVER;
  if (env.MATRIX_ROOM_ID) config.matrix.roomId = env.MATRIX_ROOM_ID;
  if (env.MATRIX_ACCESS_TOKEN) config.matrix.accessToken = env.MATRIX_ACCESS_TOKEN;
  if (env.MATRIX_CHANNELS_FILE) config.matrix.channelsFile = env.MATRIX_CHANNELS_FILE;
  if (env.MATRIX_CHANNEL_KEY) config.matrix.channelKey = env.MATRIX_CHANNEL_KEY;
}

/** The dashboard shows secrets masked; a save that echoes the mask back means "leave it". */
export const SECRET_MASK = '••••••';

/**
 * A request that names this model is asking for the fast path explicitly, which is how
 * the proxy can be installed and tried without changing anything for existing clients.
 */
export const ROUTER_MODEL = 'typesafe-router';

/**
 * The bearer token a forwarded request carries.
 *
 * An explicit upstream key always wins, so setting one is never overridden. When it is
 * empty and `apiKeyFromDecision` is on, the decision model's key is reused — one
 * OpenRouter key for both endpoints, without copying it out of a masked field.
 */
export function upstreamApiKey(config: Config): string {
  const own = (config.upstream.apiKey ?? '').trim();
  if (own) return own;
  return config.upstream.apiKeyFromDecision ? (config.decision.apiKey ?? '').trim() : '';
}

function isSecretPath(key: string): boolean {
  return (
    key.endsWith('.apiKey') ||
    key.endsWith('.haToken') ||
    key.endsWith('.clientSecret') ||
    key.endsWith('.refreshToken') ||
    key.endsWith('.accessToken')
  );
}

/**
 * Apply a partial config, keeping values in range.
 *
 * `clampSettings` is the single source of truth for types and bounds, so every setting the
 * dashboard can render is also validated here. Returns the saved config plus the keys the
 * server had to adjust, so the caller can say so instead of silently editing them.
 */
export function saveConfig(patch: unknown): { config: Config; adjusted: { key: string; value: unknown }[] } {
  const current = structuredClone(loadConfig()) as unknown as Record<string, unknown>;
  const incoming = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  // A masked secret in the payload is the form echoing back what it was given, not a change.
  for (const field of allFields()) {
    if ((field.type === 'password' || field.type === 'connection') && isSecretPath(field.key) && isMaskedValue(getPath(incoming, field.key), SECRET_MASK)) {
      setPath(incoming, field.key, getPath(current, field.key) ?? '');
    }
  }
  // A value the schema cannot read is ignored rather than stored, so a typo in a select or a
  // non-numeric number never reaches the pipeline; the previous value stays.
  const ignored = pruneInvalid(incoming);
  const next = merge(current, incoming) as unknown as Record<string, unknown>;
  const adjusted = [
    ...ignored.map(({ key, value }) => ({ key, value: getPath(next, key), ignored: value })),
    ...clampSettings(next),
  ];
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  cached = next as unknown as Config;
  applyEnv(cached);
  return { config: cached, adjusted };
}

function readPath(root: Record<string, unknown>, parts: string[]): unknown {
  let cursor: unknown = root;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function writePath(root: Record<string, unknown>, parts: string[], value: unknown): void {
  let cursor: Record<string, unknown> = root;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (!next || typeof next !== 'object') cursor[part] = {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1] as string] = value;
}

/**
 * Put only these settings back to their defaults.
 *
 * The dashboard resets the page you are looking at, not the whole file: wiping a Home
 * Assistant token or a decision URL because someone wanted the look of one tab back is
 * a data loss, not a reset.
 */
export function resetConfigPaths(paths: string[]): Config {
  const defaults = defaultConfig() as unknown as Record<string, unknown>;
  const next = structuredClone(loadConfig(true)) as unknown as Record<string, unknown>;
  let touched = 0;
  for (const path of paths) {
    const parts = path.split('.').filter(Boolean);
    if (!parts.length) continue;
    const value = readPath(defaults, parts);
    if (value === undefined) continue;
    writePath(next, parts, structuredClone(value));
    touched += 1;
  }
  if (!touched) return loadConfig(true);
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  cached = next as unknown as Config;
  applyEnv(cached);
  return cached;
}

/** Put every stored value back to the built-in default. */
export function resetConfig(): Config {
  const config = defaultConfig();
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  cached = config;
  applyEnv(cached);
  return cached;
}

export function configPath(): string {
  return CONFIG_PATH;
}

/** Config with the key fields hidden, for the dashboard. */
export function publicConfig(): Config {
  const config = structuredClone(loadConfig()) as unknown as Record<string, unknown>;
  maskSecrets(config, SECRET_MASK);
  return config as unknown as Config;
}
