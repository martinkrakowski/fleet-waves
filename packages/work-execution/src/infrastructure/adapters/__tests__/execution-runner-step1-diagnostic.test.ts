import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ExecutionRunnerAdapter,
  classifyOpencodeStep1Failure,
} from '../ExecutionRunnerAdapter.adapter';

type AdapterOptions = NonNullable<
  ConstructorParameters<typeof ExecutionRunnerAdapter>[0]
>;
type StartRunnerSessionRequest = Parameters<
  ExecutionRunnerAdapter['startSession']
>[0];
type SubprocessRunner = NonNullable<AdapterOptions['runSubprocess']>;
type SubprocessResult = Awaited<ReturnType<SubprocessRunner>>;

const fullCapabilities: StartRunnerSessionRequest['requiredCapabilities'] = {
  source: 'legacy-asserted',
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

function makeStartRequest(
  overrides: Partial<StartRunnerSessionRequest> = {},
): StartRunnerSessionRequest {
  return {
    attemptId: 'att-1',
    worktreePath: '/tmp/fleet-test-worktree',
    briefPackagePath: '/tmp/fleet-test-worktree/.lane/brief.md',
    baseCommit: 'abc123',
    stepLimit: 50,
    timeLimitSeconds: 3600,
    requiredCapabilities: fullCapabilities,
    ...overrides,
  };
}

interface RecordedSubprocessCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>> | undefined;
}

function scriptedRunner(results: readonly (SubprocessResult | Error)[]): {
  readonly runner: SubprocessRunner;
  readonly calls: RecordedSubprocessCall[];
} {
  const calls: RecordedSubprocessCall[] = [];
  let cursor = 0;
  const runner: SubprocessRunner = async (command, args, env) => {
    calls.push({ command, args: [...args], env });
    const result = results[Math.min(cursor, results.length - 1)];
    cursor += 1;
    if (result instanceof Error) throw result;
    return result;
  };
  return { runner, calls };
}

const idleStatus: SubprocessResult = {
  exitCode: 0,
  stdout: 'nothing running',
  stderr: '',
};

async function startWith(results: readonly (SubprocessResult | Error)[]) {
  const { runner, calls } = scriptedRunner(results);
  const adapter = new ExecutionRunnerAdapter({ runSubprocess: runner });
  const result = await adapter.startSession(
    makeStartRequest({ modelAssignment: { model: 'glm-5' } }),
  );
  return { result, calls };
}

function expectUnreadable(input: unknown): void {
  expect(() => {
    expect(classifyOpencodeStep1Failure(input, types.isProxy)).toEqual({
      ok: false,
      code: 'unreadable',
    });
  }).not.toThrow();
}

describe('ExecutionRunnerAdapter: closed step-1 diagnostics', () => {
  it('step-start then a provider error records step1-provider-error and no raw stream text', async () => {
    const { result } = await startWith([
      {
        exitCode: 1,
        stdout:
          '{"type":"step-start"}\n{"type":"error","subtype":"provider","message":"raw-provider-text"}',
        stderr: '',
      },
      idleStatus,
    ]);

    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'step1-provider-error; status: status reports nothing running',
    });
    expect(result.outcome === 'unknown' && result.reason).not.toContain(
      'raw-provider-text',
    );
  });

  it('passes the step-1 code through when several sessions are live', async () => {
    const { result } = await startWith([
      {
        exitCode: 1,
        stdout:
          '{"type":"step-start"}\n{"type":"error","subtype":"provider","message":"raw-provider-text"}',
        stderr: '',
      },
      {
        exitCode: 3,
        stdout: 'ocm-run: running in /tmp/fleet-test-worktree:\nses_one\nses_two\n',
        stderr: '',
      },
    ]);

    expect(result.outcome).toBe('unknown');
    expect(result.outcome === 'unknown' && result.reason.startsWith('step1-provider-error; status: ')).toBe(true);
    expect(result.outcome === 'unknown' && result.reason).not.toContain('raw-provider-text');
  });

  it('step-start then an auth or session error records step1-auth-or-session-error', async () => {
    for (const subtype of ['auth', 'session'] as const) {
      const { result } = await startWith([
        {
          exitCode: 1,
          stdout: `{"type":"step-start"}\n{"type":"error","subtype":"${subtype}"}`,
          stderr: '',
        },
        idleStatus,
      ]);

      expect(result).toEqual({
        outcome: 'unknown',
        reason:
          'step1-auth-or-session-error; status: status reports nothing running',
      });
    }
  });

  it('step-start with no tool completion and no error records step1-empty-stream', async () => {
    const { result } = await startWith([
      { exitCode: 1, stdout: '{"type":"step_start"}', stderr: '' },
      idleStatus,
    ]);

    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'step1-empty-stream; status: status reports nothing running',
    });
  });

  it('a non-zero exit with no step event classifies as step1-nonzero-exit', async () => {
    expect(
      classifyOpencodeStep1Failure(
        { exitCode: 1, stdout: '', stderr: 'died-at-once' },
        types.isProxy,
      ),
    ).toEqual({ ok: true, code: 'step1-nonzero-exit' });

    const { result } = await startWith([
      { exitCode: 1, stdout: '', stderr: 'died-at-once' },
      idleStatus,
    ]);

    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'step1-nonzero-exit; status: status reports nothing running',
    });
    expect(result.outcome === 'unknown' && result.reason).not.toContain(
      'died-at-once',
    );
  });

  it('an empty non-zero stream classifies as step1-empty-stream', async () => {
    expect(
      classifyOpencodeStep1Failure(
        { exitCode: 1, stdout: '', stderr: '' },
        types.isProxy,
      ),
    ).toEqual({ ok: true, code: 'step1-empty-stream' });

    const { result } = await startWith([
      { exitCode: 1, stdout: '', stderr: '' },
      idleStatus,
    ]);

    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'step1-empty-stream; status: status reports nothing running',
    });
  });

  it('a tool completion is not a step-1 death', () => {
    const completionLines = [
      '{"type":"tool_result","tool":"edit"}',
      '{"type":"tool-result","tool":"edit"}',
      '{"type":"tool","tool":"edit","exit":0}',
    ];

    for (const completionLine of completionLines) {
      expect(
        classifyOpencodeStep1Failure(
          {
            exitCode: 1,
            stdout: `${completionLine}\n{"type":"error","subtype":"provider"}`,
            stderr: '',
          },
          types.isProxy,
        ),
      ).toEqual({ ok: false, code: 'not-step1-death' });
    }

    expect(
      classifyOpencodeStep1Failure(
        {
          exitCode: 1,
          stdout:
            '{"type":"tool","tool":"edit"}\n{"type":"error","subtype":"provider"}',
          stderr: '',
        },
        types.isProxy,
      ),
    ).toEqual({ ok: true, code: 'step1-provider-error' });
  });

  it('exit 0 with a session id stays started and carries no step-1 reason', async () => {
    const { result } = await startWith([
      {
        exitCode: 0,
        stdout: [
          '{"type":"step-start"}',
          '{"type":"message","part":{"sessionID":"ses_part_only","text":"hello"}}',
        ].join('\r\n'),
        stderr: '',
      },
    ]);

    expect(result).toEqual({ outcome: 'started', sessionId: 'ses_part_only' });
  });

  it('pinned start reasons stay byte-identical', async () => {
    const exitZero = await startWith([
      { exitCode: 0, stdout: '', stderr: '' },
      idleStatus,
    ]);
    expect(exitZero.result).toEqual({
      outcome: 'unknown',
      reason:
        'Runner exited 0 without returning a sessionId; status: status reports nothing running',
    });

    const exitOne = await startWith([
      { exitCode: 1, stdout: '', stderr: 'boom' },
      idleStatus,
    ]);
    expect(exitOne.result).toEqual({
      outcome: 'unknown',
      reason: 'boom; status: status reports nothing running',
    });

    const signalled = await startWith([
      { exitCode: 143, stdout: '', stderr: 'terminated' },
      idleStatus,
    ]);
    expect(signalled.result).toEqual({
      outcome: 'unknown',
      reason: 'terminated; status: status reports nothing running',
    });

    const blocked = await startWith([{ exitCode: 75, stdout: '', stderr: '' }]);
    expect(blocked.result).toEqual({
      outcome: 'blocked',
      reason: 'Worktree already has an active session (exit 75)',
    });
    expect(blocked.calls).toHaveLength(1);

    const refused = await startWith([
      { exitCode: 2, stdout: '', stderr: 'unknown flag: --nope' },
    ]);
    expect(refused.result).toEqual({
      outcome: 'refused',
      reason:
        'Runner refused the start (exit 2, usage error): unknown flag: --nope',
    });
    expect(refused.calls).toHaveLength(1);
  });

  it('hostile step-1 input is unreadable and is never a diagnostic code', async () => {
    for (const input of [null, undefined, 1, true, 'text']) {
      expectUnreadable(input);
    }

    for (const exitCode of [
      '1',
      true,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expectUnreadable({ exitCode, stdout: '', stderr: '' });
    }

    for (const invalidStream of [[], {}, 1]) {
      expectUnreadable({ exitCode: 1, stdout: invalidStream, stderr: '' });
      expectUnreadable({ exitCode: 1, stdout: '', stderr: invalidStream });
    }

    const sparseStdout = new Array(3);
    expectUnreadable({ exitCode: 1, stdout: sparseStdout, stderr: '' });

    const lyingLengthStdout: unknown[] = [];
    Object.defineProperty(lyingLengthStdout, 'length', {
      value: 1_000_000_000,
    });
    expectUnreadable({ exitCode: 1, stdout: lyingLengthStdout, stderr: '' });

    let getterCalls = 0;
    const hostileGetter = { exitCode: 1, stdout: '', stderr: '' };
    Object.defineProperty(hostileGetter, 'stdout', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('stdout getter must not run');
      },
    });
    expectUnreadable(hostileGetter);
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    const hostileProxy = new Proxy(
      { exitCode: 1, stdout: '', stderr: '' },
      {
        get: () => {
          trapCalls += 1;
          return undefined;
        },
        getOwnPropertyDescriptor: () => {
          trapCalls += 1;
          return undefined;
        },
        getPrototypeOf: () => {
          trapCalls += 1;
          return null;
        },
        ownKeys: () => {
          trapCalls += 1;
          return [];
        },
      },
    );
    expectUnreadable(hostileProxy);
    expect(trapCalls).toBe(0);

    for (const pollutingKey of [
      '__proto__',
      'constructor',
      'prototype',
    ] as const) {
      const pollutedInput: Record<string, unknown> = {
        exitCode: 1,
        stdout: '',
        stderr: '',
      };
      Object.defineProperty(pollutedInput, pollutingKey, {
        configurable: true,
        enumerable: true,
        value: {},
        writable: true,
      });
      expectUnreadable(pollutedInput);

      expectUnreadable({
        exitCode: 1,
        stdout: `{"type":"error","${pollutingKey}":{}}`,
        stderr: '',
      });
    }

    expectUnreadable({ exitCode: 1, stdout: '{"part":null}', stderr: '' });
    expectUnreadable({ exitCode: 1, stdout: '{"part":[]}', stderr: '' });

    const tooManyLines = Array.from({ length: 1025 }, () => '{}').join('\n');
    expectUnreadable({ exitCode: 1, stdout: tooManyLines, stderr: '' });

    const tooLongLine = `{${'x'.repeat(4097)}`;
    expectUnreadable({ exitCode: 1, stdout: tooLongLine, stderr: '' });

    expectUnreadable({ exitCode: 1, stdout: 'not-a-json-event', stderr: '' });

    const { result } = await startWith([
      { exitCode: 1, stdout: 'not-a-json-event', stderr: '' },
      idleStatus,
    ]);
    expect(result).toEqual({
      outcome: 'unknown',
      reason: 'not-a-json-event; status: status reports nothing running',
    });
  });
});
