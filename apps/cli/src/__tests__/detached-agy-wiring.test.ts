/**
 * The composition of agy lanes as jobs: when the runners are wrapped, and what
 * a job gets. The jobs run in a real local shell with a stand-in for the CLI
 * and `env` as the launcher; no lane host and no service manager is reached.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AgyRunnerAdapter,
  AgyWorktreeRunnerAdapter,
  DetachedAgyRunner,
  LocalExecutor,
  agyLaneJobId,
  type AttemptRunnerRecord,
  type CommandExecutorPort,
  type ExecutionRunnerPort,
  type StartRunnerSessionRequest,
} from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGY_JOB_ENV_NAMES, agyJobEnvironmentOf, withAgyLaneJobs, type AgyLaneJobsInput } from '../composition/agy-lane-jobs.js';
import { composeExecutionHosts } from '../composition/work-execution-hosts.js';

/** What the composition of a test uses in place of this build's CLI, `systemd-run` and the local executor. */
const seams = vi.hoisted(() => ({ current: {} as Partial<AgyLaneJobsInput> }));

vi.mock('../composition/agy-lane-jobs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composition/agy-lane-jobs.js')>();
  const withSeams: typeof actual.withAgyLaneJobs = (wrap, input) =>
    actual.withAgyLaneJobs(wrap, { ...input, ...seams.current });
  return { ...actual, withAgyLaneJobs: withSeams };
});

const ATTEMPT = 'att-1';
const JOB_ID = 'agy-job-att-1-r0';
const WORKTREE = '/srv/agy/worktrees/att-1';
const RESULT_TEXT =
  '{"version":1,"endedAtIso":"2026-12-28T10:00:00.000Z","start":{"outcome":"started","sessionId":"lane-1"},"guardChecks":[]}';
const REQUEST: StartRunnerSessionRequest = {
  attemptId: ATTEMPT,
  dispatchRevision: 0,
  worktreePath: WORKTREE,
  briefPackagePath: `${WORKTREE}/.lane/brief.md`,
  baseCommit: '0'.repeat(40),
  stepLimit: 10,
  timeLimitSeconds: 2700,
  requiredCapabilities: {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  },
  model: 'model-a',
};
const RECORDED: AttemptRunnerRecord = {
  kind: 'agy',
  remotePort: null,
  host: 'agy-ssh',
  hostName: 'agy-lanes',
  agent: null,
  model: null,
  variant: null,
};
const SESSION = { attemptId: ATTEMPT, sessionId: JOB_ID, worktreePath: WORKTREE };
const ON = { FLEET_DETACHED_AGY_LANES: '1' };

let base: string;
let stateDir: string;
let jobsRoot: string;

interface ComposeOptions {
  readonly stateDir?: string | undefined;
  readonly env?: Record<string, string>;
  readonly guard?: Record<string, unknown> | null;
  readonly homed?: boolean;
}

/** The runner of dispatch and the runner of the recorded attempts, composed as one process does it. */
function compose(options: ComposeOptions = {}): { dispatch: ExecutionRunnerPort; recorded: ExecutionRunnerPort } {
  const guard = options.guard === undefined
    ? { sshAlias: 'guard-ssh', command: '/opt/guard --check-hashes', settleSeconds: 20 }
    : options.guard;
  const hosts = {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/lanes',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 46_000 },
    },
    'agy-lanes': {
      transport: 'ssh',
      sshAlias: 'agy-ssh',
      worktreeRoot: '/srv/agy/worktrees',
      roles: ['lane-runner'],
      runner: {
        kind: 'agy',
        ...(guard === null ? {} : { guard }),
        ...(options.homed === true ? { worktreeHost: 'lane-host' } : {}),
      },
    },
  };
  const refusing: CommandExecutorPort = { run: () => Promise.reject(new Error('no host is reached by this test')) };
  const composed = composeExecutionHosts({
    stateDir: 'stateDir' in options ? options.stateDir : stateDir,
    options: { installation: { hosts }, env: { PATH: process.env.PATH, HOME: base, ...options.env } } as never,
    installationModel: { hosts } as never,
    agyHost: { name: 'agy-lanes', mode: 'edit-only', sshAlias: 'agy-ssh' },
    roleExecutors: { worktree: refusing, orchestrator: refusing, verifier: refusing } as never,
    reviewLocatorRef: { locator: undefined },
    runnerProfile: undefined as never,
    executorForHostName: () => ({ ok: true, executor: refusing }),
    runGhSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    ghBinaryCandidates: [],
    forgeRead: {} as never,
    forgeActionOverrides: () => ({}),
    readGitHeadOverSsh: async () => '',
    readGitHeadLocally: async () => '',
    readGitHead: async () => '',
    headRouteForExecutor: () => ({ route: 'local' }),
    runGitCommand: async () => '',
  });
  const recorded = composed.runnerForAttempt.runnerForAttempt({ runner: RECORDED });
  if (composed.agyRunner === undefined || !recorded.ok) throw new Error('the agy runners were not composed');
  return { dispatch: composed.agyRunner, recorded: recorded.runner };
}

const innerOf = (runner: ExecutionRunnerPort): unknown =>
  (runner as unknown as { options: { inner: unknown } }).options.inner;

/** Lets the stand-in write its result. */
const letJobEnd = (): void => writeFileSync(join(base, 'go'), '');
const jobFile = (name: string): string => readFileSync(join(jobsRoot, JOB_ID, name), 'utf8');

/** Waits until the runner says that the job has ended, and answers that status. */
const endedStatus = (runner: ExecutionRunnerPort) =>
  vi.waitFor(async () => {
    const status = await runner.inspectSession(SESSION);
    expect(status.workerCommand).toBe('ended');
    return status;
  }, { timeout: 20_000, interval: 50 });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agy-lanes-as-jobs-'));
  stateDir = join(base, 'state');
  jobsRoot = join(stateDir, 'agy-jobs');
  mkdirSync(stateDir, { mode: 0o700 });
  // The stand-in keeps what it got, waits for the test, writes a result and ends. `$7` is the job directory.
  const cli = join(base, 'cli.sh');
  writeFileSync(cli, `#!/bin/sh
cat > "$7/stdin.copy"
env > "$7/env.copy"
while [ ! -e "${base}/go" ] && [ ! -e "$7/stop" ] && [ -d "${base}" ]; do /usr/bin/sleep 0.05; done
printf '%s' '${RESULT_TEXT}' > "$7/result.tmp" && mv "$7/result.tmp" "$7/result"
`, { mode: 0o700 });
  seams.current = { cliArgv: [cli], launcherArgv: ['env'] };
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  letJobEnd();
  const jobs = existsSync(jobsRoot) ? readdirSync(jobsRoot).filter((name) => existsSync(join(jobsRoot, name, 'pid'))) : [];
  await vi.waitFor(() => {
    for (const name of jobs) expect(existsSync(join(jobsRoot, name, 'result'))).toBe(true);
  }, { timeout: 20_000, interval: 25 });
  rmSync(base, { recursive: true, force: true });
});

describe('when agy lanes run as jobs', () => {
  it('builds the same runners as before for every value of the switch but 1 when no job folder exists', () => {
    for (const value of [undefined, '', '0', 'true', 'yes', '01', ' 1', '1 ', '1\n', '11']) {
      const { dispatch, recorded } = compose({ env: value === undefined ? {} : { FLEET_DETACHED_AGY_LANES: value } });
      expect(dispatch).toBeInstanceOf(AgyRunnerAdapter);
      expect(recorded).toBeInstanceOf(AgyRunnerAdapter);
    }
    const on = compose({ env: ON });
    expect(on.dispatch).toBeInstanceOf(DetachedAgyRunner);
    expect(on.recorded).toBeInstanceOf(DetachedAgyRunner);
    expect(existsSync(jobsRoot)).toBe(false);
  });

  it('opens no job directory while composing', () => {
    mkdirSync(join(jobsRoot, JOB_ID), { recursive: true, mode: 0o700 });
    const run = vi.fn<CommandExecutorPort['run']>();
    seams.current = { ...seams.current, executor: { run } };
    for (const env of [{}, ON]) {
      expect(compose({ env }).dispatch).toBeInstanceOf(DetachedAgyRunner);
    }
    expect(run).not.toHaveBeenCalled();
    expect(readdirSync(join(jobsRoot, JOB_ID))).toEqual([]);
  });

  it('counts a job folder that cannot be checked as present', () => {
    const inner = {} as ExecutionRunnerPort;
    const hosts = { 'agy-lanes': { runner: { kind: 'agy', guard: { sshAlias: 'g', command: '/g --check-hashes' } } } } as never;
    const wrapIn = (dir: string) =>
      withAgyLaneJobs(() => inner, { hosts, stateDir: dir, env: {}, resolveAttempt: () => null })('agy-lanes', undefined);
    const notADirectory = join(base, 'file');
    writeFileSync(notADirectory, '');
    expect(wrapIn(notADirectory)).toBeInstanceOf(DetachedAgyRunner);
    expect(wrapIn(stateDir)).toBe(inner);
  });

  it('starts in the foreground with the switch off also when a job folder exists', async () => {
    mkdirSync(jobsRoot, { mode: 0o700 });
    const foreground = vi.spyOn(AgyRunnerAdapter.prototype, 'startSession')
      .mockResolvedValue({ outcome: 'started', sessionId: 'foreground' });
    const { dispatch } = compose();
    expect(dispatch).toBeInstanceOf(DetachedAgyRunner);
    expect(await dispatch.startSession(REQUEST)).toEqual({ outcome: 'started', sessionId: 'foreground' });
    expect(foreground).toHaveBeenCalledTimes(1);
    expect(readdirSync(jobsRoot)).toEqual([]);
  });

  it('starts in the foreground without a durable state directory', async () => {
    const foreground = vi.spyOn(AgyRunnerAdapter.prototype, 'startSession')
      .mockResolvedValue({ outcome: 'started', sessionId: 'foreground' });
    const { dispatch, recorded } = compose({ stateDir: undefined, env: ON });
    expect(recorded).toBeInstanceOf(AgyRunnerAdapter);
    expect(await dispatch.startSession(REQUEST)).toEqual({ outcome: 'started', sessionId: 'foreground' });
    expect(foreground).toHaveBeenCalledTimes(1);
  });

  it('keeps the inner runner when the state directory is empty or whitespace', async () => {
    const foreground = vi.spyOn(AgyRunnerAdapter.prototype, 'startSession')
      .mockResolvedValue({ outcome: 'started', sessionId: 'foreground' });
    for (const value of ['', '   ', '\t\n']) {
      const { dispatch, recorded } = compose({ stateDir: value, env: ON });
      expect(dispatch).toBeInstanceOf(AgyRunnerAdapter);
      expect(recorded).toBeInstanceOf(AgyRunnerAdapter);
      expect(dispatch).not.toBeInstanceOf(DetachedAgyRunner);
      expect(recorded).not.toBeInstanceOf(DetachedAgyRunner);
      expect(await dispatch.startSession(REQUEST)).toEqual({ outcome: 'started', sessionId: 'foreground' });
    }
    expect(foreground).toHaveBeenCalledTimes(3);
  });

  it('leaves a host without a guard as it was', () => {
    const { dispatch, recorded } = compose({ env: ON, guard: null });
    expect(dispatch).toBeInstanceOf(AgyRunnerAdapter);
    expect(recorded).toBeInstanceOf(AgyRunnerAdapter);
  });

  it('puts the job around the runner that works on a copy of the worktree', () => {
    const { dispatch, recorded } = compose({ env: ON, homed: true });
    for (const runner of [dispatch, recorded]) {
      expect(runner).toBeInstanceOf(DetachedAgyRunner);
      expect(innerOf(runner)).toBeInstanceOf(AgyWorktreeRunnerAdapter);
    }
  });

  it('gives a stop the settle time, one guard check and the copy allowance to end', async () => {
    const answers: Record<string, string> = {
      'fleet-agy-job-stop': 'REQUESTED\n',
      'fleet-agy-job-result-read': 'NORESULT\n',
      'fleet-agy-job-pid-read': 'NOW 1000\nSTART 900\nPID alive\n',
    };
    seams.current = {
      ...seams.current,
      executor: { run: async (argv) => ({ exitCode: 0, signal: null, stdout: answers[argv[3] ?? ''] ?? '', stderr: '' }) },
    };
    vi.useFakeTimers();
    for (const [guard, seconds] of [
      [undefined, 210],
      [{ sshAlias: 'guard-ssh', command: '/opt/guard --check-hashes' }, 190],
    ] as const) {
      const { dispatch } = compose({ env: ON, ...(guard === undefined ? {} : { guard }) });
      let answer: unknown;
      void dispatch.stopSession({ ...SESSION, gracePeriodSeconds: 10 }).then((stopped) => {
        answer = stopped;
      });
      await vi.advanceTimersByTimeAsync((seconds - 1) * 1000);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1000);
      expect(answer).toMatchObject({ outcome: 'still-running' });
    }
  });

  it('runs the CLI of this build in a process scope of its own by default', async () => {
    const answers: Record<string, string> = {
      'fleet-agy-job-prepare': 'MADE /usr/bin/timeout\n',
      'fleet-agy-job-launch': 'STARTED\n',
    };
    const run = vi.fn<CommandExecutorPort['run']>(async (argv) => ({
      exitCode: 0,
      signal: null,
      stdout: argv[1] === '-G' ? 'controlmaster false\n' : (answers[argv[3] ?? ''] ?? ''),
      stderr: '',
    }));
    seams.current = { executor: { run } };
    expect(await compose({ env: ON }).dispatch.startSession(REQUEST)).toEqual({ outcome: 'started', sessionId: JOB_ID });
    const launch = run.mock.calls.map(([argv]) => argv).find((argv) => argv[3] === 'fleet-agy-job-launch');
    expect(launch?.slice(6, 8)).toEqual(['systemd-run', '--user']);
    expect(launch).toContain('--scope');
    const cli = fileURLToPath(new URL('../bin.js', import.meta.url));
    expect(launch?.slice(-11, -4)).toEqual([process.execPath, cli, '--state-dir', stateDir, 'conductor', 'agy-job', 'run']);
  });

  it('passes each listed name that is set, and no other', () => {
    const listed = Object.fromEntries(AGY_JOB_ENV_NAMES.map((name) => {
      if (name === 'FLEET_CONFIG_ROOT') return [name, '/srv/fleet-config'];
      if (name === 'AGY_BIN') return [name, '/usr/local/bin/agy'];
      return [name, `value of ${name}`];
    }));
    expect(agyJobEnvironmentOf({ ...listed, ...ON, EXAMPLE_API_KEY: 'x' })).toEqual(listed);
    expect(agyJobEnvironmentOf({ PATH: '/bin', HOME: undefined })).toEqual({ PATH: '/bin' });
    expect(AGY_JOB_ENV_NAMES).not.toContain('FLEET_DETACHED_AGY_LANES');
  });

  it('drops an unusable config root or agy binary instead of forwarding it', () => {
    expect(agyJobEnvironmentOf({ FLEET_CONFIG_ROOT: 'relative/root', AGY_BIN: 'agy' })).toEqual({ AGY_BIN: 'agy' });
    expect(agyJobEnvironmentOf({ FLEET_CONFIG_ROOT: '/srv/../root', AGY_BIN: '../agy' })).toEqual({});
    expect(agyJobEnvironmentOf({ FLEET_CONFIG_ROOT: '/srv/\u0000root', AGY_BIN: '/usr/bin/agy\n' })).toEqual({});
    expect(agyJobEnvironmentOf({ FLEET_CONFIG_ROOT: '/srv/fleet-config', AGY_BIN: '/usr/local/bin/agy' })).toEqual({
      FLEET_CONFIG_ROOT: '/srv/fleet-config', AGY_BIN: '/usr/local/bin/agy',
    });
  });

  it('copies FLEET_CONFIG_ROOT and AGY_BIN into the job environment and omits them when unset', () => {
    expect(agyJobEnvironmentOf({
      FLEET_CONFIG_ROOT: '/srv/fleet-config',
      AGY_BIN: '/usr/local/bin/agy',
      EXAMPLE_API_KEY: 'x',
      FLEET_DETACHED_AGY_LANES: '1',
    })).toEqual({ FLEET_CONFIG_ROOT: '/srv/fleet-config', AGY_BIN: '/usr/local/bin/agy' });
    expect(agyJobEnvironmentOf({ FLEET_CONFIG_ROOT: '', AGY_BIN: '' })).toEqual({ FLEET_CONFIG_ROOT: '', AGY_BIN: '' });
    expect(agyJobEnvironmentOf({ PATH: '/bin' })).toEqual({ PATH: '/bin' });
    expect(agyJobEnvironmentOf({})).toEqual({});
  });
});

// The job launcher reads /proc.
describe.skipIf(process.platform !== 'linux')('an agy lane as a job in a real shell', { timeout: 60_000 }, () => {
  it('returns from a start before the job has ended when the switch is on', async () => {
    const foreground = vi.spyOn(AgyRunnerAdapter.prototype, 'startSession');
    const { dispatch } = compose({ env: ON });
    expect(await dispatch.startSession(REQUEST)).toEqual({ outcome: 'started', sessionId: JOB_ID });
    expect(existsSync(join(jobsRoot, JOB_ID, 'result'))).toBe(false);
    expect((await dispatch.inspectSession(SESSION)).workerCommand).toBe('active');
    letJobEnd();
    await endedStatus(dispatch);
    expect(foreground).not.toHaveBeenCalled();
  });

  it('reads a running job from a newly composed runner and later its outcome', async () => {
    await compose({ env: ON }).dispatch.startSession(REQUEST);
    const restarted = compose({ env: ON });
    for (const runner of [restarted.dispatch, restarted.recorded]) {
      expect((await runner.inspectSession(SESSION)).workerCommand).toBe('active');
    }
    letJobEnd();
    expect((await endedStatus(restarted.recorded)).settledStart?.result).toEqual({ outcome: 'started', sessionId: JOB_ID });
  });

  it('keeps reading an open job with the switch off', async () => {
    await compose({ env: ON }).dispatch.startSession(REQUEST);
    const off = compose();
    for (const runner of [off.dispatch, off.recorded]) {
      const status = await runner.inspectSession(SESSION);
      expect(status.workerCommand).toBe('active');
      expect(status.completionReceipt).toBeNull();
    }
    letJobEnd();
    expect((await endedStatus(off.recorded)).completionReceipt).toMatchObject({ sessionId: JOB_ID });
  });

  it('stops an open job through the recomposed runner with the switch off', async () => {
    await compose({ env: ON }).dispatch.startSession(REQUEST);
    const off = compose();
    for (const runner of [off.dispatch, off.recorded]) {
      expect(runner).toBeInstanceOf(DetachedAgyRunner);
    }
    const innerStop = vi.spyOn(AgyRunnerAdapter.prototype, 'stopSession');
    expect(await off.recorded.stopSession({ ...SESSION, gracePeriodSeconds: 10 })).toEqual({
      outcome: 'terminated',
      receipt: {
        attemptId: ATTEMPT,
        sessionId: JOB_ID,
        endedAtIso: '2026-12-28T10:00:00.000Z',
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      },
    });
    expect(existsSync(join(jobsRoot, JOB_ID, 'stop'))).toBe(true);
    expect(existsSync(join(jobsRoot, JOB_ID, 'result'))).toBe(true);
    expect(innerStop).not.toHaveBeenCalled();
  });

  it('gives the lane the limit of the attempt less the checks after the run, and names its own job', async () => {
    const run = vi.fn<CommandExecutorPort['run']>((argv, options) => new LocalExecutor().run(argv, options));
    seams.current = { ...seams.current, executor: { run } };
    const { dispatch } = compose({ env: ON });
    await dispatch.startSession(REQUEST);
    letJobEnd();
    await endedStatus(dispatch);
    const { hostName, start } = JSON.parse(jobFile('stdin.copy')) as {
      hostName: string;
      start: { attemptId: string; dispatchRevision: number; timeLimitSeconds: number };
    };
    expect(hostName).toBe('agy-lanes');
    expect(agyLaneJobId(start.attemptId, start.dispatchRevision)).toBe(JOB_ID);
    // 120 s for a run past its limit, 20 s to settle, 120 s for the last guard check, 60 s for the copies.
    expect(start.timeLimitSeconds).toBe(2700 - 320);
    const launch = run.mock.calls.map(([argv]) => argv).find((argv) => argv[3] === 'fleet-agy-job-launch');
    expect(launch).toContain(String(2700 + 600));
    expect(launch?.slice(-9, -7)).toEqual(['--state-dir', stateDir]);
  });

  it('passes only the listed variables to a job, never the switch', async () => {
    const { dispatch } = compose({
      env: {
        ...ON,
        EXAMPLE_API_KEY: 'not-for-a-job',
        XDG_RUNTIME_DIR: '/run/example',
        FLEET_AGY_RUN_BIN: '/opt/agy-run',
        FLEET_CONFIG_ROOT: '/srv/fleet-config',
        AGY_BIN: '/usr/local/bin/agy',
      },
    });
    await dispatch.startSession(REQUEST);
    letJobEnd();
    await endedStatus(dispatch);
    const env = new Map(jobFile('env.copy').trimEnd().split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)] as const;
    }));
    // The shells of the launcher set these by themselves.
    for (const name of ['PWD', 'OLDPWD', 'SHLVL', '_']) env.delete(name);
    expect([...env.keys()].sort()).toEqual([
      'AGY_BIN', 'FLEET_AGY_RUN_BIN', 'FLEET_CONFIG_ROOT', 'HOME', 'PATH', 'XDG_RUNTIME_DIR',
    ]);
    expect(env.get('FLEET_CONFIG_ROOT')).toBe('/srv/fleet-config');
    expect(env.get('AGY_BIN')).toBe('/usr/local/bin/agy');
    expect(env.get('XDG_RUNTIME_DIR')).toBe('/run/example');
    expect(env.get('PATH')?.startsWith(`${jobsRoot}/${JOB_ID}/bin:`)).toBe(true);
  });
});
