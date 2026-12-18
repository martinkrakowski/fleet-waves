// Adapter tests for OpencodeSessionEventAdapter over a fake subprocess
// runner (lane L1): the guarded pre-run refusals, the two-line stdout
// mapping to LaneSessionEvent, the content policy and secret redaction,
// cursor resume, gap emission and the bounded page.

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import {
  RunnerSubprocessError,
  runViaExecFile,
  type RunnerEnvOptions,
  type SubprocessResult,
} from '../ExecutionRunnerAdapter.adapter.js';
import {
  OpencodeSessionEventAdapter,
} from '../OpencodeSessionEventAdapter.adapter.js';
import {
  type UsageRoute,
  type UsageRouteRefusal,
} from '../OpencodeApiUsageAdapter.adapter.js';
import type { ReadLaneSessionEventsResult } from '../../../application/ports/out/LaneSessionEventPort.out-port.js';

type RunCall = {
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  envOptions?: RunnerEnvOptions;
  options?: { readonly timeoutMs?: number };
};

/** A recording fake subprocess runner with scripted outcomes per call. */
function fakeRun(
  respond: (call: RunCall, index: number) => Partial<SubprocessResult>,
): { run: typeof runViaExecFile; calls: RunCall[] } {
  const calls: RunCall[] = [];
  return {
    run: async (command, args, env, envOptions, options) => {
      const index = calls.length;
      const call: RunCall = { command, args, env, envOptions, options };
      calls.push(call);
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        ...respond(call, index),
      };
    },
    calls,
  };
}

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'running',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'ses_test_123',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-11-20T08:00:00.000Z',
    updatedAtIso: '2026-11-20T08:00:00.000Z',
    ...overrides,
  };
}

function route(overrides: Partial<UsageRoute> = {}): UsageRoute {
  return {
    ok: true,
    remotePort: 4166,
    sshHost: null,
    authFile: null,
    transport: 'local',
    ...overrides,
  };
}

function refusal(reason: string): UsageRouteRefusal {
  return { ok: false, reason };
}

const SESSION_LINE = JSON.stringify({
  data: {
    id: 'ses_test_123',
    model: { id: 'minimax/minimax-m3.1-flash', providerID: 'openrouter' },
    time: { created: 1793313007225, updated: 1793313077884, idle: 0 },
  },
});

const MESSAGE_ENTRIES = [
  { id: 'tool-1', type: 'tool', tool: 'bash', path: 'src/x.ts', exit: 0, elapsedMs: 12 },
  { id: 'asst-1', type: 'assistant', model: 'minimax/minimax-m3.1-flash', tokens: { output: 120 } },
  { id: 'user-1', type: 'user' },
];

function stdoutOf(entries: readonly unknown[], sessionLine: string = SESSION_LINE): string {
  return `${sessionLine}\n${JSON.stringify({ data: entries })}\n`;
}

function adapter(
  overrides: Partial<ConstructorParameters<typeof OpencodeSessionEventAdapter>[0]> = {},
  run: typeof runViaExecFile = async () => ({ exitCode: 0, stdout: stdoutOf(MESSAGE_ENTRIES), stderr: '' }),
): OpencodeSessionEventAdapter {
  return new OpencodeSessionEventAdapter({
    routeForAttempt: () => route(),
    run,
    now: () => new Date('2026-11-28T12:00:00.000Z'),
    ...overrides,
  });
}

function isUnavailable(
  result: ReadLaneSessionEventsResult,
): { reason: string; events: readonly unknown[]; cursor: string | null } {
  if (result.outcome !== 'unavailable') {
    throw new Error(`expected unavailable, got ${result.outcome}`);
  }
  return { reason: result.reason, events: result.events, cursor: result.cursor };
}

describe('OpencodeSessionEventAdapter', () => {
  it('maps the two-line stdout to summary events with increasing seq and a cursor', async () => {
    const result = await adapter().readEvents({ attempt: attempt() });
    if (result.outcome !== 'read') {
      throw new Error(`expected read, got ${JSON.stringify(result)}`);
    }
    expect(result.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(result.events.map((event) => event.kind)).toEqual(['tool-call', 'message', 'message']);
    expect(result.events[0]?.summary).toEqual({ tool: 'bash', path: 'src/x.ts', exit: 0, elapsedMs: 12, model: 'minimax/minimax-m3.1-flash' });
    expect(result.events[1]?.summary).toEqual({ model: 'minimax/minimax-m3.1-flash', bytes: 120 });
    expect(result.events.every((event) => event.redaction === 'none')).toBe(true);
    expect(result.events.every((event) => event.text === undefined)).toBe(true);
    expect(result.events.map((event) => event.source)).toEqual([
      { attemptId: 'attempt-1', kind: 'runner' },
      { attemptId: 'attempt-1', kind: 'runner' },
      { attemptId: 'attempt-1', kind: 'runner' },
    ]);
    expect(result.cursor).toBe('runner:3');
  });

  it('emits a status event when the attempt has a completion receipt or the session is idle', async () => {
    const withReceipt = await adapter().readEvents({
      attempt: attempt({ completionReceipt: { command: 'gate', exitCode: 0 } as never }),
    });
    if (withReceipt.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(withReceipt.events.at(-1)?.kind).toBe('status');
    expect(withReceipt.events).toHaveLength(4);
    expect(withReceipt.cursor).toBe('runner:4');

    const idleSession = JSON.stringify({
      data: { id: 'ses_test_123', model: 'minimax/minimax-m3.1-flash', time: { idle: 45_000 } },
    });
    const idleRun = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES, idleSession) }));
    const idle = await adapter({ run: idleRun.run }).readEvents({ attempt: attempt() });
    if (idle.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(idle.events.at(-1)?.kind).toBe('status');
  });

  it('includes line-redacted text in full mode and omits it in summaries mode', async () => {
    // Secret-shaped strings assembled at runtime so this file never carries a
    // secret-shaped literal (the lane diff-check would flag one).
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const entries = [{ id: 'a-1', type: 'assistant', text: `safe line\n${awsKey} in config` }];
    const run = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const fullResult = await adapter({ run: run.run }).readEvents({
      attempt: attempt(),
      contentPolicy: 'full',
    });
    if (fullResult.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(fullResult.events[0]?.redaction).toBe('redacted');
    expect(fullResult.events[0]?.text).toContain('[line withheld: secret-shaped (aws-access-key)]');
    expect(fullResult.events[0]?.text).toContain('safe line');
    expect(JSON.stringify(fullResult)).not.toContain(awsKey);

    const summaryRun = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const summaryResult = await adapter({ run: summaryRun.run }).readEvents({ attempt: attempt() });
    if (summaryResult.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(summaryResult.events[0]?.text).toBeUndefined();
    expect(summaryResult.events[0]?.redaction).toBe('none');
  });

  it('withholds a secret-shaped summary field by pattern name without echoing the value', async () => {
    const entries = [
      { id: 't-1', type: 'tool', tool: 'read', path: ['/home/', 'alice/.ssh/config/gh'].join('') },
    ];
    const run = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events[0]?.summary.path).toBe('[withheld: secret-shaped (home-credential-path)]');
    expect(result.events[0]?.redaction).toBe('redacted');
    expect(JSON.stringify(result)).not.toContain('/home/alice');
  });

  it('resumes by filtering events at or before the after cursor', async () => {
    const result = await adapter().readEvents({ attempt: attempt(), after: 'runner:1' });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(result.events.map((event) => event.kind)).toEqual(['message', 'message']);
    expect(result.cursor).toBe('runner:3');
  });

  it('reports a cursor past the tail as a single gap event without re-sending old events', async () => {
    const result = await adapter().readEvents({ attempt: attempt(), after: 'runner:10' });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.kind).toBe('gap');
    expect(result.events[0]?.seq).toBe(10);
    expect(result.events[0]?.summary.missing).toBe(7);
    expect(result.cursor).toBe('runner:10');
  });

  it('emits a terminal status for an ended attempt with no receipt and an active-looking session', async () => {
    // state 'ended' (terminal), completionReceipt null, session not idle.
    const endedRun = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const result = await adapter({ run: endedRun.run }).readEvents({
      attempt: attempt({ state: 'ended' }),
    });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events.at(-1)?.kind).toBe('status');
    expect(result.events).toHaveLength(4);
    expect(result.cursor).toBe('runner:4');

    // A running attempt with the same active-looking session emits none.
    const runningRun = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const running = await adapter({ run: runningRun.run }).readEvents({ attempt: attempt() });
    if (running.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(running.events.every((event) => event.kind !== 'status')).toBe(true);
  });

  it('maps the nested info/parts session structure, not just flat entries', async () => {
    const entries = [
      {
        id: 'msg-1',
        info: { role: 'assistant', modelID: 'minimax/minimax-m3.1-flash' },
        parts: [
          { type: 'tool', tool: 'bash', path: 'src/y.ts', exit: 0, elapsedMs: 7 },
          { type: 'text', text: 'hello there' },
        ],
      },
    ];
    const run = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events.map((event) => event.kind)).toEqual(['tool-call', 'message']);
    expect(result.events[0]?.summary).toEqual({
      tool: 'bash',
      path: 'src/y.ts',
      exit: 0,
      elapsedMs: 7,
      model: 'minimax/minimax-m3.1-flash',
    });
    expect(result.events[1]?.summary).toEqual({ model: 'minimax/minimax-m3.1-flash' });
    expect(result.events.every((event) => event.text === undefined)).toBe(true);

    // Full mode maps part text.
    const fullRun = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const full = await adapter({ run: fullRun.run }).readEvents({
      attempt: attempt(),
      contentPolicy: 'full',
    });
    if (full.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(full.events[1]?.text).toBe('hello there');
  });

  it('bounds output to maxEvents and emits a gap event on overflow', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `u-${i}`, type: 'user' }));
    const run = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt(), maxEvents: 2 });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.kind).toBe('message');
    expect(result.events[1]?.kind).toBe('gap');
    expect(result.events[1]?.summary.missing).toBe(4);
    expect(result.cursor).toBe('runner:5');
  });

  it('returns unavailable without running subprocess when sessionId is null', async () => {
    const run = fakeRun(() => ({}));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt({ sessionId: null }) });
    expect(isUnavailable(result)).toMatchObject({ reason: 'no session id', cursor: null });
    expect(run.calls).toHaveLength(0);
  });

  it('refuses malformed sessionId before running subprocess', async () => {
    const run = fakeRun(() => ({}));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt({ sessionId: 'not-a-ses' }) });
    expect(isUnavailable(result)).toMatchObject({ reason: 'invalid session id' });
    expect(run.calls).toHaveLength(0);
  });

  it('refuses non-opencode attempt runner', async () => {
    const run = fakeRun(() => ({}));
    const result = await adapter({ run: run.run }).readEvents({
      attempt: attempt({ runner: { kind: 'agy', remotePort: null, host: null, agent: null, model: null, variant: null } }),
    });
    expect(isUnavailable(result)).toMatchObject({ reason: 'unsupported runner kind' });
    expect(run.calls).toHaveLength(0);
  });

  it('propagates routeForAttempt refusal as unavailable', async () => {
    const run = fakeRun(() => ({}));
    const result = await adapter({ run: run.run, routeForAttempt: () => refusal('no route') })
      .readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'no route' });
    expect(run.calls).toHaveLength(0);
  });

  it('refuses malformed after cursor', async () => {
    const run = fakeRun(() => ({}));
    for (const after of ['garbage', 'runner:x', 'runner:-1', 'conductor:2', 'runner:1:2']) {
      const result = await adapter({ run: run.run }).readEvents({ attempt: attempt(), after });
      expect(isUnavailable(result)).toMatchObject({ reason: 'invalid cursor' });
    }
    expect(run.calls).toHaveLength(0);
  });

  it('maps RunnerSubprocessError timeout to unavailable', async () => {
    const run = fakeRun(() => {
      throw new RunnerSubprocessError('killed', '', '');
    });
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'timeout' });
  });

  it('maps unexpected subprocess throw to unavailable', async () => {
    const run = fakeRun(() => {
      throw new Error('spawn failed');
    });
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'executor error' });
  });

  it('maps 404 no-session stderr to unavailable no-session', async () => {
    const run = fakeRun(() => ({ exitCode: 1, stdout: '', stderr: 'ocm-run: no session ses_test_123 on the server' }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'no-session' });
  });

  it('maps non-zero exit and empty stdout to unavailable', async () => {
    const failed = fakeRun(() => ({ exitCode: 2, stdout: '', stderr: 'tunnel down\nsecond line' }));
    const failedResult = await adapter({ run: failed.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(failedResult)).toMatchObject({ reason: 'exit 2: tunnel down' });

    const empty = fakeRun(() => ({ exitCode: 0, stdout: '', stderr: '' }));
    const emptyResult = await adapter({ run: empty.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(emptyResult)).toMatchObject({ reason: 'exit 0' });
  });

  it('returns unavailable on malformed JSON stdout', async () => {
    const run = fakeRun(() => ({ stdout: '{not json\n{also not json', stderr: '' }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'unparseable' });
  });

  it('returns unavailable when message list data is not an array', async () => {
    const run = fakeRun(() => ({ stdout: `${SESSION_LINE}\n${JSON.stringify({ data: 5 })}\n` }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed message list' });
  });

  it('returns unavailable when a mapped entry is not a record', async () => {
    const run = fakeRun(() => ({ stdout: stdoutOf([5, 'x']), stderr: '' }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed' });
  });

  it('refuses Proxy and throwing-getter records without throwing', async () => {
    const run = fakeRun(() => ({}));
    const proxyAttempt = new Proxy(attempt(), {});
    const proxyResult = await adapter({ run: run.run }).readEvents({ attempt: proxyAttempt });
    expect(isUnavailable(proxyResult)).toMatchObject({ reason: 'malformed' });

    const getterAttempt = attempt();
    Object.defineProperty(getterAttempt, 'sessionId', {
      enumerable: true,
      get() {
        throw new Error('trap');
      },
    });
    const getterResult = await adapter({ run: run.run }).readEvents({ attempt: getterAttempt });
    expect(isUnavailable(getterResult)).toMatchObject({ reason: 'malformed' });
    expect(run.calls).toHaveLength(0);
  });

  it('reports a throwing routeForAttempt as unavailable without throwing', async () => {
    const run = fakeRun(() => ({}));
    const adapterWithThrowingRoute = new OpencodeSessionEventAdapter({
      routeForAttempt: () => {
        throw new Error('trap');
      },
      run: run.run,
    });
    const result = await adapterWithThrowingRoute.readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed', cursor: null });
    expect(run.calls).toHaveLength(0);
  });

  it('keeps an out-of-range event timestamp from throwing and uses the clock instead', async () => {
    const entries = [{ id: 'a-1', type: 'assistant', time: { created: 1e100 } }];
    const run = fakeRun(() => ({ stdout: stdoutOf(entries) }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    if (result.outcome !== 'read') {
      throw new Error('expected read');
    }
    expect(result.events[0]?.at).toBe('2026-11-28T12:00:00.000Z');
  });

  it('never echoes a secret-shaped stderr line in the unavailable reason', async () => {
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const run = fakeRun(() => ({ exitCode: 2, stdout: '', stderr: `tunnel failed for ${awsKey}` }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    const unavailable = isUnavailable(result);
    expect(unavailable.reason).toBe('exit 2: [withheld: secret-shaped (aws-access-key)]');
    expect(JSON.stringify(result)).not.toContain(awsKey);
  });
  it('withholds a secret-shaped route refusal reason by name, never echoing it', async () => {
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const run = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const result = await adapter({ run: run.run, routeForAttempt: () => refusal(`denied ${awsKey}`) })
      .readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'route refused' });
    expect(JSON.stringify(result)).not.toContain(awsKey);
    expect(run.calls).toHaveLength(0);
  });

  it('refuses a Proxy route result without running the subprocess', async () => {
    const run = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const result = await adapter({ run: run.run, routeForAttempt: () => new Proxy(route(), {}) })
      .readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed' });
    expect(run.calls).toHaveLength(0);
  });

  it('refuses a Proxy options object without running the subprocess', async () => {
    const run = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const options = new Proxy({ routeForAttempt: () => route(), run: run.run }, {});
    const result = await new OpencodeSessionEventAdapter(options).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed' });
    expect(run.calls).toHaveLength(0);
  });

  it('refuses options carrying an accessor property without invoking it', async () => {
    const run = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    let reads = 0;
    const options = { routeForAttempt: () => route(), run: run.run };
    Object.defineProperty(options, 'timeoutMs', {
      enumerable: true,
      get: () => {
        reads += 1;
        return 1000;
      },
    });
    const result = await new OpencodeSessionEventAdapter(options).readEvents({ attempt: attempt() });
    expect(isUnavailable(result)).toMatchObject({ reason: 'malformed' });
    expect(reads).toBe(0);
    expect(run.calls).toHaveLength(0);
  });
  it('refuses a route with an out-of-range port, a bad transport or a control-character auth path', async () => {
    const run = fakeRun(() => ({ stdout: stdoutOf(MESSAGE_ENTRIES) }));
    const bad = [
      route({ remotePort: 0 }),
      route({ remotePort: 70_000 }),
      route({ transport: 'bogus' as unknown as 'local' }),
      route({ authFile: '/x\n. /evil' }),
    ];
    for (const candidate of bad) {
      const result = await adapter({ run: run.run, routeForAttempt: () => candidate })
        .readEvents({ attempt: attempt() });
      expect(isUnavailable(result)).toMatchObject({ reason: 'malformed' });
    }
    expect(run.calls).toHaveLength(0);
  });

  it('drops a stderr first line carrying control characters from the reason', async () => {
    const run = fakeRun(() => ({ exitCode: 2, stdout: '', stderr: 'boom \u001b[31mred' }));
    const result = await adapter({ run: run.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(result).reason).toBe('exit 2');
    const c1 = fakeRun(() => ({ exitCode: 2, stdout: '', stderr: 'boom \u0085 next' }));
    const second = await adapter({ run: c1.run }).readEvents({ attempt: attempt() });
    expect(isUnavailable(second).reason).toBe('exit 2');
  });
});
