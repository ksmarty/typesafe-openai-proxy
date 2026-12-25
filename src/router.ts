/**
 * The decision tree.
 *
 * A typed answer only becomes an action when it clears its own confidence gate *and*
 * the top-two margin is wide enough to mean the model actually chose. Everything that
 * fails a gate falls through to the forward path, so the worst case is exactly the
 * behaviour the user had before the proxy existed.
 */

import {
  ACTION_VERBS,
  INCREASING_ACTIONS,
  RISKY_ACTIONS,
  RISKY_DEVICE_CLASSES,
  RISKY_DOMAINS,
  specFor,
} from './actions.js';
import { answerCount, answerStateQuestion } from './answer.js';
import { clockNow, isTimeQuestion, spokenTime } from './clock.js';
import { DEFAULT_TEMPLATES, type Config, type DecisionThresholds, type SpeechTemplates } from './config.js';
import { splitListItems } from './extract.js';
import type { Extraction } from './extract.js';
import { Q, NO_AREA, NO_DOMAIN, NO_SINGLE_ENTITY, NOT_TARGETED, actionQuestion } from './questions.js';
import type { BuiltQuestions } from './questions.js';
import type {
  Answer,
  Catalog,
  CatalogEntity,
  ChoiceAnswer,
  Gate,
  MultiCallPlan,
  Plan,
  RouteResult,
  ToolCall,
  ToolCallPlan,
} from './types.js';
import { buildToolCall, describeInventory, findTool, hasTool, magnitudeStep, relativeTarget } from './toolcall.js';
import type { ToolInventory } from './toolcall.js';
import { INTENTS } from './actions.js';
import { mentionedTargets, uniqueAreaMention, uniqueEntityMention, uniqueFloorMention } from './catalog.js';
import type { MentionedTarget } from './catalog.js';
import { mediaSearchCall, roomSpeaker, spokenArea } from './music.js';
import { marginOf } from './systemone.js';
import { round, normalise } from './util.js';
import { hasCommandVerb } from './chatter.js';
import { namesSomethingInTheHouse } from './addressee.js';

export interface RouteContext {
  utterance: string;
  language?: string;
  catalog: Catalog;
  answers: Record<string, Answer>;
  built: BuiltQuestions;
  extraction: Extraction;
  config: Config;
  inventory: ToolInventory;
  /**
   * The Home Assistant device that heard the sentence, when the request named one. Its area
   * is the room the sentence was spoken in — "turn on the lights" means this room, not the
   * area the proxy is configured with.
   */
  deviceId?: string;
  /**
   * The system prompt this request carried, when there was one. Home Assistant puts the
   * current time in it, which is the clock an answer about the time should be read from.
   */
  systemPrompt?: string;
}

export function choiceOf(answers: Record<string, Answer>, id: string): ChoiceAnswer | undefined {
  const answer = answers[id];
  return answer && answer.type === 'choice' ? answer : undefined;
}

export function noulOf(answers: Record<string, Answer>, id: string): number | undefined {
  const answer = answers[id];
  return answer && answer.type === 'noul' ? answer.noul : undefined;
}

function gateChoice(
  gates: Gate[],
  question: string,
  answer: ChoiceAnswer | undefined,
  threshold: number,
  minMargin: number,
): boolean {
  if (!answer) {
    gates.push({ question, passed: false, threshold });
    return false;
  }
  const margin = marginOf(answer);
  const probability = answer.probabilities[answer.choice] ?? answer.confidence;
  const passed = probability >= threshold && margin >= minMargin;
  gates.push({
    question,
    choice: answer.choice,
    probability: round(probability, 3),
    margin,
    threshold,
    passed,
  });
  return passed;
}

function gateNoul(gates: Gate[], question: string, value: number | undefined, threshold: number): boolean {
  const passed = value !== undefined && value >= threshold;
  gates.push({ question, probability: value, threshold, passed });
  return passed;
}

function forward(reason: string, gates: Gate[], extra: Partial<RouteResult> = {}): RouteResult {
  return { plan: { kind: 'forward', reason }, gates, reason, ...extra };
}

function templates(config: Config, language: string | undefined): SpeechTemplates {
  const key = (language ?? 'en').split('-')[0] ?? 'en';
  return config.speech.templates[key] ?? config.speech.templates.en ?? DEFAULT_TEMPLATES.en!;
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
}

function entityLabel(entity: CatalogEntity): string {
  return entity.name || entity.id;
}

const CONFIRM_INFINITIVES: Record<string, string> = {
  unlock: 'unlock',
  lock: 'lock',
  open: 'open',
  close: 'close',
  disarm: 'disarm',
  turn_on: 'turn on',
  turn_off: 'turn off',
};

/** Is this action one that should be confirmed before it runs? */
function isRisky(
  action: string,
  domain: string | undefined,
  target: { entity?: CatalogEntity },
  riskyAnswer: number | undefined,
  thresholds: DecisionThresholds,
): boolean {
  if (RISKY_ACTIONS.has(action)) return true;
  if (domain && RISKY_DOMAINS.has(domain) && (action === 'open' || action === 'unlock')) return true;
  if (target.entity?.deviceClass && RISKY_DEVICE_CLASSES.has(target.entity.deviceClass)) return true;
  return (riskyAnswer ?? 0) >= thresholds.noulRisky;
}

export function route(ctx: RouteContext): RouteResult {
  const { answers, config, inventory, extraction, built, catalog, utterance } = ctx;
  const t = config.routing.thresholds;
  const gates: Gate[] = [];

  const category = choiceOf(answers, Q.category);
  if (!category) return forward('the decision model did not answer the category question', gates);

  // --- compound: out of scope in v1, the LLM splits it ---------------------
  if (gateNoul(gates, Q.compound, noulOf(answers, Q.compound), t.noulCompound)) {
    return forward('compound request', gates, { category: category.choice });
  }

  // Does the utterance clearly name something to act on? That decides how sure the
  // category answer has to be before a command is taken over.
  const entityAnswer = choiceOf(answers, Q.targetEntity);
  const namedEntity = entityAnswer ? built.entityOptions.get(entityAnswer.choice) : undefined;
  const domainAnswer = choiceOf(answers, Q.targetDomain);
  const namedDomain = domainAnswer && domainAnswer.choice !== NO_DOMAIN ? domainAnswer.choice : undefined;
  const areaAnswer = choiceOf(answers, Q.targetArea);
  const namedArea = areaAnswer ? built.areaOptions.get(areaAnswer.choice) : undefined;
  const explicit = Boolean(
    (namedEntity && entityAnswer && entityAnswer.confidence >= t.entity) ||
      (namedArea && areaAnswer && areaAnswer.confidence >= t.area) ||
      (namedDomain && domainAnswer && domainAnswer.confidence >= t.domain),
  );
  const categoryThreshold =
    category.choice === 'cancel'
      ? t.categoryCancel
      : category.choice === 'information'
        ? t.categoryInformation
        : category.choice === 'unclear'
          ? t.categoryUnclear
          : category.choice === 'query'
            ? t.categoryQuery
            : explicit
              ? t.actExplicit
              : t.actTerse;

  if (!gateChoice(gates, Q.category, category, categoryThreshold, t.minMargin)) {
    return forward(`category "${category.choice}" is not confident enough`, gates, {
      category: category.choice,
    });
  }

  if (category.choice === 'information') {
    return forward('informational request', gates, { category: category.choice });
  }
  if (category.choice === 'unclear') {
    // A fragment with no verb anywhere and nothing in the house named is noise — a
    // transcriber slip, a TV fragment — not a request worth forwarding. A real terse
    // command ("lights") names something, so it still goes through.
    const spoken = normalise(utterance);
    if (!hasCommandVerb(spoken) && !namesSomethingInTheHouse(spoken, catalog)) {
      const reason = 'unclear, verbs nothing and names nothing in the house';
      return {
        plan: { kind: 'ignore', reason, silence: config.speech.silence },
        gates,
        reason,
        category: category.choice,
      };
    }
    return forward('unclear request', gates, { category: category.choice });
  }
  if (category.choice === 'cancel') {
    if (hasTool(inventory, INTENTS.nevermind)) {
      return {
        plan: { kind: 'tool', tool: offeredName(inventory, INTENTS.nevermind), args: {}, targets: [], action: 'cancel' },
        gates,
        reason: 'cancel',
        category: 'cancel',
        action: 'cancel',
      };
    }
    return { plan: { kind: 'text', text: '' }, gates, reason: 'cancel with nothing to cancel', category: 'cancel' };
  }

  if (category.choice === 'query') return planQuery(ctx, gates);
  return planCommand(ctx, gates);
}

/** The name Home Assistant offered for an intent, so the call lands. */
function offeredName(inventory: ToolInventory, intent: string): string {
  return findTool(inventory, intent)?.name ?? intent;
}

// --- queries ----------------------------------------------------------------

function planQuery(ctx: RouteContext, gates: Gate[]): RouteResult {
  const { answers, config, inventory, extraction, built, catalog, utterance } = ctx;
  const t = config.routing.thresholds;
  const queryKind = choiceOf(answers, Q.queryKind);
  if (!gateChoice(gates, Q.queryKind, queryKind, t.queryKind, t.minMargin)) {
    return forward('no confident reading of the question', gates, { category: 'query' });
  }
  const kind = queryKind!.choice;

  if (kind === 'time_or_date') {
    // The date is Home Assistant's to answer: only it knows the home's date, locale and
    // calendar, and its reply needs no particular wording.
    if (/date|day|today|month|year/i.test(ctx.utterance)) {
      const intent = INTENTS.getCurrentDate;
      if (hasTool(inventory, intent)) {
        return {
          plan: { kind: 'tool', tool: offeredName(inventory, intent), args: {}, targets: [], action: 'query' },
          gates,
          reason: `query:${kind}`,
          category: 'query',
          action: 'query',
        };
      }
      return forward('no time/date intent offered', gates, { category: 'query' });
    }
    // The time is answered here, in words, because the wording is the point: a clock in a
    // room should say "five twenty-two", not read out a timestamp.
    if (isTimeQuestion(ctx.utterance)) {
      return {
        plan: { kind: 'text', text: spokenTime(clockNow(ctx.config.clock, ctx.systemPrompt)) },
        gates,
        reason: `query:${kind} (the time, spoken in words)`,
        category: 'query',
        action: 'query',
      };
    }
    const intent = INTENTS.getCurrentTime;
    if (hasTool(inventory, intent)) {
      return {
        plan: { kind: 'tool', tool: offeredName(inventory, intent), args: {}, targets: [], action: 'query' },
        gates,
        reason: `query:${kind}`,
        category: 'query',
        action: 'query',
      };
    }
    return forward('no time/date intent offered', gates, { category: 'query' });
  }

  if (kind === 'needs_prose' || kind === 'not_a_query') {
    return forward(`question needs prose (${kind})`, gates, { category: 'query' });
  }

  if (kind === 'temperature') {
    const entity = entityFrom(answers, built, t);
    if (hasTool(inventory, INTENTS.climateGetTemperature) && entity) {
      return {
        plan: {
          kind: 'tool',
          tool: offeredName(inventory, INTENTS.climateGetTemperature),
          args: { name: entity.id },
          targets: [entity.id],
          action: 'query',
          domain: entity.domain,
        },
        gates,
        reason: 'query:temperature',
        category: 'query',
        action: 'query',
        target: entity.id,
      };
    }
    return forward('temperature question without a confident target', gates, { category: 'query' });
  }

  if (kind === 'count') {
    const domainAnswer = choiceOf(answers, Q.targetDomain);
    if (!gateChoice(gates, Q.targetDomain, domainAnswer, t.domain, t.minMargin)) {
      return forward('count question without a confident kind of device', gates, { category: 'query' });
    }
    const domain = domainAnswer!.choice;
    if (!hasTool(inventory, INTENTS.getState)) {
      // No state intent offered: the catalog already knows the answer, so say it.
      const answer = answerCount(catalog, domain, extraction.stateWord);
      if (answer) {
        return {
          plan: { kind: 'text', text: answer },
          gates,
          reason: `query:count:${domain} (answered from the catalog: ${INTENTS.getState} is not offered)`,
          category: 'query',
          action: 'query',
          target: domain,
        };
      }
      return forward(`${INTENTS.getState} is not offered by Home Assistant (${describeInventory(inventory)})`, gates, { category: 'query' });
    }
    const args: Record<string, unknown> = { domain };
    const state = extraction.stateWord;
    const call = buildToolCall({
      intent: INTENTS.getState,
      spec: { intentType: INTENTS.getState },
      inventory,
      target: { domain },
      action: 'query',
      text: state,
    });
    if ('error' in call) return forward(call.error, gates, { category: 'query' });
    if (state) {
      const slot = Object.keys(findTool(inventory, INTENTS.getState)?.function.parameters?.properties ?? {}).includes('state')
        ? 'state'
        : undefined;
      if (slot) call.args.state = state;
    }
    return {
      plan: { kind: 'tool', tool: call.tool, args: call.args, targets: [], action: 'query', domain },
      gates,
      reason: `query:count:${domain}`,
      category: 'query',
      action: 'query',
      target: domain,
    };
  }

  // device_state
  const entity = entityFrom(answers, built, t);
  if (!entity) {
    return forward('state question without a confident target', gates, { category: 'query' });
  }
  if (!gateChoice(gates, Q.targetEntity, choiceOf(answers, Q.targetEntity), t.entity, t.minMargin)) {
    return forward('entity answer failed its gate', gates, { category: 'query' });
  }
  if (!hasTool(inventory, INTENTS.getState)) {
    // No state intent offered: answer from the catalog instead of paying for a model turn.
    return {
      plan: { kind: 'text', text: answerStateQuestion(entity, utterance, templates(config, ctx.language)) },
      gates,
      reason: `query:device_state:${entity.id} (answered from the catalog: ${INTENTS.getState} is not offered)`,
      category: 'query',
      action: 'query',
      target: entity.id,
    };
  }
  const call = buildToolCall({
    intent: INTENTS.getState,
    spec: { intentType: INTENTS.getState },
    inventory,
    target: { entity },
    action: 'query',
  });
  if ('error' in call) return forward(call.error, gates, { category: 'query' });
  return {
    plan: { kind: 'tool', tool: call.tool, args: call.args, targets: [entity.id], action: 'query', domain: entity.domain },
    gates,
    reason: `query:device_state:${entity.id}`,
    category: 'query',
    action: 'query',
    target: entity.id,
  };
}

// --- commands ---------------------------------------------------------------

/**
 * One action, several targets — "turn on the kitchen and living room lights".
 *
 * The decision model already answered which action applies to the sentence as a whole,
 * so the only work left is one call per target, each validated against the intents the
 * request actually offers. If any call cannot be built, the whole sentence is forwarded:
 * acting on part of a request is the one outcome worth avoiding.
 */
function planMulti(ctx: RouteContext, gates: Gate[], mentioned: MentionedTarget[]): RouteResult {
  const { answers, config, inventory, catalog } = ctx;
  const t = config.routing.thresholds;
  const said = templates(config, ctx.language);
  const names = mentioned.map((target) => target.name).join(', ');

  const entities = mentioned
    .map((target) => (target.kind === 'entity' ? catalog.entities.find((entity) => entity.id === target.id) : undefined))
    .filter((entity): entity is CatalogEntity => Boolean(entity));
  const domains = new Set(entities.map((entity) => entity.domain));

  let domain: string | undefined;
  if (entities.length === mentioned.length && domains.size === 1) {
    domain = [...domains][0];
  } else {
    // Rooms, or a mix of kinds: the sentence has to say what sort of thing it means.
    const answer = choiceOf(answers, Q.targetDomain);
    if (!gateChoice(gates, Q.targetDomain, answer, t.domain, t.minMargin)) {
      return forward(`the request names more than one target (${names}) and not one kind of device`, gates, {
        category: 'command',
      });
    }
    domain = answer!.choice;
  }
  if (!domain || domain === NO_DOMAIN) return forward(`no kind of device for ${names}`, gates, { category: 'command' });

  const actionKey = actionQuestion(domain);
  const actionAnswer = choiceOf(answers, actionKey);
  if (!actionAnswer) return forward(`no action question for ${domain}`, gates, { category: 'command' });
  const probability = actionAnswer.probabilities[actionAnswer.choice] ?? actionAnswer.confidence;
  const margin = marginOf(actionAnswer);
  const passed = probability >= t.actionProbability && margin >= t.minMargin;
  gates.push({
    question: actionKey,
    choice: actionAnswer.choice,
    probability: round(probability, 3),
    margin,
    threshold: t.actionProbability,
    passed,
  });
  if (!passed) return forward(`${domain} action is not confident enough for ${names}`, gates, { category: 'command' });
  const action = actionAnswer.choice;
  if (action === NOT_TARGETED) return forward('the request is not about that kind of device', gates, { category: 'command' });

  const spec = specFor(domain, action);
  if (!spec) return forward(`${domain}:${action} has no Home Assistant intent`, gates, { category: 'command' });
  // A relative step needs a current level per device, and a mode or a colour is one
  // value for one thing: neither reads sensibly across several targets.
  const mediaSearch = spec.needsText === 'search_query';
  if (spec.relative || (spec.needsText && !mediaSearch)) {
    return forward(`${action} across ${mentioned.length} targets is not handled by the fast path`, gates, {
      category: 'command',
    });
  }
  // One search query can be played in several rooms at once: one call per room, aimed at the
  // speaker that stands in it.
  const mediaText = mediaSearch ? ctx.extraction.mediaQuery : undefined;
  if (mediaSearch && !mediaText) return forward('no media query named', gates, { category: 'command' });

  let value: number | undefined;
  if (spec.valueSlot) {
    value = absoluteValue(ctx, spec.valueSlot, spec.valueKind);
    if (value === undefined) return forward(`no value stated for ${action}`, gates, { category: 'command' });
  }

  const calls: ToolCall[] = [];
  for (const target of mentioned) {
    let entity = target.kind === 'entity' ? catalog.entities.find((candidate) => candidate.id === target.id) : undefined;
    if (!entity && target.kind === 'area' && mediaSearch) {
      const area = catalog.areas.find((row) => row.id === target.id || row.name === target.name);
      if (!area) return forward(`no room called ${target.name}`, gates, { category: 'command' });
      const speaker = roomSpeaker(catalog, area);
      if ('error' in speaker) return forward(speaker.error, gates, { category: 'command' });
      entity = speaker.player;
    }
    const call =
      mediaSearch && entity
        ? mediaSearchCall({ text: mediaText!, player: entity, inventory, config })
        : buildToolCall({
            intent: spec.intentType,
            spec,
            inventory,
            target: {
              ...(entity ? { entity } : {}),
              ...(!entity && target.kind === 'area' ? { areaName: target.name } : {}),
              ...(domain ? { domain } : {}),
            },
            action,
            ...(value !== undefined ? { value } : {}),
          });
    if ('error' in call) return forward(call.error, gates, { category: 'command' });
    calls.push({ tool: call.tool, args: call.args, targets: [target.id], action, domain });
  }

  const plan: MultiCallPlan = { kind: 'calls', calls, action, ...(domain ? { domain } : {}) };
  const risky = isRisky(action, domain, {}, noulOf(answers, Q.risky), t);
  if (risky && config.decision.alwaysConfirmRisky) {
    const verb = CONFIRM_INFINITIVES[action] ?? ACTION_VERBS[action]?.toLowerCase() ?? action;
    return {
      plan: {
        kind: 'confirm',
        text: fill(said.confirm, { action: verb, entity: names }),
        pending: plan,
      },
      gates,
      reason: `${calls.length} calls, one confirmation`,
      category: 'command',
      action,
      target: mentioned[0]?.id,
      risky: true,
    };
  }

  return {
    plan,
    gates,
    reason: `${action} on ${mentioned.length} targets: ${names}`,
    category: 'command',
    action,
    target: mentioned[0]?.id,
  };
}

/**
 * The room a "here" request lands in: the area the hearing device stands in when the
 * catalog places it, else the area the proxy is configured with.
 *
 * A voice satellite is mostly not exposed as an entity itself, so the device registry is
 * the difference between "turn on the lights" landing where it was spoken and landing in
 * whatever room the config happens to name.
 */
function hereRoom(
  catalog: Catalog,
  config: Config,
  deviceId: string | undefined,
): { id: string; name: string } | undefined {
  const deviceRoom = spokenArea(catalog, deviceId);
  if (deviceRoom) return { id: deviceRoom.id, name: deviceRoom.name };
  const spoken = config.catalog.defaultArea;
  if (!spoken) return undefined;
  const area = catalog.areas.find((candidate) => candidate.name.toLowerCase() === spoken.toLowerCase());
  return area ? { id: area.id, name: area.name } : undefined;
}

function planCommand(ctx: RouteContext, gates: Gate[]): RouteResult {
  const { answers, config, inventory, extraction, built, catalog, utterance } = ctx;
  const t = config.routing.thresholds;
  const said = templates(config, ctx.language);

  const scopeAnswer = choiceOf(answers, Q.scope);
  if (!scopeAnswer) return forward('the decision model did not answer the scope question', gates);
  const scopeThreshold = scopeAnswer.choice === 'whole_house' ? t.scopeWholeHouse : t.scope;
  const scopeOk = gateChoice(gates, Q.scope, scopeAnswer, scopeThreshold, t.minMargin);
  // "Turn on the kitchen lights" is the most common phrasing there is, and a model that
  // cannot decide how wide the request is should not veto a room the sentence names.
  const namedRoom = uniqueAreaMention(catalog, utterance);
  const namedEntity = uniqueEntityMention(catalog, utterance);
  // "The lights upstairs" names a floor, which Home Assistant takes as one target of its own:
  // a floor is not a room, and picking one room on it would be a guess.
  const namedFloor = uniqueFloorMention(catalog, utterance);
  // "The kitchen and the living room lights" is one action on two targets. The model
  // answers the action question for the sentence as a whole, so each target only needs
  // its own call: doing half of it, or handing the whole sentence back, is worse.
  const mentioned = mentionedTargets(catalog, utterance);
  if (mentioned.length >= 2) return planMulti(ctx, gates, mentioned);
  let scope = scopeAnswer.choice;
  // "The lights" with no room said is about where the speaker is standing. This is read before
  // the confidence check because it is the second signal that rescues a scope answer the model
  // was barely unsure of.
  const hereRelative = noulOf(answers, Q.hereRelative) ?? 0;
  // "All the lights" means all of them, so a spoken "everything" outranks "here": without
  // this, a whole-house reading gets pulled back to the room the speaker is standing in.
  // "The lights" alone keeps the room reading, which is what people mean by it.
  const saysEverything = /\b(all|every|everything|whole|entire)\b/.test(normalise(utterance));
  const wantsHere = hereRelative >= t.noulHereRelative && !(scope === 'whole_house' && saysEverything);
  if (!scopeOk) {
    if (namedEntity) {
      scope = 'single';
      const gate = gates.find((entry) => entry.question === Q.scope);
      if (gate) gate.note = `device \"${namedEntity.name}\" named in the sentence`;
    } else if (namedRoom) {
      scope = 'area';
      const gate = gates.find((entry) => entry.question === Q.scope);
      if (gate) gate.note = `room \"${namedRoom.name}\" named in the sentence`;
    } else if (namedFloor) {
      scope = 'floor';
      const gate = gates.find((entry) => entry.question === Q.scope);
      if (gate) gate.note = `floor \"${namedFloor.name}\" named in the sentence`;
    } else if (scope === 'area' && wantsHere) {
      // "Turn on the lights." answered area with .54 and margin .10 — a hundredth under the
      // probability line and five hundredths under the margin. The room reading was the top
      // choice and the sentence asked for here; refusing to place it in the speaker's own
      // room sends the most common sentence a voice assistant hears to the model.
      const gate = gates.find((entry) => entry.question === Q.scope);
      if (gate) gate.note = 'room reading with "here" — the room the request came from';
    } else {
      return forward('no confident reading of how wide the request is', gates, { category: 'command' });
    }
  }
  if (scope === 'not_a_target') {
    // "Add milk to the shopping list" names a todo list the catalog holds, and the scope
    // question still answers that nothing in the home is targeted: read as paperwork rather
    // than a device, a list is not a target. A device named outright in the sentence is
    // better evidence than that — the same rescue a failed gate gets, applied to a gate that
    // passed with the wrong answer. With no device named, the model's reading stands.
    if (!namedEntity) return forward('nothing in the home is targeted', gates, { category: 'command' });
    scope = 'single';
    const gate = gates.find((entry) => entry.question === Q.scope);
    if (gate) gate.note = `device "${namedEntity.name}" named in the sentence`;
  }
  // "Upstairs" read as a room - or as the whole house - would act on the wrong set: the
  // sentence named a floor, and Home Assistant takes a floor as one target of its own.
  if ((scope === 'area' || scope === 'whole_house') && namedFloor && !namedRoom) {
    scope = 'floor';
    const gate = gates.find((entry) => entry.question === Q.scope);
    if (gate) gate.note = `floor \"${namedFloor.name}\" named in the sentence`;
  }
  if (scope === 'floor' && !namedFloor) {
    // The model read a room as a floor: the room is still a target it named itself.
    if (namedRoom) {
      scope = 'area';
      const gate = gates.find((entry) => entry.question === Q.scope);
      if (gate) gate.note = `room \"${namedRoom.name}\" named in the sentence`;
    } else {
      return forward('no floor named', gates, { category: 'command' });
    }
  }

  // Where does the request land?
  let targetEntity: CatalogEntity | undefined;
  let targetRoom: { id: string; name: string } | undefined;
  let targetFloor: { name: string } | undefined;
  let reduceHint = false;

  if (scope === 'floor') {
    targetFloor = { name: namedFloor!.name };
    const gate = gates.find((entry) => entry.question === Q.targetArea);
    if (gate) gate.note = `floor \"${namedFloor!.name}\" named in the sentence`;
  } else if (scope === 'single') {
    const answer = choiceOf(answers, Q.targetEntity);
    const chosen = answer ? built.entityOptions.get(answer.choice) : undefined;
    const gateOk = gateChoice(gates, Q.targetEntity, answer, t.entity, t.minMargin);
    if (!namedEntity && chosen && gateOk) {
      targetEntity = chosen;
    } else if (!namedEntity && answer && answer.choice !== NO_SINGLE_ENTITY) {
      // Close, but not close enough: name the runners-up and let the speaker choose.
      const candidates = Object.entries(answer.probabilities)
        .filter(([id]) => id !== NO_SINGLE_ENTITY && built.entityOptions.has(id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([id]) => built.entityOptions.get(id)!);
      if (candidates.length > 0 && answer.confidence >= t.clarifyFloor) {
        return {
          plan: {
            kind: 'clarify',
            text: fill(said.clarify, { options: candidates.map(entityLabel).join(', ') }),
            options: candidates.map(entityLabel),
          },
          gates,
          reason: 'ambiguous target',
          category: 'command',
          target: candidates[0]?.id,
        };
      }
    }
    if (!targetEntity && answer) {
      // The words fit more than one device equally well. Ask, rather than guessing or
      // handing the turn to the model: two lights called "kitchen …" are exactly the
      // case a speaker expects a question about.
      const tied = namedEntity ? [] : tiedNameCandidates(utterance, built.entityOptions);
      if (tied.length >= 2) {
        return {
          plan: {
            kind: 'clarify',
            text: fill(said.clarify, { options: tied.map(entityLabel).join(', ') }),
            options: tied.map(entityLabel),
          },
          gates,
          reason: 'ambiguous target: several devices fit equally well',
          category: 'command',
          target: tied[0]?.id,
        };
      }
    }
    if (!targetEntity) {
      const named = namedEntity;
      if (named) {
        targetEntity = named;
        const gate = gates.find((entry) => entry.question === Q.targetEntity);
        if (gate) gate.note = `device \"${named.name}\" named in the sentence`;
        else
          gates.push({
            question: Q.targetEntity,
            choice: named.id,
            passed: true,
            note: `device \"${named.name}\" named in the sentence`,
          });
      }
    }
    if (!targetEntity) {
      // No single device: fall back to a room-wide request if a room is clear.
      const areaGateOk = gateChoice(gates, Q.targetArea, choiceOf(answers, Q.targetArea), t.area, t.minMargin);
      const room = areaGateOk && areaAnswerOf(answers, built);
      if (room) {
        targetRoom = room;
        reduceHint = true;
      } else if (wantsHere) {
        targetRoom = hereRoom(catalog, config, ctx.deviceId);
      }
      if (!targetEntity && !targetRoom) {
        return forward('no confident single target', gates, { category: 'command' });
      }
    }
  } else if (scope === 'area' || wantsHere) {
    const room = areaAnswerOf(answers, built);
    const areaGateOk = gateChoice(gates, Q.targetArea, choiceOf(answers, Q.targetArea), t.area, t.minMargin);
    if (room && areaGateOk) {
      targetRoom = room;
    } else if (wantsHere) {
      targetRoom = hereRoom(catalog, config, ctx.deviceId);
    }
    if (!targetRoom && namedRoom) {
      targetRoom = { id: namedRoom.id, name: namedRoom.name };
      const gate = gates.find((entry) => entry.question === Q.targetArea);
      if (gate) gate.note = `room \"${namedRoom.name}\" named in the sentence`;
    }
    if (!targetRoom) {
      return forward(
        built.areaOptions.size === 0
          ? 'no rooms in the catalog — add a Home Assistant token under Settings → Home Assistant catalog, or say the area plainly'
          : 'no confident room',
        gates,
        { category: 'command' },
      );
    }
  }

  // Which kind of device?
  const domainAnswer = choiceOf(answers, Q.targetDomain);
  let domain = targetEntity?.domain;
  if (!domain) {
    if (!gateChoice(gates, Q.targetDomain, domainAnswer, t.domain, t.minMargin)) {
      return forward('no confident kind of device', gates, { category: 'command' });
    }
    domain = domainAnswer!.choice;
    if (domain === NO_DOMAIN) return forward('no kind of device named', gates, { category: 'command' });
  }

  // What should happen to it?
  const actionKey = actionQuestion(domain);
  const actionAnswer = choiceOf(answers, actionKey);
  if (!actionAnswer) return forward(`no action question for ${domain}`, gates, { category: 'command' });
  const actionMargin = marginOf(actionAnswer);
  const actionProbability = actionAnswer.probabilities[actionAnswer.choice] ?? actionAnswer.confidence;
  const actionPassed = actionProbability >= t.actionProbability && actionMargin >= t.minMargin;
  gates.push({
    question: actionKey,
    choice: actionAnswer.choice,
    probability: round(actionProbability, 3),
    margin: actionMargin,
    threshold: t.actionProbability,
    passed: actionPassed,
  });
  if (!actionPassed) return forward(`${domain} action is not confident enough`, gates, { category: 'command' });
  const action = actionAnswer.choice;
  if (action === NOT_TARGETED) return forward('the request is not about that kind of device', gates, { category: 'command' });

  const spec = specFor(domain, action);
  if (!spec) return forward(`${domain}:${action} has no Home Assistant intent`, gates, { category: 'command' });
  if (spec.nameOnly && !targetEntity) {
    return forward(`${action} needs one specific device`, gates, { category: 'command' });
  }
  if (spec.singleTarget && !targetEntity) {
    // A media search can be aimed at a room: the sentence says where the music belongs, and the
    // answer is the one speaker in that room (a television standing in it is not where music goes).
    if (spec.needsText === 'search_query' && targetRoom) {
      const speaker = roomSpeaker(catalog, targetRoom);
      if ('error' in speaker) return forward(speaker.error, gates, { category: 'command' });
      targetEntity = speaker.player;
    } else {
      return forward(`${action} acts on one device only`, gates, { category: 'command' });
    }
  }

  // Values.
  let value: number | undefined;
  let text: string | undefined;
  const directionAnswer = choiceOf(answers, Q.changeDirection);
  const direction = directionAnswer?.choice;
  const magnitude = choiceOf(answers, Q.magnitude)?.choice;

  if (spec.needsText) {
    if (spec.valueKind === undefined && spec.valueSlot === undefined && spec.needsText === 'color') {
      text = extraction.color ?? undefined;
      if (!text) return forward('no colour named', gates, { category: 'command' });
    } else if (spec.needsText === 'item') {
      text = extraction.item;
      if (!text) return forward('no list item named', gates, { category: 'command' });
    } else if (spec.needsText === 'search_query') {
      text = extraction.mediaQuery;
      if (!text) return forward('no media query named', gates, { category: 'command' });
    } else if (spec.needsText === 'mode') {
      text = undefined;
      return forward('mode changes are not handled by the fast path', gates, { category: 'command' });
    }
  }

  if (spec.valueSlot) {
    const kind = spec.valueKind;
    if (spec.relative) {
      const step = magnitudeStep(kind, magnitude);
      const increasing = INCREASING_ACTIONS.has(action);
      if (kind === 'volume_step') {
        value = (increasing ? 1 : -1) * step;
      } else {
        const resolved = relativeTarget(targetEntity, kind, step, increasing ? 1 : -1);
        if (resolved === undefined) {
          return forward(`no current level to move from for ${action}`, gates, { category: 'command' });
        }
        value = resolved;
      }
    } else if (direction === 'absolute' || direction === undefined) {
      value = absoluteValue(ctx, spec.valueSlot, spec.valueKind);
      if (value === undefined) {
        return forward(`no value stated for ${action}`, gates, { category: 'command' });
      }
    } else {
      return forward(`${action} without a stated value`, gates, { category: 'command' });
    }
  }

  // "Add peanut butter and jam to the shopping list" names two things to buy, and a list intent
  // fills one item per call: handing the whole phrase over puts a single "peanut butter and jam"
  // on the list. One call per item, in the order they were spoken. "As one item" keeps a name.
  const items = spec.needsText === 'item' ? splitListItems(text) : [];
  if (items.length === 1) text = items[0];

  // A media search goes through whichever play service the install really offers, so a room
  // ends up on the speaker in it rather than on a refusal.
  const call =
    spec.needsText === 'search_query' && targetEntity
      ? mediaSearchCall({ text: text!, player: targetEntity, inventory, config })
      : buildToolCall({
          intent: spec.intentType,
          spec,
          inventory,
          target: {
            ...(targetEntity ? { entity: targetEntity } : {}),
            ...(targetRoom ? { areaName: targetRoom.name } : {}),
            ...(targetFloor ? { floorName: targetFloor.name } : {}),
            ...(domain ? { domain } : {}),
          },
          action,
          ...(value !== undefined ? { value } : {}),
          ...(text !== undefined ? { text } : {}),
        });
  if ('error' in call) return forward(call.error, gates, { category: 'command' });

  const targets = targetEntity
    ? [targetEntity.id]
    : targetRoom
      ? [targetRoom.name]
      : targetFloor
        ? [targetFloor.name]
        : [domain];
  // "Add peanut butter and jam to the shopping list" names two things to buy: one call per item.
  if (items.length > 1) {
    const calls: ToolCall[] = [];
    for (const item of items) {
      const each = buildToolCall({
        intent: spec.intentType,
        spec,
        inventory,
        target: {
          ...(targetEntity ? { entity: targetEntity } : {}),
          ...(targetRoom ? { areaName: targetRoom.name } : {}),
          ...(targetFloor ? { floorName: targetFloor.name } : {}),
          ...(domain ? { domain } : {}),
        },
        action,
        text: item,
      });
      if ('error' in each) return forward(each.error, gates, { category: 'command' });
      calls.push({ tool: each.tool, args: each.args, targets, action, ...(domain ? { domain } : {}) });
    }
    const many: MultiCallPlan = { kind: 'calls', calls, action, ...(domain ? { domain } : {}) };
    const riskyMany = isRisky(action, domain, targetEntity ? { entity: targetEntity } : {}, noulOf(answers, Q.risky), t);
    if (riskyMany && config.decision.alwaysConfirmRisky) {
      const verb = CONFIRM_INFINITIVES[action] ?? ACTION_VERBS[action]?.toLowerCase() ?? action;
      return {
        plan: {
          kind: 'confirm',
          text: fill(said.confirm, {
            action: verb,
            entity: entityLabel(targetEntity ?? { name: targetRoom?.name ?? targetFloor?.name ?? domain } as CatalogEntity),
          }),
          pending: many,
        },
        gates,
        reason: 'risky action needs confirmation',
        category: 'command',
        action,
        target: targets[0],
        risky: true,
      };
    }
    return {
      plan: many,
      gates,
      reason: `${action} ${items.length} items (${items.join(', ')})`,
      category: 'command',
      action,
      target: targets[0],
      risky: riskyMany,
    };
  }

  const plan: ToolCallPlan = {
    kind: 'tool',
    tool: call.tool,
    args: call.args,
    targets,
    action,
    domain,
  };

  const risky = isRisky(action, domain, targetEntity ? { entity: targetEntity } : {}, noulOf(answers, Q.risky), t);
  if (risky && config.decision.alwaysConfirmRisky) {
    const verb = CONFIRM_INFINITIVES[action] ?? ACTION_VERBS[action]?.toLowerCase() ?? action;
    return {
      plan: {
        kind: 'confirm',
        text: fill(said.confirm, { action: verb, entity: entityLabel(targetEntity ?? { name: targetRoom?.name ?? targetFloor?.name ?? domain } as CatalogEntity) }),
        pending: plan,
      },
      gates,
      reason: 'risky action needs confirmation',
      category: 'command',
      action,
      target: targets[0],
      risky: true,
    };
  }

  return {
    plan,
    gates,
    reason: `${action}${targetEntity ? ` ${targetEntity.id}` : targetRoom ? ` in ${targetRoom.name}` : targetFloor ? ` on floor ${targetFloor.name}` : ` all ${domain}`}`,
    category: 'command',
    action,
    target: targets[0],
    risky,
  };
}

/**
 * The devices whose names the utterance fits at least as well as the best match.
 * Equality matters: `Kitchen Ceiling` and `Kitchen Overhead` both take one word from
 * "the kitchen light", so neither may win by accident.
 */
function tiedNameCandidates(
  utterance: string,
  options: Map<string, CatalogEntity>,
  limit = 3,
): CatalogEntity[] {
  const skip = new Set(['the', 'a', 'an', 'in', 'on', 'off', 'and', 'of', 'to', 'my', 'our', 'all', 'please', 'some']);
  const words = new Set(
    normalise(utterance)
      .split(' ')
      .filter((word) => word.length > 2 && !skip.has(word)),
  );
  if (words.size === 0) return [];

  const scored = [...options.values()].map((entity) => {
    // A device answers to its name and to every alias Home Assistant knows for it.
    const names = [entity.name, ...(entity.aliases ?? [])];
    const nameWords = names
      .flatMap((name) => normalise(name).split(' '))
      .filter((word) => word.length > 2);
    const shared = nameWords.filter((word) => words.has(word)).length;
    return { entity, shared };
  });
  const best = Math.max(...scored.map((entry) => entry.shared));
  if (best === 0) return [];
  return scored
    .filter((entry) => entry.shared === best)
    .slice(0, limit)
    .map((entry) => entry.entity);
}

function areaAnswerOf(
  answers: Record<string, Answer>,
  built: BuiltQuestions,
): { id: string; name: string } | undefined {
  const answer = choiceOf(answers, Q.targetArea);
  if (!answer || answer.choice === NO_AREA) return undefined;
  const area = built.areaOptions.get(answer.choice);
  return area ? { id: area.id, name: area.name } : undefined;
}

function entityFrom(
  answers: Record<string, Answer>,
  built: BuiltQuestions,
  thresholds: DecisionThresholds,
): CatalogEntity | undefined {
  const answer = choiceOf(answers, Q.targetEntity);
  if (!answer || answer.choice === NO_SINGLE_ENTITY) return undefined;
  const entity = built.entityOptions.get(answer.choice);
  if (!entity) return undefined;
  const probability = answer.probabilities[answer.choice] ?? answer.confidence;
  if (probability < thresholds.entity) return undefined;
  if (marginOf(answer) < thresholds.minMargin) return undefined;
  return entity;
}

function absoluteValue(
  ctx: RouteContext,
  slot: string,
  kind: string | undefined,
): number | undefined {
  const { extraction, answers, built } = ctx;
  const answer = choiceOf(answers, Q.valuePick);
  if (answer && answer.choice !== 'none') {
    const candidate = extraction.candidates.find((entry) => entry.id === answer.choice);
    if (candidate) {
      if (typeof candidate.value === 'number') return candidate.value;
    }
  }
  if (slot === 'brightness' || slot === 'position' || slot === 'percentage' || slot === 'humidity') {
    return extraction.percent;
  }
  if (slot === 'temperature') return extraction.number;
  if (slot === 'volume_level') return extraction.percent;
  return extraction.percent ?? extraction.number;
}
