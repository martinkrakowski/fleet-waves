/**
 * A fix round after a normalized collect refusal: the refused attempt stays
 * `ended` (its collect never sealed), but its worktree was preserved and reset,
 * so it no longer holds the shared worktree. Both the fix prepare and the fix
 * dispatch count it as settled — only when the run journal records that attempt's
 * `collect` as refused with a normalizing reason. An ordinary `ended` sibling
 * (or one the journal cannot vouch for) still blocks. In-memory stores only.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunIntentEntry,
  laneRunResultEntry,
  laneRunAttemptCollectRefusalNormalized,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

const SIBLING_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4100,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: null,
  model: null,
  variant: null,
};

type Inspection = 'clean' | 'uncommitted' | 'untracked' | 'throws' | 'malformed' | 'unwired';

function inspectionPort(kind: Inspection): { readonly port: Pick<WorkspacePort, 'inspectWorktree'>; readonly calls: unknown[] } {
  const calls: unknown[] = [];
  const port = {
    async inspectWorktree(request: unknown) {
      calls.push(request);
      if (kind === 'throws') {
        throw new Error('host unreachable');
      }
      if (kind === 'malformed') {
        return { uncommittedPaths: 'none', untrackedPaths: [] };
      }
      return {
        uncommittedPaths: kind === 'uncommitted' ? ['src/dirty.ts'] : [],
        untrackedPaths: kind === 'untracked' ? ['stray.txt'] : [],
      };
    },
  } as unknown as Pick<WorkspacePort, 'inspectWorktree'>;
  return { port, calls };
}

function collectKey(round: number, ordinal: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step: 'collect',
    seatIndex: 0,
    attemptOrdinal: ordinal,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a collect key');
  }
  return built.key;
}

interface Setup {
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly useCase: PrepareFixAttemptUseCase;
  readonly inspect: Pick<WorkspacePort, 'inspectWorktree'>;
  readonly inspectCalls: unknown[];
}

/**
 * Round 1: a1 collected (the fix round's prior), a2 a fix attempt that ended
 * and whose collect the journal records with `refusal` (null: no collect entry).
 */
async function setup(options: {
  readonly refusal: { readonly outcome: 'refused' | 'completed'; readonly reasonCode: LaneRunResultReasonCode } | null;
  readonly siblingState?: AttemptRecord['state'];
  readonly collectOrdinal?: number;
  readonly runWorkOrderId?: string;
  readonly wireStores?: boolean;
  readonly inspection?: Inspection;
  readonly siblingHasHost?: boolean;
}): Promise<Setup> {
  const inspected = inspectionPort(options.inspection ?? 'clean');
  const attemptRepo = new AttemptRepositoryAdapter();
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  await attemptRepo.saveAttempt(
    attempt({
      artifacts: { headCommit: 'b'.repeat(40), commitsSinceBase: ['b'.repeat(40)], collectedArtifactPaths: [], notes: 'present' },
    }),
  );
  await attemptRepo.saveAttempt(
    attempt({
      id: 'attempt-2',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'attempt-1',
      state: options.siblingState ?? 'ended',
      ...(options.siblingHasHost === false ? {} : { runner: SIBLING_RUNNER }),
    }),
  );
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: options.runWorkOrderId ?? 'wo-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 1,
    attemptIds: ['attempt-1', 'attempt-2'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  expect((await runRepo.create(created.value.toRecord())).outcome).toBe('saved');
  if (options.refusal !== null) {
    const key = collectKey(1, options.collectOrdinal ?? 2);
    const entries: readonly LaneRunJournalEntryRecord[] = [
      laneRunIntentEntry('01JB0000000000000000000001', RUN_ID, key, null, NOW),
      laneRunResultEntry('01JB0000000000000000000002', RUN_ID, key, options.refusal.outcome, options.refusal.reasonCode, NOW),
    ];
    for (const entry of entries) {
      expect((await runJournal.append(entry)).outcome).toBe('appended');
    }
  }
  const useCase = new PrepareFixAttemptUseCase({
    attemptRepo,
    ...(options.wireStores === false || options.inspection === 'unwired'
      ? {}
      : { runRepo, runJournal, worktreeInspect: inspected.port }),
  });
  return { attemptRepo, runRepo, runJournal, useCase, inspect: inspected.port, inspectCalls: inspected.calls };
}

const FIX_REQUEST = {
  fixAttemptId: 'attempt-fix-2',
  workOrderId: 'wo-1',
  priorAttemptId: 'attempt-1',
  numberedFixes: ['1. example fix'],
  nowIso: '2026-10-27T10:00:00.000Z',
};

const SIBLING_REFUSAL = {
  outcome: 'refused',
  reason: 'Attempt attempt-2 on the same work order is ended; a fix attempt starts only after it is collected or cancelled',
} as const;

describe('PrepareFixAttemptUseCase after a normalized collect refusal', () => {
  it.each(['edit-only-diff-findings', 'edits-outside-owned-paths', 'staged-content-findings'] as const)(
    'prepares past an ended sibling whose collect was refused with %s',
    async (reasonCode) => {
      const { attemptRepo, useCase } = await setup({ refusal: { outcome: 'refused', reasonCode } });
      const result = await useCase.prepareFixAttempt(FIX_REQUEST);
      expect(result.outcome).toBe('prepared');
      const fix = await attemptRepo.findAttemptById('attempt-fix-2');
      expect(fix).toMatchObject({ kind: 'fix', priorAttemptId: 'attempt-1', state: 'intent-recorded' });
    },
  );

  it('still refuses an ended sibling whose collect was refused with edit-only-refused (not normalized)', async () => {
    const { attemptRepo, useCase } = await setup({ refusal: { outcome: 'refused', reasonCode: 'edit-only-refused' } });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
    expect(await attemptRepo.findAttemptById('attempt-fix-2')).toBeNull();
  });

  it('still refuses an ordinary ended sibling with no collect entry in the journal', async () => {
    const { attemptRepo, useCase } = await setup({ refusal: null });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
    expect(await attemptRepo.findAttemptById('attempt-fix-2')).toBeNull();
  });

  it('still refuses when the normalized refusal belongs to another attempt ordinal', async () => {
    const { useCase } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      collectOrdinal: 1,
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });

  it('still refuses when the collect result is not a refusal', async () => {
    const { useCase } = await setup({ refusal: { outcome: 'completed', reasonCode: 'collected' } });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });

  it('still refuses when the run belongs to another work order', async () => {
    const { useCase } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      runWorkOrderId: 'wo-other',
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });

  it('never relaxes the guard for a sibling that is not ended, even with a normalized refusal journalled', async () => {
    const { useCase } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      siblingState: 'running',
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'Attempt attempt-2 on the same work order is running; a fix attempt starts only after it is collected or cancelled',
    });
  });

  it('keeps the strict guard when the lane-run stores are not wired', async () => {
    const { useCase } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      wireStores: false,
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });

  it('keeps the strict guard when the worktree inspection port is not wired', async () => {
    const { useCase } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      inspection: 'unwired',
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });

  it('inspects the sibling worktree through its recorded host before counting it settled', async () => {
    const { useCase, inspectCalls } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
    });
    expect((await useCase.prepareFixAttempt(FIX_REQUEST)).outcome).toBe('prepared');
    expect(inspectCalls).toEqual([
      {
        worktreePath: '/lanes/attempt-1',
        baseCommit: 'abc123',
        expectedArtifactPaths: [],
        recordedHost: SIBLING_RUNNER,
      },
    ]);
  });

  it.each(['uncommitted', 'untracked', 'throws', 'malformed'] as const)(
    'still refuses a normalized-refused sibling whose worktree inspection reads %s (cleanup failed or unknown)',
    async (inspection) => {
      const { attemptRepo, useCase, inspectCalls } = await setup({
        refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
        inspection,
      });
      expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
      expect(inspectCalls).toHaveLength(1);
      expect(await attemptRepo.findAttemptById('attempt-fix-2')).toBeNull();
    },
  );

  it('still refuses without any inspection when the sibling has no recorded host', async () => {
    const { useCase, inspectCalls } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      siblingHasHost: false,
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
    expect(inspectCalls).toHaveLength(0);
  });

  it('fails closed when a lane-run store throws', async () => {
    const { attemptRepo, runJournal } = await setup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
    });
    const throwingRepo = {
      list: async () => {
        throw new Error('store unreadable');
      },
    } as unknown as LaneRunRepositoryPort;
    const useCase = new PrepareFixAttemptUseCase({
      attemptRepo,
      runRepo: throwingRepo,
      runJournal,
      worktreeInspect: inspectionPort('clean').port,
    });
    expect(await useCase.prepareFixAttempt(FIX_REQUEST)).toEqual(SIBLING_REFUSAL);
  });
});

describe('DispatchAttemptUseCase after a normalized collect refusal', () => {
  const dispatchRequest = {
    attemptId: 'attempt-fix-2',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/example',
    briefPackagePath: '.lane/brief.md',
    briefDigest: 'digest-example',
    baseCommit: 'abc123',
    stepLimit: 40,
    timeLimitSeconds: 3600,
    nowIso: '2026-10-27T10:00:00.000Z',
  };

  async function dispatchSetup(options: Parameters<typeof setup>[0]) {
    const built = await setup(options);
    // The prepared fix attempt of round 2: prior a1 (collected, sealed), sibling a2 (ended, refused).
    await built.attemptRepo.saveAttempt(
      attempt({ id: 'attempt-fix-2', kind: 'fix', fixNumber: 2, priorAttemptId: 'attempt-1', state: 'intent-recorded' }),
    );
    let reservationReads = 0;
    const journal = {
      async listActiveReservations() {
        reservationReads += 1;
        return [];
      },
    };
    const workOrderRepo = {
      async findWorkOrderById() {
        return {
          id: 'wo-1',
          projectId: 'proj-1',
          taskId: 'task-1',
          laneId: 'lane-1',
          repository: 'git@example.org:acme/app.git',
          baseCommit: 'abc123',
          ownedPaths: ['packages/app-a/**'],
          policyRevision: 'policy-7',
          prerequisiteWorkOrderIds: [],
          state: 'implementing',
          revision: 1,
          createdAtIso: '2026-10-15T08:00:00.000Z',
          updatedAtIso: '2026-10-15T08:00:00.000Z',
        };
      },
    };
    const useCase = new DispatchAttemptUseCase({
      workOrderRepo: workOrderRepo as unknown as WorkOrderRepositoryPort,
      attemptRepo: built.attemptRepo,
      journal: journal as unknown as ExecutionJournalPort,
      workspace: { inspectWorktree: built.inspect.inspectWorktree } as unknown as WorkspacePort,
      runner: {} as unknown as ExecutionRunnerPort,
      ...(options.wireStores === false ? {} : { runRepo: built.runRepo, runJournal: built.runJournal }),
    });
    return { useCase, reservationReads: () => reservationReads };
  }

  it('passes the sibling guard for a normalized-refused ended sibling and reaches the reservation step', async () => {
    const { useCase, reservationReads } = await dispatchSetup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
    });
    expect(await useCase.dispatchAttempt(dispatchRequest)).toEqual({
      outcome: 'refused',
      reason: 'No active capacity reservation for attempt',
    });
    expect(reservationReads()).toBe(1);
  });

  it('still refuses an ordinary ended sibling before any reservation read', async () => {
    const { useCase, reservationReads } = await dispatchSetup({ refusal: null });
    expect(await useCase.dispatchAttempt(dispatchRequest)).toEqual(SIBLING_REFUSAL);
    expect(reservationReads()).toBe(0);
  });

  it('still refuses a sibling refused with edit-only-refused before any reservation read', async () => {
    const { useCase, reservationReads } = await dispatchSetup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-refused' },
    });
    expect(await useCase.dispatchAttempt(dispatchRequest)).toEqual(SIBLING_REFUSAL);
    expect(reservationReads()).toBe(0);
  });

  it.each(['uncommitted', 'untracked', 'throws'] as const)(
    'still refuses a normalized-refused sibling whose worktree reads %s before any reservation read',
    async (inspection) => {
      const { useCase, reservationReads } = await dispatchSetup({
        refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
        inspection,
      });
      expect(await useCase.dispatchAttempt(dispatchRequest)).toEqual(SIBLING_REFUSAL);
      expect(reservationReads()).toBe(0);
    },
  );

  it('keeps the strict guard when the lane-run stores are not wired', async () => {
    const { useCase, reservationReads } = await dispatchSetup({
      refusal: { outcome: 'refused', reasonCode: 'edit-only-diff-findings' },
      wireStores: false,
    });
    expect(await useCase.dispatchAttempt(dispatchRequest)).toEqual(SIBLING_REFUSAL);
    expect(reservationReads()).toBe(0);
  });
});

describe('laneRunAttemptCollectRefusalNormalized', () => {
  function result(
    id: string,
    key: string,
    outcome: LaneRunJournalOutcome,
    reasonCode: LaneRunResultReasonCode,
  ): LaneRunJournalEntryRecord {
    return laneRunResultEntry(id, RUN_ID, key, outcome, reasonCode, NOW);
  }

  it('reads the latest final collect result of that ordinal only', () => {
    const refused = result('01JB0000000000000000000010', collectKey(1, 2), 'refused', 'edit-only-diff-findings');
    expect(laneRunAttemptCollectRefusalNormalized([refused], RUN_ID, 2)).toBe(true);
    expect(laneRunAttemptCollectRefusalNormalized([refused], RUN_ID, 1)).toBe(false);
    const recollected = result('01JB0000000000000000000011', collectKey(1, 2), 'completed', 'collected');
    expect(laneRunAttemptCollectRefusalNormalized([refused, recollected], RUN_ID, 2)).toBe(false);
  });

  it('fails closed for a bad run id, a bad ordinal and a run id that does not match', () => {
    const refused = result('01JB0000000000000000000010', collectKey(1, 2), 'refused', 'edit-only-diff-findings');
    expect(laneRunAttemptCollectRefusalNormalized([refused], 'not-a-run', 2)).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized([refused], RUN_ID, Number.NaN)).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized([refused], 'run-01JB0000000000000000000099', 2)).toBe(false);
    expect(laneRunAttemptCollectRefusalNormalized([], RUN_ID, 2)).toBe(false);
  });
});
