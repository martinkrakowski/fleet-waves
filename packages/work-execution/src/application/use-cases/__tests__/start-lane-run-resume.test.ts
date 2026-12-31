// Salvage-resume execution path of `StartLaneRunUseCase`, on the real in-memory run, attempt,
// reservation and journal stores, so every write passes their own rules. A test may put one step on
// a hook that fails, answers for it or lets another call run in between. No subprocess, no network.

import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { StartLaneRunUseCase } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunDependencies } from '../StartLaneRunUseCase.use-case.js';
import { CancelPreparedAttemptUseCase } from '../CancelPreparedAttemptUseCase.use-case.js';
import { CRASHED_START_GRACE_MINUTES } from '../../ports/in/InspectLaneRunsPort.in-port.js';
import type { StartLaneRunRequest, StartLaneRunResult } from '../../ports/in/StartLaneRunPort.in-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { findOpenStartResumeKeysForRun } from '../start-lane-run-resume-guard.js';
import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { CheckoutExistingBranchWorktreeRequest } from '../../ports/out/WorkspacePort.out-port.js';
import type { LaneRunFirstReservationRequest } from '../../ports/out/LaneRunStartCapacityPort.out-port.js';
import { laneRunStartResumeKey } from '../../../domain/lane-run-keys.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000001';
const OLD_RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000002';
const ATTEMPT_ID = 'attempt-salvage-1';
const NOW = '2026-10-28T10:00:00.000Z';
const LATER = '2026-10-28T10:01:00.000Z';
const FROM_HEAD = 'a'.repeat(40);
const MAIN_TIP = 'b'.repeat(40);
const FROM_BRANCH = 'fleet/' + OLD_RUN_ID;
const RESCUE_BRANCH = 'fleet/rescue-branch-1';
const HOST_NAME = 'lane-salvage';
const CLONE_PATH = '/fleet-salvage/clone';
const WORKTREE_PATH = '/fleet-salvage/worktrees/' + RUN_ID;
const WORK_ORDER_ID = 'wo-salvage-1';
const PROJECT_ID = 'project-salvage-1';
const REPOSITORY = 'https://example.invalid/salvage.git';
const POLICY = 'fleet-v2-policy-2026-10-29';
const OWNED_PATHS = ['packages/work-execution/src/application/use-cases'];
const DIGEST = simpleDeterministicHexDigest;

const STARTED = {
  outcome: 'started', runId: RUN_ID, attemptId: ATTEMPT_ID, hostName: HOST_NAME, worktreePath: WORKTREE_PATH,
};
const CONFLICT = { outcome: 'refused', reason: 'idempotency-conflict' };
const incomplete = (step: string, reason: string) => ({
  outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step, reason,
});

const BRIEF = {
  workOrderId: WORK_ORDER_ID, projectId: PROJECT_ID, taskId: 'task-salvage-1', laneId: 'lane-salvage-1',
  repository: REPOSITORY, baseCommit: FROM_HEAD, policyRevision: POLICY,
  modelAssignment: { model: 'model-fix-1', variant: 'low', fallbackModel: 'model-fallback', seatTool: 'opencode' },
  proseMarkdown: '# Task\n\nOriginal lane brief.\n', independentReviewer: 'reviewer-independent',
  ownedPaths: OWNED_PATHS, allowedPathPrefixes: OWNED_PATHS,
  permissions: [], acceptanceChecks: [], expectedArtifacts: [], ownerDecisionReferences: [], contextDecisions: [],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }] },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-first', tool: 'opencode' }],
    fix: [
      { id: 'fx-1', model: 'model-fix-1', tool: 'opencode', variant: 'low' },
      { id: 'fx-2', model: 'model-fix-2', tool: 'opencode' },
    ],
    review: [],
  },
  stepLimit: 40, timeLimitSeconds: 2700, resourceBounds: {},
  prNotes: { hardToUndo: 'The PR merges automatically', assumptions: 'The base is main', challengeThis: 'The merge' },
};

const HANDOVER = { status: 'read', markdown: '# Handover\n\nContinue from the failing gate.\n' };
const RESUME = { fromBranch: FROM_BRANCH, fromHead: FROM_HEAD, handover: HANDOVER };

const REQUEST = {
  runId: RUN_ID, attemptId: ATTEMPT_ID, tier: 2, runPolicyRevision: POLICY, brief: BRIEF, nowIso: NOW, resume: RESUME,
};

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID, projectId: PROJECT_ID, taskId: BRIEF.taskId, laneId: BRIEF.laneId, repository: REPOSITORY,
  baseCommit: MAIN_TIP, ownedPaths: OWNED_PATHS, policyRevision: POLICY, prerequisiteWorkOrderIds: [],
  state: 'approved', revision: 1, createdAtIso: NOW, updatedAtIso: NOW,
};

const STOPPED_RUN: LaneRunRecord = {
  version: 1, runId: OLD_RUN_ID, workOrderId: WORK_ORDER_ID, tier: 2, seatPlanRef: 'c'.repeat(64),
  cursors: { 'first-pass': null, fix: null, review: null }, round: 0, attemptIds: ['attempt-old-1'],
  prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: POLICY,
  branchName: FROM_BRANCH, baseBranch: 'main',
};

/** Ids of seeded entries live far from the ids minted during a start. */
let seeded = 0;
function journalEntry(overrides: Partial<LaneRunJournalEntryRecord>): LaneRunJournalEntryRecord {
  seeded += 1;
  return {
    version: 1,
    entryId: '01J' + '9'.repeat(20) + String(seeded).padStart(3, '0'),
    kind: 'intent', key: null, runId: OLD_RUN_ID, recordedAtIso: NOW, mode: null, expectedRevision: null,
    mintedId: null, outcome: null, reasonCode: null, detail: null, grantId: null, state: null,
    ...overrides,
  };
}

function resumeKey(ordinal: number, head = FROM_HEAD): string {
  const key = laneRunStartResumeKey(DIGEST(FROM_BRANCH).slice(0, 12), head.slice(0, 12), ordinal);
  if (!key.ok) {
    throw new Error('test fixture: start-resume key refused');
  }
  return key.key;
}

const otherIntent = () => journalEntry({ key: resumeKey(0), runId: OTHER_RUN_ID, mintedId: 'req:' + 'e'.repeat(64) });

type Step =
  | 'getRun' | 'forRun' | 'forKey' | 'workOrder' | 'reserve' | 'intent' | 'baseTip'
  | 'checkout' | 'brief' | 'saveAttempt' | 'createRun' | 'close';
/** Runs instead of one step, once: it may fail, answer, or do the `real` step itself. */
type Hook = (real: () => Promise<unknown>) => unknown;

async function harness(options: {
  runs?: readonly LaneRunRecord[]; entries?: readonly LaneRunJournalEntryRecord[]; without?: 'append' | 'checkout';
  /** `policy.conductor.laneRepository`, read at each start. */
  laneRepository?: () => 'worktree' | 'own';
} = {}) {
  const journal = new LaneRunJournalAdapter();
  const runs = new LaneRunRepositoryAdapter();
  const attempts = new AttemptRepositoryAdapter();
  const slots = new ExecutionJournalAdapter();
  const once: Partial<Record<Step, Hook>> = {};
  const calls: Step[] = [];
  const state = {
    workOrder: WORK_ORDER,
    clones: { [HOST_NAME]: { path: CLONE_PATH, worktreeRoot: '/fleet-salvage/worktrees' } } as Record<string, unknown>,
    barredSeats: [] as readonly string[],
    checkouts: [] as CheckoutExistingBranchWorktreeRequest[],
    briefs: [] as PrepareBriefPackageUseCaseRequest[],
  };
  const at = async (step: Step, real: () => Promise<unknown>): Promise<unknown> => {
    calls.push(step);
    const hook = once[step];
    delete once[step];
    return hook === undefined ? await real() : await hook(real);
  };
  const seed = async (entry: LaneRunJournalEntryRecord) => {
    expect((await journal.append(entry)).outcome).toBe('appended');
  };
  for (const run of options.runs ?? [STOPPED_RUN]) {
    expect((await runs.create(run)).outcome).toBe('saved');
  }
  for (const entry of [journalEntry({ kind: 'conduct', state: 'stopped' }), ...(options.entries ?? [])]) {
    await seed(entry);
  }
  const reserveFirst = async ({ attemptId, workOrderId, nowIso }: LaneRunFirstReservationRequest) => {
    const place = {
      hostName: HOST_NAME, hostKind: 'opencode', worktreePath: WORKTREE_PATH, transport: 'local', sshAlias: null, port: 4001,
    } as const;
    const reserved = await slots.reserveCapacityAtomically({
      attemptId,
      maxSlots: 4,
      record: {
        ...place, id: 'res-' + String(calls.length), attemptId, workOrderId,
        hostId: HOST_NAME, held: true, seatTool: 'opencode', reservedAtIso: nowIso, releasedAtIso: null,
      },
    });
    return reserved.outcome === 'reserved'
      ? { outcome: 'reserved', ...place }
      : { outcome: 'refused', reason: 'reserve-refused' };
  };
  let minted = 0;
  const unasked = async (): Promise<never> => expect.fail('the lane repository port was asked');
  const deps = {
    isProxy: types.isProxy,
    salvageResume: { enabled: true },
    get laneRepository() { return options.laneRepository?.(); },
    // A start from an existing branch asks this port nothing.
    laneRepositoryPort: { readLaneFolder: unasked, createLaneRepository: unasked },
    computeDigest: DIGEST,
    halt: { read: async () => ({ state: 'clear', record: null }) },
    workOrderRepo: { findWorkOrderById: () => at('workOrder', async () => state.workOrder) },
    profileRead: {
      readProjectProfile: async () => ({
        projectId: PROJECT_ID, status: 'active', repository: REPOSITORY, clones: state.clones, gateProcedures: [], revision: 1,
      }),
    },
    freeSeatBar: async () => state.barredSeats,
    runRepo: {
      get: (runId: string) => at('getRun', () => runs.get(runId)),
      list: () => runs.list(),
      create: (record: LaneRunRecord) => at('createRun', () => runs.create(record)),
    },
    attemptRepo: {
      findAttemptById: (id: string) => attempts.findAttemptById(id),
      saveAttempt: (record: Parameters<typeof attempts.saveAttempt>[0]) =>
        at('saveAttempt', () => attempts.saveAttempt(record)),
    },
    capacity: {
      hostServesProject: () => ({ serves: true }),
      reserveFirst: (request: LaneRunFirstReservationRequest) => at('reserve', () => reserveFirst(request)),
    },
    executionJournal: slots,
    workspace: {
      resolveBaseTip: () => at('baseTip', async () => ({ outcome: 'resolved', tip: MAIN_TIP })),
      ...(options.without === 'checkout' ? {} : {
        checkoutExistingBranchWorktree: (request: CheckoutExistingBranchWorktreeRequest) => {
          state.checkouts.push(request);
          return at('checkout', async () => ({ outcome: 'prepared' }));
        },
      }),
    },
    prepareBrief: {
      prepareBriefPackage: (request: PrepareBriefPackageUseCaseRequest) => {
        state.briefs.push(request);
        return at('brief', async () => ({
          outcome: 'prepared',
          prepared: {
            attemptId: request.attemptId, briefDigest: 'd'.repeat(64), selectedKnowledgeVersions: [],
            prosePath: WORKTREE_PATH + '/brief.md', manifestPath: WORKTREE_PATH + '/manifest.json',
          },
        }));
      },
    },
    cancelPreparedAttempt: new CancelPreparedAttemptUseCase({ attemptRepo: attempts, journal: slots }),
    runJournal: {
      listForRun: (runId: string) => at('forRun', () => journal.listForRun(runId)),
      listForRuns: (runIds: readonly string[]) => journal.listForRuns(runIds),
      listForKey: (key: string) => at('forKey', () => journal.listForKey(key)),
      ...(options.without === 'append' ? {} : {
        append: (entry: LaneRunJournalEntryRecord) =>
          at(entry.kind === 'result' ? 'close' : 'intent', () => journal.append(entry)),
      }),
    },
    newEntryId: () => '01JB' + String((minted += 1)).padStart(22, '0'),
  } as unknown as StartLaneRunDependencies;
  const useCase = new StartLaneRunUseCase(deps);
  return {
    once, state, attempts, useCase, seed,
    count: (step: Step) => calls.filter((call) => call === step).length,
    start: (overrides: Record<string, unknown> = {}): Promise<StartLaneRunResult> =>
      useCase.startLaneRun({ ...REQUEST, ...overrides } as unknown as StartLaneRunRequest),
    run: (runId = RUN_ID) => runs.get(runId),
    held: async () => (await slots.listActiveReservations()).map((slot) => slot.attemptId),
    release: () => slots.releaseCapacityReservation(ATTEMPT_ID, NOW),
    entries: (ordinal = 0) => journal.listForKey(resumeKey(ordinal)),
    runEntries: () => journal.listForRun(RUN_ID),
    openKeys: async () => findOpenStartResumeKeysForRun(await journal.listForRun(RUN_ID)),
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

const fail: Hook = () => {
  throw new Error('store crashed');
};
const answer = (value: unknown): Hook => () => value;

/** Starts one call and holds it inside its checkout until `finish` is called. */
async function startHeldInCheckout(h: Harness) {
  let resume = () => {};
  const mayFinish = new Promise<void>((resolve) => { resume = resolve; });
  let first: Promise<StartLaneRunResult> | undefined;
  await new Promise<void>((entered) => {
    h.once.checkout = async (real) => {
      entered();
      await mayFinish;
      return await real();
    };
    first = h.start();
  });
  const finish = () => {
    resume();
    return first!;
  };
  return { finish };
}

/** Two calls that both read an empty key: the first is in its checkout before the second goes on. */
async function startSecondAfterFirstInCheckout(h: Harness, overrides?: Record<string, unknown>, intent?: Hook) {
  let first: Awaited<ReturnType<typeof startHeldInCheckout>> | undefined;
  h.once.workOrder = async (real) => {
    first = await startHeldInCheckout(h);
    h.once.intent = intent;
    return await real();
  };
  const second = await h.start(overrides);
  return { second, finishFirst: () => first!.finish() };
}

describe('StartLaneRunUseCase salvage-resume execution', () => {
  it('starts a salvage run on an existing conductor branch, preserves the stopped run, and records fix attempt 1', async () => {
    const h = await harness();
    const stopped = await h.run(OLD_RUN_ID);
    expect(await h.start()).toEqual(STARTED);
    expect(await h.run(OLD_RUN_ID)).toEqual(stopped);
    expect(await h.run()).toMatchObject({
      branchName: FROM_BRANCH, resumedFromRunId: OLD_RUN_ID, attemptIds: [ATTEMPT_ID],
    });
    expect(await h.attempts.findAttemptById(ATTEMPT_ID)).toMatchObject({
      kind: 'fix', fixNumber: 1, priorAttemptId: null, resumedFromHead: FROM_HEAD,
      seatSelection: { role: 'fix', seatId: 'fx-1' },
    });
    expect(h.state.checkouts).toEqual([{
      clonePath: CLONE_PATH, worktreePath: WORKTREE_PATH, branch: FROM_BRANCH, expectedHead: FROM_HEAD,
      recordedHost: { kind: 'opencode', hostName: HOST_NAME, host: null, remotePort: 4001, agent: null, model: null, variant: null },
    }]);
    expect(h.state.briefs[0]).toMatchObject({ seatRole: 'fix', baseCommit: MAIN_TIP });
    expect(h.state.briefs[0]?.proseMarkdown).toContain('Continue from the failing gate.');
    expect((await h.entries()).map((entry) => [entry.kind, entry.outcome, entry.reasonCode, entry.mintedId])).toEqual([
      ['intent', null, null, expect.stringMatching(/^req:[0-9a-f]+$/)],
      ['result', 'completed', 'started', null],
    ]);
    expect(await h.held()).toEqual([ATTEMPT_ID]);
  });

  it('refuses a new salvage start that asks for a lane repository of its own, and still answers one that has started', async () => {
    let setting: 'worktree' | 'own' = 'own';
    const h = await harness({ laneRepository: () => setting });
    expect(await h.start()).toEqual({
      outcome: 'refused', reason: 'lane-repository-not-built',
      detail: "a start from an existing branch cannot make policy.conductor.laneRepository 'own' yet; set it to 'worktree' or remove it",
    });
    expect((['reserve', 'intent', 'checkout', 'saveAttempt', 'createRun'] as const).map(h.count)).toEqual([0, 0, 0, 0, 0]);
    setting = 'worktree';
    expect(await h.start()).toEqual(STARTED);
    setting = 'own';
    expect(await h.start()).toEqual(STARTED);
    expect(h.count('checkout')).toBe(1);
  });

  it.each(['checkout', 'brief', 'saveAttempt', 'createRun'] as const)('goes on in its worktree when the setting asks for a lane repository after a stop at %s', async (step) => {
    let setting: 'worktree' | 'own' = 'worktree';
    const h = await harness({ laneRepository: () => setting });
    h.once[step] = () => { throw new Error('stopped'); };
    expect(await h.start()).toMatchObject({ outcome: 'incomplete' });
    setting = 'own';
    expect(await h.start()).toEqual(STARTED);
    expect(Object.hasOwn((await h.attempts.findAttemptById(ATTEMPT_ID)) ?? { laneFolder: null }, 'laneFolder')).toBe(false);
  });

  it('omits resumedFromRunId for a non-run conductor branch', async () => {
    const h = await harness();
    expect(await h.start({ resume: { ...RESUME, fromBranch: RESCUE_BRANCH } })).toEqual(STARTED);
    const created = await h.run();
    expect(created?.branchName).toBe(RESCUE_BRANCH);
    expect(Object.hasOwn(created ?? {}, 'resumedFromRunId')).toBe(false);
    expect(h.state.checkouts[0]?.branch).toBe(RESCUE_BRANCH);
  });

  it('recovers across every crash point between start-resume intent and result without registering twice', async () => {
    const lostAnswer: Hook = async (real) => {
      await real();
      throw new Error('answer lost');
    };
    const rejected = answer({ outcome: 'rejected', reason: 'prose refused' });
    // The step, its fault, the open intents and slots after it, and how often the crashed start and
    // its retry together reserve, check out, save the attempt and create the run.
    const crashes: readonly (readonly [Step, Hook, number, number, readonly number[]])[] = [
      ['intent', fail, 0, 1, [1, 1, 1, 1]],
      ['intent', lostAnswer, 1, 1, [1, 1, 1, 1]],
      ['checkout', fail, 1, 1, [1, 2, 1, 1]],
      ['brief', fail, 1, 1, [1, 2, 1, 1]],
      ['brief', rejected, 1, 0, [2, 2, 1, 1]],
      ['saveAttempt', fail, 1, 1, [1, 2, 2, 1]],
      ['saveAttempt', lostAnswer, 1, 1, [1, 2, 2, 1]],
      ['createRun', fail, 1, 1, [1, 2, 2, 2]],
      ['close', fail, 1, 1, [1, 1, 1, 1]],
    ];
    for (const [index, [step, fault, open, slots, counts]] of crashes.entries()) {
      const label = `${step} #${index}`;
      const h = await harness();
      h.once[step] = fault;
      expect((await h.start()).outcome, label).toBe('incomplete');
      expect(await h.openKeys(), label).toHaveLength(open);
      expect(await h.held(), label).toHaveLength(slots);
      const done = async () => {
        expect((['reserve', 'checkout', 'saveAttempt', 'createRun'] as const).map(h.count), label).toEqual(counts);
        expect((await h.entries()).map((entry) => entry.outcome), label).toEqual([null, 'completed']);
        expect(await h.held(), label).toEqual([ATTEMPT_ID]);
      };
      expect(await h.start(), label).toEqual(STARTED);
      await done();
      // One more identical call answers the same and does nothing again.
      expect(await h.start(), label).toEqual(STARTED);
      await done();
    }
  });

  it('returns incomplete journal-unknown on a same-open retry when admission or capacity throws', async () => {
    for (const step of ['workOrder', 'reserve'] as const) {
      const h = await harness();
      h.once.checkout = fail;
      await h.start();
      await h.release();
      h.once[step] = fail;
      expect(await h.start(), step).toEqual(incomplete('reserve', 'journal-unknown'));
      expect(await h.openKeys(), step).toEqual([resumeKey(0)]);
      // A refused reserve writes nothing either: an identical retry may just have taken the slot.
      h.once.reserve = answer({ outcome: 'refused', reason: 'reserve-refused' });
      expect(await h.start(), step).toEqual({ outcome: 'refused', reason: 'reserve-refused' });
      expect(await h.openKeys(), step).toEqual([resumeKey(0)]);
      expect(await h.start(), step).toEqual(STARTED);
      expect(await h.entries(), step).toHaveLength(2);
    }
  });

  it('refuses idempotency-conflict on changed payload or same-completed without matching run', async () => {
    const withRun = await harness();
    expect(await withRun.start()).toEqual(STARTED);
    const written = async () => [
      await withRun.entries(), await withRun.run(), await withRun.held(), withRun.count('reserve'), withRun.count('intent'),
    ];
    const before = await written();
    for (const changed of [
      { attemptId: 'attempt-other-1' },
      { runId: OTHER_RUN_ID },
      { tier: 1 },
      { runPolicyRevision: 'another-policy' },
      { resume: { ...RESUME, fromHead: 'f'.repeat(40) } },
      { resume: { ...RESUME, fromBranch: RESCUE_BRANCH } },
      { resume: { ...RESUME, handover: { status: 'read', markdown: '# Different handover\n' } } },
      { brief: { ...BRIEF, proseMarkdown: '# Different\n\nChanged prose.\n' } },
    ]) {
      expect(await withRun.start(changed), JSON.stringify(changed)).toEqual(CONFLICT);
    }
    // The unchanged request is not refused, whenever it is sent and in whatever order its brief is written.
    expect(await withRun.start({ nowIso: LATER })).toEqual(STARTED);
    expect(await withRun.start({ brief: Object.fromEntries(Object.entries(BRIEF).reverse()) })).toEqual(STARTED);
    expect(await written()).toEqual(before);

    const withoutRun = await harness({ entries: await withRun.entries() });
    expect(await withoutRun.start()).toEqual(CONFLICT);
    expect(withoutRun.count('reserve')).toBe(0);
    expect(await withoutRun.entries()).toHaveLength(2);
  });

  it('refuses the second of two starts whose intent append answers duplicate-key and releases its reservation', async () => {
    const h = await harness();
    h.once.reserve = async (real) => {
      await h.seed(otherIntent());
      return await real();
    };
    expect(await h.start()).toEqual(CONFLICT);
    expect(h.count('reserve')).toBe(1);
    expect(await h.held()).toEqual([]);
    expect(await h.entries()).toHaveLength(1);
    expect(await h.run()).toBeNull();
  });

  it('keeps the slot of an identical start in checkout when the second intent append is refused or its key is unreadable', async () => {
    for (const intent of [undefined, 'reread' as const, answer({ outcome: 'refused', reason: 'duplicate-entry-id' })]) {
      const h = await harness();
      const rereadFails: Hook = async (real) => {
        h.once.forKey = fail;
        return await real();
      };
      const calls = await startSecondAfterFirstInCheckout(h, {}, intent === 'reread' ? rereadFails : intent);
      expect(calls.second).toEqual(incomplete('reserve', 'journal-unknown'));
      expect(await h.held()).toEqual([ATTEMPT_ID]);
      expect(await calls.finishFirst()).toEqual(STARTED);
      expect(await h.held()).toEqual([ATTEMPT_ID]);
      expect(h.count('createRun')).toBe(1);
      expect(await h.start()).toEqual(STARTED);
    }
  });

  it('refuses a changed payload of the same run at duplicate-key without releasing the slot of the first', async () => {
    const h = await harness();
    const calls = await startSecondAfterFirstInCheckout(h, { runPolicyRevision: 'another-policy' });
    expect(calls.second).toEqual(CONFLICT);
    expect(await h.held()).toEqual([ATTEMPT_ID]);
    expect(await calls.finishFirst()).toEqual(STARTED);
  });

  it('lets only the first recorded of two starts of one run from different heads go on, and keeps its slot', async () => {
    const head = 'f'.repeat(40);
    const changed = { resume: { ...RESUME, fromHead: head } };
    const crashes: Hook = async (real) => {
      const done = await real();
      h.once.forRun = fail;
      return done;
    };
    const takenByOtherRun: Hook = async (real) => {
      await h.seed({ ...otherIntent(), key: resumeKey(0, head) });
      return await real();
    };
    let h: Harness;
    for (const [intent, answered] of [
      [undefined, CONFLICT], [crashes, incomplete('worktree', 'journal-unknown')], [takenByOtherRun, CONFLICT],
    ] as const) {
      h = await harness();
      const calls = await startSecondAfterFirstInCheckout(h, changed, intent);
      expect(calls.second).toEqual(answered);
      expect([await h.held(), h.count('checkout')]).toEqual([[ATTEMPT_ID], 1]);
      expect(await calls.finishFirst()).toEqual(STARTED);
      expect(await h.start(changed)).toMatchObject(CONFLICT);
      expect([await h.held(), await h.openKeys(), h.count('createRun')]).toEqual([[ATTEMPT_ID], [], 1]);
      expect(await h.start()).toEqual(STARTED);
    }
  });

  it('decides anew after duplicate-key on a key another run closed meanwhile, keeping the slot', async () => {
    const h = await harness();
    h.once.reserve = async (real) => {
      await h.seed(otherIntent());
      await h.seed(journalEntry({
        kind: 'result', key: resumeKey(0), runId: OTHER_RUN_ID, outcome: 'refused', reasonCode: 'head-mismatch',
      }));
      return await real();
    };
    expect(await h.start()).toEqual(incomplete('reserve', 'journal-unknown'));
    expect(await h.held()).toEqual([ATTEMPT_ID]);
    expect(await h.start()).toEqual(STARTED);
    expect(h.count('reserve')).toBe(1);
    expect(await h.entries(1)).toHaveLength(2);
  });

  it('never releases a slot it found held when an identical start may still be in checkout', async () => {
    const faults: readonly (readonly [Step, unknown, string, string])[] = [
      ['checkout', { outcome: 'refused', reason: 'worktree-dirty' }, 'worktree', 'worktree-unknown'],
      ['checkout', { outcome: 'refused', reason: 'branch-checked-out' }, 'worktree', 'worktree-unknown'],
      ['baseTip', { outcome: 'missing' }, 'worktree', 'base-tip-unknown'],
      ['brief', { outcome: 'rejected', reason: 'prose refused' }, 'brief', 'brief-rejected'],
    ];
    for (const [step, fault, atStep, reason] of faults) {
      const h = await harness();
      const first = await startHeldInCheckout(h);
      h.once[step] = answer(fault);
      const second = await h.start();
      expect(second, step).toMatchObject({ outcome: 'incomplete', step: atStep });
      expect((second as { reason: string }).reason, step).toContain(reason);
      expect(await h.held(), step).toEqual([ATTEMPT_ID]);
      expect(await first.finish(), step).toEqual(STARTED);
    }
  });

  it('releases the held slot of a refused retry with its intent only once the crashed-start grace has passed', async () => {
    const h = await harness();
    const first = await startHeldInCheckout(h);
    h.state.barredSeats = ['fx-1', 'fx-2'];
    const pastGrace = (minutes: number) =>
      ({ nowIso: new Date(Date.parse(NOW) + (CRASHED_START_GRACE_MINUTES + minutes) * 60_000).toISOString() });
    expect(await h.start(pastGrace(0))).toEqual(incomplete('reserve', 'journal-unknown'));
    expect([await h.held(), await h.openKeys()]).toEqual([[ATTEMPT_ID], [resumeKey(0)]]);
    h.state.workOrder = { ...WORK_ORDER, state: 'stopped' };
    expect(await h.start(pastGrace(1))).toEqual({ outcome: 'refused', reason: 'work-order-not-open' });
    expect([await h.held(), await h.openKeys()]).toEqual([[], []]);
    // Should the first call be alive after all, it finds its slot gone and starts nothing.
    expect(await first.finish()).toEqual(incomplete('worktree', 'reservation-incomplete'));
    expect(await h.run()).toBeNull();
  });

  it('starts one run when two identical starts overlap from checkout to result', async () => {
    const h = await harness();
    const first = await startHeldInCheckout(h);
    expect(await h.start()).toEqual(STARTED);
    // The first finds the attempt saved by the second and writes no second brief over it.
    expect(await first.finish()).toEqual(incomplete('attempt', 'attempt-differs'));
    expect([h.count('brief'), h.count('createRun')]).toEqual([1, 1]);

    const closing = await harness();
    closing.once.close = async (real) => {
      expect(await closing.start()).toEqual(STARTED);
      return await real();
    };
    expect(await closing.start()).toEqual(STARTED);
    expect(closing.count('close')).toBe(2);
    expect(await closing.entries()).toHaveLength(2);
    expect(closing.count('createRun')).toBe(1);
  });

  it('stops the run when its start is abandoned while the run is recorded, whichever of the two ends last', async () => {
    const abandon = { runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER };
    for (const during of ['createRun', 'getRun', 'findAttempt'] as const) {
      const h = await harness();
      let inner: unknown;
      let outer: unknown;
      if (during === 'createRun') {
        h.once.createRun = async (real) => {
          inner = await h.useCase.abandonStart(abandon);
          return await real();
        };
        outer = await h.start();
      } else {
        // The abandon has read no run, then also no attempt, and the start runs to its end.
        const startsAfter: Hook = async (real) => {
          const none = await real();
          inner = await h.start();
          return none;
        };
        if (during === 'getRun') h.once.getRun = startsAfter;
        else vi.spyOn(h.attempts, 'findAttemptById').mockImplementationOnce(async () => (await startsAfter(async () => null)) as null);
        outer = await h.useCase.abandonStart(abandon);
      }
      const [started, abandoned] = during === 'createRun' ? [outer, inner] : [inner, outer];
      expect(started, during).toEqual(during === 'createRun' ? incomplete('run', 'reservation-incomplete') : STARTED);
      expect(abandoned, during).toMatchObject({ outcome: 'abandoned', capacity: 'released' });
      expect(await h.runEntries(), during).toContainEqual(expect.objectContaining({ kind: 'conduct', state: 'stopped' }));
      expect((await h.attempts.findAttemptById(ATTEMPT_ID))?.state, during).toBe('cancelled');
      expect([await h.held(), await h.openKeys(), h.count('createRun')], during).toEqual([[], [], 1]);
    }
  });

  it('leaves the answer to the retry when the run appears after the journal was read', async () => {
    for (const [overrides, retried] of [[{}, STARTED], [{ runPolicyRevision: 'another-policy' }, CONFLICT]] as const) {
      const h = await harness();
      // The outer call reads no run, then an empty journal; the inner call runs to its end before the second read.
      h.once.getRun = async (real) => {
        const seen = await real();
        h.once.getRun = async (reread) => {
          expect(await h.start()).toEqual(STARTED);
          return await reread();
        };
        return seen;
      };
      expect(await h.start(overrides)).toEqual(incomplete('reserve', 'journal-unknown'));
      expect(await h.start(overrides)).toEqual(retried);
      expect(h.count('createRun')).toBe(1);
    }

    // Completed between the run read and the journal read: the run is read again, and a failing read is typed.
    for (const reread of [undefined, fail]) {
      const h = await harness();
      h.once.forRun = async (real) => {
        expect(await h.start()).toEqual(STARTED);
        h.once.getRun = reread;
        return await real();
      };
      expect(await h.start()).toEqual(reread === undefined ? STARTED : incomplete('run', 'journal-unknown'));
    }
  });

  it('creates no run when its start is abandoned at any step after the journal was read', async () => {
    for (const [step, atStep, reason, checkouts] of [
      ['workOrder', 'worktree', 'journal-unknown', 0],
      ['checkout', 'worktree', 'reservation-incomplete', 1],
      ['brief', 'run', 'reservation-incomplete', 1],
      ['saveAttempt', 'run', 'reservation-incomplete', 1],
    ] as const) {
      const h = await harness();
      h.once.checkout = fail;
      await h.start();
      h.once[step] = async (real) => {
        const done = await real();
        const abandon = { runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER };
        expect((await h.useCase.abandonStart(abandon)).outcome, step).toBe('abandoned');
        return done;
      };
      expect(await h.start(), step).toEqual(incomplete(atStep, reason));
      expect(h.count('checkout') - 1, step).toBe(checkouts);
      expect([await h.run(), h.count('createRun'), await h.openKeys()], step).toEqual([null, 0, []]);
    }
  });

  it('names the run whose open intent blocks a resume and starts exactly once after that run is abandoned again', async () => {
    const abandon = { runId: OTHER_RUN_ID, attemptId: 'attempt-salvage-other', nowIso: LATER };
    const detail = `start-resume intent open for ${OTHER_RUN_ID}; abandon that run again to close it`;
    // Also when that run exists, started by a request with another branch: only its leftover intent is closed.
    const existing = { ...STOPPED_RUN, runId: OTHER_RUN_ID, attemptIds: [abandon.attemptId], branchName: 'fleet/other' };
    for (const [runs, answered] of [
      [[STOPPED_RUN], { outcome: 'abandoned' }],
      [[STOPPED_RUN, existing], { outcome: 'refused', reason: 'run-exists' }],
    ] as const) {
      const ended = journalEntry({ kind: 'conduct', runId: OTHER_RUN_ID, state: 'stopped' });
      const h = await harness({ runs, entries: [otherIntent(), ended] });
      expect(await h.start()).toEqual({ ...CONFLICT, detail });
      expect(h.count('reserve')).toBe(0);
      const before = await h.run(OTHER_RUN_ID);
      expect(await h.useCase.abandonStart(abandon)).toMatchObject(answered);
      expect(await h.run(OTHER_RUN_ID)).toEqual(before);
      expect(await h.start()).toEqual(STARTED);
      expect(await h.entries(1)).toHaveLength(2);
      expect(await h.openKeys()).toEqual([]);
    }
  });

  it('starts nothing without its slot and starts once on the retry when the slot is freed at any step', async () => {
    const head = 'f'.repeat(40);
    const late = await harness();
    // The second start reuses the slot, another run takes its key, and the first has recorded no intent yet.
    let second: unknown;
    late.once.intent = async (real) => {
      late.once.intent = async (append) => {
        await late.seed({ ...otherIntent(), key: resumeKey(0, head) });
        return await append();
      };
      second = [await late.start({ resume: { ...RESUME, fromHead: head } }), await late.held()];
      return await real();
    };
    expect(await late.start()).toEqual(incomplete('worktree', 'reservation-incomplete'));
    expect(second).toEqual([CONFLICT, []]);
    expect(late.count('checkout')).toBe(0);
    expect(await late.start()).toEqual(STARTED);
    expect([late.count('createRun'), await late.openKeys()]).toEqual([1, []]);

    for (const step of ['intent', 'baseTip', 'checkout', 'brief', 'saveAttempt'] as const) {
      const h = await harness();
      h.once[step] = async (real) => {
        const done = await real();
        await h.release();
        return done;
      };
      expect(await h.start(), step).toMatchObject({ outcome: 'incomplete', reason: 'reservation-incomplete' });
      expect(h.count('createRun'), step).toBe(0);
      expect(await h.start(), step).toEqual(STARTED);
      expect([h.count('createRun'), await h.held(), await h.openKeys()], step).toEqual([1, [ATTEMPT_ID], []]);
    }
  });

  it('refuses non-conductor branches and branches held by live runs', async () => {
    const live = { ...STOPPED_RUN, runId: OTHER_RUN_ID, workOrderId: 'wo-other-1', attemptIds: ['attempt-live-1'] };
    const h = await harness({ runs: [STOPPED_RUN, live] });
    expect(await h.start({ resume: { ...RESUME, fromBranch: 'feature/not-conductor' } }))
      .toEqual({ outcome: 'refused', reason: 'branch-not-conductor' });
    expect(await h.start()).toEqual({ outcome: 'refused', reason: 'branch-held' });
    expect(h.count('reserve')).toBe(0);
    expect(await h.entries()).toEqual([]);
  });

  it('releases slot and closes intent on head-mismatch or worktree-dirty and returns journal-unknown if closing append throws', async () => {
    for (const [reason, refusal] of [
      ['head-mismatch', 'head-mismatch'], ['worktree-dirty', 'worktree-dirty'], ['branch-checked-out', 'branch-held'],
    ] as const) {
      const clean = await harness();
      clean.once.checkout = answer({ outcome: 'refused', reason });
      expect(await clean.start(), reason).toEqual({ outcome: 'refused', reason: refusal });
      expect(await clean.held(), reason).toEqual([]);
      expect((await clean.entries()).at(-1), reason).toMatchObject({ outcome: 'refused', reasonCode: refusal });

      // The same when the slot was left by a call that died before its intent.
      const reused = await harness();
      reused.once.intent = fail;
      await reused.start();
      reused.once.checkout = answer({ outcome: 'refused', reason });
      expect(await reused.start(), reason).toEqual({ outcome: 'refused', reason: refusal });
      expect([await reused.held(), await reused.openKeys(), reused.count('reserve')], reason).toEqual([[], [], 1]);

      const throwing = await harness();
      throwing.once.checkout = answer({ outcome: 'refused', reason });
      throwing.once.close = fail;
      expect(await throwing.start(), reason).toEqual(incomplete('worktree', 'journal-unknown'));
      expect(await throwing.held(), reason).toEqual([]);
      expect(await throwing.openKeys(), reason).toEqual([resumeKey(0)]);
      // The retry reserved the slot itself, so it may release it and close the intent.
      throwing.once.checkout = answer({ outcome: 'refused', reason });
      expect(await throwing.start(), reason).toEqual({ outcome: 'refused', reason: refusal });
      expect(await throwing.held(), reason).toEqual([]);
      expect(await throwing.openKeys(), reason).toEqual([]);
    }
  });

  it('closes the intent and stops the run when the work order closes while the run is recorded', async () => {
    const h = await harness();
    h.once.createRun = async (real) => {
      h.state.workOrder = { ...WORK_ORDER, state: 'stopped' };
      return await real();
    };
    expect(await h.start()).toEqual({ outcome: 'refused', reason: 'work-order-not-open' });
    expect(await h.held()).toEqual([]);
    expect((await h.entries()).at(-1)).toMatchObject({ outcome: 'refused', reasonCode: 'work-order-not-open' });
    // The stopped run is never answered as `started`.
    expect(await h.start()).toEqual(CONFLICT);
  });

  it('keeps the slot and the intent on a host without a clone and starts once the clone is there', async () => {
    const h = await harness();
    const { clones } = h.state;
    h.state.clones = {};
    expect(await h.start()).toEqual(incomplete('worktree', 'no-clone-on-host'));
    expect(await h.held()).toEqual([ATTEMPT_ID]);
    expect(await h.openKeys()).toEqual([resumeKey(0)]);
    h.state.clones = clones;
    expect(await h.start()).toEqual(STARTED);
    expect(h.count('reserve')).toBe(1);
  });

  it('returns incomplete journal-unknown or worktree-unknown when journal or checkout fails', async () => {
    for (const step of ['getRun', 'forRun', 'forKey'] as const) {
      const unreadable = await harness();
      unreadable.once[step] = fail;
      expect(await unreadable.start(), step).toEqual(incomplete('reserve', 'journal-unknown'));
      expect(unreadable.count('reserve'), step).toBe(0);
      expect(await unreadable.entries(), step).toEqual([]);
    }

    const unwired = await harness({ without: 'append' });
    expect(await unwired.start()).toEqual(incomplete('reserve', 'journal-unknown'));
    expect(unwired.count('reserve')).toBe(0);

    const noCapacity = await harness();
    noCapacity.once.reserve = answer({ outcome: 'no-capacity' });
    expect(await noCapacity.start()).toEqual({ outcome: 'no-capacity' });
    expect(await noCapacity.entries()).toEqual([]);
    expect(await noCapacity.start()).toEqual(STARTED);
    expect(await noCapacity.entries()).toHaveLength(2);

    for (const checkout of [undefined, fail, answer({ outcome: 'unknown' })]) {
      const failing = await harness(checkout === undefined ? { without: 'checkout' } : {});
      failing.once.checkout = checkout;
      expect(await failing.start()).toEqual(incomplete('worktree', 'worktree-unknown'));
      expect(await failing.openKeys()).toEqual([resumeKey(0)]);
    }
  });
});
