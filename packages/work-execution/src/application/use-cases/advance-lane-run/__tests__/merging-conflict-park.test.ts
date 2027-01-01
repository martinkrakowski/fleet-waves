/**
 * A conflicted open PR in `merging` parks `branch-behind` with detail
 * `pr-merge-conflict` only when two reads in the same pass agree it is conflicted
 * at the exact lane head, before `premerge` or `merge-enqueue`. One unconfirmed
 * read, an unknown or false conflict state, a different head, or a head the
 * merge queue has ever had keeps the other rules. All stores are in-memory.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { laneRunMergeEnqueueKey, laneRunPremergeKey } from '../../../../domain/lane-run-keys.js';
import type { LaneRunJournalOutcome } from '../../../../domain/lane-run-journal.js';
import type { LaneRunResultReasonCode } from '../../../../domain/lane-run-step-facts.js';
import { mayConfirmMergeConflict, mergeEnqueueStateOf } from '../../../../domain/lane-run-decider.js';
import type { LaneRunParkRequest } from '../../../ports/out/LaneRunParkNoticePort.out-port.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import type { PullRequestRef, PullRequestSnapshot, ReadPullRequestResult } from '../../../ports/out/ForgeReadPort.out-port.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../../ResumeLaneRunUseCase.use-case.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';

const ENTRY_ID = '01JB0000000000000000000099';
const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-11-25T10:00:00.000Z';
const LATER = '2026-11-25T10:00:01.000Z';
const LEASE_UNTIL = '2026-11-25T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = COMMIT.slice(0, 12);
const OTHER_COMMIT = 'b'.repeat(40);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROJECT_ID = 'project-example';
const WORK_ORDER_ID = 'wo-example-1';
const BRANCH = `fleet/${RUN_ID}`;

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
  tier: 1,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: 7,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
  branchName: BRANCH,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

function runRecord(prNumber: number | null = 7): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, prNumber });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function attemptFixture(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: COLLECTED_ARTIFACTS,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function workOrder(): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-example-1',
    laneId: 'lane-example',
    repository: 'repo-example',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'ready-to-merge',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  };
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

type ReadStep =
  | { readonly kind: 'found'; readonly number?: number; readonly state?: PullRequestSnapshot['state']; readonly conflicted?: boolean; readonly headSha?: string }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'throw' };

/** Every state of the `merge-enqueue` intent, with the result that puts it there; `null`: an intent without a result. */
const ENQUEUE_RESULTS = {
  recorded: null,
  refused: ['refused', 'merge-enqueue-refused', 'invalid-head'],
  overtaken: ['overtaken', 'intent-abandoned-by-operator', null],
  ambiguous: ['ambiguous', 'forge-ambiguous', null],
  uncertain: ['uncertain', 'unobservable', null],
  'dropped for a conflict': ['completed', 'merge-dropped', 'conflict'],
  'dropped for good': ['completed', 'merge-dropped', 'forge-error-exhausted'],
  held: ['completed', 'merge-held', 'veto-hold'],
  merged: ['completed', 'merged', null],
} as const satisfies Record<string, readonly [LaneRunJournalOutcome, LaneRunResultReasonCode, string | null] | null>;
type EnqueueState = keyof typeof ENQUEUE_RESULTS;

interface RigOptions {
  /** Per-call PR answers; the last answer repeats when further reads happen. */
  readonly answers?: readonly ReadStep[];
  /** When true, the pass starts with `premerge` already posted so `merge-enqueue` is next. */
  readonly premergePosted?: boolean;
  /** What the journal says of the `merge-enqueue` intent of this head; absent: no intent. */
  readonly enqueue?: EnqueueState;
  /** What the merge queue holds; absent: an empty queue. */
  readonly queue?: readonly MergeQueueEntryRecord[] | 'unreadable' | 'malformed' | 'not-wired';
  /** When true, the merge queue takes an enqueued head; else it answers that it is full. */
  readonly queueAccepts?: boolean;
  /** When true, every park notice request is recorded. */
  readonly notices?: LaneRunParkRequest[];
  /** The run's recorded PR number, or null to read by branch ref. */
  readonly prNumber?: number | null;
}

interface Rig {
  readonly deps: AdvanceLaneRunDependencies;
  readonly runJournal: LaneRunJournalAdapter;
  readonly reads: number;
  readonly readRefs: readonly PullRequestRef[];
  readonly premergePosts: unknown[];
  readonly enqueues: unknown[];
  readonly detailOf: () => Promise<string | null>;
  /** Every later read of the pull request gives this answer. */
  answer(step: ReadStep): void;
  /** The lane collects a new head. */
  collect(headCommit: string): Promise<void>;
  /** An operator's resume, requested and applied. */
  resume(): Promise<void>;
  advance(): Promise<unknown>;
}

function snapshot(step: Extract<ReadStep, { kind: 'found' }>): PullRequestSnapshot {
  return {
    number: step.number ?? 7,
    state: step.state ?? 'open',
    mergeState: step.conflicted === true ? 'blocked' : 'clean',
    ...(step.conflicted === undefined ? {} : { conflicted: step.conflicted as true }),
    headSha: step.headSha ?? COMMIT,
    headRef: BRANCH,
    isCrossRepository: false,
    headRepositoryOwner: 'owner-example',
    baseRef: 'main',
    mergedAtIso: null,
    closedAtIso: null,
    mergeCommitSha: null,
  };
}

function builtKey(result: { readonly ok: boolean; readonly key?: string }): string {
  expect(result.ok).toBe(true);
  if (!result.ok || result.key === undefined) {
    throw new Error('fixture must build a lane run key');
  }
  return result.key;
}

async function makeRig(options: RigOptions = {}): Promise<Rig> {
  let answers = options.answers ?? [{ kind: 'found', conflicted: true }];
  const taken: MergeQueueEntryRecord[] = [];
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const newUlid = makeUlidMinter();
  const premergePosts: unknown[] = [];
  const enqueues: unknown[] = [];
  const readRefs: PullRequestRef[] = [];
  let reads = 0;

  const record = runRecord(options.prNumber === undefined ? 7 : options.prNumber);
  expect((await runRepo.create(record)).outcome).toBe('saved');
  expect(
    (
      await runRepo.acquireLease(RUN_ID, {
        holderId: HOLDER,
        observedFence: 0,
        leaseUntilIso: LEASE_UNTIL,
        nowIso: NOW,
      })
    ).outcome,
  ).toBe('saved');
  await attemptRepo.saveAttempt(attemptFixture());

  const append = async (entry: Parameters<LaneRunJournalAdapter['append']>[0]) => {
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  };
  await append(laneRunConductEntry(newUlid(), RUN_ID, 'merging', NOW));
  const acceptKey = `${RUN_ID}/r0/accept/0@${HEAD12}`;
  await append(laneRunIntentEntry(newUlid(), RUN_ID, acceptKey, null, NOW));
  await append(laneRunResultEntry(newUlid(), RUN_ID, acceptKey, 'completed', 'accepted', NOW));
  if (options.premergePosted === true) {
    const key = builtKey(laneRunPremergeKey(RUN_ID, 0, HEAD12));
    await append(laneRunIntentEntry(newUlid(), RUN_ID, key, null, NOW));
    await append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', 'premerge-success', NOW));
  }
  if (options.enqueue !== undefined) {
    const key = builtKey(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12));
    await append(laneRunIntentEntry(newUlid(), RUN_ID, key, ENTRY_ID, NOW));
    const settled = ENQUEUE_RESULTS[options.enqueue];
    // A handed-over ambiguous enqueue is ambiguous first, and then abandoned by the operator's resume.
    if (options.enqueue === 'overtaken') {
      await append(laneRunResultEntry(newUlid(), RUN_ID, key, 'ambiguous', 'forge-ambiguous', NOW));
    }
    if (settled !== null) {
      await append(laneRunResultEntry(newUlid(), RUN_ID, key, settled[0], settled[1], NOW, settled[2]));
    }
  }

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    newUlid,
    autoMergeEnabled: true,
    artifactPort: {
      readBriefManifest: async () => JSON.stringify({}),
      readBriefFile: async () => '# brief\n',
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: attemptFixture(),
        status: {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        },
      }),
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async (id) => workOrderWithId(id) },
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request) => {
        premergePosts.push(request);
        return { outcome: 'executed', headSha: COMMIT };
      },
    },
    enqueueMerge: {
      enqueue: async (request) => {
        enqueues.push(request);
        if (options.queueAccepts === true) {
          const entry = queueEntry({ entryId: request.entryId, headOid: request.headOid });
          taken.push(entry);
          return { outcome: 'created', entries: [...taken], record: entry };
        }
        return { outcome: 'refused', reason: 'queue-full' };
      },
    },
    ...(options.queue === 'not-wired'
      ? {}
      : {
          mergeQueue: {
            listMergeEntries: async () => {
              if (options.queue === 'unreadable') {
                throw new Error('queue read failed');
              }
              return options.queue === 'malformed'
                ? [{ entryId: ENTRY_ID } as unknown as MergeQueueEntryRecord]
                : options.queue === 'not-wired' ? [] : [...(options.queue ?? []), ...taken];
            },
          },
        }),
    ...(options.notices === undefined
      ? {}
      : {
          parkNotice: {
            recordParkAttention: async (request: LaneRunParkRequest) => {
              options.notices?.push(request);
              return { outcome: 'recorded' as const };
            },
            askParkQuestion: async () => ({ outcome: 'refused' as const, reason: 'not-used' }),
            findParkQuestion: async () => ({ outcome: 'not-found' as const }),
          },
        }),
    forgeRepository: { owner: 'owner-example', repo: 'repo-example' },
    forgeRead: {
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
      readPullRequest: async (request): Promise<ReadPullRequestResult> => {
        const index = Math.min(reads, answers.length - 1);
        reads += 1;
        readRefs.push(request.ref);
        const step = answers[index] ?? answers[0]!;
        if (step.kind === 'throw') {
          throw new Error('forge read failed');
        }
        if (step.kind === 'unavailable') {
          return { outcome: 'unavailable', reason: 'forge-failed' };
        }
        return { outcome: 'found', pullRequest: snapshot(step) };
      },
    },
    ciState: { readHeadCiState: async (request) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }) },
  };

  return {
    deps,
    runJournal,
    get reads() {
      return reads;
    },
    readRefs,
    premergePosts,
    enqueues,
    detailOf: async () => {
      const entries = await runJournal.listForRun(RUN_ID);
      return entries.find((entry) => entry.kind === 'result' && entry.reasonCode === 'park-labelled')?.detail ?? null;
    },
    answer: (step) => {
      answers = [step];
      reads = 0;
    },
    collect: async (headCommit) => {
      await attemptRepo.saveAttempt({ ...attemptFixture(), revision: 1, artifacts: { ...COLLECTED_ARTIFACTS, headCommit, commitsSinceBase: [headCommit] } });
    },
    resume: async () => {
      const resume = new ResumeLaneRunUseCase({ runRepo, runJournal, newUlid });
      const requested = await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: newUlid(), nowIso: LATER });
      expect(requested.outcome).toBe('resume-recorded');
      const applied = await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: LATER });
      expect(applied).toMatchObject({ outcome: 'resumed', to: 'merging' });
    },
    advance: () =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso: LATER,
      }),
  };
}

function workOrderWithId(id: string): WorkOrderRecord {
  return { ...workOrder(), id };
}

function queueEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: ENTRY_ID,
    repository: { owner: 'owner-example', repo: 'repo-example' },
    repoDigest: 'a'.repeat(64),
    pullRequest: 7,
    headOid: COMMIT,
    state: 'queued',
    reason: null,
    attempt: 1,
    notBeforeIso: null,
    enqueuedAtIso: NOW,
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: RUN_ID,
    attemptId: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    tier: 1,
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

const CONFLICTED: ReadStep = { kind: 'found', conflicted: true };

describe('merging conflict park', () => {
  it('does not park when the second read does not confirm the conflict', async () => {
    const secondAnswers: readonly ReadStep[] = [
      { kind: 'found', conflicted: false },
      { kind: 'found' },
      { kind: 'throw' },
      { kind: 'unavailable' },
      { kind: 'found', conflicted: true, headSha: OTHER_COMMIT },
      { kind: 'found', number: 8, conflicted: true },
    ];
    for (const second of secondAnswers) {
      const rig = await makeRig({ premergePosted: true, answers: [CONFLICTED, second] });
      const result = await rig.advance();
      expect(result).toMatchObject({ outcome: 'waiting', reason: 'merge-train' });
      expect(rig.reads).toBe(2);
      expect(rig.premergePosts).toEqual([]);
      expect(rig.enqueues).toHaveLength(1);
      expect(await rig.detailOf()).toBeNull();
    }
  });

  it('parks branch-behind with pr-merge-conflict detail when a second read confirms the conflict', async () => {
    for (const premergePosted of [false, true]) {
      for (const prNumber of [7, null]) {
        const rig = await makeRig({ premergePosted, prNumber, answers: [CONFLICTED, CONFLICTED] });
        const result = await rig.advance();
        expect(result).toMatchObject({ outcome: 'parked', reason: 'branch-behind', qualifier: null });
        expect(rig.reads).toBe(2);
        expect(rig.readRefs[1]).toEqual({ kind: 'number', number: 7 });
        expect(rig.premergePosts).toEqual([]);
        expect(rig.enqueues).toEqual([]);
        expect(await rig.detailOf()).toBe('pr-merge-conflict');
      }
    }
  });

  it('keeps existing behaviour when conflicted is unknown, false, or on a different headSha', async () => {
    const firstAnswers: readonly ReadStep[] = [
      { kind: 'found' },
      { kind: 'found', conflicted: false },
      { kind: 'found', conflicted: true, headSha: OTHER_COMMIT },
    ];
    for (const first of firstAnswers) {
      const rig = await makeRig({ premergePosted: true, answers: [first] });
      const result = await rig.advance();
      expect(result).toMatchObject({ outcome: 'waiting', reason: 'merge-train' });
      expect(rig.reads).toBe(1);
      expect(rig.enqueues).toHaveLength(1);
      expect(await rig.detailOf()).toBeNull();
    }
    // A head already in the merge queue is left to the queue, even when its
    // first read reports a conflict at the exact head.
    const queued = await makeRig({ premergePosted: true, enqueue: 'recorded', queue: [queueEntry()], answers: [CONFLICTED] });
    expect(await queued.advance()).toMatchObject({ outcome: 'waiting', reason: 'merge-train' });
    expect(queued.reads).toBe(1);
    expect(queued.enqueues).toEqual([]);
    expect(await queued.detailOf()).toBeNull();
  });

  it('parks branch-behind with pr-merge-conflict detail when a refused enqueue never queued the head', async () => {
    // A finalized refused enqueue is stuck, not queued: the queue never holds the
    // head, so the confirmed conflict parks it instead of the refused step.
    const rig = await makeRig({ premergePosted: true, enqueue: 'refused', answers: [CONFLICTED, CONFLICTED] });
    const result = await rig.advance();
    expect(result).toMatchObject({ outcome: 'parked', reason: 'branch-behind', qualifier: null });
    expect(rig.reads).toBe(2);
    expect(rig.premergePosts).toEqual([]);
    expect(rig.enqueues).toEqual([]);
    expect(await rig.detailOf()).toBe('pr-merge-conflict');
  });

  it('keeps the refused enqueue park when the conflict is not confirmed', async () => {
    for (const first of [{ kind: 'found', conflicted: false } as const, { kind: 'found' } as const]) {
      const rig = await makeRig({ premergePosted: true, enqueue: 'refused', answers: [first] });
      expect(await rig.advance()).toMatchObject({ outcome: 'parked', reason: 'step-refused', qualifier: 'merge-enqueue' });
      expect(rig.reads).toBe(1);
      expect(rig.enqueues).toEqual([]);
      expect(await rig.detailOf()).toBeNull();
    }
    // A second read that does not confirm the conflict never parks as a conflict
    // either: the refused enqueue keeps its own park.
    const unconfirmed = await makeRig({
      premergePosted: true,
      enqueue: 'refused',
      answers: [CONFLICTED, { kind: 'found', conflicted: false }],
    });
    expect(await unconfirmed.advance()).toMatchObject({ outcome: 'parked', reason: 'step-refused', qualifier: 'merge-enqueue' });
    expect(unconfirmed.reads).toBe(2);
    expect(await unconfirmed.detailOf()).toBeNull();
  });

  const PARKED_CONFLICT = { outcome: 'parked', reason: 'branch-behind', qualifier: null };
  const IN_QUEUE = { outcome: 'waiting', reason: 'merge-train' };
  const REFUSED = { outcome: 'parked', reason: 'step-refused', qualifier: 'merge-enqueue' };
  const AMBIGUOUS = { outcome: 'parked', reason: 'ambiguous', qualifier: 'merge-enqueue' };
  const settled = (reasonCode: string, detail: string | null) => ({ outcome: 'acted', step: 'merge-enqueue', reasonCode, detail });

  /** No row of this pull request at this head. */
  const NO_ROW = {
    'an empty queue': [],
    'an entry for another head': [queueEntry({ headOid: OTHER_COMMIT })],
    'an entry for another pull request': [queueEntry({ pullRequest: 8 })],
    'an entry of another repository': [queueEntry({ repository: { owner: 'owner-example', repo: 'other-example' } })],
  } as const;
  /** A row of this head in any state, or a queue that cannot be read. */
  const ROW_OR_UNKNOWN = {
    queued: [queueEntry()],
    merging: [queueEntry({ state: 'merging' })],
    held: [queueEntry({ state: 'parked', reason: 'veto-hold' })],
    merged: [queueEntry({ state: 'merged' })],
    dropped: [queueEntry({ state: 'dropped', reason: 'conflict' })],
    superseded: [queueEntry({ state: 'superseded' })],
    'queue unreadable': 'unreadable',
    'row unreadable': 'malformed',
  } as const;
  type QueueState = keyof typeof ROW_OR_UNKNOWN;

  /** The outcome of each enqueue intent without a row, and with each queue state; a single outcome holds for all of them. */
  const TABLE: readonly {
    readonly enqueue: EnqueueState | 'none';
    readonly noRow: object;
    readonly others: object;
    readonly except?: Partial<Record<QueueState, object>>;
    /** The queue's own answer parks the run: one forge read, with or without a row. */
    readonly parksOnDrop?: true;
  }[] = [
    { enqueue: 'none', noRow: PARKED_CONFLICT, others: IN_QUEUE },
    {
      enqueue: 'recorded', noRow: PARKED_CONFLICT, others: IN_QUEUE,
      except: {
        held: settled('merge-held', 'veto-hold'),
        merged: settled('merged', null),
        dropped: settled('merge-dropped', 'conflict'),
      },
    },
    { enqueue: 'refused', noRow: PARKED_CONFLICT, others: REFUSED },
    { enqueue: 'overtaken', noRow: PARKED_CONFLICT, others: REFUSED },
    { enqueue: 'ambiguous', noRow: AMBIGUOUS, others: AMBIGUOUS },
    { enqueue: 'uncertain', noRow: AMBIGUOUS, others: AMBIGUOUS },
    { enqueue: 'dropped for a conflict', noRow: PARKED_CONFLICT, others: PARKED_CONFLICT, parksOnDrop: true },
    { enqueue: 'dropped for good', noRow: REFUSED, others: REFUSED },
    { enqueue: 'held', noRow: { outcome: 'parked', reason: 'owner-merge' }, others: { outcome: 'parked', reason: 'owner-merge' } },
    { enqueue: 'merged', noRow: { outcome: 'waiting', reason: 'facts-inconsistent' }, others: { outcome: 'waiting', reason: 'facts-inconsistent' } },
  ];

  it('the table names every enqueue state', () => {
    expect(TABLE.map((row) => row.enqueue)).toEqual(['none', ...Object.keys(ENQUEUE_RESULTS)]);
  });

  for (const { enqueue, noRow, others, except, parksOnDrop } of TABLE) {
    const options = { premergePosted: true, answers: [CONFLICTED], ...(enqueue === 'none' ? {} : { enqueue }) };
    const parks = noRow === PARKED_CONFLICT;
    it(`${parks ? 'parks the conflict' : 'keeps the other rules'} without a row for the head, enqueue intent: ${enqueue}`, async () => {
      for (const [name, queue] of Object.entries(NO_ROW)) {
        const rig = await makeRig({ ...options, queue });
        expect(await rig.advance(), name).toMatchObject(noRow);
        expect(rig.reads, name).toBe(parks && !parksOnDrop ? 2 : 1);
        expect(await rig.detailOf(), name).toBe(parks ? 'pr-merge-conflict' : null);
        expect(rig.enqueues, name).toEqual([]);
      }
    });

    it(`${parksOnDrop ? 'parks the conflict' : 'keeps the other rules'} with a row for the head or an unknown queue, enqueue intent: ${enqueue}`, async () => {
      for (const name of Object.keys(ROW_OR_UNKNOWN) as QueueState[]) {
        const rig = await makeRig({ ...options, queue: ROW_OR_UNKNOWN[name] });
        expect(await rig.advance(), name).toMatchObject(except?.[name] ?? others);
        expect(rig.reads, name).toBe(1);
        expect(await rig.detailOf(), name).toBe(parksOnDrop ? 'pr-merge-conflict' : null);
      }
    });
  }

  it('allows the confirmation only for a head the queue never had', () => {
    const states = ['none', 'open', 'refused', 'overtaken', 'ambiguous', 'answered'] as const;
    expect(states.map((state) => mayConfirmMergeConflict(state, 'none'))).toEqual([true, true, true, true, false, false]);
    for (const state of states) {
      expect(mayConfirmMergeConflict(state, 'row'), state).toBe(false);
      expect(mayConfirmMergeConflict(state, 'unreadable'), state).toBe(false);
    }
  });

  it('a drop of the head in an earlier round still counts, another head does not', () => {
    const key = builtKey(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12));
    const later = builtKey(laneRunMergeEnqueueKey(RUN_ID, 1, HEAD12));
    const entries = [
      laneRunIntentEntry('01JB0000000000000000000081', RUN_ID, key, ENTRY_ID, NOW),
      laneRunResultEntry('01JB0000000000000000000082', RUN_ID, key, 'completed', 'merge-dropped', NOW, 'conflict'),
      laneRunIntentEntry('01JB0000000000000000000083', RUN_ID, later, ENTRY_ID, NOW),
    ];
    expect(mergeEnqueueStateOf(entries, RUN_ID, HEAD12)).toBe('answered');
    expect(mergeEnqueueStateOf(entries, RUN_ID, OTHER_COMMIT.slice(0, 12))).toBe('none');
  });

  for (const enqueue of [undefined, 'recorded'] as const) {
    const name = enqueue === undefined ? 'no enqueue intent' : 'an open enqueue intent';
    it(`enqueues the same head exactly once after the conflict is solved and the run resumed, with ${name}`, async () => {
      const rig = await makeRig({ premergePosted: true, enqueue, queueAccepts: true });
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      rig.answer({ kind: 'found', conflicted: false });
      await rig.resume();
      for (let pass = 0; pass < 3; pass += 1) {
        expect(await rig.advance()).toMatchObject(IN_QUEUE);
      }
      expect(rig.enqueues).toHaveLength(1);
      expect(rig.enqueues[0]).toMatchObject({ headOid: COMMIT });
    });

    it(`never enqueues the old head when the lane has a new one after the resume, with ${name}`, async () => {
      const rig = await makeRig({ premergePosted: true, enqueue, queueAccepts: true });
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      rig.answer({ kind: 'found', conflicted: false, headSha: OTHER_COMMIT });
      await rig.collect(OTHER_COMMIT);
      await rig.resume();
      const results: unknown[] = [];
      for (let pass = 0; pass < 2; pass += 1) {
        results.push(await rig.advance());
      }
      expect(results).toContainEqual(expect.objectContaining({ outcome: 'entered', state: 'gating' }));
      expect(rig.enqueues).toEqual([]);
    });

    it(`gates a new lane head that the pull request does not have yet after the resume, with ${name}`, async () => {
      const rig = await makeRig({ premergePosted: true, enqueue, queueAccepts: true });
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      await rig.collect(OTHER_COMMIT);
      await rig.resume();
      const results = [await rig.advance(), await rig.advance()];
      expect(results).toContainEqual(expect.objectContaining({ outcome: 'entered', state: 'gating' }));
      expect(rig.enqueues).toEqual([]);
    });

    it(`never enqueues the old head when only the pull request has a new one after the resume, with ${name}`, async () => {
      const rig = await makeRig({ premergePosted: true, enqueue, queueAccepts: true });
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      rig.answer({ kind: 'found', conflicted: false, headSha: OTHER_COMMIT });
      await rig.resume();
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      expect(await rig.advance()).toMatchObject({ outcome: 'waiting', reason: 'parked' });
      expect(rig.enqueues).toEqual([]);
    });

    it(`ends merged when the pull request is merged while the run is parked, with ${name}`, async () => {
      const rig = await makeRig({ premergePosted: true, enqueue, queueAccepts: true });
      expect(await rig.advance()).toMatchObject(PARKED_CONFLICT);
      rig.answer({ kind: 'found', state: 'merged' });
      expect(await rig.advance()).toMatchObject({ outcome: 'entered', state: 'merged' });
      expect(rig.enqueues).toEqual([]);
    });
  }

  it('parks the conflict where no merge queue is wired', async () => {
    const rig = await makeRig({ premergePosted: true, queue: 'not-wired', answers: [CONFLICTED] });
    expect(await rig.advance()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
  });

  it('never enqueues the head again while the conflict park stands over an open enqueue intent', async () => {
    const rig = await makeRig({ premergePosted: true, enqueue: 'recorded', answers: [CONFLICTED] });
    expect(await rig.advance()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(await rig.advance()).toMatchObject({ outcome: 'waiting', reason: 'parked' });
    expect(rig.enqueues).toEqual([]);
  });

  it('names the conflict in the park notice', async () => {
    const notices: LaneRunParkRequest[] = [];
    const rig = await makeRig({ premergePosted: true, notices, answers: [CONFLICTED] });
    await rig.advance();
    expect(notices.map(({ reason, qualifier }) => ({ reason, qualifier }))).toEqual([
      { reason: 'branch-behind', qualifier: 'pr-merge-conflict' },
    ]);
  });
});
