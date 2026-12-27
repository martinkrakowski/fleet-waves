import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutionRunnerPort, StartRunnerSessionResult, StopRunnerSessionResult } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { RunnerForAttemptResult } from '../../../application/ports/out/RunnerForAttemptPort.out-port.js';
import { PROVIDER_REFUSAL_CODES } from '../../../domain/park-causes.js';
import { SeatProbeAdapter } from '../SeatProbeAdapter.adapter.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

const HOST = 'lane-host';
const CAPABILITIES = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
  source: 'declared',
} as const;
const RECORD = {
  kind: 'opencode',
  remotePort: 4166,
  host: null,
  hostName: HOST,
  agent: null,
  model: null,
  variant: null,
} as const;
const STARTED: StartRunnerSessionResult = { outcome: 'started', sessionId: 'session' };
const TERMINATED: StopRunnerSessionResult = {
  outcome: 'terminated',
  receipt: {
    attemptId: 'attempt',
    sessionId: 'session',
    endedAtIso: '2026-12-27T00:00:00.000Z',
    authoritative: true,
    exitStatus: null,
    stoppedByRequest: true,
  },
};
const PROBE_DIRECTORY = /^\/tmp\/seat-probe\.[0-9a-f]{32}$/;

const exit = (exitCode: number | null, more: Partial<CommandRunResult> = {}): CommandRunResult => ({
  exitCode,
  signal: null,
  stdout: '',
  stderr: '',
  ...more,
});
const boom = (): never => {
  throw new Error('boom');
};
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

type CommandName = 'mkdir' | 'tee' | 'rm';
type Commands = Partial<Record<CommandName, () => CommandRunResult>>;

/** A host that answers each command by its name and records every call. */
class FakeExecutor implements CommandExecutorPort {
  readonly calls: { readonly argv: readonly string[]; readonly options?: CommandRunOptions }[] = [];

  constructor(private readonly commands: Commands) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv, options });
    return (this.commands[argv[0] as CommandName] ?? (() => exit(0)))();
  }

  argvs(name: CommandName): readonly (readonly string[])[] {
    return this.calls.map((call) => call.argv).filter((argv) => argv[0] === name);
  }

  /** The directory this side asked the host to create. */
  directory(): string {
    return this.argvs('mkdir')[0]?.at(-1) ?? 'no mkdir call';
  }
}

interface Scenario {
  readonly start?: () => StartRunnerSessionResult | Promise<StartRunnerSessionResult>;
  readonly stop?: () => StopRunnerSessionResult | Promise<StopRunnerSessionResult>;
  readonly runner?: Partial<ExecutionRunnerPort>;
  readonly commands?: Commands;
  readonly runnerForHostName?: () => RunnerForAttemptResult;
  readonly executorFor?: () => CommandExecutorPort | null;
  readonly newId?: () => string;
}

function fixture(scenario: Scenario = {}) {
  const startSession = vi.fn<ExecutionRunnerPort['startSession']>(async () => (scenario.start ?? (() => STARTED))());
  const stopSession = vi.fn<ExecutionRunnerPort['stopSession']>(async () => (scenario.stop ?? (() => TERMINATED))());
  const runner: ExecutionRunnerPort = {
    describeCapabilities: () => CAPABILITIES,
    describeRunner: () => RECORD,
    startSession,
    stopSession,
    inspectSession: boom,
    ...scenario.runner,
  };
  const executor = new FakeExecutor(scenario.commands ?? {});
  const runnerForHostName = vi.fn(scenario.runnerForHostName ?? ((): RunnerForAttemptResult => ({ ok: true, runner })));
  const executorFor = vi.fn(scenario.executorFor ?? ((): CommandExecutorPort | null => executor));
  const adapter = new SeatProbeAdapter({
    runners: { runnerForHostName },
    executorFor,
    newId: scenario.newId ?? (() => 'id1'),
  });
  return {
    startSession,
    stopSession,
    executor,
    runnerForHostName,
    executorFor,
    probe: () => adapter.probe({ host: HOST, model: 'glm-5.3', variant: 'flash', agent: 'lane-glm' }),
  };
}

/** The scenarios after which no session can be live, with the answer of each. */
const NO_SESSION_LEFT: readonly (readonly [string, Scenario, object])[] = [
  ['a confirmed stop', {}, { outcome: 'started' }],
  [
    'a start refused by the provider',
    { start: () => ({ outcome: 'runner-unavailable', reason: 'provider-auth' }) },
    { outcome: 'refused', code: 'provider-auth' },
  ],
  [
    'a start that found no runner',
    { start: () => ({ outcome: 'runner-unavailable', reason: 'no session came up' }) },
    { outcome: 'unknown' },
  ],
  ['a brief that was not written', { commands: { tee: () => exit(1) } }, { outcome: 'unknown' }],
  ['a brief write that threw', { commands: { tee: boom } }, { outcome: 'unknown' }],
  ['no attempt id', { newId: boom }, { outcome: 'unknown' }],
  ['a start request that could not be built', { runner: { describeCapabilities: boom } }, { outcome: 'unknown' }],
];

/** The scenarios after which a session may be live. */
const SESSION_MAY_BE_LIVE: readonly (readonly [string, Scenario])[] = [
  ['the start throws', { start: boom }],
  ['the start throws before it returns a promise', { runner: { startSession: boom } }],
  ['the start is unknown', { start: () => ({ outcome: 'unknown', reason: 'lost' }) }],
  ['the start is refused', { start: () => ({ outcome: 'refused', reason: 'no' }) }],
  ['the start is blocked', { start: () => ({ outcome: 'blocked', reason: 'busy' }) }],
  ['building the stop request throws', { runner: { describeRunner: boom } }],
  ['the stop throws', { stop: boom }],
  ['the stop says still running', { stop: () => ({ outcome: 'still-running', reason: 'slow' }) }],
  ['the stop is refused', { stop: () => ({ outcome: 'refused', reason: 'no' }) }],
  ['the stop is unknown', { stop: () => ({ outcome: 'unknown', reason: 'lost' }) }],
];

describe('SeatProbeAdapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers started after a confirmed stop', async () => {
    const f = fixture();
    expect(await f.probe()).toEqual({ outcome: 'started' });
    const directory = f.executor.directory();
    expect(f.runnerForHostName).toHaveBeenCalledExactlyOnceWith(HOST);
    expect(f.executorFor).toHaveBeenCalledExactlyOnceWith(HOST);
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith({
      attemptId: 'seat-probe-id1',
      worktreePath: directory,
      briefPackagePath: `${directory}/brief.md`,
      baseCommit: '0'.repeat(40),
      stepLimit: 1,
      timeLimitSeconds: 30,
      requiredCapabilities: CAPABILITIES,
      model: 'glm-5.3',
      variant: 'flash',
      agent: 'lane-glm',
    });
    expect(f.stopSession).toHaveBeenCalledExactlyOnceWith({
      attemptId: 'seat-probe-id1',
      sessionId: 'session',
      gracePeriodSeconds: 5,
      worktreePath: directory,
      runner: RECORD,
    });
  });

  it('stops with the runner record of the start when it has one', async () => {
    const runner = { ...RECORD, model: 'glm-5.3' };
    const f = fixture({ start: () => ({ ...STARTED, runner }) as StartRunnerSessionResult });
    await f.probe();
    expect(f.stopSession.mock.calls[0]?.[0].runner).toEqual(runner);
  });

  it('answers refused with the provider code of the start', async () => {
    for (const code of PROVIDER_REFUSAL_CODES) {
      const f = fixture({ start: () => ({ outcome: 'runner-unavailable', reason: code }) });
      expect(await f.probe()).toEqual({ outcome: 'refused', code });
      expect(f.stopSession).not.toHaveBeenCalled();
    }
  });

  it('answers unknown when the reason is not exactly a provider code', async () => {
    for (const start of [
      { outcome: 'runner-unavailable', reason: 'provider-auth: denied' },
      { outcome: 'runner-unavailable', reason: 'something else' },
      { outcome: 'refused', reason: 'provider-auth' },
    ] as const) {
      expect((await fixture({ start: () => start }).probe()).outcome).toBe('unknown');
    }
  });

  it('answers unknown when the stop is not confirmed', async () => {
    for (const outcome of ['still-running', 'refused', 'unknown'] as const) {
      const f = fixture({ stop: () => ({ outcome, reason: 'not ended' }) });
      expect((await f.probe()).outcome).toBe('unknown');
      expect(f.stopSession).toHaveBeenCalledTimes(1);
    }
  });

  it('starts nothing without a runner, an executor or a usable directory', async () => {
    for (const scenario of [
      { runnerForHostName: () => ({ ok: false, reason: 'no such host' }) },
      { runnerForHostName: boom },
      { executorFor: () => null },
      { executorFor: boom },
    ] as const satisfies readonly Scenario[]) {
      const f = fixture(scenario);
      expect(await f.probe()).toEqual({ outcome: 'unknown' });
      expect(f.executor.calls).toEqual([]);
      expect(f.startSession).not.toHaveBeenCalled();
    }

    const refused = fixture({ commands: { mkdir: () => exit(1) } });
    expect(await refused.probe()).toEqual({ outcome: 'unknown' });
    expect(refused.executor.calls).toHaveLength(1);
    expect(refused.startSession).not.toHaveBeenCalled();
  });

  it('answers unknown and runs nothing when no directory name can be made', async () => {
    vi.mocked(randomBytes).mockImplementationOnce(boom);
    const f = fixture();
    expect(await f.probe()).toEqual({ outcome: 'unknown' });
    expect(f.executor.calls).toEqual([]);
    expect(f.startSession).not.toHaveBeenCalled();
  });

  it('answers unknown when the runner throws', async () => {
    const start = fixture({ start: boom });
    expect((await start.probe()).outcome).toBe('unknown');
    expect(start.startSession).toHaveBeenCalledTimes(1);

    const stop = fixture({ stop: boom });
    expect((await stop.probe()).outcome).toBe('unknown');
    expect(stop.stopSession).toHaveBeenCalledTimes(1);
  });

  it('answers unknown and keeps the directory when a runner call never answers', async () => {
    vi.useFakeTimers();
    for (const scenario of [{ start: () => never<StartRunnerSessionResult>() }, { stop: () => never<StopRunnerSessionResult>() }]) {
      const f = fixture(scenario);
      const settled = vi.fn();
      const answer = f.probe().finally(settled);
      await vi.advanceTimersByTimeAsync(179_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await answer).toEqual({ outcome: 'unknown', directoryLeft: f.executor.directory() });
      expect(f.executor.argvs('rm')).toEqual([]);
    }
  });

  it('leaves no timer behind after an answer', async () => {
    vi.useFakeTimers();
    await fixture().probe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('creates a private directory under a fresh name of its own', async () => {
    const first = fixture();
    const second = fixture();
    await first.probe();
    await second.probe();
    const directory = first.executor.directory();
    expect(directory).toMatch(PROBE_DIRECTORY);
    expect(second.executor.directory()).toMatch(PROBE_DIRECTORY);
    expect(second.executor.directory()).not.toBe(directory);
    expect(first.executor.calls).toEqual([
      { argv: ['mkdir', '-m', '700', '--', directory], options: { timeoutMs: 30_000, maxBufferBytes: 4096 } },
      {
        argv: ['tee', '--', `${directory}/brief.md`],
        options: {
          timeoutMs: 30_000,
          maxBufferBytes: 4096,
          input: 'Seat probe: run one trivial session and stop it at once.\n',
        },
      },
      { argv: ['rm', '-r', '--', directory], options: { timeoutMs: 30_000, maxBufferBytes: 4096 } },
    ]);
  });

  it('uses no path from a command output', async () => {
    const other = exit(0, { stdout: '/tmp/seat-probe.AbCd1234\n' });
    const f = fixture({ commands: { mkdir: () => other, tee: () => other } });
    expect(await f.probe()).toEqual({ outcome: 'started' });
    expect(f.executor.argvs('rm')).toEqual([['rm', '-r', '--', f.executor.directory()]]);
    expect(JSON.stringify([f.executor.calls, f.startSession.mock.calls])).not.toContain('AbCd1234');
  });

  it.each(NO_SESSION_LEFT)('removes the probe directory after %s', async (_name, scenario, answer) => {
    const f = fixture(scenario);
    expect(await f.probe()).toEqual(answer);
    expect(f.executor.argvs('rm')).toEqual([['rm', '-r', '--', f.executor.directory()]]);
    expect(f.executor.calls.at(-1)?.argv[0]).toBe('rm');
  });

  it.each(SESSION_MAY_BE_LIVE)('keeps the probe directory and names it when %s', async (_name, scenario) => {
    const f = fixture(scenario);
    expect(await f.probe()).toEqual({ outcome: 'unknown', directoryLeft: f.executor.directory() });
    expect(f.executor.argvs('rm')).toEqual([]);
  });

  it('removes nothing when it did not create the directory', async () => {
    const exists = fixture({ commands: { mkdir: () => exit(1, { stderr: 'File exists' }) } });
    expect(await exists.probe()).toEqual({ outcome: 'unknown' });
    expect(exists.executor.argvs('rm')).toEqual([]);

    for (const mkdir of [
      () => exit(null, { error: 'timed out', errorCode: 'timeout' }),
      () => exit(0, { error: 'output overrun' }),
      () => exit(1, { error: 'output overrun' }),
      () => exit(255),
      boom,
    ]) {
      const f = fixture({ commands: { mkdir } });
      expect(await f.probe()).toEqual({ outcome: 'unknown', directoryLeft: f.executor.directory() });
      expect(f.executor.argvs('rm')).toEqual([]);
      expect(f.startSession).not.toHaveBeenCalled();
    }
  });

  it('names the directory in the answer when its removal is not confirmed', async () => {
    for (const rm of [() => exit(1), () => exit(null, { error: 'timed out' }), () => exit(0, { error: 'overrun' }), boom]) {
      const started = fixture({ commands: { rm } });
      expect(await started.probe()).toEqual({ outcome: 'started', directoryLeft: started.executor.directory() });

      const refused = fixture({
        commands: { rm },
        start: () => ({ outcome: 'runner-unavailable', reason: 'rate-limit' }),
      });
      expect(await refused.probe()).toEqual({
        outcome: 'refused',
        code: 'rate-limit',
        directoryLeft: refused.executor.directory(),
      });
    }
  });
});
