/**
 * `conductor agy-job run` over a real temporary job directory and a stubbed agy
 * runner: the body of one detached agy job. No host is reached: the runner is
 * a fake and the job directory is a temporary folder.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FleetInstallation } from '@fleet/installation';
import {
  AGY_LANE_JOB_TEXT_MAX_BYTES,
  LocalExecutor,
  readAgyLaneJob,
  startAgyLaneJob,
  type AgyGuardCheckRecord,
  type AttemptRunnerRecord,
  type CommandExecutorPort,
  type DetachedAgyLaneJobsOptions,
  type ExecutionRunnerPort,
  type StartRunnerSessionRequest,
  type StartRunnerSessionResult,
  type StopRunnerSessionRequest,
} from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { agyJobRunCommand } from '../conductor-agy-job.js';
import { CONDUCTOR_SUBCOMMANDS, findConductorSubcommand } from '../conductor-subcommands.js';
import type { CliIo } from '../index.js';

const ATTEMPT = 'attempt-agy-1';
const JOB_ID = 'agy-job-attempt-agy-1-r0';
const HOST = 'agy-example';
const WORKTREE = '/tmp/fleet-agy-worktrees/agy-example/attempt-agy-1';
const BRIEF = `${WORKTREE}/.lane/brief.md`;
const BASE_COMMIT = 'a'.repeat(40);

const CAPABILITIES = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
} as const;

const GUARD_CHECK: AgyGuardCheckRecord = {
  checkedAtIso: '2026-12-28T10:00:00.000Z',
  durationMs: 120,
  exitCode: 0,
  checks: [],
  callPoint: 'before-run',
  outcome: 'clean',
  hostName: HOST,
};

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The request of the job, as the launcher writes it on stdin. */
function requestText(): string {
  return JSON.stringify({
    version: 1,
    hostName: HOST,
    start: {
      attemptId: ATTEMPT,
      dispatchRevision: 0,
      worktreePath: WORKTREE,
      briefPackagePath: BRIEF,
      baseCommit: BASE_COMMIT,
      stepLimit: 40,
      timeLimitSeconds: 3600,
      requiredCapabilities: CAPABILITIES,
    },
  });
}

/** The same request with the given fields of its start replaced. */
function withStart(over: Record<string, unknown>): string {
  const parsed = JSON.parse(requestText()) as { start: Record<string, unknown> };
  return JSON.stringify({ ...parsed, start: { ...parsed.start, ...over } });
}

/** The same request without the given field of its start. */
function withoutStart(field: string): string {
  const parsed = JSON.parse(requestText()) as { start: Record<string, unknown> };
  const start = { ...parsed.start };
  delete start[field];
  return JSON.stringify({ ...parsed, start });
}

interface RunnerStub {
  readonly runner: ExecutionRunnerPort;
  readonly record: AttemptRunnerRecord;
  readonly starts: StartRunnerSessionRequest[];
  readonly stops: StopRunnerSessionRequest[];
}

/** A runner that answers what the test tells it to and records what it was asked. */
function stubRunner(
  options: {
    readonly start?: (request: StartRunnerSessionRequest) => Promise<StartRunnerSessionResult>;
    readonly hostName?: string | null;
    readonly guardChecks?: readonly AgyGuardCheckRecord[];
  } = {},
): RunnerStub {
  const starts: StartRunnerSessionRequest[] = [];
  const stops: StopRunnerSessionRequest[] = [];
  const record: AttemptRunnerRecord = {
    kind: 'agy',
    remotePort: null,
    host: null,
    hostName: options.hostName === undefined ? HOST : options.hostName,
    agent: null,
    model: 'provider/model',
    variant: null,
  };
  const runner: ExecutionRunnerPort = {
    describeCapabilities: () => ({ ...CAPABILITIES }),
    describeRunner: () => record,
    startSession: (request) => {
      starts.push(request);
      return options.start === undefined
        ? Promise.resolve({ outcome: 'started', sessionId: 'session-1' })
        : options.start(request);
    },
    stopSession: (request) => {
      stops.push(request);
      return Promise.resolve({ outcome: 'refused', reason: 'stop-requested' });
    },
    inspectSession: () =>
      Promise.resolve({
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'not-started',
        completionReceipt: null,
        artifactsCollected: false,
      }),
    takeAgyGuardChecks: () => options.guardChecks ?? [],
  };
  return { runner, record, starts, stops };
}

/** A runtime that holds the given runner and nothing else of the execution stack. */
function runtimeWith(runner?: ExecutionRunnerPort, extra: Record<string, unknown> = {}): FleetCliRuntime {
  return {
    execution: { ...(runner === undefined ? {} : { agyRunner: runner }), ...extra },
  } as unknown as FleetCliRuntime;
}

/** One local agy lane-runner host: the installation the dispatch and the job share. */
function installationWithAgy(worktreeRoot: string): FleetInstallation {
  return {
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: {
      'agy-example': {
        transport: 'local',
        worktreeRoot,
        roles: ['lane-runner'],
        runner: {
          kind: 'agy',
          agyMode: 'edit-only',
          port: 46100,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
        },
      },
    },
  };
}

describe('conductor agy-job run', () => {
  let base: string;
  let job: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agy-job-verb-'));
    job = join(base, JOB_ID);
    mkdirSync(job, { mode: 0o700 });
    chmodSync(job, 0o700);
    // The launcher records the pid of the process that becomes the parent of this one.
    writeFileSync(join(job, 'pid'), `${process.ppid}\n`);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  async function run(
    options: {
      readonly runtime?: FleetCliRuntime;
      readonly argv?: readonly string[];
      readonly stdin?: string | null;
      readonly sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    const text = options.stdin === undefined ? requestText() : options.stdin;
    const argv = options.argv ?? ['run', '--job', job, '--digest', sha(text ?? '')];
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
    const code = await agyJobRunCommand(argv, io, options.runtime ?? runtimeWith(), {}, {
      readStdin: async () => text,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
    return { code, out: out.join(''), err: err.join('') };
  }

  const resultText = (): string => readFileSync(join(job, 'result'), 'utf8');
  const resultOf = (): Record<string, unknown> => JSON.parse(resultText()) as Record<string, unknown>;

  it('runs the start of the named host and writes its outcome with the guard checks', async () => {
    const stub = stubRunner({ guardChecks: [GUARD_CHECK] });
    const { code, out } = await run({ runtime: runtimeWith(stub.runner) });

    expect(code).toBe(0);
    expect(out).toBe('started\n');
    expect(stub.starts).toEqual([
      {
        attemptId: ATTEMPT,
        dispatchRevision: 0,
        worktreePath: WORKTREE,
        briefPackagePath: BRIEF,
        baseCommit: BASE_COMMIT,
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: CAPABILITIES,
      },
    ]);
    expect(resultOf()).toEqual({
      version: 1,
      endedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      start: { outcome: 'started', sessionId: 'session-1' },
      guardChecks: [GUARD_CHECK],
    });
    // The reader of the job refuses a result that carries a line break.
    expect(resultText()).not.toContain('\n');
    expect(statSync(join(job, 'result')).mode & 0o777).toBe(0o600);
    expect(readdirSync(job).sort()).toEqual(['pid', 'result']);
  });

  it('runs nothing when the request does not match the digest', async () => {
    const stub = stubRunner();
    const { code, out } = await run({
      runtime: runtimeWith(stub.runner),
      argv: ['run', '--job', job, '--digest', sha('a different request')],
    });

    expect(code).toBe(1);
    expect(out).toBe('refused\n');
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'digest-mismatch' },
    });
  });

  it('runs nothing in a directory that is not private or already holds a result', async () => {
    const stub = stubRunner();
    chmodSync(job, 0o755);
    const open = await run({ runtime: runtimeWith(stub.runner) });
    expect(open.code).toBe(1);
    expect(open.out).toBe('');
    expect(stub.starts).toEqual([]);
    expect(existsSync(join(job, 'result'))).toBe(false);

    chmodSync(job, 0o700);
    writeFileSync(join(job, 'result'), 'the result of another job');
    const ended = await run({ runtime: runtimeWith(stub.runner) });
    expect(ended.code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultText()).toBe('the result of another job');

    rmSync(join(job, 'result'));
    const link = join(base, 'agy-job-attempt-agy-1-r1');
    symlinkSync(job, link);
    const linked = await run({ runtime: runtimeWith(stub.runner), argv: ['run', '--job', link, '--digest', sha(requestText())] });
    expect(linked.code).toBe(1);
    expect(linked.out).toBe('');
    expect(stub.starts).toEqual([]);
    expect(existsSync(join(job, 'result'))).toBe(false);
  });

  it('runs the same runner that dispatch uses', async () => {
    const runtime = createFleetCliRuntime({
      installation: installationWithAgy(join(base, 'worktrees')),
    });
    const dispatch = (runtime.execution.dispatchAttempt as unknown as {
      deps: { readonly agyRunner?: unknown };
    }).deps;
    expect(dispatch.agyRunner).toBeDefined();
    expect(runtime.execution.agyRunner).toBe(dispatch.agyRunner);
    expect(runtime.execution.agyRunner?.describeRunner?.()?.hostName).toBe('agy-example');

    // The command starts that runner and never the recorded-attempt resolver,
    // which refuses the agy kind.
    const stub = stubRunner();
    const runnerForHostName = vi.fn(() => ({ ok: false, reason: 'refused' }));
    const { code } = await run({
      runtime: runtimeWith(stub.runner, { runnerForAttempt: { runnerForHostName } }),
    });
    expect(code).toBe(0);
    expect(stub.starts).toHaveLength(1);
    expect(runnerForHostName).not.toHaveBeenCalled();
  });

  it('records runner unavailable when the host has no agy runner or another name', async () => {
    const none = await run({ runtime: runtimeWith() });
    expect(none.code).toBe(0);
    expect(none.out).toBe('runner-unavailable\n');
    expect(resultOf()).toMatchObject({
      start: { outcome: 'runner-unavailable', reason: 'no agy runner is composed' },
    });

    rmSync(join(job, 'result'));
    const other = stubRunner({ hostName: 'agy-other' });
    const named = await run({ runtime: runtimeWith(other.runner) });
    expect(named.code).toBe(0);
    expect(named.out).toBe('runner-unavailable\n');
    expect(other.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'runner-unavailable', reason: 'the agy runner is not the host of the request' },
    });
  });

  it('runs nothing when the stop came before the start', async () => {
    writeFileSync(join(job, 'stop'), '');
    const stub = stubRunner();
    const { code, out } = await run({ runtime: runtimeWith(stub.runner) });

    expect(code).toBe(0);
    expect(out).toBe('refused\n');
    expect(stub.starts).toEqual([]);
    expect(stub.stops).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'agy start was stopped before the run' },
    });
  });

  it('records a start that throws or stays unknown as blocked', async () => {
    const thrown = stubRunner({ start: () => Promise.reject(new Error('the transport failed')) });
    const first = await run({ runtime: runtimeWith(thrown.runner), });
    expect(first.code).toBe(0);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'blocked', reason: 'the agy start threw' },
    });

    rmSync(join(job, 'result'));
    const unknown = stubRunner({
      start: () => Promise.resolve({ outcome: 'unknown', reason: 'the transport failed' }),
      guardChecks: [GUARD_CHECK],
    });
    const second = await run({ runtime: runtimeWith(unknown.runner) });
    expect(second.code).toBe(0);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'blocked', reason: 'the transport failed' },
      guardChecks: [GUARD_CHECK],
    });

    rmSync(join(job, 'result'));
    const broken = { ...stubRunner().runner, startSession: () => { throw new Error('the transport failed'); } };
    const third = await run({ runtime: runtimeWith(broken) });
    expect(third.code).toBe(0);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'blocked', reason: 'the agy start threw' },
    });
  });

  it('records the start outcome when taking guard checks throws', async () => {
    const stub = stubRunner();
    const broken = {
      ...stub.runner,
      takeAgyGuardChecks: () => {
        throw new Error('the guard storage is unreadable');
      },
    };
    const { code, out } = await run({ runtime: runtimeWith(broken) });

    expect(code).toBe(0);
    expect(out).toBe('started\n');
    const result = resultOf();
    expect(result).toEqual({
      version: 1,
      endedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      start: { outcome: 'started', sessionId: 'session-1' },
      guardChecks: [{
        callPoint: 'after-run',
        outcome: 'unavailable',
        hostName: HOST,
        checkedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        durationMs: 0,
        exitCode: null,
        checks: ['not-run'],
      }],
    });
    expect(JSON.stringify(result)).not.toContain('the guard storage is unreadable');
  });

  it('records a blocked result when encoding the start outcome throws', async () => {
    const stub = stubRunner();
    const hostile = {
      ...stub.runner,
      startSession: () =>
        Promise.resolve({
          get outcome(): string {
            throw new Error('the stored result is unreadable');
          },
        } as unknown as StartRunnerSessionResult),
    };
    const { code, out } = await run({ runtime: runtimeWith(hostile) });

    expect(code).toBe(0);
    expect(out).toBe('blocked\n');
    const result = resultOf();
    expect(result).toEqual({
      version: 1,
      endedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      start: { outcome: 'blocked', reason: 'the agy start result could not be encoded' },
      guardChecks: [],
    });
    expect(JSON.stringify(result)).not.toContain('the stored result is unreadable');
  });

  it('records a blocked result for a start outcome it does not know', async () => {
    const stub = stubRunner({
      start: () => Promise.resolve({ outcome: 'enigmatic', reason: 'the runner invented it' } as unknown as StartRunnerSessionResult),
    });
    const { code, out } = await run({ runtime: runtimeWith(stub.runner) });

    expect(code).toBe(0);
    expect(out).toBe('blocked\n');
    expect(resultOf()).toEqual({
      version: 1,
      endedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      start: { outcome: 'blocked', reason: 'the agy start result could not be encoded' },
      guardChecks: [],
    });
  });

  it.each([
    ['no pid', null],
    ['the pid of another process', `${process.pid}\n`],
    ['a pid that only starts like that of its parent', `${process.ppid}0\n`],
    ['a pid line that is not finished', String(process.ppid)],
  ])('runs nothing and records nothing when the job directory holds %s', async (_name, pid) => {
    rmSync(join(job, 'pid'));
    if (pid !== null) writeFileSync(join(job, 'pid'), pid);
    const stub = stubRunner();
    // The digest is wrong too: an invocation that is not the job may not even record a refusal.
    const { code, out, err } = await run({
      runtime: runtimeWith(stub.runner),
      argv: ['run', '--job', job, '--digest', sha('a different request')],
    });

    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toBe('conductor agy-job run: the job was not launched as this process\n');
    expect(stub.starts).toEqual([]);
    expect(existsSync(join(job, 'result'))).toBe(false);
  });

  it('records its result beside the leftovers of a write that failed', async () => {
    for (const name of ['result.tmp', `result.tmp-${process.pid}-0123456789abcdef`]) {
      writeFileSync(join(job, name), 'half a res', { mode: 0o400 });
    }
    const stub = stubRunner();
    expect((await run({ runtime: runtimeWith(stub.runner) })).code).toBe(0);
    expect(stub.starts).toHaveLength(1);
    expect(resultOf()).toMatchObject({ start: { outcome: 'started', sessionId: 'session-1' } });
  });

  it('keeps the first result when a later completion tries to record another', async () => {
    let releaseStart: ((result: StartRunnerSessionResult) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const atStart = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const stub = stubRunner({
      start: () => {
        markStarted?.();
        return new Promise<StartRunnerSessionResult>((resolve) => {
          releaseStart = resolve;
        });
      },
    });

    const pending = run({ runtime: runtimeWith(stub.runner), sleep: async () => undefined });
    await atStart;
    writeFileSync(join(job, 'result'), 'the result recorded first');
    releaseStart?.({ outcome: 'started', sessionId: 'session-1' });
    const outcome = await pending;

    expect(outcome.code).toBe(1);
    expect(outcome.out).toBe('');
    expect(resultText()).toBe('the result recorded first');
    expect(readdirSync(job).sort()).toEqual(['pid', 'result']);
  });

  it('passes a stop request to the running start and records how it ended', async () => {
    let release: (() => void) | undefined;
    const ended = new Promise<StartRunnerSessionResult>((resolve) => {
      release = () => {
        resolve({ outcome: 'refused', reason: 'the lane was stopped' });
      };
    });
    const stub = stubRunner({ start: () => ended });
    let polls = 0;
    const sleep = async () => {
      polls += 1;
      if (polls === 1) {
        writeFileSync(join(job, 'stop'), '');
      }
      if (polls === 3) {
        release?.();
      }
      await Promise.resolve();
    };

    const { code, out } = await run({ runtime: runtimeWith(stub.runner), sleep });
    expect(code).toBe(0);
    expect(out).toBe('refused\n');
    expect(stub.stops).toEqual([
      {
        attemptId: ATTEMPT,
        sessionId: `agy-${ATTEMPT}`,
        worktreePath: WORKTREE,
        runner: stub.record,
        gracePeriodSeconds: 10,
      },
    ]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'the lane was stopped' },
    });
  });

  it('repeats the stop request while the start has not returned', async () => {
    let release: (() => void) | undefined;
    const ended = new Promise<StartRunnerSessionResult>((resolve) => {
      release = () => {
        resolve({ outcome: 'started', sessionId: 'session-1' });
      };
    });
    const stub = stubRunner({ start: () => ended });
    let polls = 0;
    const sleep = async () => {
      polls += 1;
      if (polls === 1) {
        writeFileSync(join(job, 'stop'), '');
      }
      if (polls === 7) {
        release?.();
      }
      await Promise.resolve();
    };

    const { code } = await run({ runtime: runtimeWith(stub.runner), sleep });
    expect(code).toBe(0);
    // One request when the stop file appears, one five looks later.
    expect(stub.stops).toHaveLength(2);
  });

  it('writes no store of the state directory', async () => {
    const stateDir = join(base, 'state');
    mkdirSync(stateDir);
    const runtime = createFleetCliRuntime({
      stateDir,
      runSubprocess: () => {
        throw new Error('no subprocess expected');
      },
    });

    const { code } = await run({ runtime });
    expect(code).toBe(0);
    expect(readdirSync(stateDir, { recursive: true })).toEqual([]);
    expect(existsSync(join(job, 'result'))).toBe(true);
  });

  it('prints a usage error for an unknown or repeated flag', async () => {
    const stub = stubRunner();
    const digest = sha(requestText());
    const argvs: readonly (readonly string[])[] = [
      ['run', '--job', job, '--digest', digest, '--extra', 'x'],
      ['run', '--job', job, '--job', job, '--digest', digest],
      ['run', '--job', job, '--digest', digest, '--digest', digest],
      ['run', '--job', job, '--unknown', 'x'],
      ['go', '--job', job, '--digest', digest],
      ['run', '--job', join(base, 'not-a-job-id'), '--digest', digest],
      ['run', '--job', job, '--digest', 'not-a-digest'],
      ['run', '--job', job],
    ];

    for (const argv of argvs) {
      const { code, out, err } = await run({ runtime: runtimeWith(stub.runner), argv });
      expect(code).toBe(2);
      expect(out).toBe('');
      expect(err).toContain('conductor agy-job run');
    }
    expect(stub.starts).toEqual([]);
    expect(existsSync(join(job, 'result'))).toBe(false);
  });

  it('refuses a request that names another job and never starts a lane', async () => {
    const stub = stubRunner();
    const other = await run({ runtime: runtimeWith(stub.runner), stdin: withStart({ attemptId: 'attempt-agy-2' }) });
    expect(other.code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'job-mismatch' },
    });

    rmSync(join(job, 'result'));
    const withoutRevision = await run({
      runtime: runtimeWith(stub.runner),
      stdin: withoutStart('dispatchRevision'),
    });
    expect(withoutRevision.code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'job-mismatch' },
    });
  });

  it('refuses a request over the 64 KiB bound before it parses it', async () => {
    const stub = stubRunner();
    const big = 'x'.repeat(AGY_LANE_JOB_TEXT_MAX_BYTES + 1);
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
    let bound = 0;

    const code = await agyJobRunCommand(['run', '--job', job, '--digest', sha(big)], io, runtimeWith(stub.runner), {}, {
      readStdin: async (maxBytes) => {
        bound = maxBytes;
        return big;
      },
    });

    expect(bound).toBe(65_536);
    expect(bound).toBe(AGY_LANE_JOB_TEXT_MAX_BYTES);
    expect(code).toBe(1);
    expect(out.join('')).toBe('refused\n');
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'request-too-large' },
    });
  });

  it.each([
    ['does not parse', 'not json at all'],
    ['misses a field', withoutStart('worktreePath')],
    ['holds a null', withStart({ worktreePath: null })],
    ['holds a wrong type', withStart({ stepLimit: 'forty' })],
  ])('refuses a request that %s and never starts a lane', async (_name, text) => {
    const stub = stubRunner();
    const { code } = await run({ runtime: runtimeWith(stub.runner), stdin: text });

    expect(code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'invalid-request' },
    });
  });

  it('refuses a request with an unknown key and never starts a lane', async () => {
    const stub = stubRunner();
    const text = `${requestText().slice(0, -1)},"extra":1}`;
    const { code } = await run({ runtime: runtimeWith(stub.runner), stdin: text });

    expect(code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'invalid-request' },
    });
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses a request with the reserved key %s and never starts a lane',
    async (key) => {
      const stub = stubRunner();
      const text = `${requestText().slice(0, -1)},"${key}":1}`;
      expect(Object.keys(JSON.parse(text) as object)).toContain(key);
      const { code } = await run({ runtime: runtimeWith(stub.runner), stdin: text });

      expect(code).toBe(1);
      expect(stub.starts).toEqual([]);
      expect(resultOf()).toMatchObject({
        start: { outcome: 'refused', reason: 'invalid-request' },
      });
    },
  );

  it.each([
    ['an array', '[]'],
    ['an array-like object', '{"length":1,"0":{}}'],
  ])('refuses a request that is %s and never starts a lane', async (_name, text) => {
    const stub = stubRunner();
    const { code } = await run({ runtime: runtimeWith(stub.runner), stdin: text });

    expect(code).toBe(1);
    expect(stub.starts).toEqual([]);
    expect(resultOf()).toMatchObject({
      start: { outcome: 'refused', reason: 'invalid-request' },
    });
  });

  it('is a registered conductor subcommand, in alphabetical order', async () => {
    const names = CONDUCTOR_SUBCOMMANDS.map((entry) => entry.name);
    expect(names.indexOf('agy-job')).toBe([...names].sort().indexOf('agy-job'));

    // The registered handler is this command: it gives the answer only this command has.
    rmSync(join(job, 'pid'));
    const err: string[] = [];
    const io: CliIo = { stdout: () => undefined, stderr: (t) => void err.push(t) };
    const argv = ['run', '--job', job, '--digest', sha(requestText())];
    expect(await findConductorSubcommand('agy-job')?.run(argv, io, runtimeWith(), {})).toBe(1);
    expect(err.join('')).toBe('conductor agy-job run: the job was not launched as this process\n');
  });
});

const BUILT_SUBCOMMANDS = new URL('../../dist/conductor-subcommands.js', import.meta.url);

/**
 * The CLI of a launched job: the built, registered command with a runner of the
 * test. The runner notes every start in `starts`. The process stops for good at
 * the step the file `hold` names, after it has written its own pid to
 * `at-<step>`, and goes on only when the file `go` exists or the test is over.
 */
const JOB_CLI = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [base, ...argv] = process.argv.slice(2);
const free = () => ['go', 'end'].some((name) => fs.existsSync(base + '/' + name)) || !fs.existsSync(base);
const hold = (step) => {
  if (!fs.existsSync(base + '/hold') || fs.readFileSync(base + '/hold', 'utf8') !== step) return;
  fs.writeFileSync(base + '/at.tmp', String(process.pid));
  fs.renameSync(base + '/at.tmp', base + '/at-' + step);
  while (!free()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};
const link = fs.linkSync;
fs.linkSync = (from, to) => { hold('result-written'); link(from, to); hold('result-published'); };
syncBuiltinESMExports();
const agyRunner = {
  describeRunner: () => ({ kind: 'agy', remotePort: null, host: null, hostName: '${HOST}', agent: null, model: null, variant: null }),
  startSession: async (request) => {
    fs.appendFileSync(base + '/starts', request.dispatchRevision + '\\n');
    hold('lane-started');
    return { outcome: 'started', sessionId: 'session-r' + request.dispatchRevision };
  },
};
// The modules of the CLI load in the order of its own entry.
await import('${new URL('./index.js', BUILT_SUBCOMMANDS).href}');
const { findConductorSubcommand } = await import('${BUILT_SUBCOMMANDS.href}');
hold('request-unread');
const io = { stdout: () => undefined, stderr: (text) => fs.appendFileSync(base + '/errors', text) };
process.exitCode = await findConductorSubcommand('agy-job').run(argv.slice(2), io, { execution: { agyRunner } }, {});
`;

/** The command line of a process, or nothing when it has ended. */
function commandLineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch {
    return '';
  }
}

// The claim of the job launcher reads /proc, and so do these tests.
describe.skipIf(process.platform !== 'linux')('conductor agy-job run, started by the job launcher', { timeout: 120_000 }, () => {
  let base: string;
  let options: DetachedAgyLaneJobsOptions;
  const executor: CommandExecutorPort = new LocalExecutor();

  const waitFor = <T>(probe: () => T | Promise<T>): Promise<T> => vi.waitFor(probe, { timeout: 40_000, interval: 25 });
  const jobDir = (revision: number): string => join(options.root, `agy-job-${ATTEMPT}-r${revision}`);
  const read = (revision: number) => readAgyLaneJob(executor, options, { attemptId: ATTEMPT, dispatchRevision: revision });
  const start = (revision: number, over: Partial<DetachedAgyLaneJobsOptions> = {}, through = executor) => {
    const { hostName, start: fields } = JSON.parse(withStart({ dispatchRevision: revision })) as Parameters<typeof startAgyLaneJob>[2]['request'];
    return startAgyLaneJob(through, { ...options, ...over }, {
      attemptId: ATTEMPT, dispatchRevision: revision, request: { hostName, start: fields },
    });
  };
  /** The dispatch number of every start the runner was asked for, in order. */
  const starts = (): string[] =>
    existsSync(join(base, 'starts')) ? readFileSync(join(base, 'starts'), 'utf8').trimEnd().split('\n') : [];
  const holdAt = (step: string): void => writeFileSync(join(base, 'hold'), step);
  const reached = (step: string): Promise<void> => waitFor(() => expect(existsSync(join(base, `at-${step}`))).toBe(true));
  /** The processes whose command line names the private directory of this test; it only reads. */
  const processesOfTest = (): number[] =>
    readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => commandLineOf(pid).includes(`${base}/`));
  const allEnded = (): Promise<void> => waitFor(() => expect(processesOfTest()).toEqual([]));
  const finished = (revision: number): Promise<void> => waitFor(async () => {
    expect(await read(revision)).toMatchObject({
      outcome: 'finished', result: { start: { outcome: 'started', sessionId: `session-r${revision}` } },
    });
  });

  /** Ends one process by the pid that very process recorded, and only while it still names the directory of this test. */
  function killOwn(pidFile: string): void {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 1 || !commandLineOf(pid).includes(`${base}/`)) {
      throw new Error('not a process of this test; nothing was signalled');
    }
    process.kill(pid, 'SIGKILL');
  }

  beforeEach(() => {
    if (!existsSync(fileURLToPath(BUILT_SUBCOMMANDS))) throw new Error('build output missing: run the build of this workspace first');
    base = mkdtempSync(join(tmpdir(), 'agy-job-launched-'));
    const cli = join(base, 'job-cli.mjs');
    writeFileSync(cli, JOB_CLI);
    options = {
      root: join(base, 'jobs'),
      cliArgv: [process.execPath, cli, base],
      launcherArgv: ['env'],
      sshBin: '/usr/bin/ssh',
      sshUserConfig: join(base, 'user-ssh-config'),
      sshSystemConfig: join(base, 'system-ssh-config'),
    };
  });
  afterEach(async () => {
    // Every process ends by itself once this file exists; the cleanup signals nothing.
    writeFileSync(join(base, 'end'), '');
    await allEnded();
    rmSync(base, { recursive: true, force: true });
  });

  it('runs one job for two starts at the same moment', async () => {
    // The launcher is probed after the look for an existing directory and before the directory is made:
    // both starts wait there for each other, so neither saw the directory of the other.
    const launcher = join(base, 'launcher.sh');
    writeFileSync(
      launcher,
      `#!/bin/sh\nif [ "$1" = true ]; then : > "${base}/ready-$$"\n`
        + `until [ "$(ls "${base}" | grep -c '^ready-')" -ge 2 ] || [ -e "${base}/end" ]; do sleep 0.02; done; exit 0; fi\nexec "$@"\n`,
      { mode: 0o700 },
    );
    const answers = await Promise.all([start(0, { launcherArgv: [launcher] }), start(0, { launcherArgv: [launcher] })]);

    expect(answers.map((answer) => answer.outcome).sort()).toEqual(['exists', 'started']);
    await finished(0);
    await allEnded();
    expect(starts()).toEqual(['0']);
    expect(existsSync(join(base, 'errors'))).toBe(false);
  });

  it('runs nothing for an invocation beside the launched one', async () => {
    holdAt('lane-started');
    expect((await start(0)).outcome).toBe('started');
    await reached('lane-started');
    const text = withStart({ dispatchRevision: 0 });
    const beside = await executor.run(
      [...options.cliArgv, 'conductor', 'agy-job', 'run', '--job', jobDir(0), '--digest', sha(text)],
      { input: text, timeoutMs: 20_000 },
    );

    expect(beside.exitCode).toBe(1);
    expect(readFileSync(join(base, 'errors'), 'utf8')).toBe('conductor agy-job run: the job was not launched as this process\n');
    expect(starts()).toEqual(['0']);
    expect(await read(0)).toEqual({ outcome: 'running' });
    writeFileSync(join(base, 'go'), '');
    await finished(0);
  });

  it('recovers with the next dispatch when a start dies after it made the directory', async () => {
    const dying: CommandExecutorPort = {
      run: (argv, runOptions) =>
        argv[3] === 'fleet-agy-job-launch' ? Promise.reject(new Error('the starting process is gone')) : executor.run(argv, runOptions),
    };
    expect(await start(0, {}, dying)).toEqual({ outcome: 'unknown' });
    expect(existsSync(jobDir(0))).toBe(true);
    expect((await start(0)).outcome).toBe('exists');
    expect((await start(1)).outcome).toBe('started');
    await finished(1);
    expect(starts()).toEqual(['1']);
  });

  it.each([
    ['before it read its request', 'request-unread', []],
    ['while its lane start was running', 'lane-started', ['0']],
    ['after it wrote its result and before it published it', 'result-written', ['0']],
  ])('recovers with the next dispatch, and never two live jobs, when a job is killed %s', async (_name, step, before) => {
    holdAt(step);
    expect((await start(0)).outcome).toBe('started');
    await reached(step);
    // Alive: the same dispatch exists, the next one finds the host taken.
    expect((await start(0)).outcome).toBe('exists');
    expect(await start(1)).toEqual({ outcome: 'busy' });

    killOwn(join(base, `at-${step}`));
    await allEnded();
    // A process that is just ending shows no arguments any more, and the job reads as running for that moment.
    await waitFor(async () => expect(await read(0)).toEqual({ outcome: 'ended-without-result' }));
    rmSync(join(base, 'hold'));

    // Dead: its directory is never run again, and what it left there does not hold up the next dispatch.
    expect((await start(0)).outcome).toBe('exists');
    expect(starts()).toEqual(before);
    expect((await start(1)).outcome).toBe('started');
    await finished(1);
    expect(starts()).toEqual([...before, '1']);
  });

  it('keeps the published result when the job is killed right after', async () => {
    holdAt('result-published');
    expect((await start(0)).outcome).toBe('started');
    await reached('result-published');
    killOwn(join(base, 'at-result-published'));
    await allEnded();

    await finished(0);
    expect((await start(0)).outcome).toBe('exists');
    expect(starts()).toEqual(['0']);
  });

  it('keeps the host taken while the job outlives its killed wall-clock guard', async () => {
    holdAt('lane-started');
    expect((await start(0)).outcome).toBe('started');
    await reached('lane-started');
    killOwn(join(jobDir(0), 'pid'));
    await waitFor(async () => expect(await read(0)).toEqual({ outcome: 'ended-without-result' }));

    // The job itself still runs, so a retry starts no second one.
    expect(await start(1)).toEqual({ outcome: 'busy' });
    writeFileSync(join(base, 'go'), '');
    await finished(0);
    await allEnded();
    expect((await start(1)).outcome).toBe('started');
    await finished(1);
    expect(starts()).toEqual(['0', '1']);
  });
});
