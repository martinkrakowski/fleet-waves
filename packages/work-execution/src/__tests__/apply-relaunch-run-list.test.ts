// The redispatch reconciliation in a large run store: the list is read up to a
// fixed bound, and only the runs of the plan's work orders are checked in full.

import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RelaunchPlanRecord } from '../application/ports/out/RelaunchPlanRepositoryPort.out-port.js';
import { canonicalRelaunchPlanBodyJson } from '../application/ports/out/RelaunchPlanRepositoryPort.out-port.js';
import { ApplyRelaunchUseCase, type ApplyRelaunchDependencies } from '../application/use-cases/ApplyRelaunchUseCase.use-case.js';
import { readLaneRunRecord } from '../domain/entities/LaneRun.js';
import { canonicalSaveInputJson } from '../domain/relaunch-apply.js';

vi.mock('../domain/entities/LaneRun.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../domain/entities/LaneRun.js')>();
  return { ...actual, readLaneRunRecord: vi.fn(actual.readLaneRunRecord) };
});

const NOW = '2026-11-23T09:59:00Z';
const computeDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const RUN_A = `run-7${'A'.repeat(25)}`;
const RUN_B = `run-7${'B'.repeat(25)}`;

const runRecord = (runId: string, workOrderId: string): Record<string, unknown> => ({
  version: 1,
  runId,
  workOrderId,
  tier: 2,
  seatPlanRef: 'b'.repeat(64),
  cursors: { 'first-pass': null, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-1',
});

const otherRuns = (count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, index) =>
    runRecord(`run-7${String(index).padStart(25, '0')}`, `wo-other-${index}`),
  );

const conductEntry = {
  version: 1,
  entryId: `7${'A'.repeat(25)}`,
  kind: 'conduct',
  key: null,
  runId: RUN_A,
  recordedAtIso: NOW,
  mode: null,
  expectedRevision: null,
  mintedId: null,
  outcome: null,
  reasonCode: null,
  detail: null,
  grantId: null,
  state: 'running',
};

const lane = (laneId: string, over: Record<string, unknown>): Record<string, unknown> => ({
  laneId,
  hostName: 'host-b',
  projectId: 'proj-1',
  population: 'unrecorded',
  runnerState: 'idle',
  runId: null,
  attemptId: null,
  workOrderId: 'wo-9',
  baseBranch: 'chain/relaunch-2',
  chainHead: false,
  dependsOnLaneIds: [],
  admissionWave: 1,
  dispatchEndpointKey: 'opencode:host-b:4321',
  staggerOffsetMs: 0,
  steps: [],
  ...over,
});

/** A stored plan with one unrecorded lane, digested over its own canonical body. */
const buildPlan = (workOrderId: string | null): RelaunchPlanRecord => {
  const steps = (digest: string) =>
    ['save', 'adopt', 'redispatch'].map((step) => ({ step, idempotencyKey: `relaunch/${digest}/lane-2/${step}` }));
  const body = {
    schemaVersion: 1,
    hostFilter: null,
    maxActiveRuns: 3,
    dispatchStaggerMs: 250,
    conductor: { halted: true, driverLease: 'lapsed', runCount: 1 },
    lanes: [lane('lane-2', { workOrderId, steps: steps('0'.repeat(64)) })],
  };
  const planDigest = computeDigest(
    canonicalRelaunchPlanBodyJson(body as unknown as Parameters<typeof canonicalRelaunchPlanBodyJson>[0]),
  );
  return {
    ...body,
    planDigest,
    requestDigest: 'a'.repeat(64),
    createdAtIso: NOW,
    lanes: [lane('lane-2', { workOrderId, steps: steps(planDigest) })],
  } as unknown as RelaunchPlanRecord;
};

const saveInput = {
  laneId: 'lane-2',
  attemptId: 'attempt-1',
  worktreePath: '/wt/lane-2',
  clonePath: '/clone/lane-2',
  recordedHost: null,
  baseCommit: 'b'.repeat(64),
  allowedPathPrefixes: ['src/'],
};

const adoptInput = {
  laneId: 'lane-2',
  projectId: 'proj-1',
  planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: 'lane-2' },
  baseBranch: 'chain/relaunch-2',
  workOrder: {
    workOrderId: 'wo-9',
    taskId: 'task-1',
    repository: 'repo-1',
    baseCommit: 'b'.repeat(64),
    ownedPaths: ['src/a.ts'],
    policyRevision: 'policy-1',
  },
  brief: {
    briefId: 'brief-1',
    briefText: 'do the thing',
    expectedBriefDigest: computeDigest('do the thing'),
    prosePath: 'brief/prose.md',
    manifestPath: 'brief/manifest.json',
    reviewerModel: 'reviewer-1',
    acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'test'] }] },
  },
  attempt: { attemptId: 'attempt-1', endedAtIso: NOW, sessionId: null },
  run: {
    runId: `run-7${'C'.repeat(25)}`,
    tier: 2,
    seatPlanRef: 'e'.repeat(64),
    runPolicyRevision: 'policy-1',
    branchName: `fleet/run-7${'C'.repeat(25)}`,
  },
  source: { kind: 'save-ref', saveRef: 'refs/fleet/saved/lane-2', commitOid: 'c'.repeat(64), treeDigest: 'd'.repeat(64) },
};

/**
 * One relaunch whose redispatch is left as an intent. The grant is always
 * refused, so `grant-missing` means the reconciliation passed.
 */
async function relaunch(
  runs: readonly unknown[],
  options: { workOrderId?: string | null; adoptInputs?: unknown[]; journal?: unknown[] } = {},
) {
  const plan = buildPlan(options.workOrderId === undefined ? 'wo-9' : options.workOrderId);
  const key = (step: string): string => `relaunch/${plan.planDigest}/lane-2/${step}`;
  const entry = (kind: 'intent' | 'result', step: string, digest: string | null = null) => ({
    key: key(step),
    kind,
    entryId: 'entry-1',
    recordedAtIso: NOW,
    outcome: kind === 'result' ? 'completed' : undefined,
    digest,
  });
  const saveDigest = computeDigest(canonicalSaveInputJson(plan.planDigest, saveInput)!);
  const entries = [entry('intent', 'save', saveDigest), entry('result', 'save'), entry('intent', 'redispatch')];
  const adoptDigest = computeDigest(
    JSON.stringify(['adopt-lane-ids/1', 'proj-1', 'plan-1', 'lane-2', 'wo-9', 'brief-1', 'attempt-1', adoptInput.run.runId]),
  );
  entries.splice(2, 0, entry('intent', 'adopt/work-order'), entry('result', 'adopt/work-order', adoptDigest));
  for (const sub of ['brief', 'attempt', 'run']) {
    entries.splice(-1, 0, entry('intent', `adopt/${sub}`), entry('result', `adopt/${sub}`));
  }
  const listForRun = vi.fn(async () => options.journal ?? [conductEntry]);
  const authorizeRelaunchApply = vi.fn(async () => ({ outcome: 'blocked', reason: 'grant-missing' }));
  const deps = {
    planRepo: { findByDigest: vi.fn(async () => ({ outcome: 'found', plan })) },
    cutoverJournal: {
      append: vi.fn(async (appended: object) => ({ outcome: 'appended', entry: appended })),
      listByKeyPrefix: vi.fn(async () => ({ outcome: 'listed', entries })),
    },
    computeDigest,
    authorization: { authorizeRelaunchApply },
    clock: () => NOW,
    runRepo: { get: vi.fn(async () => null), list: vi.fn(async () => runs) },
    runJournal: { listForRun },
    runner: {
      inspectWorktreeRun: vi.fn(async () => ({ state: 'idle' })),
      abortWorktreeRun: vi.fn(),
    },
    processTreeTermination: { terminateWorktreeProcesses: vi.fn() },
    saveLaneEdits: vi.fn(),
    adoptLane: vi.fn(),
    mintEntryId: vi.fn(() => 'minted-1'),
  } as unknown as ApplyRelaunchDependencies;
  const outcome = await new ApplyRelaunchUseCase(deps).applyRelaunch({
    planDigest: plan.planDigest,
    nowIso: NOW,
    apply: true,
    grantId: 'grant-1',
    saveInputs: [saveInput],
    adoptInputs: options.adoptInputs ?? [adoptInput],
  });
  return { outcome, listForRun, authorizeRelaunchApply };
}

const passed = { outcome: 'refused', reason: 'grant-missing' };
const stale = { outcome: 'refused', reason: 'stale-plan-state' };

describe('ApplyRelaunchUseCase run list', () => {
  beforeEach(() => {
    vi.mocked(readLaneRunRecord).mockClear();
  });

  it('reconciles a plan in a store with many other runs', async () => {
    const runs = [...otherRuns(1_700), runRecord(RUN_A, 'wo-9')];
    const one = await relaunch(runs);
    expect(one.outcome).toEqual(passed);
    expect(one.listForRun.mock.calls).toEqual([[RUN_A]]);
    expect(readLaneRunRecord).toHaveBeenCalledTimes(1);

    // A lane the plan has no work order for is matched through its adopt input.
    const adopted = await relaunch(runs, { workOrderId: null });
    expect(adopted.outcome).toEqual(passed);
    expect(adopted.listForRun.mock.calls).toEqual([[RUN_A]]);

    // A second run of the same work order is still found among the others.
    const two = await relaunch([...runs, runRecord(RUN_B, 'wo-9')]);
    expect(two.outcome).toEqual({ ...stale, laneId: 'lane-2' });
    expect(two.authorizeRelaunchApply).not.toHaveBeenCalled();

    // A run of the plan is still checked in full.
    const broken = await relaunch([...otherRuns(3), { ...runRecord(RUN_A, 'wo-9'), tier: 'two' }]);
    expect(broken.outcome).toEqual(stale);
  });

  it('a run without a readable work order stops the relaunch', async () => {
    const getter = vi.fn(() => 'wo-other');
    const accessor = runRecord(RUN_B, 'wo-other');
    Object.defineProperty(accessor, 'workOrderId', { enumerable: true, configurable: true, get: getter });
    const absent = runRecord(RUN_B, 'wo-other');
    delete absent['workOrderId'];
    const trapped = new Proxy(runRecord(RUN_B, 'wo-other'), {
      getPrototypeOf(): object {
        throw new Error('trap');
      },
    });
    const unreadable = [null, 7, [], accessor, absent, trapped, { ...absent, workOrderId: 7 }, { ...absent, workOrderId: '' }];
    for (const item of unreadable) {
      const run = await relaunch([runRecord(RUN_A, 'wo-9'), item]);
      expect(run.outcome).toEqual(stale);
      expect(run.authorizeRelaunchApply).not.toHaveBeenCalled();
    }
    expect(getter).not.toHaveBeenCalled();
    // The same list without such an entry passes.
    expect((await relaunch([runRecord(RUN_A, 'wo-9')])).outcome).toEqual(passed);
  });

  it('a list over the limit stops the relaunch', async () => {
    const atLimit = otherRuns(20_000);
    expect((await relaunch(atLimit)).outcome).toEqual(passed);
    const over = await relaunch([...atLimit, runRecord(RUN_B, 'wo-other')]);
    expect(over.outcome).toEqual(stale);
    expect(over.authorizeRelaunchApply).not.toHaveBeenCalled();
  });

  it('a run journal over the entry limit stops the relaunch', async () => {
    const runs = [runRecord(RUN_A, 'wo-9')];
    const atLimit = await relaunch(runs, { journal: new Array(4_096).fill(conductEntry) });
    expect(atLimit.outcome).toEqual(passed);
    const over = await relaunch(runs, { journal: new Array(4_097).fill(conductEntry) });
    expect(over.outcome).toEqual(stale);
    expect(over.authorizeRelaunchApply).not.toHaveBeenCalled();
  });
});
