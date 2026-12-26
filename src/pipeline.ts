/**
 * One conversation turn, from the incoming chat request to the response.
 *
 * The order matters and encodes the design: a round that already carries a tool
 * result is a *speech* round, a question we asked last turn may be answered by this
 * utterance, and only then does the decision model get a say. Anything the fast path
 * declines goes to the inference server with the request untouched.
 */

import type { ServerResponse } from 'node:http';

import { ACTION_VERBS } from './actions.js';

import { callService, getCatalog, homeSignature, homeZoneCoordinates } from './catalog.js';
import { directStatePlan } from './answer.js';
import { mediaPlan } from './media.js';
import { messagingPlan, sendServiceData, spokenConfirm, spokenFailure, spokenSend } from './messaging.js';
import { musicPlan, spokenArea } from './music.js';
import { reminderPlan } from './reminders.js';
import { timerPlan } from './timers.js';
import { clockNow, isTimeQuestion, spokenTime } from './clock.js';
import {
  readWeatherQuestion,
  requestedSummaryLanguage,
  weatherAnswer,
  weatherEnabled,
  weatherFor,
  weatherProvider,
} from './weather.js';
import { readSportsQuestion, sportsAnswer, sportsFor } from './sports.js';
import { looksLikeAcknowledgement, looksLikeChatter, looksLikeQuestion } from './chatter.js';
import { cancelPlan } from './cancel.js';
import { looksLikeRollCall } from './rollcall.js';
import { judgeAddressee } from './addressee.js';
import { actionPhrase, humanTarget, interpolateSpeech, ruleFor } from './speech.js';
import { cachedDecision, decisionKey, isQuestion, rememberDecision } from './decidecache.js';
import { loadConfig, ROUTER_MODEL, speechTemplates, type Config } from './config.js';
import { extract } from './extract.js';
import { heuristicDecide } from './heuristic.js';
import { buildQuestions, Q } from './questions.js';
import { noulOf, route as routeRequest } from './router.js';
import {
  completionId,
  forwardUpstream,
  NO,
  respondText,
  respondToolCalls,
  speechForLastTool,
  YES,
  type ChunkOptions,
  type ForwardedAnswer,
} from './respond.js';
import {
  issuedCalls,
  lastTurnFor,
  pendingConfirmations,
  rememberTrace,
  rememberTurn,
  stats,
  trace,
  updateTrace,
} from './state.js';
import { splitClauses } from './compound.js';
import { decide, DecisionUnavailable } from './systemone.js';
import { descriptorFromAnnouncement, findTool, inventoryFor, parseToolArguments } from './toolcall.js';
import {
  needsModelWords,
  readLooseCalculation,
  readSuiteQuestion,
  readTravelQuestion,
  spokenToolResult,
  travelArgs,
} from './toolsuite.js';
import type {
  Answer,
  Catalog,
  Gate,
  OpenAIChatRequest,
  OpenAIMessage,
  Plan,
  RouteResult,
  SendPlan,
  ToolCall,
  TraceEntry,
} from './types.js';
import { round, sha1, textOf, uid } from './util.js';

function languageOf(request: OpenAIChatRequest): string | undefined {
  const candidate = (request as Record<string, unknown>).language;
  return typeof candidate === 'string' && candidate.length < 12 ? candidate : undefined;
}

/**
 * Every name the house goes by: entity names, their aliases and the room names.
 *
 * Used only to keep a weather question away from a sentence that names something in the
 * house — "is the bedroom warm" is about the bedroom, not about the sky.
 */
function houseNamesOf(catalog: Catalog): string[] {
  const names: string[] = [];
  for (const entity of catalog.entities) {
    names.push(entity.name);
    for (const alias of entity.aliases ?? []) names.push(alias);
  }
  for (const area of catalog.areas) {
    names.push(area.name);
    for (const alias of area.aliases ?? []) names.push(alias);
  }
  return names.filter(Boolean);
}

function systemPromptOf(messages: OpenAIMessage[]): string {
  return messages
    .filter((message) => message.role === 'system')
    .map((message) => textOf(message.content))
    .filter(Boolean)
    .join('\n');
}

function lastUserMessage(messages: OpenAIMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = textOf(message.content).trim();
    if (text) return text;
  }
  return undefined;
}

/** The device the sentence was spoken to, when the request names one. */
function deviceOf(request: OpenAIChatRequest): string | undefined {
  const candidate = (request as Record<string, unknown>).device_id;
  return typeof candidate === 'string' && candidate ? candidate : undefined;
}

/** A stable identity per Home Assistant conversation. */
function sessionKey(request: OpenAIChatRequest, systemPrompt: string): string {
  const explicit = (request as Record<string, unknown>).conversation_id;
  if (typeof explicit === 'string' && explicit) return explicit;
  const device = (request as Record<string, unknown>).device_id;
  return sha1(`${device ?? ''}|${systemPrompt.slice(0, 400)}|${request.model ?? ''}`);
}

/**
 * The tool calls the *model* made, as Home Assistant replays them.
 *
 * The assistant message carries one entry per call with the arguments it sent; the tool
 * messages that follow refer back to them by id. Reading this is what lets the proxy
 * describe a call it did not issue itself.
 */
/**
 * Note the turn a conversation is now on, so a follow-up round can be tied back to it.
 *
 * Only a turn that carries a sentence qualifies: a speech round has no utterance of its own,
 * and recording it would make the next follow-up point at the wrong row.
 */
function recordTurn(request: OpenAIChatRequest, systemPrompt: string, entry: TraceEntry): void {
  if (!entry.utterance) return;
  rememberTurn(sessionKey(request, systemPrompt), entry.utterance, entry.id, entry.category);
}

function announcedCalls(messages: OpenAIMessage[]): Map<
  string,
  { name: string; arguments: string }
> {
  const out = new Map<string, { name: string; arguments: string }>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.tool_calls ?? []) {
      if (call?.id && call.function?.name) {
        out.set(call.id, { name: call.function.name, arguments: call.function.arguments ?? '{}' });
      }
    }
  }
  return out;
}

function historyOf(messages: OpenAIMessage[], turns: number): { text: string; said_by: 'user' | 'assistant' }[] {
  if (turns <= 0) return [];
  const said: { text: string; said_by: 'user' | 'assistant' }[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = textOf(message.content).trim();
    if (!text) continue;
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) continue;
    said.push({ text, said_by: message.role });
  }
  return said.slice(-turns * 2);
}

export interface PipelineResult {
  route: RouteResult;
  entry: TraceEntry;
  /** Why the fast path was skipped, when it was. */
  bypass?: string;
}

/** The trace entry for a turn that was heard but not addressed to the assistant. */
function ignoredEntry(
  startedAt: number,
  utterance: string,
  catalog: Catalog,
  toolsOffered: string[],
  catalogMs: number,
  reason: string,
  extra: Partial<TraceEntry> = {},
): TraceEntry {
  return {
    ...extra,
    id: uid('trace'),
    at: startedAt,
    utterance,
    route: 'ignore',
    reason,
    gates: extra.gates ?? [],
    backend: 'off',
    catalogSource: catalog.source,
    catalogExposure: catalog.exposure,
    ...(toolsOffered.length ? { toolsOffered } : {}),
    timings: { catalogMs, questionsMs: 0, decideMs: 0 },
    totalMs: Date.now() - startedAt,
  };
}

/**
 * Was this sentence addressed to the assistant?
 *
 * The answer decides whether a turn that the fast path cannot handle itself is forwarded
 * for the model to act on, or answered with silence because it was a remark between people
 * that the microphone happened to catch.
 *
 * Two readers, in order of authority:
 *  1. the decision model's answer to `Q.addressed`, when one was asked;
 *  2. the local pattern reader (`src/addressee.ts`), when `listening.local` is on and no
 *     model answered — a pass-through install, the backend switched off, a model that is
 *     down.
 *
 * Anything neither reader is sure about is forwarded exactly as before.
 */
export function addresseeVerdict(
  active: Config,
  utterance: string,
  catalog: Catalog,
  answers?: Record<string, Answer>,
): { silent: boolean; reason: string } {
  if (!active.listening.enabled) return { silent: false, reason: 'listening is switched off' };

  const fromModel = answers ? noulOf(answers, Q.addressed) : undefined;
  if (typeof fromModel === 'number') {
    // `addressed` is a noul: the number is the probability that it WAS meant for us.
    const notAddressed = 1 - fromModel;
    if (notAddressed >= active.listening.confidence) {
      return {
        silent: true,
        reason: `not addressed to the assistant (the decision model read it as ${Math.round(notAddressed * 100)}% a remark)`,
      };
    }
    // OR-combined: the model wavered, so let the local reader have its say. Either reader
    // confident that this is a remark silences the turn; only both wavering forwards it.
    if (!active.listening.local) {
      return { silent: false, reason: 'the decision model read it as addressed to the assistant' };
    }
    const verdict = judgeAddressee(utterance, catalog);
    if (verdict.notAddressed >= active.listening.confidence) {
      return {
        silent: true,
        reason: `not addressed to the assistant (the decision model put ${Math.round(notAddressed * 100)}% on a remark; the local reader: ${verdict.reason})`,
      };
    }
    return {
      silent: false,
      reason: `the decision model read it as addressed to the assistant and the local reader did not call it a remark (${verdict.reason})`,
    };
  }

  if (!active.listening.local) return { silent: false, reason: 'no model answered and the local reader is off' };

  const verdict = judgeAddressee(utterance, catalog);
  if (verdict.notAddressed >= active.listening.confidence) {
    return { silent: true, reason: `not addressed to the assistant (${verdict.reason})` };
  }
  return { silent: false, reason: verdict.reason };
}

/** Is the fast path willing to decide, and if not, why not? */
export function fastPathStatus(active: Config): { ready: boolean; reason: string } {
  if (!active.routing.enabled) return { ready: false, reason: 'routing is switched off' };
  if (active.decision.backend === 'none') {
    return { ready: false, reason: 'no decision backend configured' };
  }
  if (active.decision.backend === 'systemone' && !active.decision.baseUrl) {
    return { ready: false, reason: 'no decision base URL configured' };
  }
  if (active.decision.backend === 'systemone' && !active.decision.model) {
    return { ready: false, reason: 'no decision model name configured' };
  }
  // Ready but idle is the confusing state: the backend is configured, yet nothing is
  // decided until a request asks for it. Say so where the status is read.
  const idle = active.decision.autoStart
    ? ''
    : ` — idle until a request names the model "${ROUTER_MODEL}" ("Start deciding on its own" is off)`;
  if (active.decision.backend === 'heuristic') {
    return { ready: true, reason: `built-in heuristic (no model needed)${idle}` };
  }
  return { ready: true, reason: `System One at ${active.decision.baseUrl}${idle}` };
}

/** Decide, then route. Never executes anything. */
export async function runPipeline(
  request: OpenAIChatRequest,
  utterance: string,
  systemPrompt: string,
  active: Config = loadConfig(),
): Promise<PipelineResult> {
  const startedAt = Date.now();
  let catalogMs = 0;
  let questionsMs = 0;
  const readiness = fastPathStatus(active);
  const inventory = inventoryFor(request.tools);
  const toolsOffered = [...inventory.keys()].sort().slice(0, 40);

  // Every entry records the device the sentence came from: a wrong room is nearly always
  // "Home Assistant named no device, or that device has no area", and the export should say so.
  const deviceId = deviceOf(request);
  const noteTrace = (entry: TraceEntry): void => {
    if (deviceId) entry.device = deviceId;
    rememberTrace(entry);
  };
  // Nothing can be called when the request brought no tool schemas: deciding would only
  // produce "X is not offered" for everything, which reads as a proxy fault when it is
  // actually the caller sending no intents.
  if (inventory.size === 0) {
    const catalogStarted = Date.now();
    const catalog = await getCatalog(active, systemPrompt);
    catalogMs = Date.now() - catalogStarted;
    // Nothing can be called, but a remark that was overheard must still not be answered.
    const verdict = addresseeVerdict(active, utterance, catalog);
    if (verdict.silent) {
      const entry = ignoredEntry(startedAt, utterance, catalog, toolsOffered, catalogMs, verdict.reason);
      noteTrace(entry);
      stats.requests += 1;
      stats.ignored += 1;
      return {
        route: { plan: { kind: 'ignore', reason: verdict.reason, silence: active.speech.silence }, gates: [], reason: verdict.reason },
        entry,
      };
    }
    const entry: TraceEntry = {
      id: uid('trace'),
      at: startedAt,
      utterance,
      route: 'forward',
      reason: 'pass-through: the request carried no tools, so no Home Assistant intent can be called',
      gates: [],
      backend: 'off',
      catalogSource: catalog.source,
      catalogExposure: catalog.exposure,
      toolsOffered: [],
      totalMs: Date.now() - startedAt,
    };
    noteTrace(entry);
    recordTurn(request, systemPrompt, entry);
    stats.requests += 1;
    stats.bypassed += 1;
    return {
      route: { plan: { kind: 'forward', reason: entry.reason } as Plan, gates: [], reason: entry.reason },
      entry,
      bypass: entry.reason,
    };
  }
  const catalogStarted = Date.now();
  // A question about the home is answered from the catalog, so its state has to be fresh:
  // a 30 s old "locked" is worse than a 200 ms round trip.
  const catalog = await getCatalog(active, systemPrompt, {
    maxAgeMs: /\?\s*$|^(is|are|was|were|do|does|did|what|which|who|where|when|how|any)\b/i.test(
      utterance,
    )
      ? 2000
      : undefined,
  });
  catalogMs = Date.now() - catalogStarted;
  // "What time is it?" is answered here, in words ("five twenty-two", "five o'clock" on the
  // hour, never a.m. or p.m.): the wording is the whole point, and owning it costs no model
  // call and no intent round trip. A question about the date is left to Home Assistant.
  if (active.routing.enabled && isTimeQuestion(utterance)) {
    const text = spokenTime(clockNow(active.clock, systemPrompt));
    const reason = 'the time — spoken in words, no model call';
    const entry: TraceEntry = {
      id: uid('trace'),
      at: startedAt,
      utterance,
      route: 'text',
      reason,
      gates: [],
      category: 'query',
      action: 'query',
      backend: 'off',
      catalogSource: catalog.source,
      catalogExposure: catalog.exposure,
      toolsOffered,
      timings: { catalogMs, questionsMs: 0, decideMs: 0 },
      totalMs: Date.now() - startedAt,
    };
    noteTrace(entry);
    stats.requests += 1;
    return {
      route: { plan: { kind: 'text', text } as Plan, gates: [], reason, category: 'query', action: 'query' },
      entry,
    };
  }
  // The weather is not in the house and not in the catalog, so it comes from a source the user
  // configured: Home Assistant's own weather entity when one is named (or found), otherwise
  // Pirate Weather, whose summary reads better than any sentence assembled from condition codes.
  // Either way the answer is written in the language of the request, and one request is shared
  // by every question for ten minutes.
  if (active.routing.enabled && weatherEnabled(active)) {
    const question = readWeatherQuestion(utterance, houseNamesOf(catalog));
    if (question) {
      const report = await weatherFor(active, {
        language: languageOf(request),
        zoneHome: await homeZoneCoordinates(active),
      });
      // The summary's language, not the request's: a pinned language puts the summary in one
      // language, and the temperature sentence has to agree with the summary it follows.
      const spokenLanguage = requestedSummaryLanguage(active.weather, languageOf(request));
      const text = report
        ? weatherAnswer(report, { subject: question.subject, language: spokenLanguage, style: active.weather.style })
        : null;
      if (text) {
        const source = weatherProvider(active) === 'home_assistant' ? 'Home Assistant' : 'the forecast service';
        const reason = `weather: ${question.subject} — from ${source}, no model call`;
        const entry: TraceEntry = {
          id: uid('trace'),
          at: startedAt,
          utterance,
          route: 'text',
          reason,
          gates: [],
          category: 'query',
          action: 'query',
          backend: 'off',
          catalogSource: catalog.source,
          catalogExposure: catalog.exposure,
          toolsOffered,
          timings: { catalogMs, questionsMs: 0, decideMs: 0 },
          totalMs: Date.now() - startedAt,
        };
        noteTrace(entry);
        stats.requests += 1;
        return {
          route: { plan: { kind: 'text', text } as Plan, gates: [], reason, category: 'query', action: 'query' },
          entry,
        };
      }
    }
  }
  // Sports are not in the house either, but they are already in Home Assistant: the
  // sports-ticker integration fetches ESPN and publishes the raw feed as sensor attributes, so
  // a score question is a state read rather than a model call. The reader is deliberately
  // strict — a club name has to appear in the sensors, and "play the game" stays a media
  // command because bare "play" is not a sports word — so an utterance it cannot place is
  // forwarded exactly as before.
  if (active.routing.enabled && active.sports?.enabled) {
    const question = readSportsQuestion(utterance, houseNamesOf(catalog));
    if (question) {
      const snapshot = await sportsFor(active);
      const answer = snapshot ? sportsAnswer(snapshot, question, { timezone: active.clock.timezone }) : null;
      if (answer) {
        const reason = `sports: ${answer.about} — from the sports-ticker sensors, no model call`;
        const entry: TraceEntry = {
          id: uid('trace'),
          at: startedAt,
          utterance,
          route: 'text',
          reason,
          gates: [],
          category: 'query',
          action: 'query',
          backend: 'off',
          catalogSource: catalog.source,
          catalogExposure: catalog.exposure,
          toolsOffered,
          timings: { catalogMs, questionsMs: 0, decideMs: 0 },
          totalMs: Date.now() - startedAt,
        };
        noteTrace(entry);
        stats.requests += 1;
        return {
          route: { plan: { kind: 'text', text: answer.text } as Plan, gates: [], reason, category: 'query', action: 'query' },
          entry,
        };
      }
    }
  }
  // "How long to get to the airport?" is a route, not a decision. The Tools for Assist
  // integration already offers `get_route`, which asks Google for a traffic-aware route at
  // the moment it is called, so the fast path asks it and lets the speech round say the
  // answer. Nothing about a journey is remembered: the next turn asks again.
  if (active.routing.enabled && active.travel.enabled) {
    const tool = findTool(inventory, 'get_route');
    const question = tool ? readTravelQuestion(utterance, houseNamesOf(catalog)) : null;
    if (tool && question) {
      const args = travelArgs(question, active.travel.mode);
      const reason = `travel time to ${question.destination} — asked ${tool.name}, no model call`;
      const entry: TraceEntry = {
        id: uid('trace'),
        at: startedAt,
        utterance,
        route: 'tool',
        reason,
        gates: [],
        category: 'query',
        action: 'get_route',
        target: question.destination,
        backend: 'off',
        catalogSource: catalog.source,
        catalogExposure: catalog.exposure,
        toolsOffered,
        timings: { catalogMs, questionsMs: 0, decideMs: 0 },
        totalMs: Date.now() - startedAt,
      };
      noteTrace(entry);
      recordTurn(request, systemPrompt, entry);
      stats.requests += 1;
      stats.toolCalls += 1;
      stats.routable += 1;
      return {
        route: {
          plan: {
            kind: 'tool',
            tool: tool.name,
            args,
            targets: [question.destination],
            action: 'get_route',
          } as Plan,
          gates: [],
          reason,
          category: 'query',
          action: 'get_route',
        },
        entry,
      };
    }
  }
  // "What's 12 times 8?", "how many grams in 8 ounces?", "search the web for the FA Cup final":
  // the rest of the suite is the same shape as travel — a tool call with arguments the sentence
  // already contains — so it is asked for here rather than reasoned about. Only a reader that
  // positively recognised the sentence gets this far, and only when Home Assistant offers the
  // tool, so a house without the integration forwards everything exactly as before.
  if (active.routing.enabled && active.suite.enabled) {
    const question = readSuiteQuestion(utterance, houseNamesOf(catalog));
    const tool = question ? findTool(inventory, question.tool) : undefined;
    if (question && tool) {
      const reason = `${question.tool} for ${question.about} — asked ${tool.name}, no model call`;
      const entry: TraceEntry = {
        id: uid('trace'),
        at: startedAt,
        utterance,
        route: 'tool',
        reason,
        gates: [],
        category: 'query',
        action: question.tool,
        target: question.about,
        backend: 'off',
        catalogSource: catalog.source,
        catalogExposure: catalog.exposure,
        toolsOffered,
        timings: { catalogMs, questionsMs: 0, decideMs: 0 },
        totalMs: Date.now() - startedAt,
      };
      noteTrace(entry);
      recordTurn(request, systemPrompt, entry);
      stats.requests += 1;
      stats.toolCalls += 1;
      stats.routable += 1;
      return {
        route: {
          plan: {
            kind: 'tool',
            tool: tool.name,
            args: question.args,
            targets: [question.about],
            action: question.tool,
          } as Plan,
          gates: [],
          reason,
          category: 'query',
          action: question.tool,
        },
        entry,
      };
    }
  }
  // "Is the desk lamp on?" is a catalogue lookup, not a decision: the state is already here,
  // so answering locally turns the most common query into a couple of milliseconds.
  if (active.routing.enabled) {
    const direct = directStatePlan(catalog, utterance, speechTemplates(active, languageOf(request)));
    if (direct) {
      const reason = `state question about ${direct.entity.id} — answered from the catalog, no model call`;
      const entry: TraceEntry = {
        id: uid('trace'),
        at: startedAt,
        utterance,
        route: 'text',
        reason,
        gates: [],
        category: 'query',
        backend: 'off',
        catalogSource: catalog.source,
        catalogExposure: catalog.exposure,
        toolsOffered,
        timings: { catalogMs, questionsMs: 0, decideMs: 0 },
        totalMs: Date.now() - startedAt,
      };
      noteTrace(entry);
      stats.requests += 1;
      return {
        route: { plan: { kind: 'text', text: direct.text } as Plan, gates: [], reason, category: 'query' },
        entry,
      };
    }
  }

  // "Remind me to take out the trash in 30 minutes", "remind me to water the plants at 7 am",
  // "snooze reminder unpack the shopping for 10 minutes": a reminder sentence names one of
  // ha-reminders' five intents and fills the slots itself. Deciding that with a model costs a
  // round trip and can misread the one thing that matters — the title — so the reading happens
  // here and the integration's own tool is called directly. A sentence this reader cannot
  // place, such as a reminder with no time at all, is forwarded, where the model can ask.
  if (active.routing.enabled && active.reminders.enabled) {
    const reminder = reminderPlan({
      utterance,
      inventory,
      config: active,
      ...(systemPrompt ? { systemPrompt } : {}),
    });
    if (reminder) {
      const entry: TraceEntry = {
        id: uid('trace'),
        at: startedAt,
        utterance,
        route: 'tool',
        reason: reminder.reason,
        tool: reminder.plan.tool,
        args: reminder.plan.args,
        gates: [],
        category: 'command',
        action: reminder.plan.action,
        ...(reminder.plan.targets[0] ? { target: reminder.plan.targets[0] } : {}),
        backend: 'off',
        catalogSource: catalog.source,
        catalogExposure: catalog.exposure,
        toolsOffered,
        timings: { catalogMs, questionsMs: 0, decideMs: 0 },
        totalMs: Date.now() - startedAt,
      };
      noteTrace(entry);
      stats.requests += 1;
      stats.toolCalls += 1;
      stats.routable += 1;
      recordTurn(request, systemPrompt, entry);
      return {
        route: {
          plan: reminder.plan,
          gates: [],
          reason: reminder.reason,
          category: 'command',
          action: reminder.plan.action,
          ...(reminder.plan.targets[0] ? { target: reminder.plan.targets[0] } : {}),
        },
        entry,
      };
    }
  }

  // "Play Taylor Swift", "play Don't Tap The Glass by Tyler The Creator": a music request
  // names something to play and nothing else. The speaker is where the sentence was heard,
  // the media type follows from the shape of the phrase, and Music Assistant (when Home
  // Assistant offers its play service) resolves the name against every provider the user
  // connected — an artist to their top tracks, an album to the album itself.
  // When this reader reads a music sentence and still cannot place it, the forest of reasons a
  // sentence reaches the model unexplained is the reason "it worked once the cloud model did
  // it". Keep it and say so on the trace the decision path writes.
  /**
   * Record the call (or calls) this proxy built itself and end the turn with it.
   *
   * The local readers (music, media, state, timers) answer without a model, so their traces
   * carry the sentence they read and the call they made rather than a decision and its gates.
   * A reader that answers with a question instead — two timers running and neither named —
   * gets a trace of its own rather than a decision, because no model was asked either.
   */
  const localCall = (
    plan: Extract<Plan, { kind: 'tool' } | { kind: 'calls' } | { kind: 'clarify' }>,
    reason: string,
  ): PipelineResult => {
    const calls: ToolCall[] = plan.kind === 'calls' ? plan.calls : plan.kind === 'tool' ? [plan] : [];
    const first = calls[0];
    const action = plan.kind === 'clarify' ? 'timer_clarify' : plan.action;
    const target = first?.targets[0];
    const entry: TraceEntry = {
      id: uid('trace'),
      at: startedAt,
      utterance,
      route: plan.kind,
      reason,
      ...(calls.length === 1 && first ? { tool: first.tool, args: first.args } : {}),
      ...(calls.length > 1 ? { calls: calls.map((call) => ({ tool: call.tool, args: call.args })) } : {}),
      gates: [],
      category: 'command',
      action,
      ...(target ? { target } : {}),
      backend: 'off',
      catalogSource: catalog.source,
      catalogExposure: catalog.exposure,
      toolsOffered,
      timings: { catalogMs, questionsMs: 0, decideMs: 0 },
      totalMs: Date.now() - startedAt,
    };
    noteTrace(entry);
    stats.requests += 1;
    if (calls.length > 0) stats.toolCalls += calls.length;
    if (plan.kind === 'clarify') stats.clarifications += 1;
    stats.routable += 1;
    recordTurn(request, systemPrompt, entry);
    return {
      route: {
        plan,
        gates: [],
        reason,
        category: 'command',
        action,
        ...(target ? { target } : {}),
      },
      entry,
    };
  };

  /**
   * Record a message this proxy sends itself.
   *
   * Every other reader hands Home Assistant a tool call and lets it run. ha-bluebubbles
   * registers a *service* and no assistant tool, so there is nothing to hand over: the trace
   * carries the call the proxy is about to make itself, and the dispatch below either asks the
   * house first or makes it on the spot.
   */
  const localMessage = (plan: SendPlan, reason: string, mode: 'send' | 'confirm'): PipelineResult => {
    const entry: TraceEntry = {
      id: uid('trace'),
      at: startedAt,
      utterance,
      route: mode,
      reason,
      tool: plan.service,
      args: sendServiceData(plan),
      gates: [],
      category: 'command',
      action: 'send_message',
      ...(plan.contact ? { target: plan.contact } : {}),
      backend: 'off',
      catalogSource: catalog.source,
      catalogExposure: catalog.exposure,
      toolsOffered,
      timings: { catalogMs, questionsMs: 0, decideMs: 0 },
      totalMs: Date.now() - startedAt,
    };
    noteTrace(entry);
    stats.requests += 1;
    if (mode === 'send') stats.toolCalls += 1;
    stats.routable += 1;
    recordTurn(request, systemPrompt, entry);
    return {
      route: {
        plan: mode === 'confirm' ? { kind: 'confirm', text: spokenConfirm(plan), pending: plan } : plan,
        gates: [],
        reason,
        category: 'command',
        action: 'send_message',
        ...(plan.contact ? { target: plan.contact } : {}),
      },
      entry,
    };
  };

  // \"Text Sarah that I'm running late\": ha-bluebubbles sends iMessage, RCS and SMS, but it
  // registers a service and no assistant tool, so the model is never offered anything to call.
  // This reader therefore acts rather than describing: it resolves the spoken name against the
  // contacts in settings and calls the service itself. Off by default, so a house that never
  // sends a message is untouched — and a sentence it cannot read (an unknown name, two Sarahs,
  // a service that is not domain.service) falls through to the model as it did before.
  let messagingNote: string | undefined;
  if (active.routing.enabled && active.messaging.enabled) {
    const messaging = messagingPlan({ utterance, config: active });
    if (messaging && 'error' in messaging) messagingNote = `messaging: ${messaging.error}`;
    else if (messaging?.kind === 'ask') return localCall({ kind: 'clarify', text: messaging.text }, messaging.reason);
    else if (messaging?.kind === 'send') {
      return localMessage(
        messaging.plan,
        messaging.reason,
        active.messaging.confirm ? 'confirm' : 'send',
      );
    }
  }

  let musicNote: string | undefined;
  if (active.routing.enabled && active.music.enabled) {
    const music = musicPlan({
      utterance,
      catalog,
      inventory,
      config: active,
      ...(deviceOf(request) ? { deviceId: deviceOf(request)! } : {}),
    });
    if (music && 'error' in music) musicNote = `music: ${music.error}`;
    // An error means the sentence is a music request this reader cannot place — no speaker,
    // or a service with no slot for the name. Falling through gives the model its say
    // instead of answering a request with a refusal.
    if (music && !('error' in music)) return localCall(music.plan, music.reason);
  }

  // "Pause", "volume up", "next song", "turn the TV off": a command with no names in it.
  // The player is the one already playing, or the one in the room the sentence names — for
  // Music Assistant that entity is Music Assistant, so pausing it pauses the music. A command
  // with nothing playing, or two players just as plausible, is not read here at all.
  let mediaNote: string | undefined;
  if (active.routing.enabled && active.media.enabled) {
    const media = mediaPlan({
      utterance,
      catalog,
      inventory,
      config: active,
      ...(deviceOf(request) ? { deviceId: deviceOf(request)! } : {}),
    });
    if (media && 'error' in media) mediaNote = `media: ${media.error}`;
    if (media && !('error' in media)) return localCall(media.plan, media.reason);
  }

  // "Set a pasta timer for 8 minutes", "add two minutes to the rice timer", "cancel all
  // timers": Home Assistant keeps timers itself, through the timer intents, and a
  // kiosk-satellite registers as a timer device so the timer rings where it was asked. The
  // sentence is read here and sent as the intent call, so the timers survive a dropped
  // network and two of them can run at once.
  if (active.routing.enabled && active.timers.enabled) {
    const timer = timerPlan({
      utterance,
      inventory,
      config: active,
      ...(deviceOf(request) ? { deviceId: deviceOf(request)! } : {}),
      ...(languageOf(request) ? { language: languageOf(request)! } : {}),
    });
    // A timer sentence this reader cannot place (no timer intents offered, a request for a
    // status only Home Assistant can answer) falls through to the model rather than being
    // refused here.
    if (timer) return localCall(timer.plan, timer.reason);
  }

  const entityNames = catalog.entities.map((entity) => entity.name);

  // "Nevermind.", "cancel that", "forget it": the sentence that ends the turn rather than
  // adding to it. Home Assistant has an intent for it and its answer is silence, so reading
  // it here ends the turn in milliseconds instead of spending the full model round trip the
  // chatter filter used to spend on it first — which is the whole delay between saying it and
  // the answer stopping. The readers above already own "stop" when a timer or a speaker could
  // be what was meant, so only a sentence nothing else claimed reaches this one.
  if (active.routing.enabled) {
    const cancel = cancelPlan(utterance, inventory);
    if (cancel) return localCall(cancel.plan, cancel.reason);
  }

  // "Office, Living Room, Kitchen, Bedroom, …, Door.": the microphone heard the assistant's own
  // list of names. Nothing in it asks for anything, but it is far past the chatter filter's word
  // limit, so it used to spend a decision call and then a full model round trip — the model
  // answered by naming things back, which the microphone heard in turn. A sentence that is only
  // names is answered with silence instead, and the loop closes. An armed question is exempt: the
  // answer to "which one did you mean" can be a list of names and has to reach the decision.
  if (active.routing.enabled && !pendingConfirmations.get(sessionKey(request, systemPrompt))) {
    const rollCall = looksLikeRollCall(utterance, catalog);
    if (rollCall) {
      const entry = ignoredEntry(startedAt, utterance, catalog, toolsOffered, catalogMs, rollCall);
      noteTrace(entry);
      stats.requests += 1;
      stats.ignored += 1;
      return {
        route: { plan: { kind: 'ignore', reason: rollCall, silence: active.speech.silence }, gates: [], reason: rollCall },
        entry,
      };
    }
  }

  // "Yeah." "Thank you." "Bye." asks nothing of the house or the world. Forwarded, it buys
  // a model reply ("Sure! What can I help you with?") nobody asked for and a TTS turn. A
  // pending confirmation never reaches here — the yes/no handler upstream answers it first.
  if (
    active.routing.enabled &&
    active.listening.enabled &&
    !looksLikeQuestion(utterance) &&
    looksLikeAcknowledgement(utterance) &&
    !pendingConfirmations.get(sessionKey(request, systemPrompt))
  ) {
    const reason = `acknowledgement, nothing to act on ("${utterance.trim()}")`;
    const entry = ignoredEntry(startedAt, utterance, catalog, toolsOffered, catalogMs, reason);
    noteTrace(entry);
    stats.requests += 1;
    stats.ignored += 1;
    return {
      route: { plan: { kind: 'ignore', reason, silence: active.speech.silence }, gates: [], reason },
      entry,
    };
  }

  // "no you", "ignore that", "thanks" — conversation, not a command. Answering it with a
  // decision call would cost a round trip and could nudge a device; the model server is the
  // right reader for it.
  if (active.routing.enabled) {
    // A question is the decision model's to classify, not this filter's: the questionnaire
    // already separates `query` from `information` from `unclear`, and the model can weigh a
    // sentence the keyword list cannot ("who won the game last night"). The filter keeps the
    // work it is good at — a terse aside that asks nothing at all ("thanks", "never mind") —
    // where a model round trip would buy nothing.
    const chatter = looksLikeQuestion(utterance) ? null : looksLikeChatter(utterance, catalog);
    if (chatter) {
      // "ignore that", "no you", "thanks": the model is the right reader for a reply to the
      // assistant, but a remark that was never addressed to it is answered with silence.
      const verdict = addresseeVerdict(active, utterance, catalog);
      if (verdict.silent) {
        const entry = ignoredEntry(startedAt, utterance, catalog, toolsOffered, catalogMs, verdict.reason);
        noteTrace(entry);
        stats.requests += 1;
        stats.ignored += 1;
        return {
          route: {
            plan: { kind: 'ignore', reason: verdict.reason, silence: active.speech.silence },
            gates: [],
            reason: verdict.reason,
          },
          entry,
        };
      }
      const entry: TraceEntry = {
        id: uid('trace'),
        at: startedAt,
        utterance,
        route: 'forward',
        reason: chatter,
        gates: [],
        backend: 'off',
        catalogSource: catalog.source,
        catalogExposure: catalog.exposure,
        toolsOffered,
        timings: { catalogMs, questionsMs: 0, decideMs: 0 },
        totalMs: Date.now() - startedAt,
      };
      noteTrace(entry);
      recordTurn(request, systemPrompt, entry);
      stats.requests += 1;
      stats.bypassed += 1;
      return {
        route: { plan: { kind: 'forward', reason: chatter } as Plan, gates: [], reason: chatter },
        entry,
        bypass: chatter,
      };
    }
  }

  /**
   * Decide one sentence: extraction, question set, the model, then the routing gates.
   *
   * Kept as a closure so a compound sentence can be read clause by clause against the same
   * catalog, thresholds and tool inventory as the sentence as a whole.
   */
  const decideFor = async (text: string) => {
    // The room a request was spoken in, from the device that heard it — the same room a
    // "here" command lands in, so the model's `spoken_from_area` and the router agree.
    const spokenFromArea = spokenArea(catalog, deviceId)?.name ?? active.catalog.defaultArea;
    const questionsStarted = Date.now();
    const extraction = extract(text, { entityNames });
    const built = buildQuestions(catalog, extraction, {
      maxOptions: active.decision.maxOptions,
      defaultArea: active.catalog.defaultArea,
    });
    questionsMs += Date.now() - questionsStarted;

    // A repeated sentence against an unchanged house does not need another model round trip.
    const key =
      active.decision.cache && !isQuestion(text)
        ? decisionKey({
            utterance: text,
            language: languageOf(request),
            model: active.decision.model,
            baseUrl: active.decision.baseUrl,
            spokenFromArea,
            questions: built.questions,
            homeSignature: homeSignature(catalog),
          })
        : '';
    const remembered = key ? cachedDecision(key) : null;

    const decision =
      remembered ??
      (active.decision.backend === 'systemone' && active.decision.baseUrl
        ? await decide({
            utterance: text,
            catalog,
            questions: built.questions,
            spokenFromAreaName: spokenFromArea,
            language: languageOf(request),
            config: active,
            conversation: historyOf(request.messages, active.decision.historyTurns),
          })
        : heuristicDecide({
            utterance: text,
            catalog,
            questions: built.questions,
            spokenFromAreaName: spokenFromArea,
            language: languageOf(request),
            config: active,
            built,
          }));
    if (!remembered && key) rememberDecision(key, decision);
    const routed = routeRequest({
      utterance: text,
      deviceId,
      language: languageOf(request),
      catalog,
      answers: decision.answers,
      built,
      extraction,
      config: active,
      inventory,
      systemPrompt,
    });
    return { extraction, built, decision, routed };
  };

  const first = await decideFor(utterance);
  const { extraction, built, decision } = first;
  let result: RouteResult = active.routing.enabled
    ? first.routed
    : { plan: { kind: 'forward', reason: 'routing disabled' } as Plan, gates: [], reason: 'routing disabled' };

  // A compound sentence — "turn off the lights and lock the door" — is two actions, and one
  // action cannot satisfy it. Read each clause on its own and take the whole set only when
  // every clause resolved: acting on half a sentence is the outcome worth avoiding, so a
  // clause the fast path cannot read sends the whole sentence to the model instead.
  const clauses = active.routing.enabled ? splitClauses(utterance) : [];
  const answeredElsewhere = result.plan.kind === 'clarify' || result.plan.kind === 'confirm';
  if (clauses.length >= 2 && !answeredElsewhere) {
    const calls: ToolCall[] = [];
    const clauseGates: Gate[] = [];
    for (const clause of clauses) {
      const part = (await decideFor(clause)).routed;
      const plan = part.plan;
      if (plan.kind === 'calls') calls.push(...plan.calls);
      else if (plan.kind === 'tool') {
        calls.push({
          tool: plan.tool,
          args: plan.args,
          targets: plan.targets,
          action: plan.action,
          ...(plan.domain ? { domain: plan.domain } : {}),
        });
      } else break;
      clauseGates.push(...part.gates);
    }
    if (calls.length >= 2 && calls.length === clauses.length) {
      const head = calls[0]!;
      result = {
        plan: { kind: 'calls', calls, action: head.action, ...(head.domain ? { domain: head.domain } : {}) },
        gates: [...result.gates, ...clauseGates],
        reason: `compound request split into ${calls.length} calls`,
        category: 'command',
        action: head.action,
        target: head.targets[0],
      };
    } else if (result.plan.kind !== 'forward' || !/^compound/i.test(result.reason)) {
      result = {
        plan: { kind: 'forward', reason: 'compound request: at least one clause is not something the fast path can call' },
        gates: [...result.gates, ...clauseGates],
        reason: 'compound request: at least one clause is not something the fast path can call',
      };
    }
  }

  // The model read the sentence as a question about the world rather than about the house —
  // and it cannot answer it itself: its answers are choices, so it can say "this is
  // information" but never "2+2". The readers ran first and declined, because the strict reader
  // wants an opening that introduces arithmetic and a spoken question need not have one. They
  // get one more look now, with the opening allowed to be anything: if what is left is
  // arithmetic and nothing else, the proxy issues the call itself.
  if (active.suite.enabled && result.plan.kind === 'forward' && result.category === 'information') {
    const loose = readLooseCalculation(utterance);
    const tool = loose ? findTool(inventory, loose.tool) : undefined;
    if (loose && tool) {
      result = {
        plan: { kind: 'tool', tool: tool.name, args: loose.args, targets: [loose.about], action: loose.tool },
        gates: result.gates,
        reason: `${loose.tool} for ${loose.about} — the model called it information and the reader found the sum, no second model call`,
        category: 'query',
        action: loose.tool,
        target: loose.about,
      };
    }
  }

  // The fast path cannot resolve this one — it was going to forward the sentence to the
  // model server, or ask a clarifying question aloud. Either way a remark that was never
  // addressed to the assistant must not be answered at all. When the decision model was
  // asked (`Q.addressed`) its answer is used; when it was not — a pass-through install, no
  // backend, a model that is down — the local reader decides.
  //
  // Only a plan that was already unsure of itself is judged here. A plan the fast path
  // resolved into a tool call is left alone: the model's answer to a brand-new question is
  // not yet calibrated against the house, and silencing a real command is worse than
  // answering a remark.
  const unresolved = result.plan.kind === 'forward' || result.plan.kind === 'clarify' || result.plan.kind === 'confirm';
  const verdict = unresolved
    ? addresseeVerdict(active, utterance, catalog, readiness.ready ? first.decision.answers : undefined)
    : undefined;
  // How close the addressee read was belongs in the trace on every decided turn, not only
  // on the unresolved ones: the exported trace is what the threshold is tuned from, and a
  // turn with no number gives nothing to tune against.
  if (active.listening.enabled && readiness.ready) {
    const addressed = noulOf(first.decision.answers, Q.addressed);
    if (typeof addressed === 'number') {
      const threshold = round(1 - active.listening.confidence, 3);
      result.gates.push({
        question: Q.addressed,
        probability: round(addressed, 3),
        threshold,
        passed: addressed >= threshold,
        note: !verdict
          ? `executed without the addressee gate — the decision model put ${Math.round(addressed * 100)}% on it being addressed to the assistant`
          : verdict.silent
            ? 'read as not addressed — the turn is silenced'
            : `the decision model put ${Math.round(addressed * 100)}% on it being addressed to the assistant`,
      });
    }
  }
  if (verdict?.silent) {
    const ignored = ignoredEntry(startedAt, utterance, catalog, toolsOffered, catalogMs, verdict.reason, {
      gates: [...result.gates],
      ...(readiness.ready
        ? {
            decisionMs: decision.latencyMs,
            backend: decision.backend,
            model: decision.model,
            timings: { catalogMs, questionsMs, decideMs: decision.latencyMs },
            entities: catalog.entities.length,
            ...(decision.cached ? { decisionCached: true } : {}),
          }
        : {}),
    });
    noteTrace(ignored);
    stats.requests += 1;
    stats.ignored += 1;
    return {
      route: {
        plan: { kind: 'ignore', reason: verdict.reason, silence: active.speech.silence },
        gates: result.gates,
        reason: verdict.reason,
      },
      entry: ignored,
    };
  }

  const entry: TraceEntry = {
    id: uid('trace'),
    at: Date.now(),
    utterance,
    ...(languageOf(request) ? { language: languageOf(request) } : {}),
    route: result.plan.kind,
    reason: result.reason,
    ...(result.plan.kind === 'tool' ? { tool: result.plan.tool, args: result.plan.args } : {}),
    ...(result.plan.kind === 'calls'
      ? { calls: result.plan.calls.map((call) => ({ tool: call.tool, args: call.args })) }
      : {}),
    ...(result.category ? { category: result.category } : {}),
    ...(result.action ? { action: result.action } : {}),
    ...(result.target ? { target: result.target } : {}),
    gates: result.gates,
    decisionMs: decision.latencyMs,
    timings: { catalogMs, questionsMs, decideMs: decision.latencyMs },
    totalMs: Date.now() - startedAt,
    inputTokens: decision.inputTokens,
    backend: decision.backend,
    catalogSource: catalog.source,
    catalogExposure: catalog.exposure,
    ...(decision.cached ? { decisionCached: true } : {}),
    entities: catalog.entities.length,
    ...(toolsOffered.length ? { toolsOffered } : {}),
    model: decision.model,
    ...(result.plan.kind === 'clarify' ? { clarification: result.plan.text } : {}),
  };

  if (!readiness.ready) {
    entry.backend = 'off';
    entry.reason = `pass-through: ${readiness.reason}`;
  }

  // A forwarded music or media sentence says why it was not played here, so the trace answers
  // the question instead of the person asking it twice.
  if (entry.route === 'forward') {
    const note = messagingNote ?? mediaNote ?? musicNote;
    if (note) entry.reason = `${entry.reason} (${note})`;
  }

  stats.requests += 1;
  // Only a real decision counts toward the average; pass-throughs and probes don't.
  if (readiness.ready) stats.decisionMs += decision.latencyMs;
  switch (result.plan.kind) {
    case 'tool':
      stats.toolCalls += 1;
      stats.routable += 1;
      break;
    case 'calls':
      stats.toolCalls += result.plan.calls.length;
      stats.routable += 1;
      break;
    case 'forward':
      stats.forwarded += 1;
      break;
    case 'clarify':
      stats.clarifications += 1;
      break;
    case 'confirm':
      stats.confirmations += 1;
      break;
    case 'ignore':
      stats.ignored += 1;
      break;
    default:
      break;
  }
  noteTrace(entry);
  recordTurn(request, systemPrompt, entry);

  return { route: result, entry, ...(readiness.ready ? {} : { bypass: readiness.reason }) };
}

/**
 * Record what the model server answered against the turn that was forwarded.
 *
 * The response was already streamed to Home Assistant; this is the copy for the Monitor,
 * so a forwarded row can show the reply and the tools the model used instead of only
 * saying that a request went out.
 */
/** Cap on a tool result kept on a trace; the dashboard and Matrix both cap again. */
const TOOL_RESULT_LIMIT = 4000;

/**
 * What Home Assistant returned for the calls this round is answering.
 *
 * Kept on the trace so a notification can say what the tool answered, not only what the
 * proxy decided to speak; capped so a chatty result cannot bloat a trace row.
 */
function toolResultOf(toolMessages: OpenAIMessage[]): string | string[] | undefined {
  const texts: string[] = [];
  for (const message of toolMessages) {
    const text = textOf(message.content).trim();
    if (!text) continue;
    texts.push(text.length > TOOL_RESULT_LIMIT ? `${text.slice(0, TOOL_RESULT_LIMIT)}…` : text);
  }
  if (texts.length === 0) return undefined;
  return texts.length === 1 ? texts[0] : texts;
}

function recordForwardedAnswer(id: string | undefined, answer: ForwardedAnswer | undefined): void {
  if (!id || !answer) return;
  const patch: Partial<TraceEntry> = {};
  if (answer.text) patch.upstreamReply = answer.text;
  if (answer.calls?.length) patch.upstreamCalls = answer.calls;
  if (answer.status && answer.status !== 200) patch.upstreamStatus = answer.status;
  if (answer.error) patch.error = answer.error;
  if (Object.keys(patch).length) updateTrace(id, patch);
}

export async function handleChatCompletions(
  request: OpenAIChatRequest,
  rawBody: string,
  response: ServerResponse,
  /** Overridden by the tests; the server always uses the saved configuration. */
  override?: Config,
): Promise<void> {
  const active = override ?? loadConfig();

  /**
   * Nothing is decided until the user asks for it. Two ways in: the configured backend
   * with autoStart on, or a request that names the router model explicitly — the second
   * is what makes the proxy safe to install in front of a working client, because a
   * request that does not ask for it is forwarded byte-for-byte.
   */
  const wanted = (request.model ?? '').trim() === ROUTER_MODEL || active.decision.autoStart;
  const canDecide =
    active.routing.enabled &&
    active.decision.backend !== 'none' &&
    (active.decision.backend !== 'systemone' || Boolean(active.decision.baseUrl));

  if (!wanted || !canDecide) {
    const utterance = lastUserMessage(request.messages ?? []) ?? '';
    const reason = !wanted
      ? `pass-through: model "${request.model ?? ''}" is not "${ROUTER_MODEL}" and autoStart is off`
      : active.decision.backend === 'none'
        ? 'pass-through: no decision backend configured'
        : 'pass-through: no decision base URL configured';

    // No model will be asked on this path, so the local reader is the only thing that can
    // tell a request from a remark. Without it, every overheard sentence is forwarded and
    // answered.
    if (active.listening.enabled && active.listening.local && utterance) {
      const catalog = await getCatalog(active, systemPromptOf(request.messages ?? []));
      const verdict = addresseeVerdict(active, utterance, catalog);
      if (verdict.silent) {
        const ignoredId = uid('trace');
        rememberTrace({
          id: ignoredId,
          at: Date.now(),
          utterance,
          route: 'ignore',
          reason: verdict.reason,
          gates: [],
          backend: 'off',
          catalogSource: catalog.source,
          ...(request.model ? { model: request.model } : {}),
        });
        updateTrace(ignoredId, { said: active.speech.silence });
        stats.requests += 1;
        stats.ignored += 1;
        respondText(
          { model: request.model ?? 'proxy', stream: Boolean(request.stream), id: completionId() },
          active.speech.silence,
          response,
        );
        return;
      }
    }

    stats.requests += 1;
    stats.bypassed += 1;
    const forwarded: TraceEntry = {
      id: uid('trace'),
      at: Date.now(),
      utterance,
      route: 'forward',
      reason,
      gates: [],
      backend: 'off',
      ...(request.model ? { model: request.model } : {}),
    };
    rememberTrace(forwarded);
    // Even with no fast path, the follow-up round belongs under this sentence.
    recordTurn(request, systemPromptOf(request.messages ?? []), forwarded);
    const forwardedAnswer = await forwardUpstream(request, rawBody, response, override);
    recordForwardedAnswer(forwarded.id, forwardedAnswer);
    return;
  }

  const options = (): ChunkOptions => ({
    model: request.model ?? 'proxy',
    stream: Boolean(request.stream),
    id: completionId(),
  });

  const messages = request.messages ?? [];
  const systemPrompt = systemPromptOf(messages);
  const key = sessionKey(request, systemPrompt);

  // 1. A round whose newest messages are tool results is a speech round.
  //
  // It has to be the newest thing in the request: a tool message further back is history.
  // Home Assistant replays the whole chat log, so "contains a tool result" is not the same
  // as "this turn is the answer to a tool call" — treating history as a speech round made
  // the proxy answer a brand-new question with the previous action's sentence
  // ("What's two plus two?" -> "Turned off Kitchen Lights.").
  const trailingTools: OpenAIMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'tool') break;
    trailingTools.unshift(message);
  }
  const toolMessages = trailingTools;
  const toolMessage = trailingTools[trailingTools.length - 1];
  const toolResult = toolMessages.length > 0 ? toolResultOf(toolMessages) : undefined;
  if (toolMessage) {
    // Per-call policy first. A rule can silence a lamp, keep a shopping list speaking, or say
    // something of its own — one setting for every intent was too blunt.
    // A round can carry calls this proxy issued and calls the model issued — the second
    // kind arrives when a forwarded request was answered with a tool call of the model's
    // own. `issuedCalls` only knows the first kind, and without a descriptor for the second
    // no rule could match it, so the round fell to the default and a plain question was
    // answered with silence. The announcement Home Assistant replays carries the name and
    // the arguments, which is enough to identify the call.
    const announcements = announcedCalls(messages);
    const described = toolMessages.map((message) => {
      const issued = message.tool_call_id ? issuedCalls.get(message.tool_call_id) : undefined;
      const announced = message.tool_call_id ? announcements.get(message.tool_call_id) : undefined;
      const call = issued
        ? { tool: issued.tool, domain: issued.domain, action: issued.action, targets: issued.targets }
        : announced
          ? descriptorFromAnnouncement(announced.name, announced.arguments)
          : {};
      return {
        message,
        args: issued?.args ?? (announced ? parseToolArguments(announced.arguments) : undefined),
        call,
        ours: Boolean(issued),
      };
    });
    const ruled = described.map(({ call }) => ruleFor(active.speech.rules, call));
    const silenced = ruled.filter((rule) => rule?.mode === 'silent').length;
    const silence = active.speech.silence || '';
    // A rule that says anything at all takes the round out of the model's hands.
    const ruleTookOver = ruled.some(Boolean);
    // Which turn is this round answering? When the proxy issued the calls, the call knows
    // the turn that issued it. When the *model* did — the forwarded case — the conversation
    // remembers its newest turn, which is the sentence this round is answering. That is what
    // makes a forwarded request and the reply that follows read as one row rather than two
    // unrelated ones. A round with neither (a restart, an unrelated conversation) stays its
    // own row instead of being attached to the wrong turn.
    const ownerFromCalls = described
      .map((item) =>
        item.message.tool_call_id ? issuedCalls.get(item.message.tool_call_id)?.turnId : undefined,
      )
      .find(Boolean);
    // A request replays the conversation, so the sentence this round is answering is its
    // last user message — the same link Home Assistant itself keeps.
    const replayed = lastUserMessage(messages) ?? '';
    const previousTurn = lastTurnFor(key, replayed);
    const owner = ownerFromCalls ?? previousTurn?.id;
    if (active.speech.afterTool === 'upstream' && !ruleTookOver) {
      // This round leaves the proxy without a row of its own, so the forwarded answer would
      // have nowhere to land. Give it one, attached to the sentence it is answering.
      const forwardedRound: TraceEntry = {
        id: uid('trace'),
        at: Date.now(),
        utterance: replayed,
        route: 'forward',
        reason: 'speech.afterTool is "upstream": the model server wrote this round',
        gates: [],
        backend: 'off',
        ...(owner ? { answersTurn: owner } : {}),
        ...(toolResult !== undefined ? { toolResult } : {}),
        ...(request.model ? { model: request.model } : {}),
      };
      rememberTrace(forwardedRound);
      const answer = await forwardUpstream(request, rawBody, response, override);
      recordForwardedAnswer(forwardedRound.id, answer);
      return;
    }
    // A question is owed an answer. The quiet default is written for commands — nobody wants
    // the house narrated — but applying it to a question is how "is the door locked?" came
    // back as nothing at all. It covers the proxy's own calls too: "what's two plus two?"
    // is answered by asking `calculate`, and "quiet after a tool call" then left the person
    // with no answer at all. A rule that silences the call still wins, so nothing that was
    // deliberately quiet becomes noisy.
    const owedAnswer = previousTurn?.category === 'query' && silenced === 0;
    // A rule that said "Speak it" or showed a custom sentence is an instruction to say
    // something, so the silence marker is not an acceptable outcome for that round.
    const askedForSpeech = ruled.some((rule) => rule?.mode === 'speak' || rule?.mode === 'custom');
    // A tool whose result is prose — a web hit, a list of places, a forecast — has no local
    // sentence worth speaking: "Done with search_web" is worse than a model round trip. Unless
    // a rule silenced it, the round goes to the model, which is holding the result anyway.
    const wantsWords = silenced === 0 && described.some((item) => needsModelWords(item.call.tool));

    // null means "let Home Assistant, or the template, say it".
    const resolved = described.map((item, index) => {
      const rule = ruled[index];
      if (rule?.mode === 'silent') return '';
      if (rule?.mode === 'custom') {
        const template = rule.say ?? '';
        const spokenItem = spokenItemOf(item.args);
        return interpolateSpeech(template, {
          entity: humanTarget(item.call.targets),
          action: actionPhrase(item.call.action, template, spokenItem),
          item: spokenItem,
        });
      }
      // An explicit "speak" outranks the default, which is the point of the rule.
      if (rule?.mode === 'speak') return null;
      // No rule, so the default decides: "stay quiet" means quiet, anything else lets Home
      // Assistant or the template speak. A question overrides the quiet default, because
      // there is an answer to give and saying nothing is not one.
      if (owedAnswer) return null;
      return active.speech.afterTool === 'empty' ? '' : null;
    });
    const parts: string[] = [];
    described.forEach((item, index) => {
      const fixed = resolved[index];
      if (typeof fixed === 'string') {
        if (fixed) parts.push(fixed);
        return;
      }
      // Tool results the proxy never issued carry no Home Assistant speech, so the suites it
      // knows how to read are read here — a travel time becomes a sentence about the route.
      // Everything else stays empty and is handed to the model below.
      const mine = item.ours
        ? ''
        : spokenToolResult(
            item.call.tool,
            item.args,
            textOf(item.message.content) || undefined,
            languageOf(request),
          );
      if (mine) {
        parts.push(mine);
        return;
      }
      const said = speechForLastTool(
        item.message.tool_call_id,
        textOf(item.message.content) || undefined,
        languageOf(request),
      );
      if (said) parts.push(said);
    });
    const text = [...new Set(parts)].join(' ').trim();

    // A question the model answered with a call of its own, or a round whose rule asked for
    // speech that no local sentence could provide: the model already holds the tool result,
    // so hand the round to it rather than answering with silence. A rule that says "Speak
    // it" and then says nothing is the bug this branch exists to prevent.
    if (!text && (owedAnswer || askedForSpeech || wantsWords)) {
      const owedEntry: TraceEntry = {
        id: uid('trace'),
        at: Date.now(),
        utterance: '',
        route: 'forward',
        reason: askedForSpeech
          ? `the rule asked for speech and no local sentence could be built, so the model said it (${describeRules(
              described.map((item) => item.call),
            )})`
          : owedAnswer
            ? `the answer to a question was spoken by the model (${describeRules(
                described.map((item) => item.call),
              )})`
            : `the tool answers in prose, so the model phrased it (${describeRules(
                described.map((item) => item.call),
              )})`,
        gates: [],
        backend: 'speech',
        ...(owner ? { answersTurn: owner } : {}),
        ...(toolResult !== undefined ? { toolResult } : {}),
        ...(toolMessages[0]?.tool_call_id ? { tool: toolMessages[0].tool_call_id } : {}),
      };
      rememberTrace(owedEntry);
      const answeredAt = Date.now();
      let answer: ForwardedAnswer | undefined;
      try {
        answer = await forwardUpstream(request, rawBody, response, override);
      } finally {
        updateTrace(owedEntry.id, { upstreamMs: Date.now() - answeredAt, totalMs: Date.now() - owedEntry.at });
        recordForwardedAnswer(owedEntry.id, answer);
      }
      return;
    }
    const reason = !text
      ? `silent by rule (${describeRules(described.map((item) => item.call))}, sent "${silence}")`
      : ruleTookOver
        ? `answered by rule (${describeRules(
            described.filter((_item, index) => resolved[index] !== null && resolved[index] !== '').map((item) => item.call),
          )}${silenced ? `, ${silenced} of ${toolMessages.length} silent` : ''})`
        : `answered from Home Assistant's tool result (speech.afterTool = "${active.speech.afterTool}")`;
    rememberTrace({
      id: uid('trace'),
      at: Date.now(),
      utterance: '',
      route: 'text',
      reason,
      gates: [],
      backend: 'speech',
      ...(owner ? { answersTurn: owner } : {}),
      ...(text ? { said: text } : {}),
      ...(toolResult !== undefined ? { toolResult } : {}),
      ...(toolMessage.tool_call_id ? { tool: toolMessage.tool_call_id } : {}),
    });
    // An empty string still starts a TTS job in some pipelines; a pause marker is silence.
    respondText(options(), text || silence, response);
    return;
  }

  const utterance = lastUserMessage(messages);
  if (!utterance) {
    const shapes = [...new Set(messages.map((message) => `${message.role}:${Array.isArray(message.content) ? 'parts' : typeof message.content}`))];
    const empty: TraceEntry = {
      id: uid('trace'),
      at: Date.now(),
      utterance: '',
      route: 'forward',
      reason: `pass-through: no user text to read in the request (${shapes.join(', ') || 'no messages'})`,
      gates: [],
      backend: 'off',
    };
    rememberTrace(empty);
    stats.requests += 1;
    stats.bypassed += 1;
    const emptyAnswer = await forwardUpstream(request, rawBody, response, override);
    recordForwardedAnswer(empty.id, emptyAnswer);
    return;
  }

  // 2. An armed yes/no question, answered by this utterance.
  const pending = pendingConfirmations.get(key);
  if (pending) {
    if (Date.now() > pending.expiresAt) {
      pendingConfirmations.delete(key);
    } else if (YES.test(utterance)) {
      pendingConfirmations.delete(key);
      const confirmedId = uid('trace');
      const planTarget =
        pending.plan.kind === 'send'
          ? pending.plan.contact
          : pending.plan.kind === 'tool'
            ? pending.plan.targets[0]
            : pending.plan.calls.flatMap((call) => call.targets)[0];
      if (pending.plan.kind === 'send') {
        // The armed question was "Should I text Sarah …?", and there is no tool to emit for it.
        const sending = pending.plan;
        rememberTrace({
          id: confirmedId,
          at: Date.now(),
          utterance,
          route: 'send',
          reason: `confirmed by the speaker (${pending.utterance})`,
          tool: sending.service,
          args: sendServiceData(sending),
          gates: [],
          category: 'command',
          action: 'send_message',
          ...(sending.contact ? { target: sending.contact } : {}),
          backend: 'confirmation',
          ...(pending.turnId ? { answersTurn: pending.turnId } : {}),
        });
        await sendMessage(active, options(), sending, response, confirmedId);
        return;
      }
      emitToolCall(response, options(), pending.plan, confirmedId);
      rememberTrace({
        id: confirmedId,
        at: Date.now(),
        utterance,
        route: 'tool',
        reason: `confirmed by the speaker (${pending.utterance})`,
        ...(pending.plan.kind === 'tool'
          ? { tool: pending.plan.tool, args: pending.plan.args }
          : { calls: pending.plan.calls.map((call) => ({ tool: call.tool, args: call.args })) }),
        ...(pending.plan.action ? { action: pending.plan.action } : {}),
        ...(planTarget ? { target: planTarget } : {}),
        gates: [],
        backend: 'confirmation',
        ...(pending.turnId ? { answersTurn: pending.turnId } : {}),
      });
      return;
    } else if (NO.test(utterance)) {
      pendingConfirmations.delete(key);
      rememberTrace({
        id: uid('trace'),
        at: Date.now(),
        utterance,
        route: 'text',
        reason: `confirmation declined by the speaker (${pending.utterance})`,
        said: 'Okay, cancelled.',
        gates: [],
        backend: 'confirmation',
        ...(pending.turnId ? { answersTurn: pending.turnId } : {}),
      });
      respondText(options(), 'Okay, cancelled.', response);
      return;
    } else {
      pendingConfirmations.delete(key);
    }
  }

  // 3. Decide and route.
  let result: PipelineResult;
  try {
    result = await runPipeline(request, utterance, systemPrompt, active);
  } catch (error) {
    if (error instanceof DecisionUnavailable) {
      stats.errors += 1;
      // The model is unreachable, but the sentence may be one the local heuristic reads
      // without any doubt. Try it before handing a 30-second turn to the model server:
      // if it is not confident, nothing changes and the request is forwarded as before.
      const local = await runPipeline(request, utterance, systemPrompt, {
        ...active,
        decision: { ...active.decision, backend: 'heuristic' },
      }).catch(() => null);
      const localPlan = local?.route.plan;
      const usable =
        localPlan &&
        (localPlan.kind === 'tool' ||
          localPlan.kind === 'calls' ||
          localPlan.kind === 'clarify' ||
          localPlan.kind === 'confirm' ||
          localPlan.kind === 'send' ||
          localPlan.kind === 'ignore');
      if (local && usable) {
        const note = `decision unavailable (${error.message}) — read locally instead`;
        updateTrace(local.entry.id, { reason: note, error: error.message });
        result = { ...local, entry: { ...local.entry, reason: note } };
      } else {
        const unavailable: TraceEntry = {
          id: uid('trace'),
          at: Date.now(),
          utterance,
          route: 'forward',
          reason: `decision unavailable: ${error.message}`,
          gates: [],
          error: error.message,
        };
        rememberTrace(unavailable);
        const fallbackAnswer = await forwardUpstream(request, rawBody, response, override);
        recordForwardedAnswer(unavailable.id, fallbackAnswer);
        return;
      }
    } else {
      stats.errors += 1;
      throw error;
    }
  }

  const plan = result.route.plan;
  switch (plan.kind) {
    case 'tool':
    case 'calls':
      emitToolCall(response, options(), plan, result.entry.id);
      return;
    case 'clarify':
    case 'text':
      updateTrace(result.entry.id, { said: plan.text });
      respondText(options(), plan.text, response);
      return;
    case 'ignore':
      // Heard, judged a remark, answered with the configured silence.
      updateTrace(result.entry.id, { said: plan.silence });
      respondText(options(), plan.silence, response);
      return;
    case 'confirm':
      pendingConfirmations.set(key, {
        plan: plan.pending,
        utterance,
        expiresAt: Date.now() + active.speech.confirmSeconds * 1000,
        turnId: result.entry.id,
      });
      updateTrace(result.entry.id, { said: plan.text });
      respondText(options(), plan.text, response);
      return;
    case 'send':
      // Nothing to emit: ha-bluebubbles has no assistant tool, so the proxy makes the call.
      await sendMessage(active, options(), plan, response, result.entry.id);
      return;
    case 'forward':
    default: {
      // A forwarded turn is as slow as the model server is; measure it, because that
      // number is the answer to "why did that take half a minute".
      const forwardStarted = Date.now();
      let answer: ForwardedAnswer | undefined;
      try {
        answer = await forwardUpstream(request, rawBody, response, override);
      } finally {
        updateTrace(result.entry.id, {
          upstreamMs: Date.now() - forwardStarted,
          totalMs: Date.now() - result.entry.at,
        });
        recordForwardedAnswer(result.entry.id, answer);
      }
      break;
    }
  }
}

/**
 * Send the message and answer with what actually happened.
 *
 * The proxy is the one talking to Home Assistant here, so the turn ends with a sentence it can
 * honestly say: "Sent it to Sarah." only once the service returned, and the reason when it did
 * not. A failure is spoken rather than swallowed — a message that never went out must never
 * sound like one that did.
 */
async function sendMessage(
  config: Config,
  options: ChunkOptions,
  plan: SendPlan,
  response: ServerResponse,
  turnId: string,
): Promise<void> {
  const outcome = await callService(config, plan.service, sendServiceData(plan));
  const failure = outcome.error || 'Home Assistant refused the request';
  const text = outcome.ok ? spokenSend(plan) : spokenFailure(plan, failure);
  updateTrace(turnId, { said: text, ...(outcome.ok ? {} : { error: failure }) });
  respondText(options, text, response);
}

/**
 * Send the call, or the calls.
 *
 * Each call gets its own id and is remembered against it, because the follow-up round
 * arrives as one tool message per call and each is spoken locally.
 */
function emitToolCall(
  response: ServerResponse,
  options: ChunkOptions,
  plan: Extract<Plan, { kind: 'tool' } | { kind: 'calls' }>,
  /** The trace entry of the turn issuing these calls, so the speech round can nest under it. */
  turnId?: string,
): void {
  const calls = plan.kind === 'calls' ? plan.calls : [plan];
  const prepared = calls.map((call) => {
    const id = uid('call');
    issuedCalls.set(id, {
      action: call.action,
      targets: call.targets,
      ...(call.domain ? { domain: call.domain } : {}),
      tool: call.tool,
      args: call.args,
      ...(turnId ? { turnId } : {}),
      at: Date.now(),
    });
    return { id, name: call.tool, args: JSON.stringify(call.args) };
  });
  respondToolCalls(options, prepared, response);
}

/** A past-tense verb for `{action}` in a custom sentence. */
function actionVerb(action: string | undefined): string {
  if (!action) return '';
  return ACTION_VERBS[action] ?? action.replace(/_/g, ' ');
}

/** The free-text item a list call carries, so "Added Milk" can name it. */
function spokenItemOf(args: Record<string, unknown> | undefined): string {
  const raw = args?.item ?? args?.text ?? args?.search_query;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** A short, readable identity for a round of calls, used in the trace reason. */
function describeRules(calls: { tool?: string; domain?: string; action?: string }[]): string {
  const names = calls.map((call) => call.tool ?? [call.domain, call.action].filter(Boolean).join('.') ?? 'call');
  return names.length > 1 ? `${names.length} calls: ${names.join(', ')}` : names[0] ?? 'no call';
}
