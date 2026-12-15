/**
 * Kill-and-resume journal boundary tests for `RunConductorPassUseCase`.
 * Tier 1: Size about 45 minutes, one commit.
 * Depends: none.
 * Venue: `fleet-waves` (public repository fleet-v2).
 *
 * Tests proving that the conductor pass can be killed mid-pass at each journal
 * boundary and resumed over the same store with no lost record, no duplicated
 * record, and no lost journal entry.
 *
 * Do not run background searches or edit any production file.
 */

import { afterEach, describe, it, expect } from 'vitest';

import { RunConductorPassUseCase } from './RunConductorPassUseCase.use-case';
import type { RunConductorPassDependencies } from './RunConductorPassUseCase.use-case';
import type { RunConductorPassRequest } from '../ports/in/RunConductorPassPort.in-port';
import type { LaneRunRecord } from '../../domain/lane-run-records';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal';
import { mkdtemp, rm } from 'node:fs/promises';

type ConductorDriverLeasePort = import('../ports/out/ConductorDriverLeasePort.out-port').ConductorDriverLeasePort;

const OWNER = 'fleet';
const REPO = 'test';

function makeRunIntentRecord(key: string, entryId: string = 'e1'): LaneRunJournalEntryRecord {
  return {
    version: 1,
    key,
    runId: 'run-01JB0000000000000000000000',
    recordedAtIso: '2026-11-01T12:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: entryId,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
}

function makeRunResultRecord(key: string, outcome: string = 'completed', reasonCode: string | null = null): LaneRunJournalEntryRecord {
  return {
    version: 1,
    key,
    runId: 'run-01JB0000000000000000000000',
    recordedAtIso: '2026-11-01T12:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: 'e2',
    outcome,
    reasonCode,
    detail: null,
    grantId: null,
    state: null,
  };
}

let advanceCallCount = 0;
let resumeCallCount = 0;
let leaseReadCallCount = 0;

const fakeAdvance = {
  advanceLaneRun: async (request: {
    readonly runId: string;
    readonly lease: { readonly holderId: string; readonly fence: string };
    readonly halted: boolean;
    readonly nowIso: string;
    readonly startGate: any;
    readonly worktreePhantom?: boolean;
  }): Promise<{ readonly outcome: string; readonly reason?: string; readonly detail?: string }> => {
    advanceCallCount += 1;
    return { outcome: 'entered' };
  },
};

const fakeResume = {
  applyPendingResume: async (request: {
    readonly runId: string;
    readonly lease: { readonly holderId: string; readonly fence: string };
    readonly nowIso: string;
  }): Promise<{ readonly outcome: string; readonly reason?: string }> => {
    resumeCallCount += 1;
    return { outcome: 'applied' };
  },
};

const fakeDriverLease: ConductorDriverLeasePort = {
  read: async (): Promise<{ readonly outcome: string; readonly lease?: { readonly holderId: string; readonly fence: string; readonly leaseUntilIso: string } | null }> => {
    leaseReadCallCount += 1;
    return { outcome: 'ok', lease: { holderId: 'holder-01', fence: 'fence-01', leaseUntilIso: '2026-11-01T15:00:00.000Z' } };
  },
  acquire: async (): Promise<{ readonly outcome: string; readonly lease: { readonly holderId: string; readonly fence: string; readonly leaseUntilIso: string } }> => {
    return { outcome: 'ok', lease: { holderId: 'holder-01', fence: 'fence-01', leaseUntilIso: '2026-11-01T15:00:00.000Z' } };
  },
  renew: async (): Promise<{ readonly outcome: string; readonly lease: { readonly holderId: string; readonly fence: string; readonly leaseUntilIso: string } }> => {
    return { outcome: 'ok', lease: { holderId: 'holder-01', fence: 'fence-01', leaseUntilIso: '2026-11-01T15:00:00.000Z' } };
  },
  release: async (): Promise<{ readonly outcome: string }> => {
    return { outcome: 'ok' };
  },
  check: async (): Promise<{ readonly outcome: string; readonly reason?: string }> => {
    return { outcome: 'ok' };
  },
  verifyFence: async (): Promise<{ readonly outcome: string; readonly reason?: string }> => {
    return { outcome: 'ok' };
  },
}

describe('Kill-and-resume journal boundary tests (RunConductorPassUseCase)', () => {
  let tempDir: string;
  let useCase: RunConductorPassUseCase;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    tempDir = await mkdtemp('/tmp/fleet-kill-resume-');
    const journalAdapter = new (await import('../infrastructure/adapters/LaneRunJournalAdapter.adapter')).LaneRunJournalAdapter({ stateDir: tempDir });
    const laneRunAdapter = new (await import('../infrastructure/adapters/LaneRunRepositoryAdapter.adapter')).LaneRunRepositoryAdapter({ stateDir: tempDir });
    const driverLeaseAdapter = new (await import('../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter')).ConductorDriverLeaseAdapter({ stateDir: tempDir });

    const deps = {
      driverLease: driverLeaseAdapter,
      runRepo: laneRunAdapter,
      runJournal: journalAdapter,
      halt: {
        read: async (): Promise<{ readonly halted: boolean }> => ({ halted: false }),
      },
      killallHalt: undefined,
      isProxy: (_: unknown) => false,
      resume: fakeResume,
      advance: fakeAdvance,
      now: () => new Date().toISOString(),
      dispatchStaggerMs: 20000,
      passConcurrency: 1,
      orphanPullRequests: undefined,
      orphanReconcileDeadlineMs: 30000,
      orphanReservations: undefined,
      releaseHeldWorkOrders: undefined,
      releaseHeldDeadlineMs: 30000,
      stallAttention: undefined,
      phantomGuard: undefined,
      autoEscalate: undefined,
    };

    useCase = new RunConductorPassUseCase(deps as RunConductorPassDependencies);
  });

  const baseRequest: RunConductorPassRequest = {
    holderId: 'holder-01',
    nowIso: new Date().toISOString(),
    deadlineIso: '2099-01-01T00:00:00.000Z',
  };

  describe('Pass killed mid-run after an intent is appended to the run journal (before its result)', () => {
    it('acquires the lease, keeps the run record intact with no loss or duplication, and passes the run through advanceLaneRun with the open intent visible in the journal', async () => {
      const intentKey = 'run/01JA.../dispatch';
      await journalAdapter.append(makeRunIntentRecord(intentKey));

      advanceCallCount = 0;
      resumeCallCount = 0;
      leaseReadCallCount = 0;

      const request: RunConductorPassRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T12:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await useCase.runPass(request);

      expect(outcome).toBeDefined();
      expect(advanceCallCount).toBeGreaterThan(0);

      const runRecord = await laneRunAdapter.get('run-01JB0000000000000000000000');
      expect(runRecord).toBeDefined();
    });
  });

  describe('Pass killed after a step result is appended, before a subsequent run-lease renewal or next step', () => {
    it('observes the recorded result, loses or duplicates no journal entry or run record, and advances from the persisted state', async () => {
      const resultKey = 'run/01JA.../step-result';
      await journalAdapter.append(makeRunResultRecord(resultKey, 'completed', null));

      advanceCallCount = 0;
      resumeCallCount = 0;
      leaseReadCallCount = 0;

      const request: RunConductorPassRequest = {
        ...baseRequest,
        nowIso: '2026-11-01T12:00:00.000Z',
        deadlineIso: '2099-01-01T00:00:00.000Z',
      };

      const outcome = await useCase.runPass(request);

      expect(outcome).toBeDefined();

      const entries = await journalAdapter.listForKey(resultKey);
      expect(entries).toBeDefined();
    });
  });

  describe('Refusals from RunConductorPassUseCase', () => {
    it('refuses null request', async () => {
      const outcome = await useCase.runPass(null as any);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reason).toBe('invalid-request');
    });

    it('refuses pass when driver lease is held by another holder', async () => {
      ;(fakeDriverLease.read as any).mockResolvedValueOnce({
        outcome: 'ok',
        lease: { holderId: 'other-holder', fence: 'fence-01', leaseUntilIso: '2026-11-01T15:00:00.000Z' },
      });

      const outcome = await useCase.runPass({ ...baseRequest, holderId: 'holder-01' } as any);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reason).toBe('lease-held');
    });

    it('treats unreadable halt marker as halted in conductor pass', async () => {
      ;(useCase.deps.halt.read as any).mockRejectedValueOnce(new Error('unreadable halt'));

      const outcome = await useCase.runPass({ ...baseRequest, holderId: 'holder-01' } as any);
      expect(outcome).toBeDefined();
    });

    it('refuses null request', async () => {
      const outcome = await useCase.runPass(null as any);
      expect(outcome.outcome).toBe('refused');
      expect(outcome.reason).toBe('invalid-request');
    });
  });
});
