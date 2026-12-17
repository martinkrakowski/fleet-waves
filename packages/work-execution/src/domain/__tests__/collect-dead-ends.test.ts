/**
 * ADV9 (B6) tests: the pure collect-dead-ends invariant check under hostile
 * input, threshold boundaries and stop-predicate isolation. Every refusal is
 * a typed reason, never a throw, and never echoes the rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  COLLECT_DEAD_END_LIMITS,
  DEFAULT_COLLECT_DEAD_END_THRESHOLDS,
  evaluateCollectDeadEnds,
  isCollectDeadEndStopMatch,
} from '../collect-dead-ends.js';
import { DOCTOR_ACTION_MENU } from '../invariant-doctor.js';

const isProxy = types.isProxy;
const NOW = '2026-12-02T12:00:00.000Z';
const AT_BOUND = '2026-12-02T11:30:00.000Z'; // exactly 30 min before NOW
const OVER_BOUND = '2026-12-02T11:29:59.940Z'; // 30.001 min before NOW
const FUTURE = '2026-12-02T12:01:00.000Z';

function attempt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId: 'a1',
    mode: 'edit-only',
    refused: true,
    hasHead: false,
    collectStartedAtIso: AT_BOUND,
    ...overrides,
  };
}

function batch(attempts: unknown): unknown {
  return { attempts };
}

const DEFAULTS = DEFAULT_COLLECT_DEAD_END_THRESHOLDS;

function throwingGetter(): unknown {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, 'attempts', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKey(key: string): unknown {
  const obj: Record<string, unknown> = { attempts: [] };
  Object.defineProperty(obj, key, { enumerable: true, value: 'x', configurable: true, writable: true });
  return obj;
}

function symbolKeyed(): unknown {
  const obj: Record<string, unknown> = { attempts: [] };
  const symbol = Symbol('hostile');
  Object.defineProperty(obj, symbol, { enumerable: true, value: 'x', configurable: true });
  return obj;
}

function nestedProxyAttempt(): unknown {
  return batch([attempt({ nested: new Proxy({}, {}) })]);
}

function attemptWithoutTimestampKey(): unknown {
  const record = attempt();
  delete record.collectStartedAtIso;
  return record;
}

function nonEnumerable(): unknown {
  const obj: Record<string, unknown> = { attempts: [] };
  Object.defineProperty(obj, 'hidden', { enumerable: false, value: 'x', configurable: true });
  return obj;
}

describe('evaluateCollectDeadEnds', () => {
  it('refuses invalid nowIso clock with unknown status', () => {
    for (const nowIso of ['', '2026-12-02T12:00:00', 'not-a-time', '2026-13-02T12:00:00.000Z']) {
      const result = evaluateCollectDeadEnds(batch([attempt()]), DEFAULTS, nowIso, isProxy);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('unknown');
      if (!result.ok) {
        expect(result.reason).toBe('invalid-clock');
        expect(result.observedAt).toBe('');
        expect(result.evidence).toEqual(['refusal:invalid-clock']);
      }
    }
  });

  it('returns unknown when probe is unavailable', () => {
    const result = evaluateCollectDeadEnds({ unavailable: true }, DEFAULTS, NOW, isProxy);
    expect(result).toEqual({
      ok: false,
      status: 'unknown',
      open: false,
      reason: 'probe-unavailable',
      observedAt: NOW,
      evidence: ['refusal:probe-unavailable'],
      editOnlyNoHeadRefusalCount: 0,
      oldestCollectAgeMinutes: null,
      stopEligibleAttemptIds: [],
      suggestedAction: 'none',
    });
  });

  it('refuses null, undefined, non-array attempts, and unknown keys as invalid-input', () => {
    const inputs: unknown[] = [
      null,
      undefined,
      42,
      'attempts',
      batch('nope'),
      batch(42),
      {},
      { attempts: [], unexpected: 1 },
      { attempts: { length: 5, 0: attempt() } },
    ];
    for (const input of inputs) {
      const result = evaluateCollectDeadEnds(input, DEFAULTS, NOW, isProxy);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('unknown');
      if (!result.ok) {
        expect(result.reason).toBe('invalid-input');
        expect(result.evidence).toEqual(['refusal:invalid-input']);
      }
    }
  });

  it('refuses throwing getter, Proxy, and prototype-polluting keys as hostile-input', () => {
    const inputs: unknown[] = [
      throwingGetter(),
      new Proxy(batch([attempt()]) as object, {}),
      pollutedKey('__proto__'),
      pollutedKey('constructor'),
      pollutedKey('prototype'),
      symbolKeyed(),
      nonEnumerable(),
      nestedProxyAttempt(),
    ];
    for (const input of inputs) {
      let result: ReturnType<typeof evaluateCollectDeadEnds>;
      expect(() => {
        result = evaluateCollectDeadEnds(input, DEFAULTS, NOW, isProxy);
      }).not.toThrow();
      expect(result!.ok).toBe(false);
      expect(result!.status).toBe('unknown');
      if (!result!.ok) {
        expect(result!.reason).toBe('hostile-input');
        expect(result!.evidence).toEqual(['refusal:hostile-input']);
        expect(result!.observedAt).toBe(NOW);
      }
    }
  });

  it('refuses sparse arrays and over-budget inputs without throwing', () => {
    const sparse = new Array(3);
    sparse[0] = attempt();
    sparse[2] = attempt();
    const nestedSparse = attempt({});
    (nestedSparse as Record<string, unknown>).tags = (() => {
      const holes = new Array(2);
      holes[0] = 'x';
      return holes;
    })();
    const overCap = Array.from({ length: 513 }, () => ({}));
    const lyingLength = { length: 1e9, 0: attempt() };
    const inputs: unknown[] = [
      batch(sparse),
      batch([nestedSparse]),
      batch(overCap),
      batch(lyingLength),
    ];
    for (const input of inputs) {
      let result: ReturnType<typeof evaluateCollectDeadEnds>;
      expect(() => {
        result = evaluateCollectDeadEnds(input, DEFAULTS, NOW, isProxy);
      }).not.toThrow();
      expect(result!.ok).toBe(false);
      expect(result!.status).toBe('unknown');
      if (!result!.ok) {
        expect(result!.reason).toBe('invalid-input');
      }
    }
  });

  it('refuses malformed attempt fields and future collect timestamps as malformed-record', () => {
    const badAttempts: unknown[] = [
      attempt({ attemptId: 7 }),
      attempt({ attemptId: '' }),
      attempt({ mode: 99 }),
      attempt({ mode: 'edit-onyl' }),
      attempt({ mode: '' }),
      attempt({ refused: 'yes' }),
      attempt({ hasHead: 'no' }),
      attempt({ collectStartedAtIso: 'garbage' }),
      attempt({ collectStartedAtIso: 1733131200000 }),
      attempt({ collectStartedAtIso: FUTURE }),
      attempt({ note: 'unexpected key' }),
      attemptWithoutTimestampKey(),
      42,
      null,
      [attempt()],
    ];
    for (const bad of badAttempts) {
      const result = evaluateCollectDeadEnds(batch([bad]), DEFAULTS, NOW, isProxy);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('unknown');
      if (!result.ok) {
        expect(result.reason).toBe('malformed-record');
        expect(result.observedAt).toBe(NOW);
      }
    }
  });

  it('refuses invalid thresholds as invalid-thresholds', () => {
    const badThresholds: unknown[] = [
      { editOnlyRefusalMinCount: 0 },
      { editOnlyRefusalMinCount: -1 },
      { editOnlyRefusalMinCount: 2.5 },
      { editOnlyRefusalMinCount: NaN },
      { editOnlyRefusalMinCount: Infinity },
      { collectMaxAgeMinutes: 0 },
      { collectMaxAgeMinutes: -30 },
      { collectMaxAgeMinutes: NaN },
      { collectMaxAgeMinutes: Infinity },
      { editOnlyRefusalMinCount: 3, collectMaxAgeMinutes: 30, foo: 1 },
      3,
      'thirty',
      [3, 30],
    ];
    for (const thresholds of badThresholds) {
      const result = evaluateCollectDeadEnds(batch([attempt()]), thresholds, NOW, isProxy);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('unknown');
      if (!result.ok) {
        expect(result.reason).toBe('invalid-thresholds');
        expect(result.evidence).toEqual(['refusal:invalid-thresholds']);
      }
    }
    for (const hostile of [new Proxy({ editOnlyRefusalMinCount: 3 }, {}), throwingGetterThresholds(), pollutedKeyThresholds()]) {
      const result = evaluateCollectDeadEnds(batch([attempt()]), hostile, NOW, isProxy);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('hostile-input');
      }
    }
  });

  it('keeps suggestedAction within DOCTOR_ACTION_MENU and leaves input unmutated', () => {
    const openInput = batch([
      attempt({ attemptId: 'a1' }),
      attempt({ attemptId: 'a2' }),
      attempt({ attemptId: 'a3' }),
    ]);
    const clearInput = batch([attempt({ attemptId: 'a1' }), attempt({ attemptId: 'a2' })]);
    for (const [input, expected] of [
      [openInput, 'DA-inspect-host'],
      [clearInput, 'none'],
    ] as const) {
      const before = JSON.stringify(input);
      const result = evaluateCollectDeadEnds(input, DEFAULTS, NOW, isProxy);
      expect(DOCTOR_ACTION_MENU).toContain(result.suggestedAction);
      expect(result.suggestedAction).toBe(expected);
      expect(JSON.stringify(input)).toBe(before);
    }
    const refused = evaluateCollectDeadEnds(null, DEFAULTS, NOW, isProxy);
    expect(DOCTOR_ACTION_MENU).toContain(refused.suggestedAction);
    expect(refused.suggestedAction).toBe('none');
  });

  it('refuses duplicate attemptIds as malformed-record instead of counting them as separate refusals', () => {
    const repeated = batch([attempt(), attempt(), attempt()]);
    const result = evaluateCollectDeadEnds(repeated, DEFAULTS, NOW, isProxy);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('unknown');
    expect(result.open).toBe(false);
    expect(result.editOnlyNoHeadRefusalCount).toBe(0);
    expect(result.stopEligibleAttemptIds).toEqual([]);
    if (!result.ok) {
      expect(result.reason).toBe('malformed-record');
    }

    const stale = batch([
      attempt({ attemptId: 'dup', collectStartedAtIso: OVER_BOUND }),
      attempt({ attemptId: 'dup', collectStartedAtIso: OVER_BOUND }),
    ]);
    const staleResult = evaluateCollectDeadEnds(stale, DEFAULTS, NOW, isProxy);
    expect(staleResult.ok).toBe(false);
    expect(staleResult.stopEligibleAttemptIds).toEqual([]);

    const distinct = evaluateCollectDeadEnds(
      batch([
        attempt({ attemptId: 'x1', collectStartedAtIso: OVER_BOUND }),
        attempt({ attemptId: 'x2', collectStartedAtIso: OVER_BOUND }),
      ]),
      DEFAULTS,
      NOW,
      isProxy,
    );
    expect(distinct.ok).toBe(true);
    expect(distinct.stopEligibleAttemptIds).toEqual(['x1', 'x2']);
    expect(new Set(distinct.stopEligibleAttemptIds).size).toBe(distinct.stopEligibleAttemptIds.length);
  });

  it('is clear at 2 and open at 3 edit-only no-head refusals', () => {
    const two = batch([attempt({ attemptId: 'a1' }), attempt({ attemptId: 'a2' })]);
    const clear = evaluateCollectDeadEnds(two, DEFAULTS, NOW, isProxy);
    expect(clear.ok).toBe(true);
    expect(clear.open).toBe(false);
    expect(clear.status).toBe('clear');
    expect(clear.editOnlyNoHeadRefusalCount).toBe(2);
    expect(clear.suggestedAction).toBe('none');

    const three = batch([attempt({ attemptId: 'a1' }), attempt({ attemptId: 'a2' }), attempt({ attemptId: 'a3' })]);
    const open = evaluateCollectDeadEnds(three, DEFAULTS, NOW, isProxy);
    expect(open.ok).toBe(true);
    expect(open.open).toBe(true);
    expect(open.status).toBe('open');
    expect(open.editOnlyNoHeadRefusalCount).toBe(3);
    expect(open.suggestedAction).toBe('DA-inspect-host');
  });

  it('is clear when the oldest collect age equals the bound and open strictly over it', () => {
    const atBound = evaluateCollectDeadEnds(batch([attempt()]), { collectMaxAgeMinutes: 30 }, NOW, isProxy);
    expect(atBound.ok).toBe(true);
    expect(atBound.open).toBe(false);
    expect(atBound.status).toBe('clear');
    expect(atBound.oldestCollectAgeMinutes).toBe(30);

    const overBound = evaluateCollectDeadEnds(
      batch([attempt({ collectStartedAtIso: OVER_BOUND })]),
      { collectMaxAgeMinutes: 30 },
      NOW,
      isProxy,
    );
    expect(overBound.ok).toBe(true);
    expect(overBound.open).toBe(true);
    expect(overBound.status).toBe('open');
    expect(overBound.oldestCollectAgeMinutes).toBeCloseTo(30.001, 5);
  });

  it('keeps stop eligibility to edit-only no-head attempts over the age bound', () => {
    const input = batch([
      attempt({ attemptId: 'eligible', collectStartedAtIso: OVER_BOUND }),
      attempt({ attemptId: 'full-mode', mode: 'full', collectStartedAtIso: OVER_BOUND }),
      attempt({ attemptId: 'with-head', hasHead: true, collectStartedAtIso: OVER_BOUND }),
    ]);
    const result = evaluateCollectDeadEnds(input, { collectMaxAgeMinutes: 30 }, NOW, isProxy);
    expect(result.ok).toBe(true);
    expect(result.stopEligibleAttemptIds).toEqual(['eligible']);
    expect(result.stopEligibleAttemptIds).not.toContain('full-mode');
    expect(result.stopEligibleAttemptIds).not.toContain('with-head');
    // Only one edit-only no-head refusal is counted; the age clause opens the check alone here.
    expect(result.editOnlyNoHeadRefusalCount).toBe(1);
    expect(result.open).toBe(true);
  });

  it('fails closed when the isProxy detector is omitted or not a function', () => {
    for (const detector of [undefined, 42, null] as unknown[]) {
      const result = evaluateCollectDeadEnds(
        batch([attempt()]),
        DEFAULTS,
        NOW,
        detector as unknown as typeof isProxy,
      );
      expect(result).toEqual({
        ok: false,
        status: 'unknown',
        open: false,
        reason: 'hostile-input',
        observedAt: '',
        evidence: ['refusal:hostile-input'],
        editOnlyNoHeadRefusalCount: 0,
        oldestCollectAgeMinutes: null,
        stopEligibleAttemptIds: [],
        suggestedAction: 'none',
      });
    }
  });
});

describe('isCollectDeadEndStopMatch', () => {
  it('matches only an edit-only attempt with no head whose age is strictly over the bound', () => {
    const over = isCollectDeadEndStopMatch(
      attempt({ collectStartedAtIso: OVER_BOUND }),
      { collectMaxAgeMinutes: 30 },
      NOW,
      isProxy,
    );
    expect(over).toEqual({ ok: true, matches: true, ageMinutes: expect.any(Number) });
    if (over.ok) {
      expect(over.matches).toBe(true);
      expect(over.ageMinutes).toBeCloseTo(30.001, 5);
    }
  });

  it('returns matches false for an age-only over-bound attempt with a head or full mode', () => {
    for (const overrides of [
      { hasHead: true, collectStartedAtIso: OVER_BOUND },
      { mode: 'full', collectStartedAtIso: OVER_BOUND },
    ]) {
      const result = isCollectDeadEndStopMatch(attempt(overrides), { collectMaxAgeMinutes: 30 }, NOW, isProxy);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.matches).toBe(false);
        expect(result.ageMinutes).toBeCloseTo(30.001, 5);
      }
    }
    const atBound = isCollectDeadEndStopMatch(attempt(), { collectMaxAgeMinutes: 30 }, NOW, isProxy);
    expect(atBound.ok).toBe(true);
    if (atBound.ok) {
      expect(atBound.matches).toBe(false);
      expect(atBound.ageMinutes).toBe(30);
    }
  });

  it('mirrors fail-closed refusals as matches false with a typed reason', () => {
    const cases: readonly (readonly [unknown, unknown, string, string])[] = [
      [attempt(), DEFAULTS, '', 'invalid-clock'],
      [attempt(), DEFAULTS, '12:00', 'invalid-clock'],
      [null, DEFAULTS, NOW, 'invalid-input'],
      [undefined, DEFAULTS, NOW, 'invalid-input'],
      [42, DEFAULTS, NOW, 'invalid-input'],
      [new Proxy(attempt(), {}), DEFAULTS, NOW, 'hostile-input'],
      [attempt({ collectStartedAtIso: FUTURE }), DEFAULTS, NOW, 'malformed-record'],
      [attempt({ attemptId: 7 }), DEFAULTS, NOW, 'malformed-record'],
      [attempt(), { collectMaxAgeMinutes: 0 }, NOW, 'invalid-thresholds'],
      [attempt(), { editOnlyRefusalMinCount: 0 }, NOW, 'invalid-thresholds'],
    ];
    for (const [input, thresholds, nowIso, expected] of cases) {
      const result = isCollectDeadEndStopMatch(input, thresholds, nowIso, isProxy);
      expect(result).toEqual({ ok: false, matches: false, reason: expected });
    }
  });

  it('fails closed when the isProxy detector is omitted or not a function', () => {
    for (const detector of [undefined, 42, null] as unknown[]) {
      const result = isCollectDeadEndStopMatch(
        attempt(),
        DEFAULTS,
        NOW,
        detector as unknown as typeof isProxy,
      );
      expect(result).toEqual({ ok: false, matches: false, reason: 'hostile-input' });
    }
  });
});

function throwingGetterThresholds(): unknown {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, 'collectMaxAgeMinutes', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKeyThresholds(): unknown {
  const obj: Record<string, unknown> = { collectMaxAgeMinutes: 30 };
  Object.defineProperty(obj, '__proto__', { enumerable: true, value: 'x', configurable: true, writable: true });
  return obj;
}

// The detector-style limits are exported so callers can pin the same budget; pin them here too.
describe('COLLECT_DEAD_END_LIMITS', () => {
  it('pins the bounded-snapshot budget', () => {
    expect(COLLECT_DEAD_END_LIMITS).toEqual({
      maxDepth: 4,
      maxKeys: 16,
      maxArrayLength: 512,
      maxNodes: 2048,
      maxStringLength: 256,
    });
  });
});