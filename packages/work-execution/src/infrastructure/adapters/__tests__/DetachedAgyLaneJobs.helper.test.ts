// The detached agy lane job store against a real local shell.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AgyLaneJobRequestInput } from '../../../domain/agy-lane-job.js';
import {
  AGY_LANE_JOB_DEFAULT_LAUNCHER,
  latestAgyLaneJobOf,
  readAgyLaneJob,
  requestAgyLaneJobStop,
  startAgyLaneJob,
  type AgyLaneJobStartResult,
  type DetachedAgyLaneJobsOptions,
} from '../DetachedAgyLaneJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const SECRET = 'TOKEN-LIKE-REQUEST-BODY-0123456789';
/** A result text the domain codec accepts; the fixed instant is valid and never checked for freshness. */
const RESULT_TEXT = '{"version":1,"endedAtIso":"2026-12-01T10:00:00.000Z","start":{"outcome":"refused","reason":"seat-unavailable"},"guardChecks":[]}';
/** One guard check the codec accepts, so a text that only breaks the array guard is refused by that guard alone. */
const GUARD_CHECK_TEXT = '{"checkedAtIso":"2026-12-01T10:00:00.000Z","durationMs":1,"exitCode":null,"checks":[],"callPoint":"before-run","outcome":"clean","hostName":null}';

function requestOf(over: Partial<AgyLaneJobRequestInput['start']> = {}, hostName = 'lane-host-a'): AgyLaneJobRequestInput {
  return {
    hostName,
    start: {
      attemptId: 'att-1',
      worktreePath: '/pool/worktrees/att-1',
      briefPackagePath: '/pool/briefs/att-1.json',
      baseCommit: 'a'.repeat(40),
      stepLimit: 40,
      timeLimitSeconds: 3600,
      requiredCapabilities: {
        filesystemScope: 'scoped-worktree',
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        authoritativeCompletion: true,
        artifactPersistence: true,
      },
      ...over,
    },
  };
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await sleep(50);
    value = await read();
  }
  return value;
}

describe('DetachedAgyLaneJobs', () => {
  let base: string;
  let root: string;
  let executor: CommandExecutorPort;
  const pids: number[] = [];

  /** An executable stand-in for the CLI: `$7` is the job directory (argv: --state-dir <dir> conductor agy-job run --job <dir>). */
  function fakeCli(name: string, body: string): string {
    const path = join(base, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  }

  function optionsWith(cli: string, over: Partial<DetachedAgyLaneJobsOptions> = {}): DetachedAgyLaneJobsOptions {
    return {
      root,
      cliArgv: [cli, '--state-dir', join(base, 'state')],
      launcherArgv: ['env'],
      sshBin: '/usr/bin/ssh',
      sshUserConfig: join(base, 'user-ssh-config'),
      sshSystemConfig: '/etc/ssh/ssh_config',
      ...over,
    };
  }

  /** A sleeper CLI: records its stdin, then runs until killed. */
  const sleeper = (): string => fakeCli('sleeper.sh', 'cat > "$7/stdin.copy"; exec sleep 30');

  const dirOf = (id: string): string => join(root, id);
  const jobDir = (attemptId = 'att-1', revision = 0): string => dirOf(`agy-job-${attemptId}-r${revision}`);
  const pidOf = (attemptId = 'att-1'): number => Number(readFileSync(join(jobDir(attemptId), 'pid'), 'utf8').trim());
  async function started(attemptId = 'att-1'): Promise<number> {
    await until(() => existsSync(join(jobDir(attemptId), 'pid')), (ok) => ok);
    const pid = pidOf(attemptId);
    pids.push(pid);
    return pid;
  }
  const startOf = (attemptId = 'att-1', revision = 0, hostName = 'lane-host-a') => ({
    attemptId, dispatchRevision: revision, request: requestOf({ attemptId }, hostName),
  });
  const readOf = (attemptId = 'att-1', revision = 0) => readAgyLaneJob(executor, optionsWith(sleeper()), { attemptId, dispatchRevision: revision });
  const killJob = (pid: number): void => {
    process.kill(-pid, 'SIGKILL');
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agy-jobs-'));
    root = join(base, 'agy-jobs');
    executor = new LocalExecutor();
  });
  afterEach(() => {
    for (const pid of pids.splice(0)) {
      try {
        killJob(pid);
      } catch {
        continue;
      }
    }
    rmSync(base, { recursive: true, force: true });
  });

  /** A job directory as the scripts leave it, or as a test wants to find it. */
  function writeJobDir(id: string, parts: { readonly start?: number; readonly pid?: string; readonly result?: string } = {}): string {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const dir = dirOf(id);
    mkdirSync(dir, { mode: 0o700 });
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, 'meta'), `${parts.start ?? now} ${id}\n`);
    if (parts.pid !== undefined) writeFileSync(join(dir, 'pid'), `${parts.pid}\n`);
    if (parts.result !== undefined) writeFileSync(join(dir, 'result'), parts.result);
    return dir;
  }

  it('answers exists for a second start of the same id and runs one process', async () => {
    const options = optionsWith(sleeper());
    const first = await startAgyLaneJob(executor, options, startOf());
    expect(first).toMatchObject({ outcome: 'started', id: 'agy-job-att-1-r0' });
    const pid = await started();
    const second = await startAgyLaneJob(executor, options, startOf());
    expect(second).toEqual({ outcome: 'exists', id: 'agy-job-att-1-r0', directory: jobDir() });
    expect(pidOf()).toBe(pid);
    expect(readdirSync(root).filter((name) => name.startsWith('agy-job-'))).toEqual(['agy-job-att-1-r0']);
    expect(await readOf()).toEqual({ outcome: 'running' });
    expect(existsSync(join(jobDir(), 'stdin.copy'))).toBe(true);
  });

  it('answers busy while another job holds the host and makes no directory', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    const busy = await startAgyLaneJob(executor, options, startOf('att-2'));
    expect(busy).toEqual({ outcome: 'busy' });
    expect(existsSync(jobDir('att-2'))).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('agy-job-'))).toEqual(['agy-job-att-1-r0']);
  });

  it('answers busy to a concurrent start of another job and leaves one directory', async () => {
    const options = optionsWith(sleeper());
    let prepared = 0;
    let release: (() => void) | null = null;
    const barrier: CommandExecutorPort = {
      run: async (argv, runOpts) => {
        if (argv[3] !== 'fleet-agy-job-prepare') return executor.run(argv, runOpts);
        const result = await executor.run(argv, runOpts);
        prepared += 1;
        if (prepared >= 2) {
          release?.();
          release = null;
          return result;
        }
        await new Promise<void>((resolve) => { release = resolve; });
        return result;
      },
    };
    const results = await Promise.all([
      startAgyLaneJob(barrier, options, startOf('att-c1')),
      startAgyLaneJob(barrier, options, startOf('att-c2')),
    ]);
    expect(results.filter((r) => r.outcome === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'busy')).toHaveLength(1);
    const startedIndex = results.findIndex((r) => r.outcome === 'started');
    const winner = results[startedIndex];
    if (winner === undefined || winner.outcome !== 'started') throw new Error('no winning start');
    expect(readdirSync(root).filter((name) => name.startsWith('agy-job-'))).toEqual([winner.id]);
    const pidFile = join(winner.directory, 'pid');
    const pid = await until(
      () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0),
      (value) => value > 0,
    );
    pids.push(pid);
    const attemptId = startedIndex === 0 ? 'att-c1' : 'att-c2';
    expect(await readAgyLaneJob(executor, options, { attemptId, dispatchRevision: 0 })).toEqual({ outcome: 'running' });
  });

  it('frees the host when the job is killed', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const pid = await started();
    killJob(pid);
    await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
    const next = await startAgyLaneJob(executor, options, startOf('att-2'));
    expect(next).toMatchObject({ outcome: 'started' });
    await started('att-2');
  });

  it('refuses when no process scope can be made and starts nothing', async () => {
    const failingLauncher = fakeCli('no-scope.sh', 'exit 1');
    const options = optionsWith(sleeper(), { launcherArgv: [failingLauncher] });
    const refused = await startAgyLaneJob(executor, options, startOf());
    expect(refused).toEqual({ outcome: 'no-scope' });
    expect(existsSync(jobDir())).toBe(false);
    expect(await readOf()).toEqual({ outcome: 'absent' });
  });

  it('refuses to start when the ssh of the job would share a connection', async () => {
    const sharingSsh = fakeCli('ssh-shared.sh', 'echo controlmaster auto; echo controlpath /tmp/shared-%r');
    const options = optionsWith(sleeper(), { sshBin: sharingSsh });
    const refused = await startAgyLaneJob(executor, options, startOf());
    expect(refused).toEqual({ outcome: 'refused', reason: 'ssh-not-private' });
    expect(existsSync(jobDir())).toBe(false);
    expect(await readOf()).toEqual({ outcome: 'absent' });
  });

  it('finds the private ssh first in the path of the job', async () => {
    const dumper = fakeCli(
      'where-ssh.sh',
      'cat > /dev/null; command -v ssh > "$7/ssh.where"; printf "%s\\n" "$PATH" > "$7/path.dump"; exec sleep 30',
    );
    const options = optionsWith(dumper);
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const dir = jobDir();
    await until(() => existsSync(join(dir, 'ssh.where')), (ok) => ok);
    expect(readFileSync(join(dir, 'ssh.where'), 'utf8').trim()).toBe(join(dir, 'bin', 'ssh'));
    expect(readFileSync(join(dir, 'path.dump'), 'utf8').startsWith(`${dir}/bin:`)).toBe(true);
    expect(statSync(join(dir, 'bin', 'ssh')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'ssh_config')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('keeps the request out of the command line, the environment and the record', async () => {
    const dumper = fakeCli(
      'dumper.sh',
      'cat > "$7/stdin.copy"; env > "$7/env.dump"; printf "%s\\n" "$@" > "$7/argv.dump"; exec sleep 30',
    );
    const options = optionsWith(dumper);
    const start = {
      attemptId: 'att-1', dispatchRevision: 0,
      request: requestOf({ runId: SECRET }),
    };
    expect((await startAgyLaneJob(executor, options, start)).outcome).toBe('started');
    const dir = jobDir();
    await until(() => existsSync(join(dir, 'argv.dump')), (ok) => ok);
    expect(readFileSync(join(dir, 'stdin.copy'), 'utf8')).toContain('"runId":"' + SECRET + '"');
    for (const name of ['meta', 'env.dump', 'argv.dump']) {
      expect(readFileSync(join(dir, name), 'utf8')).not.toContain(SECRET);
    }
    expect(readFileSync(join(dir, 'argv.dump'), 'utf8')).toContain(`--job\n${dir}\n--digest\n`);
    expect(readdirSync(dir).filter((name) => name.startsWith('request'))).toEqual([]);
  });

  it('reads a finished job with its result', async () => {
    const finisher = fakeCli(
      'finisher.sh',
      `cat > /dev/null; printf '%s' '${RESULT_TEXT}' > "$7/result.tmp"; mv "$7/result.tmp" "$7/result"`,
    );
    const options = optionsWith(finisher);
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const read = await until(() => readOf(), (r) => r.outcome === 'finished');
    expect(read).toEqual({
      outcome: 'finished',
      result: {
        version: 1,
        endedAtIso: '2026-12-01T10:00:00.000Z',
        start: { outcome: 'refused', reason: 'seat-unavailable' },
        guardChecks: [],
      },
    });
  });

  it('reads the result of a job that ended between the two reads', async () => {
    const lateFinisher = fakeCli(
      'late-finisher.sh',
      `cat > /dev/null; while [ ! -e "$7/go" ]; do sleep 0.05; done; printf '%s' '${RESULT_TEXT}' > "$7/result.tmp"; mv "$7/result.tmp" "$7/result"`,
    );
    const options = optionsWith(lateFinisher);
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const dir = jobDir();
    const pid = await started();
    expect(await readOf()).toEqual({ outcome: 'running' });
    // The stand-in job writes its result and exits while the read is between its pid read and its second result read.
    const betweenReads: CommandExecutorPort = {
      run: async (argv, runOpts) => {
        if (argv[3] === 'fleet-agy-job-pid-read') {
          writeFileSync(join(dir, 'go'), '');
          await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
        }
        return executor.run(argv, runOpts);
      },
    };
    const read = await readAgyLaneJob(betweenReads, options, { attemptId: 'att-1', dispatchRevision: 0 });
    expect(read).toEqual({
      outcome: 'finished',
      result: {
        version: 1,
        endedAtIso: '2026-12-01T10:00:00.000Z',
        start: { outcome: 'refused', reason: 'seat-unavailable' },
        guardChecks: [],
      },
    });
  });

  it('reads a job that was killed as ended without a result', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const pid = await started();
    killJob(pid);
    await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
  });

  it('reads a malformed or oversized result as unknown', async () => {
    // The same reader reads the well-formed text as finished, so this case can only fail for its own reason.
    writeJobDir('agy-job-att-1-r0', { pid: '999999', result: RESULT_TEXT });
    expect(await readOf()).toMatchObject({ outcome: 'finished' });
    writeFileSync(join(jobDir(), 'result'), 'garbage');
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    writeFileSync(join(jobDir(), 'result'), `{"version":1,"extra":"${'x'.repeat(70000)}"}`);
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    const exactMax = RESULT_TEXT.slice(0, -1) + ' '.repeat(65_536 - RESULT_TEXT.length) + '}';
    expect(Buffer.byteLength(exactMax, 'utf8')).toBe(65_536);
    writeFileSync(join(jobDir(), 'result'), `${exactMax}\n`);
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    writeFileSync(join(jobDir(), 'result'), RESULT_TEXT + '\n'.repeat(70_000));
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    expect(await readOf()).not.toMatchObject({ outcome: 'finished' });
  });

  it.each([
    ['an unknown key', `${RESULT_TEXT.slice(0, -1)},"extra":1}`],
    ['a reserved __proto__ key', `${RESULT_TEXT.slice(0, -1)},"__proto__":{"polluted":true}}`],
    ['a reserved constructor key', `${RESULT_TEXT.slice(0, -1)},"constructor":{"polluted":true}}`],
    ['a reserved prototype key', `${RESULT_TEXT.slice(0, -1)},"prototype":{"polluted":true}}`],
    ['guard checks given as an array-like object', RESULT_TEXT.replace('"guardChecks":[]', `"guardChecks":{"0":${GUARD_CHECK_TEXT},"length":1}`)],
    ['a missing field', '{"version":1,"endedAtIso":"2026-12-01T10:00:00.000Z","guardChecks":[]}'],
    ['a field of the wrong type', '{"version":"1","endedAtIso":"2026-12-01T10:00:00.000Z","start":{"outcome":"refused","reason":"x"},"guardChecks":[]}'],
    ['a null where an object is declared', '{"version":null,"endedAtIso":"2026-12-01T10:00:00.000Z","start":{"outcome":"refused","reason":"x"},"guardChecks":[]}'],
  ])('reads a result with %s as unknown', async (_name, result) => {
    // The same reader reads the well-formed text as finished, so every case here can only fail for its own reason.
    writeJobDir('agy-job-att-1-r0', { pid: '999999', result: RESULT_TEXT });
    expect(await readOf()).toMatchObject({ outcome: 'finished' });
    writeFileSync(join(jobDir(), 'result'), result);
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('reads a job directory without a pid as running only within thirty seconds', async () => {
    const now = Math.floor(Date.now() / 1000);
    writeJobDir('agy-job-att-1-r0', { start: now - 5 });
    expect(await readOf()).toEqual({ outcome: 'running' });
    writeFileSync(join(jobDir(), 'meta'), `${now - 31} agy-job-att-1-r0\n`);
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
  });

  it('records a stop request only for a job without a result', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    const stop = await requestAgyLaneJobStop(executor, options, { attemptId: 'att-1', dispatchRevision: 0 });
    expect(stop).toEqual({ outcome: 'requested' });
    expect(existsSync(join(jobDir(), 'stop'))).toBe(true);
    const finished = fakeCli(
      'finisher.sh',
      `cat > /dev/null; printf '%s' '${RESULT_TEXT}' > "$7/result.tmp"; mv "$7/result.tmp" "$7/result"`,
    );
    const finishedOptions = optionsWith(finished);
    // Another host: the first job still holds the lock of its own host.
    expect((await startAgyLaneJob(executor, finishedOptions, startOf('att-2', 0, 'lane-host-b'))).outcome).toBe('started');
    await until(() => readAgyLaneJob(executor, finishedOptions, { attemptId: 'att-2', dispatchRevision: 0 }), (r) => r.outcome === 'finished');
    expect(await requestAgyLaneJobStop(executor, finishedOptions, { attemptId: 'att-2', dispatchRevision: 0 })).toEqual({ outcome: 'has-result' });
    expect(existsSync(join(jobDir('att-2'), 'stop'))).toBe(false);
    expect(await requestAgyLaneJobStop(executor, finishedOptions, { attemptId: 'att-9', dispatchRevision: 0 })).toEqual({ outcome: 'absent' });
  });

  it('finds the highest numbered job of one attempt only', async () => {
    for (const id of ['agy-job-att-r2', 'agy-job-att-r10', 'agy-job-att-1-r99']) writeJobDir(id);
    // A file that carries a job id is not a job directory and never answers as one.
    writeFileSync(join(root, 'agy-job-att-r20'), 'not a job directory');
    const options = optionsWith(sleeper());
    expect(await latestAgyLaneJobOf(executor, options, 'att')).toEqual({
      id: 'agy-job-att-r10',
      directory: dirOf('agy-job-att-r10'),
      dispatchRevision: 10,
    });
    expect(await latestAgyLaneJobOf(executor, options, 'att-1')).toMatchObject({ id: 'agy-job-att-1-r99', dispatchRevision: 99 });
    expect(await latestAgyLaneJobOf(executor, options, 'att-2')).toBeNull();
  });

  it('removes only finished jobs older than seven days', async () => {
    const old = writeJobDir('agy-job-old-r0', { result: RESULT_TEXT });
    const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(join(old, 'result'), past, past);
    writeJobDir('agy-job-fresh-r0', { result: RESULT_TEXT });
    const unfinished = writeJobDir('agy-job-unfinished-r0');
    utimesSync(join(unfinished, 'meta'), past, past);
    const unrelated = writeJobDir('unrelated-data', { result: RESULT_TEXT });
    utimesSync(join(unrelated, 'result'), past, past);
    const malformedId = writeJobDir('agy-job-r0', { result: RESULT_TEXT });
    utimesSync(join(malformedId, 'result'), past, past);
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(dirOf('agy-job-fresh-r0'))).toBe(true);
    expect(existsSync(unfinished)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(malformedId)).toBe(true);
    expect(existsSync(jobDir())).toBe(true);
  });

  it('removes at most fifty finished jobs in one start', async () => {
    const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (let n = 0; n < 60; n += 1) {
      const dir = writeJobDir(`agy-job-old-${n}-r0`, { result: RESULT_TEXT });
      utimesSync(join(dir, 'result'), past, past);
    }
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    expect(readdirSync(root).filter((name) => name.startsWith('agy-job-old-'))).toHaveLength(10);
  });

  it('refuses a request over 64 KiB before anything starts', async () => {
    const options = optionsWith(sleeper());
    const refused = await startAgyLaneJob(executor, options, {
      attemptId: 'att-1', dispatchRevision: 0,
      request: requestOf({ worktreePath: `/${'x'.repeat(70 * 1024)}` }),
    });
    expect(refused).toEqual({ outcome: 'refused', reason: 'request-too-large' });
    expect(existsSync(root)).toBe(false);
  });

  it.each([
    ['a host name the lock file may not spell', 'lane host a'],
    ['a host name over 64 characters', 'a'.repeat(65)],
  ])('refuses a request with %s as invalid-request without touching the host', async (_name, host) => {
    const options = optionsWith(sleeper());
    const refused = await startAgyLaneJob(executor, options, startOf('att-1', 0, host));
    expect(refused).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(existsSync(root)).toBe(false);
  });

  it.each([['zero', 0], ['beyond the ceiling', 604_801], ['a fraction', 1.5]])(
    'refuses a request whose time limit is %s seconds as invalid-request',
    async (_name, seconds) => {
      const options = optionsWith(sleeper());
      const refused = await startAgyLaneJob(executor, options, {
        attemptId: 'att-1', dispatchRevision: 0, request: requestOf({ timeLimitSeconds: seconds as never }),
      });
      expect(refused).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(existsSync(root)).toBe(false);
    },
  );

  it('refuses a request that does not decode as invalid-request', async () => {
    const options = optionsWith(sleeper());
    const bad: unknown[] = [
      { attemptId: 'att-1', dispatchRevision: 0, request: null },
      { attemptId: '../x', dispatchRevision: 0, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: -1, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: 1.5, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: 0, request: requestOf({ stepLimit: '40' as never }) },
      { attemptId: 'att-1', dispatchRevision: 0, request: requestOf({ requiredCapabilities: null as never }) },
    ];
    for (const input of bad) {
      expect(await startAgyLaneJob(executor, options, input as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    expect(existsSync(root)).toBe(false);
  });

  it('refuses options that are not usable as invalid-options', async () => {
    const badRoot = optionsWith(sleeper(), { root: 'relative/path' });
    expect(await startAgyLaneJob(executor, badRoot, startOf())).toEqual({ outcome: 'refused', reason: 'invalid-options' });
    const badCli = optionsWith(sleeper(), { cliArgv: ['node'] });
    expect(await startAgyLaneJob(executor, badCli, startOf())).toEqual({ outcome: 'refused', reason: 'invalid-options' });
    const badSsh = optionsWith(sleeper(), { sshBin: '/usr/bin/ssh; rm -rf /' });
    expect(await startAgyLaneJob(executor, badSsh, startOf())).toEqual({ outcome: 'refused', reason: 'invalid-options' });
    expect(existsSync(root)).toBe(false);
  });

  it('answers unknown when a script answer is unusable', async () => {
    const answers: CommandRunResult[] = [
      { exitCode: 1, signal: null, stdout: 'MADE /usr/bin/timeout\n', stderr: '' },
      { exitCode: null, signal: 'SIGKILL', stdout: 'MADE /usr/bin/timeout\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'GARBAGE\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'MADE not-absolute\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'MADE /usr/bin/timeout \n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'BUSY \n', stderr: '' },
      { exitCode: 0, signal: null, stdout: ' BUSY\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'BUSY\n\n', stderr: '' },
    ];
    for (const answer of answers) {
      const stub: CommandExecutorPort = { run: async () => answer };
      expect(await startAgyLaneJob(stub, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'unknown' });
    }
    writeJobDir('agy-job-att-2-r0', { result: RESULT_TEXT });
    const real = await readAgyLaneJob(executor, optionsWith(sleeper()), { attemptId: 'att-2', dispatchRevision: 0 });
    if (real.outcome !== 'finished') throw new Error(`the real read answered ${JSON.stringify(real)}`);
    const throwing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
    expect(await startAgyLaneJob(throwing, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'unknown' });
    expect(await readAgyLaneJob(throwing, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    expect(await requestAgyLaneJobStop(throwing, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    expect(await latestAgyLaneJobOf(throwing, optionsWith(sleeper()), 'att-1')).toBeNull();
  });

  it('answers unknown for a padded launch answer', async () => {
    const options = optionsWith(sleeper());
    const padded: CommandExecutorPort = {
      run: async (argv, runOpts) => {
        if (argv[3] === 'fleet-agy-job-launch') {
          return { exitCode: 0, signal: null, stdout: 'STARTED \n', stderr: '' };
        }
        return executor.run(argv, runOpts);
      },
    };
    expect(await startAgyLaneJob(padded, options, startOf())).toEqual({ outcome: 'unknown' });
  });

  it('answers unknown when a script answer is over its buffer', async () => {
    writeJobDir('agy-job-att-1-r0', { result: RESULT_TEXT });
    const real = await readOf();
    if (real.outcome !== 'finished') throw new Error(`the real read answered ${JSON.stringify(real)}`);
    const huge = 'PRESENT\n' + 'x'.repeat(200 * 1024);
    const overBuffer: CommandExecutorPort = { run: async () => ({ exitCode: 0, signal: null, stdout: huge, stderr: '' }) };
    expect(await readAgyLaneJob(overBuffer, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    const garbled: CommandExecutorPort = { run: async () => ({ exitCode: 0, signal: null, stdout: 'x'.repeat(9000), stderr: '' }) };
    expect(await readAgyLaneJob(garbled, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
  });

  it('reads unknown for a job directory it cannot trust', async () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), jobDir());
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    rmSync(jobDir());
    const dir = writeJobDir('agy-job-att-1-r0');
    chmodSync(join(dir, 'meta'), 0o000);
    expect(await readOf()).toEqual({ outcome: 'unknown' });
  });

  it('answers unknown for a selector that is not usable', async () => {
    const hostile = {};
    Object.defineProperty(hostile, 'attemptId', { get: () => { throw new Error('boom'); } });
    expect(await readAgyLaneJob(executor, optionsWith(sleeper()), hostile as never)).toEqual({ outcome: 'unknown' });
    expect(await readAgyLaneJob(executor, optionsWith(sleeper()), { attemptId: 'x y', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    expect(await readAgyLaneJob(executor, optionsWith(sleeper()), null as never)).toEqual({ outcome: 'unknown' });
    expect(await requestAgyLaneJobStop(executor, optionsWith(sleeper()), { attemptId: 'x y', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
  });

  it('runs the job in a process scope of its own where a user manager exists', async (ctx) => {
    const env: Record<string, string> = {};
    for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) {
      const value = process.env[name];
      if (typeof value === 'string') env[name] = value;
    }
    const probe = await new LocalExecutor().run([...AGY_LANE_JOB_DEFAULT_LAUNCHER, 'true'], { env, timeoutMs: 15_000 });
    if (probe.exitCode !== 0 || probe.error !== undefined || probe.signal !== null) ctx.skip();
    const options = optionsWith(sleeper(), { env, launcherArgv: undefined });
    const startedJob: AgyLaneJobStartResult = await startAgyLaneJob(executor, options, startOf());
    if (startedJob.outcome !== 'started') ctx.skip();
    const pid = await started();
    const ownCgroup = readFileSync('/proc/self/cgroup', 'utf8');
    const jobCgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    expect(jobCgroup).not.toBe(ownCgroup);
    expect(jobCgroup).toContain('.scope');
  });
});
