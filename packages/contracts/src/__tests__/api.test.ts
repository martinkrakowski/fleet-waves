import { describe, expect, it } from 'vitest';

import {
  MAX_LIST_ENTRIES,
  MAX_TEXT_CHARS,
  parseAnsweredResult,
  parseEnvelope,
  parseQuestionsResult,
  parseRunsResult,
} from '../api.js';
import { answered, envelope, questions, runs } from './fixtures.js';

type Path = readonly (string | number)[];

/** Every place in `value` below the root. */
function places(value: unknown, path: Path = []): Path[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const here = [...path, Array.isArray(value) ? Number(key) : key];
    return [here, ...places(child, here)];
  });
}

/** A copy of `value` with `change` applied to the holder of `path`. */
function changed(value: unknown, path: Path, change: (holder: Record<string, unknown>, key: string) => void): unknown {
  const copy = structuredClone(value) as Record<string, unknown>;
  let holder = copy;
  for (const key of path.slice(0, -1)) holder = holder[String(key)] as Record<string, unknown>;
  change(holder, String(path.at(-1)));
  return copy;
}

const PARSERS: ReadonlyArray<readonly [string, (value: unknown) => unknown, () => object]> = [
  ['parseEnvelope', parseEnvelope, envelope],
  ['parseRunsResult', parseRunsResult, runs],
  ['parseQuestionsResult', parseQuestionsResult, questions],
  ['parseAnsweredResult', parseAnsweredResult, answered],
];

describe.each(PARSERS)('%s', (_name, parse, valid) => {
  it('returns a new object with the promised fields', () => {
    const value = valid();
    const parsed = parse(value);
    expect(parsed).toEqual(value);
    expect(parsed).not.toBe(value);
  });

  it('refuses a missing promised field', () => {
    for (const path of places(valid()).filter((path) => typeof path.at(-1) === 'string')) {
      expect(parse(changed(valid(), path, (holder, key) => delete holder[key])), path.join('.')).toBeNull();
    }
  });

  it('refuses a wrong type', () => {
    // `result` of an envelope is not checked here.
    for (const path of places(valid()).filter((path) => path.join('.') !== 'result')) {
      const spoiled = changed(valid(), path, (holder, key) => {
        holder[key] = typeof holder[key] === 'number' ? '1' : holder[key] === null ? true : 1;
      });
      expect(parse(spoiled), path.join('.')).toBeNull();
    }
    for (const value of [null, undefined, 'text', 1, [], [valid()]]) expect(parse(value)).toBeNull();
  });

  it('leaves unknown fields out, __proto__ and constructor included', () => {
    const extra = '"surplus":"hidden","__proto__":{"surplus":"hidden"},"constructor":"hidden",';
    // Added to every object of the JSON text, the way it arrives from a server.
    const json = JSON.stringify(valid()).replaceAll('{"', `{${extra}"`);
    const parsed = parse(JSON.parse(json) as unknown);
    expect(parsed).toEqual(valid());
    expect(JSON.stringify(parsed)).not.toMatch(/surplus|hidden|__proto__|constructor/);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it('does not take a promised field from the prototype', () => {
    expect(parse(Object.create(valid()) as unknown)).toBeNull();
  });
});

describe('the limits', () => {
  const run = runs().runs[0]!;
  const listed = (entries: unknown) => parseRunsResult({ ...runs(), runs: entries });

  it('takes a list of the largest length and refuses a longer one', () => {
    expect(listed(Array.from({ length: MAX_LIST_ENTRIES }, () => run))).not.toBeNull();
    expect(listed(Array.from({ length: MAX_LIST_ENTRIES + 1 }, () => run))).toBeNull();
  });

  it('takes a list of questions far longer than the other lists', () => {
    const [question] = questions().questions;
    const many = Array.from({ length: MAX_LIST_ENTRIES * 20 }, () => question);
    expect(parseQuestionsResult({ questions: many })?.questions).toHaveLength(many.length);
  });

  it('refuses an object with numbered keys and a length as a list, and a list with a hole', () => {
    expect(listed({ 0: run, length: 1 })).toBeNull();
    expect(listed(new Array(1))).toBeNull();
  });

  it('takes a text of the largest length and refuses a longer one', () => {
    const titled = (title: string) => parseEnvelope({ ...envelope(), code: title });
    expect(titled('a'.repeat(MAX_TEXT_CHARS))).not.toBeNull();
    expect(titled('a'.repeat(MAX_TEXT_CHARS + 1))).toBeNull();
  });

  it('takes only safe integers from 0', () => {
    for (const tier of [-1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(listed([{ ...run, tier }]), String(tier)).toBeNull();
    }
    expect(listed([{ ...run, tier: 0, prNumber: 7, parked: null }])).not.toBeNull();
  });

  it('takes an unknown outcome of the runs alone, and no other outcome', () => {
    expect(parseRunsResult({ outcome: 'unknown', reason: 'timeout' })).toEqual({ outcome: 'unknown' });
    expect(parseRunsResult({ ...runs(), outcome: 'rejected' })).toBeNull();
  });

  it('takes only the listed states and door kinds', () => {
    const with_ = (field: string, value: string) =>
      parseQuestionsResult({ questions: [{ ...questions().questions[0], [field]: value }] });
    expect(with_('state', 'closed')).toBeNull();
    expect(with_('doorKind', 'no-way')).toBeNull();
  });
});
