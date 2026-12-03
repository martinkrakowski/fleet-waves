import { describe, expect, it } from 'vitest';

import { classifyGateOutcome, decideIsolationStep, planIsolationSplit } from '../failure-isolation.js';
import type { GateOutcomeInput } from '../failure-isolation.js';
import type { BatchMemberRecord } from '../entities/BatchRecord.js';

/** Build one batch member with a deterministic 40-hex head sha. */
function member(prNumber: number, hex: string): BatchMemberRecord {
  return { prNumber, headSha: hex.repeat(40) };
}

/** Members 1..count in order, frozen so no function under test may mutate them. */
function members(count: number): readonly BatchMemberRecord[] {
  const hex = 'abcdef0123456789';
  return Object.freeze(Array.from({ length: count }, (_, index) => member(index + 1, hex[index % hex.length])));
}

/** A gate outcome over the given members. */
function outcome(
  result: GateOutcomeInput['result'],
  list: readonly BatchMemberRecord[],
  retriesUsed = 0,
  maxRetries = 2,
): GateOutcomeInput {
  return { result, members: list, infrastructureRetriesUsed: retriesUsed, maxInfrastructureRetries: maxRetries };
}

const TWO = members(2);
const FOUR = members(4);

describe('classifyGateOutcome (through failure-isolation.js)', () => {
  it('classifies a passed gate with one member', () => {
    const result = classifyGateOutcome(outcome('passed', members(1)));
    expect(result).toEqual({ ok: true, value: { kind: 'passed' } });
  });

  it('classifies a passed gate with four members', () => {
    const result = classifyGateOutcome(outcome('passed', FOUR));
    expect(result).toEqual({ ok: true, value: { kind: 'passed' } });
  });

  it('retries the same candidate on an infrastructure failure while retries remain', () => {
    const result = classifyGateOutcome(outcome('infrastructure-failure', FOUR, 1, 2));
    expect(result).toEqual({ ok: true, value: { kind: 'infrastructure', action: 'retry-same-candidate' } });
  });

  it('reports retries exhausted when used equals the maximum', () => {
    const result = classifyGateOutcome(outcome('infrastructure-failure', FOUR, 2, 2));
    expect(result).toEqual({ ok: true, value: { kind: 'infrastructure', action: 'retries-exhausted' } });
  });

  it('reports retries exhausted when used exceeds the maximum', () => {
    const result = classifyGateOutcome(outcome('infrastructure-failure', FOUR, 3, 2));
    expect(result).toEqual({ ok: true, value: { kind: 'infrastructure', action: 'retries-exhausted' } });
  });

  it('blames the one failed member with its pull request number', () => {
    const result = classifyGateOutcome(outcome('failed', [member(7, 'e')]));
    expect(result).toEqual({ ok: true, value: { kind: 'member-failure', prNumber: 7 } });
  });

  it('classifies a failed gate on four members as a batch failure', () => {
    const result = classifyGateOutcome(outcome('failed', FOUR));
    expect(result).toEqual({ ok: true, value: { kind: 'batch-failure' } });
  });

  it('refuses an empty member list with the exact reason', () => {
    const result = classifyGateOutcome(outcome('passed', []));
    expect(result).toEqual({ ok: false, reason: 'gate outcome needs at least one batch member' });
  });

  it('refuses a null or non-object member', () => {
    const nullMember = classifyGateOutcome(outcome('passed', [null as unknown as BatchMemberRecord]));
    expect(nullMember).toEqual({ ok: false, reason: 'batch member must be a plain object' });

    const arrayMember = classifyGateOutcome(
      outcome('passed', [[1, 'a'] as unknown as BatchMemberRecord]),
    );
    expect(arrayMember).toEqual({ ok: false, reason: 'batch member must be a plain object' });

    const stringMember = classifyGateOutcome(
      outcome('passed', ['member' as unknown as BatchMemberRecord]),
    );
    expect(stringMember).toEqual({ ok: false, reason: 'batch member must be a plain object' });
  });

  it('refuses members with zero, negative, non-integer, or NaN prNumber', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const result = classifyGateOutcome(outcome('passed', [{ prNumber: bad, headSha: 'a'.repeat(40) }]));
      expect(result).toEqual({ ok: false, reason: 'batch member prNumber must be a positive integer' });
    }
  });

  it('refuses members with empty, short, uppercase, or non-hex headSha', () => {
    for (const bad of ['', 'a'.repeat(39), 'A'.repeat(40), 'z'.repeat(40)]) {
      const result = classifyGateOutcome(outcome('passed', [{ prNumber: 1, headSha: bad }]));
      expect(result).toEqual({ ok: false, reason: 'batch member headSha must be 40 lower-case hex characters' });
    }
  });

  it('refuses an unknown gate result string and a non-string gate result', () => {
    const unknownResult = classifyGateOutcome(outcome('unknown' as GateOutcomeInput['result'], FOUR));
    expect(unknownResult).toEqual({
      ok: false,
      reason: 'gate outcome result must be "passed", "failed" or "infrastructure-failure"',
    });

    const nonStringResult = classifyGateOutcome(outcome(42 as unknown as GateOutcomeInput['result'], FOUR));
    expect(nonStringResult).toEqual({
      ok: false,
      reason: 'gate outcome result must be "passed", "failed" or "infrastructure-failure"',
    });
  });

  it('refuses negative, non-integer, NaN, or infinite retry counts', () => {
    for (const [used, max] of [
      [-1, 2],
      [0, -1],
      [0.5, 2],
      [0, 2.5],
      [0, Number.NaN],
      [Number.NaN, 2],
      [0, Number.POSITIVE_INFINITY],
      [Number.POSITIVE_INFINITY, 2],
    ] as const) {
      const result = classifyGateOutcome(outcome('infrastructure-failure', FOUR, used, max));
      expect(result).toEqual({ ok: false, reason: 'infrastructure retry counts must be non-negative integers' });
    }
  });

  it('does not mutate the frozen member list', () => {
    classifyGateOutcome(outcome('failed', FOUR));
    expect(Object.isFrozen(FOUR)).toBe(true);
    expect(FOUR.map((m) => m.prNumber)).toEqual([1, 2, 3, 4]);
  });
});

describe('planIsolationSplit (through failure-isolation.js)', () => {
  it('splits two members into one and one on the right bases', () => {
    const result = planIsolationSplit(TWO);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.first.members.map((m) => m.prNumber)).toEqual([1]);
      expect(result.value.first.base).toBe('current-base');
      expect(result.value.second.members.map((m) => m.prNumber)).toEqual([2]);
      expect(result.value.second.base).toBe('after-first-half');
    }
  });

  it('splits four members into two and two keeping order', () => {
    const result = planIsolationSplit(FOUR);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.first.members.map((m) => m.prNumber)).toEqual([1, 2]);
      expect(result.value.first.base).toBe('current-base');
      expect(result.value.second.members.map((m) => m.prNumber)).toEqual([3, 4]);
      expect(result.value.second.base).toBe('after-first-half');
    }
  });

  it('splits three members into two and one keeping order', () => {
    const result = planIsolationSplit(members(3));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.first.members.map((m) => m.prNumber)).toEqual([1, 2]);
      expect(result.value.second.members.map((m) => m.prNumber)).toEqual([3]);
      expect(result.value.second.base).toBe('after-first-half');
    }
  });

  it('splits five members into three and two keeping order', () => {
    const result = planIsolationSplit(members(5));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.first.members.map((m) => m.prNumber)).toEqual([1, 2, 3]);
      expect(result.value.first.base).toBe('current-base');
      expect(result.value.second.members.map((m) => m.prNumber)).toEqual([4, 5]);
      expect(result.value.second.base).toBe('after-first-half');
    }
  });

  it('refuses empty and single-member batches as already isolated', () => {
    const empty = planIsolationSplit([]);
    expect(empty).toEqual({
      ok: false,
      reason: 'a batch of fewer than two members is already isolated and cannot be split',
    });

    const single = planIsolationSplit([member(1, 'a')]);
    expect(single).toEqual({
      ok: false,
      reason: 'a batch of fewer than two members is already isolated and cannot be split',
    });
  });

  it('refuses a batch containing a malformed member with the exact validator reason', () => {
    const nullMember = planIsolationSplit([null as unknown as BatchMemberRecord, member(2, 'b')]);
    expect(nullMember).toEqual({ ok: false, reason: 'batch member must be a plain object' });

    const badPrNumber = planIsolationSplit([member(1, 'a'), { prNumber: 0, headSha: 'b'.repeat(40) }]);
    expect(badPrNumber).toEqual({ ok: false, reason: 'batch member prNumber must be a positive integer' });

    const badHeadSha = planIsolationSplit([member(1, 'a'), { prNumber: 2, headSha: '' }]);
    expect(badHeadSha).toEqual({ ok: false, reason: 'batch member headSha must be 40 lower-case hex characters' });
  });

  it('refuses a batch with duplicate pull request numbers', () => {
    const result = planIsolationSplit([member(3, 'a'), member(3, 'b')]);
    expect(result).toEqual({ ok: false, reason: 'batch lists pull request 3 more than once and cannot be split' });
  });

  it('never mutates a frozen input when splitting', () => {
    const frozen = members(4);
    const result = planIsolationSplit(frozen);
    expect(result.ok).toBe(true);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(frozen.map((m) => m.prNumber)).toEqual([1, 2, 3, 4]);
  });
});

describe('decideIsolationStep (through failure-isolation.js)', () => {
  it('promotes all members on a passed gate', () => {
    const result = decideIsolationStep(outcome('passed', FOUR));
    expect(result).toEqual({ ok: true, value: { action: 'promote', members: FOUR } });
  });

  it('retries the same members on an infrastructure failure with budget remaining', () => {
    const result = decideIsolationStep(outcome('infrastructure-failure', FOUR, 0, 2));
    expect(result).toEqual({ ok: true, value: { action: 'retry', members: FOUR } });
  });

  it('halts without blaming any PR or splitting when infrastructure retries are exhausted or exceeded', () => {
    const exact = decideIsolationStep(outcome('infrastructure-failure', FOUR, 2, 2));
    expect(exact).toEqual({
      ok: true,
      value: {
        action: 'halt',
        reason:
          'infrastructure retries are exhausted; no pull request is blamed and the batch is never split on an infrastructure failure',
      },
    });

    const exceeded = decideIsolationStep(outcome('infrastructure-failure', FOUR, 5, 2));
    expect(exceeded).toEqual({
      ok: true,
      value: {
        action: 'halt',
        reason:
          'infrastructure retries are exhausted; no pull request is blamed and the batch is never split on an infrastructure failure',
      },
    });

    for (const halted of [exact, exceeded]) {
      expect(halted.ok).toBe(true);
      if (halted.ok && halted.value.action === 'halt') {
        expect(halted.value.reason).not.toMatch(/pull request \d+/);
      }
    }
  });

  it('blocks the single failed member with its exact pull request number, head sha and reason', () => {
    const result = decideIsolationStep(outcome('failed', [member(7, 'e')]));
    expect(result).toEqual({
      ok: true,
      value: {
        action: 'block',
        prNumber: 7,
        headSha: 'e'.repeat(40),
        reason:
          'pull request 7 at head eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee failed the gate; it stays available for remediation',
      },
    });
  });

  it('splits a failed multi-member batch', () => {
    const result = decideIsolationStep(outcome('failed', FOUR));
    expect(result.ok).toBe(true);
    if (result.ok && result.value.action === 'split') {
      expect(result.value.split.first.members.map((m) => m.prNumber)).toEqual([1, 2]);
      expect(result.value.split.first.base).toBe('current-base');
      expect(result.value.split.second.members.map((m) => m.prNumber)).toEqual([3, 4]);
      expect(result.value.split.second.base).toBe('after-first-half');
    }
  });

  it('passes through the exact refusal for an empty member list', () => {
    const result = decideIsolationStep(outcome('passed', []));
    expect(result).toEqual({ ok: false, reason: 'gate outcome needs at least one batch member' });
  });

  it('passes through classifyGateOutcome refusals for malformed members, unknown result, and invalid retries', () => {
    const malformedMember = decideIsolationStep(
      outcome('failed', [member(1, 'a'), { prNumber: -1, headSha: 'b'.repeat(40) }]),
    );
    expect(malformedMember).toEqual({ ok: false, reason: 'batch member prNumber must be a positive integer' });

    const unknownResult = decideIsolationStep(outcome('mystery' as GateOutcomeInput['result'], FOUR));
    expect(unknownResult).toEqual({
      ok: false,
      reason: 'gate outcome result must be "passed", "failed" or "infrastructure-failure"',
    });

    const invalidRetries = decideIsolationStep(outcome('passed', FOUR, -1, 2));
    expect(invalidRetries).toEqual({ ok: false, reason: 'infrastructure retry counts must be non-negative integers' });
  });

  it('refuses a failed multi-member batch with duplicate pull request numbers', () => {
    const result = decideIsolationStep(outcome('failed', [member(3, 'a'), member(3, 'b')]));
    expect(result).toEqual({ ok: false, reason: 'batch lists pull request 3 more than once and cannot be split' });
  });
});
