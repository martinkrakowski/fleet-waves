/**
 * A pure runtime-input guard: snapshots an unknown value into a frozen plain
 * record using own data properties only. No getter ever runs, no prototype
 * field is read, dense arrays only, typed field checks per schema, and every
 * bound comes from the schema or the exported limits, so the reader is
 * bounded by construction. It never throws: a hostile Proxy trap or a
 * throwing descriptor is a typed refusal (`hostile`), never an exception.
 */

export type PlainFieldSchema =
  | { readonly kind: 'string'; readonly maxLength: number; readonly optional?: true }
  | { readonly kind: 'integer'; readonly min?: number; readonly max?: number; readonly optional?: true }
  | { readonly kind: 'boolean'; readonly optional?: true }
  | { readonly kind: 'literal'; readonly values: readonly string[]; readonly optional?: true }
  | { readonly kind: 'record'; readonly schema: PlainRecordSchema; readonly optional?: true }
  | { readonly kind: 'array'; readonly items: PlainFieldSchema; readonly maxLength: number; readonly optional?: true };

export type PlainRecordSchema = Readonly<Record<string, PlainFieldSchema>>;

export type PlainRecordFailureReason =
  | 'not-an-object'
  | 'not-plain'
  | 'not-data-property'
  | 'missing-field'
  | 'wrong-type'
  | 'too-long'
  | 'out-of-range'
  | 'not-a-literal'
  | 'sparse-array'
  | 'too-many-items'
  | 'too-deep'
  | 'hostile'
  | 'invalid-schema';

export type PlainRecordRead =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: PlainRecordFailureReason; readonly field: string | null };

export type OwnStringDataRead =
  | {
    readonly ok: true;
    readonly properties: Readonly<Record<string, { readonly enumerable: boolean; readonly value: unknown }>>;
  }
  | { readonly ok: false; readonly failedKey: string };

/**
 * Lists the own string keys of a holder, enumerable or not, without querying
 * any property descriptor: only the key listing is read, so a descriptor trap
 * is never invoked. Returns `null` when the listing itself throws.
 */
export function listOwnStringKeys(holder: object): readonly string[] | null {
  try {
    return Object.getOwnPropertyNames(holder);
  } catch {
    return null;
  }
}

/**
 * Reads the own data descriptors of the given string keys only, one key at a
 * time. A symbol key is never queried, and no getter or setter ever runs: a
 * throwing descriptor trap or an accessor property fails with that key. A key
 * that is not an own property is simply absent from the result.
 */
export function readOwnStringDataProperties(holder: object, keys: readonly string[]): OwnStringDataRead {
  const properties: Record<string, { readonly enumerable: boolean; readonly value: unknown }> = Object.create(null);
  for (const key of keys) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(holder, key);
    } catch {
      return { ok: false, failedKey: key };
    }
    if (descriptor === undefined) {
      continue;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return { ok: false, failedKey: key };
    }
    Object.defineProperty(properties, key, {
      value: { enumerable: descriptor.enumerable === true, value: descriptor.value },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { ok: true, properties };
}

/** At most this many declared fields in one schema level. */
export const MAX_SCHEMA_FIELDS = 64;
/** At most this many nested record/array levels. */
export const MAX_DEPTH = 8;

/** A schema nests at most this deep, so validating it up front is bounded. */
const MAX_SCHEMA_LEVELS = 4 * MAX_DEPTH;

/** A schema that cannot be trusted never leaks a field or value. */
const INVALID_SCHEMA: PlainRecordRead = { ok: false, reason: 'invalid-schema', field: null };

interface ReadState {
  /** The field path whose read was in flight, `null` before any field read. */
  inFlight: string | null;
}

export function readPlainRecord(input: unknown, schema: PlainRecordSchema): PlainRecordRead {
  const state: ReadState = { inFlight: null };
  try {
    return readSnap(input, schema, 0, '', state);
  } catch {
    return { ok: false, reason: 'hostile', field: state.inFlight };
  }
}

function readSnap(
  input: unknown,
  schema: PlainRecordSchema,
  depth: number,
  path: string,
  state: ReadState,
): PlainRecordRead {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return INVALID_SCHEMA;
  }
  const keys = Object.keys(schema);
  if (keys.length > MAX_SCHEMA_FIELDS) {
    return INVALID_SCHEMA;
  }
  for (const key of keys) {
    if (key === '__proto__' || !isValidFieldSchema(schema[key])) {
      return INVALID_SCHEMA;
    }
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'not-an-object', field: path === '' ? null : path };
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    return { ok: false, reason: 'not-plain', field: path === '' ? null : path };
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const fieldPath = path === '' ? key : `${path}.${key}`;
    state.inFlight = fieldPath;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined) {
      if (schema[key].optional) {
        continue;
      }
      return { ok: false, reason: 'missing-field', field: fieldPath };
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined || !descriptor.enumerable) {
      return { ok: false, reason: 'not-data-property', field: fieldPath };
    }
    const valueRead = readValue(descriptor.value, schema[key], depth, fieldPath, state);
    if (!valueRead.ok) {
      return valueRead;
    }
    out[key] = valueRead.value;
  }
  Object.freeze(out);
  return { ok: true, value: out };
}

type ValueRead =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: PlainRecordFailureReason; readonly field: string | null };

function readValue(
  value: unknown,
  schema: PlainFieldSchema,
  depth: number,
  path: string,
  state: ReadState,
): ValueRead {
  switch (schema.kind) {
    case 'string':
      if (typeof value !== 'string') {
        return { ok: false, reason: 'wrong-type', field: path };
      }
      if (value.length > schema.maxLength) {
        return { ok: false, reason: 'too-long', field: path };
      }
      return { ok: true, value };
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        return { ok: false, reason: 'wrong-type', field: path };
      }
      if (schema.min !== undefined && value < schema.min) {
        return { ok: false, reason: 'out-of-range', field: path };
      }
      if (schema.max !== undefined && value > schema.max) {
        return { ok: false, reason: 'out-of-range', field: path };
      }
      return { ok: true, value };
    case 'boolean':
      if (typeof value !== 'boolean') {
        return { ok: false, reason: 'wrong-type', field: path };
      }
      return { ok: true, value };
    case 'literal':
      if (typeof value !== 'string' || !schema.values.includes(value)) {
        return { ok: false, reason: 'not-a-literal', field: path };
      }
      return { ok: true, value };
    case 'record':
      if (depth + 1 > MAX_DEPTH) {
        return { ok: false, reason: 'too-deep', field: path };
      }
      return readSnap(value, schema.schema, depth + 1, path, state);
    case 'array': {
      if (!Array.isArray(value)) {
        return { ok: false, reason: 'wrong-type', field: path };
      }
      // Even `length` is read through its own data-property descriptor: no
      // accessor on the input (an index, `length`, anything) is ever read.
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (lengthDescriptor === undefined
        || lengthDescriptor.get !== undefined
        || lengthDescriptor.set !== undefined
        || typeof lengthDescriptor.value !== 'number') {
        return { ok: false, reason: 'hostile', field: path };
      }
      const length = lengthDescriptor.value;
      if (length > schema.maxLength) {
        return { ok: false, reason: 'too-many-items', field: path };
      }
      // An array level counts toward `MAX_DEPTH` like a record level, so a
      // deeply nested array chain cannot bypass the depth bound.
      if (depth + 1 > MAX_DEPTH) {
        return { ok: false, reason: 'too-deep', field: path };
      }
      if (!isValidFieldSchema(schema.items)) {
        return INVALID_SCHEMA;
      }
      const items: unknown[] = new Array(length);
      for (let i = 0; i < length; i += 1) {
        const itemPath = `${path}[${i}]`;
        state.inFlight = itemPath;
        const itemDescriptor = Object.getOwnPropertyDescriptor(value, i);
        if (itemDescriptor === undefined) {
          return { ok: false, reason: 'sparse-array', field: itemPath };
        }
        if (itemDescriptor.get !== undefined || itemDescriptor.set !== undefined
          || !itemDescriptor.enumerable) {
          return { ok: false, reason: 'not-data-property', field: itemPath };
        }
        const itemRead = readValue(itemDescriptor.value, schema.items, depth + 1, itemPath, state);
        if (!itemRead.ok) {
          return itemRead;
        }
        items[i] = itemRead.value;
      }
      Object.freeze(items);
      return { ok: true, value: items };
    }
    default:
      return INVALID_SCHEMA;
  }
}

/** Whether a nested record schema (and everything below it) is well-formed. */
function isValidRecordSchema(schema: unknown, level: number): boolean {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema) || level > MAX_SCHEMA_LEVELS) {
    return false;
  }
  const keys = Object.keys(schema);
  if (keys.length > MAX_SCHEMA_FIELDS) {
    return false;
  }
  return keys.every((key) => key !== '__proto__'
    && isValidFieldSchema((schema as Record<string, unknown>)[key], level));
}

/** Whether a runtime field schema is well-formed enough to trust its bounds. */
function isValidFieldSchema(field: unknown, level = 0): boolean {
  if (typeof field !== 'object' || field === null || level > MAX_SCHEMA_LEVELS) {
    return false;
  }
  const candidate = field as {
    readonly kind?: unknown;
    readonly maxLength?: unknown;
    readonly min?: unknown;
    readonly max?: unknown;
    readonly values?: unknown;
    readonly schema?: unknown;
    readonly items?: unknown;
  };
  switch (candidate.kind) {
    case 'string':
      return typeof candidate.maxLength === 'number'
        && Number.isFinite(candidate.maxLength)
        && candidate.maxLength >= 0;
    case 'integer':
      return (candidate.min === undefined || (typeof candidate.min === 'number' && candidate.min >= 0))
        && (candidate.max === undefined || (typeof candidate.max === 'number' && candidate.max >= 0));
    case 'boolean':
      return true;
    case 'literal':
      return Array.isArray(candidate.values) && candidate.values.every((entry) => typeof entry === 'string');
    case 'record':
      return isValidRecordSchema(candidate.schema, level + 1);
    case 'array':
      return typeof candidate.maxLength === 'number'
        && Number.isFinite(candidate.maxLength)
        && candidate.maxLength >= 0
        && isValidFieldSchema(candidate.items, level + 1);
    default:
      return false;
  }
}
