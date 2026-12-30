import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
import {
  AgyOrchestratorModelAdapter,
  FileOrchestratorTickJournalAdapter,
  leaseScratchDirectory,
  LocalExecutor,
  OpencodeOrchestratorModelAdapter,
  type CommandExecutorPort,
  type CommandRunResult,
  type OrchestratorSnapshotInput,
} from '@fleet/work-execution';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildOrchestratorTick,
  readTickInput,
  type OrchestratorTickRuntime,
} from './orchestrator-tick-wiring.js';

const REPO_URL = 'https://github.com/example/fleet-waves.git';
const COMMIT = 'a'.repeat(40);
const CLONE_DIR = '/srv/clones/fleet-waves';
const NOW = '2026-12-29T12:00:00.000Z';
const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OPERATOR_DIR = '/srv/operators/tick-facts';
const READ_ONLY_AGENT = [
  {
    id: 'orchestrator-tick',
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
    ],
  },
];
const SNAPSHOT: OrchestratorSnapshotInput = {
  takenAt: NOW,
  halt: 'clear',
  runs: [],
  crashedStarts: 0,
  openPrs: [],
  units: [],
  findings: [],
  sourcesUnavailable: [],
};

type FakeExecutor = CommandExecutorPort & { readonly calls: string[][] };

function ok(exitCode: number, stdout = ''): CommandRunResult {
  return { exitCode, signal: null, stdout, stderr: '' };
}

function fakeExecutor(failPrepare = false): FakeExecutor {
  const calls: string[][] = [];
  return {
    calls,
    async run(argv) {
      calls.push([...argv]);
      if (failPrepare && argv.includes('worktree') && argv.includes('add')) return ok(1);
      if (argv[0] === 'test') {
        if (argv[1] === '-e' || argv[1] === '-L') return ok(1);
        return ok(0);
      }
      if (argv[0] === 'realpath') return ok(0, argv[argv.length - 1] ?? '');
      if (argv.includes('--show-toplevel')) return ok(0, argv[argv.indexOf('-C') + 1] ?? '');
      if (argv.includes('--git-common-dir')) return ok(0, `${CLONE_DIR}/.git`);
      if (argv.includes('--git-path')) return ok(0, '.git/orchestrator-scratch');
      if (argv.includes('--git-dir')) return ok(0, '.git');
      if (argv.includes('symbolic-ref')) return ok(1);
      if (argv.includes('rev-parse') && argv.includes('--verify')) return ok(0, COMMIT);
      if (argv.includes('config') && argv.includes('remote.origin.url')) return ok(0, `${REPO_URL}\0`);
      if (argv.includes('--get-url')) return ok(0, `${REPO_URL}\n`);
      if (argv[0] === 'mktemp') {
        const tmpdirArg = argv.find((part) => part.startsWith('--tmpdir=')) ?? '';
        return ok(0, `${tmpdirArg.slice('--tmpdir='.length)}/snapshot.md.tmp-12345678`);
      }
      if (argv[0] === 'dd' && argv.some((part) => part.startsWith('if='))) {
        const marker = argv.find((part) => part.startsWith('if='))?.slice(3) ?? '';
        const parts = marker.split('/');
        return ok(0, `orchestrator-scratch v1 ${parts[parts.length - 3] ?? ''}\n`);
      }
      return ok(0);
    },
  };
}

function installationOf(): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      'host-a': {
        transport: 'ssh',
        sshAlias: 'runner-a',
        worktreeRoot: '/srv/a/worktrees',
        roles: ['lane-runner'],
        runner: { kind: 'opencode', port: 4096 },
      },
      'host-b': {
        transport: 'local',
        worktreeRoot: '/srv/b/worktrees',
        roles: ['lane-runner'],
        runner: { kind: 'opencode', port: 4098 },
      },
      'host-agy': {
        transport: 'ssh',
        sshAlias: 'agy-a',
        worktreeRoot: '/srv/agy-own/worktrees',
        roles: ['lane-runner'],
        runner: { kind: 'agy', port: 4096, agyMode: 'edit-only' },
      },
      'host-wt': {
        transport: 'local',
        worktreeRoot: '/srv/wt/worktrees',
        roles: ['lane-runner'],
        runner: { kind: 'opencode', port: 4097 },
      },
    },
    seats: [
      {
        id: 'seat-opencode',
        tool: 'opencode',
        model: 'openrouter/openai/gpt-6-luna',
        roles: ['implementer'],
        costClass: 'paid',
      },
      {
        id: 'seat-opencode-two',
        tool: 'opencode',
        model: 'openrouter/stepfun/step-5',
        roles: ['implementer'],
        costClass: 'paid',
      },
      {
        id: 'seat-agy',
        tool: 'agy',
        model: 'openrouter/anthropic/claude-sonnet-4',
        roles: ['implementer'],
        costClass: 'paid',
      },
      {
        id: 'seat-bad-tool',
        tool: 'api',
        model: 'openrouter/openai/gpt-6-luna',
        roles: ['implementer'],
        costClass: 'paid',
      },
    ],
  };
}

function policyOf(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'shadow',
    actEnabled: false,
    effectiveMode: 'shadow',
    everyPasses: 10,
    chain: ['seat-opencode', 'seat-agy'],
    caps: { dispatch: 2, stop: 1, resume: 1, close: 1, ack: 1, escalate: 1 },
    timeoutMinutes: 20,
    keepDays: 7,
    scratch: {
      opencode: { host: 'host-a', cloneDir: CLONE_DIR },
      agy: { host: 'host-agy', cloneDir: CLONE_DIR },
    },
    operatorDir: OPERATOR_DIR,
    ...overrides,
  } as never;
}

interface RuntimeHarness {
  readonly runtime: OrchestratorTickRuntime;
  readonly executors: Map<string, FakeExecutor>;
  readonly fails: Set<string>;
}

function harnessOf(overrides: Partial<OrchestratorTickRuntime> = {}): RuntimeHarness {
  const executors = new Map<string, FakeExecutor>();
  const fails = new Set<string>();
  const runtime: OrchestratorTickRuntime = {
    installation: installationOf(),
    stateDir: undefined,
    newUlid: () => ULID,
    nowIso: () => NOW,
    sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    executorForHostName: (name) => {
      const executor = fakeExecutor(fails.has(name));
      executors.set(name, executor);
      return { ok: true, executor };
    },
    baseBranch: 'main',
    hosts: [],
    ...overrides,
  };
  return { runtime, executors, fails };
}

const afterCleanups: (() => void)[] = [];

afterEach(() => {
  while (afterCleanups.length > 0) afterCleanups.pop()?.();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function durableStateDir(): string {
  const dir = join(tmpdir(), `orchestrator-tick-wiring-${process.pid}-${Math.random().toString(36).slice(2)}`);
  afterCleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Already removed by the test.
    }
  });
  return dir;
}

describe('orchestrator tick wiring', () => {
  it('drops an unresolvable seat and keeps the configured order', async () => {
    const { runtime } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['unknown-seat', 'seat-opencode', 'seat-bad-tool', 'seat-agy'] }),
      expectedRepository: REPO_URL,
    });
    expect(built?.notes).toEqual([
      { kind: 'seat-dropped', seatId: 'unknown-seat', reason: 'seat-missing' },
      { kind: 'seat-dropped', seatId: 'seat-bad-tool', reason: 'seat-tool-unsupported' },
    ]);
    expect(built?.seats.map((seat) => seat.seatId)).toEqual(['seat-opencode', 'seat-agy']);
    expect(built?.dependencies?.models[0]).toBeInstanceOf(OpencodeOrchestratorModelAdapter);
    expect(built?.dependencies?.models[1]).toBeInstanceOf(AgyOrchestratorModelAdapter);

    const empty = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: [] }),
      expectedRepository: REPO_URL,
    });
    expect(empty?.useCase).toBeNull();
    expect(empty?.notes).toEqual([{ kind: 'chain-empty' }]);
  });

  it('runs scratch and model calls through the configured host executor', async () => {
    const { runtime, executors } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-opencode', 'seat-agy'] }),
      expectedRepository: REPO_URL,
    });
    const scratchCalls = executors.get('host-a')?.calls.filter(
      (argv) => argv.includes('worktree') && argv.includes('add'),
    );
    expect(scratchCalls).toHaveLength(1);
    expect(built?.seats[0]?.executor).toBe(executors.get('host-a'));
    expect(built?.seats[0]?.modelExecutor).toBeInstanceOf(LocalExecutor);
    expect(built?.seats[1]?.executor).toBe(executors.get('host-agy'));
    expect(built?.seats[1]?.modelExecutor).toBe(executors.get('host-agy'));

    await built!.seats[1]!.adapter.ask({
      tickId: ULID,
      prompt: 'read the brief',
      snapshotText: '{}',
      timeoutMs: 600_000,
    });
    expect(
      executors.get('host-agy')?.calls.some((argv) =>
        argv.some((part) => part.includes('agy-run')),
      ),
    ).toBe(true);
  });

  it('never builds an action port', async () => {
    const { runtime } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf(),
      expectedRepository: REPO_URL,
    });
    expect(Object.keys(built?.dependencies ?? {}).sort()).toEqual([
      'caps',
      'decodeJson',
      'isProxy',
      'journal',
      'modelTimeoutMs',
      'models',
      'newUlid',
      'nowIso',
      'redact',
      'sha256',
      'tickDeadlineMs',
    ]);
    expect('action' in (built ?? {})).toBe(false);
    expect('actions' in (built ?? {})).toBe(false);
  });

  it('reads run state once per tick', async () => {
    const { runtime } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf(),
      expectedRepository: REPO_URL,
    });
    const read = vi.spyOn(built!.source, 'read').mockResolvedValue(SNAPSHOT);
    expect(await readTickInput(built!)).toBe(SNAPSHOT);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('hands every read port of the runtime to the snapshot source and reads the live runs through it', async () => {
    const list = vi.fn(async () => []);
    const ports = {
      runRepo: { list },
      runJournal: { listForRuns: vi.fn(async () => new Map()) },
      executionJournal: { listActiveReservations: vi.fn(async () => []) },
      attemptRepo: { listAllAttempts: vi.fn(async () => []) },
      forgeRead: { listOpenPullRequestsByBase: vi.fn(), readPullRequestChangedFiles: vi.fn() },
      lanePlans: { listLanePlans: vi.fn(async () => []) },
      findingsLog: { listRecentFindings: vi.fn(async () => []) },
    };
    const others = {
      halt: { read: vi.fn(async () => null) },
      releaseStore: { peekAnyOpenOperation: vi.fn(async () => null) },
      releaseRoot: '/srv/release',
      passTrace: { list: vi.fn(async () => []) },
      hosts: [{ hostName: 'host-a' }],
    };
    const workOrders = { listWorkOrdersByProject: vi.fn(async () => []) };
    const options = { policy: policyOf(), expectedRepository: REPO_URL };
    const full = await buildOrchestratorTick(
      harnessOf({ ...ports, ...others, workOrders } as never).runtime,
      options,
    );
    expect(full?.sourceOptions).toMatchObject({ ...ports, ...others, workOrderRepo: workOrders });

    const built = await buildOrchestratorTick(harnessOf(ports as never).runtime, options);
    expect(built?.sourceOptions.tickJournal).toBe(built?.dependencies?.journal);
    const input = await readTickInput(built!);
    expect(list).toHaveBeenCalledTimes(1);
    expect(input?.sourcesUnavailable).not.toContain('runs');

    const without = await buildOrchestratorTick(harnessOf().runtime, options);
    expect('runRepo' in without!.sourceOptions).toBe(false);
    expect((await readTickInput(without!))?.sourcesUnavailable).toContain('runs');
  });

  it('builds nothing when the effective mode is off', async () => {
    const { runtime, executors } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ mode: 'off', actEnabled: false, effectiveMode: 'off' }),
      expectedRepository: REPO_URL,
    });
    expect(built).toBeUndefined();
    expect(executors.size).toBe(0);
  });

  it('reports an absent journal without a durable state directory', async () => {
    const { runtime } = harnessOf();
    const memory = await buildOrchestratorTick(runtime, {
      policy: policyOf(),
      expectedRepository: REPO_URL,
    });
    expect(memory?.journal).toBe('absent');
    expect(memory?.dependencies?.journal).toBeInstanceOf(FileOrchestratorTickJournalAdapter);

    const durable = await buildOrchestratorTick(
      harnessOf({ stateDir: durableStateDir() }).runtime,
      { policy: policyOf(), expectedRepository: REPO_URL },
    );
    expect(durable?.journal).toBe('present');
  });

  it('takes the operator directory from the policy only', async () => {
    vi.stubEnv('FLEET_OPERATOR_DIR', '/env/decoy-one');
    vi.stubEnv('FLEET_ORCHESTRATOR_TICK_OPERATOR_DIR', '/env/decoy-two');
    vi.stubEnv('FLEET_STATE_DIR', '/env/decoy-three');
    const { runtime } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ operatorDir: OPERATOR_DIR }),
      expectedRepository: REPO_URL,
    });
    expect(built?.sourceOptions.operatorDir).toBe(OPERATOR_DIR);
    expect(built?.sourceOptions.retentionDays).toBe(7);
    expect(built?.sourceOptions.sha256).toBe(runtime.sha256);

    const without = await buildOrchestratorTick(runtime, {
      policy: policyOf({ operatorDir: null }),
      expectedRepository: REPO_URL,
    });
    expect(without?.sourceOptions.operatorDir).toBeUndefined();
  });

  it('asks the next seat when the agent list of the first cannot be read', async () => {
    const { runtime } = harnessOf();
    const asked: string[] = [];
    const ocmExecutor = fakeExecutor();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({
        chain: ['seat-opencode', 'seat-opencode-two'],
        scratch: {
          opencode: { host: 'host-a', cloneDir: CLONE_DIR },
        },
      }),
      expectedRepository: REPO_URL,
      ocmExecutor,
      agentListFetchImpl: async (input) => {
        asked.push(String(input));
        if (asked.length === 1) throw new Error('forward missing');
        return new Response(JSON.stringify(READ_ONLY_AGENT), { status: 200 });
      },
    });
    expect(built?.useCase).not.toBeNull();
    const result = await built!.useCase!.execute({ mode: 'shadow', input: SNAPSHOT });
    expect(result.outcome).toBe('model-unavailable');
    expect(asked).toEqual([
      'http://127.0.0.1:4097/api/agent',
      'http://127.0.0.1:4097/api/agent',
    ]);
    expect(ocmExecutor.calls.some((argv) => argv.some((part) => part.includes('ocm-run')))).toBe(true);
  });

  it('shares the tick deadline between the usable seats', async () => {
    const { runtime, fails } = harnessOf();
    fails.add('host-agy');
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-opencode', 'seat-agy', 'seat-opencode-two'] }),
      expectedRepository: REPO_URL,
    });
    expect(built?.seats.map((seat) => seat.seatId)).toEqual(['seat-opencode', 'seat-opencode-two']);
    expect(built?.notes).toEqual([
      { kind: 'seat-dropped', seatId: 'seat-agy', reason: 'scratch-prepare-failed' },
    ]);
    expect(built?.tickDeadlineMs).toBe(1_200_000);
    expect(built?.modelTimeoutMs).toBe(600_000);
    expect(built?.dependencies?.tickDeadlineMs).toBe(1_200_000);
    expect(built?.dependencies?.modelTimeoutMs).toBe(600_000);
    expect(built?.seats.every((seat) => seat.modelTimeoutMs === 600_000)).toBe(true);
  });

  it('gives an agy seat the time its tool needs to start a model', async () => {
    const { runtime, executors } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-agy'], timeoutMinutes: 1 }),
      expectedRepository: REPO_URL,
    });
    const seat = built?.seats[0];
    // agy runs in whole minutes: a run, the abort's reserve and the brief write.
    expect(seat?.modelTimeoutMs).toBeGreaterThanOrEqual(90_000);
    expect(built?.modelTimeoutMs).toBe(seat?.modelTimeoutMs);
    expect(built?.tickDeadlineMs).toBeGreaterThanOrEqual(seat?.modelTimeoutMs ?? 0);
    expect(built?.dependencies?.modelTimeoutMs).toBe(built?.modelTimeoutMs);
    expect(built?.dependencies?.tickDeadlineMs).toBe(built?.tickDeadlineMs);

    const result = await seat!.adapter.ask({
      tickId: ULID,
      prompt: 'read the brief',
      snapshotText: '{}',
      timeoutMs: built!.modelTimeoutMs,
    });
    // The model is asked: the run starts instead of timing out before it does.
    expect(result).toMatchObject({ kind: 'unavailable', reason: 'empty' });
    expect(
      executors.get('host-agy')?.calls.some((argv) => argv.some((part) => part.includes('agy-run'))),
    ).toBe(true);
  });

  it('holds the budget of every seat of a chain inside the tick deadline', async () => {
    const { runtime } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-opencode', 'seat-agy'], timeoutMinutes: 2 }),
      expectedRepository: REPO_URL,
    });
    const opencode = built?.seats[0];
    const agy = built?.seats[1];
    expect(opencode?.modelTimeoutMs).toBe(60_000);
    expect(agy?.modelTimeoutMs).toBeGreaterThanOrEqual(90_000);
    expect(built?.modelTimeoutMs).toBe(agy?.modelTimeoutMs);
    expect(built?.tickDeadlineMs).toBe(
      (opencode?.modelTimeoutMs ?? 0) + (agy?.modelTimeoutMs ?? 0),
    );
  });

  it('drops an agy seat whose host keeps its worktrees on another host and runs nothing anywhere', async () => {
    const installation = installationOf() as unknown as {
      hosts: Record<string, { runner: Record<string, unknown> }>;
    };
    installation.hosts['host-agy'].runner.worktreeHost = 'host-wt';
    const { runtime, executors } = harnessOf({ installation: installation as never });
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-agy', 'seat-opencode'] }),
      expectedRepository: REPO_URL,
    });
    expect(built?.notes).toEqual([
      { kind: 'seat-dropped', seatId: 'seat-agy', reason: 'worktrees-on-another-host' },
    ]);
    expect(built?.seats.map((seat) => seat.seatId)).toEqual(['seat-opencode']);
    expect([...executors.keys()]).toEqual(['host-a']);
  });

  it('runs an agy seat in the worktree root of its own host', async () => {
    const { runtime, executors } = harnessOf();
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-agy'] }),
      expectedRepository: REPO_URL,
    });
    expect(built?.seats[0]?.hostName).toBe('host-agy');
    expect(built?.seats[0]?.scratchDir).toBe('/srv/agy-own/worktrees/orchestrator-scratch/seat-agy');
    expect([...executors.keys()]).toEqual(['host-agy']);
  });

  it('does not refresh a scratch worktree while a model lease holds it', async () => {
    const { runtime, executors } = harnessOf();
    const lease = leaseScratchDirectory(
      'opencode:runner-a',
      '/srv/a/worktrees/orchestrator-scratch/seat-opencode',
    );
    expect(lease).not.toBeNull();
    try {
      const built = await buildOrchestratorTick(runtime, {
        policy: policyOf({ chain: ['seat-opencode'] }),
        expectedRepository: REPO_URL,
      });
      expect(built?.seats).toEqual([]);
      expect(built?.notes).toEqual([
        { kind: 'seat-dropped', seatId: 'seat-opencode', reason: 'scratch-prepare-failed' },
        { kind: 'chain-empty' },
      ]);
      expect(executors.get('host-a')?.calls ?? []).toEqual([]);
    } finally {
      lease?.finish();
    }
  });

  it('does not let a refused seat narrow the shared timeout', async () => {
    const base = installationOf();
    const withRefused = {
      ...base,
      seats: [
        ...(base.seats ?? []),
        {
          id: 'seat-bad-model',
          tool: 'opencode',
          model: '--not-a-model',
          roles: ['implementer'],
          costClass: 'paid',
        },
      ],
    } as FleetInstallation;
    const { runtime } = harnessOf({ installation: withRefused });
    const built = await buildOrchestratorTick(runtime, {
      policy: policyOf({ chain: ['seat-opencode', 'seat-bad-model'] }),
      expectedRepository: REPO_URL,
    });
    expect(built?.seats.map((seat) => seat.seatId)).toEqual(['seat-opencode']);
    expect(built?.notes).toEqual([
      { kind: 'seat-dropped', seatId: 'seat-bad-model', reason: 'model-refused' },
    ]);
    expect(built?.modelTimeoutMs).toBe(1_200_000);
    expect(built?.seats[0]?.modelTimeoutMs).toBe(1_200_000);
  });
});
