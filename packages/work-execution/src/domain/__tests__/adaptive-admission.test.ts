/**
 * AA1 tests for the pure shadow-mode adaptive admission controller: synthetic
 * and flapping series, the unknown-is-amber rule, one-halving-per-red-episode,
 * the spend ceiling, hostile inputs, and the shadow guarantee that the fixed
 * cap stays the effective cap whatever the samples say.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ADMISSION_POLICY,
  effectiveAdmissionCap,
  initialAdmissionState,
  stepAdmission,
} from '../adaptive-admission.js';
import type { AdmissionPolicy, AdmissionSignals, AdmissionState } from '../adaptive-admission.js';

const isProxy = types.isProxy;
const GIB = 1024 * 1024 * 1024;

const POLICY: AdmissionPolicy = { ...DEFAULT_ADMISSION_POLICY, floor: 2, ceiling: 10 };

function calm(sampledAtMs: number, over: Partial<AdmissionSignals> = {}): AdmissionSignals {
  return {
    hostName: 'solstice',
    sampledAtMs,
    psi: {
      cpu: { someAvg10: 1, fullAvg10: null },
      memory: { someAvg10: 1, fullAvg10: 0 },
      io: { someAvg10: 1, fullAvg10: 0 },
    },
    memAvailableBytes: 40 * GIB,
    worktreeFreeBytes: 200 * GIB,
    rootFreeBytes: 50 * GIB,
    btrfsCommitMs: { maxMs: 100, lastMs: 50 },
    gateSlotQueueDepth: 0,
    gateSlotWaitMs: 0,
    lookAheadGateDemand: 0,
    provider429Count: 0,
    provider402Count: 0,
    remainingCreditUsd: 100,
    spendBudget: null,
    ...over,
  };
}

function withCpuSome(sampledAtMs: number, someAvg10: number): AdmissionSignals {
  const base = calm(sampledAtMs);
  return { ...base, psi: { ...base.psi, cpu: { someAvg10, fullAvg10: null } } };
}

function step(
  state: AdmissionState,
  signals: unknown,
  activeRuns: unknown = 0,
  policy: unknown = POLICY,
): { state: AdmissionState; level: string; allowance: number; wouldAdmit: boolean; paused: boolean; ceiling: number } {
  const r = stepAdmission(policy, state, signals, activeRuns, isProxy);
  if (!r.ok) {
    throw new Error(`refused: ${r.reason}`);
  }
  return {
    state: r.state,
    level: r.decision.level,
    allowance: r.decision.allowance,
    wouldAdmit: r.decision.wouldAdmit,
    paused: r.decision.paused,
    ceiling: r.decision.effectiveCeiling,
  };
}

function refusal(policy: unknown, state: unknown, signals: unknown, activeRuns: unknown = 0): string {
  const r = stepAdmission(policy, state, signals, activeRuns, isProxy);
  return r.ok ? 'ok' : r.reason;
}

const START = initialAdmissionState(POLICY);

/** Run calm samples every 10 s from `from` to `to` inclusive. */
function runCalm(state: AdmissionState, from: number, to: number): ReturnType<typeof step> {
  let cur = step(state, calm(from));
  for (let t = from + 10_000; t <= to; t += 10_000) {
    cur = step(cur.state, calm(t));
  }
  return cur;
}

describe('growth', () => {
  it('sustained calm grows the allowance by growthStep per growth window and never past the ceiling', () => {
    let cur = step(START, calm(0));
    expect(cur.allowance).toBe(2);
    const seen: number[] = [];
    for (let t = 10_000; t <= 6_000_000; t += 10_000) {
      cur = step(cur.state, calm(t));
      if (seen[seen.length - 1] !== cur.allowance) {
        seen.push(cur.allowance);
      }
    }
    expect(seen).toEqual([2, 4, 6, 8, 10]);
    expect(cur.allowance).toBe(10);
  });

  it('does not grow before a full growth window of green has elapsed', () => {
    const cur = runCalm(START, 0, 590_000);
    expect(cur.allowance).toBe(2);
    expect(step(cur.state, calm(600_000)).allowance).toBe(4);
  });

  it('wouldAdmit follows activeRuns against the allowance only while green', () => {
    const cur = step(START, calm(0), 1);
    expect(cur.wouldAdmit).toBe(true);
    expect(step(START, calm(0), 2).wouldAdmit).toBe(false);
  });

  it('does not grow while the slow EWMA is above the growth threshold even if the sample is calm', () => {
    let cur = step(START, withCpuSome(0, 4));
    for (let t = 10_000; t <= 600_000; t += 10_000) {
      cur = step(cur.state, withCpuSome(t, 4));
    }
    // 4 is under growthMax 5: grows. Now a value above growthMax but under amberExit.
    expect(cur.allowance).toBe(4);
    let held = step(START, withCpuSome(0, 8));
    for (let t = 10_000; t <= 1_200_000; t += 10_000) {
      held = step(held.state, withCpuSome(t, 8));
    }
    expect(held.level).toBe('green');
    expect(held.allowance).toBe(2);
  });
});

describe('levels', () => {
  it('a single PSI spike moves green to amber in one sample, holds the allowance, and resets the growth window', () => {
    const grown = runCalm(START, 0, 600_000);
    expect(grown.allowance).toBe(4);
    const spike = step(grown.state, withCpuSome(610_000, 25), 0);
    expect(spike.level).toBe('amber');
    expect(spike.allowance).toBe(4);
    expect(spike.wouldAdmit).toBe(false);
    expect(spike.paused).toBe(false);
    expect(spike.state.greenSinceMs).toBeNull();
  });

  it('flapping around the amber thresholds does not oscillate the level', () => {
    let cur = step(START, calm(0));
    cur = step(cur.state, withCpuSome(10_000, 22));
    expect(cur.level).toBe('amber');
    const levels: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      cur = step(cur.state, withCpuSome(20_000 + i * 10_000, i % 2 === 0 ? 12 : 19));
      levels.push(cur.level);
    }
    expect(new Set(levels)).toEqual(new Set(['amber']));
  });

  it('a spike clears only after both the raw value and the fast EWMA fall below the exit threshold', () => {
    let cur = step(START, withCpuSome(0, 2));
    cur = step(cur.state, withCpuSome(10_000, 100));
    expect(cur.level).toBe('red');
    cur = step(cur.state, withCpuSome(20_000, 2));
    // The raw value is below every exit threshold but the fast EWMA is not.
    expect(cur.level).not.toBe('green');
    for (let t = 30_000; t <= 400_000; t += 10_000) {
      cur = step(cur.state, withCpuSome(t, 2));
    }
    expect(cur.level).toBe('green');
  });

  it('red halves the allowance (never below the floor), pauses, and refuses admission', () => {
    const grown = runCalm(START, 0, 1_200_000);
    expect(grown.allowance).toBe(6);
    const red = step(grown.state, withCpuSome(1_210_000, 80), 0);
    expect(red.level).toBe('red');
    expect(red.allowance).toBe(3);
    expect(red.paused).toBe(true);
    expect(red.wouldAdmit).toBe(false);
    const atFloor = step(START, withCpuSome(0, 80));
    expect(atFloor.allowance).toBe(2);
  });

  it('staying red across several samples halves the allowance exactly once', () => {
    const grown = runCalm(START, 0, 1_800_000);
    expect(grown.allowance).toBe(8);
    let cur = step(grown.state, withCpuSome(1_810_000, 80));
    expect(cur.allowance).toBe(4);
    for (let i = 1; i <= 5; i += 1) {
      cur = step(cur.state, withCpuSome(1_810_000 + i * 10_000, 80));
      expect(cur.level).toBe('red');
      expect(cur.allowance).toBe(4);
    }
  });

  it('halves again only after the level left red and re-entered it', () => {
    const grown = runCalm(START, 0, 1_800_000);
    let cur = step(grown.state, withCpuSome(1_810_000, 80));
    expect(cur.allowance).toBe(4);
    for (let t = 1_820_000; t <= 2_400_000; t += 10_000) {
      cur = step(cur.state, withCpuSome(t, 1));
    }
    expect(cur.level).not.toBe('red');
    cur = step(cur.state, withCpuSome(2_410_000, 90));
    expect(cur.level).toBe('red');
    expect(cur.allowance).toBe(Math.max(2, Math.floor(cur.state.allowance)));
    expect(cur.allowance).toBeLessThan(5);
  });

  it('a lookAheadGateDemand spike enters amber and then red per the policy thresholds', () => {
    const amber = step(START, calm(0, { lookAheadGateDemand: 9 }));
    expect(amber.level).toBe('amber');
    const red = step(START, calm(0, { lookAheadGateDemand: 30 }));
    expect(red.level).toBe('red');
  });

  it('low free memory is amber then red (lower is worse)', () => {
    expect(step(START, calm(0, { memAvailableBytes: 7 * GIB })).level).toBe('amber');
    expect(step(START, calm(0, { memAvailableBytes: 3 * GIB })).level).toBe('red');
  });
});

describe('unknown signals', () => {
  it('a null core signal holds the level at amber and never grows the allowance', () => {
    let cur = step(START, calm(0, { memAvailableBytes: null }));
    expect(cur.level).toBe('amber');
    for (let t = 10_000; t <= 2_400_000; t += 10_000) {
      cur = step(cur.state, calm(t, { memAvailableBytes: null }));
      expect(cur.level).toBe('amber');
    }
    expect(cur.allowance).toBe(2);
    expect(cur.wouldAdmit).toBe(false);
  });

  it('a null sample resets the growth window', () => {
    const grown = runCalm(START, 0, 590_000);
    expect(grown.state.greenSinceMs).toBe(0);
    const unknown = step(grown.state, calm(600_000, { gateSlotWaitMs: null }));
    expect(unknown.state.greenSinceMs).toBeNull();
    const after = step(unknown.state, calm(610_000));
    expect(after.allowance).toBe(2);
    expect(after.state.greenSinceMs).toBe(610_000);
  });

  it('a null signal does not by itself enter red or halve the allowance', () => {
    const grown = runCalm(START, 0, 600_000);
    const unknown = step(grown.state, calm(610_000, { rootFreeBytes: null }));
    expect(unknown.level).toBe('amber');
    expect(unknown.allowance).toBe(4);
  });

  it('absent optional host signals are valid samples', () => {
    const cur = step(
      START,
      calm(0, { btrfsCommitMs: null, remainingCreditUsd: null, spendBudget: null }),
    );
    expect(cur.level).toBe('green');
  });
});

describe('spend ceiling', () => {
  it('lowers the effective ceiling as the daily spend approaches the budget and clamps at the floor', () => {
    const at = (spent: number): ReturnType<typeof step> =>
      step(START, calm(0, { spendBudget: { dailyBudgetUsd: 100, dailySpentUsd: spent } }));
    expect(at(0).ceiling).toBe(10);
    expect(at(50).ceiling).toBe(5);
    expect(at(95).ceiling).toBe(2);
  });

  it('clamps the ceiling and the allowance to the floor when the daily budget is exhausted', () => {
    const grown = runCalm(START, 0, 1_800_000);
    expect(grown.allowance).toBe(8);
    const spent = step(grown.state, calm(1_810_000, { spendBudget: { dailyBudgetUsd: 10, dailySpentUsd: 10 } }));
    expect(spent.ceiling).toBe(2);
    expect(spent.allowance).toBe(2);
    const zero = step(START, calm(0, { spendBudget: { dailyBudgetUsd: 0, dailySpentUsd: 0 } }));
    expect(zero.ceiling).toBe(2);
  });

  it('a null daily budget leaves the ceiling at the policy ceiling', () => {
    const cur = step(START, calm(0, { spendBudget: { dailyBudgetUsd: null, dailySpentUsd: 500 } }));
    expect(cur.ceiling).toBe(10);
  });
});

describe('trustworthy shadow data', () => {
  it('judges btrfs by the last commit, so a huge since-mount max alone never latches red', () => {
    const slowMaxOnly = step(START, calm(0, { btrfsCommitMs: { maxMs: 900_000, lastMs: 50 } }));
    expect(slowMaxOnly.level).toBe('green');
    const slowLast = step(START, calm(0, { btrfsCommitMs: { maxMs: 50, lastMs: 20_000 } }));
    expect(slowLast.level).toBe('red');
  });

  it('a red level stays red when a metric turns unknown, and does not halve again', () => {
    const grown = runCalm(START, 0, 1_800_000);
    const red = step(grown.state, withCpuSome(1_810_000, 90));
    expect(red.level).toBe('red');
    const unknown = step(red.state, calm(1_820_000, { memAvailableBytes: null }));
    expect(unknown.level).toBe('red');
    expect(unknown.allowance).toBe(red.allowance);
  });

  describe('a known non-core metric turning unknown while red', () => {
    const RED_AT = 1_810_000;
    const redState = (): ReturnType<typeof step> => {
      const grown = runCalm(START, 0, 1_800_000);
      const red = step(grown.state, withCpuSome(RED_AT, 90));
      expect(red.level).toBe('red');
      expect(red.allowance).toBe(4);
      return red;
    };
    const holdsRed = (over: Partial<AdmissionSignals>): void => {
      const red = redState();
      let cur = red;
      // Calm for 400 s: without the hold the red level would release on known data.
      for (let t = RED_AT + 10_000; t <= RED_AT + 400_000; t += 10_000) {
        cur = step(cur.state, calm(t, over));
        expect(cur.level).toBe('red');
        expect(cur.allowance).toBe(4);
        expect(cur.paused).toBe(true);
      }
    };

    it('red + remainingCreditUsd null holds red and does not halve again', () => {
      holdsRed({ remainingCreditUsd: null });
    });

    it('red + btrfs lastMs null holds red and does not halve again', () => {
      holdsRed({ btrfsCommitMs: { maxMs: 100, lastMs: null } });
    });

    it('red + btrfsCommitMs null holds red and does not halve again', () => {
      holdsRed({ btrfsCommitMs: null });
    });

    it('a non-core unknown records unknownSinceMs once and does not turn green into amber', () => {
      const first = step(START, calm(0));
      const unknown = step(first.state, calm(10_000, { remainingCreditUsd: null }));
      expect(unknown.level).toBe('green');
      expect(unknown.state.unknownSinceMs?.remainingCreditUsd).toBe(10_000);
      const again = step(unknown.state, calm(20_000, { remainingCreditUsd: null }));
      expect(again.state.unknownSinceMs?.remainingCreditUsd).toBe(10_000);
    });

    it('a never-known non-core metric null in a red state does not hold red once known metrics clear', () => {
      let cur = step(START, calm(0));
      cur = step(cur.state, withCpuSome(10_000, 90));
      expect(cur.level).toBe('red');
      let greenAt: number | null = null;
      for (let t = 20_000; t <= 600_000; t += 10_000) {
        cur = step(cur.state, calm(t));
        if (greenAt === null && cur.level === 'green') {
          greenAt = t;
        }
      }
      expect(greenAt).not.toBeNull();
      expect(greenAt as number).toBeLessThan(POLICY.slowWindowMs);
      expect(cur.level).toBe('green');
      expect(cur.state.fastEwma?.['psi.cpu.full']).toBeUndefined();
      expect(cur.state.unknownSinceMs?.['psi.cpu.full']).toBeUndefined();
    });

    it('non-core unknown expires after slowWindowMs', () => {
      const red = redState();
      const since = RED_AT + 10_000;
      const first = step(red.state, calm(since, { remainingCreditUsd: null }));
      expect(first.level).toBe('red');
      expect(first.state.unknownSinceMs?.remainingCreditUsd).toBe(since);
      const before = step(first.state, calm(since + POLICY.slowWindowMs - 1, { remainingCreditUsd: null }));
      expect(before.level).toBe('red');
      expect(before.allowance).toBe(4);
      const expired = step(before.state, calm(since + POLICY.slowWindowMs, { remainingCreditUsd: null }));
      expect(expired.level).toBe('green');
      expect(expired.state.fastEwma?.remainingCreditUsd).toBeUndefined();
      expect(expired.state.slowEwma?.remainingCreditUsd).toBeUndefined();
      expect(expired.state.unknownSinceMs?.remainingCreditUsd).toBeUndefined();
    });

    it('a returning non-core metric clears its unknownSinceMs entry', () => {
      const first = step(START, calm(0));
      const unknown = step(first.state, calm(10_000, { remainingCreditUsd: null }));
      expect(unknown.state.unknownSinceMs?.remainingCreditUsd).toBe(10_000);
      const back = step(unknown.state, calm(20_000, { remainingCreditUsd: 100 }));
      expect(back.state.unknownSinceMs?.remainingCreditUsd).toBeUndefined();
      expect(back.state.fastEwma?.remainingCreditUsd).toBeDefined();
    });
  });

  it('one green sample after a sampling gap does not grow the allowance', () => {
    const early = runCalm(START, 0, 500_000);
    const afterGap = step(early.state, calm(700_000));
    expect(afterGap.allowance).toBe(2);
    expect(afterGap.state.greenSinceMs).toBe(700_000);
  });
});

describe('purity and shadow mode', () => {
  it('never mutates its input state and returns serialisable plain data', () => {
    const before = JSON.stringify(START);
    const r = stepAdmission(POLICY, START, calm(0), 0, isProxy);
    expect(JSON.stringify(START)).toBe(before);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(JSON.parse(JSON.stringify(r.state))).toEqual(r.state);
    }
  });

  it('no returned decision carries a kill, stop or cancel field', () => {
    const r = stepAdmission(POLICY, START, withCpuSome(0, 99), 3, isProxy);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const keys = [...Object.keys(r.decision), ...Object.keys(r.state)].join(' ');
      expect(keys).not.toMatch(/kill|stop|cancel/i);
    }
  });

  it('the effective admission cap equals the fixed cap whatever the samples and decision say', () => {
    for (const fixed of [1, 4, 14, 30]) {
      for (const sample of [calm(0), withCpuSome(0, 99), calm(0, { memAvailableBytes: null })]) {
        const r = stepAdmission(POLICY, START, sample, 0, isProxy);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(effectiveAdmissionCap(fixed, r.decision)).toBe(fixed);
        }
      }
      expect(effectiveAdmissionCap(fixed, null)).toBe(fixed);
    }
  });
});

describe('refusals', () => {
  it('refuses null and undefined policy, state and signals', () => {
    expect(refusal(null, START, calm(0))).toBe('invalid-policy');
    expect(refusal(undefined, START, calm(0))).toBe('invalid-policy');
    expect(refusal(POLICY, null, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, START, null)).toBe('invalid-signals');
    expect(refusal(POLICY, START, undefined)).toBe('invalid-signals');
  });

  it('refuses arrays, primitives, and non-plain objects', () => {
    expect(refusal([], START, calm(0))).toBe('invalid-policy');
    expect(refusal('x', START, calm(0))).toBe('invalid-policy');
    expect(refusal(POLICY, START, [])).toBe('invalid-signals');
    expect(refusal(POLICY, START, 7)).toBe('invalid-signals');
    expect(refusal(POLICY, START, new Date(0))).toBe('invalid-signals');
    expect(refusal(POLICY, START, new Map())).toBe('invalid-signals');
  });

  it('refuses malformed records, non-finite numbers, negative zero, and invalid hostName', () => {
    const missing: Record<string, unknown> = { ...calm(0) };
    delete missing.psi;
    expect(refusal(POLICY, START, missing)).toBe('invalid-signals');
    expect(refusal(POLICY, START, { ...calm(0), extra: 1 })).toBe('invalid-signals');
    expect(refusal(POLICY, START, { ...calm(0), ['__proto__']: 1 })).toBe('invalid-signals');
    expect(refusal(POLICY, START, calm(0, { provider429Count: Number.NaN }))).toBe('invalid-signals');
    expect(refusal(POLICY, START, calm(0, { provider429Count: Number.POSITIVE_INFINITY }))).toBe('invalid-signals');
    expect(refusal(POLICY, START, calm(0, { provider429Count: -1 }))).toBe('invalid-signals');
    expect(refusal(POLICY, START, calm(0, { provider429Count: -0 }))).toBe('invalid-signals');
    expect(refusal(POLICY, START, calm(0, { hostName: '../etc' }))).toBe('invalid-host-name');
    expect(refusal(POLICY, START, calm(0, { hostName: '' }))).toBe('invalid-host-name');
    expect(refusal(POLICY, START, calm(0, { hostName: 7 as unknown as string }))).toBe('invalid-host-name');
    expect(refusal(POLICY, START, calm(0, { memAvailableBytes: '5' as unknown as number }))).toBe('invalid-signals');
  });

  it('refuses Proxy, revoked Proxy, and getter-bearing inputs without invoking traps or getters', () => {
    let hits = 0;
    const trap = (): never => {
      hits += 1;
      throw new Error('trap reached');
    };
    const proxy = new Proxy(calm(0), { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap });
    expect(refusal(POLICY, START, proxy)).toBe('hostile-input');
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(refusal(POLICY, START, revoked.proxy)).toBe('hostile-input');
    expect(refusal(revoked.proxy, START, calm(0))).toBe('hostile-input');
    let runs = 0;
    const getter = { ...calm(0) };
    Object.defineProperty(getter, 'sampledAtMs', {
      get() {
        runs += 1;
        return 1;
      },
      enumerable: true,
    });
    expect(refusal(POLICY, START, getter)).toBe('hostile-input');
    const policyGetter = { ...POLICY };
    Object.defineProperty(policyGetter, 'floor', {
      get() {
        runs += 1;
        return 1;
      },
      enumerable: true,
    });
    expect(refusal(policyGetter, START, calm(0))).toBe('hostile-input');
    expect(hits).toBe(0);
    expect(runs).toBe(0);
  });

  it('refuses non-monotonic timestamps and invalid activeRuns', () => {
    const later = step(START, calm(5000));
    expect(refusal(POLICY, later.state, calm(4000))).toBe('non-monotonic-timestamp');
    expect(refusal(POLICY, later.state, calm(5000))).toBe('ok');
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(refusal(POLICY, START, calm(0), bad)).toBe('invalid-active-runs');
    }
  });

  it('refuses invalid policy bounds and inverted hysteresis thresholds', () => {
    expect(refusal({ ...POLICY, floor: 0 }, START, calm(0))).toBe('invalid-policy');
    expect(refusal({ ...POLICY, ceiling: 1 }, START, calm(0))).toBe('invalid-policy');
    expect(refusal({ ...POLICY, floor: 1.5 }, START, calm(0))).toBe('invalid-policy');
    expect(refusal({ ...POLICY, fastWindowMs: 0 }, START, calm(0))).toBe('invalid-policy');
    expect(refusal({ ...POLICY, growthStep: 0 }, START, calm(0))).toBe('invalid-policy');
    expect(
      refusal(
        { ...POLICY, psiSomeAvg10: { ...POLICY.psiSomeAvg10, amberExit: 30 } },
        START,
        calm(0),
      ),
    ).toBe('invalid-policy');
    expect(
      refusal(
        { ...POLICY, memAvailableBytes: { ...POLICY.memAvailableBytes, redExit: 20 * GIB } },
        START,
        calm(0),
      ),
    ).toBe('invalid-policy');
    expect(refusal({ ...POLICY, unknownKey: 1 }, START, calm(0))).toBe('invalid-policy');
  });

  it('refuses a state whose allowance is outside the policy bounds or whose level is unknown', () => {
    expect(refusal(POLICY, { ...START, allowance: 99 }, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, { ...START, level: 'blue' }, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, { ...START, fastEwma: { bogus: 1 } }, calm(0))).toBe('invalid-state');
  });

  it('refuses a state with a malformed or missing unknownSinceMs', () => {
    expect(refusal(POLICY, { ...START, unknownSinceMs: { bogus: 1 } }, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, { ...START, unknownSinceMs: { remainingCreditUsd: -1 } }, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, { ...START, unknownSinceMs: { remainingCreditUsd: -0 } }, calm(0))).toBe('invalid-state');
    expect(refusal(POLICY, { ...START, unknownSinceMs: JSON.parse('{"__proto__":1}') as unknown }, calm(0))).toBe('invalid-state');
    const missing: Record<string, unknown> = { ...START };
    delete missing.unknownSinceMs;
    expect(refusal(POLICY, missing, calm(0))).toBe('invalid-state');
  });

  it('the default policy is itself valid', () => {
    expect(refusal(DEFAULT_ADMISSION_POLICY, initialAdmissionState(DEFAULT_ADMISSION_POLICY), calm(0))).toBe('ok');
  });
});
