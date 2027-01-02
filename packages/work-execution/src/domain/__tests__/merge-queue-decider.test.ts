import { describe, expect, it } from 'vitest';

import {
  MERGE_QUEUE_DEFAULT_MAX_ATTEMPTS,
  computeMergeBackoffIso,
  decideAfterForgeAction,
  decideMergeStep,
} from '../merge-queue-decider.js';
import type { MergeRepoPolicy, MergeStepDecision, MergeStepFacts } from '../merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION, MERGE_QUEUE_ENTRY_V2_VERSION } from '../merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../merge-queue-records.js';
import {
  LANE_RUN_KEY_MAX_LENGTH,
  MERGE_KEY_SHADOW_MUTATION_ACTIONS,
  buildMergeKey,
  parseLaneRunKey,
  type MergeKeyAction,
  type MergeKeyShadowMutationAction,
} from '../lane-run-keys.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD_2 = '0123456789abcdef0123456789abcdef01234568';
const DIGEST = '0123456789ab';
const NOW = '2026-11-01T12:00:00.000Z';
const POSTER = 'premerge-bot';
const PROCEDURE = 'macos-procedure';

let entryIdCounter = 0;
function nextEntryId(): string {
  const ordinal = String(entryIdCounter).padStart(22, '0').slice(-22);
  entryIdCounter += 1;
  return '01JB' + ordinal;
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: nextEntryId(),
    repository: { owner: 'fleet', repo: 'v2' },
    repoDigest: DIGEST,
    pullRequest: 1,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: '2026-11-01T10:00:00.000Z',
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 0,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

/** A secret-shaped fake assembled from inert pieces (never a literal in this file). */
function fakeSecret(): string {
  return `sk-${'a'.repeat(20)}`;
}

/** A v2 entry queued against a chain base. */
function makeChainEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return makeEntry({ version: MERGE_QUEUE_ENTRY_V2_VERSION, baseBranch: 'chain/example', ...overrides });
}

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  const policy: Record<string, unknown> = {
    policyRevision: 'rev-1',
    updateBranch: true,
    shadow: false,
    unattended: true,
    premergePosterLogin: POSTER,
    veto: { mode: 'off' },
    ...overrides,
  };
  return policy as unknown as MergeRepoPolicy;
}

function makeOpenFacts(overrides: Record<string, unknown> = {}): MergeStepFacts {
  return {
    halted: false,
    paused: false,
    isQueueHead: true,
    pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'CLEAN' },
    reReadHeadOid: HEAD,
    headObservedAtIso: NOW,
    contexts: {
      gate: { state: 'success' },
      premerge: { state: 'success', creatorLogin: POSTER },
    },
    unresolvedThreads: { status: 'known', count: 0 },
    updatesInLastHour: 0,
    premergeCarry: { status: 'ineligible' },
    disjointness: 'not-applicable',
    macosVerification: { status: 'none' },
    ...overrides,
  } as MergeStepFacts;
}

/** An entry whose recorded readiness already satisfies the policy. */
function makeReadyEntry(overrides: Partial<MergeQueueEntryRecord> = {}, verifiedBy: 'contexts' | 'procedure' = 'contexts'): MergeQueueEntryRecord {
  return makeEntry({
    state: 'ready',
    verifiedHeadOid: HEAD,
    verifiedBy,
    policyRevision: 'rev-1',
    ...overrides,
  });
}

function minutesBeforeNow(minutes: number, seconds = 0): string {
  return new Date(Date.parse(NOW) - (minutes * 60 + seconds) * 1000).toISOString();
}

function updateEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return makeEntry({ tier: 2, enqueuedBy: 'update', supersedes: '01JC000000000000000000AAAA', ...overrides });
}

function expectWait(decision: MergeStepDecision, reason: string): void {
  expect(decision.kind).toBe('wait');
  if (decision.kind === 'wait') {
    expect(decision.reason).toBe(reason);
  }
}

function expectPark(decision: MergeStepDecision, reason: string): void {
  expect(decision.kind).toBe('park');
  if (decision.kind === 'park') {
    expect(decision.reason).toBe(reason);
  }
}

describe('supersede (row 2)', () => {
  it('supersedes at a new PR head', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ pr: { status: 'open', headOid: HEAD_2, mergeStateStatus: 'CLEAN' } }), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'supersede', liveHeadOid: HEAD_2 });
  });

  it('supersedes at a different re-read head', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ reReadHeadOid: HEAD_2 }), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'supersede', liveHeadOid: HEAD_2 });
  });
});

describe('halt and pause (row 3)', () => {
  it.each([
    ['halted', { halted: true }],
    ['halted', { halted: 'unreadable' }],
    ['paused', { paused: true }],
    ['paused', { paused: 'unreadable' }],
  ])('waits %s for %j', (reason, overrides) => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(overrides), makePolicy(), NOW);
    expectWait(decision, reason);
  });

  it('waits halted even without a policy', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ halted: true }), null, NOW);
    expectWait(decision, 'halted');
  });

  // The external-merge reconciliation: terminal PR facts are evaluated before
  // the backoff park, so a forge-merged or closed pull request never waits
  // out its backoff before the pass can reconcile it. Halt and pause still
  // win, so a halted or paused pass writes nothing.
  describe('terminal PR facts before backoff', () => {
    const notBeforeIso = computeMergeBackoffIso(NOW, 0);

    it('waits already-merged for a backoff-parked entry whose pull request is merged', () => {
      const entry = makeEntry({ state: 'parked', reason: 'checks', notBeforeIso });
      const decision = decideMergeStep(entry, makeOpenFacts({ pr: { status: 'merged', headOid: HEAD } }), makePolicy(), NOW);
      expectWait(decision, 'already-merged');
    });

    it('drops closed for a backoff-parked entry whose pull request is closed unmerged', () => {
      const entry = makeEntry({ state: 'parked', reason: 'checks', notBeforeIso });
      const decision = decideMergeStep(entry, makeOpenFacts({ pr: { status: 'closed', headOid: HEAD } }), makePolicy(), NOW);
      expect(decision).toEqual({ kind: 'drop', reason: 'closed', detail: null });
    });

    it('waits halted and paused before terminal PR facts are read', () => {
      const entry = makeEntry({ state: 'parked', reason: 'checks', notBeforeIso });
      const halted = decideMergeStep(entry, makeOpenFacts({ halted: true, pr: { status: 'merged', headOid: HEAD } }), makePolicy(), NOW);
      expectWait(halted, 'halted');
      const paused = decideMergeStep(entry, makeOpenFacts({ paused: true, pr: { status: 'closed', headOid: HEAD } }), makePolicy(), NOW);
      expectWait(paused, 'paused');
    });
  });
});

describe('policy unreadable (row 5)', () => {
  it('parks without backoff on a null policy', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(), null, NOW);
    expect(decision).toEqual({ kind: 'park', reason: 'policy-unreadable', detail: null, backoff: false, notBeforeIso: null, nextAttempt: 0 });
  });

  it('parks without backoff when updateBranch is missing', () => {
    const raw = { ...makePolicy() } as Record<string, unknown>;
    delete raw.updateBranch;
    const decision = decideMergeStep(makeEntry({ attempt: 2 }), makeOpenFacts(), raw as unknown as MergeRepoPolicy, NOW);
    expect(decision).toEqual({ kind: 'park', reason: 'policy-unreadable', detail: null, backoff: false, notBeforeIso: null, nextAttempt: 2 });
  });
});

describe('update row (row 9)', () => {
  function behind(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'BEHIND' }, ...overrides };
  }

  it('acts update-branch live under the cap', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(behind()), makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'update-branch', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('acts update-branch in shadow with the repo', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(behind()), makePolicy({ shadow: true }), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'update-branch', execution: 'shadow', shadowReason: 'would-update-branch',
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('parks update-churn at the cap without backoff', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(behind({ updatesInLastHour: 3 })), makePolicy(), NOW);
    expectPark(decision, 'update-churn');
    if (decision.kind === 'park') {
      expect(decision.backoff).toBe(false);
    }
  });

  it('waits updating inside the grace and acts at the boundary', () => {
    const inside = decideMergeStep(makeEntry(), makeOpenFacts(behind({ pendingUpdateSinceIso: minutesBeforeNow(4) })), makePolicy(), NOW);
    expectWait(inside, 'updating');
    const boundary = decideMergeStep(makeEntry(), makeOpenFacts(behind({ pendingUpdateSinceIso: minutesBeforeNow(5) })), makePolicy(), NOW);
    expect(boundary.kind).toBe('act');
    if (boundary.kind === 'act') {
      expect(boundary.action).toBe('update-branch');
    }
  });

  it('parks update-refused when the policy forbids updates', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(behind()), makePolicy({ updateBranch: false }), NOW);
    expectPark(decision, 'update-refused');
  });

  it('parks update-refused from the recorded forge outcome even when CLEAN', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ lastForgeOutcome: { outcome: 'update-refused' } }), makePolicy(), NOW);
    expectPark(decision, 'update-refused');
  });
});

describe('observed base gate (between rows 8 and 9)', () => {
  function behind(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'BEHIND' }, ...overrides };
  }

  function observed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { observedBaseBranch: 'chain/example', ...overrides };
  }

  it('updates a v1 entry with no observed base when the pull request is BEHIND', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(behind()), makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'update-branch', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('merges a ready v1 entry with no observed base when the pull request is CLEAN', () => {
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'merge-pr', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('waits base-unobserved for a chain entry when facts omit observedBaseBranch', () => {
    const entry = makeChainEntry({ state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' });
    const decision = decideMergeStep(entry, makeOpenFacts(), makePolicy(), NOW);
    expectWait(decision, 'base-unobserved');
  });

  it('parks checks on a failed gate for a chain entry observed on its own base', () => {
    const decision = decideMergeStep(
      makeChainEntry(),
      makeOpenFacts(observed({
        contexts: { gate: { state: 'failure' }, premerge: { state: 'success', creatorLogin: POSTER } },
        headObservedAtIso: minutesBeforeNow(5),
      })),
      makePolicy(),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'park', reason: 'checks', detail: 'gate', backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
  });

  it('parks checks on a premerge by the wrong creator for a chain entry observed on its own base', () => {
    const decision = decideMergeStep(
      makeChainEntry(),
      makeOpenFacts(observed({
        contexts: { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: 'someone-else' } },
        headObservedAtIso: minutesBeforeNow(5),
      })),
      makePolicy(),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'park', reason: 'checks', detail: 'premerge', backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
  });

  it('matches a mixed-case premerge creator against the poster on ASCII-lowercase', () => {
    const decision = decideMergeStep(
      makeReadyEntry(),
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: 'Martin-K' } },
      }),
      makePolicy({ premergePosterLogin: 'martin-k' }),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'act', action: 'merge-pr', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('does not fold non-ASCII letters when matching the premerge creator: a Kelvin sign is not a "k"', () => {
    const decision = decideMergeStep(
      makeReadyEntry(),
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: 'flee-\u212A' } },
      }),
      makePolicy({ premergePosterLogin: 'flee-k' }),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'park', reason: 'checks', detail: 'premerge', backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
  });

  it('parks threads for a chain entry observed on its own base', () => {
    const decision = decideMergeStep(
      makeChainEntry(),
      makeOpenFacts(observed({ unresolvedThreads: { status: 'known', count: 2 } })),
      makePolicy(),
      NOW,
    );
    expectPark(decision, 'threads');
    if (decision.kind === 'park') {
      expect(decision.backoff).toBe(false);
    }
  });

  it('updates a chain entry that is BEHIND its own base', () => {
    const decision = decideMergeStep(makeChainEntry(), makeOpenFacts(behind(observed())), makePolicy(), NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('update-branch');
    }
  });

  it('merges a ready chain entry that is CLEAN against its own base', () => {
    const entry = makeChainEntry({ state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' });
    const decision = decideMergeStep(entry, makeOpenFacts(observed()), makePolicy(), NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('merge-pr');
    }
  });

  it('waits base-mismatch and does not update when the observed base is main', () => {
    const decision = decideMergeStep(makeChainEntry(), makeOpenFacts(behind({ observedBaseBranch: 'main' })), makePolicy(), NOW);
    expectWait(decision, 'base-mismatch');
  });

  it('waits base-mismatch and does not merge a CLEAN v1 entry observed on chain/example', () => {
    const entry = makeReadyEntry();
    const decision = decideMergeStep(entry, makeOpenFacts(observed()), makePolicy(), NOW);
    expectWait(decision, 'base-mismatch');
  });

  it('waits facts-inconsistent for a secret-shaped observed base and does not echo it', () => {
    const secret = fakeSecret();
    const decision = decideMergeStep(makeChainEntry(), makeOpenFacts(observed({ observedBaseBranch: secret })), makePolicy(), NOW);
    expectWait(decision, 'facts-inconsistent');
    const wrongCase = decideMergeStep(makeChainEntry(), makeOpenFacts(observed({ observedBaseBranch: 'Main' })), makePolicy(), NOW);
    expectWait(wrongCase, 'facts-inconsistent');
  });

  it('waits facts-inconsistent for an accessor observed base', () => {
    const facts = makeOpenFacts();
    Object.defineProperty(facts, 'observedBaseBranch', { get() { return 'chain/example'; }, enumerable: true, configurable: true });
    const decision = decideMergeStep(makeChainEntry(), facts, makePolicy(), NOW);
    expectWait(decision, 'facts-inconsistent');
  });

  it('waits facts-inconsistent for a null entry', () => {
    const decision = decideMergeStep(null, makeOpenFacts(), makePolicy(), NOW);
    expectWait(decision, 'facts-inconsistent');
  });
});

describe('checks pending (row 10)', () => {
  it('waits checks-pending on a pending gate', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ contexts: { gate: { state: 'pending' }, premerge: { state: 'success', creatorLogin: POSTER } } }), makePolicy(), NOW);
    expectWait(decision, 'checks-pending');
  });

  it('waits checks-pending on a gate missing inside the grace', () => {
    const facts = makeOpenFacts({ contexts: { gate: { state: 'missing' }, premerge: { state: 'success', creatorLogin: POSTER } }, headObservedAtIso: minutesBeforeNow(0, 299) });
    expectWait(decideMergeStep(makeEntry(), facts, makePolicy(), NOW), 'checks-pending');
  });

  it('waits checks-pending on premerge missing inside 20 minutes for a conductor entry', () => {
    const facts = makeOpenFacts({ contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } }, headObservedAtIso: minutesBeforeNow(19, 59) });
    expectWait(decideMergeStep(makeEntry(), facts, makePolicy(), NOW), 'checks-pending');
  });

  it('a tier 2 cli entry with a missing premerge is unchanged', () => {
    const entry = makeEntry({ tier: 2, enqueuedBy: 'cli' });
    const facts = makeOpenFacts({ contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } }, headObservedAtIso: minutesBeforeNow(19, 59) });
    expectWait(decideMergeStep(entry, facts, makePolicy(), NOW), 'checks-pending');
    const expired = makeOpenFacts({ contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } }, headObservedAtIso: minutesBeforeNow(20, 1) });
    expectPark(decideMergeStep(entry, expired, makePolicy(), NOW), 'checks');
  });
});

describe('checks failed (row 10)', () => {
  it.each([
    ['gate failure', { gate: { state: 'failure' }, premerge: { state: 'success', creatorLogin: POSTER } }, 'gate'],
    ['gate skipped', { gate: { state: 'skipped' }, premerge: { state: 'success', creatorLogin: POSTER } }, 'gate'],
    ['gate neutral', { gate: { state: 'neutral' }, premerge: { state: 'success', creatorLogin: POSTER } }, 'gate'],
    ['premerge wrong creator', { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: 'someone-else' } }, 'premerge'],
    ['premerge null creator', { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: null } }, 'premerge'],
    ['gate missing past grace', { gate: { state: 'missing' }, premerge: { state: 'success', creatorLogin: POSTER } }, 'gate'],
    ['custom context missing', { gate: { state: 'success' }, premerge: { state: 'success', creatorLogin: POSTER }, deploy: { state: 'missing' } }, 'deploy'],
  ])('parks checks on %s', (_name, contexts, detail) => {
    const observed = _name === 'custom context missing' ? NOW : minutesBeforeNow(5);
    const policy = _name === 'custom context missing' ? makePolicy({ requiredContexts: ['gate', 'premerge', 'deploy'] }) : makePolicy();
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ contexts, headObservedAtIso: observed }), policy, NOW);
    expect(decision).toEqual({
      kind: 'park', reason: 'checks', detail, backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
  });

  it('drops checks once attempts are spent', () => {
    const facts = makeOpenFacts({ contexts: { gate: { state: 'failure' }, premerge: { state: 'success', creatorLogin: POSTER } } });
    const decision = decideMergeStep(makeEntry({ attempt: 9 }), facts, makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'drop', reason: 'checks', detail: 'gate' });
  });
});

describe('threads (row 12)', () => {
  it('parks threads without backoff', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ unresolvedThreads: { status: 'known', count: 2 } }), makePolicy(), NOW);
    expectPark(decision, 'threads');
    if (decision.kind === 'park') {
      expect(decision.backoff).toBe(false);
    }
  });

  it('waits threads-unknown', () => {
    expectWait(decideMergeStep(makeEntry(), makeOpenFacts({ unresolvedThreads: { status: 'unknown' } }), makePolicy(), NOW), 'threads-unknown');
  });
});

describe('premerge carry (row 13)', () => {
  function carryFacts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
      ...overrides,
    };
  }

  it('acts premerge-carry live at the carried receipt', () => {
    const decision = decideMergeStep(updateEntry(), makeOpenFacts(carryFacts({ premergeCarry: { status: 'eligible', receiptHeadOid: HEAD_2 } })), makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'premerge-carry', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: HEAD_2, procedure: null, vetoShadow: null,
    });
  });

  it('acts premerge-carry in shadow with the repo', () => {
    const decision = decideMergeStep(updateEntry(), makeOpenFacts(carryFacts({ premergeCarry: { status: 'eligible', receiptHeadOid: HEAD_2 } })), makePolicy({ shadow: true }), NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.execution).toBe('shadow');
      expect(decision.shadowReason).toBe('would-post-status');
    }
  });

  it('parks premerge without backoff when ineligible', () => {
    const decision = decideMergeStep(updateEntry(), makeOpenFacts(carryFacts()), makePolicy(), NOW);
    expectPark(decision, 'premerge');
    if (decision.kind === 'park') {
      expect(decision.backoff).toBe(false);
    }
  });

  it('waits premerge-carry-unknown', () => {
    const decision = decideMergeStep(updateEntry(), makeOpenFacts(carryFacts({ premergeCarry: { status: 'unknown' } })), makePolicy(), NOW);
    expectWait(decision, 'premerge-carry-unknown');
  });

  it('G2 (4): waits premerge-carry-unknown on a Tier 2 update entry with premerge missing and unknown carry', () => {
    const decision = decideMergeStep(
      updateEntry(),
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
        premergeCarry: { status: 'unknown' },
      }),
      makePolicy(),
      NOW,
    );
    expectWait(decision, 'premerge-carry-unknown');
    expect(decision.kind).not.toBe('act');
  });

  it('G2 (5): parks premerge without backoff on a Tier 2 update entry with premerge missing and ineligible carry', () => {
    const decision = decideMergeStep(
      updateEntry(),
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
        premergeCarry: { status: 'ineligible' },
      }),
      makePolicy(),
      NOW,
    );
    expectPark(decision, 'premerge');
    expect(decision.kind).not.toBe('act');
    if (decision.kind === 'park') {
      expect(decision.backoff).toBe(false);
    }
  });

  it('a tier 2 adopt entry with a missing premerge defers to carry', () => {
    const entry = makeEntry({ tier: 2, enqueuedBy: 'adopt' });
    const decision = decideMergeStep(
      entry,
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
        premergeCarry: { status: 'eligible', receiptHeadOid: HEAD_2 },
      }),
      makePolicy(),
      NOW,
    );
    expect(decision).toEqual({
      kind: 'act', action: 'premerge-carry', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: HEAD_2, procedure: null, vetoShadow: null,
    });
    // Without an eligible receipt the carry step parks instead of acting.
    const parked = decideMergeStep(
      entry,
      makeOpenFacts({
        contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
        premergeCarry: { status: 'ineligible' },
      }),
      makePolicy(),
      NOW,
    );
    expectPark(parked, 'premerge');
    if (parked.kind === 'park') {
      expect(parked.backoff).toBe(false);
    }
  });

  it('G2 (6): waits checks-pending on premerge pending at a new head even when the carried receipt names the old head', () => {
    const decision = decideMergeStep(
      updateEntry({ headOid: HEAD_2, premergeReceiptHeadOid: HEAD }),
      makeOpenFacts({
        pr: { status: 'open', headOid: HEAD_2, mergeStateStatus: 'CLEAN' },
        reReadHeadOid: HEAD_2,
        contexts: { gate: { state: 'success' }, premerge: { state: 'pending' } },
        premergeCarry: { status: 'eligible', receiptHeadOid: HEAD },
      }),
      makePolicy(),
      NOW,
    );
    expectWait(decision, 'checks-pending');
    expect(decision.kind).not.toBe('act');
  });
});

describe('disjointness (row 14)', () => {
  it('parks disjointness without backoff on overlap', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ disjointness: 'overlap' }), makePolicy(), NOW);
    expectPark(decision, 'disjointness');
  });

  it('waits disjointness-unknown', () => {
    expectWait(decideMergeStep(makeEntry(), makeOpenFacts({ disjointness: 'unknown' }), makePolicy(), NOW), 'disjointness-unknown');
  });

  it.each(['not-applicable', 'clean'])('continues past %s into enter ready', (disjointness) => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ disjointness }), makePolicy(), NOW);
    expect(decision.kind).toBe('enter');
  });
});

describe('enter ready (row 15)', () => {
  it('enters ready from an unverified entry with all contexts green', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts(), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'enter', state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' });
  });

  it('re-enters when the stored policy revision differs', () => {
    const entry = makeEntry({ verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-0', state: 'ready' });
    const decision = decideMergeStep(entry, makeOpenFacts(), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'enter', state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' });
  });
});

describe('macOS verification (row 16)', () => {
  function procedurePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
    return makePolicy({ macosProcedure: PROCEDURE, ...overrides });
  }

  it('waits not-queue-head for none off head', () => {
    const entry = makeReadyEntry({}, 'procedure');
    const decision = decideMergeStep(entry, makeOpenFacts({ isQueueHead: false }), procedurePolicy(), NOW);
    expectWait(decision, 'not-queue-head');
  });

  it('acts macos-verify live even in repo shadow', () => {
    for (const shadow of [false, true]) {
      const entry = makeReadyEntry({}, 'procedure');
      const decision = decideMergeStep(entry, makeOpenFacts(), procedurePolicy({ shadow }), NOW);
      expect(decision).toEqual({
        kind: 'act', action: 'macos-verify', execution: 'live', shadowReason: null,
        expectedHeadOid: HEAD, receiptHeadOid: null, procedure: PROCEDURE, vetoShadow: null,
      });
    }
  });

  it('enters ready as procedure after a passing run recorded as contexts', () => {
    const entry = makeReadyEntry();
    const decision = decideMergeStep(entry, makeOpenFacts({ macosVerification: { status: 'passed', receiptHeadOid: HEAD } }), procedurePolicy(), NOW);
    expect(decision).toEqual({ kind: 'enter', state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'procedure', policyRevision: 'rev-1' });
  });

  it('waits macos-unknown for a receipt on another head', () => {
    const entry = makeReadyEntry({}, 'procedure');
    const decision = decideMergeStep(entry, makeOpenFacts({ macosVerification: { status: 'passed', receiptHeadOid: HEAD_2 } }), procedurePolicy(), NOW);
    expectWait(decision, 'macos-unknown');
  });

  it('parks macos with backoff and drops at the cap', () => {
    const entry = makeReadyEntry({}, 'procedure');
    const facts = makeOpenFacts({ macosVerification: { status: 'failed' } });
    const decision = decideMergeStep(entry, facts, procedurePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'park', reason: 'macos', detail: null, backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
    const dropped = decideMergeStep(makeReadyEntry({ attempt: 9 }, 'procedure'), facts, procedurePolicy(), NOW);
    expect(dropped).toEqual({ kind: 'drop', reason: 'macos', detail: null });
  });
});

describe('veto (rows 15 and 17)', () => {
  function vetoRecord(outcome: string, confidence: number | null, mode: 'live' | 'shadow'): Record<string, unknown> {
    return { outcome, confidence, mode, decisionReceiptId: null };
  }

  it('acts veto live even in repo shadow when no veto is recorded', () => {
    for (const mode of ['live', 'shadow']) {
      for (const shadow of [false, true]) {
        const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), makePolicy({ veto: { mode }, shadow }), NOW);
        expect(decision).toEqual({
          kind: 'act', action: 'veto', execution: 'live', shadowReason: null,
          expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
        });
      }
    }
  });

  it('parks veto-hold and stays parked on a re-read', () => {
    const policy = makePolicy({ veto: { mode: 'live' } });
    const veto = vetoRecord('hold-for-human', 0.8, 'live');
    const first = decideMergeStep(makeReadyEntry(), makeOpenFacts({ veto }), policy, NOW);
    expectPark(first, 'veto-hold');
    if (first.kind === 'park') {
      expect(first.backoff).toBe(false);
    }
    const parked = makeReadyEntry({ state: 'parked', reason: 'veto-hold' });
    const second = decideMergeStep(parked, makeOpenFacts({ veto }), policy, NOW);
    expectPark(second, 'veto-hold');
  });

  it('merges in shadow with vetoShadow would-hold', () => {
    const policy = makePolicy({ veto: { mode: 'shadow' }, shadow: true, unattended: false });
    const veto = vetoRecord('hold-for-human', 0.85, 'shadow');
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts({ veto }), policy, NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'merge-pr', execution: 'shadow', shadowReason: 'would-merge',
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: 'would-hold',
    });
  });

  it.each([
    ['merge-safe', 0.9, 'live', {}, true],
    ['hold-for-human', 0.79, 'live', {}, true],
    ['unknown', null, 'live', {}, true],
    ['merge-safe', 0.9, 'shadow', { shadow: true }, true],
    ['hold-for-human', 0.79, 'shadow', { shadow: true }, true],
    ['unknown', null, 'shadow', { shadow: true }, true],
  ])('passes %s at %j in veto %s and merges', (outcome, confidence, mode, repoOverrides, unattended) => {
    const policy = makePolicy({ veto: { mode }, unattended, ...repoOverrides });
    const veto = vetoRecord(outcome, confidence, mode === 'live' ? 'live' : 'shadow');
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts({ veto }), policy, NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('merge-pr');
      expect(decision.vetoShadow).toBeNull();
    }
  });
});

describe('owner gate and merge (rows 15 and 17)', () => {
  it('parks owner-merge for an attended live repo and stays parked', () => {
    const policy = makePolicy({ unattended: false, shadow: false });
    const first = decideMergeStep(makeReadyEntry(), makeOpenFacts(), policy, NOW);
    expectPark(first, 'owner-merge');
    if (first.kind === 'park') {
      expect(first.backoff).toBe(false);
    }
    const parked = makeReadyEntry({ state: 'parked', reason: 'owner-merge' });
    const second = decideMergeStep(parked, makeOpenFacts(), policy, NOW);
    expectPark(second, 'owner-merge');
  });

  it('merges in shadow during the trial instead of parking owner-merge', () => {
    const policy = makePolicy({ shadow: true, unattended: false });
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), policy, NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'merge-pr', execution: 'shadow', shadowReason: 'would-merge',
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });
});

describe('stays parked (row 15, fix 1)', () => {
  const attended = makePolicy({ unattended: false, shadow: false });

  it('reports owner-merge for a parked checks entry that is green and attended', () => {
    const entry = makeReadyEntry({ state: 'parked', reason: 'checks' });
    expectPark(decideMergeStep(entry, makeOpenFacts(), attended, NOW), 'owner-merge');
  });

  it('reports owner-merge for a parked entry with a stale checks reason', () => {
    const entry = makeReadyEntry({ state: 'parked', reason: 'checks' });
    expectPark(decideMergeStep(entry, makeOpenFacts(), attended, NOW), 'owner-merge');
  });

  it('reports veto-hold for a parked entry under a park-hold verdict', () => {
    const policy = makePolicy({ unattended: false, shadow: false, veto: { mode: 'live' } });
    const veto = { outcome: 'hold-for-human', confidence: 0.8, mode: 'live', decisionReceiptId: null };
    const entry = makeReadyEntry({ state: 'parked', reason: 'checks' });
    expectPark(decideMergeStep(entry, makeOpenFacts({ veto }), policy, NOW), 'veto-hold');
  });

  // A parked record without a park reason is refused by the record layer
  // (merge-queue-records coupling check), so the decider never sees one; it
  // fails closed instead of re-emitting `reason: null` as a park reason.
  it('fails closed on a parked record whose reason is null', () => {
    const entry = makeReadyEntry({ state: 'parked', reason: null });
    expectWait(decideMergeStep(entry, makeOpenFacts(), attended, NOW), 'facts-inconsistent');
  });
});

describe('unknown status tokens (fix 2)', () => {
  it('decides halted for a halted entry with a bogus pr status', () => {
    const facts = makeOpenFacts({ halted: true, pr: { status: 'bogus' } });
    expectWait(decideMergeStep(makeEntry(), facts, makePolicy(), NOW), 'halted');
  });

  it('decides terminal for a dropped entry with a bogus pr status', () => {
    const entry = makeEntry({ state: 'dropped', reason: 'operator-dropped' });
    const facts = makeOpenFacts({ pr: { status: 'bogus' } });
    expectWait(decideMergeStep(entry, facts, makePolicy(), NOW), 'terminal');
  });

  it('never acts on a live entry with a bogus pr status', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ pr: { status: 'bogus' } }), makePolicy(), NOW);
    expect(decision.kind).not.toBe('act');
    expect(decision.kind === 'wait' || decision.kind === 'park').toBe(true);
  });

  it('waits facts-inconsistent on a bogus premergeCarry status on a deferred update entry', () => {
    const entry = updateEntry({ state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' });
    const facts = makeOpenFacts({
      contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } },
      premergeCarry: { status: 'bogus' },
    });
    const decision = decideMergeStep(entry, facts, makePolicy(), NOW);
    expect(decision.kind).not.toBe('act');
    expect(decision.kind === 'wait' || decision.kind === 'park').toBe(true);
  });

  it('waits facts-inconsistent on a bogus macosVerification status under a procedure', () => {
    const policy = makePolicy({ macosProcedure: PROCEDURE });
    const entry = makeReadyEntry({}, 'procedure');
    const decision = decideMergeStep(entry, makeOpenFacts({ macosVerification: { status: 'bogus' } }), policy, NOW);
    expect(decision.kind).not.toBe('act');
    expect(decision.kind === 'wait' || decision.kind === 'park').toBe(true);
  });
});

describe('merge-pr (row 17)', () => {
  it('acts merge-pr live at the verified head', () => {
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'act', action: 'merge-pr', execution: 'live', shadowReason: null,
      expectedHeadOid: HEAD, receiptHeadOid: null, procedure: null, vetoShadow: null,
    });
  });

  it('acts merge-pr in shadow when the repo is in the trial', () => {
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), makePolicy({ shadow: true }), NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('merge-pr');
      expect(decision.execution).toBe('shadow');
      expect(decision.shadowReason).toBe('would-merge');
    }
  });

  it('requires a procedure verification before merging with a procedure set', () => {
    const policy = makePolicy({ macosProcedure: PROCEDURE });
    const facts = makeOpenFacts({ macosVerification: { status: 'passed', receiptHeadOid: HEAD } });
    const decision = decideMergeStep(makeReadyEntry({}, 'procedure'), facts, policy, NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('merge-pr');
      expect(decision.expectedHeadOid).toBe(HEAD);
    }
  });

  it('parks threads instead of merging when threads appear', () => {
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts({ unresolvedThreads: { status: 'known', count: 2 } }), makePolicy(), NOW);
    expectPark(decision, 'threads');
  });

  it('updates instead of merging when the PR falls BEHIND', () => {
    const facts = makeOpenFacts({ pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'BEHIND' } });
    const decision = decideMergeStep(makeReadyEntry(), facts, makePolicy(), NOW);
    if (decision.kind !== 'act') {
      expect(decision.kind).toBe('act');
    } else {
      expect(decision.action).toBe('update-branch');
    }
  });
});

describe('conflict drops (rows 6 and 9)', () => {
  it('drops conflict from the recorded outcome', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ lastForgeOutcome: { outcome: 'conflict' } }), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'drop', reason: 'conflict', detail: null });
  });

  it('drops conflict on a DIRTY merge state', () => {
    const decision = decideMergeStep(makeEntry(), makeOpenFacts({ pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'DIRTY' } }), makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'drop', reason: 'conflict', detail: null });
  });
});

describe('forge errors park or drop with backoff (rows 6 and 7)', () => {
  const CODES = ['protection', 'permission', 'gh-error', 'network', 'http-5xx', 'rate-limit'];

  it.each(CODES)('parks forge-error for %s from the PR read at attempt 0', (code) => {
    const facts = makeOpenFacts({ pr: { status: 'forge-error', code } });
    const decision = decideMergeStep(makeEntry(), facts, makePolicy(), NOW);
    expect(decision).toEqual({
      kind: 'park', reason: 'forge-error', detail: code, backoff: true,
      notBeforeIso: computeMergeBackoffIso(NOW, 0), nextAttempt: 1,
    });
  });

  it.each(CODES)('parks forge-error for %s from the recorded outcome at attempt 0', (code) => {
    const facts = makeOpenFacts({ lastForgeOutcome: { outcome: 'forge-error', code } });
    const decision = decideMergeStep(makeEntry(), facts, makePolicy(), NOW);
    expectPark(decision, 'forge-error');
    if (decision.kind === 'park') {
      expect(decision.detail).toBe(code);
      expect(decision.backoff).toBe(true);
      expect(decision.notBeforeIso).toBe(computeMergeBackoffIso(NOW, 0));
    }
  });

  it.each(CODES)('caps the backoff at 30 minutes for %s at attempt 6', (code) => {
    const facts = makeOpenFacts({ pr: { status: 'forge-error', code } });
    const decision = decideMergeStep(makeEntry({ attempt: 6 }), facts, makePolicy(), NOW);
    if (decision.kind !== 'park') {
      expect(decision.kind).toBe('park');
    } else {
      expect(decision.notBeforeIso).toBe(computeMergeBackoffIso(NOW, 6));
    }
  });

  it('waits backoff before the not-before instant', () => {
    const facts = makeOpenFacts({ pr: { status: 'forge-error', code: 'network' } });
    const notBeforeIso = computeMergeBackoffIso(NOW, 0);
    const decision = decideMergeStep(makeEntry({ notBeforeIso }), facts, makePolicy(), NOW);
    expectWait(decision, 'backoff');
  });

  it('drops forge-error-exhausted at the attempt cap', () => {
    const facts = makeOpenFacts({ pr: { status: 'forge-error', code: 'network' } });
    const decision = decideMergeStep(makeEntry({ attempt: 9 }), facts, makePolicy(), NOW);
    expect(decision).toEqual({ kind: 'drop', reason: 'forge-error-exhausted', detail: 'network' });
  });
});

describe('unknown facts never merge', () => {
  it('refuses to act on each unknown fact', () => {
    const cases: Array<{ overrides: Record<string, unknown>; policy?: Record<string, unknown> }> = [
      { overrides: { pr: { status: 'unknown' } } },
      { overrides: { pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'UNKNOWN' } } },
      { overrides: { contexts: 'unknown' } },
      { overrides: { unresolvedThreads: { status: 'unknown' } } },
      { overrides: { pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'BEHIND' }, updatesInLastHour: 'unknown' } },
      { overrides: { contexts: { gate: { state: 'success' }, premerge: { state: 'missing' } }, premergeCarry: { status: 'unknown' } } },
      { overrides: { disjointness: 'unknown' } },
      { overrides: { macosVerification: { status: 'unknown' } }, policy: { macosProcedure: PROCEDURE } },
      { overrides: { reReadHeadOid: 'unknown' } },
    ];
    for (const testCase of cases) {
      const tier2 = testCase.overrides.premergeCarry !== undefined;
      const entry = tier2
        ? updateEntry({ state: 'ready', verifiedHeadOid: HEAD, verifiedBy: 'contexts', policyRevision: 'rev-1' })
        : makeReadyEntry();
      const policy = testCase.policy === undefined ? makePolicy() : makePolicy(testCase.policy);
      const decision = decideMergeStep(entry, makeOpenFacts(testCase.overrides), policy, NOW);
      expect(decision.kind).not.toBe('act');
    }
  });

  it('parks policy-unreadable for a null policy on a merge-ready entry', () => {
    const decision = decideMergeStep(makeReadyEntry(), makeOpenFacts(), null, NOW);
    expect(decision.kind).toBe('park');
  });

  it('is deterministic and never mutates its inputs', () => {
    const entry = makeReadyEntry();
    const facts = makeOpenFacts();
    const policy = makePolicy();
    const entrySnapshot = JSON.stringify(entry);
    const factsSnapshot = JSON.stringify(facts);
    const first = decideMergeStep(entry, facts, policy, NOW);
    const second = decideMergeStep(entry, facts, policy, NOW);
    expect(first).toEqual(second);
    expect(JSON.stringify(entry)).toBe(entrySnapshot);
    expect(JSON.stringify(facts)).toBe(factsSnapshot);
  });

  it('returns facts-inconsistent on hostile inputs without throwing', () => {
    const hostile = new Proxy({}, {
      get() {
        throw new Error('hostile');
      },
      getOwnPropertyDescriptor() {
        throw new Error('hostile');
      },
    });
    for (const entry of [null, 42, 'entry', [], hostile]) {
      expectWait(decideMergeStep(entry, makeOpenFacts(), makePolicy(), NOW), 'facts-inconsistent');
    }
    for (const facts of [null, 42, 'facts', [], hostile]) {
      expectWait(decideMergeStep(makeEntry(), facts, makePolicy(), NOW), 'facts-inconsistent');
    }
    expectWait(decideMergeStep(makeEntry(), makeOpenFacts(), makePolicy(), '2026-11-01T12:00:00'), 'facts-inconsistent');
  });
});

describe('backoff helper', () => {
  it('doubles from 30 seconds and caps at 30 minutes', () => {
    expect(computeMergeBackoffIso(NOW, 0)).toBe('2026-11-01T12:00:30.000Z');
    expect(computeMergeBackoffIso(NOW, 6)).toBe('2026-11-01T12:30:00.000Z');
  });

  it('refuses hostile input', () => {
    expect(computeMergeBackoffIso('2026-11-01T12:00:00', 0)).toBeNull();
    expect(computeMergeBackoffIso(NOW, -1)).toBeNull();
    expect(computeMergeBackoffIso(NOW, Number.NaN)).toBeNull();
  });
});

describe('defaults', () => {
  it('defaults maxAttempts to the lane retry cap', () => {
    expect(MERGE_QUEUE_DEFAULT_MAX_ATTEMPTS).toBe(9);
  });
});

describe('after a merge the forge did not do', () => {
  const held = {
    kind: 'park',
    reason: 'forge-refused',
    detail: null,
    backoff: false,
    notBeforeIso: null,
  } as const;

  it('pauses longer after every merge that did not happen', () => {
    const expected = [
      '2026-11-01T12:08:00.000Z',
      '2026-11-01T12:16:00.000Z',
      '2026-11-01T12:30:00.000Z',
      '2026-11-01T12:30:00.000Z',
      '2026-11-01T12:30:00.000Z',
    ];
    let entry = makeEntry({ attempt: 0 });
    for (const notBeforeIso of expected) {
      const decision = decideAfterForgeAction(entry, 'again', NOW);
      expect(decision).toEqual({
        kind: 'park',
        reason: 'forge-error',
        detail: null,
        backoff: true,
        notBeforeIso,
        nextAttempt: entry.attempt + 1,
      });
      if (decision.kind !== 'park') {
        throw new Error('expected a park');
      }
      entry = makeEntry({ attempt: decision.nextAttempt });
    }
  });

  it('holds the entry after six tries', () => {
    expect(decideAfterForgeAction(makeEntry({ attempt: 4 }), 'again', NOW)).toEqual({
      kind: 'park',
      reason: 'forge-error',
      detail: null,
      backoff: true,
      notBeforeIso: '2026-11-01T12:30:00.000Z',
      nextAttempt: 5,
    });
    expect(decideAfterForgeAction(makeEntry({ attempt: 5 }), 'again', NOW)).toEqual({ ...held, nextAttempt: 5 });
  });

  it('drops for a conflict and holds for a clear no', () => {
    expect(decideAfterForgeAction(makeEntry({ attempt: 3 }), 'conflict', NOW)).toEqual({
      kind: 'drop',
      reason: 'conflict',
      detail: null,
    });
    expect(decideAfterForgeAction(makeEntry({ attempt: 3 }), 'hold', NOW)).toEqual({ ...held, nextAttempt: 3 });
  });

  it('holds the entry when it cannot work out a pause', () => {
    expect(decideAfterForgeAction(makeEntry({ attempt: 2 }), 'again', 'not-a-time')).toEqual({ ...held, nextAttempt: 2 });
    // @ts-expect-error an unrecognized follow-up is held, not thrown
    expect(decideAfterForgeAction(makeEntry({ attempt: 2 }), 'unknown', NOW)).toEqual({ ...held, nextAttempt: 2 });
    expect(decideAfterForgeAction(makeEntry({ attempt: 2 }), 'again', NOW)).toEqual({
      kind: 'park',
      reason: 'forge-error',
      detail: null,
      backoff: true,
      notBeforeIso: '2026-11-01T12:30:00.000Z',
      nextAttempt: 3,
    });
  });

  it('never merges a held entry', () => {
    expectWait(decideMergeStep(makeReadyEntry({ state: 'parked', reason: 'forge-refused' }), makeOpenFacts(), makePolicy(), NOW), 'forge-refused');
    const ordinary = makeReadyEntry({ state: 'parked', reason: 'forge-error', notBeforeIso: null });
    expect(decideMergeStep(ordinary, makeOpenFacts(), makePolicy(), NOW)).toEqual({
      kind: 'enter',
      state: 'ready',
      verifiedHeadOid: HEAD,
      verifiedBy: 'contexts',
      policyRevision: 'rev-1',
    });
    expect(decideMergeStep({ ...ordinary, state: 'ready' }, makeOpenFacts(), makePolicy(), NOW)).toMatchObject({
      kind: 'act',
      action: 'merge-pr',
    });
  });

  it('a held entry still follows the pull request', () => {
    const parked = makeReadyEntry({ state: 'parked', reason: 'forge-refused' });
    expectWait(
      decideMergeStep(parked, makeOpenFacts({ pr: { status: 'merged', headOid: HEAD } }), makePolicy(), NOW),
      'already-merged',
    );
    expect(
      decideMergeStep(parked, makeOpenFacts({ pr: { status: 'closed', headOid: HEAD } }), makePolicy(), NOW),
    ).toEqual({ kind: 'drop', reason: 'closed', detail: null });
    expect(
      decideMergeStep(
        parked,
        makeOpenFacts({ pr: { status: 'open', headOid: HEAD_2, mergeStateStatus: 'CLEAN' }, reReadHeadOid: HEAD_2 }),
        makePolicy(),
        NOW,
      ),
    ).toEqual({ kind: 'supersede', liveHeadOid: HEAD_2 });
  });
});

/**
 * SH24a hostile input at the lane-run-keys boundary. Every case asserts the
 * specific refusal, never merely that nothing threw.
 *
 * Cost bounds (stated per the brief): `buildMergeKey` is constant — it reads a
 * fixed set of own descriptors over a bounded parts object. `parseLaneRunKey`
 * is linear in the capped input: it refuses any key longer than the named
 * constant `LANE_RUN_KEY_MAX_LENGTH` (256) before any traversal.
 */
describe('SH24a hostile input (lane-run-keys boundary)', () => {
  const HEAD12 = '0123456789ab';
  const ACTION: MergeKeyShadowMutationAction = 'would-drop';
  const goodParts = {
    repoDigest: DIGEST,
    pullRequest: 1,
    head12: HEAD12,
    action: ACTION,
    attemptOrdinal: null,
    retry: null,
  };
  const goodKey = `merge/${DIGEST}/1/${HEAD12}/${ACTION}`;

  it('null and undefined are refused with the plain-object error (buildMergeKey) or parse to null (parseLaneRunKey)', () => {
    for (const bad of [null, undefined]) {
      expect(buildMergeKey(bad as unknown as typeof goodParts)).toEqual({
        ok: false,
        error: 'LaneRun merge key parts must be a plain object',
      });
      expect(parseLaneRunKey(bad)).toBeNull();
    }
  });

  it('a wrong primitive where a parts object is due is refused with the plain-object error', () => {
    expect(buildMergeKey(7 as unknown as typeof goodParts)).toEqual({
      ok: false,
      error: 'LaneRun merge key parts must be a plain object',
    });
    expect(parseLaneRunKey(7)).toBeNull();
  });

  it('an array (with a hole) where a parts object is due is refused as a non-object', () => {
    const holed: unknown = ['merge'];
    delete (holed as string[])[0]; // a sparse array with a hole
    expect(buildMergeKey(holed as unknown as typeof goodParts)).toEqual({
      ok: false,
      error: 'LaneRun merge key parts must be a plain object',
    });
  });

  it('an array-like object yields the repoDigest field error, never a key', () => {
    const arrayLike = { length: 1, 0: goodParts.repoDigest };
    expect(buildMergeKey(arrayLike as unknown as typeof goodParts)).toEqual({
      ok: false,
      error: 'LaneRun merge key repoDigest must be 12 lowercase hex characters',
    });
  });

  it('a non-iterable object where an action token is due is refused with the action error', () => {
    expect(
      buildMergeKey({ ...goodParts, action: {} as unknown as MergeKeyAction }),
    ).toEqual({ ok: false, error: 'LaneRun merge key action is not a known merge action' });
    expect(
      buildMergeKey({ ...goodParts, action: ['would-drop'] as unknown as MergeKeyAction }),
    ).toEqual({ ok: false, error: 'LaneRun merge key action is not a known merge action' });
  });

  it('an enormous key length is refused before any traversal', () => {
    const huge = `merge/${DIGEST}/1/${HEAD12}/${ACTION}/${'a'.repeat(LANE_RUN_KEY_MAX_LENGTH + 1)}`;
    expect(huge.length).toBeGreaterThan(LANE_RUN_KEY_MAX_LENGTH);
    expect(parseLaneRunKey(huge)).toBeNull();
  });

  it('a getter on the root parts object never runs: own data descriptors only', () => {
    let getterCalls = 0;
    const parts = {
      ...goodParts,
      get repoDigest(): string {
        getterCalls += 1;
        return DIGEST;
      },
    };
    delete (parts as { repoDigest?: string }).repoDigest;
    Object.defineProperty(parts, 'repoDigest', {
      get() {
        getterCalls += 1;
        return DIGEST;
      },
      enumerable: true,
    });
    expect(buildMergeKey(parts)).toEqual({
      ok: false,
      error: 'LaneRun merge key repoDigest must be 12 lowercase hex characters',
    });
    expect(getterCalls).toBe(0);
  });

  it('a Proxy over a valid parts object yields exactly the plain-data result and runs no get trap', () => {
    let getTraps = 0;
    const proxy = new Proxy(goodParts, {
      get(target, property, receiver) {
        getTraps += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const built = buildMergeKey(proxy as typeof goodParts);
    expect(built).toEqual(buildMergeKey(goodParts));
    expect(built.ok).toBe(true);
    expect(getTraps).toBe(0);
  });

  it('a prototype-polluting own key from JSON.parse is inert and Object.prototype stays clean', () => {
    const raw: Record<string, unknown> = JSON.parse(
      `{"__proto__":{"polluted":true},"repoDigest":"${DIGEST}","pullRequest":1,"head12":"${HEAD12}","action":"${ACTION}","attemptOrdinal":null,"retry":null}`,
    );
    expect(Object.hasOwn(raw, '__proto__')).toBe(true);
    const built = buildMergeKey(raw as unknown as typeof goodParts);
    expect(built).toEqual({ ok: true, key: goodKey });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a constant verdict would fail: an uppercase action token is refused, not accepted', () => {
    expect(
      buildMergeKey({ ...goodParts, action: 'WOULD-DROP' as unknown as MergeKeyAction }),
    ).toEqual({ ok: false, error: 'LaneRun merge key action is not a known merge action' });
  });

  it('an identity echo would fail: the shadow action with attempt ordinals is refused, not echoed', () => {
    // A function that echoed its input would accept the 6-segment shadow key;
    // the real one refuses ordinals on a shadow-mutation action.
    expect(
      buildMergeKey({ ...goodParts, attemptOrdinal: 1 }),
    ).toEqual({
      ok: false,
      error: 'LaneRun merge key ordinals are not allowed for a shadow-mutation action',
    });
    expect(parseLaneRunKey(`${goodKey}/a1`)).toBeNull();
    expect(parseLaneRunKey(`${goodKey}/r1`)).toBeNull();
  });

  it('every shadow-mutation action round-trips through buildMergeKey and parseLaneRunKey', () => {
    for (const action of MERGE_KEY_SHADOW_MUTATION_ACTIONS) {
      const built = buildMergeKey({ ...goodParts, action });
      expect(built.ok).toBe(true);
      const parsed = parseLaneRunKey((built as { key: string }).key);
      expect(parsed).toEqual({
        kind: 'merge',
        repoDigest: DIGEST,
        pullRequest: 1,
        head12: HEAD12,
        action,
        attemptOrdinal: null,
        retry: null,
      });
    }
  });
});
