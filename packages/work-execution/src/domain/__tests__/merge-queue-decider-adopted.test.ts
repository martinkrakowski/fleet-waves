// F223B7: the adopted-entry facts of the merge decider. Every new fact is optional; absent, the decision is
// exactly today's. Conducted entries (no new facts) stay byte-identical.
import { describe, expect, it } from 'vitest';

import { MERGE_ADOPTED_CARRY_WAIT_MINUTES, decideMergeStep } from '../merge-queue-decider.js';
import type { MergeRepoPolicy, MergeStepFacts } from '../merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../merge-queue-records.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const DIGEST = '0123456789ab';
const NOW = '2026-12-12T12:00:00.000Z';
const POSTER = 'premerge-bot';

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: '01JB0000000000000000000001', repository: { owner: 'fleet', repo: 'v2' },
    repoDigest: DIGEST, pullRequest: 1, headOid: HEAD, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: '2026-12-12T10:00:00.000Z', enqueuedBy: 'conductor', supersedes: null, runId: null, attemptId: null,
    workOrderId: null, tier: 2, verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null,
    veto: null, mergeCommitOid: null, mergedAtIso: null, revision: 1, ...overrides,
  } as MergeQueueEntryRecord;
}

function updateEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return entry({ enqueuedBy: 'update', supersedes: '01JB0000000000000000000009', ...overrides });
}

function policy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return { policyRevision: 'rev-1', updateBranch: true, shadow: false, unattended: true, premergePosterLogin: POSTER, veto: { mode: 'off' }, ...overrides } as unknown as MergeRepoPolicy;
}

function facts(overrides: Record<string, unknown> = {}): MergeStepFacts {
  return {
    halted: false, paused: false, isQueueHead: true,
    pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'CLEAN' }, reReadHeadOid: HEAD, headObservedAtIso: NOW,
    contexts: { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: POSTER } },
    unresolvedThreads: { status: 'known', count: 0 }, updatesInLastHour: 0, premergeCarry: { status: 'ineligible' },
    disjointness: 'not-applicable', macosVerification: { status: 'none' }, ...overrides,
  } as MergeStepFacts;
}

const BEHIND = { pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'BEHIND' } };
const MISSING = { contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } } };
const minutesAgo = (minutes: number, extraMs = 0): string => new Date(Date.parse(NOW) - minutes * 60_000 - extraMs).toISOString();

describe('update row with the ruleset fact', () => {
  it('updates as before when the fact is absent or true', () => {
    for (const extra of [{}, { branchUpToDateRequired: true }]) {
      const decision = decideMergeStep(entry(), facts({ ...BEHIND, ...extra }), policy(), NOW);
      expect(decision).toMatchObject({ kind: 'act', action: 'update-branch' });
    }
  });

  it('never emits update-branch when the base does not require up-to-date branches, and falls through to the ready rows', () => {
    const decision = decideMergeStep(entry(), facts({ ...BEHIND, branchUpToDateRequired: false }), policy(), NOW);
    expect(decision).not.toMatchObject({ action: 'update-branch' });
    // The same facts with the fact absent update; with `false` they reach the ready rows, which wait on a non-clean merge state.
    expect(decision).toEqual({ kind: 'wait', reason: 'merge-state-blocked' });
    const absent = decideMergeStep(entry(), facts({ ...BEHIND }), policy(), NOW);
    expect(absent).toMatchObject({ kind: 'act', action: 'update-branch' });
  });

  it('waits ruleset-unknown and never updates when the ruleset could not be read', () => {
    const decision = decideMergeStep(entry(), facts({ ...BEHIND, branchUpToDateRequired: 'unknown' }), policy(), NOW);
    expect(decision).toEqual({ kind: 'wait', reason: 'ruleset-unknown' });
  });

  it('keeps the other update rows: DIRTY still drops and an off updateBranch policy still parks', () => {
    const dirty = facts({ pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'DIRTY' }, branchUpToDateRequired: false });
    expect(decideMergeStep(entry(), dirty, policy(), NOW)).toMatchObject({ kind: 'drop', reason: 'conflict' });
    expect(decideMergeStep(entry(), facts({ ...BEHIND, branchUpToDateRequired: true }), policy({ updateBranch: false }), NOW)).toMatchObject({ kind: 'park', reason: 'update-refused' });
  });
});

describe('adopted carry step', () => {
  it('parks premerge with the refusal code as detail, without backoff', () => {
    const decision = decideMergeStep(updateEntry(), facts({ ...MISSING, adopted: true, carryReason: 'conflict-resolved' }), policy(), NOW);
    expect(decision).toMatchObject({ kind: 'park', reason: 'premerge', detail: 'conflict-resolved', backoff: false });
  });

  it('parks premerge with no detail when the ineligible fact names no reason (today)', () => {
    const decision = decideMergeStep(updateEntry(), facts(MISSING), policy(), NOW);
    expect(decision).toMatchObject({ kind: 'park', reason: 'premerge', detail: null });
  });

  it('waits while the carry is unknown inside the deadline and parks carry-evidence-timeout past it', () => {
    const unknown = { ...MISSING, premergeCarry: { status: 'unknown' }, adopted: true };
    const edge = minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES);
    expect(decideMergeStep(updateEntry(), facts({ ...unknown, carryWaitingSinceIso: edge }), policy(), NOW)).toEqual({ kind: 'wait', reason: 'premerge-carry-unknown' });
    const over = minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES, 1);
    expect(decideMergeStep(updateEntry(), facts({ ...unknown, carryWaitingSinceIso: over }), policy(), NOW)).toMatchObject({ kind: 'park', reason: 'carry-evidence-timeout', backoff: false });
  });

  it('bounds an unknown carry wait by headObservedAtIso when carryWaitingSinceIso is absent or null', () => {
    for (const queueEntry of [entry({ enqueuedBy: 'adopt' }), updateEntry()]) {
      for (const carryWaitingSinceIso of [undefined, null]) {
        const unknown = {
          ...MISSING,
          premergeCarry: { status: 'unknown' },
          adopted: true,
          ...(carryWaitingSinceIso === null ? { carryWaitingSinceIso } : {}),
        };
        const within = { ...unknown, headObservedAtIso: minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES) };
        expect(decideMergeStep(queueEntry, facts(within), policy(), NOW)).toEqual({ kind: 'wait', reason: 'premerge-carry-unknown' });
        const past = { ...unknown, headObservedAtIso: minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES, 1) };
        expect(decideMergeStep(queueEntry, facts(past), policy(), NOW)).toEqual({
          kind: 'park', reason: 'carry-evidence-timeout', detail: null, backoff: false, notBeforeIso: null, nextAttempt: queueEntry.attempt,
        });
      }
    }
    const recent = {
      ...MISSING, premergeCarry: { status: 'unknown' }, adopted: true,
      headObservedAtIso: minutesAgo(600), carryWaitingSinceIso: minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES),
    };
    expect(decideMergeStep(updateEntry(), facts(recent), policy(), NOW)).toEqual({ kind: 'wait', reason: 'premerge-carry-unknown' });
    const over = { ...recent, carryWaitingSinceIso: minutesAgo(MERGE_ADOPTED_CARRY_WAIT_MINUTES, 1) };
    expect(decideMergeStep(updateEntry(), facts(over), policy(), NOW)).toMatchObject({ kind: 'park', reason: 'carry-evidence-timeout', backoff: false });
  });

  it('acts premerge-carry with a null receipt for an adopted entry below Tier 2, and only when adopted', () => {
    for (const tier of [0, 1] as const) {
      const adopted = decideMergeStep(entry({ tier }), facts({ ...MISSING, premergeCarry: { status: 'unknown' }, adopted: true }), policy(), NOW);
      expect(adopted).toMatchObject({ kind: 'act', action: 'premerge-carry', receiptHeadOid: null, execution: 'live' });
      const conducted = decideMergeStep(entry({ tier }), facts({ ...MISSING, premergeCarry: { status: 'unknown' } }), policy(), NOW);
      expect(conducted).not.toMatchObject({ action: 'premerge-carry' });
    }
    const shadow = decideMergeStep(entry({ tier: 1 }), facts({ ...MISSING, adopted: true }), policy({ shadow: true }), NOW);
    expect(shadow).toMatchObject({ kind: 'act', execution: 'shadow', shadowReason: 'would-post-status', receiptHeadOid: null });
  });

  it('a conducted tier 2 update entry stays byte-identical to today with landing facts absent', () => {
    expect(decideMergeStep(updateEntry(), facts({ ...MISSING, premergeCarry: { status: 'eligible', receiptHeadOid: HEAD } }), policy(), NOW))
      .toMatchObject({ kind: 'act', action: 'premerge-carry', receiptHeadOid: HEAD });
  });

  it('a conducted BEHIND entry is updated and a conducted tier 1 entry is not re-posted (no adopted fact)', () => {
    expect(decideMergeStep(entry({ tier: 1 }), facts(BEHIND), policy(), NOW)).toMatchObject({ kind: 'act', action: 'update-branch' });
    const missing = decideMergeStep(entry({ tier: 1 }), facts({ ...MISSING, headObservedAtIso: minutesAgo(600) }), policy(), NOW);
    expect(missing).not.toMatchObject({ action: 'premerge-carry' });
  });
});

describe('hostile adopted facts (Proxy and unreadable dates)', () => {
  it('refuses a Proxy or accessor in place of a fact value', () => {
    const proxy = new Proxy({}, { get() { throw new Error('trap'); } });
    for (const key of ['branchUpToDateRequired', 'carryReason', 'carryWaitingSinceIso', 'adopted']) {
      expect(decideMergeStep(entry(), facts({ [key]: proxy }), policy(), NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
    }
    const getter = facts();
    Object.defineProperty(getter, 'adopted', { enumerable: true, get() { throw new Error('boom'); } });
    expect(decideMergeStep(entry(), getter, policy(), NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });

  it.each(['NaN', '2026-13-45T00:00:00.000Z', '2026-12-12', '2026-02-30T00:00:00.000Z', ''])('refuses the waiting-since %j', (since) => {
    const unknown = { ...MISSING, premergeCarry: { status: 'unknown' }, adopted: true, carryWaitingSinceIso: since };
    expect(decideMergeStep(updateEntry(), facts(unknown), policy(), NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});

describe('hostile adopted facts', () => {
  it.each([
    ['branchUpToDateRequired', 'yes'], ['branchUpToDateRequired', 1], ['carryReason', 7], ['carryReason', 'Not A Token'],
    ['carryWaitingSinceIso', 'soon'], ['carryWaitingSinceIso', 5], ['adopted', 'true'], ['adopted', 1],
  ])('refuses %s = %s as facts-inconsistent', (key, value) => {
    expect(decideMergeStep(entry(), facts({ [key]: value }), policy(), NOW)).toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
  });
});
