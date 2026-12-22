// Adapter tests for OpencodeApiUsageAdapter over a fake subprocess runner:
// the argv shape (--usage <session-id>, never a shell), the route-derived
// environment, the two-line stdout mapping and every unavailable path.
/**
 * The fake runner records the command, argv, environment, environment options
 * and timeout options and returns scripted outcomes; no subprocess,
 * filesystem or network is exercised.
 */

import { describe, expect, it } from 'vitest';

import { classifyFinishReason, classifyTerminalError, type AttemptRecord } from '../../../domain/execution-records.js';
import {
  RunnerSubprocessError,
  runViaExecFile,
  type RunnerEnvOptions,
  type SubprocessResult,
} from '../ExecutionRunnerAdapter.adapter.js';
import {
  OpencodeApiUsageAdapter,
  type UsageRoute,
  type UsageRouteRefusal,
} from '../OpencodeApiUsageAdapter.adapter.js';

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
    state: 'ended',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'ses_test_123',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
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

const SESSION_BODY = JSON.stringify({
  data: {
    id: 'ses_test_123',
    cost: 0.00791861,
    tokens: {
      input: 25563,
      output: 3775,
      reasoning: 4494,
      cache: { read: 246651, write: 0 },
    },
    time: { created: 1793313007225, updated: 1793313077884, idle: 0 },
    agent: 'lane',
    model: { id: 'minimax/minimax-m3.1-flash', providerID: 'openrouter', variant: 'cnt' },
    title: 'Fleet work order wo-1',
    location: 'local',
  },
});

const OTHER_TYPES = ['idle', 'user', 'synthetic', 'agent-switched', 'model-switched'];

/**
 * One page line of `count` assistant messages; `newest` is merged into the first, newest one. A page
 * with messages also holds one entry of every other type, which no count may include.
 */
function page(count: number, newest: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: [
      ...(count === 0 ? [] : OTHER_TYPES.map((type) => ({ type }))),
      ...Array.from({ length: count }, (_, i) => ({ type: 'assistant', finish: 'tool-calls', ...(i === 0 ? newest : {}) })),
    ],
  });
}

/** The empty page that closes a complete list. */
const END = page(0);
const MESSAGE_LIST = `${page(17, { finish: 'stop' })}\n${END}`;

describe('OpencodeApiUsageAdapter', () => {
  it('runs the argv array through the injected bin and maps every field of a two-line stdout', async () => {
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${SESSION_BODY}\n${MESSAGE_LIST}\n` }));
    const adapter = new OpencodeApiUsageAdapter({
      routeForAttempt: () => route(),
      ocmRunBin: '/custom/ocm-run',
      run: fake.run,
      now: () => new Date('2026-10-23T12:00:00.000Z'),
    });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].command).toBe('/custom/ocm-run');
    expect(fake.calls[0].args).toEqual(['--usage', 'ses_test_123', '--all-messages']);
    expect(result).toEqual({
      outcome: 'read',
      usage: {
        source: 'opencode-api',
        readAtIso: '2026-10-23T12:00:00.000Z',
        sessionId: 'ses_test_123',
        steps: 17,
        wallSeconds: 70.7,
        runnerMinutes: 2,
        tokensInput: 25563,
        tokensOutput: 3775,
        tokensReasoning: 4494,
        tokensCacheRead: 246651,
        tokensCacheWrite: 0,
        costUsd: 0.00791861,
        model: 'minimax/minimax-m3.1-flash',
        agent: 'lane',
        reason: null,
        finishReason: 'stop',
      },
    });
  });

  it('passes the route as environment and inherits nothing beyond the allow-list', async () => {
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'x';
    try {
      const fake = fakeRun(() => ({ exitCode: 0, stdout: `${SESSION_BODY}\n` }));
      const adapter = new OpencodeApiUsageAdapter({
        routeForAttempt: () =>
          route({ sshHost: 'runner-node-01.internal', authFile: '/auth/env.txt', transport: 'ssh' }),
        ocmRunBin: '/custom/ocm-run',
        run: fake.run,
      });

      const result = await adapter.readUsage({ attempt: attempt() });

      expect(result.outcome).toBe('read');
      const call = fake.calls[0];
      expect(call.command).toBe('/custom/ocm-run');
      expect(call.args).toEqual(['--usage', 'ses_test_123', '--all-messages']);
      expect(call.env?.OCM_REMOTE_PORT).toBe('4166');
      expect(call.env?.OCM_HOST).toBe('runner-node-01.internal');
      expect(call.env?.OPENCODE_AUTH_FILE).toBe('/auth/env.txt');
      expect(call.env?.GH_TOKEN).toBeUndefined();
      expect(call.envOptions).toEqual({ transport: 'ssh' });
      expect(call.options).toEqual({ timeoutMs: 20000 });
    } finally {
      if (previous === undefined) {
        delete process.env.GH_TOKEN;
      } else {
        process.env.GH_TOKEN = previous;
      }
    }
  });

  it('sets no OCM_HOST for a local route and honors the timeoutMs option', async () => {
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${SESSION_BODY}\n` }));
    const adapter = new OpencodeApiUsageAdapter({
      routeForAttempt: () => route(),
      run: fake.run,
      timeoutMs: 5000,
    });

    await adapter.readUsage({ attempt: attempt() });

    expect(fake.calls[0].env?.OCM_HOST).toBeUndefined();
    expect(fake.calls[0].envOptions).toEqual({ transport: 'local' });
    expect(fake.calls[0].options).toEqual({ timeoutMs: 5000 });
  });

  it('leaves steps null when the message list is absent, still a read', async () => {
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${SESSION_BODY}\n` }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('read');
    if (result.outcome === 'read') {
      expect(result.usage.steps).toBeNull();
      expect(result.usage.source).toBe('opencode-api');
      expect(result.usage.reason).toBeNull();
    }
  });

  async function usageOf(...pages: string[]) {
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${[SESSION_BODY, ...pages].join('\n')}\n` }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });
    const result = await adapter.readUsage({ attempt: attempt() });
    expect(result.outcome).toBe('read');
    expect(result.usage.costUsd).toBe(0.00791861);
    return result.usage;
  }

  it('counts steps over every page and takes the finish reason from the newest message', async () => {
    const usage = await usageOf(page(200, { finish: 'stop' }), page(188), END);
    expect(usage.steps).toBe(388);
    expect(usage.finishReason).toBe('stop');
  });

  it('records unknown steps, never a partial count, when the list has no closing empty page', async () => {
    const cut = await usageOf(page(200, { finish: 'stop' }), page(188));
    expect(cut.steps).toBeNull();
    // The newest message is on the first page, so its finish reason is still certain.
    expect(cut.finishReason).toBe('stop');
    expect((await usageOf(page(200), '{"data":[{"type":"assis')).steps).toBeNull();
    expect((await usageOf(page(200), 'not a page', END)).steps).toBeNull();
  });

  it('records no finish reason or error when the first page is unreadable', async () => {
    const usage = await usageOf('not a page', page(3, { finish: 'stop', error: { type: 'aborted' } }), END);
    expect(usage.steps).toBeNull();
    expect(usage.finishReason).toBeUndefined();
    expect(usage.terminalErrorClass).toBeUndefined();
  });

  it.each(['{"error":"x"}', 'null', '[]', '{"data":{}}'])('keeps the cost and records unknown steps when a page line is the JSON %s', async (line) => {
    const usage = await usageOf(line, END);
    expect(usage.steps).toBeNull();
    expect(usage.finishReason).toBeUndefined();
  });

  it('counts an assistant message in each shape a server sends, and no other entry', async () => {
    const entries = [null, 7, { type: 'assistant' }, { role: 'assistant' }, { info: { role: 'assistant' } }, { info: { type: 'assistant' } }, { type: 'assistant', info: { id: 'm-1' } }, { type: 'user' }, { info: { role: 'user' } }];
    expect((await usageOf(JSON.stringify({ data: entries }), END)).steps).toBe(5);
  });

  it('records zero steps for a session with no assistant message', async () => {
    const usage = await usageOf(END);
    expect(usage.steps).toBe(0);
    expect(usage.finishReason).toBeUndefined();
  });

  it('takes the terminal error from the newest message only, classed by its opencode 2.x type', async () => {
    const quota = { type: 'provider.quota', status: 402, message: 'TEXT-MUST-NOT-APPEAR' };
    const failed = await usageOf(page(60, { finish: 'error', error: quota }), END);
    expect(failed).toMatchObject({ steps: 60, finishReason: 'error', terminalErrorClass: 'rate-limit', terminalStatusCode: 402 });
    expect(JSON.stringify(failed)).not.toContain('TEXT-MUST-NOT-APPEAR');

    const recovered = await usageOf(page(1, { finish: 'stop' }), page(1, { finish: 'error', error: quota }), END);
    expect(recovered.finishReason).toBe('stop');
    expect(recovered.terminalErrorClass).toBeUndefined();
  });

  it('maps a data object without tokens to nulls, still a read', async () => {
    const body = JSON.stringify({ data: { id: 'ses_test_123' } });
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${body}\n${MESSAGE_LIST}\n` }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('read');
    if (result.outcome === 'read') {
      expect(result.usage.tokensInput).toBeNull();
      expect(result.usage.tokensOutput).toBeNull();
      expect(result.usage.tokensReasoning).toBeNull();
      expect(result.usage.tokensCacheRead).toBeNull();
      expect(result.usage.tokensCacheWrite).toBeNull();
      expect(result.usage.costUsd).toBeNull();
      expect(result.usage.model).toBeNull();
      expect(result.usage.agent).toBeNull();
      expect(result.usage.wallSeconds).toBeNull();
      expect(result.usage.runnerMinutes).toBeNull();
      expect(result.usage.steps).toBe(17);
    }
  });

  it('an exit 1 without the no-session message is a plain exit reason (a dead tunnel or probe is not a missing session)', async () => {
    const fake = fakeRun(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'ocm-run: could not open the tunnel to sol\n',
    }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });
    const result = await adapter.readUsage({ attempt: attempt() });
    expect(result.outcome).toBe('unavailable');
    expect(result.usage.reason).toBe('exit 1: ocm-run: could not open the tunnel to sol');
  });

  it('wall seconds that overflow from two finite instants are null (Luna pass)', async () => {
    const fake = fakeRun(() => ({
      exitCode: 0,
      stdout: JSON.stringify({ data: { id: 'ses_test_123', time: { created: -1e308, updated: 1e308 } } }) + '\n',
      stderr: '',
    }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });
    const result = await adapter.readUsage({ attempt: attempt() });
    expect(result.outcome).toBe('read');
    expect(result.usage.wallSeconds).toBeNull();
  });

  it('reports unavailable with no-session when ocm-run exits 1', async () => {
    const fake = fakeRun(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'ocm-run: no session ses_test_123 on the server (HTTP 404)\n',
    }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.source).toBe('unavailable');
      expect(result.usage.reason).toBe('no-session');
      expect(result.usage.runnerMinutes).toBeNull();
    }
  });

  it('reports exit <code>: <first stderr line> for other non-zero exits', async () => {
    const fake = fakeRun(() => ({
      exitCode: 3,
      stdout: '',
      stderr: 'ocm-run: could not read session ses_test_123 … (HTTP 500)\n',
    }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('exit 3: ocm-run: could not read session ses_test_123 … (HTTP 500)');
    }
  });

  it('reports executor error when the subprocess throws', async () => {
    const fake = fakeRun(() => {
      throw new Error('spawn failed');
    });
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('executor error');
    }
  });

  it('reports timeout when ocm-run is killed by its timeout', async () => {
    const fake = fakeRun(() => {
      throw new RunnerSubprocessError('killed by timeout', '', '');
    });
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('timeout');
    }
  });

  it('reports unavailable with no session id without running anything', async () => {
    const fake = fakeRun(() => ({}));
    let routeCalls = 0;
    const adapter = new OpencodeApiUsageAdapter({
      routeForAttempt: () => {
        routeCalls += 1;
        return route();
      },
      run: fake.run,
    });

    const result = await adapter.readUsage({ attempt: attempt({ sessionId: null }) });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.sessionId).toBeNull();
      expect(result.usage.reason).toBe('no session id');
    }
    expect(fake.calls).toHaveLength(0);
    expect(routeCalls).toBe(0);
  });

  it('reports unavailable with the route reason when the route refuses', async () => {
    const fake = fakeRun(() => ({}));
    const adapter = new OpencodeApiUsageAdapter({
      routeForAttempt: () => refusal('no runner port for this attempt'),
      run: fake.run,
    });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('no runner port for this attempt');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('reports unavailable with invalid session id for a malformed id without running anything', async () => {
    const fake = fakeRun(() => ({}));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt({ sessionId: 'not-a-session-id' }) });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('invalid session id');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('reports unparseable when line 1 is not JSON', async () => {
    const fake = fakeRun(() => ({ exitCode: 0, stdout: 'not json at all\n' }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome === 'unavailable') {
      expect(result.usage.reason).toBe('unparseable');
    }
  });

  it('records only closed-vocabulary terminal fields and never any provider text (CB34)', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----';
    const hostile = `401 Bearer abc.def api_key=hunter2 sk-or-v1-${'a1b2c3d4'.repeat(8)} ${pem} BRIEF-ECHO: do the secret task`;
    const messages = JSON.stringify({
      data: [
        {
          info: { role: 'assistant', finish: 'error', error: { name: 'ProviderAuthError', data: { message: hostile, statusCode: 401 } } },
          parts: [{ type: 'text', text: 'PROMPT-TEXT-MUST-NOT-APPEAR' }],
        },
      ],
    });
    const fake = fakeRun(() => ({ exitCode: 0, stdout: `${SESSION_BODY}\n${messages}\n` }));
    const adapter = new OpencodeApiUsageAdapter({ routeForAttempt: () => route(), run: fake.run });

    const result = await adapter.readUsage({ attempt: attempt() });

    expect(result.usage).toMatchObject({ terminalErrorClass: 'provider-auth', finishReason: 'error', terminalStatusCode: 401 });
    const stored = JSON.stringify(result);
    for (const forbidden of ['hunter2', 'sk-or-v1', 'PRIVATE KEY', 'BRIEF-ECHO', 'PROMPT-TEXT', 'Bearer', 'MIIEvQ']) {
      expect(stored).not.toContain(forbidden);
    }
  });

  it('maps error names and statuses onto the closed set (CB34)', () => {
    expect(classifyTerminalError('ProviderAuthError', null)).toBe('provider-auth');
    expect(classifyTerminalError('APIError', 429)).toBe('rate-limit');
    expect(classifyTerminalError('APIError', 413)).toBe('context-length');
    expect(classifyTerminalError('ContextOverflowError', null)).toBe('context-length');
    expect(classifyTerminalError('MessageOutputLengthError', null)).toBe('output-length');
    expect(classifyTerminalError('ContentFilterError', null)).toBe('content-filter');
    expect(classifyTerminalError('MessageAbortedError', null)).toBe('aborted');
    expect(classifyTerminalError('FetchError', 503)).toBe('network');
    expect([501, 502, 503, 504, 505].map((status) => classifyTerminalError('APIError', status))).toEqual(['unknown', 'network', 'network', 'network', 'unknown']);
    expect(classifyTerminalError('provider.auth', null)).toBe('provider-auth');
    expect(classifyTerminalError('provider.rate-limit', null)).toBe('rate-limit');
    expect(classifyTerminalError('provider.content-filter', null)).toBe('content-filter');
    expect(classifyTerminalError('provider.transport', null)).toBe('network');
    expect(classifyTerminalError('aborted', null)).toBe('aborted');
    expect(classifyTerminalError('provider.invalid-request', 400)).toBe('unknown');
    expect(classifyTerminalError('Whatever', null)).toBe('unknown');
    expect(classifyTerminalError({ not: 'a string' }, 'x')).toBe('unknown');
    expect(classifyFinishReason('tool_calls')).toBe('tool-calls');
    expect(classifyFinishReason('length')).toBe('length');
    expect(classifyFinishReason('weird')).toBe('other');
    expect(classifyFinishReason(7)).toBeNull();
  });
});
