// Lane S1e: the operator surface for the seat plan. These tests prove the
// CLI wiring — `brief prepare --seatPlan/--seatPlanFromInstallation`,
// `attempt fix` passing unhealthy seat ids, and the read-only
// `attempt next-seat` — against the seat-plan domain helpers and a v2
// installation fixture with distinct model families.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runCli, type CliIo } from '../index.js';
import { createFleetCliRuntime } from '../composition.js';
import { seatPlanFromCatalog } from '@fleet/work-execution';
import {
  deriveInstallationModel,
  isFleetInstallationV2,
  type FleetInstallation,
  type FleetInstallationModel,
} from '@fleet/installation';
import { SeatPlan, SeatTicketRepositoryAdapter, type AttemptRecord } from '@fleet/work-execution';
import { ProjectProfileRepositoryAdapter } from '@fleet/operator-coordination';

function capturingIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) },
    stdout,
    stderr,
  };
}

// ---------------------------------------------------------------------------
// Fixture: a v2 installation with four seats, families distinct.
// ---------------------------------------------------------------------------

function makeInstallation(overrides: Partial<FleetInstallation> = {}): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    seats: [
      { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', agent: 'lane', roles: ['implementer'], costClass: 'paid' },
      { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid' },
      { id: 'impl-c', tool: 'opencode', model: 'acme/glm-5.3', variant: 'low', roles: ['implementer'], costClass: 'paid' },
      { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
    ],
    chains: {
      implementer: [{ seatId: 'impl-a' }],
      fix: [{ seatId: 'impl-b' }, { seatId: 'impl-c', triggers: ['429'] }],
      reviewer: [{ seatId: 'rev-a' }],
    },
    ...overrides,
  };
}

function installationModel(overrides: Partial<FleetInstallation> = {}): FleetInstallationModel {
  return deriveInstallationModel(makeInstallation(overrides)).model;
}

function planOf(result: ReturnType<typeof seatPlanFromCatalog>) {
  if ('reason' in result) {
    throw new Error(`expected a plan, got reason: ${result.reason}`);
  }
  return result.plan;
}

// ---------------------------------------------------------------------------
// CLI tests
// ---------------------------------------------------------------------------

function briefArgs(extra: string[] = []): string[] {
  return [
    'brief',
    'prepare',
    '--workOrderId',
    'wo-s1e',
    '--projectId',
    'proj-s1e',
    '--taskId',
    'task-s1e',
    '--laneId',
    'lane-s1e',
    '--repository',
    'github.com/org/repo',
    '--baseCommit',
    'abc123',
    '--policyRevision',
    'pol-1',
    '--ownedPaths',
    'src/',
    '--seatTool',
    'opencode',
    '--independentReviewer',
    'reviewer-model',
    ...extra,
  ];
}

interface CapturedBriefRequest {
  modelAssignment?: { model?: string; variant?: string; fallbackModel?: string; seatTool?: string; agent?: string };
  seatPlan?: unknown;
}

interface StubPrepareBrief {
  prepareBriefPackage(req: CapturedBriefRequest): Promise<{ outcome: 'prepared'; prepared: unknown }>;
}

function stubPrepare(runtime: ReturnType<typeof createFleetCliRuntime>) {
  let captured: CapturedBriefRequest | undefined;
  const stub = runtime.execution.prepareBriefPackage as unknown as StubPrepareBrief;
  stub.prepareBriefPackage = async (req) => {
    captured = req;
    return {
      outcome: 'prepared',
      prepared: {
        attemptId: 'att-s1e',
        briefDigest: 'digest',
        prosePath: '.lane/brief.md',
        manifestPath: '.lane/brief-manifest.json',
        selectedKnowledgeVersions: [],
      },
    };
  };
  return { captured: () => captured };
}

describe('brief prepare seat-plan flags', () => {
  it('sends exactly today\'s request when neither seat-plan flag is given', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { captured } = stubPrepare(rt);
    const { io, stdout } = capturingIo();

    const exitCode = await runCli(briefArgs(['--model', 'acme/minimax-m3.1-flash']), io, rt);

    expect(exitCode).toBe(0);
    expect(stdout).toHaveLength(1);
    const req = captured();
    expect(req).toBeDefined();
    expect('seatPlan' in (req ?? {})).toBe(false);
    expect(req?.modelAssignment?.model).toBe('acme/minimax-m3.1-flash');
  });

  it('refuses both flags together (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(
      briefArgs(['--seatPlan', '{"version":1}', '--seatPlanFromInstallation']),
      io,
      rt,
    );

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("takes '--seatPlan' or '--seatPlanFromInstallation', not both");
    expect(stdout).toHaveLength(0);
  });

  it('rejects a JSON --seatPlan that is not a valid seat plan (exit 2), never a crash', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlan', '{"version":1}']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("'--seatPlan' is not a valid seat plan");
    expect(stderr.join('')).not.toContain('TypeError');
    expect(stdout).toHaveLength(0);
  });

  it('rejects a malformed JSON --seatPlan (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlan', 'not-json']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("requires a JSON object in '--seatPlan'");
    expect(stdout).toHaveLength(0);
  });

  it('--seatPlanFromInstallation needs a v2 installation (exit 2)', async () => {
    const rt = createFleetCliRuntime({});
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlanFromInstallation']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("'--seatPlanFromInstallation' needs a v2 installation");
    expect(stdout).toHaveLength(0);
  });

  it('accepts --seatPlanFromInstallation=false (treated as absent)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { captured } = stubPrepare(rt);
    const { io } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlanFromInstallation=false']), io, rt);

    expect(exitCode).toBe(0);
    const req = captured();
    expect(req).toBeDefined();
    expect('seatPlan' in (req ?? {})).toBe(false);
  });

  it('rejects a non-boolean --seatPlanFromInstallation value (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlanFromInstallation=banana']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("'--seatPlanFromInstallation' takes no value, or true or false");
    expect(stdout).toHaveLength(0);
  });

  it('fills the model assignment from the first healthy first-pass seat', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    const { captured } = stubPrepare(rt);
    const { io } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlanFromInstallation']), io, rt);

    expect(exitCode).toBe(0);
    const req = captured();
    expect(req?.modelAssignment?.model).toBe('acme/minimax-m3.1-flash');
    expect(req?.modelAssignment?.seatTool).toBe('opencode');
    expect(req?.modelAssignment?.agent).toBe('lane');
    const plan = req?.seatPlan as { 'first-pass'?: { id: string }[] } | undefined;
    expect(plan?.['first-pass']?.[0]?.id).toBe('impl-a');
  });

  it('refuses when every first-pass seat is unhealthy (exit 2)', async () => {
    const rt = createFleetCliRuntime({
      installation: makeInstallation({
        seats: [
          { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', agent: 'lane', roles: ['implementer'], costClass: 'paid', health: 'unhealthy' },
          { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid' },
          { id: 'impl-c', tool: 'opencode', model: 'acme/glm-5.3', variant: 'low', roles: ['implementer'], costClass: 'paid' },
          { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
        ],
      }),
    });
    const { io, stdout, stderr } = capturingIo();

    const exitCode = await runCli(briefArgs(['--seatPlanFromInstallation']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain('Every first-pass seat of the seat plan is unhealthy');
    expect(stdout).toHaveLength(0);
  });
});

describe('attempt next-seat', () => {
  function makePrior(): AttemptRecord {
    return {
      id: 'att-s1e-prior',
      workOrderId: 'wo-s1e',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/lanes/s1e',
      baseCommit: 'abc123',
      state: 'collected',
      outcome: 'done',
      briefDigest: 'digest',
      briefPackagePath: '.lane/brief.md',
      sessionId: 'session-1',
      completionReceipt: null,
      artifacts: null,
      seatPlan: planOf(seatPlanFromCatalog(installationModel())),
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'impl-a',
        model: 'acme/minimax-m3.1-flash',
        tool: 'opencode',
        variant: null,
        agent: 'lane',
      },
      runner: {
        kind: 'opencode',
        remotePort: null,
        host: null,
        agent: 'lane',
        model: 'acme/minimax-m3.1-flash',
        variant: 'default',
      },
      stopReason: 'none',
      createdAtIso: '2026-10-27T08:00:00.000Z',
      updatedAtIso: '2026-10-27T08:00:00.000Z',
    };
  }

  type CliRuntime = ReturnType<typeof createFleetCliRuntime>;

  async function registerOrder(rt: CliRuntime): Promise<void> {
    await rt.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-s1e',
      projectId: 'proj-s1e',
      taskId: 'task-s1e',
      laneId: 'lane-s1e',
      repository: 'github.com/org/repo',
      baseCommit: 'abc123',
      ownedPaths: ['src/'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'approved',
      revision: 1,
      createdAtIso: '2026-10-27T07:00:00.000Z',
      updatedAtIso: '2026-10-27T07:00:00.000Z',
    });
  }

  async function nextSeat(rt: CliRuntime, attemptId: string, role: 'fix' | 'review') {
    const { io, stdout } = capturingIo();
    const exitCode = await runCli(['attempt', 'next-seat', '--attemptId', attemptId, '--role', role], io, rt);
    return { exitCode, answer: JSON.parse(stdout.join('')) as unknown };
  }

  it('prints the next fix seat and the review seat', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt(makePrior());

    const { io, stdout } = capturingIo();
    const fixCode = await runCli(['attempt', 'next-seat', '--attemptId', 'att-s1e-prior', '--role', 'fix'], io, rt);
    expect(fixCode).toBe(0);
    const fix = JSON.parse(stdout.join('')) as { outcome: string; seat: { id: string } };
    expect(fix.outcome).toBe('selected');
    expect(fix.seat.id).toBe('impl-b');

    const reviewIo = capturingIo();
    const reviewCode = await runCli(['attempt', 'next-seat', '--attemptId', 'att-s1e-prior', '--role', 'review'], reviewIo.io, rt);
    expect(reviewCode).toBe(0);
    const review = JSON.parse(reviewIo.stdout.join('')) as { outcome: string; seat: { id: string } };
    expect(review.outcome).toBe('selected');
    expect(review.seat.id).toBe('rev-a');
  });

  it('reports exhausted when the fix seat is unhealthy (exit 1)', async () => {
    const rt = createFleetCliRuntime({
      installation: makeInstallation({
        seats: [
          { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', agent: 'lane', roles: ['implementer'], costClass: 'paid' },
          { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid', health: 'unhealthy' },
          { id: 'impl-c', tool: 'opencode', model: 'acme/glm-5.3', variant: 'low', roles: ['implementer'], costClass: 'paid' },
          { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
        ],
      }),
    });
    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt(makePrior());

    const { io, stdout } = capturingIo();
    const exitCode = await runCli(['attempt', 'next-seat', '--attemptId', 'att-s1e-prior', '--role', 'fix'], io, rt);

    expect(exitCode).toBe(1);
    expect(stdout.join('')).toContain('impl-c: waits for rate-limited');
  });

  it('refuses an unknown attempt (exit 1) and a bad role (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });

    const unknownIo = capturingIo();
    const unknownCode = await runCli(['attempt', 'next-seat', '--attemptId', 'nope', '--role', 'fix'], unknownIo.io, rt);
    expect(unknownCode).toBe(1);
    expect(unknownIo.stdout.join('')).toContain('Attempt not found');

    const badRoleIo = capturingIo();
    const badRoleCode = await runCli(['attempt', 'next-seat', '--attemptId', 'att-s1e-prior', '--role', 'other'], badRoleIo.io, rt);
    expect(badRoleCode).toBe(2);
  });

  const stateDirs: string[] = [];
  afterEach(() => {
    for (const dir of stateDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A state directory holding the work order and first attempt, and a reader of every byte in it. */
  async function durableState(installation: FleetInstallation = makeInstallation(), prior: AttemptRecord = makePrior()) {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-next-seat-'));
    stateDirs.push(stateDir);
    const seed = createFleetCliRuntime({ installation, stateDir });
    await registerOrder(seed);
    await seed.execution.attemptRepository.saveAttempt(prior);
    const snapshot = () =>
      (readdirSync(stateDir, { recursive: true }) as string[])
        .filter((name) => statSync(join(stateDir, name)).isFile())
        .sort()
        .map((name) => [name, readFileSync(join(stateDir, name), 'base64')]);
    /** Asks a fresh runtime over the state directory, and requires that no byte of it changed. */
    const ask = async (role: 'fix' | 'review') => {
      const before = snapshot();
      const result = await nextSeat(createFleetCliRuntime({ installation, stateDir }), prior.id, role);
      expect(snapshot()).toEqual(before);
      return result;
    };
    return { stateDir, seed, ask };
  }

  /** Two plain fix seats, so the second is chosen only when something rules out the first. */
  function twoFixSeats(first: Record<string, unknown> = {}): FleetInstallation {
    const seats = makeInstallation().seats!.map((seat) => (seat.id === 'impl-b' ? { ...seat, ...first } : seat));
    return makeInstallation({ seats, chains: { implementer: [{ seatId: 'impl-a' }], fix: [{ seatId: 'impl-b' }, { seatId: 'impl-c' }], reviewer: [{ seatId: 'rev-a' }] } });
  }

  function priorOf(installation: FleetInstallation): AttemptRecord {
    return { ...makePrior(), seatPlan: planOf(seatPlanFromCatalog(deriveInstallationModel(installation).model)) };
  }

  const secondFixSeat = { exitCode: 0, answer: { outcome: 'selected', role: 'fix', seatIndex: 1, seat: { id: 'impl-c' } } };

  it('next-seat answers from a state directory and leaves every byte of it', async () => {
    const { ask } = await durableState();

    expect(await ask('fix')).toMatchObject({ exitCode: 0, answer: { outcome: 'selected', seat: { id: 'impl-b' } } });
    expect(await ask('review')).toMatchObject({ exitCode: 0, answer: { outcome: 'selected', seat: { id: 'rev-a' } } });
  });

  it('next-seat refuses an unreadable work order store and writes nothing', async () => {
    const { stateDir, ask } = await durableState();
    writeFileSync(join(stateDir, 'work-orders.json'), '{ damaged');

    expect(await ask('fix')).toEqual({ exitCode: 1, answer: { outcome: 'refused', reason: 'store-unreadable' } });
  });

  it('next-seat refuses an unreadable attempt store and writes nothing', async () => {
    const { stateDir, ask } = await durableState();
    writeFileSync(join(stateDir, 'attempts.json'), '{ damaged');

    expect(await ask('fix')).toEqual({ exitCode: 1, answer: { outcome: 'refused', reason: 'store-unreadable' } });
  });

  it('next-seat refuses an unreadable profile store and writes nothing', async () => {
    const installation = twoFixSeats({ costClass: 'free' });
    const { stateDir, ask } = await durableState(installation, priorOf(installation));
    writeFileSync(join(stateDir, 'project-profiles.json'), '{ damaged');

    expect(await ask('fix')).toEqual({
      exitCode: 1,
      answer: { outcome: 'refused', reason: 'project-profile-unreadable' },
    });
  });

  it('next-seat passes over a free seat the project does not allow', async () => {
    const installation = twoFixSeats({ costClass: 'free' });
    const { ask } = await durableState(installation, priorOf(installation));

    expect(await ask('fix')).toMatchObject(secondFixSeat);
  });

  it.each([
    { ours: false, other: true, seatId: 'impl-c' },
    { ours: true, other: false, seatId: 'impl-b' },
  ])('next-seat follows the profile of its own project (free seats allowed: $ours)', async ({ ours, other, seatId }) => {
    const installation = twoFixSeats({ costClass: 'free' });
    const { stateDir, ask } = await durableState(installation, priorOf(installation));
    const profiles = new ProjectProfileRepositoryAdapter({ stateDir });
    // The other project sorts first, so an answer taken from the head of the list would follow it.
    for (const [projectId, allowFreeSeats] of [['proj-a', other], ['proj-s1e', ours]] as const) {
      await profiles.saveProfile({
        projectId,
        displayName: projectId,
        repository: 'github.com/org/repo',
        designatedDispatcherHost: 'orchestrator-host',
        policyRevision: 'pol-1',
        maxConcurrentLanes: 1,
        runnerCapabilities: {},
        revision: 0,
        updatedAtIso: '2026-10-27T07:00:00.000Z',
        status: 'active',
        defaultBranch: null,
        allowFreeSeats,
        clones: {},
        gateProcedures: [],
        defaultAllowedPathPrefixes: [],
        lastProbe: null,
      });
    }

    expect(await ask('fix')).toMatchObject({ exitCode: 0, answer: { outcome: 'selected', seat: { id: seatId } } });
  });

  it('next-seat passes over a cooling seat', async () => {
    const installation = twoFixSeats();
    const { seed, ask } = await durableState(installation, priorOf(installation));
    expect(await ask('fix')).toMatchObject({ answer: { seat: { id: 'impl-b' } } });
    const nowIso = new Date().toISOString();
    await seed.execution.attemptRepository.saveAttempt({
      ...priorOf(installation),
      id: 'att-elsewhere',
      workOrderId: 'wo-other',
      seatSelection: { ...makePrior().seatSelection!, role: 'fix', seatId: 'impl-b', model: 'acme/argon-4' },
      runner: { ...priorOf(installation).runner!, model: 'acme/argon-4' },
      stopReason: 'rate-limited',
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    });

    expect(await ask('fix')).toMatchObject(secondFixSeat);
  });

  it('next-seat starts at the rotation ticket', async () => {
    const installation = { ...twoFixSeats(), policy: { seats: { rotate: ['fix' as const] } } };
    const { stateDir, ask } = await durableState(installation, priorOf(installation));
    await new SeatTicketRepositoryAdapter({ stateDir }).saveSeatTicket({
      version: 1,
      projectId: 'proj-s1e',
      role: 'fix',
      ticket: 1,
      revision: 1,
      updatedAtIso: '2026-10-27T08:00:00.000Z',
    });

    expect(await ask('fix')).toMatchObject(secondFixSeat);
  });

  it('next-seat refuses both roles when the only host is busy', async () => {
    const installation = makeInstallation({
      hosts: {
        'lane-example': {
          transport: 'local',
          worktreeRoot: '/tmp/next-seat-worktrees',
          tmpDir: '/tmp/next-seat-worktrees/.tmp',
          roles: ['orchestrator', 'lane-runner', 'verifier'],
          runner: {
            kind: 'opencode',
            port: 46000,
            capabilities: {
              networkEgressRestricted: false,
              cpuAndMemoryLimited: false,
              processTreeTermination: false,
              filesystemScope: 'inherited-directory',
            },
            maxLanes: 1,
          },
        },
      },
    });
    const { seed, ask } = await durableState(installation);
    await seed.execution.executionJournal.saveCapacityReservation({
      id: 'res-01JB0000000000000000000001',
      attemptId: 'att-s1e-prior',
      hostId: 'lane-example',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'lane-example',
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: null,
      worktreePath: '/lanes/s1e',
      reservedAtIso: '2026-10-27T08:00:00.000Z',
      releasedAtIso: null,
    });

    for (const role of ['fix', 'review'] as const) {
      expect(await ask(role)).toMatchObject({
        exitCode: 1,
        answer: { outcome: 'refused', reason: expect.stringContaining(': busy') },
      });
    }
  });

  it('next-seat prints the trigger classes of a fallback seat', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await registerOrder(rt);
    const prior = makePrior();
    await rt.execution.attemptRepository.saveAttempt({
      ...prior,
      seatSelection: { ...prior.seatSelection!, role: 'fix', seatId: 'impl-b', model: 'acme/argon-4' },
      runner: { ...prior.runner!, model: 'acme/argon-4' },
      stopReason: 'rate-limited',
    });
    const fallback = prior.seatPlan!.fix[1]!;
    expect(fallback.on?.length).toBeGreaterThan(0);

    expect(await nextSeat(rt, 'att-s1e-prior', 'fix')).toEqual({
      exitCode: 0,
      answer: { outcome: 'selected', role: 'fix', seatIndex: 1, seat: fallback },
    });
  });

  it('next-seat keeps its refusals for a missing attempt or plan', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await rt.execution.attemptRepository.saveAttempt({ ...makePrior(), id: 'att-no-plan', seatPlan: null });
    await rt.execution.attemptRepository.saveAttempt({
      ...makePrior(),
      id: 'att-bad-plan',
      seatPlan: { version: 1 } as unknown as AttemptRecord['seatPlan'],
    });

    for (const [attemptId, reason] of [
      ['nope', 'Attempt not found: nope'],
      ['att-no-plan', 'Attempt att-no-plan carries no seat plan'],
      ['att-bad-plan', 'Attempt att-bad-plan carries an invalid seat plan'],
    ] as const) {
      expect(await nextSeat(rt, attemptId, 'fix')).toEqual({ exitCode: 1, answer: { outcome: 'refused', reason } });
    }
  });

  it('next-seat answers only the latest attempt of a work order', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt(makePrior());
    expect((await nextSeat(rt, 'att-s1e-prior', 'fix')).exitCode).toBe(0);

    await rt.execution.attemptRepository.saveAttempt({
      ...makePrior(),
      id: 'att-s1e-later',
      createdAtIso: '2026-10-27T09:00:00.000Z',
    });

    for (const role of ['fix', 'review'] as const) {
      expect(await nextSeat(rt, 'att-s1e-prior', role)).toEqual({
        exitCode: 1,
        answer: {
          outcome: 'refused',
          reason: 'attempt att-s1e-prior is not the latest attempt of work order wo-s1e; the latest is att-s1e-later',
        },
      });
      expect((await nextSeat(rt, 'att-s1e-later', role)).answer).toMatchObject({ outcome: 'selected', role });
    }
    expect(await nextSeat(rt, 'nope', 'fix')).toEqual({
      exitCode: 1,
      answer: { outcome: 'refused', reason: 'Attempt not found: nope' },
    });
  });

  it('next-seat refuses when the preview cannot select', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await rt.execution.attemptRepository.saveAttempt(makePrior());

    for (const role of ['fix', 'review'] as const) {
      expect(await nextSeat(rt, 'att-s1e-prior', role)).toEqual({
        exitCode: 1,
        answer: { outcome: 'refused', reason: 'work-order-not-found' },
      });
    }

    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt({
      ...makePrior(),
      id: 'att-s1e-later',
      seatPlan: { version: 1 } as unknown as AttemptRecord['seatPlan'],
      createdAtIso: '2026-10-27T09:00:00.000Z',
    });

    expect(await nextSeat(rt, 'att-s1e-prior', 'fix')).toEqual({
      exitCode: 1,
      answer: { outcome: 'refused', reason: 'seat-plan-invalid' },
    });
  });

  it('next-seat exits 0 for a pinned preview answer and 1 for an exhausted one', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt(makePrior());
    const stub = rt.execution.previewSeatSelection as unknown as { execute: () => Promise<unknown> };

    stub.execute = async () => ({
      outcome: 'pinned',
      pinReason: 'retry-once',
      seatIndex: 0,
      seat: { id: 'rev-a', model: 'acme/grok-4.7', tool: 'opencode', variant: null, agent: null, billing: 'metered' },
    });
    expect(await nextSeat(rt, 'att-s1e-prior', 'review')).toEqual({
      exitCode: 0,
      answer: {
        outcome: 'selected',
        role: 'review',
        seatIndex: 0,
        seat: { id: 'rev-a', model: 'acme/grok-4.7', tool: 'opencode' },
      },
    });

    stub.execute = async () => ({ outcome: 'exhausted', reason: 'pinned-seat-unavailable', seat: null });
    expect(await nextSeat(rt, 'att-s1e-prior', 'review')).toEqual({
      exitCode: 1,
      answer: { outcome: 'refused', reason: 'pinned-seat-unavailable' },
    });
  });

  it('next-seat review excludes the family of a fix round with no runner', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    // A frozen plan may name a reviewer of a family the installation's chains no longer pair up.
    const plan = {
      ...planOf(seatPlanFromCatalog(installationModel())),
      fix: [{ id: 'impl-c', tool: 'opencode', model: 'acme/glm-5.3', variant: 'low' }],
      review: [
        { id: 'rev-x', tool: 'opencode', model: 'acme/argon-9' },
        { id: 'rev-glm', tool: 'opencode', model: 'acme/glm-4.7' },
        { id: 'rev-b', tool: 'opencode', model: 'acme/grok-4.7', variant: 'high', agent: 'review' },
      ],
    };
    await registerOrder(rt);
    await rt.execution.attemptRepository.saveAttempt({ ...makePrior(), seatPlan: plan });
    // Round 1 starts at the second review seat, which shares the fix model's family.
    await rt.execution.attemptRepository.saveAttempt({
      ...makePrior(),
      id: 'att-s1e-fix',
      kind: 'fix',
      fixNumber: 1,
      priorAttemptId: 'att-s1e-prior',
      seatPlan: plan,
      seatSelection: {
        role: 'fix',
        seatIndex: 0,
        seatId: 'impl-c',
        model: 'acme/glm-5.3',
        tool: 'opencode',
        variant: 'low',
        agent: null,
      },
      runner: null,
      createdAtIso: '2026-10-27T09:00:00.000Z',
    });

    expect(await nextSeat(rt, 'att-s1e-fix', 'review')).toEqual({
      exitCode: 0,
      answer: { outcome: 'selected', role: 'review', seatIndex: 2, seat: plan.review[2] },
    });
  });
});

describe('attempt fix', () => {
  function fixArgs(extra: string[] = []): string[] {
    return [
      'attempt',
      'fix',
      '--fixAttemptId',
      'att-s1e-fix',
      '--workOrderId',
      'wo-s1e',
      '--priorAttemptId',
      'att-s1e-prior',
      '--worktreePath',
      '/lanes/s1e',
      '--baseCommit',
      'abc123',
      '--numberedFixes',
      '["1. fix"]',
      ...extra,
    ];
  }

  function priorForFix(): AttemptRecord {
    const prior: AttemptRecord = {
      id: 'att-s1e-prior',
      workOrderId: 'wo-s1e',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/lanes/s1e',
      baseCommit: 'abc123',
      state: 'collected',
      outcome: 'done',
      briefDigest: 'digest',
      briefPackagePath: '.lane/brief.md',
      sessionId: 'session-1',
      completionReceipt: null,
      artifacts: null,
      seatPlan: planOf(seatPlanFromCatalog(installationModel())),
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'impl-a',
        model: 'acme/minimax-m3.1-flash',
        tool: 'opencode',
        variant: null,
        agent: 'lane',
      },
      runner: {
        kind: 'opencode',
        remotePort: null,
        host: null,
        agent: 'lane',
        model: 'acme/minimax-m3.1-flash',
        variant: 'default',
      },
      stopReason: 'none',
      createdAtIso: '2026-10-27T08:00:00.000Z',
      updatedAtIso: '2026-10-27T08:00:00.000Z',
    };
    return prior;
  }

  function installationWithUnhealthyImplB(): FleetInstallation {
    return makeInstallation({
      seats: [
        { id: 'impl-a', tool: 'opencode', model: 'acme/minimax-m3.1-flash', agent: 'lane', roles: ['implementer'], costClass: 'paid' },
        { id: 'impl-b', tool: 'opencode', model: 'acme/argon-4', roles: ['implementer'], costClass: 'paid', health: 'unhealthy' },
        { id: 'impl-c', tool: 'opencode', model: 'acme/glm-5.3', variant: 'low', roles: ['implementer'], costClass: 'paid' },
        { id: 'rev-a', tool: 'opencode', model: 'acme/grok-4.7', roles: ['reviewer'], costClass: 'paid' },
      ],
    });
  }

  it('prepares the fix attempt on the next eligible fix seat', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await rt.execution.attemptRepository.saveAttempt(priorForFix());

    const { io, stdout } = capturingIo();
    const exitCode = await runCli(fixArgs(), io, rt);

    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout.join('')) as { outcome: string; attempt: { seatSelection: { seatId: string } } };
    expect(result.outcome).toBe('prepared');
    expect(result.attempt.seatSelection.seatId).toBe('impl-b');
  });

  it('refuses when the installation marks the fix seat unhealthy (exit 1)', async () => {
    const rt = createFleetCliRuntime({ installation: installationWithUnhealthyImplB() });
    await rt.execution.attemptRepository.saveAttempt(priorForFix());

    const { io, stdout } = capturingIo();
    const exitCode = await runCli(fixArgs(), io, rt);

    expect(exitCode).toBe(1);
    expect(stdout.join('')).toContain('impl-c: waits for rate-limited');
  });

  it('adds --unhealthySeatIds to the installation\'s unhealthy list', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await rt.execution.attemptRepository.saveAttempt(priorForFix());

    const { io, stdout } = capturingIo();
    const exitCode = await runCli(fixArgs(['--unhealthySeatIds', '["impl-b"]']), io, rt);

    expect(exitCode).toBe(1);
    expect(stdout.join('')).toContain('impl-c: waits for rate-limited');
  });

  it('a malformed --unhealthySeatIds is a usage error (exit 2)', async () => {
    const rt = createFleetCliRuntime({ installation: makeInstallation() });
    await rt.execution.attemptRepository.saveAttempt(priorForFix());

    const { io, stdout, stderr } = capturingIo();
    const exitCode = await runCli(fixArgs(['--unhealthySeatIds', 'bad']), io, rt);

    expect(exitCode).toBe(2);
    expect(stderr.join('')).toContain("'--unhealthySeatIds'");
    expect(stdout).toHaveLength(0);
  });
});

describe('seat plan fixture sanity', () => {
  it('the fixture is a v2 installation that derives a plan', () => {
    const installation = makeInstallation();
    expect(isFleetInstallationV2(installation)).toBe(true);
    const model = installationModel();
    expect(SeatPlan.create(planOf(seatPlanFromCatalog(model))).success).toBe(true);
  });
});
