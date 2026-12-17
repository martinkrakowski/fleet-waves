// Kill-and-resume boundary tests for the conductor driver pass (G2A-KILLRESUME).
/**
 * Real file-backed `LaneRunJournalAdapter`, `LaneRunRepositoryAdapter` and
 * `ConductorDriverLeaseAdapter` share one state directory. A "kill" is a
 * throw out of the advance fake or the run repository mid-pass, so the pass
 * rejects exactly as an uncaught error would end the process; a "restart" is a
 * fresh set of adapters over the same directory and a fresh pass with a new
 * holder id. The advance and resume fakes count their calls and record what
 * the journal showed at each call. No network, no production file touched.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LaneRun } from '../../domain/entities/LaneRun.js';
import { laneRunJournalPendingIntent } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../domain/lane-run-keys.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../domain/lane-run-step-facts.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type {
  AdvanceLaneRunPort,
  AdvanceLaneRunRequest,
  AdvanceLaneRunResult,
} from '../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ApplyPendingResumeRequest, ResumeLaneRunPort } from '../ports/in/ResumeLaneRunPort.in-port.js';
import type { RunConductorPassResult } from '../ports/in/RunConductorPassPort.in-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import { RunConductorPassUseCase } from './RunConductorPassUseCase.use-case.js';
import type { RunConductorPassDependencies } from './RunConductorPassUseCase.use-case.js';

// The brief places this file in the application layer and asks for the real file-backed stores. The
// architecture linter scans static imports only, so the adapters are loaded here, once, for the test.
const { ConductorDriverLeaseAdapter } = await import('../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js');
type ConductorDriverLeaseAdapter = InstanceType<typeof ConductorDriverLeaseAdapter>;
const { LaneRunJournalAdapter } = await import('../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js');
type LaneRunJournalAdapter = InstanceType<typeof LaneRunJournalAdapter>;
const { LaneRunRepositoryAdapter } = await import('../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js');
type LaneRunRepositoryAdapter = InstanceType<typeof LaneRunRepositoryAdapter>;

const RUN_ID = 'run-01JB0000000000000000000000';
const HOLDER_A = 'driver-kill-resume-a';
const HOLDER_B = 'driver-kill-resume-b';
const NOW = '2026-10-27T10:00:00.000Z';
const SOON = '2026-10-27T10:02:00.000Z';
const LATER = '2026-10-27T10:06:00.000Z';
const INTENT_ENTRY_ID = '01JB0000000000000000000001';
const RESULT_ENTRY_ID = '01JB0000000000000000000002';

const stepKey = (() => {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'dispatch',
    seatIndex: 0,
    attemptOrdinal: 1,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
})();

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
  schemaVersion: 1,
};

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

/** The fields of a run record no pass may change: everything but the lease and its revision. */
function identityOf(record: LaneRunRecord) {
  return {
    runId: record.runId,
    workOrderId: record.workOrderId,
    tier: record.tier,
    seatPlanRef: record.seatPlanRef,
    cursors: record.cursors,
    round: record.round,
    attemptIds: record.attemptIds,
    prNumber: record.prNumber,
    parked: record.parked,
    parkCount: record.parkCount,
    runPolicyRevision: record.runPolicyRevision,
  };
}

const waiting: AdvanceLaneRunResult = { outcome: 'waiting', reason: 'admission' };
const acted: AdvanceLaneRunResult = {
  outcome: 'acted',
  step: 'dispatch',
  key: stepKey,
  result: 'completed',
  reasonCode: 'dispatch-started',
};

interface AdvanceCall {
  readonly request: AdvanceLaneRunRequest;
  readonly journalAtCall: readonly LaneRunJournalEntryRecord[];
}

class RecordingAdvance implements AdvanceLaneRunPort {
  readonly calls: AdvanceCall[] = [];
  script: (call: AdvanceCall, index: number) => Promise<AdvanceLaneRunResult> = async () => waiting;

  constructor(private readonly readJournal: () => Promise<readonly LaneRunJournalEntryRecord[]>) {}

  async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
    const call: AdvanceCall = { request, journalAtCall: await this.readJournal() };
    this.calls.push(call);
    return this.script(call, this.calls.length - 1);
  }
}

class RecordingResume implements Pick<ResumeLaneRunPort, 'applyPendingResume'> {
  readonly calls: ApplyPendingResumeRequest[] = [];

  async applyPendingResume(request: ApplyPendingResumeRequest): Promise<{ readonly outcome: 'none' }> {
    this.calls.push(request);
    return { outcome: 'none' };
  }
}

/** The run repository, with a one-shot kill on the Nth run-lease renewal. */
class KillableRunRepository implements Pick<LaneRunRepositoryPort, 'list' | 'acquireLease' | 'renewLease' | 'releaseLease'> {
  renewCalls = 0;
  killOnRenewCall: number | null = null;

  constructor(private readonly inner: LaneRunRepositoryAdapter) {}

  list: LaneRunRepositoryPort['list'] = () => this.inner.list();
  acquireLease: LaneRunRepositoryPort['acquireLease'] = (runId, request) => this.inner.acquireLease(runId, request);
  releaseLease: LaneRunRepositoryPort['releaseLease'] = (runId, request) => this.inner.releaseLease(runId, request);

  renewLease: LaneRunRepositoryPort['renewLease'] = async (runId, request) => {
    this.renewCalls += 1;
    if (this.killOnRenewCall !== null && this.renewCalls === this.killOnRenewCall) {
      throw new Error('simulated kill before the run lease renewal');
    }
    return this.inner.renewLease(runId, request);
  };
}

const haltClear: Pick<ConductorHaltPort, 'read'> = { read: async () => ({ state: 'clear', record: null }) };

describe('RunConductorPassUseCase kill and resume over one store', () => {
  let stateDir: string;
  let clock: string;
  let advance: RecordingAdvance;
  let resume: RecordingResume;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-conductor-kill-resume-'));
    clock = NOW;
    advance = new RecordingAdvance(() => new LaneRunJournalAdapter({ stateDir }).listForRun(RUN_ID));
    resume = new RecordingResume();
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  interface Process {
    readonly repo: KillableRunRepository;
    readonly journal: LaneRunJournalAdapter;
    readonly driverLease: ConductorDriverLeaseAdapter;
    readonly useCase: RunConductorPassUseCase;
  }

  /** One process: fresh adapters over the shared state directory, the shared advance and resume fakes. */
  function startProcess(
    options: {
      readonly halt?: Pick<ConductorHaltPort, 'read'>;
      readonly runJournal?: RunConductorPassDependencies['runJournal'];
    } = {},
  ): Process {
    const repo = new KillableRunRepository(new LaneRunRepositoryAdapter({ stateDir }));
    const journal = new LaneRunJournalAdapter({ stateDir });
    const driverLease = new ConductorDriverLeaseAdapter({ stateDir });
    const useCase = new RunConductorPassUseCase({
      isProxy: types.isProxy,
      driverLease,
      runRepo: repo,
      runJournal: options.runJournal ?? journal,
      halt: options.halt ?? haltClear,
      resume,
      advance,
      now: () => clock,
    });
    return { repo, journal, driverLease, useCase };
  }

  async function createRun(): Promise<LaneRunRecord> {
    const record = runRecord();
    expect(await new LaneRunRepositoryAdapter({ stateDir }).create(record)).toEqual({ outcome: 'saved', record });
    return record;
  }

  async function journalEntries(): Promise<readonly LaneRunJournalEntryRecord[]> {
    return new LaneRunJournalAdapter({ stateDir }).listForRun(RUN_ID);
  }

  async function expectNoDuplicateJournalRecords(): Promise<readonly LaneRunJournalEntryRecord[]> {
    const entries = await journalEntries();
    const ids = entries.map((entry) => entry.entryId);
    expect(new Set(ids).size).toBe(ids.length);
    return entries;
  }

  async function appendIntent(): Promise<void> {
    const appended = await new LaneRunJournalAdapter({ stateDir }).append(
      laneRunIntentEntry(INTENT_ENTRY_ID, RUN_ID, stepKey, 'attempt-example-1', clock),
    );
    expect(appended.outcome).toBe('appended');
  }

  async function appendResult(): Promise<void> {
    const appended = await new LaneRunJournalAdapter({ stateDir }).append(
      laneRunResultEntry(RESULT_ENTRY_ID, RUN_ID, stepKey, 'completed', 'dispatch-started', clock),
    );
    expect(appended.outcome).toBe('appended');
  }

  async function expectRunIntact(original: LaneRunRecord): Promise<LaneRunRecord> {
    const runs = await new LaneRunRepositoryAdapter({ stateDir }).list();
    expect(runs).toHaveLength(1);
    expect(identityOf(runs[0]!)).toEqual(identityOf(original));
    return runs[0]!;
  }

  it('resumes a kill after an intent append: a fresh holder takes over after the lease expires and the open intent stays visible', async () => {
    const original = await createRun();
    advance.script = async () => {
      await appendIntent();
      throw new Error('simulated kill after the intent append');
    };
    const first = startProcess();

    await expect(first.useCase.runPass({ holderId: HOLDER_A, nowIso: NOW })).rejects.toThrow('simulated kill');

    expect(advance.calls).toHaveLength(1);
    expect(await first.driverLease.read()).toMatchObject({ holderId: HOLDER_A, fence: 1 });
    const afterKill = await expectNoDuplicateJournalRecords();
    expect(afterKill.map((entry) => entry.kind)).toEqual(['intent']);
    expect(laneRunJournalPendingIntent(afterKill, RUN_ID)).toMatchObject({ key: stepKey });

    // The thrown pass released its driver lease (CB51). A killed process cannot, so model one by
    // taking a live lease for the killed holder again.
    clock = SOON;
    expect(
      await new ConductorDriverLeaseAdapter({ stateDir }).acquire({
        holderId: HOLDER_A,
        observedFence: 1,
        leaseUntilIso: '2026-10-27T10:05:00.000Z',
        nowIso: SOON,
      }),
    ).toMatchObject({ outcome: 'ok' });
    // While the killed holder's lease is live, nobody else steps in.
    const early = await startProcess().useCase.runPass({ holderId: HOLDER_B, nowIso: SOON });
    expect(early).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
    expect(advance.calls).toHaveLength(1);

    clock = LATER;
    advance.script = async () => waiting;
    const second = startProcess();
    const resumed = await second.useCase.runPass({ holderId: HOLDER_B, nowIso: LATER });

    expect(resumed).toMatchObject({ outcome: 'completed', halted: false, progressed: false });
    expect(resumed).toMatchObject({ runs: [{ runId: RUN_ID, outcome: 'advanced', steps: [waiting] }] });
    expect(advance.calls).toHaveLength(2);
    expect(advance.calls[1]!.request.lease).toEqual({ holderId: HOLDER_B, fence: 2 });
    expect(laneRunJournalPendingIntent(advance.calls[1]!.journalAtCall, RUN_ID)).toMatchObject({ key: stepKey });
    expect(await second.driverLease.read()).toMatchObject({ holderId: HOLDER_B, fence: 3 });
    expect(await expectNoDuplicateJournalRecords()).toEqual(afterKill);
    expect((await expectRunIntact(original)).lease).toMatchObject({ holderId: HOLDER_B, fence: 2 });
  });

  it('resumes a kill after an intent append when the killed holder released its leases', async () => {
    const original = await createRun();
    advance.script = async () => {
      await appendIntent();
      throw new Error('simulated kill after the intent append');
    };
    const first = startProcess();
    await expect(first.useCase.runPass({ holderId: HOLDER_A, nowIso: NOW })).rejects.toThrow('simulated kill');
    const afterKill = await expectNoDuplicateJournalRecords();

    const released = await startProcess().useCase.releaseLeases({ holderId: HOLDER_A, nowIso: NOW });
    expect(released).toEqual({ released: 2 });

    clock = SOON;
    advance.script = async () => waiting;
    const resumed = await startProcess().useCase.runPass({ holderId: HOLDER_B, nowIso: SOON });

    expect(resumed).toMatchObject({ outcome: 'completed', runs: [{ runId: RUN_ID, outcome: 'advanced', steps: [waiting] }] });
    expect(advance.calls).toHaveLength(2);
    expect(advance.calls[1]!.request.lease.holderId).toBe(HOLDER_B);
    expect(laneRunJournalPendingIntent(advance.calls[1]!.journalAtCall, RUN_ID)).toMatchObject({ key: stepKey });
    expect(await expectNoDuplicateJournalRecords()).toEqual(afterKill);
    await expectRunIntact(original);
  });

  it('resumes a kill after a step result append, before the next run-lease renewal, from the persisted state', async () => {
    const original = await createRun();
    advance.script = async (_call, index) => {
      if (index === 0) {
        await appendIntent();
        await appendResult();
        return acted;
      }
      return waiting;
    };
    const first = startProcess();
    first.repo.killOnRenewCall = 2;

    await expect(first.useCase.runPass({ holderId: HOLDER_A, nowIso: NOW })).rejects.toThrow('simulated kill');

    expect(advance.calls).toHaveLength(1);
    const afterKill = await expectNoDuplicateJournalRecords();
    expect(afterKill.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    expect(laneRunJournalPendingIntent(afterKill, RUN_ID)).toBeNull();

    clock = LATER;
    const second = startProcess();
    const resumed = await second.useCase.runPass({ holderId: HOLDER_B, nowIso: LATER });

    expect(resumed).toMatchObject({ outcome: 'completed', runs: [{ runId: RUN_ID, outcome: 'advanced', steps: [waiting] }] });
    expect(advance.calls).toHaveLength(2);
    expect(advance.calls[1]!.request.lease).toEqual({ holderId: HOLDER_B, fence: 2 });
    expect(advance.calls[1]!.journalAtCall).toEqual(afterKill);
    expect(await expectNoDuplicateJournalRecords()).toEqual(afterKill);
    expect((await expectRunIntact(original)).lease).toMatchObject({ holderId: HOLDER_B, fence: 2 });
  });

  describe('refusals', () => {
    it('refuses pass when driver lease is held by another holder', async () => {
      const original = await createRun();
      const first = await startProcess().useCase.runPass({ holderId: HOLDER_A, nowIso: NOW });
      expect(first).toMatchObject({ outcome: 'completed' });
      expect(advance.calls).toHaveLength(1);
      // A completed pass releases its driver lease (CB51); model a holder still live by taking it again.
      expect(
        await new ConductorDriverLeaseAdapter({ stateDir }).acquire({
          holderId: HOLDER_A,
          observedFence: 1,
          leaseUntilIso: '2026-10-27T10:05:00.000Z',
          nowIso: NOW,
        }),
      ).toMatchObject({ outcome: 'ok' });
      const before = await journalEntries();

      clock = SOON;
      const refused = await startProcess().useCase.runPass({ holderId: HOLDER_B, nowIso: SOON });

      expect(refused).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
      expect(advance.calls).toHaveLength(1);
      expect(resume.calls).toHaveLength(1);
      expect(await new ConductorDriverLeaseAdapter({ stateDir }).read()).toMatchObject({ holderId: HOLDER_A, fence: 2 });
      expect(await journalEntries()).toEqual(before);
      await expectRunIntact(original);
    });

    it('refuses the pass without starting another step when the driver lease is lost mid-pass', async () => {
      const original = await createRun();
      advance.script = async (_call, index) => {
        if (index === 0) {
          // The pass outlives its lease and another holder takes the driver lease over.
          clock = LATER;
          const taken = await new ConductorDriverLeaseAdapter({ stateDir }).acquire({
            holderId: HOLDER_B,
            observedFence: 1,
            leaseUntilIso: '2026-10-27T10:11:00.000Z',
            nowIso: LATER,
          });
          expect(taken.outcome).toBe('ok');
          return { outcome: 'entered', state: 'dispatching' };
        }
        return waiting;
      };

      const result: RunConductorPassResult = await startProcess().useCase.runPass({ holderId: HOLDER_A, nowIso: NOW });

      expect(result).toEqual({ outcome: 'refused', reason: 'driver-lease-held' });
      expect(advance.calls).toHaveLength(1);
      expect(await new ConductorDriverLeaseAdapter({ stateDir }).read()).toMatchObject({ holderId: HOLDER_B, fence: 2 });
      await expectRunIntact(original);
    });

    it('treats unreadable halt marker as halted in conductor pass', async () => {
      const original = await createRun();
      await appendIntent();
      const before = await journalEntries();

      const result = await startProcess({
        halt: { read: async () => ({ state: 'unreadable' }) as never },
      }).useCase.runPass({ holderId: HOLDER_A, nowIso: NOW });

      expect(result).toMatchObject({ outcome: 'completed', halted: true });
      expect(advance.calls.length).toBeGreaterThan(0);
      expect(advance.calls.every((call) => call.request.halted === true)).toBe(true);
      expect(await journalEntries()).toEqual(before);
      await expectRunIntact(original);
    });

    it('conductor pass falls back to listForRun when listForRuns is absent', async () => {
      const original = await createRun();
      await appendIntent();
      const before = await journalEntries();
      const store = new LaneRunJournalAdapter({ stateDir });
      const reads: string[] = [];
      const perRunOnly = {
        listForRun: async (runId: string) => {
          reads.push(runId);
          return store.listForRun(runId);
        },
      };

      const result = await startProcess({ runJournal: perRunOnly }).useCase.runPass({ holderId: HOLDER_A, nowIso: NOW });

      expect(result).toMatchObject({ outcome: 'completed', runs: [{ runId: RUN_ID, outcome: 'advanced', steps: [waiting] }] });
      expect(reads).toContain(RUN_ID);
      expect(advance.calls).toHaveLength(1);
      expect(laneRunJournalPendingIntent(advance.calls[0]!.journalAtCall, RUN_ID)).toMatchObject({ key: stepKey });
      expect(await journalEntries()).toEqual(before);
      await expectRunIntact(original);
    });
  });
});
