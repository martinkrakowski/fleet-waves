// The conductor pass's seat-health step: refresh then one probe, once per pass, behind the switch.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import type { AttemptRecord, SeatCatalogSeat } from '@fleet/work-execution';
import {
  ConductorDriverLeaseAdapter,
  ConductorHaltAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  PREFLIGHT_PROBE_TIMEOUT_MS,
  RunConductorPassUseCase,
  SeatProbeAdapter,
  seatHealthAttentionKind,
  sha256HexDigest,
} from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probeDeps = vi.hoisted(() => [] as { seats: () => unknown; raise: (body: unknown) => Promise<unknown> }[]);

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const OriginalProbe = original.ProbeSeatHealthUseCase as new (deps: unknown) => object;
  return {
    ...original,
    ProbeSeatHealthUseCase: class extends OriginalProbe {
      constructor(deps: unknown) {
        super(deps);
        probeDeps.push(deps as { seats: () => unknown; raise: (body: unknown) => Promise<unknown> });
      }
    },
  };
});

import { createFleetCliRuntime } from '../composition.js';
import {
  createSeatHealthStep,
  SEAT_HEALTH_STEP_LIMIT_MS,
  seatHealthStepOf,
  type SeatHealthStep,
} from '../conductor-seat-health.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const NOW = '2026-12-16T10:00:00.000Z';
const KEY = 'alpha|opencode@local';

function installationOf(seats: readonly SeatCatalogSeat[]): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-seat-health-worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 1,
        },
      },
    },
    forge: { mode: 'none' },
    policy: { seats: { skipUnhealthySeatKeys: true } },
    seats,
    chains: { implementer: [{ seatId: seats[0]!.id }] },
  } as unknown as FleetInstallation;
}

function seatOf(id: string, model: string, extra: Partial<SeatCatalogSeat> = {}): SeatCatalogSeat {
  return {
    id,
    tool: 'opencode',
    model,
    roles: ['implementer'],
    costClass: 'paid',
    ...extra,
  } as SeatCatalogSeat;
}

function attemptOf(seatId: string, model: string, nowIso: string): AttemptRecord {
  return {
    id: 'attempt-' + seatId,
    workOrderId: 'wo-' + seatId,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-' + seatId,
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId, model, tool: 'opencode', variant: null, agent: 'lane' },
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
}

const markOf = (key: string) => ({ key, markedAtIso: NOW, code: 'provider-billing', lastProbeAtIso: null }) as const;

function writeMarks(stateDir: string, ...keys: readonly string[]): void {
  writeFileSync(
    join(stateDir, 'seat-health.json'),
    JSON.stringify({ version: 1, revision: 4, marks: keys.map(markOf), cleared: [] }),
  );
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

/** How long the pass waits for tracked work before it gives up on releasing its leases. */
const SETTLE_BOUND_MS = 30_000;
const PASS = { holderId: 'driver-example-1', nowIso: NOW };

function gate<T>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A pass over in-memory stores whose preflight is the given seat-health step. */
function passWith(step: SeatHealthStep) {
  const driverLease = new ConductorDriverLeaseAdapter();
  const release = vi.spyOn(driverLease, 'release');
  const onDriverLeaseReleaseFailure = vi.fn();
  const pass = new RunConductorPassUseCase({
    isProxy: () => false,
    driverLease,
    runRepo: new LaneRunRepositoryAdapter(),
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    halt: new ConductorHaltAdapter(),
    resume: { applyPendingResume: async () => ({ outcome: 'none' }) },
    advance: { advanceLaneRun: async () => ({ outcome: 'waiting', reason: 'admission' }) },
    now: () => NOW,
    onDriverLeaseReleaseFailure,
    preflightRunnerPairs: step,
  });
  return { pass, release, onDriverLeaseReleaseFailure };
}

describe('the conductor pass seat-health step', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-seat-health-step-'));
    probeDeps.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('bounds the default seat-health step limit below the 30-second preflight hook', async () => {
    expect(SEAT_HEALTH_STEP_LIMIT_MS).toBe(20_000);
    expect(30_000 - SEAT_HEALTH_STEP_LIMIT_MS).toBeGreaterThanOrEqual(PREFLIGHT_PROBE_TIMEOUT_MS);
    vi.useFakeTimers();
    try {
      let settled = false;
      const step = createSeatHealthStep({
        refresh: async () => new Promise<never>(() => undefined),
        probe: vi.fn(async () => ({ outcome: 'none' as const, notices: 'settled' as const })),
        raise: vi.fn(),
        attentionProjectId: async () => 'project',
      });
      const pending = step(NOW).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(SEAT_HEALTH_STEP_LIMIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes before probing', async () => {
    const calls: string[] = [];
    const step = createSeatHealthStep({
      refresh: async () => {
        calls.push('refresh');
        return { outcome: 'unchanged', added: [] };
      },
      probe: async () => {
        calls.push('probe');
        return { outcome: 'none', notices: 'settled' };
      },
      raise: vi.fn(),
      attentionProjectId: async () => 'project',
    });
    await step(NOW);
    expect(calls).toEqual(['refresh', 'probe']);
  });

  it('never fails the pass when a step throws or hangs', async () => {
    const probe = vi.fn(async () => new Promise<never>(() => undefined));
    const step = createSeatHealthStep({
      refresh: async () => {
        throw new Error('example refresh failure');
      },
      probe,
      raise: vi.fn(),
      attentionProjectId: async () => 'project',
      timeoutMs: 20,
    });
    await expect(step(NOW)).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('stops after the limit instead of starting a probe with the old time', async () => {
    const probe = vi.fn(async () => ({ outcome: 'none' as const, notices: 'settled' as const }));
    const refresh = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { outcome: 'unchanged' as const, added: [] };
    });
    const step = createSeatHealthStep({
      refresh,
      probe,
      raise: vi.fn(),
      attentionProjectId: async () => 'project',
      timeoutMs: 10,
    });
    await step(NOW);
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The step did its work: the refresh ran, and no probe started with the time of that call.
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it('reports a refused notice raise as refused', async () => {
    const runtime = createFleetCliRuntime({ installation: installationOf([seatOf('seat-a', 'alpha/model-a')]) });
    writeMarks(stateDir, KEY);
    vi.spyOn(SeatProbeAdapter.prototype, 'probe').mockResolvedValue({ outcome: 'unknown' });
    vi.spyOn(runtime.coordination.recordAttentionItem, 'recordAttentionItem').mockResolvedValue({
      outcome: 'refused',
      code: 'store-unreadable',
      reason: 'example refusal',
    } as never);
    const step = seatHealthStepOf(runtime, {
      stateDir,
      recordAttentionItem: async (body, actor) => runtime.conductor.recordAttentionItem(body, actor),
      attentionProjectId: async () => 'project',
    });
    await step!(NOW);
    expect(probeDeps).toHaveLength(1);
    const result = await probeDeps[0]!.raise({
      kind: 'seat-health-abc12345',
      subject: { kind: 'project' },
      workOrderId: null,
      summary: 'example notice',
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'raise-refused' });
  });

  it('skips the probe while an earlier one is still running', async () => {
    const refresh = vi.fn(async () => ({ outcome: 'unchanged' as const, added: [] }));
    const probe = vi.fn(async () => new Promise<never>(() => undefined));
    const step = createSeatHealthStep({
      refresh,
      probe,
      raise: vi.fn(),
      attentionProjectId: async () => 'project',
      timeoutMs: 50,
    });
    const first = step(NOW);
    await flush();
    await step(NOW);
    await expect(first).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('skips the probe while an earlier refresh is still running', async () => {
    const refresh = vi.fn(async () => new Promise<never>(() => undefined));
    const probe = vi.fn(async () => ({ outcome: 'none' as const, notices: 'settled' as const }));
    const step = createSeatHealthStep({
      refresh,
      probe,
      raise: vi.fn(),
      attentionProjectId: async () => 'project',
      timeoutMs: 50,
    });
    const first = step(NOW);
    await flush();
    await step(NOW);
    await expect(first).resolves.toBeUndefined();
    // The second call skipped the refresh, so the marks it would read are not its own: it waits.
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it('raises one item for an unreadable store', async () => {
    const raise = vi.fn(async () => undefined);
    const step = createSeatHealthStep({
      refresh: async () => ({ outcome: 'refused', reason: 'store-unreadable' }),
      probe: async () => ({ outcome: 'none', notices: 'settled' }),
      raise,
      attentionProjectId: async () => 'project',
    });
    await step(NOW);
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise).toHaveBeenCalledWith(
      {
        projectId: 'project',
        kind: 'seat-health-unreadable',
        subject: { kind: 'project', ref: 'project' },
        workOrderId: null,
        summary: 'The seat-health store could not be read; the marked seat keys are unknown.',
      },
      'fleet-v2-conductor',
    );
    const withoutProject = createSeatHealthStep({
      refresh: async () => ({ outcome: 'refused', reason: 'store-unreadable' }),
      probe: async () => ({ outcome: 'none', notices: 'settled' }),
      raise,
      attentionProjectId: async () => null,
    });
    await withoutProject(NOW);
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it('composes nothing with the switch off or without a state directory', async () => {
    const runtime = createFleetCliRuntime({ installation: installationOf([seatOf('seat-a', 'alpha/model-a')]) });
    const wiring = (stateDir?: string) => ({
      stateDir,
      recordAttentionItem: vi.fn(async () => undefined),
      attentionProjectId: async () => 'project' as string | null,
    });
    const switchedOff = createFleetCliRuntime({
      installation: {
        ...installationOf([seatOf('seat-a', 'alpha/model-a')]),
        policy: { seats: { skipUnhealthySeatKeys: false } },
      } as unknown as FleetInstallation,
    });
    expect(seatHealthStepOf(switchedOff, wiring(stateDir))).toBeUndefined();
    expect(seatHealthStepOf(runtime, wiring(undefined))).toBeUndefined();
    expect(seatHealthStepOf(runtime, wiring(stateDir))).toBeTypeOf('function');
  });

  it('never probes a seat that is switched off or out of its daily requests', async () => {
    const seats = [
      seatOf('seat-a', 'alpha/model-a'),
      seatOf('seat-b', 'beta/model-b', { state: 'inactive' }),
      seatOf('seat-c', 'gamma/model-c', { dailyRequestBudget: 1 }),
    ];
    const runtime = createFleetCliRuntime({ installation: installationOf(seats) });
    await runtime.execution.attemptRepository.saveAttempt(attemptOf('seat-c', 'gamma/model-c', NOW));
    writeMarks(stateDir, 'alpha|opencode@local', 'beta|opencode@local', 'gamma|opencode@local');
    vi.spyOn(runtime.execution.runnerForAttempt, 'runnerForHostName').mockReturnValue({
      ok: false,
      reason: 'no such host',
    } as never);
    const step = seatHealthStepOf(runtime, {
      stateDir,
      recordAttentionItem: vi.fn(async () => undefined),
      attentionProjectId: async () => 'project',
    });
    expect(step).toBeTypeOf('function');
    await step!(NOW);
    expect(probeDeps).toHaveLength(1);
    expect(probeDeps[0]!.seats()).toEqual([
      { id: 'seat-a', tool: 'opencode', model: 'alpha/model-a', costClass: 'paid' },
    ]);
  });

  it('probes nothing but still settles the items when the attempts cannot be read', async () => {
    const runtime = createFleetCliRuntime({ installation: installationOf([seatOf('seat-a', 'alpha/model-a')]) });
    vi.spyOn(runtime.execution.attemptRepository, 'listAllAttempts').mockRejectedValue(
      new Error('example attempt read failure'),
    );
    const probe = vi.spyOn(SeatProbeAdapter.prototype, 'probe').mockResolvedValue({ outcome: 'unknown' });
    writeMarks(stateDir, KEY);
    const record = vi
      .spyOn(runtime.coordination.recordAttentionItem, 'recordAttentionItem')
      .mockResolvedValue({
        outcome: 'raised',
        item: null,
        revision: 1,
        previousRaisedAtIso: null,
      } as never);
    const step = seatHealthStepOf(runtime, {
      stateDir,
      recordAttentionItem: async (body, actor) => runtime.conductor.recordAttentionItem(body, actor),
      attentionProjectId: async () => 'project',
    });
    await step!(NOW);
    expect(probeDeps).toHaveLength(1);
    expect(probeDeps[0]!.seats()).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: seatHealthAttentionKind(sha256HexDigest(KEY)) }),
      'fleet-v2-conductor',
    );
  });

  it('raises one item when a probe leaves its folder behind', async () => {
    const runtime = createFleetCliRuntime({ installation: installationOf([seatOf('seat-a', 'alpha/model-a')]) });
    writeMarks(stateDir, KEY);
    vi.spyOn(SeatProbeAdapter.prototype, 'probe').mockResolvedValue({
      outcome: 'unknown',
      directoryLeft: '/tmp/seat-probe.example',
    });
    const record = vi
      .spyOn(runtime.coordination.recordAttentionItem, 'recordAttentionItem')
      .mockResolvedValue({
        outcome: 'raised',
        item: null,
        revision: 1,
        previousRaisedAtIso: null,
      } as never);
    const step = seatHealthStepOf(runtime, {
      stateDir,
      recordAttentionItem: async (body, actor) => runtime.conductor.recordAttentionItem(body, actor),
      attentionProjectId: async () => 'project',
    });
    await step!(NOW);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'seat-probe-directory-left',
        subject: { kind: 'project', ref: 'project' },
        summary: 'The seat probe of local left a probe folder behind on that host.',
      }),
      'fleet-v2-conductor',
    );
    // The folder's path is a host-side detail: the summary names the host and never the path.
    const left = record.mock.calls
      .map((call) => call[0] as { readonly kind?: string; readonly summary?: string })
      .find((body) => body.kind === 'seat-probe-directory-left');
    expect(left?.summary).toBe('The seat probe of local left a probe folder behind on that host.');
    expect(left?.summary ?? '').not.toContain('/');
  });

  it('tracks an outrun seat-health probe until it finishes and holds pass lease release until then', async () => {
    vi.useFakeTimers();
    const probing = gate<{ readonly outcome: 'none'; readonly notices: 'settled' }>();
    const { pass, release } = passWith(
      createSeatHealthStep({
        refresh: async () => ({ outcome: 'unchanged', added: [] }),
        probe: () => probing.promise,
        raise: vi.fn(),
        attentionProjectId: async () => 'project',
      }),
    );
    const running = pass.runPass(PASS);
    await vi.advanceTimersByTimeAsync(SEAT_HEALTH_STEP_LIMIT_MS);
    // The pass itself is not held: it completes while the probe still runs.
    expect(await running).toMatchObject({ outcome: 'completed' });

    const released = pass.releaseLeases(PASS);
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS - 1);
    expect(release).not.toHaveBeenCalled();
    probing.open({ outcome: 'none', notices: 'settled' });
    expect(await released).toEqual({ released: 1, releaseFailed: false });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('tracks an outrun seat-health refresh until it finishes and tolerates a throwing track callback', async () => {
    vi.useFakeTimers();
    const refreshing = gate<{ readonly outcome: 'refused'; readonly reason: 'store-unreadable' }>();
    const raising = gate<undefined>();
    const raise = vi.fn(() => raising.promise);
    const step = createSeatHealthStep({
      refresh: () => refreshing.promise,
      probe: async () => ({ outcome: 'none', notices: 'settled' }),
      raise,
      attentionProjectId: async () => 'project',
    });
    let isSettled = false;
    const tracked: Promise<unknown>[] = [];
    const running = step(NOW, (work) => {
      tracked.push(work);
      void work.then(() => {
        isSettled = true;
      });
      throw new Error('example tracking failure');
    });
    await vi.advanceTimersByTimeAsync(SEAT_HEALTH_STEP_LIMIT_MS);
    await expect(running).resolves.toBeUndefined();
    expect(tracked).toHaveLength(1);

    // The notice of the late refresh belongs to the tracked work too.
    refreshing.open({ outcome: 'refused', reason: 'store-unreadable' });
    await vi.advanceTimersByTimeAsync(0);
    expect(raise).toHaveBeenCalledTimes(1);
    expect(isSettled).toBe(false);
    raising.open(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(isSettled).toBe(true);
  });

  it('leaves pass leases unreleased when an outrun seat-health probe outlasts the settle bound', async () => {
    vi.useFakeTimers();
    const { pass, release, onDriverLeaseReleaseFailure } = passWith(
      createSeatHealthStep({
        refresh: async () => ({ outcome: 'unchanged', added: [] }),
        probe: () => new Promise<never>(() => undefined),
        raise: vi.fn(),
        attentionProjectId: async () => 'project',
      }),
    );
    const running = pass.runPass(PASS);
    await vi.advanceTimersByTimeAsync(SEAT_HEALTH_STEP_LIMIT_MS);
    await running;
    const released = pass.releaseLeases(PASS);
    await vi.advanceTimersByTimeAsync(SETTLE_BOUND_MS);
    expect(await released).toEqual({ released: 0, releaseFailed: true });
    expect(release).not.toHaveBeenCalled();
    expect(onDriverLeaseReleaseFailure).toHaveBeenCalledTimes(1);
  });

  it('live driver wiring tracks an outrun seat-health probe through preflightRunnerPairs', async () => {
    writeMarks(stateDir, KEY);
    const runtime = createFleetCliRuntime({
      installation: installationOf([seatOf('seat-a', 'alpha/model-a')]),
      stateDir,
      env: {},
      runSubprocess: () => {
        throw new Error('no subprocess in this test');
      },
    });
    const probing = gate<{ readonly outcome: 'unknown' }>();
    const probeStarted = gate<undefined>();
    const probe = vi.spyOn(SeatProbeAdapter.prototype, 'probe').mockImplementation(() => {
      probeStarted.open(undefined);
      return probing.promise;
    });
    const { pass } = buildLiveConductorDriver(runtime, { maxActiveRuns: 1, stateDir });
    const { preflightRunnerPairs } = (pass as unknown as { readonly deps: { readonly preflightRunnerPairs: SeatHealthStep } })
      .deps;
    // The refresh before the probe reads real files: only the test may let the step's limit pass.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const settled: string[] = [];
    const tracked: Promise<unknown>[] = [];
    const preflight = preflightRunnerPairs(NOW, (work) => {
      tracked.push(work);
      void work.then(() => settled.push('work'));
    });
    await Promise.race([probeStarted.promise, preflight]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(tracked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SEAT_HEALTH_STEP_LIMIT_MS);
    await preflight;
    expect(settled).toEqual([]);
    probing.open({ outcome: 'unknown' });
    await tracked[0];
    expect(settled).toEqual(['work']);
  });
});
