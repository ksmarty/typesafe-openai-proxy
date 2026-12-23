/**
 * Coerce a forwarded model's tool-call arguments against the schema we offered it.
 *
 * Home Assistant runs whatever arguments come back from the inference server without a
 * second look, so a list where a single word belongs (`domain: ["light"]`) or a number
 * where a clock string belongs (`time: 6`) becomes a failed service call at best. The
 * offered tool list is already in the request, so it is right here to check against.
 */

export interface ParamSchema {
  type?: string | string[];
  properties?: Record<string, ParamSchema>;
  required?: string[];
  items?: ParamSchema;
  enum?: unknown[];
}

export type Coerced =
  | { ok: true; name: string; arguments: string }
  | { ok: false; name: string; reason: string };

/** The tools the request offered, by name, with their parameter schemas. */
export function offeredToolSchemas(rawBody: string): Map<string, ParamSchema> {
  const schemas = new Map<string, ParamSchema>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return schemas;
  }
  const tools = (parsed as { tools?: unknown })?.tools;
  if (!Array.isArray(tools)) return schemas;
  for (const entry of tools) {
    const fn = (entry as { function?: { name?: unknown; parameters?: unknown } })?.function;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const parameters = fn?.parameters && typeof fn.parameters === 'object' ? (fn.parameters as ParamSchema) : {};
    schemas.set(name, parameters);
  }
  return schemas;
}

const TYPES: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  array: (value) => Array.isArray(value),
  object: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
};

function declaredTypes(schema: ParamSchema): string[] {
  if (Array.isArray(schema.type)) return schema.type;
  return schema.type ? [schema.type] : [];
}

/**
 * One argument, made to match its declared type when the fix is unambiguous: a number or
 * boolean where a string is declared, a numeric string where a number is, or any of those
 * wrapped in a one-element array. Anything else is a mismatch the caller turns into a refusal.
 */
function coerceValue(value: unknown, schema: ParamSchema | undefined): { ok: true; value: unknown } | { ok: false } {
  if (!schema) return { ok: true, value };
  const types = declaredTypes(schema);
  if (!types.length) return { ok: true, value };

  // A lone element in an array is the list/pair mix-up the model makes most; unwrap it
  // before judging the type so `["light"]` lands as `"light"`.
  if (Array.isArray(value) && value.length === 1 && !types.includes('array')) {
    return coerceValue(value[0], schema);
  }

  for (const type of types) {
    if (TYPES[type]?.(value)) {
      return { ok: true, value: type === 'array' && schema.items ? coerceItems(value as unknown[], schema.items) : value };
    }
  }

  if (types.includes('string') && (typeof value === 'number' || typeof value === 'boolean')) {
    return { ok: true, value: String(value) };
  }
  if ((types.includes('number') || types.includes('integer')) && typeof value === 'string' && value.trim()) {
    const number = Number(value);
    if (Number.isFinite(number) && (types.includes('number') || Number.isInteger(number))) return { ok: true, value: number };
    return { ok: false };
  }
  if (types.includes('boolean') && typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true') return { ok: true, value: true };
    if (text === 'false') return { ok: true, value: false };
    return { ok: false };
  }
  if (types.includes('array') && schema.items && !Array.isArray(value)) {
    const item = coerceValue(value, schema.items);
    return item.ok ? { ok: true, value: [item.value] } : { ok: false };
  }
  return { ok: false };
}

function coerceItems(items: unknown[], schema: ParamSchema): unknown {
  return items.map((item) => {
    const coerced = coerceValue(item, schema);
    return coerced.ok ? coerced.value : item;
  });
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/**
 * Check one upstream tool call. Valid calls come back with their arguments re-serialised
 * (coerced where the fix was clear); a call that cannot be made valid comes back refused
 * with a reason short enough to say out loud.
 */
export function coerceToolArguments(name: string, rawArguments: unknown, schemas: Map<string, ParamSchema>): Coerced {
  const tool = name.trim();
  const raw =
    typeof rawArguments === 'string'
      ? rawArguments.trim()
      : rawArguments && typeof rawArguments === 'object'
        ? JSON.stringify(rawArguments)
        : '';

  // No tool list in the request: nothing to check against, pass it through as it arrived.
  if (!schemas.size) return { ok: true, name: tool, arguments: raw || '{}' };

  const schema = schemas.get(tool);
  if (!schema) return { ok: false, name: tool, reason: `it is not one of the tools offered` };

  let args: Record<string, unknown>;
  if (!raw) {
    args = {};
  } else {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, name: tool, reason: `its arguments were ${typeName(parsed)}, not a set of named parameters` };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, name: tool, reason: `its arguments were not valid JSON` };
    }
  }

  const properties = schema.properties;
  if (properties) {
    for (const key of Object.keys(args)) {
      if (!(key in properties)) {
        return { ok: false, name: tool, reason: `it sent an unknown parameter "${key}"` };
      }
    }
    for (const key of Object.keys(args)) {
      const coerced = coerceValue(args[key], properties[key]);
      if (!coerced.ok) {
        return {
          ok: false,
          name: tool,
          reason: `"${key}" was ${typeName(args[key])} where ${properties[key]?.type ?? 'another type'} was expected`,
        };
      }
      args[key] = coerced.value;
    }
  }

  for (const key of schema.required ?? []) {
    if (args[key] === undefined) {
      return { ok: false, name: tool, reason: `it was missing the required parameter "${key}"` };
    }
  }

  return { ok: true, name: tool, arguments: JSON.stringify(args) };
}

/** What to say to the room when an upstream call was refused before Home Assistant ran it. */
export function refusalSpeech(reason: string): string {
  const text = reason.replace(/[.\s]+$/, '');
  return `I couldn't run that: the model's tool call was malformed — ${text}.`;
}
