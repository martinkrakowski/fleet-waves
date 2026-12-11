import { describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ calls: [] as string[] }));
const composed = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../composition.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../composition.js')>();
  return {
    ...real,
    createFleetCliRuntime: (...args: Parameters<typeof real.createFleetCliRuntime>) => {
      composed.calls.push('createFleetCliRuntime');
      return real.createFleetCliRuntime(...args);
    },
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const wrap =
    <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    (...args: Parameters<T>) => {
      spawned.calls.push(name);
      return fn(...args);
    };
  return {
    ...real,
    spawn: wrap('spawn', real.spawn),
    spawnSync: wrap('spawnSync', real.spawnSync),
    exec: wrap('exec', real.exec),
    execFile: wrap('execFile', real.execFile),
    execFileSync: wrap('execFileSync', real.execFileSync),
    execSync: wrap('execSync', real.execSync),
    fork: wrap('fork', real.fork),
  };
});
vi.mock('node:net', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:net')>();
  const wrap =
    <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    (...args: Parameters<T>) => {
      spawned.calls.push(name);
      return fn(...args);
    };
  return { ...real, connect: wrap('net.connect', real.connect), createConnection: wrap('net.createConnection', real.createConnection) };
});
vi.mock('node:http', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:http')>();
  const wrap =
    <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    (...args: Parameters<T>) => {
      spawned.calls.push(name);
      return fn(...args);
    };
  return { ...real, request: wrap('http.request', real.request), get: wrap('http.get', real.get) };
});
vi.mock('node:https', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:https')>();
  const wrap =
    <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    (...args: Parameters<T>) => {
      spawned.calls.push(name);
      return fn(...args);
    };
  return { ...real, request: wrap('https.request', real.request), get: wrap('https.get', real.get) };
});

import type { FleetInstallationModel } from '@fleet/installation';

import { runCli, type CliIo, type DoctorCliOptions } from '../index.js';
import { hostdCommand } from '../hostd.js';

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { io: { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) }, stdout, stderr };
}

type LoadResult = NonNullable<DoctorCliOptions['loadResult']>;

function loaded(hosts: Record<string, unknown>, policy?: unknown): LoadResult {
  return {
    status: 'loaded',
    file: '/installation/fleet.json',
    installation: { schemaVersion: 2, forge: { mode: 'none' }, hosts, ...(policy === undefined ? {} : { policy }) },
    model: {} as FleetInstallationModel,
    warnings: [],
  } as unknown as LoadResult;
}

const SSH_HOST = {
  transport: 'ssh',
  sshAlias: 'm',
  worktreeRoot: '/srv/fleet/worktrees',
  roles: ['lane-runner'],
};

describe('fleet-v2 hostd render-config', () => {
  it("render-config prints worktreeRoots that satisfy the agent's config rules (array, at most 64, non-empty absolute NUL-free strings) and sorted repositories", async () => {
    const { io, stdout } = captureIo();
    const code = await hostdCommand(['render-config', '--host', 'box'], io, {
      loadResult: loaded(
        { box: SSH_HOST },
        { merge: { repos: { 'o/zeta': { projectId: 'z' }, 'o/alpha': { projectId: 'a' } } } },
      ),
    });
    expect(code).toBe(0);
    const rendered = JSON.parse(stdout.join('')) as { worktreeRoots: unknown; repositories: unknown };
    const roots = rendered.worktreeRoots as unknown[];
    expect(Array.isArray(roots)).toBe(true);
    expect(roots.length).toBeGreaterThan(0);
    expect(roots.length).toBeLessThanOrEqual(64);
    for (const root of roots) {
      expect(typeof root).toBe('string');
      expect((root as string).startsWith('/')).toBe(true);
      expect((root as string).includes('\0')).toBe(false);
    }
    expect(roots).toEqual(['/srv/fleet/worktrees']);
    expect(rendered.repositories).toEqual(['o/alpha', 'o/zeta']);
  });

  it('render-config accepts --host=<name> and prints an empty repositories list without a merge policy', async () => {
    const { io, stdout } = captureIo();
    const code = await hostdCommand(['render-config', '--host=box'], io, { loadResult: loaded({ box: SSH_HOST }) });
    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual({ worktreeRoots: ['/srv/fleet/worktrees'], repositories: [] });
  });

  it('render-config for a host that is not in the installation exits 1 and prints nothing to stdout', async () => {
    const { io, stdout, stderr } = captureIo();
    const code = await hostdCommand(['render-config', '--host', 'nope'], io, { loadResult: loaded({ box: SSH_HOST }) });
    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).toContain("no host named 'nope'");
  });

  it('render-config refuses an absent installation, a getter host and an inherited host name with exit 1', async () => {
    const absent = captureIo();
    expect(await hostdCommand(['render-config', '--host', 'box'], absent.io, { loadResult: { status: 'absent' } as LoadResult })).toBe(1);
    expect(absent.stdout).toEqual([]);

    const hosts = Object.defineProperty({}, 'box', {
      get: () => {
        throw new Error('getter ran');
      },
      enumerable: true,
    });
    const getter = captureIo();
    expect(await hostdCommand(['render-config', '--host', 'box'], getter.io, { loadResult: loaded(hosts) })).toBe(1);
    expect(getter.stdout).toEqual([]);

    const inherited = captureIo();
    expect(await hostdCommand(['render-config', '--host', 'toString'], inherited.io, { loadResult: loaded({}) })).toBe(1);
    expect(inherited.stdout).toEqual([]);
  });

  it.each([
    [[]],
    [['other', '--host', 'box']],
    [['render-config']],
    [['render-config', '--host']],
    [['render-config', '--host', '']],
    [['render-config', '--host', 'box', '--extra']],
  ])('render-config usage error %j exits 2 with nothing on stdout', async (argv) => {
    const { io, stdout, stderr } = captureIo();
    expect(await hostdCommand(argv, io, { loadResult: loaded({ box: SSH_HOST }) })).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join('')).toContain('Usage: fleet-v2 hostd');
  });

  it('render-config refuses an invalid installation and a schema-v1 installation with exit 1 and nothing on stdout', async () => {
    const invalid = captureIo();
    expect(await hostdCommand(['render-config', '--host', 'box'], invalid.io, { loadResult: { status: 'invalid' } as LoadResult })).toBe(1);
    expect(invalid.stdout).toEqual([]);
    expect(invalid.stderr.join('')).toContain('installation invalid');

    const v1 = captureIo();
    const v1Result = { ...loaded({ box: SSH_HOST }), installation: { schemaVersion: 1, hosts: { box: SSH_HOST } } } as unknown as LoadResult;
    expect(await hostdCommand(['render-config', '--host', 'box'], v1.io, { loadResult: v1Result })).toBe(1);
    expect(v1.stdout).toEqual([]);
    expect(v1.stderr.join('')).toContain('schema version 2');
  });

  it('render-config opens no connection and composes no runtime: through runCli it spawns no process, opens no socket, http request or fetch, and calls createFleetCliRuntime never', async () => {
    spawned.calls.length = 0;
    composed.calls.length = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const { io, stdout } = captureIo();
      expect(await runCli(['hostd', 'render-config', '--host', 'box'], io, undefined, { loadResult: loaded({ box: SSH_HOST }) })).toBe(0);
      expect(JSON.parse(stdout.join(''))).toEqual({ worktreeRoots: ['/srv/fleet/worktrees'], repositories: [] });
      expect(composed.calls).toEqual([]);
      expect(spawned.calls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('fleet-v2 doctor --host with a host agent', () => {
  const frame = (protocol: number): string =>
    `${JSON.stringify({ hello: 'fleet-hostd', protocol, agent: '0.1.0' })}\n`;

  function run(hostd: unknown, protocol: number) {
    const calls: string[][] = [];
    const executor = {
      async run(argv: readonly string[]) {
        calls.push([...argv]);
        if (argv.join(' ').includes('fleet-hostd')) {
          return { exitCode: 0, signal: null, stdout: frame(protocol), stderr: '' };
        }
        const template = argv.join(' ').match(/[^\s']*\.fleet-probe\.XXXXXX/)?.[0];
        if (template !== undefined) {
          return { exitCode: 0, signal: null, stdout: template.replace('XXXXXX', 'probe1'), stderr: '' };
        }
        return { exitCode: argv.includes('nc') ? 1 : 0, signal: null, stdout: 'tool 1.0.0', stderr: '' };
      },
    };
    const { io, stdout } = captureIo();
    const loadResult = loaded({ box: { ...SSH_HOST, ...(hostd === undefined ? {} : { hostd }) } });
    return runCli(['doctor', '--host', 'box'], io, undefined, { loadResult, hostProbeExecutor: executor }).then(
      (code) => ({ code, text: stdout.join(''), calls }),
    );
  }

  it('the doctor reports PASS for a matching protocol, FAIL for a mismatch and UNKNOWN when hostd is off', async () => {
    const ok = await run({ mode: 'on' }, 1);
    expect(ok.text).toContain('PASS host box hostd — hostd protocol 1 (agent 0.1.0)');

    const bad = await run({ mode: 'shadow' }, 2);
    expect(bad.code).toBe(1);
    expect(bad.text).toContain('FAIL host box hostd');

    const off = await run({ mode: 'off' }, 1);
    expect(off.text).toContain('UNKNOWN host box hostd');
    expect(off.calls.some((argv) => argv.join(' ').includes('fleet-hostd'))).toBe(false);

    const none = await run(undefined, 1);
    expect(none.text).not.toContain('hostd');
  });
});
