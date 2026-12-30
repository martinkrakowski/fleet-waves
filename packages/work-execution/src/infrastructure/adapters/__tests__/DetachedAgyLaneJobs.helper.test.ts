// The detached agy lane job store against a real local shell.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { encodeAgyLaneJobRequest, parseAgyLaneJobId, type AgyLaneJobRequestInput } from '../../../domain/agy-lane-job.js';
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
import { withProcessTable, type ShownProcess } from './process-table-fake.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const SEVEN_DAYS_PLUS = 8 * 24 * 60 * 60 * 1000;
const SECRET = 'TOKEN-LIKE-REQUEST-BODY-0123456789';
/** A result text the domain codec accepts; the fixed instant is valid and never checked for freshness. */
const RESULT_TEXT = '{"version":1,"endedAtIso":"2026-12-01T10:00:00.000Z","start":{"outcome":"refused","reason":"seat-unavailable"},"guardChecks":[]}';
/** What a read answers for that text. */
const FINISHED = {
  outcome: 'finished',
  result: { version: 1, endedAtIso: '2026-12-01T10:00:00.000Z', start: { outcome: 'refused', reason: 'seat-unavailable' }, guardChecks: [] },
};
/** The same result as valid text of exactly `bytes` bytes on one line, so only its size can make it unreadable. */
const resultOfBytes = (bytes: number): string => `${RESULT_TEXT.slice(0, -1)}${' '.repeat(bytes - RESULT_TEXT.length)}}`;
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

/** The command line of a process, or nothing when it has ended. */
function commandLineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

describe('DetachedAgyLaneJobs', { timeout: 30_000 }, () => {
  let base: string;
  let root: string;
  let executor: CommandExecutorPort;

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
      sshSystemConfig: join(base, 'system-ssh-config'),
      ...over,
    };
  }

  /** Shell text that waits until `file` exists; it also ends by itself when the test is over, so nothing has to stop it. */
  const waitFor = (file: string): string =>
    `while [ ! -e "${file}" ] && [ ! -e "${base}/end" ] && [ -d "${base}" ]; do /usr/bin/sleep 0.05; done`;
  /** Shell text that keeps a stand-in alive until the test is over. */
  const untilEnd = (): string => waitFor(join(base, 'end'));

  /** A sleeper CLI: records its own pid and its stdin, then runs until the test is over or it is killed. */
  const sleeper = (): string => fakeCli('sleeper.sh', `echo $$ > "$7/cli.pid"; cat > "$7/stdin.copy"; ${untilEnd()}`);

  /** A CLI that waits for `gate`, when one is given, then writes its result and ends. */
  const finisher = (gate = ''): string => fakeCli(
    'finisher.sh',
    `cat > /dev/null; ${gate}\nprintf '%s' '${RESULT_TEXT}' > "$7/result.tmp"; mv "$7/result.tmp" "$7/result"`,
  );

  const dirOf = (id: string): string => join(root, id);
  const jobDir = (attemptId = 'att-1', revision = 0): string => dirOf(`agy-job-${attemptId}-r${revision}`);
  const pidOf = (attemptId = 'att-1'): number => Number(readFileSync(join(jobDir(attemptId), 'pid'), 'utf8').trim());
  async function started(attemptId = 'att-1'): Promise<number> {
    await until(() => existsSync(join(jobDir(attemptId), 'pid')), (ok) => ok);
    return pidOf(attemptId);
  }
  const startOf = (attemptId = 'att-1', revision = 0, hostName = 'lane-host-a') => ({
    attemptId, dispatchRevision: revision, request: requestOf({ attemptId }, hostName),
  });
  const readOf = (attemptId = 'att-1', revision = 0) => readAgyLaneJob(executor, optionsWith(sleeper()), { attemptId, dispatchRevision: revision });

  /**
   * The only place of this file that sends a signal. The target is one process, by a pid that very process
   * wrote about itself, and only while its command line still names the private directory of this test;
   * anything else throws and signals nothing.
   */
  function signalOwn(pidFile: string, signal: NodeJS.Signals): void {
    const text = readFileSync(pidFile, 'utf8').trim();
    const pid = /^[1-9]\d{0,8}$/.test(text) ? Number(text) : 0;
    if (pid <= 1 || !commandLineOf(pid).includes(`${base}/`)) throw new Error('not a process of this test; nothing was signalled');
    process.kill(pid, signal);
  }

  /** Kills the CLI stand-in of a job, and waits until the whole job is gone. */
  async function killJob(attemptId = 'att-1'): Promise<void> {
    const pidFile = join(jobDir(attemptId), 'cli.pid');
    await until(() => existsSync(join(jobDir(attemptId), 'stdin.copy')), (ok) => ok);
    signalOwn(pidFile, 'SIGKILL');
    expect(await until(processesOfTest, (live) => live.length === 0)).toEqual([]);
  }

  /** Runs the launch script unchanged, after its process has recorded its own pid. */
  const recordingLaunch = (pidFile: string): CommandExecutorPort => ({
    run: (argv, runOpts) => executor.run(
      argv[3] === 'fleet-agy-job-launch' ? ['sh', '-c', 'echo $$ > "$1"; shift; exec "$@"', 'record', pidFile, ...argv] : argv,
      runOpts,
    ),
  });

  /** The processes whose command line names the private directory of this test; it only reads. */
  const processesOfTest = (): number[] =>
    readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number)
      .filter((pid) => commandLineOf(pid).includes(`${base}/`));

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agy-jobs-'));
    root = join(base, 'agy-jobs');
    executor = new LocalExecutor();
  });
  afterEach(async () => {
    // Every stand-in ends by itself once this file exists; the cleanup signals nothing.
    writeFileSync(join(base, 'end'), '');
    const left = await until(processesOfTest, (live) => live.length === 0);
    rmSync(base, { recursive: true, force: true });
    expect(left).toEqual([]);
  });

  /**
   * A `PATH` of its own for the start scripts: the tools they need, each a link to the real one, except the
   * ones a test replaces with a script body or leaves out (`null`). The wait between two looks for a sign of
   * life takes no time here, so the bound is reached without waiting for it.
   */
  function toolsWith(replaced: Readonly<Record<string, string | null>>): Record<string, string> {
    const bin = join(base, 'tools');
    mkdirSync(bin);
    const bodies: Readonly<Record<string, string | null>> = { sleep: 'exit 0', ...replaced };
    for (const name of ['basename', 'cat', 'chmod', 'date', 'env', 'find', 'mkdir', 'mv', 'rm', 'setsid', 'sh', 'sleep', 'stat']) {
      const body = bodies[name];
      if (body === undefined) symlinkSync(`/usr/bin/${name}`, join(bin, name));
      else if (body !== null) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    }
    return { PATH: bin };
  }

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

  /** Dates the result of a job directory before the limit of the cleanup. */
  function makeOld(dir: string): string {
    const past = new Date(Date.now() - SEVEN_DAYS_PLUS);
    utimesSync(join(dir, 'result'), past, past);
    return dir;
  }

  /** Dates the start of a job past the bound within which it has to come up. */
  const ageStart = (): void =>
    writeFileSync(join(jobDir(), 'meta'), `${Math.floor(Date.now() / 1000) - 31} agy-job-att-1-r0\n`);

  /** Runs `before` in place of, or ahead of, the named script; every other command runs unchanged. */
  const beforeScript = (name: string, before: () => Promise<void> | void): CommandExecutorPort => ({
    run: async (argv, runOpts) => {
      if (argv[3] === name) await before();
      return executor.run(argv, runOpts);
    },
  });

  /** Runs every command unchanged and notes what it answered. */
  const recording = (answers: CommandRunResult[]): CommandExecutorPort => ({
    run: async (argv, runOpts) => {
      const answer = await executor.run(argv, runOpts);
      answers.push(answer);
      return answer;
    },
  });

  it('signals no process that is not of this test', () => {
    const pidFile = join(base, 'foreign.pid');
    // This process does not name the directory of the test, 1 is never allowed, and the rest are no pids.
    for (const text of [String(process.pid), '1', '0', '-1', '', 'x']) {
      writeFileSync(pidFile, text);
      expect(() => signalOwn(pidFile, 'SIGCONT')).toThrow('nothing was signalled');
    }
  });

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
    expect(await until(() => existsSync(join(jobDir(), 'stdin.copy')), (ok) => ok)).toBe(true);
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
    let waiting = 0;
    // Both directories are made before either start goes on to its launch.
    const barrier = beforeScript('fleet-agy-job-launch', async () => {
      waiting += 1;
      await until(() => waiting, (count) => count === 2);
    });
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
    const attemptId = startedIndex === 0 ? 'att-c1' : 'att-c2';
    expect(await readAgyLaneJob(executor, options, { attemptId, dispatchRevision: 0 })).toEqual({ outcome: 'running' });
  });

  it.each([
    ['setsid is missing', { setsid: null }, 'exec "$@"'],
    ['setsid fails', { setsid: 'exit 1' }, 'exec "$@"'],
    ['the launcher fails for the job', {}, 'exit 1'],
  ])('answers unknown and keeps the directory when %s', async (_name, replaced, launch) => {
    const launcher = fakeCli('launcher.sh', `[ "$1" = true ] && exit 0\n${launch}`);
    const options = optionsWith(sleeper(), { launcherArgv: [launcher], env: toolsWith(replaced) });
    expect(await startAgyLaneJob(executor, options, startOf())).toEqual({ outcome: 'unknown' });
    expect(existsSync(join(jobDir(), 'pid'))).toBe(false);
    expect(await readOf()).toEqual({ outcome: 'running' });
    ageStart();
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
    // Nothing came up, so nothing holds the host.
    expect((await startAgyLaneJob(executor, optionsWith(sleeper()), startOf('att-2'))).outcome).toBe('started');
  });

  it.each([
    ['runs a launch that is slow to come up within the bound', () => undefined, FINISHED],
    ['runs nothing for a launch that comes up after the bound', ageStart, { outcome: 'ended-without-result' }],
  ])('answers unknown and later %s', async (_name, meanwhile, expected) => {
    const go = join(base, 'go');
    const slow = fakeCli('slow-launcher.sh', `[ "$1" = true ] && exit 0\n${waitFor(go)}\nexec "$@"`);
    const options = optionsWith(finisher(), { launcherArgv: [slow], env: toolsWith({}) });
    expect(await startAgyLaneJob(executor, options, startOf())).toEqual({ outcome: 'unknown' });
    expect(await readOf()).toEqual({ outcome: 'running' });
    // The launch still holds the host while it comes up.
    expect(await startAgyLaneJob(executor, optionsWith(sleeper()), startOf('att-2'))).toEqual({ outcome: 'busy' });
    meanwhile();
    writeFileSync(go, '');
    await started();
    expect(await until(processesOfTest, (live) => live.length === 0)).toEqual([]);
    expect(await readOf()).toEqual(expected);
  });

  it('reads a directory whose start stopped before the launch as ended once the bound has passed', async () => {
    const down = beforeScript('fleet-agy-job-launch', () => { throw new Error('down'); });
    expect(await startAgyLaneJob(down, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'unknown' });
    expect(await readOf()).toEqual({ outcome: 'running' });
    ageStart();
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
  });

  it('launches nothing once the bound for coming up has passed', async () => {
    const launched = join(base, 'launched');
    const launcher = fakeCli('launcher.sh', `[ "$1" = true ] && exit 0\n: > "${launched}"\nexec "$@"`);
    const late = beforeScript('fleet-agy-job-launch', ageStart);
    const refused = await startAgyLaneJob(late, optionsWith(sleeper(), { launcherArgv: [launcher] }), startOf());
    expect(refused).toEqual({ outcome: 'refused', reason: 'host-not-ready' });
    expect(existsSync(launched)).toBe(false);
    expect(existsSync(jobDir())).toBe(false);
  });

  it.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)('leaves nothing when a %s arrives just before the launch', async (signal) => {
    const [pidFile, reached, go, launched] = ['script.pid', 'reached', 'go', 'launched'].map((name) => join(base, name));
    const launcher = fakeCli('launcher.sh', `[ "$1" = true ] && exit 0\n: > "${launched}"\nexec "$@"`);
    // The last step before the launch puts the request in place; the start script waits for it while the signal is sent.
    const mv = `/usr/bin/mv "$@"\ncase "$*" in *request.tmp*) : > "${reached}"; ${waitFor(go)};; esac`;
    const options = optionsWith(sleeper(), { launcherArgv: [launcher], env: toolsWith({ mv }) });
    const start = startAgyLaneJob(recordingLaunch(pidFile), options, startOf());
    expect(await until(() => existsSync(reached), (ok) => ok)).toBe(true);
    signalOwn(pidFile, signal);
    writeFileSync(go, '');
    expect(await start).toEqual({ outcome: 'unknown' });
    expect(existsSync(jobDir())).toBe(false);
    expect(existsSync(launched)).toBe(false);
    expect((await startAgyLaneJob(executor, optionsWith(sleeper()), startOf())).outcome).toBe('started');
  });

  it.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)('keeps the directory of the live job when a %s arrives just after the launch', async (signal) => {
    const [pidFile, reached, go] = ['script.pid', 'reached', 'go'].map((name) => join(base, name));
    // The launch comes up only after the signal, and the start script waits in its first pause until then.
    const launcher = fakeCli('launcher.sh', `[ "$1" = true ] && exit 0\n${waitFor(go)}\nexec "$@"`);
    const sleep = `: > "${reached}"; ${waitFor(go)}`;
    const options = optionsWith(sleeper(), { launcherArgv: [launcher], env: toolsWith({ sleep }) });
    const start = startAgyLaneJob(recordingLaunch(pidFile), options, startOf());
    expect(await until(() => existsSync(reached), (ok) => ok)).toBe(true);
    signalOwn(pidFile, signal);
    writeFileSync(go, '');
    expect(await start).toEqual({ outcome: 'unknown' });
    await until(() => existsSync(join(jobDir(), 'cli.pid')), (ok) => ok);
    expect(await readOf()).toEqual({ outcome: 'running' });
    expect(await until(() => readFileSync(join(jobDir(), 'stdin.copy'), 'utf8'), (text) => text !== '')).toContain('"attemptId":"att-1"');
  });

  it('refuses and leaves no directory when the lock of the host cannot be opened', async () => {
    mkdirSync(join(root, 'host-lane-host-a.lock'), { recursive: true });
    chmodSync(root, 0o700);
    expect(await startAgyLaneJob(executor, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'refused', reason: 'host-not-ready' });
    expect(existsSync(jobDir())).toBe(false);
  });

  it('frees the host when the job is killed', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await killJob();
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
    const shared = { exitCode: 0, signal: null, stdout: 'controlmaster auto\ncontrolpath /tmp/shared-%r\n', stderr: '' };
    const sharing: CommandExecutorPort = {
      run: async (argv, runOpts) => (argv[0] === join(jobDir(), 'bin', 'ssh') ? shared : executor.run(argv, runOpts)),
    };
    const refused = await startAgyLaneJob(sharing, optionsWith(sleeper()), startOf());
    expect(refused).toEqual({ outcome: 'refused', reason: 'ssh-not-private' });
    expect(existsSync(jobDir())).toBe(false);
    expect(await readOf()).toEqual({ outcome: 'absent' });
  });

  it('finds the private ssh first in the path of the job', async () => {
    const dumper = fakeCli(
      'where-ssh.sh',
      `cat > /dev/null; printf "%s\\n" "$PATH" > "$7/path.dump"; command -v ssh > "$7/ssh.where"; ${untilEnd()}`,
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
      `cat > "$7/stdin.copy"; env > "$7/env.dump"; printf "%s\\n" "$@" > "$7/argv.tmp"; mv "$7/argv.tmp" "$7/argv.dump"; ${untilEnd()}`,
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
    const options = optionsWith(finisher());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    expect(await until(() => readOf(), (read) => read.outcome === 'finished')).toEqual(FINISHED);
  });

  it('reads the result of a job that ended between the two reads', async () => {
    const options = optionsWith(finisher(waitFor('$7/go')));
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    const dir = jobDir();
    const pid = await started();
    expect(await readOf()).toEqual({ outcome: 'running' });
    // The stand-in job writes its result and exits while the read is between its pid read and its second result read.
    const betweenReads = beforeScript('fleet-agy-job-pid-read', async () => {
      writeFileSync(join(dir, 'go'), '');
      await until(() => existsSync(`/proc/${pid}`), (alive) => !alive);
    });
    expect(await readAgyLaneJob(betweenReads, options, { attemptId: 'att-1', dispatchRevision: 0 })).toEqual(FINISHED);
  });

  it('reads a job that was killed as ended without a result', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await killJob();
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
  });

  /** Runs every command unchanged and keeps the wall kill the launch hands to the wrapper. */
  const wallKills = (kills: (string | undefined)[]): CommandExecutorPort => ({
    run: (argv, runOpts) => {
      if (argv[3] === 'fleet-agy-job-launch') kills.push(argv[argv.indexOf('fleet-agy-job') + 2]);
      return executor.run(argv, runOpts);
    },
  });
  const limited = (timeLimitSeconds: number, hardLimitSeconds?: unknown) => ({
    ...startOf(), request: requestOf({ timeLimitSeconds }),
    ...(hardLimitSeconds === undefined ? {} : { hardLimitSeconds: hardLimitSeconds as number }),
  });

  it.each([['its own hard limit', 600], ['the default one', undefined]])(
    'reads the result of a job that outlives the time limit of its lane, with %s', async (_name, hard) => {
      // The stand-in ends only once `go` is there, and that is written after the lane's one second has passed.
      const options = optionsWith(finisher(`echo $$ > "$7/cli.pid"; ${waitFor('$7/go')}`));
      expect((await startAgyLaneJob(executor, options, limited(1, hard))).outcome).toBe('started');
      const cliPid = join(jobDir(), 'cli.pid');
      await until(() => existsSync(cliPid) && readFileSync(cliPid, 'utf8').endsWith('\n'), (ok) => ok);
      const seenAt = Date.now();
      await until(() => Date.now() - seenAt, (ms) => ms > 1500);
      expect(await readOf()).toEqual({ outcome: 'running' });
      writeFileSync(join(jobDir(), 'go'), '');
      expect(await until(() => readOf(), (read) => read.outcome !== 'running')).toEqual(FINISHED);
    },
  );

  it('kills a job at its hard limit and frees the host', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, limited(1, 2))).outcome).toBe('started');
    // Nothing else ends the stand-in: its own end is only written by the cleanup.
    expect(await until(processesOfTest, (live) => live.length === 0, 20_000)).toEqual([]);
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
    expect((await startAgyLaneJob(executor, options, startOf('att-2'))).outcome).toBe('started');
  });

  it.each([
    ['the time limit plus ten minutes when none is named', 3600, undefined, '4200'],
    ['the named one', 3600, 3601, '3601'],
    ['the highest one', 604_800, 605_400, '605400'],
  ])('hands the wrapper %s as the wall kill', async (_name, lane, hard, expected) => {
    const kills: (string | undefined)[] = [];
    expect((await startAgyLaneJob(wallKills(kills), optionsWith(finisher()), limited(lane, hard))).outcome).toBe('started');
    expect(kills).toEqual([expected]);
  });

  it('keeps the hard limit out of the staged request', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, limited(3600, 4000))).outcome).toBe('started');
    const copy = join(jobDir(), 'stdin.copy');
    const text = await until(() => (existsSync(copy) ? readFileSync(copy, 'utf8') : ''), (seen) => seen.endsWith('}'));
    expect(text).toBe(encodeAgyLaneJobRequest(requestOf()));
  });

  it.each([
    ['zero', 0], ['negative', -1], ['a fraction', 3600.5], ['not a number', Number.NaN], ['endless', Number.POSITIVE_INFINITY],
    ['a text', '4200'], ['null', null], ['below the time limit', 3599], ['equal to the time limit', 3600], ['over the highest', 605_401],
  ])('refuses a hard limit that is %s before anything runs or is made', async (_name, hard) => {
    const answers: CommandRunResult[] = [];
    expect(await startAgyLaneJob(recording(answers), optionsWith(sleeper()), limited(3600, hard)))
      .toEqual({ outcome: 'refused', reason: 'invalid-request' });
    // The one command that ran only looks whether the job is there already.
    expect(answers.map((answer) => answer.stdout)).toEqual(['NONE\n']);
    expect(existsSync(root)).toBe(false);
  });

  it('reads a malformed or oversized result as unknown', async () => {
    // The same reader reads the well-formed text as finished, so this case can only fail for its own reason.
    writeJobDir('agy-job-att-1-r0', { pid: '999999', result: RESULT_TEXT });
    expect(await readOf()).toMatchObject({ outcome: 'finished' });
    writeFileSync(join(jobDir(), 'result'), 'garbage');
    expect(await readOf()).toEqual({ outcome: 'unknown' });
    // Valid text at the bound reads as finished; the same text one byte longer, or padded with newlines, is refused for its size.
    writeFileSync(join(jobDir(), 'result'), resultOfBytes(65_536));
    expect(await readOf()).toEqual(FINISHED);
    for (const text of [resultOfBytes(65_537), RESULT_TEXT + '\n'.repeat(70_000)]) {
      writeFileSync(join(jobDir(), 'result'), text);
      const answers: CommandRunResult[] = [];
      expect(await readAgyLaneJob(recording(answers), optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
      expect(answers.map((answer) => answer.stdout)).toEqual(['OVERSIZE\n']);
    }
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
    ageStart();
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
  });

  it.each<[string, (dir: string) => ShownProcess, string]>([
    ['shows no arguments yet', () => ({ args: [], state: 'R' }), 'running'],
    ['names the job directory', (dir) => ({ args: ['timeout', dir], state: 'S' }), 'running'],
    ['has ended but is not collected', () => ({ args: [], state: 'Z' }), 'ended-without-result'],
    ['belongs to another program', () => ({ args: ['sleep', '60'], state: 'S' }), 'ended-without-result'],
    ['cannot be read', () => ({ args: null, state: 'S' }), 'ended-without-result'],
  ])('within thirty seconds of its start, a job whose process %s reads as that says', async (_name, shown, outcome) => {
    const dir = writeJobDir('agy-job-att-1-r0', { pid: '4242' });
    const table = withProcessTable(executor, base, 4242, shown(dir));
    expect(await readAgyLaneJob(table, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome });
  });

  it('a job whose process still shows no arguments after thirty seconds has ended without a result', async () => {
    writeJobDir('agy-job-att-1-r0', { pid: '4242' });
    ageStart();
    const table = withProcessTable(executor, base, 4242, { args: [], state: 'R' });
    expect(await readAgyLaneJob(table, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'ended-without-result' });
  });

  it('treats a grep error on a non-empty command line as ended instead of starting', async () => {
    writeJobDir('agy-job-att-1-r0', { pid: '4242' });
    const bin = join(base, 'grep-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'grep'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
    const table = withProcessTable(executor, base, 4242, { args: ['sleep', '60'], state: 'S' });
    const options = optionsWith(sleeper(), { env: { PATH: `${bin}:/usr/bin:/bin` } });
    expect(await readAgyLaneJob(table, options, { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'ended-without-result' });
    const noArgs = withProcessTable(executor, base, 4242, { args: [], state: 'R' });
    expect(await readAgyLaneJob(noArgs, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'running' });
  });

  it('records a stop request only for a job without a result', async () => {
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    const stop = await requestAgyLaneJobStop(executor, options, { attemptId: 'att-1', dispatchRevision: 0 });
    expect(stop).toEqual({ outcome: 'requested' });
    expect(existsSync(join(jobDir(), 'stop'))).toBe(true);
    const finishedOptions = optionsWith(finisher());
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
      outcome: 'found',
      job: { id: 'agy-job-att-r10', directory: dirOf('agy-job-att-r10'), dispatchRevision: 10 },
    });
    expect(await latestAgyLaneJobOf(executor, options, 'att-1')).toMatchObject({ outcome: 'found', job: { dispatchRevision: 99 } });
    expect(await latestAgyLaneJobOf(executor, options, 'att-2')).toEqual({ outcome: 'absent' });
    expect(await latestAgyLaneJobOf(executor, optionsWith(sleeper(), { root: join(base, 'none') }), 'att')).toEqual({ outcome: 'absent' });
  });

  it('answers about the jobs of one attempt in one short line however many others there are', async () => {
    for (let n = 0; n < 400; n += 1) writeJobDir(`agy-job-${'x'.repeat(120)}-${n}-r0`);
    for (const id of ['agy-job-att-r3', 'agy-job-att-r1-r7']) writeJobDir(id);
    const answers: CommandRunResult[] = [];
    expect(await latestAgyLaneJobOf(recording(answers), optionsWith(sleeper()), 'att')).toMatchObject({ outcome: 'found', job: { id: 'agy-job-att-r3' } });
    expect(answers.map((answer) => answer.stdout)).toEqual(['LATEST 3\n']);
  });

  it('answers unknown, never absent, when the jobs cannot be listed or the answer is unusable', async () => {
    writeJobDir('agy-job-att-r1');
    chmodSync(root, 0o300);
    expect(await latestAgyLaneJobOf(executor, optionsWith(sleeper()), 'att')).toEqual({ outcome: 'unknown' });
    chmodSync(root, 0o700);
    for (const [exitCode, stdout] of [[1, 'NONE\n'], [0, ''], [0, 'LATEST 01\n'], [0, 'LATEST 9007199254740992\n'], [0, `${'agy-job-att-r1\n'.repeat(9000)}`]] as const) {
      const stub: CommandExecutorPort = { run: async () => ({ exitCode, signal: null, stdout, stderr: '' }) };
      expect(await latestAgyLaneJobOf(stub, optionsWith(sleeper()), 'att')).toEqual({ outcome: 'unknown' });
    }
  });

  it('answers unknown to a read, a stop and a search under a root that others may open', async () => {
    const dir = writeJobDir('agy-job-att-1-r0', { result: RESULT_TEXT });
    rmSync(join(dir, 'result'));
    const job = { attemptId: 'att-1', dispatchRevision: 0 };
    const options = optionsWith(sleeper());
    chmodSync(root, 0o755);
    expect(await readAgyLaneJob(executor, options, job)).toEqual({ outcome: 'unknown' });
    expect(await requestAgyLaneJobStop(executor, options, job)).toEqual({ outcome: 'unknown' });
    expect(await latestAgyLaneJobOf(executor, options, 'att-1')).toEqual({ outcome: 'unknown' });
    expect(existsSync(join(dir, 'stop'))).toBe(false);
  });

  it('answers exists for a job that is there even when the rest of the start is refused', async () => {
    writeJobDir('agy-job-att-1-r0');
    const exists = { outcome: 'exists', id: 'agy-job-att-1-r0', directory: jobDir() };
    const options = optionsWith(sleeper());
    expect(await startAgyLaneJob(executor, options, { ...startOf(), request: null as never })).toEqual(exists);
    expect(await startAgyLaneJob(executor, options, startOf('att-1', 0, 'lane host a'))).toEqual(exists);
    expect(await startAgyLaneJob(executor, { ...options, cliArgv: ['node'] }, startOf())).toEqual(exists);
    const down: CommandExecutorPort = { run: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: '' }) };
    expect(await startAgyLaneJob(down, { ...options, cliArgv: ['node'] }, startOf())).toEqual({ outcome: 'unknown' });
  });

  it('removes only finished jobs older than seven days', async () => {
    const old = makeOld(writeJobDir('agy-job-old-r0', { result: RESULT_TEXT }));
    writeJobDir('agy-job-fresh-r0', { result: RESULT_TEXT });
    const past = new Date(Date.now() - SEVEN_DAYS_PLUS);
    const unfinished = writeJobDir('agy-job-unfinished-r0');
    utimesSync(join(unfinished, 'meta'), past, past);
    const options = optionsWith(sleeper());
    expect((await startAgyLaneJob(executor, options, startOf())).outcome).toBe('started');
    await started();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(dirOf('agy-job-fresh-r0'))).toBe(true);
    expect(existsSync(unfinished)).toBe(true);
    expect(existsSync(jobDir())).toBe(true);
  });

  it('removes an old finished directory exactly when its name parses as a job id', async () => {
    const names = [
      'agy-job-att-r0', 'agy-job-att-r9007199254740991', 'agy-job-a-r1-r2', `agy-job-${'a'.repeat(128)}-r1`,
      'agy-job-att-r9007199254740992', 'agy-job-att-r9999999999999999', 'agy-job-att-r10000000000000000',
      'agy-job-att-r01', 'agy-job-att-r', 'agy-job-att-r1x', 'agy-job-att', 'agy-job-r0', 'agy-job--r0',
      'agy-job-.att-r0', 'agy-job-a t-r0', 'agy-job-é-r0', 'agy-job-att-r1\n', `agy-job-${'a'.repeat(129)}-r1`, 'other-att-r0', 'unrelated-data',
    ];
    for (const name of names) makeOld(writeJobDir(name, { result: RESULT_TEXT }));
    expect((await startAgyLaneJob(executor, optionsWith(sleeper()), startOf('new'))).outcome).toBe('started');
    const kept = names.filter((name) => existsSync(dirOf(name)));
    expect(kept).toEqual(names.filter((name) => parseAgyLaneJobId(name) === null));
    expect(kept).toHaveLength(16);
  });

  it('never removes a link or a directory whose result is not a regular file', async () => {
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    writeFileSync(join(target, 'result'), RESULT_TEXT);
    makeOld(target);
    const linkedResult = writeJobDir('agy-job-linked-result-r0');
    symlinkSync(join(target, 'result'), join(linkedResult, 'result'));
    const directoryResult = writeJobDir('agy-job-directory-result-r0');
    mkdirSync(join(directoryResult, 'result'));
    makeOld(directoryResult);
    symlinkSync(target, dirOf('agy-job-linked-r0'));
    expect((await startAgyLaneJob(executor, optionsWith(sleeper()), startOf())).outcome).toBe('started');
    expect(readdirSync(root).filter((name) => name.startsWith('agy-job-')).sort()).toEqual([
      'agy-job-att-1-r0', 'agy-job-directory-result-r0', 'agy-job-linked-r0', 'agy-job-linked-result-r0',
    ]);
    expect(readFileSync(join(target, 'result'), 'utf8')).toBe(RESULT_TEXT);
  });

  it('removes at most fifty finished jobs in one start', async () => {
    for (let n = 0; n < 60; n += 1) makeOld(writeJobDir(`agy-job-old-${n}-r0`, { result: RESULT_TEXT }));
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

  it('refuses a request that does not decode, or names an unusable host or time limit, as invalid-request', async () => {
    const options = optionsWith(sleeper());
    const bad: unknown[] = [
      { attemptId: 'att-1', dispatchRevision: 0, request: null },
      { attemptId: '../x', dispatchRevision: 0, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: -1, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: 1.5, request: requestOf() },
      { attemptId: 'att-1', dispatchRevision: 0, request: requestOf({ stepLimit: '40' as never }) },
      { attemptId: 'att-1', dispatchRevision: 0, request: requestOf({ requiredCapabilities: null as never }) },
      ...['lane host a', 'a'.repeat(65)].map((host) => startOf('att-1', 0, host)),
      ...[0, 604_801, 1.5].map((seconds) => ({ ...startOf(), request: requestOf({ timeLimitSeconds: seconds }) })),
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
    // Only the two system paths of the client, even when the other file exists and runs.
    for (const sshBin of ['/usr/bin/ssh; rm -rf /', fakeCli('ssh', 'exec /usr/bin/ssh "$@"'), '/usr/bin/../bin/ssh', '/usr/bin/env']) {
      expect(await startAgyLaneJob(executor, optionsWith(sleeper(), { sshBin }), startOf())).toEqual({ outcome: 'refused', reason: 'invalid-options' });
    }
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
      expect(await readAgyLaneJob(stub, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    }
    writeJobDir('agy-job-att-2-r0', { result: RESULT_TEXT });
    const real = await readAgyLaneJob(executor, optionsWith(sleeper()), { attemptId: 'att-2', dispatchRevision: 0 });
    if (real.outcome !== 'finished') throw new Error(`the real read answered ${JSON.stringify(real)}`);
    const throwing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
    expect(await startAgyLaneJob(throwing, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'unknown' });
    expect(await readAgyLaneJob(throwing, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    expect(await requestAgyLaneJobStop(throwing, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 })).toEqual({ outcome: 'unknown' });
    expect(await latestAgyLaneJobOf(throwing, optionsWith(sleeper()), 'att-1')).toEqual({ outcome: 'unknown' });
  });

  it('answers unknown for a padded launch answer', async () => {
    const options = optionsWith(sleeper());
    const padded: CommandExecutorPort = {
      run: async (argv, runOpts) => {
        const answer = await executor.run(argv, runOpts);
        return argv[3] === 'fleet-agy-job-launch' ? { ...answer, stdout: answer.stdout.replace('\n', ' \n') } : answer;
      },
    };
    expect(await startAgyLaneJob(padded, options, startOf())).toEqual({ outcome: 'unknown' });
  });

  it('accepts only /usr/bin/timeout or /bin/timeout from the prepare answer', async () => {
    const runWith = (made: string) => {
      const executed: string[] = [];
      const timeouts: string[] = [];
      const stub: CommandExecutorPort = {
        run: async (argv) => {
          const script = argv[3];
          executed.push(script ?? '');
          if (script === 'fleet-agy-job-prepare') return { exitCode: 0, signal: null, stdout: `MADE ${made}\n`, stderr: '' };
          if (argv[0] === join(jobDir(), 'bin', 'ssh')) return { exitCode: 0, signal: null, stdout: 'controlmaster false\n', stderr: '' };
          if (script === 'fleet-agy-job-launch') {
            timeouts.push(argv[argv.indexOf('fleet-agy-job') + 3] ?? '');
            return { exitCode: 0, signal: null, stdout: 'STARTED\n', stderr: '' };
          }
          return { exitCode: 1, signal: null, stdout: '', stderr: '' };
        },
      };
      return { stub, executed, timeouts };
    };
    for (const made of ['/usr/local/bin/timeout', '/bin/sh', '/usr/bin/../bin/timeout']) {
      const { stub, executed } = runWith(made);
      expect(await startAgyLaneJob(stub, optionsWith(sleeper()), startOf())).toEqual({ outcome: 'unknown' });
      expect(executed).toEqual(['fleet-agy-job-prepare']);
    }
    for (const made of ['/usr/bin/timeout', '/bin/timeout']) {
      const { stub, timeouts } = runWith(made);
      expect(await startAgyLaneJob(stub, optionsWith(sleeper()), startOf())).toEqual({
        outcome: 'started', id: 'agy-job-att-1-r0', directory: jobDir(),
      });
      expect(timeouts).toEqual([made]);
    }
  });

  it('answers unknown when a script answer is over its buffer', async () => {
    writeJobDir('agy-job-att-1-r0', { result: RESULT_TEXT });
    const answer = join(base, 'answer');
    const answers: CommandRunResult[] = [];
    const answering: CommandExecutorPort = { run: (_argv, runOpts) => recording(answers).run(['cat', answer], runOpts) };
    const readAnswer = () => readAgyLaneJob(answering, optionsWith(sleeper()), { attemptId: 'att-1', dispatchRevision: 0 });
    // The same valid answer, first within the buffer and then only longer.
    writeFileSync(answer, `PRESENT\n${resultOfBytes(65_536)}`);
    expect(await readAnswer()).toEqual(FINISHED);
    writeFileSync(answer, `PRESENT\n${resultOfBytes(200 * 1024)}`);
    expect(await readAnswer()).toEqual({ outcome: 'unknown' });
    expect(answers.map((given) => given.errorCode)).toEqual([undefined, 'max-buffer']);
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

  it('reads unknown when meta does not name the job directory', async () => {
    const dir = writeJobDir('agy-job-att-1-r0');
    const now = Math.floor(Date.now() / 1000);
    for (const meta of [`${now} wrong-job\n`, `${now}\n`, `${now} agy-job-att-1-r0 extra\n`, 'wrong-job\n', `${now} agy-job-att-1-r0`]) {
      writeFileSync(join(dir, 'meta'), meta);
      expect(await readOf()).toEqual({ outcome: 'unknown' });
    }
    writeFileSync(join(dir, 'meta'), `${now} agy-job-att-1-r0\n`);
    expect(await readOf()).toEqual({ outcome: 'running' });
  });

  it('reads unknown when meta carries trailing data', async () => {
    const dir = writeJobDir('agy-job-att-1-r0');
    const now = Math.floor(Date.now() / 1000);
    // Trailing data is refused whether its own line ends at the newline or at the end of the file.
    for (const meta of [
      `${now} agy-job-att-1-r0\nextra\n`,
      `${now} agy-job-att-1-r0\nextra`,
      `${now} agy-job-att-1-r0\n `,
      `${now} agy-job-att-1-r0\n\n`,
      `${now} agy-job-att-1-r0 \n`,
      ` ${now} agy-job-att-1-r0\n`,
      `${now}  agy-job-att-1-r0\n`,
      `${now} agy-job-att-1-r0\n${'x'.repeat(300)}`,
    ]) {
      writeFileSync(join(dir, 'meta'), meta);
      expect(await readOf()).toEqual({ outcome: 'unknown' });
    }
    // The same meta without trailing data is the one line the start writes, and it reads as running.
    writeFileSync(join(dir, 'meta'), `${now} agy-job-att-1-r0\n`);
    expect(await readOf()).toEqual({ outcome: 'running' });
  });

  it('uses the job directory modification time for the start grace when meta is missing', async () => {
    const dir = writeJobDir('agy-job-att-1-r0');
    rmSync(join(dir, 'meta'));
    expect(await readOf()).toEqual({ outcome: 'running' });
    const past = new Date(Date.now() - 31_000);
    utimesSync(dir, past, past);
    expect(await readOf()).toEqual({ outcome: 'ended-without-result' });
    const target = join(base, 'meta-target');
    writeFileSync(target, `${Math.floor(Date.now() / 1000)} agy-job-att-1-r0\n`);
    symlinkSync(target, join(dir, 'meta'));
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
    // A runner that did not pass the address of the user manager on still has one: that is no reason to skip.
    const runtime = `/run/user/${String(process.getuid?.())}`;
    if (env.XDG_RUNTIME_DIR === undefined && existsSync(`${runtime}/bus`)) env.XDG_RUNTIME_DIR = runtime;
    const probe = await new LocalExecutor().run([...AGY_LANE_JOB_DEFAULT_LAUNCHER, 'true'], { env, timeoutMs: 15_000 });
    if (probe.exitCode !== 0 || probe.error !== undefined || probe.signal !== null) {
      // The default reporter shows a skipped test only as a number, so the reason also goes to the log.
      const reason = `the service manager of the user starts no process scope here: ${(probe.stderr || probe.error || 'no message').trim().slice(0, 200)}`;
      process.stderr.write(`SKIP ${ctx.task.name}: ${reason}\n`);
      ctx.skip(reason);
    }
    const options = optionsWith(sleeper(), { env, launcherArgv: undefined });
    const startedJob: AgyLaneJobStartResult = await startAgyLaneJob(executor, options, startOf());
    expect(startedJob).toMatchObject({ outcome: 'started', id: 'agy-job-att-1-r0' });
    const pid = await started();
    const ownCgroup = readFileSync('/proc/self/cgroup', 'utf8');
    const jobCgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    expect(jobCgroup).not.toBe(ownCgroup);
    expect(jobCgroup).toContain('.scope');
  });
});
