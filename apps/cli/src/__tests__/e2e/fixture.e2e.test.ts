/**
 * Lane Q1a: the conductor end-to-end fixture exercised. Everything here is
 * skipped unless FLEET_E2E_SSH=1 (the one non-skipped test just notices a
 * lost fixture). With it set, the fixture drives a real ssh hop to localhost,
 * the recorded-host executor resolution, the fake opencode server and the v2
 * installation file.
 */

import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { connect } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isFleetInstallationV2, parseInstallation } from '@fleet/installation';
import { ExecutorForHost, SshExecutor } from '@fleet/work-execution';
import type { CommandExecutorPort } from '@fleet/work-execution';

import { findProcessesWithArgument, resolveE2eDir, startE2eFixture } from './fixture.js';
import { claimPortPair, releasePortPair } from './port-pair.js';

/** The legacy executor must never be used: the record confirms an ssh host. */
class ThrowingExecutor implements CommandExecutorPort {
  async run(): Promise<never> {
    throw new Error('legacy executor used despite a recorded host');
  }
}

/** Whether a TCP connection to the loopback port is accepted right now. */
function loopbackPortAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const done = (accepted: boolean): void => {
      socket.destroy();
      resolve(accepted);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

describe.skipIf(process.env.FLEET_E2E_SSH !== '1')(
  'the conductor end-to-end fixture',
  () => {
    it(
      'drives a real ssh hop, the recorded-host executor, the fake server and the installation',
      { timeout: 120000 },
      async () => {
        const fixture = await startE2eFixture();
        // The ssh wrapper sits on `fixture.bin`; prepend it to PATH (no HOME
        // override: OpenSSH reads the client config from getpwuid, so the
        // wrapper's forced `-F` is what reaches the fixture config).
        const originalPath = process.env.PATH;
        if (originalPath !== undefined) {
          process.env.PATH = `${fixture.bin}:${originalPath}`;
        } else {
          process.env.PATH = fixture.bin;
        }
        try {
          const hop = await new SshExecutor({ host: fixture.alias }).run([
            'sh',
            '-c',
            'echo e2e-hop',
          ]);
          expect(hop.exitCode).toBe(0);
          expect(hop.stdout.trim()).toBe('e2e-hop');

          const helper = new ExecutorForHost({
            hosts: fixture.hosts,
            legacyExecutor: new ThrowingExecutor(),
          });
          const resolved = helper.executorForRecordedHost({
            kind: 'opencode',
            remotePort: Number(new URL(fixture.fakeOpencodeUrl).port),
            host: 'fleet-e2e',
            hostName: 'lane-host',
            agent: null,
            model: null,
            variant: null,
          });
          expect(resolved.ok).toBe(true);
          if (!resolved.ok) return;
          const pwd = await resolved.executor.run(['pwd']);
          expect(pwd.exitCode).toBe(0);
          expect(pwd.stdout.trim().length).toBeGreaterThan(0);

          const info = await (await fetch(`${fixture.fakeOpencodeUrl}/api/info`)).json();
          expect(info).toEqual({ version: '2.0.28' });

          const raw = await fs.readFile(
            path.join(fixture.stateDir, 'installation', 'fleet.json'),
            'utf8',
          );
          const parsed = parseInstallation(JSON.parse(raw));
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) return;
          expect(isFleetInstallationV2(parsed.installation)).toBe(true);
          if (!isFleetInstallationV2(parsed.installation)) return;
          const laneRunnerHosts = Object.entries(parsed.installation.hosts).filter(
            ([, host]) => host.roles.includes('lane-runner'),
          );
          expect(laneRunnerHosts).toHaveLength(1);
          expect(laneRunnerHosts[0]?.[0]).toBe('lane-host');
        } finally {
          if (originalPath !== undefined) {
            process.env.PATH = originalPath;
          } else {
            delete process.env.PATH;
          }
          await fixture.stop();
        }
        // After stop: the fake server no longer answers and the dir is gone.
        await expect(fetch(`${fixture.fakeOpencodeUrl}/api/info`)).rejects.toThrow();
        await expect(fs.stat(fixture.dir)).rejects.toThrow();
      },
    );

    /**
     * Starts a fixture, opens one real `ssh -N` forwarder through its wrapper
     * (the argv RunnerTunnelAdapter spawns, `-F <fixture config>` forced by
     * the wrapper), runs `body`, and tears down in `finally` as a test would.
     */
    async function runWithForwarder(
      seen: { config: string },
      body: () => void,
    ): Promise<void> {
      const fixture = await startE2eFixture();
      const config = path.join(fixture.home, '.ssh', 'config');
      seen.config = config;
      let port: number | undefined;
      try {
        port = await claimPortPair();
        const child = spawn(
          path.join(fixture.bin, 'ssh'),
          ['-N', '-L', `127.0.0.1:${port + 1}:127.0.0.1:${port}`, '--', fixture.alias],
          { detached: true, stdio: 'ignore' },
        );
        const early: { failure?: string } = {};
        child.once('error', (error) => {
          early.failure = `ssh forwarder failed to spawn: ${error.message}`;
        });
        // The fixture config multiplexes (ControlPersist): the process spawned
        // here hands the forward to a background master and exits 0, possibly
        // before the first scan. So only a signal or a non-zero exit is a
        // failure, and readiness is the forwarded port accepting.
        child.once('exit', (code, signal) => {
          if (code === 0) return;
          early.failure ??= `ssh forwarder exited before it was observed (code ${code}, signal ${signal})`;
        });
        const deadline = Date.now() + 20_000;
        let listening = false;
        let pids: number[] = [];
        while (pids.length === 0 && early.failure === undefined && Date.now() < deadline) {
          listening = await loopbackPortAccepts(port + 1);
          // Scan only once the port answers: its owner exists by then. A scan
          // that straddles the hand-over can miss both, so it is repeated.
          if (listening) pids = await findProcessesWithArgument(config);
          if (pids.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        if (pids.length === 0 && early.failure !== undefined) throw new Error(early.failure);
        // The forwarder is really running before the teardown is judged.
        expect(listening).toBe(true);
        expect(pids.length).toBeGreaterThan(0);
        body();
      } finally {
        if (port !== undefined) releasePortPair(port);
        await fixture.stop();
      }
    }

    it(
      'leaves no ssh forwarder for the fixture config after stop',
      { timeout: 60000 },
      async () => {
        const seen = { config: '' };
        await runWithForwarder(seen, () => {});
        expect(seen.config).not.toBe('');
        expect(await findProcessesWithArgument(seen.config)).toEqual([]);
      },
    );

    it(
      'leaves no ssh forwarder for the fixture config when the test body fails',
      { timeout: 60000 },
      async () => {
        const seen = { config: '' };
        await expect(
          runWithForwarder(seen, () => {
            throw new Error('simulated test failure');
          }),
        ).rejects.toThrow('simulated test failure');
        expect(seen.config).not.toBe('');
        expect(await findProcessesWithArgument(seen.config)).toEqual([]);
      },
    );
  },
);

interface Forwarder {
  readonly dir: string;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<void>;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

async function runStop(args: readonly string[]): Promise<{ code: number; stderr: string }> {
  const script = path.join(resolveE2eDir(), 'ssh-fixture.sh');
  return await new Promise((resolve, reject) => {
    execFile('sh', [script, ...args], (error, _stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stderr });
        return;
      }
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') {
        resolve({ code, stderr });
        return;
      }
      reject(error);
    });
  });
}

const hasProc =
  existsSync('/proc/self/cmdline') &&
  spawnSync('sh', ['-c', 'command -v ps'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!hasProc)('ssh-fixture.sh stop and the ssh -N forwarders', () => {
  let root = '';
  const forwarders: Forwarder[] = [];

  async function forwarder(name: string, body: string): Promise<Forwarder> {
    const dir = path.join(root, name);
    await fs.mkdir(path.join(dir, 'home', '.ssh'), { recursive: true });
    await fs.writeFile(path.join(dir, 'home', '.ssh', 'config'), 'Host fleet-e2e\n');
    const readyFile = path.join(dir, 'ready');
    const bin = path.join(root, `${name}-bin`);
    await fs.mkdir(bin, { recursive: true });
    const ssh = path.join(bin, 'ssh');
    await fs.writeFile(ssh, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // No -f: this is the argv RunnerTunnelAdapter spawns.
    const child = spawn(
      ssh,
      [
        '-F',
        path.join(dir, 'home', '.ssh', 'config'),
        '-N',
        '-o',
        'BatchMode=yes',
        '-L',
        '127.0.0.1:0:127.0.0.1:0',
        '--',
        'fleet-e2e',
      ],
      { detached: true, stdio: 'ignore', env: { ...process.env, READY_FILE: readyFile } },
    );
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error('forwarder did not start');
    const made = { dir, child, pid, exited };
    forwarders.push(made);
    // Wait until the script has exec'd its interpreter so ps shows the argv,
    // and until it has installed its traps and touched its readiness file.
    const deadline = Date.now() + 5_000;
    let ready = false;
    while (Date.now() < deadline) {
      const out = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
        encoding: 'utf8',
      }).stdout;
      const exitedNow = child.exitCode !== null || child.signalCode !== null;
      if (existsSync(readyFile) && (out.includes(`${dir}/home/.ssh/config`) || exitedNow)) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!ready) throw new Error(`forwarder ${name} did not become ready`);
    return made;
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-ssh-stop-')));
  });

  afterEach(async () => {
    for (const made of forwarders.splice(0)) killGroup(made.pid);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('exits 2 when stop is called without a fixture directory', async () => {
    const result = await runStop(['stop']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('usage:');
  });

  it(
    'terminates ssh -N forwarders for the stopped fixture without touching another fixture\'s forwarder',
    { timeout: 30000 },
    async () => {
      const a = await forwarder('dirA', ': > "$READY_FILE"\nsleep 30');
      const b = await forwarder('dirB', ': > "$READY_FILE"\nsleep 30');
      const result = await runStop(['stop', a.dir]);
      expect(result.code).toBe(0);
      await expect(fs.stat(a.dir)).rejects.toThrow();
      await a.exited;
      expect(isAlive(a.pid)).toBe(false);
      expect(isAlive(b.pid)).toBe(true);
      await expect(fs.stat(b.dir)).resolves.toBeDefined();
    },
  );

  it(
    'never signals a pid whose argv no longer matches the fixture (fail-closed pid reuse)',
    { timeout: 30000 },
    async () => {
      // On TERM this forwarder execs `sleep 30` in place: the pid survives
      // with a different argv, as a reused pid would. This pins the re-match
      // before the KILL fallback (the script re-scans /proc/<pid>/cmdline,
      // restricted to this user, never signaling from a pid list saved
      // earlier). It cannot reach the shell-level gap between one pid's argv
      // check and its signal; that one is not testable.
      const a = await forwarder('dirA', "trap 'exec sleep 30' TERM\n: > \"$READY_FILE\"\nwhile :; do sleep 1; done");
      const b = await forwarder('dirB', ': > "$READY_FILE"\nsleep 30');
      const result = await runStop(['stop', a.dir]);
      expect(result.code).toBe(0);
      await expect(fs.stat(a.dir)).rejects.toThrow();
      // Still alive, and never SIGKILLed by the fallback.
      expect(isAlive(a.pid)).toBe(true);
      // The other fixture's forwarder is untouched.
      expect(isAlive(b.pid)).toBe(true);
      await expect(fs.stat(b.dir)).resolves.toBeDefined();
      // The exec'd sleep is the same pid, now with the new argv.
      const args = spawnSync('ps', ['-ww', '-p', String(a.pid), '-o', 'args='], {
        encoding: 'utf8',
      }).stdout;
      expect(args).toContain('sleep 30');
    },
  );

  it(
    'continues cleanly when a forwarder exits before cleanup',
    { timeout: 30000 },
    async () => {
      const a = await forwarder('dirA', ': > "$READY_FILE"\nexit 0');
      const b = await forwarder('dirB', ': > "$READY_FILE"\nsleep 30');
      await a.exited;
      const result = await runStop(['stop', a.dir]);
      expect(result.code).toBe(0);
      await expect(fs.stat(a.dir)).rejects.toThrow();
      expect(isAlive(b.pid)).toBe(true);
    },
  );

  it(
    'treats regex metacharacters in the fixture directory literally',
    { timeout: 30000 },
    async () => {
      const a = await forwarder('fx.A', ': > "$READY_FILE"\nsleep 30');
      const b = await forwarder('fxxA', ': > "$READY_FILE"\nsleep 30');
      const result = await runStop(['stop', a.dir]);
      expect(result.code).toBe(0);
      await a.exited;
      expect(isAlive(a.pid)).toBe(false);
      expect(isAlive(b.pid)).toBe(true);
    },
  );

  it(
    'falls back to KILL for a forwarder that ignores TERM and still spares the other fixture',
    { timeout: 30000 },
    async () => {
      const a = await forwarder('dirA', "trap '' TERM\n: > \"$READY_FILE\"\nwhile :; do sleep 1; done");
      const b = await forwarder('dirB', "trap '' TERM\n: > \"$READY_FILE\"\nwhile :; do sleep 1; done");
      const result = await runStop(['stop', a.dir]);
      expect(result.code).toBe(0);
      await expect(fs.stat(a.dir)).rejects.toThrow();
      await a.exited;
      expect(isAlive(a.pid)).toBe(false);
      expect(isAlive(b.pid)).toBe(true);
    },
  );
});

describe('the e2e fixture is importable', () => {
  it('exposes startE2eFixture and the ssh fixture script exists and is executable', async () => {
    expect(typeof startE2eFixture).toBe('function');
    const script = path.join(resolveE2eDir(), 'ssh-fixture.sh');
    const stat = await fs.stat(script);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o111).not.toBe(0);
  });
});
