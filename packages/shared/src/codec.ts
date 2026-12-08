/**
 * A validated schema codec over `snapshotPlainData`: `createCodec` checks a
 * declarative schema once, at creation, and compiles it into a private
 * deep-frozen plan; `decode` snapshots an unknown input through the hostile
 * input kernel first and only then validates the snapshot against the plan.
 *
 * Creation throws `InvalidCodecSchemaError` for any schema that cannot be
 * trusted (never echoing a schema value into the error); `decode` never
 * throws, and every refusal is a frozen typed result whose `path` is the
 * parent or field path (`null` for the root), never an input value or an
 * input key.
 *
 * Non-claim: this module does not bound regex complexity or matching time;
 * a `pattern` is only length-capped and syntax-checked here.
 */

import { MAX_DEPTH, MAX_SCHEMA_FIELDS } from './plain-record.js';
import { snapshotPlainData } from './plain-data-snapshot.js';
import type { PlainDataRefusalReason } from './plain-data-snapshot.js';

export const MAX_SCHEMA_NODES = 512;
export const MAX_PATTERN_LENGTH = 128;
export const MAX_SCHEMA_ENUM_VALUES = 256;
export const MAX_SCHEMA_ENUM_VALUES_TOTAL = 1024;
export const MAX_SCHEMA_STRING_LENGTH = 128;

/** Default and ceiling of a string schema's `maxLength`. */
const MAX_STRING_LENGTH_CAP = 16_384;
/** Default and ceiling of an array schema's `maxItems`. */
const MAX_ITEMS_CAP = 1_024;

const RESERVED_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export type DecodeRefusalReason =
  | PlainDataRefusalReason
  | 'wrong-type'
  | 'missing-key'
  | 'unknown-key'
  | 'reserved-key'
  | 'out-of-bounds'
  | 'pattern-mismatch'
  | 'not-in-enum';

export type CodecEnv = { readonly isProxy: (value: unknown) => boolean };

export type DecodeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: DecodeRefusalReason; readonly path: string | null };

declare const validatedBrand: unique symbol;

type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/** A decoded value: deeply readonly and only producible by `Codec.decode`. */
export type Validated<T> = DeepReadonly<T> & { readonly [validatedBrand]: true };

export type Codec<T> = {
  readonly schemaId: string;
  decode(input: unknown): DecodeResult<Validated<T>>;
};

export type StringSchema = {
  readonly kind: 'string';
  readonly maxLength?: number;
  readonly pattern?: string;
};
export type NumberSchema = {
  readonly kind: 'number' | 'integer';
  readonly min?: number;
  readonly max?: number;
};
export type BooleanSchema = { readonly kind: 'boolean' };
export type LiteralSchema = {
  readonly kind: 'literal';
  readonly value: string | number | boolean | null;
};
export type EnumSchema = { readonly kind: 'enum'; readonly values: readonly string[] };
export type ArraySchema = {
  readonly kind: 'array';
  readonly items: CodecSchema;
  readonly maxItems?: number;
};
export type OptionalField = { readonly optional: CodecSchema };
export type CodecFields = { readonly [name: string]: CodecSchema | OptionalField };
export type ObjectSchema = {
  readonly kind: 'object';
  readonly exact: true;
  readonly fields: CodecFields;
};

export type CodecSchema =
  | StringSchema
  | NumberSchema
  | BooleanSchema
  | LiteralSchema
  | EnumSchema
  | ArraySchema
  | ObjectSchema;

export type RootCodecSchema = ObjectSchema | ArraySchema;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type RequiredFieldKeys<F> = {
  [K in keyof F]: F[K] extends { readonly optional: CodecSchema } ? never : K;
}[keyof F];

type OptionalFieldKeys<F> = {
  [K in keyof F]: F[K] extends { readonly optional: CodecSchema } ? K : never;
}[keyof F];

type InferFields<F> = Simplify<
  { -readonly [K in RequiredFieldKeys<F>]: InferSchema<F[K]> } & {
    -readonly [K in OptionalFieldKeys<F>]?: F[K] extends { readonly optional: infer O }
      ? InferSchema<O>
      : never;
  }
>;

type InferNode<S> = S extends { readonly kind: 'string' }
  ? string
  : S extends { readonly kind: 'number' | 'integer' }
    ? number
    : S extends { readonly kind: 'boolean' }
      ? boolean
      : S extends { readonly kind: 'literal'; readonly value: infer V }
        ? V
        : S extends { readonly kind: 'enum'; readonly values: readonly (infer V)[] }
          ? V
          : S extends { readonly kind: 'array'; readonly items: infer I }
            ? InferSchema<I>[]
            : S extends { readonly kind: 'object'; readonly fields: infer F }
              ? InferFields<F>
              : never;

/** The decoded type of a schema; a schema typed only as `CodecSchema` is `unknown`. */
export type InferSchema<S> = CodecSchema extends S ? unknown : InferNode<S>;

export type CodecSchemaRefusalReason =
  | 'schema-id'
  | 'detector'
  | 'root-schema'
  | 'node-shape'
  | 'optional-wrapper'
  | 'depth'
  | 'fields'
  | 'nodes'
  | 'reserved-name'
  | 'string-length'
  | 'bound'
  | 'literal'
  | 'pattern'
  | 'enum';

/** Thrown by `createCodec`; carries a fixed reason code, never a schema value. */
export class InvalidCodecSchemaError extends Error {
  readonly reason: CodecSchemaRefusalReason;

  constructor(reason: CodecSchemaRefusalReason) {
    super(`invalid codec schema: ${reason}`);
    this.name = 'InvalidCodecSchemaError';
    this.reason = reason;
  }
}

type PlanNode =
  | { readonly kind: 'string'; readonly maxLength: number; readonly pattern: RegExp | null }
  | {
      readonly kind: 'number';
      readonly integer: boolean;
      readonly min: number | null;
      readonly max: number | null;
    }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'literal'; readonly value: string | number | boolean | null }
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'array'; readonly items: PlanNode; readonly maxItems: number }
  | {
      readonly kind: 'object';
      readonly fieldNames: readonly string[];
      readonly fields: Readonly<Record<string, PlanField>>;
    };

interface PlanField {
  readonly optional: boolean;
  readonly node: PlanNode;
}

interface SchemaContext {
  readonly guard: (value: unknown) => void;
  nodes: number;
  enumValues: number;
}

const ALLOWED_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  string: ['kind', 'maxLength', 'pattern'],
  number: ['kind', 'min', 'max'],
  integer: ['kind', 'min', 'max'],
  boolean: ['kind'],
  literal: ['kind', 'value'],
  enum: ['kind', 'values'],
  array: ['kind', 'items', 'maxItems'],
  object: ['kind', 'exact', 'fields'],
});

function invalid(reason: CodecSchemaRefusalReason): InvalidCodecSchemaError {
  return new InvalidCodecSchemaError(reason);
}

function readDetector(env: CodecEnv): (value: unknown) => boolean {
  const descriptor = Object.getOwnPropertyDescriptor(env, 'isProxy');
  if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
    throw invalid('detector');
  }
  const detector: unknown = descriptor.value;
  if (typeof detector !== 'function') {
    throw invalid('detector');
  }
  return detector as (value: unknown) => boolean;
}

function makeGuard(env: CodecEnv): (value: unknown) => void {
  let detector: (value: unknown) => boolean;
  try {
    detector = readDetector(env);
  } catch {
    throw invalid('detector');
  }
  return (value: unknown): void => {
    let result: unknown;
    try {
      result = Reflect.apply(detector, undefined, [value]);
    } catch {
      throw invalid('detector');
    }
    if (result !== false) {
      throw invalid('detector');
    }
  };
}

function ownData(node: object, key: string, reason: CodecSchemaRefusalReason): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(node, key);
  if (
    descriptor === undefined
    || descriptor.get !== undefined
    || descriptor.set !== undefined
    || descriptor.enumerable !== true
  ) {
    throw invalid(reason);
  }
  return descriptor.value as unknown;
}

/** Proxy detection runs first; nothing else observes the candidate before it. */
function inspectPlain(
  candidate: unknown,
  ctx: SchemaContext,
  reason: CodecSchemaRefusalReason,
): object {
  if (typeof candidate !== 'object' || candidate === null) {
    throw invalid(reason);
  }
  ctx.guard(candidate);
  if (Array.isArray(candidate)) {
    throw invalid(reason);
  }
  const prototype = Object.getPrototypeOf(candidate) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(reason);
  }
  return candidate;
}

function readProps(node: object, allowed: readonly string[]): Record<string, unknown> {
  const props: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(node)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw invalid('node-shape');
    }
    props[key] = ownData(node, key, 'node-shape');
  }
  return props;
}

function checkName(name: string): void {
  if (name.length > MAX_SCHEMA_STRING_LENGTH) {
    throw invalid('string-length');
  }
  if (RESERVED_NAMES.includes(name)) {
    throw invalid('reserved-name');
  }
}

function boundedCount(value: unknown, cap: number): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || Object.is(value, -0)
    || value < 0
    || value > cap
  ) {
    throw invalid('bound');
  }
  return value;
}

function optionalBound(
  props: Record<string, unknown>,
  key: string,
  integer: boolean,
): number | null {
  if (!Object.hasOwn(props, key)) {
    return null;
  }
  const value = props[key];
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || Object.is(value, -0)
    || (integer && !Number.isSafeInteger(value))
  ) {
    throw invalid('bound');
  }
  return value;
}

function compilePattern(pattern: unknown): RegExp {
  if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN_LENGTH) {
    throw invalid('pattern');
  }
  try {
    // The standalone compile first: a pattern that only parses once wrapped
    // (`a)|(|b`) would close the anchoring group early and match anything.
    new RegExp(pattern);
    return new RegExp('^(?:' + pattern + ')$');
  } catch {
    throw invalid('pattern');
  }
}

function compileEnumValues(raw: unknown, ctx: SchemaContext): readonly string[] {
  if (!Array.isArray(raw)) {
    throw invalid('enum');
  }
  ctx.guard(raw);
  if (Object.getPrototypeOf(raw) !== Array.prototype) {
    throw invalid('enum');
  }
  const length = raw.length as number;
  if (length === 0 || length > MAX_SCHEMA_ENUM_VALUES) {
    throw invalid('enum');
  }
  ctx.enumValues += length;
  if (ctx.enumValues > MAX_SCHEMA_ENUM_VALUES_TOTAL) {
    throw invalid('enum');
  }
  if (Reflect.ownKeys(raw).length !== length + 1) {
    throw invalid('enum');
  }
  const values: string[] = [];
  for (let i = 0; i < length; i += 1) {
    const value = ownData(raw, String(i), 'enum');
    if (typeof value !== 'string' || value.length > MAX_SCHEMA_STRING_LENGTH) {
      throw invalid('enum');
    }
    values.push(value);
  }
  return Object.freeze(values);
}

function compileFields(raw: unknown, depth: number, ctx: SchemaContext): PlanNode {
  const fieldsObject = inspectPlain(raw, ctx, 'node-shape');
  const names = Reflect.ownKeys(fieldsObject);
  if (names.length > MAX_SCHEMA_FIELDS) {
    throw invalid('fields');
  }
  const fields: Record<string, PlanField> = Object.create(null) as Record<string, PlanField>;
  const fieldNames: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string') {
      throw invalid('node-shape');
    }
    checkName(name);
    const candidate = ownData(fieldsObject, name, 'node-shape');
    const field = compileField(candidate, depth + 1, ctx);
    Object.defineProperty(fields, name, {
      value: field,
      writable: false,
      enumerable: true,
      configurable: false,
    });
    fieldNames.push(name);
  }
  Object.freeze(fields);
  return Object.freeze({ kind: 'object', fieldNames: Object.freeze(fieldNames), fields });
}

/**
 * A direct `object.fields` entry: a schema node, or a `{ optional }` wrapper
 * that adds no depth. The Proxy check precedes the `'kind'` and own-key reads.
 */
function compileField(candidate: unknown, depth: number, ctx: SchemaContext): PlanField {
  const node = inspectPlain(candidate, ctx, 'optional-wrapper');
  if (Object.getOwnPropertyDescriptor(node, 'kind') !== undefined) {
    return Object.freeze({ optional: false, node: compileChecked(node, depth, ctx, false) });
  }
  const keys = Reflect.ownKeys(node);
  if (keys.length !== 1 || keys[0] !== 'optional') {
    throw invalid('optional-wrapper');
  }
  const inner = ownData(node, 'optional', 'optional-wrapper');
  return Object.freeze({ optional: true, node: compileNode(inner, depth, ctx, false) });
}

function compileNode(node: unknown, depth: number, ctx: SchemaContext, root: boolean): PlanNode {
  return compileChecked(inspectPlain(node, ctx, root ? 'root-schema' : 'node-shape'), depth, ctx, root);
}

function compileChecked(node: object, depth: number, ctx: SchemaContext, root: boolean): PlanNode {
  if (depth > MAX_DEPTH) {
    throw invalid('depth');
  }
  ctx.nodes += 1;
  if (ctx.nodes > MAX_SCHEMA_NODES) {
    throw invalid('nodes');
  }
  const kind = ownData(node, 'kind', root ? 'root-schema' : 'node-shape');
  if (typeof kind !== 'string' || !Object.hasOwn(ALLOWED_KEYS, kind)) {
    throw invalid(root ? 'root-schema' : 'node-shape');
  }
  if (root && kind !== 'object' && kind !== 'array') {
    throw invalid('root-schema');
  }
  const props = readProps(node, ALLOWED_KEYS[kind] ?? []);
  switch (kind) {
    case 'string': {
      const maxLength = Object.hasOwn(props, 'maxLength')
        ? boundedCount(props['maxLength'], MAX_STRING_LENGTH_CAP)
        : MAX_STRING_LENGTH_CAP;
      const pattern = Object.hasOwn(props, 'pattern') ? compilePattern(props['pattern']) : null;
      return Object.freeze({ kind: 'string', maxLength, pattern });
    }
    case 'number':
    case 'integer': {
      const integer = kind === 'integer';
      const min = optionalBound(props, 'min', integer);
      const max = optionalBound(props, 'max', integer);
      if (min !== null && max !== null && min > max) {
        throw invalid('bound');
      }
      return Object.freeze({ kind: 'number', integer, min, max });
    }
    case 'boolean':
      return Object.freeze({ kind: 'boolean' });
    case 'literal': {
      if (!Object.hasOwn(props, 'value')) {
        throw invalid('literal');
      }
      const value = props['value'];
      if (typeof value === 'string') {
        if (value.length > MAX_SCHEMA_STRING_LENGTH) {
          throw invalid('string-length');
        }
      } else if (typeof value === 'number') {
        if (!Number.isFinite(value) || Object.is(value, -0)) {
          throw invalid('literal');
        }
      } else if (typeof value !== 'boolean' && value !== null) {
        throw invalid('literal');
      }
      return Object.freeze({ kind: 'literal', value });
    }
    case 'enum':
      return Object.freeze({ kind: 'enum', values: compileEnumValues(props['values'], ctx) });
    case 'array': {
      if (!Object.hasOwn(props, 'items')) {
        throw invalid('node-shape');
      }
      const maxItems = Object.hasOwn(props, 'maxItems')
        ? boundedCount(props['maxItems'], MAX_ITEMS_CAP)
        : MAX_ITEMS_CAP;
      const items = compileNode(props['items'], depth + 1, ctx, false);
      return Object.freeze({ kind: 'array', items, maxItems });
    }
    default: {
      if (props['exact'] !== true) {
        throw invalid('root-schema');
      }
      if (!Object.hasOwn(props, 'fields')) {
        throw invalid('node-shape');
      }
      return compileFields(props['fields'], depth, ctx);
    }
  }
}

type NodeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: DecodeRefusalReason; readonly path: string | null };

function refuse(reason: DecodeRefusalReason, path: string | null): NodeResult {
  return Object.freeze({ ok: false, reason, path });
}

function fieldPath(parent: string | null, name: string): string {
  return parent === null ? name : `${parent}.${name}`;
}

function itemPath(parent: string | null, index: number): string {
  return `${parent ?? ''}[${index}]`;
}

function decodeNode(plan: PlanNode, value: unknown, path: string | null): NodeResult {
  switch (plan.kind) {
    case 'string': {
      if (typeof value !== 'string') {
        return refuse('wrong-type', path);
      }
      if (value.length > plan.maxLength) {
        return refuse('out-of-bounds', path);
      }
      if (plan.pattern !== null && !plan.pattern.test(value)) {
        return refuse('pattern-mismatch', path);
      }
      return { ok: true, value };
    }
    case 'number': {
      if (typeof value !== 'number' || (plan.integer && !Number.isSafeInteger(value))) {
        return refuse('wrong-type', path);
      }
      if ((plan.min !== null && value < plan.min) || (plan.max !== null && value > plan.max)) {
        return refuse('out-of-bounds', path);
      }
      return { ok: true, value };
    }
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : refuse('wrong-type', path);
    case 'literal':
      return value === plan.value ? { ok: true, value } : refuse('wrong-type', path);
    case 'enum': {
      if (typeof value !== 'string') {
        return refuse('wrong-type', path);
      }
      return plan.values.includes(value) ? { ok: true, value } : refuse('not-in-enum', path);
    }
    case 'array': {
      if (!Array.isArray(value)) {
        return refuse('wrong-type', path);
      }
      const source: readonly unknown[] = value;
      if (source.length > plan.maxItems) {
        return refuse('out-of-bounds', path);
      }
      const out: unknown[] = [];
      for (let i = 0; i < source.length; i += 1) {
        const item = decodeNode(plan.items, source[i], itemPath(path, i));
        if (!item.ok) {
          return item;
        }
        out.push(item.value);
      }
      return { ok: true, value: Object.freeze(out) };
    }
    default:
      return decodeObject(plan, value, path);
  }
}

function decodeObject(
  plan: Extract<PlanNode, { kind: 'object' }>,
  value: unknown,
  path: string | null,
): NodeResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse('wrong-type', path);
  }
  const source = value as Readonly<Record<string, unknown>>;
  let unknownKey = false;
  for (const key of Object.keys(source)) {
    if (RESERVED_NAMES.includes(key)) {
      return refuse('reserved-key', path);
    }
    if (!Object.hasOwn(plan.fields, key)) {
      unknownKey = true;
    }
  }
  if (unknownKey) {
    return refuse('unknown-key', path);
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of plan.fieldNames) {
    const field = plan.fields[name];
    if (field === undefined) {
      return refuse('hostile', path);
    }
    const childPath = fieldPath(path, name);
    if (!Object.hasOwn(source, name)) {
      if (field.optional) {
        continue;
      }
      return refuse('missing-key', childPath);
    }
    const child = decodeNode(field.node, source[name], childPath);
    if (!child.ok) {
      return child;
    }
    Object.defineProperty(out, name, {
      value: child.value,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
  return { ok: true, value: Object.freeze(out) };
}

export function createCodec<const S extends RootCodecSchema>(
  schemaId: string,
  schema: S,
  env: CodecEnv,
): Codec<InferSchema<S>> {
  if (
    typeof schemaId !== 'string'
    || schemaId.length === 0
    || schemaId.trim() !== schemaId
    || schemaId.length > MAX_SCHEMA_STRING_LENGTH
  ) {
    throw invalid('schema-id');
  }
  let plan: PlanNode;
  try {
    const ctx: SchemaContext = { guard: makeGuard(env), nodes: 0, enumValues: 0 };
    plan = compileNode(schema, 1, ctx, true);
  } catch (error) {
    if (error instanceof InvalidCodecSchemaError) {
      throw error;
    }
    throw invalid('node-shape');
  }
  const decode = (input: unknown): DecodeResult<Validated<InferSchema<S>>> => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(env, 'isProxy');
      const detector: unknown = descriptor !== undefined
        && descriptor.get === undefined
        && descriptor.set === undefined
        ? descriptor.value
        : undefined;
      const snap = snapshotPlainData(input, detector as (value: unknown) => boolean);
      if (!snap.ok) {
        return Object.freeze({ ok: false, reason: snap.reason, path: null });
      }
      const result = decodeNode(plan, snap.value, null);
      if (!result.ok) {
        return result;
      }
      return Object.freeze({ ok: true, value: result.value as Validated<InferSchema<S>> });
    } catch {
      return Object.freeze({ ok: false, reason: 'hostile', path: null });
    }
  };
  return Object.freeze({ schemaId, decode });
}
