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
 * Pattern matching is bounded: `decode` never runs a backtracking regex
 * engine over input. Pattern syntax is compiled once, at creation, into a
 * frozen Thompson NFA simulated in time linear in the input length; a pattern
 * outside that subset (backreferences, lookaround, boundary assertions, over
 * the size ceilings) is refused with `InvalidCodecSchemaError`, never matched
 * by the native engine.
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

/** An object whose unknown keys are left out of the value instead of refused. */
export type OpenObjectSchema = {
  readonly kind: 'open-object';
  readonly fields: CodecFields;
};
/** `null`, or a value of the inner schema. */
export type NullableSchema = { readonly kind: 'nullable'; readonly of: CodecSchema };

export type CodecSchema =
  | StringSchema
  | NumberSchema
  | BooleanSchema
  | LiteralSchema
  | EnumSchema
  | ArraySchema
  | ObjectSchema
  | OpenObjectSchema
  | NullableSchema;

export type RootCodecSchema = ObjectSchema | OpenObjectSchema | ArraySchema;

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
            : S extends { readonly kind: 'object' | 'open-object'; readonly fields: infer F }
              ? InferFields<F>
              : S extends { readonly kind: 'nullable'; readonly of: infer O }
                ? InferSchema<O> | null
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
  | { readonly kind: 'string'; readonly maxLength: number; readonly pattern: CompiledPattern | null }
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
  | { readonly kind: 'nullable'; readonly of: PlanNode }
  | {
      readonly kind: 'object';
      readonly open: boolean;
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
  'open-object': ['kind', 'fields'],
  nullable: ['kind', 'of'],
});

const ROOT_KINDS: readonly string[] = ['object', 'open-object', 'array'];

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

/** Ceiling on group nesting depth; beyond it the pattern is refused. */
const MAX_PATTERN_GROUP_DEPTH = 24;
/** Ceiling on NFA node expansion; beyond it the pattern is refused. */
const MAX_PATTERN_NFA_NODES = 20_000;
/** Ceiling on a `{n,m}` bound expansion; beyond it the pattern is refused. */
const MAX_PATTERN_REPEAT_BOUND = 1_000;

interface CharRange {
  readonly lo: number;
  readonly hi: number;
}

const DIGIT_RANGES: readonly CharRange[] = Object.freeze([{ lo: 0x30, hi: 0x39 }]);
const WORD_RANGES: readonly CharRange[] = Object.freeze([
  { lo: 0x30, hi: 0x39 },
  { lo: 0x41, hi: 0x5a },
  { lo: 0x5f, hi: 0x5f },
  { lo: 0x61, hi: 0x7a },
]);
const SPACE_RANGES: readonly CharRange[] = Object.freeze([
  { lo: 0x09, hi: 0x0d },
  { lo: 0x20, hi: 0x20 },
  { lo: 0xa0, hi: 0xa0 },
  { lo: 0x1680, hi: 0x1680 },
  { lo: 0x2000, hi: 0x200a },
  { lo: 0x2028, hi: 0x2029 },
  { lo: 0x202f, hi: 0x202f },
  { lo: 0x205f, hi: 0x205f },
  { lo: 0x3000, hi: 0x3000 },
  { lo: 0xfeff, hi: 0xfeff },
]);
/** The units `.` does not match (no `s` flag). */
const DOT_EXCLUDED: readonly CharRange[] = Object.freeze([
  { lo: 0x0a, hi: 0x0a },
  { lo: 0x0d, hi: 0x0d },
  { lo: 0x2028, hi: 0x2029 },
]);

/** One alternative inside a character class: a positive or negative unit set. */
interface ClassItem {
  readonly ranges: readonly CharRange[];
  readonly negated: boolean;
}

type PatternAst =
  | { readonly k: 'empty' }
  | { readonly k: 'class'; readonly negated: boolean; readonly items: readonly ClassItem[] }
  | { readonly k: 'assert'; readonly at: 'start' | 'end' }
  | { readonly k: 'cat'; readonly parts: readonly PatternAst[] }
  | { readonly k: 'alt'; readonly parts: readonly PatternAst[] }
  | { readonly k: 'rep'; readonly node: PatternAst; readonly min: number; readonly max: number };

/** Thrown internally when syntax is outside the bounded-matcher subset. */
class UnsupportedPatternSyntax extends Error {}

type EscapeResult = { readonly ranges: readonly CharRange[]; readonly negated: boolean } | { readonly code: number };

const ESCAPE_CLASSES: Readonly<Record<string, { readonly ranges: readonly CharRange[]; readonly negated: boolean }>> =
  Object.freeze({
    d: { ranges: DIGIT_RANGES, negated: false },
    D: { ranges: DIGIT_RANGES, negated: true },
    w: { ranges: WORD_RANGES, negated: false },
    W: { ranges: WORD_RANGES, negated: true },
    s: { ranges: SPACE_RANGES, negated: false },
    S: { ranges: SPACE_RANGES, negated: true },
  });

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function hexValue(code: number): number {
  if (code <= 0x39) {
    return code - 0x30;
  }
  return (code <= 0x46 ? code - 0x41 : code - 0x57) + 10;
}

/** Reads the escape whose backslash is at `i - 1`; `inClass` relaxes `\b`. */
function readEscape(src: string, i: number, inClass: boolean): { readonly escape: EscapeResult | null; readonly next: number } {
  const u = src[i];
  if (u === undefined) {
    return { escape: null, next: i };
  }
  const code = u.charCodeAt(0);
  const classEscape = ESCAPE_CLASSES[u];
  if (classEscape !== undefined) {
    return { escape: classEscape, next: i + 1 };
  }
  if (u === 'n') return { escape: { code: 0x0a }, next: i + 1 };
  if (u === 't') return { escape: { code: 0x09 }, next: i + 1 };
  if (u === 'r') return { escape: { code: 0x0d }, next: i + 1 };
  if (u === 'f') return { escape: { code: 0x0c }, next: i + 1 };
  if (u === 'v') return { escape: { code: 0x0b }, next: i + 1 };
  if (u === '0' && !(i + 1 < src.length && src.charCodeAt(i + 1) >= 0x30 && src.charCodeAt(i + 1) <= 0x39)) {
    return { escape: { code: 0x00 }, next: i + 1 };
  }
  if (u === 'x' && isHexDigit(src.charCodeAt(i + 1)) && isHexDigit(src.charCodeAt(i + 2))) {
    const value = (hexValue(src.charCodeAt(i + 1)) << 4) | hexValue(src.charCodeAt(i + 2));
    return { escape: { code: value }, next: i + 3 };
  }
  if (u === 'u' && isHexDigit(src.charCodeAt(i + 1)) && isHexDigit(src.charCodeAt(i + 2))
    && isHexDigit(src.charCodeAt(i + 3)) && isHexDigit(src.charCodeAt(i + 4))) {
    const value = (hexValue(src.charCodeAt(i + 1)) << 12) | (hexValue(src.charCodeAt(i + 2)) << 8)
      | (hexValue(src.charCodeAt(i + 3)) << 4) | hexValue(src.charCodeAt(i + 4));
    return { escape: { code: value }, next: i + 5 };
  }
  if (u === 'b') {
    return inClass ? { escape: { code: 0x08 }, next: i + 1 } : { escape: null, next: i };
  }
  // Letters not listed above may carry engine-specific meaning (boundary
  // assertions, named backreferences, control escapes) and digits are
  // backreferences or legacy octal escapes; refuse the subset instead of
  // guessing.
  if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
    return { escape: null, next: i };
  }
  return { escape: { code }, next: i + 1 };
}

function parseClass(src: string, start: number): { readonly node: PatternAst; readonly next: number } {
  let i = start + 1;
  let negated = false;
  if (src[i] === '^') {
    negated = true;
    i += 1;
  }
  const items: ClassItem[] = [];
  if (src[i] === ']') {
    return { node: { k: 'class', negated, items }, next: i + 1 };
  }
  while (i < src.length) {
    const u = src[i];
    if (u === ']') {
      return { node: { k: 'class', negated, items }, next: i + 1 };
    }
    let first: ClassItem | { readonly code: number };
    if (u === '\\') {
      const read = readEscape(src, i + 1, true);
      if (read.escape === null) {
        throw new UnsupportedPatternSyntax();
      }
      i = read.next;
      first = 'code' in read.escape ? read.escape : { ranges: read.escape.ranges, negated: read.escape.negated };
    } else {
      first = { code: src.charCodeAt(i) };
      i += 1;
    }
    if (!('code' in first)) {
      items.push(first);
      continue;
    }
    if (src[i] === '-' && src[i + 1] !== ']' && i + 1 < src.length) {
      const dash = src[i + 1];
      let second: number;
      if (dash === '\\') {
        const read = readEscape(src, i + 2, true);
        if (read.escape === null || !('code' in read.escape)) {
          throw new UnsupportedPatternSyntax();
        }
        second = read.escape.code;
        i = read.next;
      } else {
        second = src.charCodeAt(i + 1);
        i += 2;
      }
      if (first.code > second) {
        throw new UnsupportedPatternSyntax();
      }
      items.push({ ranges: [{ lo: first.code, hi: second }], negated: false });
      continue;
    }
    items.push({ ranges: [{ lo: first.code, hi: first.code }], negated: false });
  }
  throw new UnsupportedPatternSyntax();
}

function parseAtom(src: string, i: number, depth: number): { readonly node: PatternAst; readonly next: number } {
  if (depth > MAX_PATTERN_GROUP_DEPTH) {
    throw new UnsupportedPatternSyntax();
  }
  const u = src[i];
  if (u === undefined) {
    throw new UnsupportedPatternSyntax();
  }
  if (u === '(') {
    let j = i + 1;
    if (src[j] === '?') {
      const marker = src[j + 1];
      if (marker === ':') {
        j += 2;
      } else if (marker === '=') {
        // Lookaround: zero-width but outside the bounded subset.
        throw new UnsupportedPatternSyntax();
      } else if (marker === '<') {
        if (src[j + 2] === '=' || src[j + 2] === '!') {
          throw new UnsupportedPatternSyntax();
        }
        const close = src.indexOf('>', j + 2);
        if (close < 0) {
          throw new UnsupportedPatternSyntax();
        }
        j = close + 1;
      } else {
        throw new UnsupportedPatternSyntax();
      }
    }
    const inner = parseAlternation(src, j, depth + 1);
    if (src[inner.next] !== ')') {
      throw new UnsupportedPatternSyntax();
    }
    return { node: inner.node, next: inner.next + 1 };
  }
  if (u === '[') {
    return parseClass(src, i);
  }
  if (u === '.') {
    return { node: { k: 'class', negated: false, items: [{ ranges: DOT_EXCLUDED, negated: true }] }, next: i + 1 };
  }
  if (u === '^') {
    return { node: { k: 'assert', at: 'start' }, next: i + 1 };
  }
  if (u === '$') {
    return { node: { k: 'assert', at: 'end' }, next: i + 1 };
  }
  if (u === '\\') {
    const read = readEscape(src, i + 1, false);
    if (read.escape === null) {
      throw new UnsupportedPatternSyntax();
    }
    const node: PatternAst = 'code' in read.escape
      ? { k: 'class', negated: false, items: [{ ranges: [{ lo: read.escape.code, hi: read.escape.code }], negated: false }] }
      : { k: 'class', negated: false, items: [{ ranges: read.escape.ranges, negated: read.escape.negated }] };
    return { node, next: read.next };
  }
  if (u === '*' || u === '+' || u === '?') {
    throw new UnsupportedPatternSyntax();
  }
  return { node: { k: 'class', negated: false, items: [{ ranges: [{ lo: u.charCodeAt(0), hi: u.charCodeAt(0) }], negated: false }] }, next: i + 1 };
}

/** Parses `{n}`, `{n,}`, or `{n,m}`; returns null when it is a literal `{`. */
function parseBraceBounds(src: string, i: number): { readonly min: number; readonly max: number; readonly next: number } | null {
  let j = i + 1;
  let min = 0;
  let digits = 0;
  while (j < src.length && src.charCodeAt(j) >= 0x30 && src.charCodeAt(j) <= 0x39) {
    min = min * 10 + (src.charCodeAt(j) - 0x30);
    digits += 1;
    j += 1;
  }
  if (digits === 0) {
    return null;
  }
  if (min > MAX_PATTERN_REPEAT_BOUND) {
    throw new UnsupportedPatternSyntax();
  }
  if (src[j] === '}') {
    return { min, max: min, next: j + 1 };
  }
  if (src[j] !== ',') {
    return null;
  }
  j += 1;
  let max = 0;
  let maxDigits = 0;
  while (j < src.length && src.charCodeAt(j) >= 0x30 && src.charCodeAt(j) <= 0x39) {
    max = max * 10 + (src.charCodeAt(j) - 0x30);
    maxDigits += 1;
    j += 1;
  }
  if (src[j] !== '}') {
    return null;
  }
  if (max > MAX_PATTERN_REPEAT_BOUND) {
    throw new UnsupportedPatternSyntax();
  }
  return { min, max: maxDigits === 0 ? Number.POSITIVE_INFINITY : max, next: j + 1 };
}

function parseTerm(src: string, i: number, depth: number): { readonly node: PatternAst; readonly next: number } {
  const atom = parseAtom(src, i, depth);
  const u = src[atom.next];
  let min = 0;
  let max = 0;
  let next = atom.next;
  if (u === '*') {
    max = Number.POSITIVE_INFINITY;
    next += 1;
  } else if (u === '+') {
    min = 1;
    max = Number.POSITIVE_INFINITY;
    next += 1;
  } else if (u === '?') {
    max = 1;
    next += 1;
  } else if (u === '{') {
    const bounds = parseBraceBounds(src, atom.next);
    if (bounds === null) {
      return atom;
    }
    min = bounds.min;
    max = bounds.max;
    next = bounds.next;
  } else {
    return atom;
  }
  if (src[next] === '?') {
    next += 1;
  }
  if (src[next] === '*' || src[next] === '+' || src[next] === '?' || src[next] === '{') {
    // A second quantifier directly after the first is not part of the subset.
    throw new UnsupportedPatternSyntax();
  }
  return { node: { k: 'rep', node: atom.node, min, max }, next };
}

function parseConcat(src: string, i: number, depth: number): { readonly node: PatternAst; readonly next: number } {
  const parts: PatternAst[] = [];
  while (i < src.length && src[i] !== '|' && src[i] !== ')') {
    const term = parseTerm(src, i, depth);
    parts.push(term.node);
    i = term.next;
  }
  if (parts.length === 0) {
    return { node: { k: 'empty' }, next: i };
  }
  return { node: parts.length === 1 ? parts[0] : { k: 'cat', parts }, next: i };
}

function parseAlternation(src: string, i: number, depth: number): { readonly node: PatternAst; readonly next: number } {
  const parts: PatternAst[] = [];
  for (;;) {
    const concat = parseConcat(src, i, depth);
    parts.push(concat.node);
    i = concat.next;
    if (src[i] !== '|') {
      break;
    }
    i += 1;
  }
  return { node: parts.length === 1 ? parts[0] : { k: 'alt', parts }, next: i };
}

/** A compiled bounded matcher: an NFA over UTF-16 code units. */
interface NfaNode {
  readonly eps: readonly number[];
  readonly trans: { readonly items: readonly ClassItem[]; readonly negated: boolean; next: number } | null;
  readonly assert: 'start' | 'end' | null;
}

/** A node while the machine is still being patched together. */
interface NfaDraftNode {
  eps: number[];
  trans: { items: readonly ClassItem[]; negated: boolean; next: number } | null;
  assert: 'start' | 'end' | null;
}

interface NfaMachine {
  readonly start: number;
  readonly accept: number;
  readonly nodes: readonly NfaNode[];
}

interface NfaFragment {
  readonly start: number;
  readonly outs: readonly { readonly node: number; readonly slot: 'eps' | 'trans' }[];
}

class NfaBuilder {
  readonly nodes: NfaDraftNode[] = [];

  alloc(eps: number[], trans: NfaDraftNode['trans'], assert: NfaDraftNode['assert']): number {
    if (this.nodes.length >= MAX_PATTERN_NFA_NODES) {
      throw new UnsupportedPatternSyntax();
    }
    // Left unfrozen until every fragment patch has landed; compileSafePattern
    // deep-freezes the finished machine.
    this.nodes.push({ eps, trans, assert });
    return this.nodes.length - 1;
  }
}

/** Redirects every dangling outgoing edge of `frag` to `target`. */
function patchFragment(frag: NfaFragment, target: number, builder: NfaBuilder): void {
  for (const out of frag.outs) {
    if (out.slot === 'eps') {
      builder.nodes[out.node].eps.push(target);
    } else {
      const trans = builder.nodes[out.node].trans;
      if (trans === null) {
        throw new UnsupportedPatternSyntax();
      }
      (trans as { next: number }).next = target;
    }
  }
}

function buildNfa(ast: PatternAst, builder: NfaBuilder): NfaFragment {
  switch (ast.k) {
    case 'empty': {
      const s = builder.alloc([], null, null);
      return { start: s, outs: [{ node: s, slot: 'eps' }] };
    }
    case 'class': {
      const s = builder.alloc([], { items: ast.items, negated: ast.negated, next: -1 }, null);
      return { start: s, outs: [{ node: s, slot: 'trans' }] };
    }
    case 'assert': {
      const s = builder.alloc([], null, ast.at);
      return { start: s, outs: [{ node: s, slot: 'eps' }] };
    }
    case 'cat': {
      let frag = buildNfa(ast.parts[0], builder);
      for (let i = 1; i < ast.parts.length; i += 1) {
        const rest = buildNfa(ast.parts[i], builder);
        patchFragment(frag, rest.start, builder);
        frag = { start: frag.start, outs: rest.outs };
      }
      return frag;
    }
    case 'alt': {
      const s = builder.alloc([], null, null);
      const outs: { node: number; slot: 'eps' | 'trans' }[] = [];
      const eps: number[] = [];
      for (const part of ast.parts) {
        const frag = buildNfa(part, builder);
        eps.push(frag.start);
        outs.push(...frag.outs);
      }
      builder.nodes[s].eps.push(...eps);
      return { start: s, outs };
    }
    case 'rep':
      return buildRepeat(ast, builder);
  }
}

function concatFragments(parts: readonly NfaFragment[], builder: NfaBuilder): NfaFragment {
  if (parts.length === 0) {
    const s = builder.alloc([], null, null);
    return { start: s, outs: [{ node: s, slot: 'eps' }] };
  }
  let frag = parts[0];
  for (let i = 1; i < parts.length; i += 1) {
    const rest = parts[i];
    patchFragment(frag, rest.start, builder);
    frag = { start: frag.start, outs: rest.outs };
  }
  return frag;
}

function starFragment(inner: PatternAst, builder: NfaBuilder): NfaFragment {
  const s = builder.alloc([], null, null);
  const frag = buildNfa(inner, builder);
  builder.nodes[s].eps.push(frag.start);
  patchFragment(frag, s, builder);
  return { start: s, outs: [{ node: s, slot: 'eps' }] };
}

function buildRepeat(ast: Extract<PatternAst, { k: 'rep' }>, builder: NfaBuilder): NfaFragment {
  const parts: NfaFragment[] = [];
  for (let i = 0; i < ast.min; i += 1) {
    parts.push(buildNfa(ast.node, builder));
  }
  if (ast.max === Number.POSITIVE_INFINITY) {
    parts.push(starFragment(ast.node, builder));
    return concatFragments(parts, builder);
  }
  for (let i = ast.min; i < ast.max; i += 1) {
    const s = builder.alloc([], null, null);
    const option = buildNfa(ast.node, builder);
    builder.nodes[s].eps.push(option.start);
    parts.push({ start: s, outs: [...option.outs, { node: s, slot: 'eps' }] });
  }
  return concatFragments(parts, builder);
}

function classMatches(items: readonly ClassItem[], wholeNegated: boolean, code: number): boolean {
  const inside = items.some((item) => {
    const hit = item.ranges.some((range) => code >= range.lo && code <= range.hi);
    return item.negated ? !hit : hit;
  });
  return wholeNegated ? !inside : inside;
}

/**
 * Full-anchored match simulated over UTF-16 code units: parallel-state
 * Thompson simulation, linear time in the input, no backtracking and no
 * recursion. `start` and `end` assertions are epsilon edges guarded by the
 * current index.
 */
function nfaMatches(machine: NfaMachine, value: string): boolean {
  const { nodes, accept } = machine;
  const length = value.length;
  const close = (seeds: readonly number[], index: number): Set<number> => {
    const seen = new Set<number>();
    const stack = seeds.slice();
    while (stack.length > 0) {
      const s = stack.pop();
      if (s === undefined || seen.has(s)) {
        continue;
      }
      seen.add(s);
      const node = nodes[s];
      // An assertion node's outgoing edges are guarded by the index; a plain
      // node's epsilon edges are always traversable.
      const guarded = node.assert === null
        || (node.assert === 'start' && index === 0)
        || (node.assert === 'end' && index === length);
      if (guarded) {
        for (const next of node.eps) {
          if (!seen.has(next)) {
            stack.push(next);
          }
        }
      }
    }
    return seen;
  };
  let states = close([machine.start], 0);
  for (let i = 0; i < length; i += 1) {
    const code = value.charCodeAt(i);
    const seeds: number[] = [];
    for (const s of states) {
      const trans = nodes[s].trans;
      if (trans !== null && classMatches(trans.items, trans.negated, code)) {
        seeds.push(trans.next);
      }
    }
    states = close(seeds, i + 1);
    if (states.size === 0) {
      return false;
    }
  }
  return states.has(accept);
}

function compileSafePattern(pattern: string): NfaMachine | null {
  const parsed = parseAlternation(pattern, 0, 0);
  if (parsed.next !== pattern.length) {
    return null;
  }
  const builder = new NfaBuilder();
  const frag = buildNfa(parsed.node, builder);
  const accept = builder.alloc([], null, null);
  for (const out of frag.outs) {
    if (out.slot === 'eps') {
      builder.nodes[out.node].eps.push(accept);
    } else {
      const trans = builder.nodes[out.node].trans;
      if (trans === null) {
        return null;
      }
      (trans as { next: number }).next = accept;
    }
  }
  const nodes = builder.nodes.map((node) => Object.freeze({
    eps: Object.freeze(node.eps.slice()),
    trans: node.trans === null ? null : Object.freeze({ ...node.trans }),
    assert: node.assert,
  }));
  return Object.freeze({ start: frag.start, accept, nodes: Object.freeze(nodes) });
}

/** A compiled `pattern`: a frozen NFA simulated without backtracking. */
type CompiledPattern = { readonly machine: NfaMachine };

function matchesPattern(pattern: CompiledPattern, value: string): boolean {
  return nfaMatches(pattern.machine, value);
}

function compilePattern(pattern: unknown): CompiledPattern {
  if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN_LENGTH) {
    throw invalid('pattern');
  }
  try {
    // The standalone compile first: a pattern that only parses once wrapped
    // (`a)|(|b`) would close the anchoring group early and match anything.
    new RegExp(pattern);
    new RegExp('^(?:' + pattern + ')$');
    const machine = compileSafePattern(pattern);
    if (machine === null) {
      throw invalid('pattern');
    }
    return Object.freeze({ machine });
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

function compileFields(
  raw: unknown,
  depth: number,
  ctx: SchemaContext,
  open: boolean,
): PlanNode {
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
  return Object.freeze({ kind: 'object', open, fieldNames: Object.freeze(fieldNames), fields });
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
  if (root && !ROOT_KINDS.includes(kind)) {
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
    case 'nullable': {
      if (!Object.hasOwn(props, 'of')) {
        throw invalid('node-shape');
      }
      const of = compileNode(props['of'], depth + 1, ctx, false);
      return Object.freeze({ kind: 'nullable', of });
    }
    default: {
      const open = kind === 'open-object';
      if (!open && props['exact'] !== true) {
        throw invalid('root-schema');
      }
      if (!Object.hasOwn(props, 'fields')) {
        throw invalid('node-shape');
      }
      return compileFields(props['fields'], depth, ctx, open);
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
      if (plan.pattern !== null && !matchesPattern(plan.pattern, value)) {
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
    case 'nullable':
      return value === null ? { ok: true, value } : decodeNode(plan.of, value, path);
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
  if (unknownKey && !plan.open) {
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
