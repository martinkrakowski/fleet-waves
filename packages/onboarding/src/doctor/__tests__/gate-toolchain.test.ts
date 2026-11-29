import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel } from '@fleet/installation';

import {
  NO_GATE_TOOLCHAIN_PROBE,
  gateToolchainVerdict,
  probeGateToolchain,
  readGateToolchainResult,
} from '../gate-toolchain.js';
import type { GateToolchainProbeResult } from '../gate-toolchain.js';
import type { DoctorProbes } from '../probes.js';
import type {
  DoctorCommandExecutor,
  DoctorCommandRunOptions,
  DoctorCommandRunResult,
} from '../probes-node.js';
import { runDoctor } from '../run-doctor.js';
import type { DoctorableInstallation } from '../run-doctor.js';
import type { DoctorLine } from '../types.js';

/** Generic ssh aliases only; no real host name ever enters these tests. */
const SSH_HOST = 'lane-host';
const SSH_ALIAS = 'lane-host';
const WORKTREE_ROOT = '/worktrees';

/** A successful remote run: both tools answered `--version`. */
const GOOD_RUN: DoctorCommandRunResult = {
  exitCode: 0,
  signal: null,
  stdout: 'node=v22.14.0\nyarn=4.9.1\n',
  stderr: '',
};

/** The pass answer a healthy gate-toolchain probe returns. */
const GATE_PASS: GateToolchainProbeResult = {
  outcome: 'pass',
  reason: 'gate toolchain ready: node v22.14.0, yarn 4.9.1',
  nodeVersion: 'v22.14.0',
  yarnVersion: '4.9.1',
};

interface RecordedCall {
  readonly argv: readonly string[];
  readonly options?: DoctorCommandRunOptions;
}

function fakeExecutor(
  outcome: unknown | ((call: RecordedCall) => DoctorCommandRunResult),
): { executor: DoctorCommandExecutor; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    executor: {
      async run(argv, options) {
        calls.push({ argv, options });
        if (typeof outcome === 'function') {
          return outcome({ argv, options });
        }
        // A plain object answer is completed with defaults; anything else
        // (a primitive, null) is handed to the probe unchanged, the way a
        // hostile executor would return it.
        if (typeof outcome !== 'object' || outcome === null) {
          return outcome as DoctorCommandRunResult;
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          ...(outcome as Partial<DoctorCommandRunResult>),
        };
      },
    },
  };
}

/** A v2 model: one ssh lane-runner host with a declared worktree root. */
function runnerModel(): FleetInstallationModel {
  return {
    schemaVersion: 2,
    hosts: {
      [SSH_HOST]: {
        transport: 'ssh',
        sshAlias: SSH_ALIAS,
        worktreeRoot: WORKTREE_ROOT,
        roles: ['lane-runner'],
        runner: {
          kind: 'opencode',
          port: 4096,
          capabilities: {
            source: 'declared',
            filesystemScope: 'scoped-worktree',
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
          },
        },
      },
    },
    forge: { mode: 'none' },
  };
}

function loadedResult(model: FleetInstallationModel): DoctorableInstallation {
  return {
    status: 'loaded',
    file: '/installation/fleet.json',
    installation: { schemaVersion: 2 },
    model,
    warnings: [],
  };
}

async function collect(
  result: DoctorableInstallation,
  probes: DoctorProbes,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  for await (const doctorLine of runDoctor(result, probes, {
    probeSeats: false,
    probeServers: false,
  })) {
    lines.push(doctorLine);
  }
  return lines;
}

/** The gate-toolchain lines of the runner host. */
function gateLines(lines: readonly DoctorLine[]): DoctorLine[] {
  return lines.filter(
    (doctorLine) =>
      doctorLine.scope === 'host' &&
      doctorLine.check === 'gate-toolchain' &&
      doctorLine.subject === SSH_HOST,
  );
}

/**
 * Fake probes: every default passes; individual probes are overridden per
 * test. Every call to every probe is recorded for assertions. The optional
 * `gateToolchain` probe answers pass by default so the absent-probe test can
 * destructure it away.
 */
function fakeProbes(
  overrides: Partial<DoctorProbes> = {},
): { probes: DoctorProbes; calls: string[] } {
  const calls: string[] = [];
  const probes: DoctorProbes = {
    hostReachable: async (host) => {
      calls.push(`hostReachable:${host}`);
      return true;
    },
    commandAvailable: async (host, name) => {
      calls.push(`commandAvailable:${host}:${name}`);
      return true;
    },
    toolVersion: async (host, toolId) => {
      calls.push(`toolVersion:${host}:${toolId}`);
      return '1.2.3';
    },
    fileMode: async (host, path) => {
      calls.push(`fileMode:${host}:${path}`);
      return 0o600;
    },
    worktreeRootWritable: async (host) => {
      calls.push(`worktreeRootWritable:${host}`);
      return true;
    },
    ocmRunBinary: async () => {
      calls.push('ocmRunBinary');
      return { path: '/bin/ocm-run', sha256: 'aa'.repeat(32) };
    },
    expectedOcmRunHash: async () => {
      calls.push('expectedOcmRunHash');
      return 'aa'.repeat(32);
    },
    ghBinary: async () => {
      calls.push('ghBinary');
      return { resolved: '/usr/bin/gh', candidates: ['/usr/bin/gh'] };
    },
    seatProbe: async (seat) => {
      calls.push(`seatProbe:${seat.id}`);
      return { outcome: 'pass', reason: 'model answered, variant accepted' };
    },
    serverProbe: async (host, port) => {
      calls.push(`serverProbe:${host}:${port}`);
      return {
        outcome: 'pass',
        reason: `the opencode server on 127.0.0.1:${port} answered`,
        models: ['m'],
      };
    },
    loginShell: async (host) => {
      calls.push(`loginShell:${host}`);
      return 'intact';
    },
    diskQuotaUsage: async (host) => {
      calls.push(`diskQuotaUsage:${host}`);
      return { usedBytes: 100, totalBytes: 1000 };
    },
    gateToolchain: async (host, root) => {
      calls.push(`gateToolchain:${host}:${root}`);
      return { ...GATE_PASS };
    },
    ...overrides,
  };
  return { probes, calls };
}

describe('probeGateToolchain', () => {
  it('passes with the observed versions and carries the worktree root as the script argument', async () => {
    const { executor, calls } = fakeExecutor({ ...GOOD_RUN });
    const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
    expect(result).toEqual({
      outcome: 'pass',
      reason: 'gate toolchain ready: node v22.14.0, yarn 4.9.1',
      nodeVersion: 'v22.14.0',
      yarnVersion: '4.9.1',
    });
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.argv as readonly string[];
    expect(argv.slice(0, 9)).toEqual([
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      SSH_ALIAS,
      '--',
      'sh',
      '-c',
    ]);
    // The root travels quoted as the script's positional argument; the
    // script body itself never embeds it and never prints an environment
    // value.
    const command = argv[9] as string;
    // Exactly one occurrence of the root: the script's argument word. The
    // fixed script body contributes none.
    expect(command.split(WORKTREE_ROOT)).toHaveLength(2);
    expect(command).toContain('cd -- "$1"');
    expect(command).not.toMatch(/gate_node_version=.*worktrees/);
    expect(calls[0]!.options).toEqual({ timeoutMs: 10_000 });
  });

  it('fails when yarn is missing on non-interactive ssh PATH', async () => {
    for (const run of [
      { exitCode: 127, signal: null, stdout: 'MISSING:yarn:127\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nMISSING:yarn:127\n', stderr: '' },
    ]) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result.outcome).toBe('fail');
      expect(result.reason).toMatch(/^yarn is missing/);
      expect(result.nodeVersion).toBeUndefined();
      expect(result.yarnVersion).toBeUndefined();
    }
  });

  it('fails when node is missing on non-interactive ssh PATH', async () => {
    for (const run of [
      { exitCode: 127, signal: null, stdout: 'MISSING:node:127\n', stderr: '' },
      { exitCode: 127, signal: null, stdout: '', stderr: '' },
    ]) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result.outcome).toBe('fail');
      expect(result.reason).toMatch(/^node is missing/);
    }
  });

  it('fails when node or yarn prints an empty version', async () => {
    for (const [run, tool] of [
      [{ exitCode: 0, signal: null, stdout: 'node=\nyarn=4.9.1\n', stderr: '' }, 'node'],
      [{ exitCode: 0, signal: null, stdout: 'node=v22.14.0\nyarn=\n', stderr: '' }, 'yarn'],
      [{ exitCode: 0, signal: null, stdout: 'node=v22.14.0\nyarn=  \n', stderr: '' }, 'yarn'],
      [{ exitCode: 0, signal: null, stdout: '', stderr: '' }, 'node'],
      // An unparsable answer fails the same way: a control character in the
      // version or a version longer than the bound.
      [{ exitCode: 0, signal: null, stdout: 'node=v1\u0007\nyarn=4.9.1\n', stderr: '' }, 'node'],
      [{ exitCode: 0, signal: null, stdout: `node=${'v'.repeat(101)}\nyarn=4.9.1\n`, stderr: '' }, 'node'],
    ] as const) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result.outcome).toBe('fail');
      expect(result.reason).toContain(tool);
    }
  });

  it('never passes a malformed multi-line or padded version', async () => {
    for (const run of [
      // A version with an embedded newline followed by text must not be
      // accepted as its first line: the extra line makes the answer
      // unparsable.
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nmalware\nyarn=4.9.1\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nyarn=4.9.1\nmalware\n', stderr: '' },
      // Leading, duplicated or reordered marker lines are equally unusable.
      { exitCode: 0, signal: null, stdout: 'warning\nnode=v22.14.0\nyarn=4.9.1\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nnode=v22.14.0\nyarn=4.9.1\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'yarn=4.9.1\nnode=v22.14.0\n', stderr: '' },
      // A padded version is refused, not trimmed into one the tool never
      // printed: a tab is a control character at either edge.
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\t\nyarn=4.9.1\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=\tv22.14.0\nyarn=4.9.1\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nyarn=4.9.1 \n', stderr: '' },
      // A trailing blank line is never a success either: the answer must
      // end after the yarn line and its single newline, not one newline
      // later.
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\nyarn=4.9.1\n\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'node=v22.14.0\r\nyarn=4.9.1\r\n\r\n', stderr: '' },
    ]) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result.outcome).toBe('fail');
      expect(result.nodeVersion).toBeUndefined();
      expect(result.yarnVersion).toBeUndefined();
    }
    // A CRLF transport answer keeps parsing: \r line endings are tolerated
    // and the versions are still read verbatim.
    const { executor } = fakeExecutor({
      exitCode: 0,
      signal: null,
      stdout: 'node=v22.14.0\r\nyarn=4.9.1\r\n',
      stderr: '',
    });
    expect(await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor)).toEqual({
      outcome: 'pass',
      reason: 'gate toolchain ready: node v22.14.0, yarn 4.9.1',
      nodeVersion: 'v22.14.0',
      yarnVersion: '4.9.1',
    });
    // The same verbatim rule guards a hostile probe result's versions: a
    // padded version is refused unread, not trimmed into a pass.
    expect(
      readGateToolchainResult({ ...GATE_PASS, nodeVersion: 'v22.14.0\t' }),
    ).toBeUndefined();
    expect(
      readGateToolchainResult({ ...GATE_PASS, nodeVersion: 'v22.14.0\nmore' }),
    ).toBeUndefined();
  });

  it('returns unknown on ssh failure or spawn error', async () => {
    for (const run of [
      { exitCode: 255, signal: null, stdout: '', stderr: 'ssh refused' },
      { exitCode: null, signal: null, stdout: '', stderr: '' },
      { exitCode: null, signal: null, stdout: '', stderr: '', error: 'spawn failed' },
      { exitCode: 0, signal: 'SIGTERM', stdout: 'node=v22.14.0\nyarn=4.9.1\n', stderr: '' },
    ]) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result).toMatchObject({ outcome: 'unknown' });
      expect(result.reason).not.toBe('');
    }
  });

  it('returns unknown when worktreeRoot is inaccessible or unsafe', async () => {
    const { executor, calls } = fakeExecutor({
      exitCode: 126,
      signal: null,
      stdout: '',
      stderr: 'cd: permission denied',
    });
    const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
    expect(result).toMatchObject({ outcome: 'unknown' });
    expect(calls).toHaveLength(1);

    for (const unsafeRoot of [
      '',
      'relative/path',
      '../escape',
      ' /absolute-with-leading-space',
      '/worktrees\u202e',
      `/worktrees\n${WORKTREE_ROOT}`,
      `/worktrees\0${WORKTREE_ROOT}`,
      42,
      null,
      undefined,
    ]) {
      const unspawned = fakeExecutor({ ...GOOD_RUN });
      const refused = await probeGateToolchain(
        SSH_ALIAS,
        unsafeRoot as string,
        unspawned.executor,
      );
      expect(refused).toMatchObject({ outcome: 'unknown' });
      expect(unspawned.calls).toHaveLength(0);
    }
  });

  it('returns unknown when the remote command times out', async () => {
    for (const run of [
      { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' },
      { exitCode: null, signal: null, stdout: '', stderr: '', error: 'run exceeded its wall-clock budget' },
    ]) {
      const { executor } = fakeExecutor(run);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result).toMatchObject({ outcome: 'unknown' });
    }
  });

  it('returns unknown without spawning when timeout budget is exhausted', async () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { executor, calls } = fakeExecutor({ ...GOOD_RUN });
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor, { timeoutMs });
      expect(result).toMatchObject({ outcome: 'unknown' });
      expect(calls).toHaveLength(0);
    }
  });

  it('returns unknown without spawning for local or unsafe ssh alias', async () => {
    for (const alias of ['local', '', '-dash', 'two words', 'a b', 'dash@-alias']) {
      const { executor, calls } = fakeExecutor({ ...GOOD_RUN });
      const result = await probeGateToolchain(alias, WORKTREE_ROOT, executor);
      expect(result).toMatchObject({ outcome: 'unknown' });
      expect(calls).toHaveLength(0);
    }
  });

  it('returns unknown for null, undefined, primitive, or malformed probe results', async () => {
    for (const answer of [
      null,
      undefined,
      42,
      'node=v22.14.0',
      true,
      { ...GOOD_RUN, exitCode: 0.5 },
      { ...GOOD_RUN, stdout: 42 },
      { ...GOOD_RUN, signal: 7 },
    ]) {
      const { executor } = fakeExecutor(answer as unknown as DoctorCommandRunResult);
      const result = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
      expect(result).toMatchObject({ outcome: 'unknown' });

      const read = readGateToolchainResult(answer);
      expect(read).toBeUndefined();
      const [status] = gateToolchainVerdict(answer, SSH_ALIAS);
      expect(status).toBe('UNKNOWN');
    }
  });

  it('returns unknown for arrays and array-likes', async () => {
    for (const answer of [
      [],
      [{ ...GATE_PASS }],
      { 0: 'pass', 1: 'x', length: 2, ...GATE_PASS },
      Object.defineProperty({ ...GATE_PASS }, 'length', {
        get: () => {
          throw new Error('length getter must not run');
        },
        enumerable: true,
      }),
      Object.defineProperty({ ...GATE_PASS }, 'length', { get: () => 2 }),
      { ...GATE_PASS, length: '2' },
    ]) {
      const read = readGateToolchainResult(answer);
      expect(read).toBeUndefined();
      const [status] = gateToolchainVerdict(answer, SSH_ALIAS);
      expect(status).toBe('UNKNOWN');
    }
  });

  it('returns unknown without invoking getters on hostile probe or result objects', async () => {
    // A probe result whose field is an accessor: the getter is refused, not
    // run, and the answer is UNKNOWN.
    const getterRuns: string[] = [];
    const accessorResult = Object.defineProperty(
      { outcome: 'pass', reason: 'gate toolchain ready: node v22.14.0, yarn 4.9.1' },
      'nodeVersion',
      {
        enumerable: true,
        get() {
          getterRuns.push('nodeVersion');
          return 'v22.14.0';
        },
      },
    );
    expect(readGateToolchainResult(accessorResult)).toBeUndefined();
    expect(getterRuns).toEqual([]);
    const [status] = gateToolchainVerdict(accessorResult, SSH_ALIAS);
    expect(status).toBe('UNKNOWN');

    // A result hidden behind a Proxy whose traps throw: refused unread.
    const hostile = new Proxy(
      { ...GATE_PASS },
      {
        get() {
          throw new Error('boom');
        },
        getOwnPropertyDescriptor() {
          throw new Error('boom');
        },
        has() {
          throw new Error('boom');
        },
      },
    );
    expect(readGateToolchainResult(hostile)).toBeUndefined();
    expect(gateToolchainVerdict(hostile, SSH_ALIAS)[0]).toBe('UNKNOWN');

    // An executor result with an accessor field is refused the same way.
    const runGetters: string[] = [];
    const accessorRunResult = Object.defineProperty({ ...GOOD_RUN }, 'stdout', {
      enumerable: true,
      get() {
        runGetters.push('stdout');
        return GOOD_RUN.stdout;
      },
    }) as DoctorCommandRunResult;
    const { executor } = fakeExecutor(() => accessorRunResult);
    const probed = await probeGateToolchain(SSH_ALIAS, WORKTREE_ROOT, executor);
    expect(probed).toMatchObject({ outcome: 'unknown' });
    expect(runGetters).toEqual([]);

    // An executor whose `run` is an accessor is refused before any spawn.
    const executorGetters: string[] = [];
    const accessorExecutor = Object.defineProperty({}, 'run', {
      enumerable: true,
      get() {
        executorGetters.push('run');
        return async () => ({ ...GOOD_RUN });
      },
    }) as unknown as DoctorCommandExecutor;
    const refusedExecutor = await probeGateToolchain(
      SSH_ALIAS,
      WORKTREE_ROOT,
      accessorExecutor,
    );
    expect(refusedExecutor).toMatchObject({ outcome: 'unknown' });
    expect(executorGetters).toEqual([]);

    // Integration: a hostile getter on `probes.gateToolchain` is refused
    // through its own descriptor without ever being invoked.
    const probeReads: string[] = [];
    const hostileProbes = {
      ...fakeProbes().probes,
      get gateToolchain(): never {
        probeReads.push('probe');
        throw new Error('boom');
      },
    } as unknown as DoctorProbes;
    const lines = await collect(loadedResult(runnerModel()), hostileProbes);
    expect(probeReads).toEqual([]);
    expect(gateLines(lines)).toEqual([
      {
        scope: 'host',
        subject: SSH_HOST,
        check: 'gate-toolchain',
        status: 'UNKNOWN',
        detail: 'gate toolchain probe not available',
      },
    ]);
  });

  it('reports UNKNOWN when optional gateToolchain probe is absent', async () => {
    const base = fakeProbes();
    const { gateToolchain: _omitted, ...withoutProbe } = base.probes;
    void _omitted;
    const lines = await collect(loadedResult(runnerModel()), withoutProbe as DoctorProbes);
    expect(gateLines(lines)).toEqual([
      {
        scope: 'host',
        subject: SSH_HOST,
        check: 'gate-toolchain',
        status: 'UNKNOWN',
        detail: 'gate toolchain probe not available',
      },
    ]);
    expect(base.calls.some((call) => call.startsWith('gateToolchain:'))).toBe(false);

    const { probes, calls } = fakeProbes({
      gateToolchain: 'nope' as unknown as DoctorProbes['gateToolchain'],
    });
    const notAFunction = await collect(loadedResult(runnerModel()), probes);
    expect(gateLines(notAFunction)).toEqual([
      {
        scope: 'host',
        subject: SSH_HOST,
        check: 'gate-toolchain',
        status: 'UNKNOWN',
        detail: 'gate toolchain probe not available',
      },
    ]);
    expect(calls.some((call) => call.startsWith('gateToolchain:'))).toBe(false);
  });
});

describe('runDoctor gate-toolchain line', () => {
  it('reports PASS naming both versions after the disk-quota line', async () => {
    const { probes, calls } = fakeProbes();
    const lines = await collect(loadedResult(runnerModel()), probes);
    expect(gateLines(lines)).toEqual([
      {
        scope: 'host',
        subject: SSH_HOST,
        check: 'gate-toolchain',
        status: 'PASS',
        detail: 'gate toolchain ready: node v22.14.0, yarn 4.9.1 via lane-host',
      },
    ]);
    expect(calls).toContain(`gateToolchain:${SSH_ALIAS}:${WORKTREE_ROOT}`);
    const hostChecks = lines
      .filter((doctorLine) => doctorLine.scope === 'host' && doctorLine.subject === SSH_HOST)
      .map((doctorLine) => doctorLine.check);
    expect(hostChecks.indexOf('disk-quota')).toBeGreaterThanOrEqual(0);
    expect(hostChecks.indexOf('disk-quota')).toBeLessThan(hostChecks.indexOf('gate-toolchain'));
  });

  it('maps every probe outcome to its DoctorLine status, fail closed', async () => {
    for (const [answer, status] of [
      [{ ...GATE_PASS }, 'PASS'],
      [
        {
          outcome: 'fail',
          reason: 'yarn is missing from the non-interactive ssh PATH of the lane-runner host (exit 127)',
        },
        'FAIL',
      ],
      [{ outcome: 'unknown', reason: 'the ssh transport failed' }, 'UNKNOWN'],
      [undefined, 'UNKNOWN'],
      [42, 'UNKNOWN'],
      [null, 'UNKNOWN'],
    ] as const) {
      const { probes } = fakeProbes({
        gateToolchain: (async () => answer) as unknown as DoctorProbes['gateToolchain'],
      });
      const lines = await collect(loadedResult(runnerModel()), probes);
      expect(gateLines(lines)).toHaveLength(1);
      expect(gateLines(lines)[0]?.status).toBe(status);
    }
  });

  it('emits no gate-toolchain line for a local host or an ssh host without the lane-runner role', async () => {
    const localModel: FleetInstallationModel = {
      schemaVersion: 2,
      hosts: {
        main: {
          transport: 'local',
          worktreeRoot: WORKTREE_ROOT,
          roles: ['orchestrator', 'lane-runner'],
        },
      },
      forge: { mode: 'none' },
    };
    const verifierModel: FleetInstallationModel = {
      schemaVersion: 2,
      hosts: {
        [SSH_HOST]: {
          transport: 'ssh',
          sshAlias: SSH_ALIAS,
          worktreeRoot: WORKTREE_ROOT,
          roles: ['verifier'],
        },
      },
      forge: { mode: 'none' },
    };
    const noRootModel: FleetInstallationModel = {
      schemaVersion: 2,
      hosts: {
        [SSH_HOST]: {
          transport: 'ssh',
          sshAlias: SSH_ALIAS,
          roles: ['lane-runner'],
        },
      },
      forge: { mode: 'none' },
    };
    for (const model of [localModel, verifierModel, noRootModel]) {
      const { probes, calls } = fakeProbes();
      const lines = await collect(loadedResult(model), probes);
      expect(lines.some((doctorLine) => doctorLine.check === 'gate-toolchain')).toBe(false);
      expect(calls.some((call) => call.startsWith('gateToolchain:'))).toBe(false);
    }
  });

  it('skips the gate-toolchain check when the login shell is mangled', async () => {
    const { probes, calls } = fakeProbes({
      loginShell: async () => 'mangled',
    });
    const lines = await collect(loadedResult(runnerModel()), probes);
    expect(gateLines(lines)).toEqual([
      {
        scope: 'host',
        subject: SSH_HOST,
        check: 'gate-toolchain',
        status: 'UNKNOWN',
        detail: 'not probed: login shell failed the canary',
      },
    ]);
    expect(calls.some((call) => call.startsWith('gateToolchain:'))).toBe(false);
  });
});

describe('gateToolchainVerdict and readGateToolchainResult', () => {
  it('reads a well-formed answer into a fresh plain result', () => {
    expect(readGateToolchainResult({ ...GATE_PASS })).toEqual({ ...GATE_PASS });
    expect(readGateToolchainResult({ outcome: 'unknown', reason: 'the ssh transport failed' })).toEqual({
      outcome: 'unknown',
      reason: 'the ssh transport failed',
    });
    // A null-prototype answer is read as data, so plain-object detection is
    // not a prototype-equality check only.
    expect(
      readGateToolchainResult(Object.assign(Object.create(null), { ...GATE_PASS })),
    ).toEqual({ ...GATE_PASS });
  });

  it('refuses a pass answer without both versions and a wrong outcome literal', () => {
    expect(readGateToolchainResult({ outcome: 'pass', reason: 'ready' })).toBeUndefined();
    expect(
      readGateToolchainResult({ outcome: 'pass', reason: 'ready', nodeVersion: 'v1' }),
    ).toBeUndefined();
    expect(
      readGateToolchainResult({ ...GATE_PASS, outcome: 'ok' }),
    ).toBeUndefined();
    expect(readGateToolchainResult({ outcome: 'fail' })).toBeUndefined();
    expect(
      readGateToolchainResult({ outcome: 'fail', reason: 'missing', nodeVersion: 42 }),
    ).toBeUndefined();
  });

  it('maps the probe marker and the shown host, never printing a refused alias', () => {
    expect(gateToolchainVerdict(NO_GATE_TOOLCHAIN_PROBE, SSH_ALIAS)).toEqual([
      'UNKNOWN',
      'gate toolchain probe not available',
    ]);
    expect(gateToolchainVerdict({ ...GATE_PASS }, SSH_ALIAS)).toEqual([
      'PASS',
      'gate toolchain ready: node v22.14.0, yarn 4.9.1 via lane-host',
    ]);
    expect(gateToolchainVerdict({ ...GATE_PASS }, '-unsafe-alias')).toEqual([
      'PASS',
      'gate toolchain ready: node v22.14.0, yarn 4.9.1 via [unsafe ssh alias]',
    ]);
    const [failStatus, failDetail] = gateToolchainVerdict(
      { outcome: 'fail', reason: 'yarn is missing from the non-interactive ssh PATH of the lane-runner host (exit 127)' },
      SSH_ALIAS,
    );
    expect(failStatus).toBe('FAIL');
    expect(failDetail).toContain('yarn is missing');
    expect(failDetail).toContain('via lane-host');
  });
});

describe('readGateToolchainResult reason hygiene', () => {
  it('rejects a reason that carries a control character or exceeds the display bound', () => {
    expect(readGateToolchainResult({ outcome: 'fail', reason: 'line one\nline two' })).toBeUndefined();
    expect(readGateToolchainResult({ outcome: 'fail', reason: 'x'.repeat(301) })).toBeUndefined();
    expect(readGateToolchainResult({ outcome: 'fail', reason: 'node is missing' })).toMatchObject({ outcome: 'fail' });
  });
});
