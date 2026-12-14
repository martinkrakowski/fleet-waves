/**
 * PF2: a run the conductor pass flagged as a phantom (`worktreePhantom`) parks `no-worktree` through the
 * real advance use case, from each active state; without the flag, or in another state, it does not.
 * Every store is in-memory; no forge, no CI, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import { PHANTOM_GUARD_STATES } from '../../../domain/phantom-run-guard.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const SHA = 'c'.repeat(64);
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
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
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

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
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
    ...overrides,
  };
}

/** A run record via the domain entity, like the earlier K4 fixtures. */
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

async function harnessFor(state: Parameters<typeof laneRunConductEntry>[2]) {
  const record = runRecord();
  const attempt = attemptFixture({ state: 'dispatching' });
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  await runRepo.create(record);
  const leased = await runRepo.acquireLease(record.runId, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(attempt);
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readBriefManifest: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt,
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
    newUlid: makeUlidMinter(),
  };
  const appended = await runJournal.append(laneRunConductEntry(deps.newUlid(), RUN_ID, state, NOW));
  expect(appended.outcome).toBe('appended');
  return { deps, runRepo };
}

function advance(deps: AdvanceLaneRunDependencies, extra: Record<string, unknown>) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...extra,
  } as never);
}

describe('advance parks a flagged phantom run (PF2)', () => {
  it.each([...PHANTOM_GUARD_STATES])('%s parks no-worktree and records where it came from', async (state) => {
    const { deps, runRepo } = await harnessFor(state);
    const result = await advance(deps, { worktreePhantom: true });
    expect(result).toEqual({ outcome: 'parked', reason: 'no-worktree', qualifier: null });
    const stored = await runRepo.get(RUN_ID);
    expect(stored?.parked).toMatchObject({ reason: 'no-worktree', qualifier: null, parkedFrom: state });
  });

  it('does not park without the flag, with the flag false, or from a state outside the active set', async () => {
    for (const extra of [{}, { worktreePhantom: false }]) {
      const { deps } = await harnessFor('running');
      const result = await advance(deps, extra);
      expect(result.outcome === 'parked' && result.reason === 'no-worktree').toBe(false);
    }
    const { deps } = await harnessFor('ready');
    const result = await advance(deps, { worktreePhantom: true });
    expect(result.outcome === 'parked' && result.reason === 'no-worktree').toBe(false);
  });

  it('refuses a flag that is not a boolean, and a halt wins over the flag', async () => {
    const { deps } = await harnessFor('running');
    for (const bad of ['yes', 1, null, {}]) {
      expect(await advance(deps, { worktreePhantom: bad })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    const halted = await harnessFor('running');
    const result = await advance(halted.deps, { worktreePhantom: true, halted: true });
    expect(result).toMatchObject({ outcome: 'waiting', reason: 'halted' });
  });
});
