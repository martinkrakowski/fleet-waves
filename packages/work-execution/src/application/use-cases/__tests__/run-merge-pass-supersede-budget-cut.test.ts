import { types } from 'node:util';
// Characterization only: this file documents today's residual behaviour when
// the pass budget is cut between the `would-supersede` result append and the
// first journal read inside `closeOpenShadowIntents`. No production code is
// exercised beyond `RunMergePassUseCase` as it ships; nothing here is a
// guarantee — the seeded `merge-pr` intent on the superseded (H1) head is
// left open, and the following pass skips H1 under the MP2 rule, so the
// intent stays open. That is the documented residual.
import { describe, expect, it } from 'vitest';

import { RunMergePassUseCase } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';
import type { RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeVerificationPort } from '../../ports/out/MergeVerificationPort.out-port.js';
import type { MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { ConductorHaltState } from '../../../domain/conductor-halt.js';
import type { MergeRepoPolicy } from '../../../domain/merge-queue-decider.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import {
  LANE_RUN_JOURNAL_ENTRY_VERSION,
  type LaneRunJournalEntryRecord,
} from '../../../domain/lane-run-journal.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';

const OWNER = 'fleet';
const REPO = 'v2';
const DIGEST = '0123456789ab';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const HEAD12 = '0123456789ab';
const OTHER_HEAD = 'fedcba987654fedcba987654fedcba9876543210';
const OTHER_HEAD12 = 'fedcba987654';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:10:00.000Z';
const PAST_DEADLINE = '2026-11-01T12:10:01.000Z';
const POSTER = 'premerge-bot';
const MERGED_AT = '2026-11-01T11:00:00.000Z';
const CREATED_AT = '2026-11-01T10:30:00.000Z';

let queueIds = 0;
let journalIds = 0;

function ulid(prefix: string, n: number): string {
  return prefix + String(n).padStart(22, '0').slice(-22);
}

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  queueIds += 1;
  return {
    version: MERGE_QUEUE_ENTRY_VERSION,
    entryId: ulid('01JB', queueIds),
    repository: { owner: OWNER, repo: REPO },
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

function makePolicy(overrides: Record<string, unknown> = {}): MergeRepoPolicy {
  return {
    policyRevision: 'rev-1',
    shadow: true,
    unattended: true,
    updateBranch: false,
    premergePosterLogin: POSTER,
    macosProcedure: null,
    requiredContexts: ['gate', 'premerge'],
    veto: { mode: 'off' },
    ...overrides,
  } as MergeRepoPolicy;
}

function alreadyMergedKey(pullRequest: number, head12: string, digest: string = DIGEST): string {
  return `merge/${digest}/${pullRequest}/${head12}/would-already-merged`;
}

function supersedeKey(pullRequest: number, head12: string, digest: string = DIGEST): string {
  return `merge/${digest}/${pullRequest}/${head12}/would-supersede`;
}

function mergePrKey(pullRequest: number, head12: string, digest: string = DIGEST): string {
  return `merge/${digest}/${pullRequest}/${head12}/merge-pr`;
}

/** A merged forge read whose required contexts predate the merge commit (EV2-eligible). */
function retroForge(): ReadForgeMergeResult {
  const contexts: MergeContextSnapshot[] = [
    { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: CREATED_AT },
    { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: POSTER, createdAtIso: CREATED_AT },
  ];
  return {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: HEAD,
    mergeState: 'clean',
    mergedAtIso: MERGED_AT,
    contexts,
    unresolvedThreads: 0,
  } as ReadForgeMergeResult;
}

function forgeReadFake(result: ReadForgeMergeResult): ForgeMergeReadPort & { calls: number } {
  const adapter = {
    calls: 0,
    async readForgeMerge(): Promise<ReadForgeMergeResult> {
      adapter.calls += 1;
      return result;
    },
    isConfigured(): boolean {
      return true;
    },
  };
  return adapter;
}

const verificationFake: MergeVerificationPort = {
  async readVerification() {
    return { outcome: 'unknown', reasonCode: 'no-receipt' };
  },
  async runVerification(): Promise<never> {
    throw new Error('runVerification must never be called in the shadow pass');
  },
} as unknown as MergeVerificationPort;

function queueOf(records: readonly MergeQueueEntryRecord[]): MergeQueueRepositoryPort {
  return {
    async listMergeEntries() {
      return records;
    },
    async enqueueMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async dropMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async retryMergeEntry(): Promise<never> {
      throw new Error('not used');
    },
    async applyMergeTransition(): Promise<never> {
      throw new Error('not used');
    },
  } as unknown as MergeQueueRepositoryPort;
}

const haltClear: ConductorHaltState = { state: 'clear', record: null };
const haltFake: ConductorHaltPort = {
  async read(): Promise<ConductorHaltState> {
    return haltClear;
  },
  async set(): Promise<never> {
    throw new Error('not used');
  },
};

interface PrefixCounter {
  calls: number;
}

function journalPort(
  inner: LaneRunJournalAdapter,
  prefix: PrefixCounter,
): RunMergePassDependencies['journal'] {
  const append = (entry: LaneRunJournalEntryRecord) => inner.append(entry);
  const listForKey = (key: string) => inner.listForKey(key);
  return {
    append,
    listForKey,
    async listForKeyPrefix(keyPrefix: string) {
      prefix.calls += 1;
      return inner.listForKeyPrefix(keyPrefix);
    },
  };
}

interface Harness {
  readonly useCase: RunMergePassUseCase;
  readonly forge: ForgeMergeReadPort & { calls: number };
  readonly request: RunMergePassRequest;
  readonly journal: LaneRunJournalAdapter;
  readonly prefix: PrefixCounter;
}

function makeHarness(input: {
  readonly records: readonly MergeQueueEntryRecord[];
  readonly policy?: Record<string, unknown>;
  readonly nowIso?: () => string;
  readonly deadlineIso?: string;
  readonly journal?: LaneRunJournalAdapter;
  readonly forgeResult?: ReadForgeMergeResult;
} = { records: [] }): Harness {
  const journal = input.journal ?? new LaneRunJournalAdapter({ verifyFence: async () => null });
  const prefix: PrefixCounter = { calls: 0 };
  const forge = forgeReadFake(input.forgeResult ?? retroForge());
  let minted = 0;
  const useCase = new RunMergePassUseCase({
    isProxy: types.isProxy,
    queue: queueOf(input.records),
    forgeRead: forge,
    verification: verificationFake,
    journal: journalPort(journal, prefix),
    halt: haltFake,
    newUlid: () => {
      minted += 1;
      return ulid('01JD', minted);
    },
    nowIso: input.nowIso ?? (() => NOW),
  });
  return {
    useCase,
    forge,
    journal,
    prefix,
    request: {
      repository: { owner: OWNER, repo: REPO },
      repoDigest: DIGEST,
      projectId: 'proj-1',
      policy: makePolicy(input.policy),
      deadlineIso: input.deadlineIso ?? DEADLINE,
    },
  };
}

async function appendJournal(
  journal: LaneRunJournalAdapter,
  kind: 'intent' | 'result',
  key: string,
  reasonCode: string | null,
): Promise<void> {
  journalIds += 1;
  const appended = await journal.append({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: ulid('01JC', journalIds),
    kind,
    key,
    runId: null,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: kind === 'result' ? 'dry-run' : null,
    reasonCode: kind === 'result' ? reasonCode : null,
    detail: null,
    grantId: null,
    state: null,
  });
  if (appended.outcome !== 'appended') {
    throw new Error(`journal seed refused: ${appended.reason}`);
  }
}

async function seedDryRun(journal: LaneRunJournalAdapter, key: string, reasonCode: string): Promise<void> {
  await appendJournal(journal, 'intent', key, null);
  await appendJournal(journal, 'result', key, reasonCode);
}

/**
 * The fixture both tests share: an open (unresulted) `merge-pr` intent on the
 * H1 head, and a `would-already-merged` dry-run for the same pull request
 * under the other (H2) head, with a forge that reports the pull request
 * merged at the H2 head.
 */
async function seedSupersedeFixture(): Promise<{
  entry: MergeQueueEntryRecord;
  journal: LaneRunJournalAdapter;
  forgeResult: ReadForgeMergeResult;
}> {
  const entry = makeEntry();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  // The open intent a prior pass's spent budget left behind: intent, no result.
  await appendJournal(journal, 'intent', mergePrKey(1, HEAD12), null);
  await seedDryRun(journal, alreadyMergedKey(1, OTHER_HEAD12), 'would-already-merged');
  const forgeResult = {
    ...(retroForge() as Extract<ReadForgeMergeResult, { outcome: 'ok' }>),
    liveHeadSha: OTHER_HEAD,
  };
  return { entry, journal, forgeResult };
}

describe('RunMergePassUseCase budget cut between would-supersede and closeOpenShadowIntents', () => {
  it('documents residual: a budget cut before the closeOpenShadowIntents journal read leaves the H1 merge-pr intent open across passes', async () => {
    const { entry, journal, forgeResult } = await seedSupersedeFixture();
    // Deterministic counting clock. Ticks 1-9 keep the budget alive through
    // `runPass`'s guards, the journal prefix read, `selectEntriesForPass`,
    // `gatherFacts` (forge read, `updatesInLastHour` and its guard) and the
    // first `decideMergeStep`. Ticks 10-14 cover `journalWould`'s guard, the
    // intent's `recordedAtIso`, its append guard, and `appendDryRunResult`'s
    // `recordedAtIso` plus its append guard. Tick 15 trips the `ensureBudget`
    // guard at the top of `closeOpenShadowIntentForAction` (the
    // `this.ensureBudget(request)` before its `listForKey` for `merge-pr`),
    // i.e. inside `closeOpenShadowIntents` as called from
    // `shadowSupersedeThenAct` right after the `would-supersede` outcome was
    // journalled — the MP2 Fable review residual wording: the intent on the
    // superseded head survives the cut.
    let ticks = 0;
    const harness = makeHarness({
      records: [entry],
      journal,
      forgeResult,
      nowIso: () => {
        ticks += 1;
        return ticks < 15 ? NOW : PAST_DEADLINE;
      },
    });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(ticks).toBe(15);
    expect(result).toEqual({ outcome: 'budget-exhausted', reasonCode: null, entries: [] });
    // The `would-supersede` pair completed before the cut.
    const superseded = await harness.journal.listForKey(supersedeKey(1, HEAD12));
    expect(superseded.map((row) => row.kind)).toEqual(['intent', 'result']);
    expect(superseded[1]?.outcome).toBe('dry-run');
    expect(superseded[1]?.reasonCode).toBe('would-supersede');
    // The seeded H1 `merge-pr` intent never gained a result.
    const mergePr = await harness.journal.listForKey(mergePrKey(1, HEAD12));
    expect(mergePr.map((row) => row.kind)).toEqual(['intent']);

    // Pass 2 on the same journal, budget restored: the MP2 rule skips H1
    // (its `would-supersede` exists and the pull request has a
    // `would-already-merged` under H2), so nothing closes the intent.
    const second = makeHarness({ records: [entry], journal, forgeResult });
    const pass2 = await second.useCase.runMergePass(second.request);

    // This is the documented residual, not a guarantee: the pass completes
    // without ever acting on the leftover H1 intent.
    expect(pass2).toEqual({ outcome: 'completed', reasonCode: null, entries: [] });
    expect(second.forge.calls).toBe(0);
    const mergePrAfter = await harness.journal.listForKey(mergePrKey(1, HEAD12));
    expect(mergePrAfter.map((row) => row.kind)).toEqual(['intent']);
  });
});

describe('RunMergePassUseCase supersede close control (no budget cut)', () => {
  it('control: with budget intact the same fixture closes the H1 merge-pr intent as shadow-intent-closed', async () => {
    const { entry, journal, forgeResult } = await seedSupersedeFixture();
    const harness = makeHarness({ records: [entry], journal, forgeResult, nowIso: () => NOW });

    const result = await harness.useCase.runMergePass(harness.request);

    expect(result.outcome).toBe('completed');
    expect(result.reasonCode).toBeNull();
    // The `would-supersede` outcome is journalled on H1 either way.
    const superseded = await harness.journal.listForKey(supersedeKey(1, HEAD12));
    expect(superseded.map((row) => row.kind)).toEqual(['intent', 'result']);
    expect(superseded[1]?.reasonCode).toBe('would-supersede');
    // Without the cut, `closeOpenShadowIntents` closes the seeded intent.
    const mergePr = await harness.journal.listForKey(mergePrKey(1, HEAD12));
    expect(mergePr.map((row) => row.kind)).toEqual(['intent', 'result']);
    expect(mergePr[1]?.outcome).toBe('dry-run');
    expect(mergePr[1]?.reasonCode).toBe('shadow-intent-closed');
  });
});
