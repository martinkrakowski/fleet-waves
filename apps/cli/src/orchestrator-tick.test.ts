import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveConductorPolicy, type FleetInstallation } from '@fleet/installation';
import {
  AttemptRepositoryAdapter,
  ConductorHaltAdapter,
  ConductorPassTraceAdapter,
  FileOrchestratorTickJournalAdapter,
  FindingsLogJsonlAdapter,
  LanePlanRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  ReleaseStoreAdapter,
  WorkOrderRepositoryAdapter,
  type OrchestratorTickRecord,
  type OrchestratorSnapshotInput,
  type RunOrchestratorTickResult,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';
import { orchestratorCommand, type OrchestratorCliOptions } from './orchestrator.js';
import type { OrchestratorTickWiring } from './orchestrator-tick-wiring.js';

const NOW = '2026-12-29T12:00:00.000Z';
const ID_A = 'tick-' + 'A'.repeat(26);
const ID_B = 'tick-' + 'A'.repeat(25) + 'B';
const ID_C = 'tick-' + 'A'.repeat(25) + 'C';
const SECRET = 'MARK-REASONING-SECRET';

function createIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (text) => void stdout.push(text), stderr: (text) => void stderr.push(text) },
    stdout,
    stderr,
  };
}

function tickRecord(overrides: Partial<OrchestratorTickRecord> = {}): OrchestratorTickRecord {
  return {
    tickId: ID_A,
    startedAt: '2026-12-19T10:00:00.000Z',
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: 'a'.repeat(64),
    snapshotBytes: 1024,
    seatId: 'seat-a',
    outcome: 'no-op',
    reasoning: 'plain reasoning text',
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

function installPolicyOf(orchestratorTick?: Record<string, unknown>): Record<string, unknown> {
  if (orchestratorTick === undefined) {
    return { conductor: { enabled: true } };
  }
  return { conductor: { enabled: true, orchestratorTick } };
}

function installationOf(
  policy: Record<string, unknown> = installPolicyOf({
    mode: 'shadow',
    chain: ['seat-a'],
  }),
  hosts: Record<string, unknown> | undefined = {
    'host-a': {
      transport: 'local',
      worktreeRoot: '/srv/a/worktrees',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 4096, maxLanes: 2 },
    },
    'host-b': {
      transport: 'local',
      worktreeRoot: '/srv/b/worktrees',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 4097 },
    },
    'host-other': {
      transport: 'local',
      worktreeRoot: '/srv/other/worktrees',
      roles: ['implementer'],
      runner: { kind: 'opencode', port: 4098 },
    },
  },
): FleetInstallation {
  return {
    schemaVersion: 2,
    ...(hosts === undefined ? {} : { hosts }),
    policy,
  } as unknown as FleetInstallation;
}

function tickSummary(overrides: Partial<RunOrchestratorTickResult> = {}): RunOrchestratorTickResult {
  return {
    tickId: ID_A,
    outcome: 'proposed',
    journal: 'written',
    attention: [],
    seatId: 'seat-a',
    proposals: 2,
    accepted: 1,
    costUsd: 0.12,
    ...overrides,
  };
}

function fakeWiring(execute: (request: unknown) => Promise<RunOrchestratorTickResult>): OrchestratorTickWiring {
  return { useCase: { execute } } as unknown as OrchestratorTickWiring;
}

function snapshotOf(): OrchestratorSnapshotInput {
  return {
    takenAt: NOW,
    halt: 'clear',
    runs: [],
    crashedStarts: 0,
    openPrs: [],
    units: [],
    findings: [],
    sourcesUnavailable: [],
  };
}

function runtimeOf(
  installation: FleetInstallation,
  executionJournal: { listActiveReservations: () => Promise<never[]> } = {
    listActiveReservations: async () => [],
  },
  forgeRead: Record<string, unknown> = {
    listOpenPullRequestsByBase: async () => [],
    readPullRequestChangedFiles: async () => [],
  },
  executorForHostName: unknown = () => ({ ok: false, reason: 'unused' }),
): Record<string, unknown> {
  return {
    coordination: {},
    installation,
    execution: { executionJournal, forgeRead, executorForHostName },
  };
}

describe('orchestrator tick commands', () => {
  let stateDir: string;
  let journal: FileOrchestratorTickJournalAdapter;

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-orchestrator-tick-cli-'));
    journal = new FileOrchestratorTickJournalAdapter({ stateDir });
    const oldest = await journal.append(tickRecord({ tickId: ID_A, startedAt: '2026-12-19T10:00:00.000Z' }));
    const middle = await journal.append(tickRecord({ tickId: ID_B, startedAt: '2026-12-19T11:00:00.000Z' }));
    const newest = await journal.append(tickRecord({ tickId: ID_C, startedAt: '2026-12-19T12:00:00.000Z' }));
    expect([oldest, middle, newest]).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function run(
    argv: readonly unknown[],
    runtime: unknown,
    options: OrchestratorCliOptions = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const captured = createIo();
    const code = await orchestratorCommand(
      argv as never,
      captured.io,
      runtime as never,
      options,
    );
    return { code, stdout: captured.stdout.join(''), stderr: captured.stderr.join('') };
  }

  it('prints a tick summary without the reasoning', async () => {
    const result = { ...tickSummary(), reasoning: SECRET };
    const execute = vi.fn(async () => result);
    const built = fakeWiring(execute);
    const build = vi.fn(async () => built);
    const read = vi.fn(async () => snapshotOf());
    const runtime = runtimeOf(installationOf());
    const answer = await run(['tick', '--once', '--mode', 'shadow', '--json'], runtime, {
      stateDir,
      now: () => NOW,
      buildOrchestratorTick: build,
      readTickInput: read,
    });

    expect(answer.code).toBe(0);
    expect(answer.stderr).toBe('');
    expect(JSON.parse(answer.stdout)).toEqual({
      tickId: ID_A,
      outcome: 'proposed',
      journal: 'written',
      proposals: 2,
      accepted: 1,
      seatId: 'seat-a',
      costUsd: 0.12,
    });
    expect(answer.stdout).not.toContain('reasoning');
    expect(answer.stdout).not.toContain(SECRET);
    expect(build).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(built);
    expect(execute).toHaveBeenCalledWith({ mode: 'shadow', input: snapshotOf() });
  });

  it('reports a failed journal write and exits 1', async () => {
    const execute = vi.fn(async () => tickSummary({ journal: 'failed' }));
    const runtime = runtimeOf(installationOf());
    const answer = await run(['tick', '--once', '--mode', 'shadow', '--json'], runtime, {
      stateDir,
      now: () => NOW,
      buildOrchestratorTick: async () => fakeWiring(execute),
      readTickInput: async () => snapshotOf(),
    });

    expect(answer.code).toBe(1);
    expect(answer.stderr).toBe('');
    expect(JSON.parse(answer.stdout)).toMatchObject({
      tickId: ID_A,
      outcome: 'proposed',
      journal: 'failed',
    });
  });

  it('exits 0 only for a completed tick and 1 when the model gave nothing usable', async () => {
    const cases = [
      ['proposed', 0],
      ['actions-applied', 0],
      ['no-op', 0],
      ['skipped-unchanged', 0],
      ['model-unavailable', 1],
      ['unparseable', 1],
      ['failed', 1],
    ] as const;
    for (const [outcome, code] of cases) {
      const answer = await run(['tick', '--once'], runtimeOf(installationOf()), {
        stateDir,
        buildOrchestratorTick: async () => fakeWiring(async () => tickSummary({ outcome })),
        readTickInput: async () => snapshotOf(),
      });
      expect(answer.code, outcome).toBe(code);
      expect(JSON.parse(answer.stdout), outcome).toMatchObject({ tickId: ID_A, outcome });
    }
  });

  it('refuses to tick when the block resolves to off', async () => {
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    for (const policy of [installPolicyOf({ mode: 'off' }), installPolicyOf()]) {
      const answer = await run(['tick', '--once'], runtimeOf(installationOf(policy)), {
        stateDir,
        buildOrchestratorTick: build,
      });
      expect(answer.code, JSON.stringify(policy)).toBe(1);
      expect(`${answer.stdout}${answer.stderr}`).toContain('policy.conductor.orchestratorTick');
    }
    expect(build).not.toHaveBeenCalled();
  });

  it('refuses the act mode flag', async () => {
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    const answer = await run(['tick', '--once', '--mode', 'act'], runtimeOf(installationOf()), {
      stateDir,
      buildOrchestratorTick: build,
    });
    expect(answer.code).toBe(1);
    expect(JSON.parse(answer.stdout)).toMatchObject({ outcome: 'refused', reason: 'act-mode' });
    expect(build).not.toHaveBeenCalled();
  });

  it('honours since and limit and refuses a malformed tick id', async () => {
    const runtime = runtimeOf(installationOf());
    const since = await run(['ticks', 'list', '--since', '2026-12-19T11:30:00.000Z', '--json'], runtime, {
      stateDir,
    });
    expect(since.code).toBe(0);
    expect(JSON.parse(since.stdout)).toMatchObject({
      outcome: 'ok',
      kind: 'list',
      summaries: [{ tickId: ID_C }],
    });

    const limited = await run(['ticks', 'list', '--limit', '1', '--json'], runtime, { stateDir });
    expect(limited.code).toBe(0);
    expect((JSON.parse(limited.stdout) as { summaries: Array<{ tickId: string }> }).summaries)
      .toEqual([expect.objectContaining({ tickId: ID_C })]);

    const shown = await run(['ticks', 'show', ID_B, '--json'], runtime, { stateDir });
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      outcome: 'ok',
      kind: 'tick',
      tick: { tickId: ID_B },
    });

    for (const argv of [
      ['ticks', 'show', 'not-a-tick'],
      ['ticks', 'show', 'tick-short'],
      ['ticks', 'show', ID_B, '--bogus'],
    ]) {
      const refused = await run(argv, runtime, { stateDir });
      expect(refused.code, JSON.stringify(argv)).toBe(2);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).not.toBe('');
    }
  });

  it('reports unknown without a durable state directory', async () => {
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    const runtime = runtimeOf(installationOf());
    const tick = await run(['tick', '--once'], runtime, { buildOrchestratorTick: build });
    expect(tick.code).toBe(1);
    expect(JSON.parse(tick.stdout)).toMatchObject({ outcome: 'unknown' });
    expect(build).not.toHaveBeenCalled();

    for (const argv of [['ticks', 'list', '--json'], ['ticks', 'show', ID_A, '--json']]) {
      const answer = await run(argv, runtime);
      expect(answer.code, JSON.stringify(argv)).toBe(1);
      expect(JSON.parse(answer.stdout)).toMatchObject({ outcome: 'unknown' });
      expect(answer.stdout).not.toContain('"outcome":"ok"');
    }
  });

  it('reports unknown for a state directory that does not exist and creates nothing', async () => {
    const missing = join(stateDir, 'no-such-directory');
    const file = join(stateDir, 'a-file');
    writeFileSync(file, '');
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    for (const path of [missing, file]) {
      for (const argv of [['tick', '--once'], ['ticks', 'list'], ['ticks', 'show', ID_A]]) {
        const answer = await run(argv, runtimeOf(installationOf()), {
          stateDir: path,
          buildOrchestratorTick: build,
        });
        expect(answer.code, JSON.stringify(argv)).toBe(1);
        expect(JSON.parse(answer.stdout)).toEqual({ outcome: 'unknown', reason: 'state-dir-missing' });
      }
    }
    expect(build).not.toHaveBeenCalled();
    expect(existsSync(missing)).toBe(false);
  });

  it('passes the lane hosts and every read port into the tick', async () => {
    const installation = installationOf();
    const executionJournal = { listActiveReservations: async () => [] };
    const forgeRead = {
      listOpenPullRequestsByBase: async () => [],
      readPullRequestChangedFiles: async () => [],
    };
    const executorForHostName = () => ({ ok: false, reason: 'unused' });
    const runtime = runtimeOf(installation, executionJournal, forgeRead, executorForHostName);
    let seen: { runtime: Record<string, unknown>; options: Record<string, unknown> } | null = null;
    const build = vi.fn(async (tickRuntime: unknown, options: unknown) => {
      seen = {
        runtime: tickRuntime as Record<string, unknown>,
        options: options as Record<string, unknown>,
      };
      return fakeWiring(async () => tickSummary());
    });
    const read = vi.fn(async () => snapshotOf());
    const answer = await run(['tick', '--once', '--mode', 'shadow'], runtime, {
      stateDir,
      now: () => NOW,
      buildOrchestratorTick: build,
      readTickInput: read,
    });
    expect(answer.code).toBe(0);
    expect(seen).not.toBeNull();
    const tickRuntime = seen!.runtime;
    expect(tickRuntime.hosts).toEqual([
      { name: 'host-a', maxLanes: 2, gateSlots: null },
      { name: 'host-b', maxLanes: 1, gateSlots: null },
    ]);
    expect(tickRuntime.runRepo).toBeInstanceOf(LaneRunRepositoryAdapter);
    expect(tickRuntime.runJournal).toBeInstanceOf(LaneRunJournalAdapter);
    expect(tickRuntime.attemptRepo).toBeInstanceOf(AttemptRepositoryAdapter);
    expect(tickRuntime.workOrders).toBeInstanceOf(WorkOrderRepositoryAdapter);
    expect(tickRuntime.lanePlans).toBeInstanceOf(LanePlanRepositoryAdapter);
    expect(tickRuntime.findingsLog).toBeInstanceOf(FindingsLogJsonlAdapter);
    expect(tickRuntime.halt).toBeInstanceOf(ConductorHaltAdapter);
    expect(tickRuntime.passTrace).toBeInstanceOf(ConductorPassTraceAdapter);
    expect(tickRuntime.releaseStore).toBeInstanceOf(ReleaseStoreAdapter);
    for (const name of ['runRepo', 'runJournal', 'attemptRepo', 'workOrders', 'lanePlans', 'halt', 'passTrace']) {
      // Every store of the tick reads the given directory and may not write it.
      expect(Reflect.get(tickRuntime[name] as object, 'options'), name).toMatchObject({ stateDir, readOnly: true });
    }
    expect(tickRuntime.executionJournal).toBe(executionJournal);
    expect(tickRuntime.forgeRead).toBe(forgeRead);
    expect(tickRuntime.executorForHostName).toBe(executorForHostName);
    expect(tickRuntime.installation).toBe(installation);
    expect(tickRuntime.stateDir).toBe(stateDir);
    expect((tickRuntime.nowIso as () => string)()).toBe(NOW);
    expect(typeof tickRuntime.newUlid).toBe('function');
    expect((tickRuntime.sha256 as (bytes: Uint8Array) => string)(new TextEncoder().encode('abc')))
      .toBe(createHash('sha256').update('abc').digest('hex'));
    expect('releaseRoot' in tickRuntime).toBe(false);
    expect('baseBranch' in tickRuntime).toBe(false);
    expect(seen!.options.policy).toEqual(resolveConductorPolicy(installation.policy).orchestratorTick);
  });

  it('answers unknown and calls no model when no lane host is configured', async () => {
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    const read = vi.fn(async () => snapshotOf());
    const installations = [
      installationOf(installPolicyOf({ mode: 'shadow', chain: ['seat-a'] }), {}),
      installationOf(installPolicyOf({ mode: 'shadow', chain: ['seat-a'] }), {
        'host-other': {
          transport: 'local',
          worktreeRoot: '/srv/other/worktrees',
          roles: ['implementer'],
          runner: { kind: 'opencode', port: 4098 },
        },
      }),
      { schemaVersion: 2, policy: installPolicyOf({ mode: 'shadow', chain: ['seat-a'] }) } as unknown as FleetInstallation,
    ];
    for (const installation of installations) {
      const answer = await run(['tick', '--once'], runtimeOf(installation), {
        stateDir,
        buildOrchestratorTick: build,
        readTickInput: read,
      });
      expect(answer.code).toBe(1);
      expect(JSON.parse(answer.stdout)).toMatchObject({
        outcome: 'unknown',
        reason: 'no-lane-hosts',
      });
    }
    expect(build).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a tick when the policy itself is set to act', async () => {
    const policy = installPolicyOf({ mode: 'act', actEnabled: true, chain: ['seat-a'] });
    const installation = installationOf(policy);
    expect(resolveConductorPolicy(installation.policy).orchestratorTick.effectiveMode).toBe('act');
    const build = vi.fn(async () => fakeWiring(async () => tickSummary()));
    const read = vi.fn(async () => snapshotOf());
    const answer = await run(['tick', '--once', '--mode', 'shadow'], runtimeOf(installation), {
      stateDir,
      buildOrchestratorTick: build,
      readTickInput: read,
    });
    expect(answer.code).toBe(1);
    expect(JSON.parse(answer.stdout)).toMatchObject({ outcome: 'refused', reason: 'act-mode' });
    expect(build).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses oversized tick ids and limits before parsing', async () => {
    const runtime = runtimeOf(installationOf());
    // Over-long text is refused on its length, before the pattern runs.
    for (const argv of [
      ['ticks', 'show', 'tick-' + 'A'.repeat(27)],
      ['ticks', 'list', '--limit', '1000'],
      ['ticks', 'list', '--since', `2026-12-19T12:00:00.${'1'.repeat(50)}Z`],
    ]) {
      const answer = await run(argv, runtime, { stateDir });
      expect(answer.code, JSON.stringify(argv)).toBe(2);
      expect(answer.stdout, JSON.stringify(argv)).toBe('');
      expect(answer.stderr, JSON.stringify(argv)).toContain('out-of-bounds');
    }
    // Text within the length bound is refused on its pattern instead.
    for (const argv of [
      ['ticks', 'show', 'tick-short'],
      ['ticks', 'list', '--limit', '101'],
      ['ticks', 'list', '--since', `2026-12-19T12:00:00.${'1'.repeat(40)}Z`],
    ]) {
      const answer = await run(argv, runtime, { stateDir });
      expect(answer.code, JSON.stringify(argv)).toBe(2);
      expect(answer.stdout, JSON.stringify(argv)).toBe('');
      expect(answer.stderr, JSON.stringify(argv)).toContain('pattern-mismatch');
    }
    const atLimit = await run(['ticks', 'list', '--limit', '100'], runtime, { stateDir });
    expect(atLimit.code).toBe(0);
  });

  it('refuses an extra operand or an unknown flag without echoing the text', async () => {
    const runtime = runtimeOf(installationOf());
    const secret = ['sk', 'live', '4f2a9c7e1b'].join('-');
    const cases: Array<{ readonly argv: readonly string[]; readonly message: string }> = [
      { argv: ['tick', '--once', secret], message: 'Unexpected argument' },
      { argv: ['ticks', 'show', ID_A, secret], message: 'Unexpected argument' },
      { argv: ['tick', '--once', `--${secret}`], message: 'Unknown flag' },
      {
        argv: ['tick', '--once', '--mode', secret],
        message: 'Invalid orchestrator tick arguments: not-in-enum',
      },
      {
        argv: ['ticks', 'show', secret],
        message: 'Invalid orchestrator ticks show arguments: pattern-mismatch',
      },
    ];
    for (const { argv, message } of cases) {
      const answer = await run(argv, runtime, { stateDir });
      expect(answer.code, JSON.stringify(argv)).toBe(2);
      expect(answer.stdout, JSON.stringify(argv)).toBe('');
      expect(answer.stderr.trim(), JSON.stringify(argv)).toBe(message);
      expect(answer.stderr, JSON.stringify(argv)).not.toContain(secret);
    }
  });

  it('refuses schema-invalid command text as a typed usage error', async () => {
    const runtime = runtimeOf(installationOf());
    const cases: Array<readonly unknown[]> = [
      ['ticks', 'list', '--since', 'not-a-time'],
      ['ticks', 'list', '--since', '2026-02-30T00:00:00Z'],
      ['ticks', 'list', '--since', '0999-12-31T23:59:59Z'],
      ['tick'],
      ['ticks', 'show'],
      ['tick', '--once', null],
      ['ticks', 'list', '--limit', 5],
      ['ticks', 'list', '--since', { value: NOW }],
      ['tick', '--once', '--mode', 'active'],
      ['tick', '--once=false'],
      ['tick', '--json=false', '--once'],
    ];
    for (const argv of cases) {
      const answer = await run(argv, runtime, { stateDir });
      expect(answer.code, JSON.stringify(argv)).toBe(2);
      expect(answer.stdout).toBe('');
      expect(answer.stderr).not.toBe('');
    }
  });

  it('refuses unknown and reserved keys and extra arguments as usage errors', async () => {
    const runtime = runtimeOf(installationOf());
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [['ticks', 'list', '--bogus'], 'Unknown flag'],
      [['tick', '--once', 'extra'], 'Unexpected argument'],
      [['tick', '--once', '--__proto__'], 'Unknown flag'],
      [['ticks', 'list', '--constructor', 'value'], 'Unknown flag'],
      [['ticks', 'list', '--prototype', 'value'], 'Unknown flag'],
      [['ticks', 'show', ID_A, 'extra'], 'Unexpected argument'],
    ];
    for (const [argv, message] of cases) {
      const answer = await run(argv, runtime, { stateDir });
      expect(answer.code, JSON.stringify(argv)).toBe(2);
      expect(answer.stdout).toBe('');
      expect(answer.stderr.trim(), JSON.stringify(argv)).toBe(message);
    }
  });

  it('refuses an array-like object where an array is declared', async () => {
    const arrayLike = { length: 2, 0: 'ticks', 1: 'list' };
    const answer = await run(arrayLike as never, runtimeOf(installationOf()), { stateDir });
    expect(answer.code).toBe(2);
    expect(answer.stdout).toBe('');
    expect(answer.stderr).not.toBe('');
  });
});
