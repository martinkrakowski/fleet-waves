// Lane SH5c: tests for the S8 intake evaluator (queue intake and import
// fidelity over two samples). Hostile-input cases included per the brief:
// every test asserts the specific evaluation, not merely that nothing threw.
import { describe, expect, it } from 'vitest';

import { evaluateShadowIntake, SHADOW_INTAKE_MAX_KEYS, SHADOW_INTAKE_MIN_GAP_MS } from '../shadow-day-intake.js';
import { SHADOW_DIVERGENCE_MAX } from '../shadow-comparators.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const T0 = '2026-11-17T10:00:00Z';
const T10 = '2026-11-17T10:10:00Z';
const T_PLUS_60S = '2026-11-17T10:01:00Z';

/** One enqueue key built from inert pieces. */
function key(pullRequest: number, headOid: string = HEAD, base: string = 'main') {
  return { pullRequest, headOid, base };
}

/** `count` keys whose pull requests run `from`..`from + count - 1`. */
function rangeKeys(from: number, count: number) {
  return Array.from({ length: count }, (_, index) => key(from + index));
}

/** One sample; every field is an own data property. */
function sample(overrides: Record<string, unknown> = {}) {
  return {
    takenAtIso: T0,
    complete: true,
    shellLive: [],
    fleetLive: [],
    importPresent: [],
    importUnknownLines: 0,
    ...overrides,
  };
}

/** Two samples the minimum gap apart, with per-sample overrides. */
function twoSamples(first: Record<string, unknown> = {}, second: Record<string, unknown> = {}) {
  return { samples: [sample({ takenAtIso: T0, ...first }), sample({ takenAtIso: T10, ...second })] };
}

/** A getter whose runs are counted, planted as an own enumerable property. */
function withCountingGetter(object: Record<string, unknown>, name: string, counter: { calls: number }): object {
  Object.defineProperty(object, name, {
    enumerable: true,
    get() {
      counter.calls += 1;
      return undefined;
    },
  });
  return object;
}

describe('shadow day intake (S8)', () => {
  it('two samples with fully equal shell/fleet/import sets pass', () => {
    const shellLive = [key(1), key(2)];
    const input = twoSamples(
      { shellLive, fleetLive: shellLive, importPresent: [key(1), key(2)] },
      { shellLive, fleetLive: shellLive, importPresent: [key(1), key(2)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
  });

  it('a divergence present in sample 1 only, resolved by sample 2, is not persistent and passes', () => {
    const shellLive = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [], importPresent: [] },
      { shellLive, fleetLive: [key(1)], importPresent: [key(1)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
  });

  it('the same divergence present in both samples fails as enqueue-coverage-divergence', () => {
    const shellLive = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [] },
      { shellLive, fleetLive: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
  });

  it('a shared divergence beyond the 50-entry cap in both samples still fails as enqueue-coverage-divergence', () => {
    const missing = rangeKeys(10, SHADOW_DIVERGENCE_MAX + 10);
    const input = twoSamples(
      { shellLive: missing, fleetLive: [], importPresent: missing },
      { shellLive: missing, fleetLive: [], importPresent: missing },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
  });

  it('a shared import divergence beyond the 50-entry cap in both samples still fails as import-divergence', () => {
    const parked = rangeKeys(10, SHADOW_DIVERGENCE_MAX + 11);
    const input = twoSamples(
      { shellLive: parked, fleetLive: parked, importPresent: [] },
      { shellLive: parked, fleetLive: parked, importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'import-divergence' });
  });

  it('a truncated sample beside a single different divergence in the other sample is not persistent and passes', () => {
    const input = twoSamples(
      { shellLive: rangeKeys(10, SHADOW_DIVERGENCE_MAX + 1), fleetLive: [], importPresent: [] },
      { shellLive: [key(999)], fleetLive: [], importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
  });

  it('a divergence hidden beyond the cap in one sample and listed in the other is persistent and fails', () => {
    const first = rangeKeys(10, SHADOW_DIVERGENCE_MAX + 10);
    const input = twoSamples(
      { shellLive: first, fleetLive: [], importPresent: [] },
      { shellLive: [key(10 + SHADOW_DIVERGENCE_MAX)], fleetLive: [], importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
  });

  it('the import dry-run missing a parked key in both samples fails as import-divergence', () => {
    const shellLive = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent: [] },
      { shellLive, fleetLive: [key(1)], importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'import-divergence' });
  });

  it('a chain-base shell key present in both samples fails as chain-base-not-importable', () => {
    const shellLive = [key(1, HEAD, 'chain/a')];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1, HEAD, 'chain/a')], importPresent: [] },
      { shellLive, fleetLive: [key(1, HEAD, 'chain/a')], importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'chain-base-not-importable' });
  });

  it('a chain-base shell key present in only one sample is a snapshot artifact and passes', () => {
    const input = twoSamples(
      { shellLive: [key(1, HEAD, 'chain/a')], fleetLive: [key(1, HEAD, 'chain/a')], importPresent: [] },
      { shellLive: [], fleetLive: [], importPresent: [] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
  });

  it('a gap between the two samples of only 60 seconds is samples-invalid', () => {
    const input = twoSamples({}, { takenAtIso: T_PLUS_60S });
    expect(SHADOW_INTAKE_MIN_GAP_MS).toBe(120_000);
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('either sample marked incomplete is shell-state-incomplete', () => {
    const oneIncomplete = twoSamples({ complete: false });
    expect(evaluateShadowIntake(oneIncomplete)).toMatchObject({ status: 'unknown', reason: 'shell-state-incomplete' });
    const otherIncomplete = twoSamples({}, { complete: false });
    expect(evaluateShadowIntake(otherIncomplete)).toMatchObject({ status: 'unknown', reason: 'shell-state-incomplete' });
  });

  it('either sample with importPresent null is import-unavailable', () => {
    const firstNull = twoSamples({ importPresent: null });
    expect(evaluateShadowIntake(firstNull)).toMatchObject({ status: 'unknown', reason: 'import-unavailable' });
    const secondNull = twoSamples({}, { importPresent: null });
    expect(evaluateShadowIntake(secondNull)).toMatchObject({ status: 'unknown', reason: 'import-unavailable' });
  });

  it('importUnknownLines wins: fail/import-unknown-lines is returned before the B divergence check', () => {
    const shellLive = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent: [], importUnknownLines: 2 },
      { shellLive, fleetLive: [key(1)], importPresent: [], importUnknownLines: 2 },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'import-unknown-lines' });
  });

  it('non-persistent B divergence with unknown lines still fails on the unknown lines', () => {
    const input = twoSamples({ importPresent: [key(1)], importUnknownLines: 1 }, { importPresent: [] });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'import-unknown-lines' });
  });

  it('a wrong primitive (a number where the record is due) is samples-invalid', () => {
    expect(evaluateShadowIntake(7)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('null is samples-invalid', () => {
    expect(evaluateShadowIntake(null)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('undefined is samples-invalid', () => {
    expect(evaluateShadowIntake(undefined)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a string where the samples list is due is samples-invalid', () => {
    expect(evaluateShadowIntake({ samples: 'nope' })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a number where takenAtIso is due is samples-invalid', () => {
    const input = twoSamples({ takenAtIso: 1_000 });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a non-iterable object where the samples list is due is samples-invalid', () => {
    expect(evaluateShadowIntake({ samples: { length: 2 } })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an array hole in the samples list is samples-invalid', () => {
    const sparse: unknown[] = [sample(), sample()];
    delete sparse[1];
    expect(evaluateShadowIntake({ samples: sparse })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an array hole in a key list is samples-invalid', () => {
    const sparse: unknown[] = [key(1)];
    delete sparse[0];
    const input = twoSamples({ shellLive: sparse }, { shellLive: sparse });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an array-like object { length: 2, 0: … } is samples-invalid', () => {
    const arrayLike = { length: 2, 0: sample(), 1: sample() };
    expect(evaluateShadowIntake({ samples: arrayLike })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an enormous sparse length (2**32 - 1) is refused before any traversal', () => {
    const enormous: unknown[] = [];
    Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });
    expect(evaluateShadowIntake({ samples: enormous })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    const input = twoSamples({ shellLive: enormous });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an own symbol key on a key list is samples-invalid (Object.keys used to ignore it)', () => {
    const withSymbol: unknown[] = [key(1)];
    Object.defineProperty(withSymbol, Symbol('extra'), { value: 1, enumerable: true });
    const input = twoSamples({ shellLive: withSymbol });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a non-enumerable extra own key on a key list is samples-invalid (Object.keys used to ignore it)', () => {
    const hidden: unknown[] = [key(1)];
    Object.defineProperty(hidden, 'extra', { value: 1, enumerable: false });
    const input = twoSamples({ shellLive: hidden });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('an accessor element refuses the whole key list before any item reader runs (samples-invalid)', () => {
    let calls = 0;
    const accessorList: unknown[] = [];
    Object.defineProperty(accessorList, 0, {
      enumerable: true,
      get() {
        calls += 1;
        return key(1);
      },
    });
    accessorList.length = 1;
    const input = twoSamples({ shellLive: accessorList as unknown as Record<string, unknown> });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(calls).toBe(0);
  });

  it('a getter nested inside the samples-list stand-in never runs', () => {
    const counter = { calls: 0 };
    const withGetter = withCountingGetter({ length: 2, 0: sample(), 1: sample() }, 'samples', counter);
    expect(evaluateShadowIntake({ samples: withGetter })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(counter.calls).toBe(0);
  });

  it("a getter on the root's own samples property never runs", () => {
    // Luna finding (SH5c): the test above plants its getter inside the value
    // nested at `samples`, never on the root input's own `samples` property.
    // This is the root-level case the file's own "Hostile input" paragraph
    // calls for: `readExactPlainRecord` must read `samples` only through its
    // own property descriptor, never through a plain `value.samples` access
    // that would run an accessor. If the root object's own `samples` key is
    // an accessor rather than a plain data property, the getter must never
    // run and the result must still be `samples-invalid`.
    const counter = { calls: 0 };
    const validSamples = [sample(), sample({ takenAtIso: T10 })];
    const root: Record<string, unknown> = {};
    Object.defineProperty(root, 'samples', {
      enumerable: true,
      get() {
        counter.calls += 1;
        return validSamples;
      },
    });
    expect(evaluateShadowIntake(root)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(counter.calls).toBe(0);
  });

  it('a getter on a sample field never runs', () => {
    const counter = { calls: 0 };
    const first = withCountingGetter(sample(), 'shellLive', counter);
    const input = { samples: [first, sample({ takenAtIso: T10 })] };
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(counter.calls).toBe(0);
  });

  it('a getter on a key field never runs', () => {
    const counter = { calls: 0 };
    const badKey = withCountingGetter({ pullRequest: 1, headOid: HEAD, base: 'main' }, 'pullRequest', counter);
    const input = twoSamples({ shellLive: [badKey] }, { shellLive: [badKey] });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(counter.calls).toBe(0);
  });

  it('a Proxy over a valid input yields exactly the plain-data result with no get trap run', () => {
    const plain = twoSamples({ shellLive: [key(1)], fleetLive: [key(1)], importPresent: [key(1)] });
    let getTraps = 0;
    const proxy = new Proxy(plain, {
      get(_target, property, receiver) {
        getTraps += 1;
        return Reflect.get(_target, property, receiver);
      },
    });
    expect(evaluateShadowIntake(proxy)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
    expect(getTraps).toBe(0);
  });

  it('a Proxy over an invalid input is refused with no get trap run', () => {
    let getTraps = 0;
    const proxy = new Proxy({}, {
      get() {
        getTraps += 1;
        return undefined;
      },
    });
    expect(evaluateShadowIntake(proxy)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(getTraps).toBe(0);
  });

  it('a Proxy over a nested list (shellLive) with a lying length trap never reaches the trap: the result matches the honest array', () => {
    // The earlier Proxy tests cover only the root request object. `boundedList`
    // validates a NESTED list's `length` from its own property descriptor and
    // returns that length alongside the array (never the array alone), and
    // `validateKeys` iterates on that returned length, never `list.length` as
    // a plain property read. So even a nested list whose `get` trap lies
    // about `length` (claiming 0 for a two-element array) is never consulted:
    // a plain `.length` read on it would have, letting the evaluator silently
    // skip both elements and turn a real divergence into a false pass.
    const honestShellLive = [key(1), key(2)];
    let getTraps = 0;
    const lyingShellLive = new Proxy(honestShellLive, {
      get(target, property, receiver) {
        getTraps += 1;
        return property === 'length' ? 0 : Reflect.get(target, property, receiver);
      },
    });
    const honestInput = twoSamples(
      { shellLive: honestShellLive, fleetLive: honestShellLive, importPresent: honestShellLive },
      { shellLive: honestShellLive, fleetLive: honestShellLive, importPresent: honestShellLive },
    );
    const proxiedInput = twoSamples(
      { shellLive: lyingShellLive, fleetLive: honestShellLive, importPresent: honestShellLive },
      { shellLive: lyingShellLive, fleetLive: honestShellLive, importPresent: honestShellLive },
    );
    const honestResult = evaluateShadowIntake(honestInput);
    expect(honestResult).toMatchObject({ status: 'pass', reason: 'intake-equal' });
    expect(evaluateShadowIntake(proxiedInput)).toEqual(honestResult);
    expect(getTraps).toBe(0);
  });

  it('a prototype-polluting __proto__ own key from JSON.parse is refused and never merged', () => {
    const polluted = JSON.parse(`{"samples": ${JSON.stringify([sample(), sample({ takenAtIso: T10 })])}, "__proto__": {"polluted": true}}`);
    expect(evaluateShadowIntake(polluted)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a key with a prototype-polluting own key is refused', () => {
    const badKey = JSON.parse(`{"pullRequest": 1, "headOid": "${HEAD}", "base": "main", "constructor": "x"}`);
    const input = twoSamples({ shellLive: [badKey] }, { shellLive: [badKey] });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a constant-verdict function would fail: a passing input and a failing input give different verdicts', () => {
    const passing = twoSamples(
      { shellLive: [key(1)], fleetLive: [key(1)], importPresent: [key(1)] },
      { shellLive: [key(1)], fleetLive: [key(1)], importPresent: [key(1)] },
    );
    const failing = twoSamples({ shellLive: [key(1)], fleetLive: [] }, { shellLive: [key(1)], fleetLive: [] });
    expect(evaluateShadowIntake(passing)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
    expect(evaluateShadowIntake(failing)).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
    expect(evaluateShadowIntake(passing)).not.toEqual(evaluateShadowIntake(failing));
  });

  it('an identity echo would fail: the result never contains the input', () => {
    const input = twoSamples({ shellLive: [key(1)], fleetLive: [] }, { shellLive: [key(1)], fleetLive: [] });
    const result = evaluateShadowIntake(input);
    expect(result).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
    expect(JSON.stringify(result)).not.toContain('0123456789abcdef');
    expect(JSON.stringify(result)).not.toContain('samples');
  });

  it('an extra sample (three) is samples-invalid', () => {
    const input = { samples: [sample(), sample({ takenAtIso: T10 }), sample()] };
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a single sample is samples-invalid', () => {
    expect(evaluateShadowIntake({ samples: [sample()] })).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a malformed key (missing headOid) is samples-invalid', () => {
    const badKey = { pullRequest: 1, base: 'main' };
    const input = twoSamples({ shellLive: [badKey] }, { shellLive: [badKey] });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a non-main base in importPresent is tolerated shape-wise and compared on its own merit', () => {
    // The key is well-formed ('chain/a' parses as a declared base branch), so
    // it is never rejected as samples-invalid: that is the "tolerated
    // shape-wise" half. But comparison B restricts the shell side to
    // main-based entries only (a chain-base entry can never be imported), so
    // an importPresent entry whose own base is 'chain/a' can never match
    // anything there: it is compared on its own merit (its full identity,
    // base included) rather than silently matched against the shell's
    // same-pullRequest main entry. The divergence is identical in both
    // samples, so it is persistent and fails as import-divergence.
    const shellLive = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent: [key(1, HEAD, 'chain/a')] },
      { shellLive, fleetLive: [key(1)], importPresent: [key(1, HEAD, 'chain/a')] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'fail', reason: 'import-divergence' });
  });

  it('a comparator drop of a secret-shaped-looking (but ordinary) base is unknown/comparator-dropped-items, not a false fail (as before)', () => {
    // compareShadowEnqueueSets's secret-shape scan is unanchored (an
    // openai-style-key shape, no word boundary), so an entirely ordinary
    // chain branch name with a digit that contains that shape as a substring is
    // flagged as secret-shaped and silently dropped by the comparator, even
    // though parseBaseBranch accepts it and this evaluator's own validateKey
    // has already accepted the key built from it as structurally well-formed.
    // Built from two halves, neither of which spells the matched shape on
    // its own line, so this test's own ordinary source text cannot itself
    // read as secret-shaped to a line-based scanner.
    const ordinaryLookingBranchFirstHalf = 'chain/tas';
    const ordinaryLookingBranchSecondHalf = 'k-refactor-the-queue-intake-v2';
    const ordinaryLookingBranch = `${ordinaryLookingBranchFirstHalf}${ordinaryLookingBranchSecondHalf}`;
    const secretShapedKey = key(1, HEAD, ordinaryLookingBranch);
    const shellLive = [key(1)];
    // importPresent carries the well-formed key(1) (so comparison B would
    // otherwise match it exactly) plus the spuriously "secret-shaped" key,
    // which the comparator drops before shellCount/fleetCount are taken.
    // Without the fix, the dropped item surfaces only as a positional
    // invalid-item divergence identical in both samples (same index), which
    // sharedDivergence treats as a persistent import-divergence: a false
    // fail, since nothing about this input is actually wrong.
    const importPresent = [key(1), secretShapedKey];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent },
      { shellLive, fleetLive: [key(1)], importPresent },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'comparator-dropped-items' });
  });

  it('the same import list with no secret-shaped-looking base is unaffected: it still passes as before', () => {
    // The positive-case twin of the test above: with nothing secret-shaped,
    // the comparator's fleetCount/shellCount match the given arrays exactly,
    // the new check never fires, and the result is the same intake-equal
    // pass the evaluator always gave for a fully-matching sample pair.
    const shellLive = [key(1)];
    const importPresent = [key(1)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent },
      { shellLive, fleetLive: [key(1)], importPresent },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'pass', reason: 'intake-equal' });
  });

  it('a comparator drop on comparison A (the live-coverage side) is unknown/comparator-dropped-items, not a false pass (as before)', () => {
    // The A-side twin of the drop-detection test above, which only exercises
    // comparison B (the import-fidelity side, via importPresent). Here the
    // same secret-shaped-looking (but ordinary) base is carried by
    // fleetLive instead, so compareShadowEnqueueSets drops it from
    // comparison A (fleetLive vs shellLive), the live-coverage comparison.
    // Without the A-side comparatorDroppedItems check (the one right before
    // comparison A's divergences are trusted, ahead of the B-side check),
    // the dropped item would leave fleetLive matching shellLive after the
    // comparator's own internal filter, and — with importPresent/shellLive
    // otherwise equal too — the evaluator would wrongly report
    // pass/intake-equal instead of unknown/comparator-dropped-items.
    const ordinaryLookingBranchFirstHalf = 'chain/tas';
    const ordinaryLookingBranchSecondHalf = 'k-refactor-the-live-queue-v2';
    const ordinaryLookingBranch = `${ordinaryLookingBranchFirstHalf}${ordinaryLookingBranchSecondHalf}`;
    const secretShapedKey = key(2, HEAD, ordinaryLookingBranch);
    const shellLive = [key(1)];
    const fleetLive = [key(1), secretShapedKey];
    const importPresent = [key(1)];
    const input = twoSamples({ shellLive, fleetLive, importPresent }, { shellLive, fleetLive, importPresent });
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'comparator-dropped-items' });
  });

  it('a base that only holds ordinary words is compared and gets its own reason, not dropped', () => {
    const base = ['chain/tas', 'k-refactor-the-queue-intake-now'].join('');
    const keys = [key(1), key(2, HEAD, base)];
    const all = { shellLive: keys, fleetLive: keys, importPresent: [key(1)] };
    expect(evaluateShadowIntake(twoSamples(all, all))).toMatchObject({ status: 'fail', reason: 'chain-base-not-importable' });
  });

  it('a sample with extra keys is samples-invalid', () => {
    const extra = { ...sample(), extra: 1 };
    const input = { samples: [extra, sample({ takenAtIso: T10 })] };
    expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
  });

  it('a returned fail verdict is frozen: an attempt to flip it to pass throws and does not corrupt a later unrelated fail call', () => {
    const divergentA = twoSamples({ shellLive: [key(1)], fleetLive: [] }, { shellLive: [key(1)], fleetLive: [] });
    const first = evaluateShadowIntake(divergentA);
    expect(first).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => {
      (first as { status: string }).status = 'pass';
    }).toThrow();

    // This is the test that actually proves the bug is fixed, not just that
    // freezing happened: a second, unrelated call with different inputs
    // that lands on the SAME verdict shape must report its own true result,
    // not a shape corrupted by the mutation attempted on the first call's
    // result above. Before the fix, `enqueue-coverage-divergence` was one
    // shared, unfrozen object reused across every call, so the attempted
    // mutation above would have silently rewritten it and this call would
    // wrongly report 'pass'.
    const divergentB = twoSamples({ shellLive: [key(2)], fleetLive: [] }, { shellLive: [key(2)], fleetLive: [] });
    const second = evaluateShadowIntake(divergentB);
    expect(second).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence' });
  });

  it('carries S8 comparison counts (SH7b fix round 2), and two inputs sharing a status/reason can carry different counts', () => {
    // intake-equal over a single matched key on both sides.
    const small = twoSamples(
      { shellLive: [key(1)], fleetLive: [key(1)], importPresent: [key(1)] },
      { shellLive: [key(1)], fleetLive: [key(1)], importPresent: [key(1)] },
    );
    const smallResult = evaluateShadowIntake(small);
    expect(smallResult).toMatchObject({
      status: 'pass',
      reason: 'intake-equal',
      aFleetCount: 1,
      aShellCount: 1,
      aCompared: 1,
      aDivergences: 0,
      bFleetCount: 1,
      bShellCount: 1,
      bCompared: 1,
      bDivergences: 0,
    });

    // Same status/reason (pass/intake-equal), but three matched keys instead
    // of one: the real bug this fix round closes would make this
    // indistinguishable from `smallResult` in the use case's digest, since
    // both land on the same {status, reason} pair.
    const largeKeys = rangeKeys(1, 3);
    const largeResult = evaluateShadowIntake(
      twoSamples(
        { shellLive: largeKeys, fleetLive: largeKeys, importPresent: largeKeys },
        { shellLive: largeKeys, fleetLive: largeKeys, importPresent: largeKeys },
      ),
    );
    expect(largeResult).toMatchObject({ status: 'pass', reason: 'intake-equal', aCompared: 3, bCompared: 3 });
    expect(largeResult.aCompared).not.toBe(smallResult.aCompared);
    expect(largeResult.bCompared).not.toBe(smallResult.bCompared);

    // enqueue-coverage-divergence over a single persistent missing key.
    const oneDiverging = evaluateShadowIntake(
      twoSamples({ shellLive: [key(1)], fleetLive: [] }, { shellLive: [key(1)], fleetLive: [] }),
    );
    expect(oneDiverging).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence', aDivergences: 1 });

    // Same status/reason as `oneDiverging`, but two persistent missing keys
    // instead of one: again the same digest-blind pair without this fix.
    const twoDiverging = evaluateShadowIntake(
      twoSamples(
        { shellLive: [key(1), key(2)], fleetLive: [] },
        { shellLive: [key(1), key(2)], fleetLive: [] },
      ),
    );
    expect(twoDiverging).toMatchObject({ status: 'fail', reason: 'enqueue-coverage-divergence', aDivergences: 2 });
    expect(twoDiverging.aDivergences).not.toBe(oneDiverging.aDivergences);
  });

  it('a parked pull request that the queue dropped is no coverage difference when both samples name it', () => {
    const shellLive = [key(1), key(2)];
    const importPresent = [key(1), key(2)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({
      status: 'pass',
      reason: 'intake-equal',
      aFleetCount: 1,
      aShellCount: 1,
      aDivergences: 0,
      bShellCount: 2,
    });
  });

  it('a pull request named only in the second sample is no shared difference', () => {
    const gap = { shellLive: [key(1), key(2)], fleetLive: [key(1)], importPresent: [key(1), key(2)] };
    expect(evaluateShadowIntake(twoSamples(gap, { ...gap, parkedAndDropped: [key(2)] }))).toMatchObject({
      status: 'pass',
      reason: 'intake-equal',
      aShellCount: 1,
    });
    // Without the name the same two samples share the difference.
    expect(evaluateShadowIntake(twoSamples(gap, gap))).toMatchObject({
      status: 'fail',
      reason: 'enqueue-coverage-divergence',
      aShellCount: 2,
    });
  });

  it('a duplicated shell entry of a named pull request is still reported as invalid-item', () => {
    const shellLive = [key(1), key(2), key(2)];
    const importPresent = [key(1), key(2)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({
      status: 'fail',
      reason: 'enqueue-coverage-divergence',
      aFleetCount: 1,
      aShellCount: 3,
      aDivergences: 1,
    });
  });

  it('a pull request that is missing and not named still fails', () => {
    const shellLive = [key(1), key(2), key(3)];
    const importPresent = [key(1), key(2), key(3)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({
      status: 'fail',
      reason: 'enqueue-coverage-divergence',
      aDivergences: 1,
    });
  });

  it('a named pull request that is still live in the queue stays in the comparison', () => {
    const shellLive = [key(1), key(2)];
    const importPresent = [key(1), key(2)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1), key(2)], importPresent, parkedAndDropped: [key(2)] },
      { shellLive, fleetLive: [key(1), key(2)], importPresent, parkedAndDropped: [key(2)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({
      status: 'pass',
      reason: 'intake-equal',
      aFleetCount: 2,
      aShellCount: 2,
      aCompared: 2,
    });
  });

  it('a named pull request with another head is not left out', () => {
    const otherHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const shellLive = [key(1), key(2)];
    const importPresent = [key(1), key(2)];
    const input = twoSamples(
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2, otherHead)] },
      { shellLive, fleetLive: [key(1)], importPresent, parkedAndDropped: [key(2, otherHead)] },
    );
    expect(evaluateShadowIntake(input)).toMatchObject({
      status: 'fail',
      reason: 'enqueue-coverage-divergence',
    });
  });

  it('a named pull request with another base is not left out', () => {
    const shellLive = [key(1), key(2)];
    const importPresent = [key(1), key(2)];
    const base = { shellLive, fleetLive: [key(1)], importPresent };
    const otherBase = twoSamples(
      { ...base, parkedAndDropped: [key(2, HEAD, 'chain/other')] },
      { ...base, parkedAndDropped: [key(2, HEAD, 'chain/other')] },
    );
    expect(evaluateShadowIntake(otherBase)).toMatchObject({
      status: 'fail',
      reason: 'enqueue-coverage-divergence',
      aShellCount: 2,
    });
    const sameBase = twoSamples(
      { ...base, parkedAndDropped: [key(2, HEAD, 'main')] },
      { ...base, parkedAndDropped: [key(2, HEAD, 'main')] },
    );
    expect(evaluateShadowIntake(sameBase)).toMatchObject({
      status: 'pass',
      reason: 'intake-equal',
      aShellCount: 1,
    });
  });

  it('refuses a malformed list and a getter for it', () => {
    const shellLive = [key(1), key(2)];
    const importPresent = [key(1), key(2)];
    const base = { shellLive, fleetLive: [key(1)], importPresent };

    // The same samples pass with a valid list, up to the cap: only the list is refused below.
    for (const parkedAndDropped of [[key(2)], rangeKeys(1, SHADOW_INTAKE_MAX_KEYS)]) {
      expect(evaluateShadowIntake(twoSamples(
        { ...base, parkedAndDropped },
        { ...base, parkedAndDropped },
      ))).toMatchObject({ status: 'pass', reason: 'intake-equal' });
    }

    const malformed: unknown[] = [
      null,
      undefined,
      { pullRequest: 2, headOid: HEAD, base: 'main' },
      'nope',
      { length: 1, 0: key(2) },
      [null],
      (() => {
        const hole: unknown[] = [key(2)];
        delete hole[0];
        return hole;
      })(),
      [{ ...key(2), extra: 1 }],
      rangeKeys(1, SHADOW_INTAKE_MAX_KEYS + 1),
    ];

    for (const parkedAndDropped of malformed) {
      const input = twoSamples(
        { ...base, parkedAndDropped },
        { ...base, parkedAndDropped },
      );
      expect(evaluateShadowIntake(input)).toMatchObject({ status: 'unknown', reason: 'samples-invalid' });
    }

    const counter = { calls: 0 };
    const first = withCountingGetter(sample({ ...base, takenAtIso: T0 }), 'parkedAndDropped', counter);
    const second = sample({ ...base, takenAtIso: T10, parkedAndDropped: [key(2)] });
    expect(evaluateShadowIntake({ samples: [first, second] })).toMatchObject({
      status: 'unknown',
      reason: 'samples-invalid',
    });
    expect(counter.calls).toBe(0);
  });
});
