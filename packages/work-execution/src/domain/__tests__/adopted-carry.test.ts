import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { adoptedCarryFactKindOf, readAdoptedCarry } from '../adopted-carry.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

function carry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reviewedHeadOid: A,
    carriedHeadOid: B,
    chainHeads: [A, B],
    reason: 'base-merge-clean',
    decidedAtIso: '2026-12-12T10:00:00.000Z',
    ...overrides,
  };
}

describe('readAdoptedCarry', () => {
  it('reads a valid chain and freezes it', () => {
    const read = readAdoptedCarry(carry(), types.isProxy);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Object.isFrozen(read.record)).toBe(true);
      expect(read.record.chainHeads).toEqual([A, B]);
    }
  });

  it('reads an unchanged head as a one-entry chain only', () => {
    expect(readAdoptedCarry(carry({ carriedHeadOid: A, chainHeads: [A], reason: 'head-unchanged' }), types.isProxy).ok).toBe(true);
    expect(readAdoptedCarry(carry({ carriedHeadOid: A, chainHeads: [A] }), types.isProxy).ok).toBe(false);
    expect(readAdoptedCarry(carry({ reason: 'head-unchanged' }), types.isProxy).ok).toBe(false);
  });

  it('refuses a chain that does not run from the reviewed head to the carried head', () => {
    expect(readAdoptedCarry(carry({ chainHeads: [C, B] }), types.isProxy).ok).toBe(false);
    expect(readAdoptedCarry(carry({ chainHeads: [A, C] }), types.isProxy).ok).toBe(false);
    expect(readAdoptedCarry(carry({ chainHeads: [A, B, A, B] }), types.isProxy).ok).toBe(false);
  });

  it('refuses a chain longer than three links', () => {
    const heads = [A, 'd'.repeat(40), 'e'.repeat(40), 'f'.repeat(40), B];
    expect(readAdoptedCarry(carry({ chainHeads: heads }), types.isProxy).ok).toBe(false);
  });

  it('refuses hostile and malformed shapes without throwing', () => {
    const getter = carry();
    Object.defineProperty(getter, 'reason', { enumerable: true, get() { throw new Error('boom'); } });
    for (const input of [
      null, 7, [], getter, new Proxy(carry(), {}), carry({ extra: 1 }), carry({ reason: 'other' }),
      carry({ decidedAtIso: '2026-02-30T00:00:00.000Z' }), carry({ decidedAtIso: 'later' }),
      carry({ chainHeads: 'x' }), carry({ reviewedHeadOid: 'A'.repeat(40) }),
      JSON.parse('{"__proto__": {"x": 1}, "reviewedHeadOid": "' + A + '"}'),
    ]) {
      expect(readAdoptedCarry(input, types.isProxy).ok).toBe(false);
    }
  });
});

describe('adoptedCarryFactKindOf', () => {
  it('maps transient, port and unreadable reasons to unknown', () => {
    for (const reason of [
      'unknown-evidence', 'invalid-input', 'ci-not-ready', 'bad-digest', 'bad-sha', 'bad-base', 'no-mirror', 'second-parent-not-on-base',
      'evidence-error', 'ci-error', 'record-unreadable', 'record-mismatch', 'not-configured', 'deadline',
    ]) {
      expect(adoptedCarryFactKindOf(reason)).toBe('unknown');
    }
  });

  it('maps every definitive refusal, and any unlisted code, to ineligible', () => {
    for (const reason of [
      'not-a-merge-commit', 'first-parent-not-reviewed-head', 'conflict-resolved',
      'lane-authored-change', 'ci-red', 'too-many-paths', 'chain-too-long', 'review-stale', 'something-new',
    ]) {
      expect(adoptedCarryFactKindOf(reason)).toBe('ineligible');
    }
  });
});
