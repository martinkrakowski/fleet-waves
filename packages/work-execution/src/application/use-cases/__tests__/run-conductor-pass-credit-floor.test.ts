// SPEND-1B: the conductor pass admits no action when the real credit balance is below its configured floor.
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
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
      setHalt: { set: async () => ({ outcome: 'refused', reason: 'marker-unreadable' }) },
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
