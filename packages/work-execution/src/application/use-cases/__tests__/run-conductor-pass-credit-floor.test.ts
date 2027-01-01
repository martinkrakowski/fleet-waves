// SPEND-1B: the conductor pass admits no action when the real credit balance is below its configured floor.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../../../infrastructure/adapters/ConductorDriverLeaseAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { creditFloorUnusableCount } from '../../../infrastructure/adapters/CreditFloorUnusableCount.helper.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type {
  AdvanceLaneRunPort,
  AdvanceLaneRunRequest,
  AdvanceLaneRunResult,
} from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { DispatchAttemptRequest } from '../../ports/in/DispatchAttemptPort.in-port.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { RunConductorPassUseCase } from '../RunConductorPassUseCase.use-case.js';
import type { RunConductorPassDependencies } from '../RunConductorPassUseCase.use-case.js';

const NOW = '2026-12-20T10:00:00.000Z';
const HOLDER = 'driver-credit-floor';
const RUN_ID = 'run-01JB0000000000000000000000';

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
  runPolicyRevision: 'policy-credit-floor',
  schemaVersion: 1,
};

const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const COMMIT = 'a'.repeat(40);
const BRIEF_PROSE = '# Task\n\nExample lane brief.\n';
const FROZEN_MANIFEST_JSON = JSON.stringify({
  stepLimit: 100,
  timeLimitSeconds: 2700,
  expectedArtifacts: [],
  acceptanceChecks: ['check-1'],
});
const BRIEF_DIGEST = simpleDeterministicHexDigest(`${BRIEF_PROSE}\n${FROZEN_MANIFEST_JSON}`);
const CONDUCTED_RUNNER: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};
const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [{ id: 'rv-1', model: 'review-model-1', tool: 'opencode' }],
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

const WORK_ORDER = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'claimed',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

type CreditFloor = NonNullable<RunConductorPassDependencies['creditFloor']>;
type CreditAttentionBody = Parameters<NonNullable<CreditFloor['recordAttentionItem']>>[0];

interface Stores {
  readonly repo: LaneRunRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly driverLease: ConductorDriverLeaseAdapter;
  readonly halt: ConductorHaltAdapter;
}

class ScriptedAdvance implements AdvanceLaneRunPort {
  readonly requests: AdvanceLaneRunRequest[] = [];

  async advanceLaneRun(request: AdvanceLaneRunRequest): Promise<AdvanceLaneRunResult> {
    this.requests.push(request);
    return { outcome: 'waiting', reason: 'admission' };
  }
}

function stores(): Stores {
  return {
    repo: new LaneRunRepositoryAdapter(),
    journal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    driverLease: new ConductorDriverLeaseAdapter(),
    halt: new ConductorHaltAdapter(),
  };
}

function attemptFixture(id: string): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: BRIEF_DIGEST,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function ulidFactory(): () => string {
  let next = 3;
  return () => {
    const id = `01JB00000000000000000000${String(next).padStart(2, '0')}`;
    next += 1;
    return id;
  };
}

interface RealDispatchHarness {
  readonly fx: Stores;
  readonly advance: AdvanceLaneRunUseCase;
  readonly dispatchRequests: DispatchAttemptRequest[];
}

async function realDispatchHarness(): Promise<RealDispatchHarness> {
  const fx = stores();
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const dispatchRequests: DispatchAttemptRequest[] = [];
  const newUlid = ulidFactory();
  await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
  await attemptRepo.saveAttempt(attemptFixture('attempt-example-1'));
  await executionJournal.saveCapacityReservation({
    id: newUlid(),
    attemptId: 'attempt-example-1',
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  const deps: AdvanceLaneRunDependencies = {
    runRepo: fx.repo,
    runJournal: fx.journal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => FROZEN_MANIFEST_JSON,
      readBriefFile: async () => BRIEF_PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({ outcome: 'refused', reason: 'not-found' }),
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid,
    dispatchAttempt: {
      dispatchAttempt: async (request) => {
        dispatchRequests.push(request);
        return {
          outcome: 'started',
          attempt: attemptFixture(request.attemptId),
          sessionId: 'session-credit-floor',
        };
      },
    },
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async () => ({
        outcome: 'cancelled',
        attempt: attemptFixture('attempt-cancelled'),
        capacity: 'released',
      }),
    },
  };
  return { fx, advance: new AdvanceLaneRunUseCase(deps), dispatchRequests };
}

function runRecord(): LaneRunRecord {
  const created = LaneRun.create(BASE_RECORD);
  expect(created.success).toBe(true);
  if (!created.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return created.value.toRecord();
}

function pass(
  fx: Stores,
  advance: AdvanceLaneRunPort,
  creditFloor?: CreditFloor,
): RunConductorPassUseCase {
  return new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: fx.driverLease,
    runRepo: fx.repo,
    runJournal: fx.journal,
    halt: fx.halt,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance,
    now: () => NOW,
    ...(creditFloor === undefined ? {} : { creditFloor }),
  });
}

async function runWithRun(
  fx: Stores,
  advance: ScriptedAdvance,
  creditFloor?: CreditFloor,
): Promise<Awaited<ReturnType<RunConductorPassUseCase['runPass']>>> {
  await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
  return pass(fx, advance, creditFloor).runPass({ holderId: HOLDER, nowIso: NOW });
}

async function unusableCount(count: number): Promise<CreditFloor['unusableReadings']> {
  const counter = creditFloorUnusableCount();
  await counter.write(count);
  return counter;
}

describe('RunConductorPassUseCase credit floor (SPEND-1B)', () => {
  it('leaves the pass unchanged when no floor is configured', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();

    const result = await runWithRun(fx, advance);

    expect(result).toMatchObject({ outcome: 'completed', halted: false });
    expect(advance.requests).toHaveLength(1);
    expect(advance.requests[0]?.halted).toBe(false);
    expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('runs normally when the measured balance is above the floor', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ usd: 20 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: false });
    expect(advance.requests).toHaveLength(1);
    expect(advance.requests[0]?.halted).toBe(false);
    expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('halts and admits no dispatch when the measured balance is below the floor', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ usd: 5 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });
    expect(advance.requests.length).toBeGreaterThan(0);
    expect(advance.requests.every((request) => request.halted)).toBe(true);
    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({
      projectId: 'project-credit-floor',
      kind: 'credit-floor-halted',
      subject: { kind: 'project', ref: 'project-credit-floor' },
      workOrderId: null,
    });
    expect(attention[0]?.summary).toContain('$5.00');
    expect(attention[0]?.summary).toContain('$10.00');
  });

  it('does not reach the real dispatch boundary below the floor', async () => {
    const harness = await realDispatchHarness();
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ usd: 5 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: harness.fx.halt,
    };

    const result = await pass(harness.fx, harness.advance, creditFloor).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(harness.dispatchRequests).toEqual([]);
  });

  it('does not reach the real dispatch boundary on the third unusable reading in a row', async () => {
    const harness = await realDispatchHarness();
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ unavailable: true }),
      unusableReadings: await unusableCount(2),
      setHalt: harness.fx.halt,
    };

    const result = await pass(harness.fx, harness.advance, creditFloor).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(harness.dispatchRequests).toEqual([]);
    expect(await harness.fx.halt.read()).toMatchObject({ state: 'clear' });
  });

  it('reaches the real dispatch boundary above the floor', async () => {
    const harness = await realDispatchHarness();
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ usd: 20 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: harness.fx.halt,
    };

    const result = await pass(harness.fx, harness.advance, creditFloor).runPass({
      holderId: HOLDER,
      nowIso: NOW,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: false });
    expect(harness.dispatchRequests.map((request) => request.attemptId)).toEqual([
      'attempt-example-1',
    ]);
  });

  it('blocks the pass without changing the halt marker on the third unusable reading in a row', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ unavailable: true }),
      unusableReadings: await unusableCount(2),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
    expect(advance.requests.length).toBeGreaterThan(0);
    expect(advance.requests.every((request) => request.halted)).toBe(true);
    expect(attention).toEqual([
      expect.objectContaining({ kind: 'credit-floor-unreadable', workOrderId: null }),
    ]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'treats an invalid balance %s as unusable and blocks the pass on the third in a row',
    async (usd) => {
      const fx = stores();
      const advance = new ScriptedAdvance();
      const attention: CreditAttentionBody[] = [];
      const creditFloor: CreditFloor = {
        minUsd: 10,
        readCredit: async () => ({ usd }),
        unusableReadings: await unusableCount(2),
        setHalt: fx.halt,
        recordAttentionItem: async (body) => {
          attention.push(body);
        },
        attentionProjectId: async () => 'project-credit-floor',
      };

      const result = await runWithRun(fx, advance, creditFloor);

      expect(result).toMatchObject({ outcome: 'completed', halted: true });
      expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
      expect(advance.requests.every((request) => request.halted)).toBe(true);
      expect(attention[0]).toMatchObject({ kind: 'credit-floor-unreadable' });
    },
  );

  it('treats a throwing balance probe as unusable and blocks the pass on the third in a row', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => {
        throw new Error('probe failed');
      },
      unusableReadings: await unusableCount(2),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
    expect(advance.requests.every((request) => request.halted)).toBe(true);
    expect(attention[0]).toMatchObject({ kind: 'credit-floor-unreadable' });
  });

  it('never fails the pass when the attention notice fails', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => ({ usd: 5 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async () => {
        throw new Error('notice failed');
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    await expect(runWithRun(fx, advance, creditFloor)).resolves.toMatchObject({
      outcome: 'completed',
      halted: true,
    });
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });
  });

  it('fails closed without probing when the floor configuration is invalid', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];
    let reads = 0;
    const creditFloor: CreditFloor = {
      minUsd: 10,
      readCredit: async () => {
        reads += 1;
        return { usd: 100 };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      configError: true,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(reads).toBe(0);
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });
    expect(advance.requests.every((request) => request.halted)).toBe(true);
    expect(attention[0]).toMatchObject({ kind: 'credit-floor-config-invalid' });
    expect(attention[0]?.summary).not.toContain('10');
  });

  it('fails closed without probing when the configured floor is not positive', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];
    let reads = 0;
    const creditFloor: CreditFloor = {
      minUsd: 0,
      readCredit: async () => {
        reads += 1;
        return { usd: 100 };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    };

    const result = await runWithRun(fx, advance, creditFloor);

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(reads).toBe(0);
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });
    expect(attention[0]).toMatchObject({ kind: 'credit-floor-config-invalid' });
  });

  it('leaves an operator halt as it is and reads no balance', async () => {
    const fx = stores();
    await fx.halt.set({ halted: true, nowIso: '2026-12-20T09:00:00.000Z' });
    const before = await fx.halt.read();
    let reads = 0;
    const result = await runWithRun(fx, new ScriptedAdvance(), {
      minUsd: 10,
      readCredit: async () => {
        reads += 1;
        return { usd: 5 };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(reads).toBe(0);
    expect(await fx.halt.read()).toEqual(before);
  });

  it.each([5, 20])('keeps the record of an operator halt set during the read (balance %s)', async (usd) => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const operatorHaltIso = '2026-12-20T09:59:59.000Z';

    const result = await runWithRun(fx, advance, {
      minUsd: 10,
      readCredit: async () => {
        await fx.halt.set({ halted: true, nowIso: operatorHaltIso });
        return { usd };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'halted', record: { changedAtIso: operatorHaltIso } });
    expect(advance.requests.every((request) => request.halted)).toBe(true);
  });

  it('halts once, stays halted after a top-up until lifted, and halts again if lifted while still low', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
    let usd = 5;
    let reads = 0;
    const kinds: string[] = [];
    const conductor = pass(fx, advance, {
      minUsd: 10,
      readCredit: async () => {
        reads += 1;
        return { usd };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        kinds.push(body.kind);
      },
      attentionProjectId: async () => 'project-credit-floor',
    });
    const run = () => conductor.runPass({ holderId: HOLDER, nowIso: NOW });
    const lift = () => fx.halt.set({ halted: false, nowIso: NOW });

    await expect(run()).resolves.toMatchObject({ halted: true });
    await expect(run()).resolves.toMatchObject({ halted: true });
    expect({ reads, kinds }).toEqual({ reads: 1, kinds: ['credit-floor-halted'] });

    await lift();
    await expect(run()).resolves.toMatchObject({ halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });

    usd = 50;
    await expect(run()).resolves.toMatchObject({ halted: true });
    await lift();
    await expect(run()).resolves.toMatchObject({ halted: false });
    expect(advance.requests.at(-1)?.halted).toBe(false);
  });

  it('halts at once on an overdrawn, negative balance', async () => {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const attention: CreditAttentionBody[] = [];

    const result = await runWithRun(fx, advance, {
      minUsd: 10,
      readCredit: async () => ({ usd: -1 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => 'project-credit-floor',
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(await fx.halt.read()).toMatchObject({ state: 'halted' });
    expect(attention).toMatchObject([{ kind: 'credit-floor-halted' }]);
  });

  /** One conductor process per call of `start`, all over the same stores and the same count. */
  async function scriptedReadings(
    unusableReadings: CreditFloor['unusableReadings'],
    readings: (number | null)[],
  ): Promise<{ readonly kinds: string[]; readonly start: () => () => Promise<boolean> }> {
    const fx = stores();
    await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
    const kinds: string[] = [];
    const start = () => {
      const conductor = pass(fx, new ScriptedAdvance(), {
        minUsd: 10,
        readCredit: async () => {
          const usd = readings.shift() ?? null;
          return usd === null ? { unavailable: true } : { usd };
        },
        unusableReadings,
        setHalt: fx.halt,
        recordAttentionItem: async (body) => {
          kinds.push(body.kind);
        },
        attentionProjectId: async () => 'project-credit-floor',
      });
      return async () => {
        const result = await conductor.runPass({ holderId: HOLDER, nowIso: NOW });
        if (result.outcome !== 'completed') {
          throw new Error('the pass must complete');
        }
        return result.halted;
      };
    };
    return { kinds, start };
  }

  it('lets two unusable readings pass silently, blocks from the third, and resumes on a usable one', async () => {
    const { kinds, start } = await scriptedReadings(creditFloorUnusableCount(), [null, null, null, null, 10, null, null, null]);
    const run = start();

    expect([await run(), await run()]).toEqual([false, false]);
    expect(kinds).toEqual([]);
    expect([await run(), await run()]).toEqual([true, true]);
    expect(kinds).toEqual(['credit-floor-unreadable', 'credit-floor-unreadable']);
    expect([await run(), await run(), await run(), await run()]).toEqual([false, false, false, true]);
  });

  it('resets the count on a usable reading between unusable ones', async () => {
    const { kinds, start } = await scriptedReadings(creditFloorUnusableCount(), [null, null, 20, null, null]);
    const run = start();

    expect([await run(), await run(), await run(), await run(), await run()]).toEqual([false, false, false, false, false]);
    expect(kinds).toEqual([]);
  });

  it('continues the count when every pass runs in a new process', async () => {
    const { start } = await scriptedReadings(creditFloorUnusableCount(), [null, null, null]);

    expect([await start()(), await start()(), await start()()]).toEqual([false, false, true]);
  });

  it.each(['read', 'write'] as const)('blocks on the first unusable reading when the count fails to %s', async (method) => {
    const broken = {
      ...creditFloorUnusableCount(),
      [method]: async () => {
        throw new Error('count failed');
      },
    };
    const { start } = await scriptedReadings(broken, [20, null]);
    const run = start();

    expect([await run(), await run()]).toEqual([false, true]);
  });

  it.each([
    ['a balance below the floor', 10, 5],
    ['an invalid floor', -1, 50],
  ])('admits nothing on %s even when the halt marker does not take', async (_name, minUsd, usd) => {
    const fx = stores();
    const advance = new ScriptedAdvance();

    const result = await runWithRun(fx, advance, {
      minUsd,
      readCredit: async () => ({ usd }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: {
        haltForCredit: async () => ({ outcome: 'refused', reason: 'marker-unreadable' }),
        noteCreditBlock: async () => undefined,
      },
    });

    expect(await fx.halt.read()).toMatchObject({ state: 'clear' });
    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(advance.requests.every((request) => request.halted)).toBe(true);
  });

  it.each([
    [10_000, false],
    [10_000.01, true],
  ])('takes a floor of $%d as invalid: %s', async (minUsd, halted) => {
    const fx = stores();
    const result = await runWithRun(fx, new ScriptedAdvance(), {
      minUsd,
      readCredit: async () => ({ usd: 50_000 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted });
  });

  it.each([
    [undefined, 5000],
    [250, 250],
  ])('gives the balance probe its time limit (configured %s: %d ms)', async (timeoutMs, expected) => {
    const fx = stores();
    const limits: number[] = [];
    await runWithRun(fx, new ScriptedAdvance(), {
      minUsd: 10,
      readCredit: async (limit) => {
        limits.push(limit);
        return { usd: 20 };
      },
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

    expect(limits).toEqual([expected]);
  });

  it('raises no notice when there is no project to raise it on, and still halts', async () => {
    const fx = stores();
    const attention: CreditAttentionBody[] = [];
    const result = await runWithRun(fx, new ScriptedAdvance(), {
      minUsd: 10,
      readCredit: async () => ({ usd: 5 }),
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
      recordAttentionItem: async (body) => {
        attention.push(body);
      },
      attentionProjectId: async () => null,
    });

    expect(result).toMatchObject({ outcome: 'completed', halted: true });
    expect(attention).toEqual([]);
  });
});

const LATER = '2026-12-20T10:10:00.000Z';
/** Past the frozen 2700 s time limit of the attempt dispatched at NOW. */
const PAST_LIMIT = '2026-12-20T11:00:00.000Z';

type Balance = { readonly usd: number } | { readonly unavailable: true };

/** A run whose first pass, with a good balance, dispatched its attempt; the lane then works until told otherwise. */
async function runningLane(
  options: { readonly crashAfterDispatch?: boolean; readonly haltScope?: 'new-model-work'; readonly gateVerdict?: 'passed' } = {},
) {
  const fx = stores();
  let crash = options.crashAfterDispatch === true;
  // The crash: the runner started the lane and its result is saved, the run's `dispatching` entry is not.
  const runJournal = new Proxy(fx.journal, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (name !== 'append' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (entry: { readonly kind: string; readonly state?: string | null }) => {
        if (crash && entry.kind === 'conduct' && entry.state === 'dispatching') {
          crash = false;
          throw new Error('crashed after the dispatch');
        }
        return (value as (entry: unknown) => Promise<unknown>).call(target, entry);
      };
    },
  });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const newUlid = ulidFactory();
  const calls: string[] = [];
  let ended = false;
  let clock = NOW;
  let balance: Balance = { usd: 20 };
  await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
  await attemptRepo.saveAttempt(attemptFixture('attempt-example-1'));
  await executionJournal.saveCapacityReservation({
    id: newUlid(),
    attemptId: 'attempt-example-1',
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  const change = async (next: Partial<AttemptRecord>): Promise<AttemptRecord> => {
    const stored = (await attemptRepo.findAttemptById('attempt-example-1'))!;
    const saved = { ...stored, ...next, revision: (stored.revision ?? 0) + 1, updatedAtIso: clock };
    await attemptRepo.saveAttempt(saved);
    return saved;
  };
  const receipt = {
    attemptId: 'attempt-example-1',
    sessionId: 'session-1',
    endedAtIso: LATER,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  };
  const deps = {
    runRepo: fx.repo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => FROZEN_MANIFEST_JSON,
      readBriefFile: async () => BRIEF_PROSE,
      readChangedPaths: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    },
    reconcileAttempt: {
      reconcileAttempt: async () => {
        const stored = (await attemptRepo.findAttemptById('attempt-example-1'))!;
        if (stored.state !== 'running') {
          return { outcome: 'refused', reason: 'already settled' };
        }
        return ended
          ? { outcome: 'ended', attempt: await change({ state: 'ended', completionReceipt: receipt }), receipt }
          : { outcome: 'active', attempt: stored, status: {} };
      },
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid,
    dispatchAttempt: {
      dispatchAttempt: async () => {
        calls.push('dispatch');
        return { outcome: 'started', attempt: await change({ state: 'running', sessionId: 'session-1' }), sessionId: 'session-1' };
      },
    },
    stopAttempt: {
      stopAttempt: async () => {
        calls.push('stop');
        const attempt = await change({ state: 'cancelled', outcome: 'stopped', completionReceipt: receipt });
        return { outcome: 'terminated', attempt, receipt, capacityReleased: true };
      },
    },
    commitEditOnlyAttempt: { commitEditOnlyAttempt: async () => ({ outcome: 'not-edit-only' }) },
    collectAttemptArtifacts: {
      collectAttemptArtifacts: async () => {
        calls.push('collect');
        const artifacts = {
          headCommit: 'd'.repeat(40),
          commitsSinceBase: ['d'.repeat(40)],
          collectedArtifactPaths: [],
          notes: 'missing' as const,
        };
        await change({ state: 'collected', outcome: 'done', artifacts });
        return { outcome: 'collected', artifacts };
      },
    },
    cancelPreparedAttempt: { cancelPreparedAttempt: async () => ({ outcome: 'refused', reason: 'unused' }) },
    prepareBrief: {
      prepareBriefPackage: async () => {
        calls.push('prepare');
        return { outcome: 'refused', reason: 'unused' };
      },
    },
    evaluateAttemptGate: {
      evaluateAttemptGate: async () => {
        calls.push('gate');
        return { verdict: options.gateVerdict ?? 'pending', results: [] };
      },
    },
    reviewRequest: {
      requestReview: async () => {
        calls.push('review');
        return { outcome: 'unknown', reason: 'unused' };
      },
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    sameModelFamily: (left: string, right: string) => left === right,
  } as unknown as AdvanceLaneRunDependencies;
  const advance = new AdvanceLaneRunUseCase(deps);
  const useCase = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease: fx.driverLease,
    runRepo: fx.repo,
    runJournal: fx.journal,
    halt: fx.halt,
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance,
    now: () => clock,
    ...(options.haltScope === undefined ? {} : { dispatchStaggerMs: 0 }),
    creditFloor: {
      ...(options.haltScope === undefined ? {} : { haltScope: options.haltScope }),
      minUsd: 10,
      readCredit: async () => balance,
      unusableReadings: await unusableCount(2),
      setHalt: fx.halt,
    },
  });
  const passAt = (nowIso: string) => {
    clock = nowIso;
    return useCase.runPass({ holderId: HOLDER, nowIso });
  };
  if (options.crashAfterDispatch === true) {
    await expect(passAt(NOW)).rejects.toThrow('crashed after the dispatch');
  } else {
    await passAt(NOW);
  }
  expect(calls).toEqual(['dispatch']);
  expect((await attemptRepo.findAttemptById('attempt-example-1'))?.state).toBe('running');
  return {
    fx,
    calls,
    advance,
    passAt,
    setBalance: (next: Balance) => {
      balance = next;
    },
    endLane: () => {
      ended = true;
    },
    /** `unusableCount(2)` was reset by the good first reading: two more unusable passes come before the block. */
    spendUnusableReadings: async () => {
      balance = { unavailable: true };
      await passAt(NOW);
      await passAt(NOW);
    },
  };
}

describe('a running lane while the credit floor holds the conductor', () => {
  const HOLDS = [
    ['a halt', async (lane: Awaited<ReturnType<typeof runningLane>>) => lane.setBalance({ usd: 5 })],
    ['a block', async (lane: Awaited<ReturnType<typeof runningLane>>) => lane.spendUnusableReadings()],
  ] as const;

  it.each(HOLDS)('%s stops it at its time limit, over later passes too, and starts nothing', async (_name, hold) => {
    const lane = await runningLane();
    await hold(lane);

    expect(await lane.passAt(LATER)).toMatchObject({ halted: true });
    expect(lane.calls).toEqual(['dispatch']);
    expect(await lane.passAt(PAST_LIMIT)).toMatchObject({ halted: true });
    await lane.passAt(PAST_LIMIT);

    expect(lane.calls).toEqual(['dispatch', 'stop']);
  });

  it.each(HOLDS)('%s collects it once when it ends; gate and review start only after the hold', async (_name, hold) => {
    const lane = await runningLane();
    await hold(lane);
    lane.endLane();

    await lane.passAt(LATER);
    await lane.passAt(LATER);
    const report = await lane.passAt(LATER);

    expect(lane.calls).toEqual(['dispatch', 'collect']);
    expect(report).toMatchObject({ halted: true, runs: [{ steps: [{ outcome: 'waiting', reason: 'halted' }] }] });

    // The same wiring does reach the gate and the review beside it once the balance is back.
    lane.setBalance({ usd: 50 });
    await lane.fx.halt.set({ halted: false, nowIso: LATER });
    expect(await lane.passAt(LATER)).toMatchObject({ halted: false });
    expect(lane.calls.slice(0, 2)).toEqual(['dispatch', 'collect']);
    expect(lane.calls.slice(2).sort()).toEqual(['gate', 'review']);
  });

  it.each(HOLDS)('%s stops at its limit a lane whose start a crash left half recorded', async (_name, hold) => {
    const lane = await runningLane({ crashAfterDispatch: true });
    await hold(lane);

    await lane.passAt(LATER);
    expect(lane.calls).toEqual(['dispatch']);
    await lane.passAt(PAST_LIMIT);
    await lane.passAt(PAST_LIMIT);

    expect(lane.calls).toEqual(['dispatch', 'stop']);
  });

  it('an operator halt neither stops nor collects it, also when asked for over a credit halt', async () => {
    const operator = await runningLane();
    await operator.fx.halt.set({ halted: true, nowIso: NOW });
    await operator.passAt(PAST_LIMIT);
    operator.endLane();
    await operator.passAt(PAST_LIMIT);
    expect(operator.calls).toEqual(['dispatch']);

    const both = await runningLane();
    both.setBalance({ usd: 5 });
    await both.passAt(LATER);
    await expect(both.fx.halt.set({ halted: true, nowIso: LATER })).resolves.toMatchObject({ outcome: 'unchanged' });
    await both.passAt(PAST_LIMIT);
    expect(both.calls).toEqual(['dispatch']);
  });

  it('a killall halt over a credit halt stops every action', async () => {
    const lane = await runningLane();
    lane.setBalance({ usd: 5 });
    await lane.passAt(LATER);
    const advance = new ScriptedAdvance();
    await new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: lane.fx.driverLease,
      runRepo: lane.fx.repo,
      runJournal: lane.fx.journal,
      halt: lane.fx.halt,
      killallHalt: { read: async () => ({ state: 'unreadable' }) },
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => LATER,
    }).runPass({ holderId: HOLDER, nowIso: LATER });
    expect(advance.requests.map(({ halted, creditHold }) => [halted, creditHold])).toEqual([[true, undefined]]);
  });

  it('a good balance does not lift a credit halt; an operator does, and the run goes on', async () => {
    const lane = await runningLane();
    lane.setBalance({ usd: 5 });
    await lane.passAt(LATER);
    lane.setBalance({ usd: 50 });
    expect(await lane.passAt(LATER)).toMatchObject({ halted: true });
    expect(await lane.fx.halt.read()).toMatchObject({ state: 'halted' });

    await lane.fx.halt.set({ halted: false, nowIso: LATER });
    expect(await lane.passAt(LATER)).toMatchObject({ halted: false });
  });
});

describe('a halt of new model work only', () => {
  type Lane = Awaited<ReturnType<typeof runningLane>>;
  const HOLDS = [
    ['the halt of the credit floor', async (lane: Lane) => lane.setBalance({ usd: 5 })],
    ['a pass the credit floor blocks', async (lane: Lane) => lane.spendUnusableReadings()],
    ['the halt of an operator', async (lane: Lane) => void (await lane.fx.halt.haltNewModelWork(NOW))],
  ] as const;

  it.each(HOLDS)('%s lets an ended lane be collected and gated, then waits before the review until the lift', async (_name, hold) => {
    const lane = await runningLane({ haltScope: 'new-model-work', gateVerdict: 'passed' });
    await hold(lane);
    lane.endLane();

    for (let pass = 0; pass < 4; pass += 1) {
      expect(await lane.passAt(LATER)).toMatchObject({ halted: true });
    }
    expect(lane.calls).toEqual(['dispatch', 'collect', 'gate']);
    const before = await lane.fx.repo.get(RUN_ID);
    const entries = await lane.fx.journal.listForRun(RUN_ID);
    const report = await lane.passAt(LATER);
    expect(report).toMatchObject({ runs: [{ steps: [{ outcome: 'waiting', reason: 'halted' }] }] });
    // The wait costs nothing: no park, round, seat or journal entry.
    expect(await lane.fx.journal.listForRun(RUN_ID)).toEqual(entries);
    expect(await lane.fx.repo.get(RUN_ID)).toMatchObject({ parked: null, round: 0, cursors: before!.cursors });

    lane.setBalance({ usd: 50 });
    await lane.fx.halt.set({ halted: false, nowIso: LATER });
    expect(await lane.passAt(LATER)).toMatchObject({ halted: false });
    expect(lane.calls.slice(0, 4)).toEqual(['dispatch', 'collect', 'gate', 'review']);
  });

  it.each(HOLDS)('%s still stops a lane at its time limit and starts no other seat', async (_name, hold) => {
    const lane = await runningLane({ haltScope: 'new-model-work' });
    await hold(lane);
    await lane.passAt(PAST_LIMIT);
    await lane.passAt(PAST_LIMIT);
    const report = await lane.passAt(PAST_LIMIT);
    expect(lane.calls).toEqual(['dispatch', 'stop']);
    expect(report).toMatchObject({ runs: [{ steps: [{ outcome: 'waiting', reason: 'halted' }] }] });
    // No attempt is prepared on the next seat, and nothing is parked.
    expect(await lane.fx.repo.get(RUN_ID)).toMatchObject({ attemptIds: ['attempt-example-1'], parked: null });
  });

  it('a plain halt over it, and a killall halt beside it, freeze everything', async () => {
    const plain = await runningLane({ haltScope: 'new-model-work' });
    await plain.fx.halt.haltNewModelWork(NOW);
    await expect(plain.fx.halt.set({ halted: true, nowIso: LATER })).resolves.toMatchObject({ outcome: 'unchanged' });
    plain.endLane();
    await plain.passAt(PAST_LIMIT);
    expect(plain.calls).toEqual(['dispatch']);

    const lane = await runningLane();
    await lane.fx.halt.haltNewModelWork(NOW);
    const advance = new ScriptedAdvance();
    await new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: lane.fx.driverLease,
      runRepo: lane.fx.repo,
      runJournal: lane.fx.journal,
      halt: lane.fx.halt,
      killallHalt: { read: async () => ({ state: 'halted' }) },
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => LATER,
    }).runPass({ holderId: HOLDER, nowIso: LATER });
    expect(advance.requests.map(({ halted, newModelWorkHeld }) => [halted, newModelWorkHeld])).toEqual([[true, undefined]]);
  });

  it('starts no queued unit, releases no held order and probes no seat', async () => {
    const fx = stores();
    await fx.halt.haltNewModelWork(NOW);
    const asked: string[] = [];
    await expect(fx.repo.create(runRecord())).resolves.toMatchObject({ outcome: 'saved' });
    const advance = new ScriptedAdvance();
    await new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
      advance,
      now: () => NOW,
      preflightRunnerPairs: async () => void asked.push('preflight'),
      releaseHeldWorkOrders: async () => void asked.push('release'),
      startWaitingUnits: async (_nowIso, mayStart) => void asked.push(`may start: ${String(await mayStart())}`),
    }).runPass({ holderId: HOLDER, nowIso: NOW });
    expect(asked).toEqual(['may start: false']);
    expect(advance.requests).toMatchObject([{ halted: false, newModelWorkHeld: true }]);
    await expect(advance.requests[0]!.haltedNow!()).resolves.toBe(false);
    await expect(advance.requests[0]!.newModelWorkHeldNow!()).resolves.toBe(true);
  });

  /** One step of the run outside a pass, as if the halt began while the step was at work. */
  async function stepWithLateHalt(lane: Lane): Promise<AdvanceLaneRunResult> {
    const { lease } = (await lane.fx.repo.get(RUN_ID))!;
    return lane.advance.advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: lease!.fence },
      halted: false,
      newModelWorkHeldNow: async () => true,
      nowIso: NOW,
    });
  }

  it('a halt that begins during the gate step stops the review beside the gate', async () => {
    const lane = await runningLane({ haltScope: 'new-model-work' });
    lane.setBalance({ usd: 5 });
    lane.endLane();
    let gated = false;
    for (let step = 0; step < 6 && !gated; step += 1) {
      await stepWithLateHalt(lane);
      gated = lane.calls.includes('gate');
    }
    expect(lane.calls).toEqual(['dispatch', 'collect', 'gate']);
  });

  it('a halt that begins during the dispatch step sends nothing and writes no intent', async () => {
    const { fx, advance, dispatchRequests } = await realDispatchHarness();
    const leased = await fx.repo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, nowIso: NOW, leaseUntilIso: LATER });
    if (leased.outcome !== 'saved') throw new Error('the run lease must be free');
    const request = {
      runId: RUN_ID, lease: { holderId: HOLDER, fence: leased.record.lease!.fence }, halted: false, nowIso: NOW,
    };
    await expect(advance.advanceLaneRun({ ...request, newModelWorkHeldNow: async () => true })).resolves.toEqual({
      outcome: 'waiting', reason: 'halted',
    });
    expect(dispatchRequests).toEqual([]);
    expect(await fx.journal.listForRun(RUN_ID)).toEqual([]);

    await advance.advanceLaneRun({ ...request, newModelWorkHeldNow: async () => false });
    expect(dispatchRequests).toHaveLength(1);
  });
});

describe('a parked run while the credit floor holds the conductor', () => {
  /** A parked run with a resume the operator asked for, over the real resume step. */
  async function parkedRun(requested: boolean, haltScope?: 'new-model-work') {
    const fx = stores();
    const advance = new ScriptedAdvance();
    const automatic: string[] = [];
    let balance: Balance = { usd: 5 };
    const created = LaneRun.create({
      ...BASE_RECORD,
      parked: { reason: 'ambiguous', qualifier: 'dispatch', parkedFrom: 'ready', questionId: null },
      parkCount: 1,
    });
    if (!created.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    await expect(fx.repo.create(created.value.toRecord())).resolves.toMatchObject({ outcome: 'saved' });
    await fx.journal.append(laneRunConductEntry('01JB0000000000000000000001', RUN_ID, 'parked', NOW));
    const resume = new ResumeLaneRunUseCase({ runRepo: fx.repo, runJournal: fx.journal, newUlid: ulidFactory() });
    if (requested) {
      await expect(
        resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000002', nowIso: NOW }),
      ).resolves.toMatchObject({ outcome: 'resume-recorded' });
    }
    const counter = await unusableCount(2);
    const useCase = new RunConductorPassUseCase({
      isProxy: () => false,
      driverLease: fx.driverLease,
      runRepo: fx.repo,
      runJournal: fx.journal,
      halt: fx.halt,
      resume,
      advance,
      now: () => PAST_LIMIT,
      creditFloor: {
        minUsd: 10, readCredit: async () => balance, unusableReadings: counter, setHalt: fx.halt,
        ...(haltScope === undefined ? {} : { haltScope }),
      },
      autoEscalate: {
        afterMinutes: 30,
        newUlid: () => '01JB0000000000000000000009',
        resume: {
          requestResume: async (request) => {
            automatic.push(request.runId);
            return { outcome: 'refused', reason: 'not-parked' } as never;
          },
        },
      },
    });
    return {
      fx,
      automatic,
      setBalance: (next: Balance) => {
        balance = next;
      },
      run: () => useCase.runPass({ holderId: HOLDER, nowIso: PAST_LIMIT }),
      isParked: async () => (await fx.repo.get(RUN_ID))?.parked !== null,
    };
  }

  it.each([
    ['a halt', { usd: 5 }],
    ['a block', { unavailable: true }],
  ] as const)('%s leaves a requested resume pending; the first pass after it applies the resume', async (_name, held) => {
    const parked = await parkedRun(true);
    parked.setBalance(held);
    const before = await parked.fx.journal.listForRun(RUN_ID);

    expect(await parked.run()).toMatchObject({ halted: true });
    expect(await parked.run()).toMatchObject({ halted: true });
    expect(await parked.isParked()).toBe(true);
    expect(await parked.fx.journal.listForRun(RUN_ID)).toEqual(before);

    parked.setBalance({ usd: 50 });
    await parked.fx.halt.set({ halted: false, nowIso: PAST_LIMIT });
    expect(await parked.run()).toMatchObject({ halted: false });
    expect(await parked.isParked()).toBe(false);
  });

  it.each([
    ['a halt', { usd: 5 }],
    ['a block', { unavailable: true }],
  ] as const)('%s of new model work only applies a requested resume and asks for none itself', async (_name, held) => {
    const parked = await parkedRun(true, 'new-model-work');
    parked.setBalance(held);
    expect(await parked.run()).toMatchObject({ halted: true });
    expect(await parked.isParked()).toBe(false);

    const unasked = await parkedRun(false, 'new-model-work');
    unasked.setBalance(held);
    await unasked.run();
    expect(unasked.automatic).toEqual([]);
  });

  it('an operator halt still applies a requested resume', async () => {
    const parked = await parkedRun(true);
    await parked.fx.halt.set({ halted: true, nowIso: PAST_LIMIT });

    expect(await parked.run()).toMatchObject({ halted: true });
    expect(await parked.isParked()).toBe(false);
  });

  it.each([
    ['a halt', { usd: 5 }],
    ['a block', { unavailable: true }],
  ] as const)('%s asks for no automatic resume', async (_name, held) => {
    const parked = await parkedRun(false);
    parked.setBalance(held);
    await parked.run();
    expect(parked.automatic).toEqual([]);

    parked.setBalance({ usd: 50 });
    await parked.fx.halt.set({ halted: false, nowIso: PAST_LIMIT });
    await parked.run();
    expect(parked.automatic).toEqual([RUN_ID]);
  });

  it("an operator's halt of new model work asks for no automatic resume", async () => {
    const parked = await parkedRun(false);
    parked.setBalance({ usd: 50 });
    await parked.fx.halt.haltNewModelWork(NOW);
    await parked.run();
    expect(parked.automatic).toEqual([]);

    await parked.fx.halt.set({ halted: false, nowIso: PAST_LIMIT });
    await parked.run();
    expect(parked.automatic).toEqual([RUN_ID]);
  });
});

describe('what the credit floor records', () => {
  it('names only its own halt, on disk and for a second reader', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'credit-hold-'));
    onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
    const halt = new ConductorHaltAdapter({ stateDir });
    const reader = new ConductorHaltAdapter({ stateDir, readOnly: true });
    const isCredit = async () => reader.isCreditHalt(await reader.read());

    await halt.haltForCredit(NOW);
    expect(await isCredit()).toBe(true);
    // The marker itself keeps its three keys, so an older build reads it as before.
    const [marker] = JSON.parse(readFileSync(join(stateDir, 'conductor-halt.json'), 'utf8')) as object[];
    expect(Object.keys(marker!).sort()).toEqual(['changedAtIso', 'halted', 'version']);

    await halt.set({ halted: true, nowIso: LATER });
    expect(await isCredit()).toBe(false);
    await halt.haltForCredit(LATER);
    expect(await isCredit()).toBe(false);
    await halt.set({ halted: false, nowIso: LATER });
    await halt.set({ halted: true, nowIso: LATER });
    expect(await isCredit()).toBe(false);

    await halt.set({ halted: false, nowIso: LATER });
    await halt.haltForCredit(LATER);
    writeFileSync(join(stateDir, 'conductor-credit-hold.json'), 'not json');
    expect(await isCredit()).toBe(false);
  });

  it('refuses a start during a block until a usable reading or 30 minutes without a pass', async () => {
    const halt = new ConductorHaltAdapter();
    expect(await halt.readForStart(NOW)).toMatchObject({ state: 'clear' });
    await halt.noteCreditBlock(true, NOW);
    expect(await halt.readForStart(LATER)).toMatchObject({ state: 'halted' });
    expect(await halt.read()).toMatchObject({ state: 'clear' });
    expect(await halt.readForStart(PAST_LIMIT)).toMatchObject({ state: 'clear' });

    await halt.noteCreditBlock(false, LATER);
    expect(await halt.readForStart(LATER)).toMatchObject({ state: 'clear' });
    expect(await halt.lastCreditBlockIso()).toBe(NOW);
  });

  it('two unusable readings refuse no start, the third does, and a usable one ends it', async () => {
    const fx = stores();
    let balance: Balance = { unavailable: true };
    const useCase = pass(fx, new ScriptedAdvance(), {
      minUsd: 10,
      readCredit: async () => balance,
      unusableReadings: creditFloorUnusableCount(),
      setHalt: fx.halt,
    });
    const startAfterPass = async () => {
      await useCase.runPass({ holderId: HOLDER, nowIso: NOW });
      return (await fx.halt.readForStart(NOW)).state;
    };

    expect([await startAfterPass(), await startAfterPass(), await startAfterPass()]).toEqual(['clear', 'clear', 'halted']);
    balance = { usd: 20 };
    expect(await startAfterPass()).toBe('clear');
  });

  it('resolves the notices once when the balance is good, not on an unusable or a low reading', async () => {
    const fx = stores();
    let balance: Balance = { unavailable: true };
    let resolved = 0;
    const useCase = pass(fx, new ScriptedAdvance(), {
      minUsd: 10,
      readCredit: async () => balance,
      unusableReadings: await unusableCount(2),
      setHalt: fx.halt,
      recordAttentionItem: async () => undefined,
      attentionProjectId: async () => 'project-credit-floor',
      resolveAttentionItems: async () => {
        resolved += 1;
        if (resolved === 1) {
          throw new Error('store busy');
        }
      },
    });
    const run = () => useCase.runPass({ holderId: HOLDER, nowIso: NOW });
    await run();
    expect(resolved).toBe(0);
    balance = { usd: 20 };
    await run(); // refused by the store: tried again
    await run();
    await run();
    expect(resolved).toBe(2);
    balance = { usd: 5 };
    await run();
    expect(resolved).toBe(2);
    await fx.halt.set({ halted: false, nowIso: NOW });
    balance = { usd: 20 };
    await run();
    expect(resolved).toBe(3);
  });
});
