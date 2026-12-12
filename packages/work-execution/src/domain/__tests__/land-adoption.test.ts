import { describe, expect, it } from 'vitest';

import {
  LAND_ADOPTION_MAX_LABELS,
  LAND_ADOPTION_MAX_PATHS,
  LAND_ADOPTION_REFUSAL_CODES,
  evaluateAdoptionRefusals,
  readLandAdoption,
} from '../land-adoption.js';

const HEAD = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    repositoryDigest: DIGEST,
    pullRequest: 12,
    baseBranch: 'main',
    tier: 2,
    reviewedHeadOid: HEAD,
    receiptDigest: 'c'.repeat(64),
    receiptKind: 'luna-review',
    receiptModelFamily: 'family-x',
    reviewedPaths: ['src/a.ts'],
    ownerOk: [{ flag: 'restricted-area', reference: 'ref-1', dateIso: '2026-12-12T10:00:00Z' }],
    adopter: 'orchestrator',
    adoptedAtIso: '2026-12-12T11:00:00.000Z',
    status: 'adopted',
    ...overrides,
  };
}

function facts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    isForkPullRequest: false,
    labels: ['tier:2', 'area:x'],
    declaredTier: 2,
    headBranch: 'feat/x',
    baseBranch: 'main',
    isDraft: false,
    halted: false,
    alreadyAdopted: false,
    receiptHeadLinePresent: true,
    changedPaths: ['src/a.ts'],
    ownerOkFlags: [],
    headCarryable: 'reviewed-head',
    ...overrides,
  };
}

function reasons(overrides: Record<string, unknown>, restricted: unknown = []): readonly string[] {
  const verdict = evaluateAdoptionRefusals(facts(overrides), restricted);
  expect(verdict.ok).toBe(false);
  return verdict.ok ? [] : verdict.reasons;
}

describe('readLandAdoption', () => {
  it('reads a complete Tier 2 record', () => {
    const read = readLandAdoption(record());
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record.status).toBe('adopted');
      expect(read.record.reviewedHeadOid).toBe(HEAD);
      expect(Object.isFrozen(read.record)).toBe(true);
    }
  });

  it('reads a Tier 0 record with no receipt', () => {
    const read = readLandAdoption(record({ tier: 0, receiptDigest: null, receiptKind: null, receiptModelFamily: null }));
    expect(read.ok).toBe(true);
  });

  it('refuses a Tier 2 record with no receipt', () => {
    expect(readLandAdoption(record({ receiptDigest: null, receiptKind: null, receiptModelFamily: null }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses a receipt that is only partly present', () => {
    expect(readLandAdoption(record({ tier: 1, receiptKind: null })).ok).toBe(false);
  });

  it('requires reReviewKind exactly when the status is review-stale', () => {
    expect(readLandAdoption(record({ status: 'review-stale' })).ok).toBe(false);
    expect(readLandAdoption(record({ reReviewKind: 'luna-recheck' })).ok).toBe(false);
    const stale = readLandAdoption(record({ status: 'review-stale', reReviewKind: 'fable-pass' }));
    expect(stale.ok && stale.record.reReviewKind).toBe('fable-pass');
    expect(readLandAdoption(record({ status: 'review-stale', reReviewKind: 'other' })).ok).toBe(false);
  });

  it('refuses a wrong schemaVersion, an unknown key and a missing key', () => {
    expect(readLandAdoption(record({ schemaVersion: 2 })).ok).toBe(false);
    expect(readLandAdoption(record({ extra: 1 })).ok).toBe(false);
    const missing = record();
    delete missing.adopter;
    expect(readLandAdoption(missing).ok).toBe(false);
  });

  it('refuses malformed fields', () => {
    expect(readLandAdoption(record({ reviewedHeadOid: 'abc' })).ok).toBe(false);
    expect(readLandAdoption(record({ pullRequest: 0 })).ok).toBe(false);
    expect(readLandAdoption(record({ pullRequest: 1.5 })).ok).toBe(false);
    expect(readLandAdoption(record({ tier: 3 })).ok).toBe(false);
    expect(readLandAdoption(record({ adoptedAtIso: '2026-02-31T00:00:00Z' })).ok).toBe(false);
    expect(readLandAdoption(record({ ownerOk: [{ flag: 'nope', reference: 'r', dateIso: '2026-12-12T10:00:00Z' }] })).ok).toBe(false);
    expect(readLandAdoption(record({ ownerOk: [{ flag: 'one-way-door', reference: 'r' }] })).ok).toBe(false);
    expect(readLandAdoption(record({ reviewedPaths: ['ok', ''] })).ok).toBe(false);
  });

  it('refuses hostile input with a typed result and never throws', () => {
    const getter = record();
    Object.defineProperty(getter, 'adopter', { enumerable: true, get: () => { throw new Error('ran'); } });
    const polluted = JSON.parse('{"__proto__": {"x": 1}}') as unknown;
    const hole = record({ reviewedPaths: new Array(2) });
    const lying = new Proxy(record(), { ownKeys: () => { throw new Error('trap'); } });
    const huge = record({ reviewedPaths: { length: 2 ** 31 } });
    const bigArray = record({ reviewedPaths: new Array(LAND_ADOPTION_MAX_PATHS + 1).fill('p') });
    for (const hostile of [null, undefined, 3, 'x', [], getter, polluted, hole, lying, huge, bigArray]) {
      expect(readLandAdoption(hostile)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('does not alias the caller input', () => {
    const input = record();
    const read = readLandAdoption(input);
    (input.reviewedPaths as string[]).push('later.ts');
    expect(read.ok && read.record.reviewedPaths).toEqual(['src/a.ts']);
  });
});

describe('evaluateAdoptionRefusals', () => {
  it('adopts a clean Tier 2 pull request', () => {
    expect(evaluateAdoptionRefusals(facts(), [])).toEqual({ ok: true });
  });

  it('refuses a fork pull request', () => {
    expect(reasons({ isForkPullRequest: true })).toEqual(['fork-pr']);
  });

  it('refuses a missing tier label, two tier labels and a mismatched label', () => {
    expect(reasons({ labels: ['area:x'] })).toEqual(['tier-unlabelled']);
    expect(reasons({ labels: ['tier:1', 'tier:2'] })).toEqual(['tier-ambiguous']);
    expect(reasons({ labels: ['tier:2', 'tier:2'] })).toEqual(['tier-ambiguous']);
    expect(reasons({ labels: ['tier:1'] })).toEqual(['tier-mismatch']);
  });

  it('refuses a conducted branch', () => {
    expect(reasons({ headBranch: 'fleet/run-01ABC' })).toEqual(['conducted-branch']);
  });

  it('refuses a draft', () => {
    expect(reasons({ isDraft: true })).toEqual(['draft']);
  });

  it('refuses a base other than main', () => {
    expect(reasons({ baseBranch: 'chain/x' })).toEqual(['base-not-main']);
  });

  it('refuses a halted conductor', () => {
    expect(reasons({ halted: true })).toEqual(['halted']);
  });

  it('refuses an already adopted pull request', () => {
    expect(reasons({ alreadyAdopted: true })).toEqual(['already-adopted']);
  });

  it('requires the receipt Head line from Tier 2 only', () => {
    expect(reasons({ receiptHeadLinePresent: false })).toEqual(['receipt-head-missing']);
    expect(
      evaluateAdoptionRefusals(facts({ declaredTier: 1, labels: ['tier:1'], receiptHeadLinePresent: false }), []),
    ).toEqual({ ok: true });
  });

  it('requires the restricted-area flag only when a changed path is under a restricted root', () => {
    const list = ['guarded/dir', 'one.ts/'];
    expect(reasons({ changedPaths: ['guarded/dir/x.ts'] }, list)).toEqual(['owner-ok-missing']);
    expect(reasons({ changedPaths: ['guarded/dir'] }, list)).toEqual(['owner-ok-missing']);
    expect(reasons({ changedPaths: ['one.ts'] }, list)).toEqual(['owner-ok-missing']);
    expect(evaluateAdoptionRefusals(facts({ changedPaths: ['guarded/dir/x.ts'], ownerOkFlags: ['restricted-area'] }), list)).toEqual({ ok: true });
    // A sibling that merely shares a name prefix is not under the root.
    expect(evaluateAdoptionRefusals(facts({ changedPaths: ['guarded/directory/x.ts'] }), list)).toEqual({ ok: true });
    // A different owner-OK flag does not stand in for the restricted-area one.
    expect(reasons({ changedPaths: ['guarded/dir/x.ts'], ownerOkFlags: ['one-way-door'] }, list)).toEqual(['owner-ok-missing']);
  });

  it('refuses a head that is neither the reviewed head nor a carry', () => {
    expect(reasons({ headCarryable: 'not-carryable' })).toEqual(['head-not-carryable']);
    expect(evaluateAdoptionRefusals(facts({ headCarryable: 'carried' }), [])).toEqual({ ok: true });
  });

  it('treats every unknown fact as a refusal, never an adoption', () => {
    expect(reasons({ isForkPullRequest: 'unknown', isDraft: 'unknown', halted: 'unknown', alreadyAdopted: 'unknown', headCarryable: 'unknown' })).toEqual([
      'fork-pr', 'draft', 'halted', 'already-adopted', 'head-not-carryable',
    ]);
  });

  it('reports every reason in the closed order', () => {
    const all = reasons({
      isForkPullRequest: true, labels: [], headBranch: 'fleet/run-1', isDraft: true, baseBranch: 'x', halted: true,
      alreadyAdopted: true, receiptHeadLinePresent: false, changedPaths: ['r/x'], headCarryable: 'not-carryable',
    }, ['r']);
    expect(all).toEqual(LAND_ADOPTION_REFUSAL_CODES.filter((code) => code !== 'invalid-input' && code !== 'tier-ambiguous' && code !== 'tier-mismatch'));
  });

  it('refuses malformed facts and restricted lists as invalid-input', () => {
    const invalid = { ok: false, reasons: ['invalid-input'] };
    expect(evaluateAdoptionRefusals(facts({ declaredTier: 5 }), [])).toEqual(invalid);
    expect(evaluateAdoptionRefusals(facts({ ownerOkFlags: ['bogus'] }), [])).toEqual(invalid);
    expect(evaluateAdoptionRefusals(facts({ labels: new Array(LAND_ADOPTION_MAX_LABELS + 1).fill('l') }), [])).toEqual(invalid);
    expect(evaluateAdoptionRefusals(facts(), ['../escape'])).toEqual(invalid);
    expect(evaluateAdoptionRefusals(facts(), [''])).toEqual(invalid);
    expect(evaluateAdoptionRefusals(facts(), 'not a list')).toEqual(invalid);
    expect(evaluateAdoptionRefusals({ ...facts(), extra: 1 }, [])).toEqual(invalid);
  });

  it('refuses hostile facts with a typed result and never throws', () => {
    const getter = facts();
    Object.defineProperty(getter, 'labels', { enumerable: true, get: () => { throw new Error('ran'); } });
    const lying = new Proxy(facts(), { ownKeys: () => { throw new Error('trap'); } });
    const lyingList = facts({ changedPaths: { length: 2 ** 31 } });
    const bigPaths = facts({ changedPaths: new Array(LAND_ADOPTION_MAX_PATHS + 1).fill('p') });
    for (const hostile of [null, undefined, 1, getter, lying, lyingList, bigPaths]) {
      expect(evaluateAdoptionRefusals(hostile, [])).toEqual({ ok: false, reasons: ['invalid-input'] });
    }
  });
});
