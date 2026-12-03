/**
 * PF8: a parked run skips the remote probes only the active states read: the
 * worktree inspection (fix-no-progress parks alone escalate) and the manifest
 * verify (read only by the collecting rules). Real in-memory stores; fakes for
 * the ports; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunParkReason, LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
} from '../../../domain/lane-run-step-facts.js';
import type { WorktreeInspectionRequest } from '../../ports/out/WorkspacePort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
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

const COLLECTED_ARTIFACTS = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present' as const,
};

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const PARKED_FIX = {
  reason: 'fix-no-progress' as const,
  qualifier: null,
  parkedFrom: 'collecting' as const,
  questionId: null,
  class: 'other' as const,
};

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly deps: AdvanceLaneRunDependencies;
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: COLLECTED_ARTIFACTS,
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    runner: CONDUCTED_RUNNER,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

async function makeHarness(record: LaneRunRecord, attempts: readonly AttemptRecord[]): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefFile: async () => null,
      readBriefManifest: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      readChangedPaths: async () => [],
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    newUlid: makeUlidMinter(),
  };
  return { runRepo, runJournal, attemptRepo, deps };
}

interface ParkedOptions {
  /** 0, 1 or 2. Round 1 needs two attempts; round 2 needs three. */
  readonly round?: number;
  readonly reason?: LaneRunParkReason;
  /** When false, the latest attempt has no recorded host. */
  readonly withHost?: boolean;
  /** When false, the run is not parked and the journal conducts `journalState`. */
  readonly parked?: boolean;
  readonly journalState?: LaneRunStateValue;
}

/** A leased run whose journal state matches its park, ready for one advance. */
async function parkedHarness(options: ParkedOptions = {}): Promise<Harness> {
  const round = options.round ?? 0;
  const parked = options.parked !== false;
  const count = round + 1;
  const ids = Array.from({ length: count }, (_unused, index) => 'attempt-example-' + String(index + 1));
  const attempts = ids.map((id, index) => attemptFixture({
    id,
    kind: index === 0 ? 'initial' : 'fix',
    fixNumber: index,
    priorAttemptId: index === 0 ? null : ids[index - 1] ?? null,
    runner: index === ids.length - 1 && options.withHost !== false ? CONDUCTED_RUNNER : null,
    seatSelection: { ...SEAT_SELECTION, role: index === 0 ? 'first-pass' : 'fix', seatId: index === 0 ? 'fp-1' : 'fx-1' },
  }));
  const record = runRecord({
    round,
    attemptIds: ids,
    parkCount: parked ? 1 : 0,
    parked: parked ? { ...PARKED_FIX, reason: options.reason ?? 'fix-no-progress' } : null,
  });
  const harness = await makeHarness(record, attempts);
  await conduct(harness, parked ? 'parked' : (options.journalState ?? 'fixing'));
  return harness;
}

function advance(deps: AdvanceLaneRunDependencies, overrides: Partial<AdvanceLaneRunRequest> = {}) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
}

async function conduct(harness: Harness, state: LaneRunStateValue): Promise<void> {
  const appended = await harness.runJournal.append(laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW));
  expect(appended.outcome).toBe('appended');
}

/** One dirty tracked path: the fact that justifies an escalation. */
function dirtyInspection(): {
  readonly uncommittedPaths: readonly string[];
  readonly untrackedPaths: readonly string[];
  readonly checkedOutCommit: string;
} {
  return { uncommittedPaths: ['src/a.ts'], untrackedPaths: [], checkedOutCommit: COMMIT };
}

interface WiredInspect {
  readonly deps: AdvanceLaneRunDependencies;
  readonly calls: WorktreeInspectionRequest[];
}

function withInspect(
  harness: Harness,
  inspect: (request: WorktreeInspectionRequest) => unknown,
): WiredInspect {
  const calls: WorktreeInspectionRequest[] = [];
  return {
    calls,
    deps: {
      ...harness.deps,
      worktreeInspect: {
        inspectWorktree: async (request) => {
          calls.push(request);
          return await inspect(request) as never;
        },
      },
    },
  };
}


function withVerifyCount(harness: Harness): { readonly deps: AdvanceLaneRunDependencies; readonly verifies: () => number } {
  let count = 0;
  return {
    verifies: () => count,
    deps: {
      ...harness.deps,
      artifactPort: {
        ...harness.deps.artifactPort,
        verifyArtifactManifest: async () => {
          count += 1;
          return { outcome: 'sealed' } as never;
        },
      },
    },
  };
}

describe('PF8 parked runs skip remote probes', () => {
  it('a parked non-fix-no-progress run makes zero worktree inspections', async () => {
    const harness = await parkedHarness({ reason: 'owner-merge' });
    const wired = withInspect(harness, () => dirtyInspection());
    const result = await advance(wired.deps);
    expect(result).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(wired.calls).toHaveLength(0);
  });

  it('a parked fix-no-progress run still gets its dirty-worktree fact and escalates', async () => {
    const harness = await parkedHarness();
    const wired = withInspect(harness, () => dirtyInspection());
    const result = await advance(wired.deps);
    expect(wired.calls).toHaveLength(1);
    expect(result.outcome).not.toBe('refused');
    expect(result).not.toEqual({ outcome: 'waiting', reason: 'parked' });
  });

  it('a parked run makes no manifest verify', async () => {
    const harness = await parkedHarness({ reason: 'owner-merge' });
    const counted = withVerifyCount(harness);
    await advance(counted.deps);
    expect(counted.verifies()).toBe(0);
  });

  it('a parked run with an unread gate intent still verifies the manifest', async () => {
    const harness = await parkedHarness({ reason: 'owner-merge' });
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
    });
    if (!built.ok) {
      throw new Error('fixture must build a gate key');
    }
    const appended = await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, built.key, null, NOW));
    expect(appended.outcome).toBe('appended');
    const counted = withVerifyCount(harness);
    await advance(counted.deps);
    expect(counted.verifies()).toBeGreaterThan(0);
  });

  it('a collecting run still verifies the manifest', async () => {
    const harness = await parkedHarness({ parked: false, journalState: 'collecting' });
    const counted = withVerifyCount(harness);
    await advance(counted.deps);
    expect(counted.verifies()).toBeGreaterThan(0);
  });
});
