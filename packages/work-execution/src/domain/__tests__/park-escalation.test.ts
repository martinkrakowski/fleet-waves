import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { LANE_RUN_PARK_REASONS } from '../lane-run-records.js';
import {
  PARK_ESCALATION_HISTORY_MAX,
  PARK_ESCALATION_MODES,
  PARK_ESCALATION_STAY_REASONS,
  SEAT_ESCALATION_ELIGIBLE_REASONS,
  SEAT_ESCALATION_MODE,
  SEAT_ESCALATION_STAY_REASONS,
  decideParkEscalation,
  decideSeatEscalation,
} from '../park-escalation.js';
import { PARK_FINDINGS_MAX_COUNT } from '../park-findings-view.js';

const PARKED_FIX = {
  reason: 'fix-no-progress',
  qualifier: null,
  parkedFrom: 'collecting',
  questionId: null,
};

const DIRTY = { trackedFilesChanged: 3 };

const STAY_PARKED_MALFORMED_PARKED = { kind: 'stay-parked', reason: 'malformed-parked-record' } as const;

function historyEntry(): Record<string, unknown> {
  return { entryId: 'e1', kind: 'result', reasonCode: 'gate-failed' };
}

describe('decideParkEscalation', () => {
  it('escalates with commit-pending for a fix-no-progress park, clean history, and a dirty worktree', () => {
    expect(decideParkEscalation(PARKED_FIX, [historyEntry(), { mode: 'other' }], DIRTY)).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
    expect(decideParkEscalation(PARKED_FIX, [], DIRTY)).toEqual({ kind: 'escalate', mode: 'commit-pending' });
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 1 })).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
  });

  it('exposes the closed mode and stay-reason sets and the history cap', () => {
    expect(PARK_ESCALATION_MODES).toEqual(['commit-pending']);
    expect(PARK_ESCALATION_STAY_REASONS).toEqual([
      'malformed-parked-record',
      'malformed-history',
      'history-too-long',
      'missing-dirty-worktree-fact',
      'malformed-dirty-worktree-fact',
      'worktree-clean',
      'head-advanced',
      'park-reason-not-escalatable',
      'already-escalated',
    ]);
    expect(PARK_ESCALATION_HISTORY_MAX).toBe(256);
  });

  it('returns malformed-parked-record for null, primitives, non-plain objects, throwing getters, and invalid findings', () => {
    const malformed = { kind: 'stay-parked', reason: 'malformed-parked-record' };
    for (const hostile of [
      null,
      undefined,
      7,
      'parked',
      true,
      [],
      [PARKED_FIX],
      new Date(),
      Object.create(null),
      {},
      // missing required keys
      { reason: 'fix-no-progress', qualifier: null, parkedFrom: 'collecting' },
      // extra keys
      { ...PARKED_FIX, extra: 1 },
      // invalid reason
      { ...PARKED_FIX, reason: 'XYZZY' },
      { ...PARKED_FIX, reason: 7 },
    ]) {
      expect(decideParkEscalation(hostile, [], DIRTY)).toEqual(malformed);
    }

    // A throwing enumerable getter is never invoked: the copied value is undefined,
    // which then fails the key/value validation as a typed refusal.
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'reason', { enumerable: true, get() { throw new Error('boom'); } });
    expect(decideParkEscalation(throwing, [], DIRTY)).toEqual(malformed);

    // malformed findings: not an array, too long, array-like, sparse with holes, non-plain elements
    const finding = { findingId: 'f1', severity: 'minor', summary: 's', filePath: null, line: null };
    const sparseFindings: unknown[] = [finding, finding];
    delete sparseFindings[1];
    for (const findings of [
      7,
      'findings',
      { length: 1, 0: finding },
      new Array(PARK_FINDINGS_MAX_COUNT + 1).fill(finding),
      sparseFindings,
      [null],
      [7],
    ]) {
      expect(decideParkEscalation({ ...PARKED_FIX, findings }, [], DIRTY)).toEqual(malformed);
    }
    // absent, null, and a full valid list are accepted shapes
    expect(decideParkEscalation({ ...PARKED_FIX, findings: undefined }, [], DIRTY)).toEqual({ kind: 'escalate', mode: 'commit-pending' });
    expect(decideParkEscalation({ ...PARKED_FIX, findings: null }, [], DIRTY)).toEqual({ kind: 'escalate', mode: 'commit-pending' });
    expect(
      decideParkEscalation({ ...PARKED_FIX, findings: [finding, finding, finding, finding, finding] }, [], DIRTY),
    ).toEqual({ kind: 'escalate', mode: 'commit-pending' });
  });

  it('refuses a findings array whose element is a counter getter without ever running it', () => {
    let reads = 0;
    const findings: unknown[] = [
      { findingId: 'f1', severity: 'minor', summary: 's', filePath: null, line: null },
    ];
    Object.defineProperty(findings, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return { findingId: `f${reads}`, severity: 'minor', summary: 's', filePath: null, line: null };
      },
    });
    expect(decideParkEscalation({ ...PARKED_FIX, findings }, [], DIRTY)).toEqual(STAY_PARKED_MALFORMED_PARKED);
    expect(reads).toBe(0);
  });

  it('refuses a history array whose element is a counter getter without ever running it', () => {
    let reads = 0;
    const history: unknown[] = [];
    Object.defineProperty(history, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return { entryId: `e${reads}`, kind: 'result', reasonCode: 'gate-failed' };
      },
    });
    expect(decideParkEscalation(PARKED_FIX, history, DIRTY)).toEqual({ kind: 'stay-parked', reason: 'malformed-history' });
    expect(reads).toBe(0);
  });

  it('returns park-reason-not-escalatable for non-fix-no-progress park reasons', () => {
    for (const reason of [
      'one-way-door', 'seat-plan-exhausted', 'blocker-after-round-2', 'ambiguous', 'artifacts-unsealed',
      'cost-ceiling', 'ci-failed-no-rounds', 'branch-behind', 'review-seat-unavailable', 'halted',
      'stop-unconfirmed', 'stop-refused', 'acceptance-rejected', 'step-refused', 'owner-merge',
    ] as const) {
      const parked = { ...PARKED_FIX, reason };
      expect(decideParkEscalation(parked, [], DIRTY)).toEqual({ kind: 'stay-parked', reason: 'park-reason-not-escalatable' });
    }
  });

  it('returns malformed-history for non-arrays, array-likes, array holes, and hostile elements', () => {
    const malformed = { kind: 'stay-parked', reason: 'malformed-history' };
    const sparseHistory: unknown[] = [historyEntry(), historyEntry()];
    delete sparseHistory[1];
    for (const history of [
      null,
      undefined,
      7,
      'history',
      true,
      {},
      // array-like, not an array
      { length: 1, 0: historyEntry() },
      // sparse arrays with holes
      new Array(2),
      sparseHistory,
      // hostile elements
      [null],
      [7],
      ['entry'],
      [[]],
    ]) {
      expect(decideParkEscalation(PARKED_FIX, history, DIRTY)).toEqual(malformed);
    }

    // An own enumerable `__proto__` key on an element is refused and Object.prototype stays unpolluted.
    const protoKeyEntry: Record<string, unknown> = { reasonCode: 'gate-failed' };
    Object.defineProperty(protoKeyEntry, '__proto__', { enumerable: true, value: { polluted: true } });
    expect(decideParkEscalation(PARKED_FIX, [protoKeyEntry], DIRTY)).toEqual(malformed);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // A throwing getter on a history entry's own key is refused, never thrown.
    const throwingEntry: Record<string, unknown> = {};
    Object.defineProperty(throwingEntry, 'reasonCode', { enumerable: true, get() { throw new Error('boom'); } });
    expect(decideParkEscalation(PARKED_FIX, [throwingEntry], DIRTY)).toEqual(malformed);

    // A Proxy with a non-plain prototype on an element is refused by the domain reader via the one
    // unavoidable getPrototypeOf trap; a later slice claims the trap-free check (PX1).
    const traps: string[] = [];
    const hostileElement = new Proxy(historyEntry(), {
      getPrototypeOf() { traps.push('getPrototypeOf'); return Array.prototype; },
      get(t, k) { traps.push('get'); return Reflect.get(t, k); },
    });
    expect(decideParkEscalation(PARKED_FIX, [hostileElement], DIRTY)).toEqual(malformed);
    expect(traps).toEqual(['getPrototypeOf']);
  });

  it('returns malformed-parked-record when a throwing history Proxy is caught by the outer guard', () => {
    // A Proxy whose trap throws inside the history scan is caught: a typed
    // refusal on the outer catch, never a throw. The length read is what
    // throws; the decision does not escape as an exception.
    const throwingProxy = new Proxy([historyEntry()], {
      get() { throw new Error('boom'); },
    });
    expect(decideParkEscalation(PARKED_FIX, throwingProxy, DIRTY)).toEqual(STAY_PARKED_MALFORMED_PARKED);
  });

  it('returns malformed-parked-record for an unknown park class', () => {
    // A present class that is not in LANE_RUN_PARK_CLASSES is malformed, whether
    // it is an unknown string, a wrong primitive, or null. Absent class stays
    // the pre-PT1a shape and is covered by the escalate test.
    for (const parkClass of ['XYZZY', 7, null]) {
      expect(decideParkEscalation({ ...PARKED_FIX, class: parkClass }, [], DIRTY)).toEqual(STAY_PARKED_MALFORMED_PARKED);
    }
    // A declared class is not a refusal: the same park still escalates. This
    // fails a constant `malformed-parked-record` implementation.
    expect(decideParkEscalation({ ...PARKED_FIX, class: 'other' }, [], DIRTY)).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
  });

  it('returns malformed-history for a subclassed array, a symbol key, a non-enumerable index, an extra named key and an own __proto__ key', () => {
    const malformed = { kind: 'stay-parked', reason: 'malformed-history' };

    // A subclass is an array whose prototype is not Array.prototype. The old
    // index loop accepted it; `readBoundedDenseArray` refuses it.
    class HostileHistory extends Array {}
    const subclassed = new HostileHistory(1);
    subclassed[0] = historyEntry();

    const symbolKeyed = [historyEntry()];
    Object.defineProperty(symbolKeyed, Symbol('extra'), { value: 1, enumerable: false });

    const hiddenIndex = [historyEntry()];
    Object.defineProperty(hiddenIndex, 0, {
      value: historyEntry(),
      enumerable: false,
      writable: true,
      configurable: true,
    });

    const paddedIndex = [historyEntry()];
    Object.defineProperty(paddedIndex, '01', {
      value: historyEntry(),
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const protoKey = [historyEntry()];
    Object.defineProperty(protoKey, '__proto__', { enumerable: true, value: { polluted: true } });

    for (const history of [subclassed, symbolKeyed, hiddenIndex, paddedIndex, protoKey]) {
      expect(decideParkEscalation(PARKED_FIX, history, DIRTY)).toEqual(malformed);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('returns history-too-long without scanning past the cap when history exceeds PARK_ESCALATION_HISTORY_MAX', () => {
    let reads = 0;
    const counting = new Proxy(
      Array.from({ length: PARK_ESCALATION_HISTORY_MAX + 1 }, historyEntry),
      {
        get(t, k) {
          reads += 1;
          return Reflect.get(t, k);
        },
      },
    );
    expect(decideParkEscalation(PARKED_FIX, counting, DIRTY)).toEqual({ kind: 'stay-parked', reason: 'history-too-long' });
    // Only the length read happened; no element was scanned.
    expect(reads).toBe(1);

    // The enormous non-array shape is refused for its shape, also without a scan.
    expect(decideParkEscalation(PARKED_FIX, { length: 1_000_000 }, DIRTY)).toEqual({ kind: 'stay-parked', reason: 'malformed-history' });
    expect(decideParkEscalation(PARKED_FIX, Array.from({ length: 1_000_000 }, historyEntry), DIRTY)).toEqual({
      kind: 'stay-parked',
      reason: 'history-too-long',
    });
  });

  it('returns already-escalated when commit-pending has already run once', () => {
    const byResult = { entryId: 'e1', kind: 'result', reasonCode: 'park-escalated', detail: 'commit-pending' };
    const byMode = { entryId: 'e2', kind: 'result', mode: 'commit-pending' };
    for (const history of [[byResult], [historyEntry(), byMode], [byMode], [historyEntry(), byResult]]) {
      expect(decideParkEscalation(PARKED_FIX, history, DIRTY)).toEqual({ kind: 'stay-parked', reason: 'already-escalated' });
    }
    // A malformed entry AFTER the escalation marker is validated first:
    // malformed-history wins, the scan never returns already-escalated on a
    // marker while skipping later entries.
    expect(decideParkEscalation(PARKED_FIX, [{ mode: 'commit-pending' }, Object.create(null)], DIRTY)).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-history',
    });

    // Any park-escalated fact is final, whatever its detail (R7a: a seat escalation counts too).
    expect(decideParkEscalation(PARKED_FIX, [{ reasonCode: 'park-escalated', detail: 'other' }], DIRTY)).toEqual({
      kind: 'stay-parked',
      reason: 'already-escalated',
    });
    // A detail alone, under another reason code, is not an escalation marker.
    expect(decideParkEscalation(PARKED_FIX, [{ reasonCode: 'gate-failed', detail: 'commit-pending' }], DIRTY)).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
  });

  it('returns missing-dirty-worktree-fact when dirtyWorktree is absent or null', () => {
    const expected = { kind: 'stay-parked', reason: 'missing-dirty-worktree-fact' };
    expect(decideParkEscalation(PARKED_FIX, [])).toEqual(expected);
    expect(decideParkEscalation(PARKED_FIX, [], undefined)).toEqual(expected);
    expect(decideParkEscalation(PARKED_FIX, [], null)).toEqual(expected);
  });

  it('returns malformed-dirty-worktree-fact for wrong primitive types, negative/non-integer counts, and hostile objects', () => {
    const malformed = { kind: 'stay-parked', reason: 'malformed-dirty-worktree-fact' };
    for (const trackedFilesChanged of ['1', 'true', true, null, NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged })).toEqual(malformed);
    }
    // wrong keys: missing, extra, non-plain, array
    for (const fact of [{}, { trackedFilesChanged: 1, extra: 2 }, { other: 1 }, 7, 'fact', [], [1]]) {
      expect(decideParkEscalation(PARKED_FIX, [], fact)).toEqual(malformed);
    }
    // The optional `headAdvanced` key must be a boolean when present. An own
    // `headAdvanced: undefined` (explicit or copied from a getter) is a present
    // key, never "absent": it must be refused as malformed.
    for (const headAdvanced of ['true', 1, null, 0, undefined]) {
      expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 1, headAdvanced })).toEqual(malformed);
    }

    // An enumerable getter on `headAdvanced` is never invoked: the shared
    // reader copies its value as `undefined`, and the own-key presence test
    // (`Object.hasOwn`) then refuses the copied `undefined` as malformed.
    const getterHead: Record<string, unknown> = { trackedFilesChanged: 1 };
    let getterRan = false;
    Object.defineProperty(getterHead, 'headAdvanced', { enumerable: true, get() { getterRan = true; return true; } });
    expect(decideParkEscalation(PARKED_FIX, [], getterHead)).toEqual(malformed);
    expect(getterRan).toBe(false);

    // Even on a clean worktree an own `undefined` headAdvanced is malformed,
    // never read as absent (which would report worktree-clean).
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 0, headAdvanced: undefined })).toEqual(malformed);

    // A throwing enumerable getter is never invoked: the copied value is undefined, refused as malformed.
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'trackedFilesChanged', { enumerable: true, get() { throw new Error('boom'); } });
    expect(decideParkEscalation(PARKED_FIX, [], throwing)).toEqual(malformed);

    // A prototype-polluting own `__proto__` key is refused and Object.prototype stays unpolluted.
    const parsed = JSON.parse('{"__proto__": {"polluted": true}, "trackedFilesChanged": 1}') as Record<string, unknown>;
    expect(decideParkEscalation(PARKED_FIX, [], parsed)).toEqual(malformed);
    const defined: Record<string, unknown> = {};
    Object.defineProperty(defined, '__proto__', { enumerable: true, value: { polluted: true } });
    Object.defineProperty(defined, 'trackedFilesChanged', { enumerable: true, value: 1 });
    expect(decideParkEscalation(PARKED_FIX, [], defined)).toEqual(malformed);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // A Proxy with a non-plain prototype is refused via the shared reader.
    const traps: string[] = [];
    expect(
      decideParkEscalation(PARKED_FIX, [], new Proxy({ trackedFilesChanged: 1 }, {
        getPrototypeOf() { traps.push('getPrototypeOf'); return Array.prototype; },
        get(t, k) { traps.push('get'); return Reflect.get(t, k); },
      })),
    ).toEqual(malformed);
    expect(traps).toEqual(['getPrototypeOf']);
  });

  it('returns worktree-clean when trackedFilesChanged is zero', () => {
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 0 })).toEqual({ kind: 'stay-parked', reason: 'worktree-clean' });
    // Absent headAdvanced stays unknown: the clean worktree is still worktree-clean.
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 0, headAdvanced: false })).toEqual({
      kind: 'stay-parked',
      reason: 'worktree-clean',
    });
  });

  it('returns head-advanced when the worktree is clean but the HEAD advanced past the recorded head commit', () => {
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 0, headAdvanced: true })).toEqual({
      kind: 'stay-parked',
      reason: 'head-advanced',
    });
    // A dirty worktree is still an escalation regardless of the head fact.
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 3, headAdvanced: true })).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
    expect(decideParkEscalation(PARKED_FIX, [], { trackedFilesChanged: 3, headAdvanced: false })).toEqual({
      kind: 'escalate',
      mode: 'commit-pending',
    });
  });

  it('refuses a hostile parked Proxy with a non-plain prototype via the one getPrototypeOf trap, without throwing', () => {
    const traps: string[] = [];
    const handler: ProxyHandler<Record<string, unknown>> = {
      getPrototypeOf() { traps.push('getPrototypeOf'); return Array.prototype; },
      ownKeys(t) { traps.push('ownKeys'); return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, k) { traps.push('gopd'); return Reflect.getOwnPropertyDescriptor(t, k); },
      get(t, k) { traps.push('get'); return Reflect.get(t, k); },
    };
    expect(decideParkEscalation(new Proxy({ ...PARKED_FIX } as Record<string, unknown>, handler), [], DIRTY)).toEqual({
      kind: 'stay-parked',
      reason: 'malformed-parked-record',
    });
    expect(traps).toEqual(['getPrototypeOf']);

    // A Proxy whose trap throws is caught: a typed refusal, never a throw.
    expect(
      decideParkEscalation(new Proxy({ ...PARKED_FIX } as Record<string, unknown>, {
        getPrototypeOf() { throw new Error('boom'); },
      }), [], DIRTY),
    ).toEqual({ kind: 'stay-parked', reason: 'malformed-parked-record' });
  });
});

const isProxy = (value: unknown): boolean => types.isProxy(value);

const FINDING = { findingId: 'f1', severity: 'major', summary: 'The gate fails on the retry path', filePath: 'src/a.ts', line: 12 };

function parkedWith(reason: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...PARKED_FIX, reason, ...extra };
}

function seatInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    parked: parkedWith('blocker-after-round-2'),
    history: [],
    round: 2,
    escalationSeat: 'seat-b',
    reviewerModel: 'model-a',
    ...overrides,
  };
}

const ESCALATE_SEAT_B = {
  kind: 'escalate',
  mode: 'escalation-seat',
  seat: 'seat-b',
  freshSession: true,
  findings: [],
} as const;

function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function stay(reason: string): { kind: 'stay-parked'; reason: string } {
  return { kind: 'stay-parked', reason };
}

describe('decideSeatEscalation', () => {
  it('exposes the closed seat modes and stay reasons and leaves the CE1 sets untouched', () => {
    expect(SEAT_ESCALATION_MODE).toBe('escalation-seat');
    expect(SEAT_ESCALATION_ELIGIBLE_REASONS).toEqual(['blocker-after-round-2', 'fix-no-progress', 'seat-plan-exhausted', 'fix-seats-exhausted']);
    expect(SEAT_ESCALATION_STAY_REASONS).toEqual([
      'malformed-parked-record',
      'malformed-history',
      'history-too-long',
      'park-reason-not-escalatable',
      'already-escalated',
      'escalation-seat-equals-reviewer',
      'escalation-cost-cap',
      'gate-file-not-owned',
    ]);
    expect(PARK_ESCALATION_MODES).toEqual(['commit-pending']);
    expect(PARK_ESCALATION_STAY_REASONS).not.toContain('escalation-seat-equals-reviewer');
  });

  it('escalates each eligible reason at round 2 to a fresh session of the trimmed seat with bounded findings', () => {
    for (const reason of SEAT_ESCALATION_ELIGIBLE_REASONS) {
      expect(decideSeatEscalation(seatInput({ parked: parkedWith(reason) }), isProxy)).toEqual(ESCALATE_SEAT_B);
    }

    // Five valid findings are all carried; the seat id is trimmed; a later round still escalates.
    const five = Array.from({ length: PARK_FINDINGS_MAX_COUNT }, (_, i) => ({ ...FINDING, findingId: `f${i + 1}` }));
    const full = decideSeatEscalation(
      seatInput({ parked: parkedWith('blocker-after-round-2', { findings: five }), escalationSeat: '  seat-b  ', round: 3 }),
      isProxy,
    );
    expect(full).toEqual({ ...ESCALATE_SEAT_B, findings: five });
    expect(full.kind === 'escalate' && Object.isFrozen(full.findings)).toBe(true);

    // The findings are the bounded view: a secret-shaped summary drops its finding, a messy summary is cleaned.
    const secret = ['ghp', 'a'.repeat(24)].join('_');
    const bounded = decideSeatEscalation(
      seatInput({
        parked: parkedWith('blocker-after-round-2', {
          findings: [
            { ...FINDING, findingId: 'keep', summary: '  spaced\n\tout  ' },
            { ...FINDING, findingId: 'drop', summary: `token ${secret}` },
          ],
        }),
      }),
      isProxy,
    );
    expect(bounded).toEqual({
      ...ESCALATE_SEAT_B,
      findings: [{ findingId: 'keep', severity: 'major', summary: 'spaced out', filePath: 'src/a.ts', line: 12 }],
    });

    // reviewerModel absent or null does not block; null findings read as none.
    expect(decideSeatEscalation(seatInput({ reviewerModel: null, parked: parkedWith('fix-no-progress', { findings: null }) }), isProxy)).toEqual(ESCALATE_SEAT_B);
    const withoutReviewer = without(seatInput(), 'reviewerModel');
    expect(decideSeatEscalation(withoutReviewer, isProxy)).toEqual(ESCALATE_SEAT_B);
  });

  it('stays parked with feature-off parity when escalationSeat is absent or null', () => {
    const absent = without(seatInput(), 'escalationSeat');
    for (const reason of LANE_RUN_PARK_REASONS) {
      const parked = parkedWith(reason);
      expect(decideSeatEscalation({ ...absent, parked }, isProxy)).toEqual(stay('park-reason-not-escalatable'));
      expect(decideSeatEscalation(seatInput({ parked, escalationSeat: null }), isProxy)).toEqual(stay('park-reason-not-escalatable'));
    }
    // The same inputs with a seat configured do escalate, so the stay above is the feature switch.
    expect(decideSeatEscalation(seatInput(), isProxy)).toEqual(ESCALATE_SEAT_B);
    // An own key set to undefined is not "absent": the snapshot refuses it as a typed malformed record.
    expect(decideSeatEscalation(seatInput({ escalationSeat: undefined }), isProxy)).toEqual(stay('malformed-parked-record'));
  });

  it('keeps one-way-door and non-escalatable reasons parked even when escalationSeat is configured', () => {
    const eligible: readonly string[] = SEAT_ESCALATION_ELIGIBLE_REASONS;
    expect(LANE_RUN_PARK_REASONS).toContain('one-way-door');
    for (const reason of LANE_RUN_PARK_REASONS) {
      const decision = decideSeatEscalation(seatInput({ parked: parkedWith(reason) }), isProxy);
      if (eligible.includes(reason)) {
        expect(decision).toEqual(ESCALATE_SEAT_B);
      } else {
        expect(decision).toEqual(stay('park-reason-not-escalatable'));
      }
    }
    expect(decideSeatEscalation(seatInput({ parked: parkedWith('one-way-door') }), isProxy)).toEqual(stay('park-reason-not-escalatable'));
  });

  it('stays parked when round is below 2', () => {
    for (const round of [0, 1]) {
      expect(decideSeatEscalation(seatInput({ round }), isProxy)).toEqual(stay('park-reason-not-escalatable'));
    }
    expect(decideSeatEscalation(seatInput({ round: 2 }), isProxy)).toEqual(ESCALATE_SEAT_B);
    // A round that is not a non-negative safe integer is malformed, never read as a number of rounds.
    for (const round of [-1, 1.5, '2', null, true, Number.MAX_SAFE_INTEGER + 1]) {
      expect(decideSeatEscalation(seatInput({ round }), isProxy)).toEqual(stay('malformed-parked-record'));
    }
    const absentRound = without(seatInput(), 'round');
    expect(decideSeatEscalation(absentRound, isProxy)).toEqual(stay('malformed-parked-record'));
  });

  it('returns already-escalated symmetrically for any park-escalated fact in history', () => {
    const facts: Record<string, unknown>[] = [
      { reasonCode: 'park-escalated' },
      { reasonCode: 'park-escalated', detail: 'commit-pending' },
      { reasonCode: 'park-escalated', detail: 'escalation-seat' },
      { reasonCode: 'park-escalated', detail: 'other' },
      { reasonCode: 'park-escalated', mode: 'escalation-seat' },
      { reasonCode: 'park-escalated', mode: 'commit-pending' },
      { reasonCode: 'park-escalated', mode: 'something-else', detail: 'x' },
      { mode: 'escalation-seat' },
      { mode: 'commit-pending' },
    ];
    for (const fact of facts) {
      for (const history of [[fact], [historyEntry(), fact], [fact, historyEntry()]]) {
        expect(decideSeatEscalation(seatInput({ history }), isProxy)).toEqual(stay('already-escalated'));
        expect(decideParkEscalation(PARKED_FIX, history, DIRTY)).toEqual(stay('already-escalated'));
      }
    }
    // Entries that are not an escalation do not stop either decision.
    const clean = [historyEntry(), { mode: 'other' }, { reasonCode: 'gate-failed', detail: 'commit-pending' }];
    expect(decideSeatEscalation(seatInput({ history: clean }), isProxy)).toEqual(ESCALATE_SEAT_B);
    expect(decideParkEscalation(PARKED_FIX, clean, DIRTY)).toEqual({ kind: 'escalate', mode: 'commit-pending' });
    // A malformed entry behind a marker still wins: every entry is validated first.
    expect(decideSeatEscalation(seatInput({ history: [{ mode: 'escalation-seat' }, {}] }), isProxy)).toEqual(stay('malformed-history'));
  });

  it('accepts a history of exactly PARK_ESCALATION_HISTORY_MAX entries and refuses one more as history-too-long', () => {
    const at = Array.from({ length: PARK_ESCALATION_HISTORY_MAX }, historyEntry);
    expect(decideSeatEscalation(seatInput({ history: at }), isProxy)).toEqual(ESCALATE_SEAT_B);
    expect(decideSeatEscalation(seatInput({ history: [...at, historyEntry()] }), isProxy)).toEqual(stay('history-too-long'));
    // A marker in the last allowed slot is still found.
    expect(decideSeatEscalation(seatInput({ history: [...at.slice(1), { mode: 'escalation-seat' }] }), isProxy)).toEqual(stay('already-escalated'));
    // An enormous dense array is refused on its length alone.
    expect(decideSeatEscalation(seatInput({ history: new Array(1_000_000).fill(1) }), isProxy)).toEqual(stay('history-too-long'));
  });

  it('accepts 256 realistic full-size journal entries (16+ keys including carry) and refuses 257 as history-too-long', () => {
    const runId = 'run-01JB0000000000000000000000';
    const realisticEntry = (index: number): Record<string, unknown> => ({
      entryId: `01JB${String(index).padStart(22, '0')}`,
      version: 1,
      kind: 'result',
      key: `${runId}/r2/fix@${String(index).padStart(12, '0')}`,
      runId,
      recordedAtIso: '2026-10-27T10:00:00.000Z',
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'refused',
      reasonCode: 'gate-failed',
      detail: null,
      grantId: null,
      state: 'fixing',
      attemptId: 'attempt-example-1',
      carry: Object.fromEntries(Array.from({ length: 16 }, (_, k) => [`field${k}`, `value-${index}-${k}`])),
    });
    const full = Array.from({ length: PARK_ESCALATION_HISTORY_MAX }, (_, index) => realisticEntry(index));
    // Every entry is well-formed, so a rejection can only come from the cost bounds.
    expect(decideSeatEscalation(seatInput({ history: full }), isProxy)).toEqual(ESCALATE_SEAT_B);
    expect(decideSeatEscalation(seatInput({ history: [...full, realisticEntry(PARK_ESCALATION_HISTORY_MAX)] }), isProxy)).toEqual(
      stay('history-too-long'),
    );
  });

  it('refuses with escalation-seat-equals-reviewer when escalationSeat matches reviewerModel', () => {
    for (const [escalationSeat, reviewerModel] of [
      ['model-a', 'model-a'],
      ['  model-a ', 'model-a'],
      ['model-a', ' model-a\n'],
      ['Model-A', 'model-a'],
    ]) {
      expect(decideSeatEscalation(seatInput({ escalationSeat, reviewerModel }), isProxy)).toEqual(stay('escalation-seat-equals-reviewer'));
    }
    expect(decideSeatEscalation(seatInput({ escalationSeat: 'model-b', reviewerModel: 'model-a' }), isProxy)).toEqual({
      ...ESCALATE_SEAT_B,
      seat: 'model-b',
    });
    // A configured seat that is not a non-empty string, or a reviewerModel that is not a string, is malformed.
    for (const escalationSeat of [7, true, '', '   ', [], {}]) {
      expect(decideSeatEscalation(seatInput({ escalationSeat }), isProxy)).toEqual(stay('malformed-parked-record'));
    }
    for (const reviewerModel of [7, true, [], {}]) {
      expect(decideSeatEscalation(seatInput({ reviewerModel }), isProxy)).toEqual(stay('malformed-parked-record'));
    }
  });

  it('stays parked at or over the escalation cost cap', () => {
    const parked = parkedWith('blocker-after-round-2', { parkedFrom: 'gating' });
    for (const costUsd of [10, 10.01]) {
      expect(
        decideSeatEscalation(
          seatInput({ parked, costUsd, costCapUsd: 10, gateFileOwned: true }),
          isProxy,
        ),
      ).toEqual(stay('escalation-cost-cap'));
    }
  });

  it('stays parked when the run cost is unknown and a cap is set', () => {
    const parked = parkedWith('blocker-after-round-2', { parkedFrom: 'gating' });
    const capped = seatInput({ parked, costCapUsd: 10, gateFileOwned: true });
    for (const costUsd of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, '10']) {
      expect(decideSeatEscalation({ ...capped, costUsd }, isProxy)).toEqual(stay('escalation-cost-cap'));
    }
    expect(decideSeatEscalation(without(capped, 'costUsd'), isProxy)).toEqual(stay('escalation-cost-cap'));
  });

  it('escalates as before when no cost cap input is given', () => {
    expect(decideSeatEscalation(seatInput(), isProxy)).toEqual(ESCALATE_SEAT_B);
  });

  it('escalates a gating park under a cap only when the failing gate file is owned', () => {
    const parked = parkedWith('blocker-after-round-2', { parkedFrom: 'gating' });
    const capped = seatInput({ parked, costUsd: 1, costCapUsd: 10 });
    expect(decideSeatEscalation({ ...capped, gateFileOwned: true }, isProxy)).toEqual(ESCALATE_SEAT_B);
    for (const gateFileOwned of [false, null]) {
      expect(decideSeatEscalation({ ...capped, gateFileOwned }, isProxy)).toEqual(stay('gate-file-not-owned'));
    }
    expect(decideSeatEscalation(capped, isProxy)).toEqual(stay('gate-file-not-owned'));
  });

  it('escalates fix-no-progress, seat-plan-exhausted and fix-seats-exhausted parks without gate ownership', () => {
    for (const reason of ['fix-no-progress', 'seat-plan-exhausted', 'fix-seats-exhausted'] as const) {
      expect(
        decideSeatEscalation(
          seatInput({ parked: parkedWith(reason), costUsd: 1, costCapUsd: 10 }),
          isProxy,
        ),
      ).toEqual(ESCALATE_SEAT_B);
    }
  });

  it('applies neither rule when no cost cap is given', () => {
    const parked = parkedWith('blocker-after-round-2', { parkedFrom: 'gating' });
    for (const facts of [
      { costUsd: 10_000, gateFileOwned: false },
      { costUsd: 'unknown', gateFileOwned: 'unknown' },
    ]) {
      expect(
        decideSeatEscalation(seatInput({ parked, ...facts }), isProxy),
      ).toEqual(ESCALATE_SEAT_B);
    }
  });

  it('ignores gate ownership for a review-findings park', () => {
    const parked = parkedWith('blocker-after-round-2', {
      parkedFrom: 'code-review',
      findings: [FINDING],
    });
    expect(
      decideSeatEscalation(
        seatInput({ parked, costUsd: 1, costCapUsd: 10, gateFileOwned: false }),
        isProxy,
      ),
    ).toEqual({ ...ESCALATE_SEAT_B, findings: [FINDING] });
  });

  it('refuses a getter or Proxy cost cap, cost or ownership input', () => {
    const malformed = stay('malformed-parked-record');
    let getterRuns = 0;
    for (const key of ['costUsd', 'costCapUsd', 'gateFileOwned']) {
      const input = seatInput();
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          getterRuns += 1;
          return null;
        },
      });
      expect(decideSeatEscalation(input, isProxy)).toEqual(malformed);
    }
    expect(getterRuns).toBe(0);

    const traps: string[] = [];
    const proxy = new Proxy(seatInput({ costUsd: 1, costCapUsd: 10, gateFileOwned: true }), {
      get(t, k) { traps.push('get'); return Reflect.get(t, k); },
      ownKeys(t) { traps.push('ownKeys'); return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, k) { traps.push('gopd'); return Reflect.getOwnPropertyDescriptor(t, k); },
      getPrototypeOf(t) { traps.push('getPrototypeOf'); return Reflect.getPrototypeOf(t); },
    });
    expect(decideSeatEscalation(proxy, isProxy)).toEqual(malformed);
    expect(traps).toEqual([]);

    for (const key of ['costUsd', 'costCapUsd', 'gateFileOwned']) {
      const valueTraps: string[] = [];
      const value = new Proxy({}, {
        get(t, k) { valueTraps.push('get'); return Reflect.get(t, k); },
        ownKeys(t) { valueTraps.push('ownKeys'); return Reflect.ownKeys(t); },
        getOwnPropertyDescriptor(t, k) { valueTraps.push('gopd'); return Reflect.getOwnPropertyDescriptor(t, k); },
        getPrototypeOf(t) { valueTraps.push('getPrototypeOf'); return Reflect.getPrototypeOf(t); },
      });
      expect(decideSeatEscalation(seatInput({ [key]: value }), isProxy)).toEqual(malformed);
      expect(valueTraps).toEqual([]);
    }

    for (const costCapUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
      expect(decideSeatEscalation(seatInput({ costCapUsd }), isProxy)).toEqual(malformed);
    }
    for (const gateFileOwned of ['yes', 0, undefined]) {
      expect(decideSeatEscalation(seatInput({ costCapUsd: 10, gateFileOwned }), isProxy)).toEqual(malformed);
    }
  });

  it('refuses hostile, null, sparse, getter, proxy, and oversized inputs with typed stay-parked reasons', () => {
    const malformedParked = stay('malformed-parked-record');
    const malformedHistory = stay('malformed-history');
    const hole = (list: unknown[]): unknown[] => {
      delete list[list.length - 1];
      return list;
    };

    // null, undefined, primitives, arrays: typed, never thrown.
    for (const hostile of [null, undefined, 7, 'input', true, [], [seatInput()], () => seatInput(), Symbol('x'), 10n]) {
      expect(decideSeatEscalation(hostile, isProxy)).toEqual(malformedParked);
    }
    // An invalid detector is refused as a typed value too.
    const throwingDetector = (): boolean => {
      throw new Error('boom');
    };
    for (const detector of [undefined, null, 'proxy', 7, throwingDetector]) {
      expect(decideSeatEscalation(seatInput(), detector as unknown as (value: unknown) => boolean)).toEqual(malformedParked);
    }

    // history: a non-iterable where an array is declared, array-likes, holes, hostile entries.
    for (const history of [null, 7, 'history', true, {}, { length: 1, 0: historyEntry() }, { length: 1_000_000 }, new Set([historyEntry()])]) {
      expect(decideSeatEscalation(seatInput({ history }), isProxy)).toEqual(malformedHistory);
    }
    const absentHistory = without(seatInput(), 'history');
    expect(decideSeatEscalation(absentHistory, isProxy)).toEqual(malformedHistory);
    expect(decideSeatEscalation(seatInput({ history: undefined }), isProxy)).toEqual(malformedHistory);
    for (const history of [new Array(2), hole([historyEntry(), historyEntry()]), hole([historyEntry()])]) {
      expect(decideSeatEscalation(seatInput({ history }), isProxy)).toEqual(malformedHistory);
    }
    for (const history of [[null], [7], ['entry'], [[]], [{}], [Object.create(null)], [historyEntry(), undefined], [() => 1]]) {
      expect(decideSeatEscalation(seatInput({ history }), isProxy)).toEqual(malformedHistory);
    }
    // A hole is refused by the snapshot before the feature switch, so it also holds with the feature off.
    expect(decideSeatEscalation(seatInput({ history: new Array(2), escalationSeat: null }), isProxy)).toEqual(malformedHistory);

    // parked: wrong shapes, wrong primitives, unknown keys, bad findings, bad class.
    const noReason = without(parkedWith('fix-no-progress'), 'reason');
    for (const parked of [
      null, 7, 'parked', [], [PARKED_FIX], noReason, { ...PARKED_FIX, extra: 1 },
      parkedWith('XYZZY'), parkedWith(7 as unknown as string), { ...PARKED_FIX, qualifier: 7 },
      { ...PARKED_FIX, parkedFrom: null }, { ...PARKED_FIX, questionId: 7 },
      { ...PARKED_FIX, class: 'XYZZY' }, { ...PARKED_FIX, class: null },
    ]) {
      expect(decideSeatEscalation(seatInput({ parked }), isProxy)).toEqual(malformedParked);
    }
    const absentParked = without(seatInput(), 'parked');
    expect(decideSeatEscalation(absentParked, isProxy)).toEqual(malformedParked);
    expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { class: 'blocker' }) }), isProxy)).toEqual(ESCALATE_SEAT_B);
    for (const findings of [
      7, 'findings', {}, { length: 1, 0: FINDING }, [null], [7], [[]],
      new Array(2), hole([FINDING, FINDING]),
      new Array(PARK_FINDINGS_MAX_COUNT + 1).fill(FINDING),
    ]) {
      expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { findings }) }), isProxy)).toEqual(malformedParked);
    }
    expect(decideSeatEscalation(seatInput({ extra: 1 }), isProxy)).toEqual(malformedParked);

    // Throwing getters are refused by descriptor and never invoked, wherever they sit.
    let getterRuns = 0;
    const getter = { enumerable: true, get(): never { getterRuns += 1; throw new Error('boom'); } };
    const throwingParked = parkedWith('blocker-after-round-2');
    Object.defineProperty(throwingParked, 'reason', getter);
    expect(decideSeatEscalation(seatInput({ parked: throwingParked }), isProxy)).toEqual(malformedParked);
    const throwingRoot = seatInput();
    Object.defineProperty(throwingRoot, 'escalationSeat', getter);
    expect(decideSeatEscalation(throwingRoot, isProxy)).toEqual(malformedParked);
    const throwingEntry = historyEntry();
    Object.defineProperty(throwingEntry, 'reasonCode', getter);
    expect(decideSeatEscalation(seatInput({ history: [throwingEntry] }), isProxy)).toEqual(malformedHistory);
    const throwingList: unknown[] = [historyEntry()];
    Object.defineProperty(throwingList, 0, getter);
    expect(decideSeatEscalation(seatInput({ history: throwingList }), isProxy)).toEqual(malformedHistory);
    const throwingFindings: unknown[] = [FINDING];
    Object.defineProperty(throwingFindings, 0, getter);
    expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { findings: throwingFindings }) }), isProxy)).toEqual(malformedParked);
    expect(getterRuns).toBe(0);

    // Proxies are refused by the detector before any trap runs, wherever they sit.
    const traps: string[] = [];
    const spy = <T extends object>(target: T): T => new Proxy(target, {
      get(t, k) { traps.push('get'); return Reflect.get(t, k); },
      has(t, k) { traps.push('has'); return Reflect.has(t, k); },
      ownKeys(t) { traps.push('ownKeys'); return Reflect.ownKeys(t); },
      getPrototypeOf(t) { traps.push('getPrototypeOf'); return Reflect.getPrototypeOf(t); },
      getOwnPropertyDescriptor(t, k) { traps.push('gopd'); return Reflect.getOwnPropertyDescriptor(t, k); },
    });
    expect(decideSeatEscalation(spy(seatInput()), isProxy)).toEqual(malformedParked);
    expect(decideSeatEscalation(seatInput({ parked: spy(parkedWith('blocker-after-round-2')) }), isProxy)).toEqual(malformedParked);
    expect(decideSeatEscalation(seatInput({ history: spy([historyEntry()]) }), isProxy)).toEqual(malformedHistory);
    expect(decideSeatEscalation(seatInput({ history: [spy(historyEntry())] }), isProxy)).toEqual(malformedHistory);
    expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { findings: [spy({ ...FINDING })] }) }), isProxy)).toEqual(malformedParked);
    expect(traps).toEqual([]);
    const revoked = Proxy.revocable(historyEntry(), {});
    revoked.revoke();
    expect(decideSeatEscalation(seatInput({ history: [revoked.proxy] }), isProxy)).toEqual(malformedHistory);

    // Prototype-polluting keys are refused and nothing is polluted.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = (target: Record<string, unknown>): Record<string, unknown> => {
        Object.defineProperty(target, key, { enumerable: true, value: { polluted: true }, writable: true, configurable: true });
        return target;
      };
      expect(decideSeatEscalation(polluted(seatInput()), isProxy)).toEqual(malformedParked);
      expect(decideSeatEscalation(seatInput({ parked: polluted(parkedWith('blocker-after-round-2')) }), isProxy)).toEqual(malformedParked);
      expect(decideSeatEscalation(seatInput({ history: [polluted(historyEntry())] }), isProxy)).toEqual(malformedHistory);
      expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { findings: [polluted({ ...FINDING })] }) }), isProxy)).toEqual(malformedParked);
    }
    expect(decideSeatEscalation(JSON.parse('{"__proto__":{"polluted":true},"parked":{}}'), isProxy)).toEqual(malformedParked);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Subclassed, symbol-keyed, hidden and extra-keyed arrays and records are refused.
    class HostileHistory extends Array {}
    const subclassed = new HostileHistory(1);
    subclassed[0] = historyEntry();
    const symbolKeyed = [historyEntry()];
    Object.defineProperty(symbolKeyed, Symbol('extra'), { value: 1, enumerable: false });
    const hiddenIndex = [historyEntry()];
    Object.defineProperty(hiddenIndex, 0, { value: historyEntry(), enumerable: false, writable: true, configurable: true });
    const paddedIndex = [historyEntry()];
    Object.defineProperty(paddedIndex, '01', { value: historyEntry(), enumerable: true, writable: true, configurable: true });
    const symbolEntry = historyEntry();
    Object.defineProperty(symbolEntry, Symbol('extra'), { value: 1, enumerable: true });
    for (const history of [subclassed, symbolKeyed, hiddenIndex, paddedIndex, [symbolEntry], [new Date()]]) {
      expect(decideSeatEscalation(seatInput({ history }), isProxy)).toEqual(malformedHistory);
    }

    // Cost bounds: each history entry is projected to { reasonCode, mode }, so a wide, deep or cyclic entry
    // escalates; a 33-key entry is still refused, and so is a nested findings value.
    const wide = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, i]));
    expect(decideSeatEscalation(seatInput({ history: Array.from({ length: PARK_ESCALATION_HISTORY_MAX }, () => ({ ...wide })) }), isProxy)).toEqual(ESCALATE_SEAT_B);
    expect(decideSeatEscalation(seatInput({ history: [{ ...wide, k32: 1 }] }), isProxy)).toEqual(malformedHistory);
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i += 1) {
      nested = { next: nested };
    }
    expect(decideSeatEscalation(seatInput({ history: [nested] }), isProxy)).toEqual(ESCALATE_SEAT_B);
    const cyclic: Record<string, unknown> = { entryId: 'e1' };
    cyclic.self = cyclic;
    expect(decideSeatEscalation(seatInput({ history: [cyclic] }), isProxy)).toEqual(ESCALATE_SEAT_B);
    expect(decideSeatEscalation(seatInput({ parked: parkedWith('blocker-after-round-2', { findings: [{ ...FINDING, extra: nested }] }) }), isProxy)).toEqual(malformedParked);
  });

  it('refuses an over-wide root or history entry before reflecting on any of its keys', () => {
    const wideRoot = seatInput();
    for (let i = 0; i < 2_000; i += 1) {
      wideRoot[`pad${i}`] = i;
    }
    const wideEntry = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`, i]));
    const ownKeys = vi.spyOn(Reflect, 'ownKeys');
    try {
      expect(decideSeatEscalation(wideRoot, isProxy)).toEqual(STAY_PARKED_MALFORMED_PARKED);
      expect(decideSeatEscalation(seatInput({ history: [wideEntry] }), isProxy)).toEqual(stay('malformed-history'));
      expect(ownKeys.mock.calls.some(([target]) => target === wideRoot || target === wideEntry)).toBe(false);
    } finally {
      ownKeys.mockRestore();
    }
  });

  it('refuses an own history accessor as malformed-history and never runs the accessor', () => {
    let getterRuns = 0;
    const accessorHistory = seatInput();
    Object.defineProperty(accessorHistory, 'history', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return [historyEntry()];
      },
    });
    expect(decideSeatEscalation(accessorHistory, isProxy)).toEqual(stay('malformed-history'));
    const throwingHistory = seatInput();
    Object.defineProperty(throwingHistory, 'history', {
      enumerable: true,
      get(): never {
        getterRuns += 1;
        throw new Error('boom');
      },
    });
    expect(decideSeatEscalation(throwingHistory, isProxy)).toEqual(stay('malformed-history'));
    expect(getterRuns).toBe(0);
  });
});
