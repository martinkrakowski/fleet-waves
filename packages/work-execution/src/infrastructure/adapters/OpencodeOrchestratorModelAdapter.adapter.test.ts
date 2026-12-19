import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { defaultOcmRunPath, RUNNER_ENV_ALLOWLIST } from './ExecutionRunnerAdapter.adapter.js';
import {
  ORCHESTRATOR_OPENCODE_AGENTS,
  ORCHESTRATOR_OPENCODE_PROMPT,
  OpencodeOrchestratorModelAdapter,
  permissionsAreReadOnly,
} from './OpencodeOrchestratorModelAdapter.adapter.js';

/**
 * Server-side credentials `ocm-run` reads on the lane host. They must never
 * reach the runner environment. They are named in one reviewed list and
 * looked up by that list, not read inline, because the repository environment
 * scanner reads an inline environment lookup as a runtime read of a variable
 * that no task declares.
 */
const FORBIDDEN_SERVER_CREDENTIALS = ['OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME'];

const READ_ONLY_RULES = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
];

function agentList(rules: unknown, id = 'orchestrator-tick'): unknown {
  return { data: [{ id: 'lane', permissions: [{ action: '*', resource: '*', effect: 'allow' }] }, { id, permissions: rules }] };
}

const SEAT_ID = 'orchestrator-seat';
const MODEL = 'openrouter/minimax/minimax-m3.1-flash';
const SCRATCH_DIR = '/lane-host/scratch/orchestrator-tick';
const AGENT = 'orchestrator-tick';
const TICK_ID = 'tick-01';
const REQUEST = {
  tickId: TICK_ID,
  prompt: 'Follow the orchestrator policy.',
  snapshotText: 'REDACTED-SNAPSHOT-CONTENT',
  timeoutMs: 2_000,
};

interface ExecutorCall {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

class FakeExecutor implements CommandExecutorPort {
  readonly calls: ExecutorCall[] = [];

  constructor(
    private readonly reply: (
      call: ExecutorCall,
      callNumber: number,
    ) => CommandRunResult | Promise<CommandRunResult> = () => success(''),
  ) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const call = { argv: [...argv], options };
    this.calls.push(call);
    return this.reply(call, this.calls.length);
  }
}

function success(stdout: string): CommandRunResult {
  return { exitCode: 0, signal: null, stdout, stderr: '' };
}

function stream(options: {
  readonly text?: string;
  readonly tool?: Record<string, unknown>;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
} = {}): string {
  const lines: string[] = [JSON.stringify({ type: 'step_start' })];
  if (options.tool !== undefined) {
    lines.push(JSON.stringify({ type: 'tool_use', part: options.tool }));
  }
  if (options.text !== undefined) {
    lines.push(JSON.stringify({ type: 'text', text: options.text }));
  }
  const tokens: Record<string, number> = {};
  if (options.inputTokens !== undefined) tokens['input'] = options.inputTokens;
  if (options.outputTokens !== undefined) tokens['output'] = options.outputTokens;
  lines.push(
    JSON.stringify({
      type: 'step_finish',
      part: {
        type: 'step-finish',
        tokens,
        ...(options.costUsd === undefined ? {} : { cost: options.costUsd }),
      },
    }),
  );
  return `${lines.join('\n')}\n`;
}

function answerStream(text = 'A bounded answer.'): string {
  return stream({ text });
}

function readSnapshotTool(status = 'completed'): Record<string, unknown> {
  return {
    type: 'tool',
    tool: 'read',
    state: { status, input: { filePath: '.lane/snapshot.md' } },
  };
}

function makeAdapter(options: {
  readonly executor?: CommandExecutorPort;
  readonly writeSnapshot?: (scratchDir: string, content: string) => Promise<void>;
  readonly model?: string;
  readonly agent?: string;
  readonly scratchDir?: string;
  readonly remotePort?: number | null;
  readonly sshAlias?: string;
  readonly transport?: 'local' | 'ssh';
  readonly timeoutMs?: number;
  readonly readAgents?: (scratchDir: string) => Promise<unknown>;
  readonly sleep?: (ms: number) => Promise<void>;
} = {}): OpencodeOrchestratorModelAdapter {
  return new OpencodeOrchestratorModelAdapter({
    seatId: SEAT_ID,
    model: options.model ?? MODEL,
    agent: options.agent ?? AGENT,
    scratchDir: options.scratchDir ?? SCRATCH_DIR,
    host: {
      transport: options.transport ?? 'ssh',
      sshAlias: options.sshAlias ?? 'lane-host',
      remotePort: options.remotePort === undefined ? 4_096 : options.remotePort,
      authFile: '/run/fleet/opencode-auth.env',
    },
    executor: options.executor ?? new FakeExecutor(() => success(answerStream())),
    writeSnapshot:
      options.writeSnapshot ??
      (async () => {
        return Promise.resolve();
      }),
    timeoutMs: options.timeoutMs ?? 2_000,
    readAgents: options.readAgents ?? (async () => agentList(READ_ONLY_RULES)),
    sleep: options.sleep ?? (async () => undefined),
  });
}

// A test that fakes the clock never leaks it into the next one, whether or not its assertions passed.
afterEach(() => {
  vi.useRealTimers();
});

describe('OpencodeOrchestratorModelAdapter', () => {
  it('runs ocm-run with the tool-less orchestrator agent and a fixed prompt', async () => {
    const executor = new FakeExecutor(() => success(answerStream()));
    const adapter = makeAdapter({ executor });

    const result = await adapter.ask(REQUEST);

    expect(result.kind).toBe('answered');
    if (result.kind !== 'answered') return;
    expect(result.text).toBe('A bounded answer.');
    expect(result.usage.inputTokens).toBeNull();
    expect(result.usage.outputTokens).toBeNull();
    expect(result.usage.costUsd).toBeNull();
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]?.argv).toEqual([
      defaultOcmRunPath(),
      '--dir',
      SCRATCH_DIR,
      '--agent',
      AGENT,
      '-m',
      MODEL,
      '--format',
      'json',
      ORCHESTRATOR_OPENCODE_PROMPT,
    ]);
    // The run gets what is left of the call's deadline: never more than the bound.
    expect(executor.calls[0]?.options?.timeoutMs).toBeLessThanOrEqual(2_000);
    expect(executor.calls[0]?.options?.timeoutMs).toBeGreaterThan(1_000);
    expect(executor.calls[0]?.options?.input).toBeUndefined();
    expect(ORCHESTRATOR_OPENCODE_AGENTS).toEqual(['orchestrator-tick']);
  });

  it('never puts snapshot text on argv or in the environment', async () => {
    const executor = new FakeExecutor(() => success(answerStream()));
    const writeSnapshot = vi.fn(async (_scratchDir: string, _content: string) => Promise.resolve());
    const adapter = makeAdapter({ executor, writeSnapshot });

    await adapter.ask(REQUEST);

    expect(writeSnapshot).toHaveBeenCalledTimes(1);
    expect(writeSnapshot).toHaveBeenCalledWith(
      SCRATCH_DIR,
      `${REQUEST.prompt}\n\n${REQUEST.snapshotText}`,
    );
    const call = executor.calls[0];
    expect(call).toBeDefined();
    const exposed = JSON.stringify({ argv: call?.argv ?? [], env: call?.options?.env ?? {} });
    expect(exposed.includes(REQUEST.snapshotText)).toBe(false);
    expect(exposed.includes(REQUEST.prompt)).toBe(false);
    expect(call?.options?.env?.['OCM_HOST']).toBe('lane-host');
    expect(call?.options?.env?.['OCM_REMOTE_PORT']).toBe('4096');
    expect(call?.options?.env?.['OPENCODE_AUTH_FILE']).toBe('/run/fleet/opencode-auth.env');
    const allowedEnvironmentKeys = new Set([
      ...RUNNER_ENV_ALLOWLIST,
      'OCM_HOST',
      'OCM_REMOTE_PORT',
      'OPENCODE_AUTH_FILE',
    ]);
    expect(Object.keys(call?.options?.env ?? {}).every((key) => allowedEnvironmentKeys.has(key))).toBe(true);
    expect(
      RUNNER_ENV_ALLOWLIST.some((key) => FORBIDDEN_SERVER_CREDENTIALS.includes(key)),
    ).toBe(false);
    for (const name of FORBIDDEN_SERVER_CREDENTIALS) {
      expect(call?.options?.env?.[name]).toBeUndefined();
    }
  });

  it('refuses an agent outside the allow-list or a flag-shaped model at construction', () => {
    for (const agent of ['reviewer', 'lane', ' orchestrator-tick ']) {
      expect(() => makeAdapter({ agent })).toThrow();
    }
    for (const model of ['-flag', 'model with whitespace', 'model\twith\ttabs', ' model ', '']) {
      expect(() => makeAdapter({ model })).toThrow();
    }
    expect(() => makeAdapter({ remotePort: null })).toThrow();
    expect(() => makeAdapter({ sshAlias: '' })).toThrow();
    expect(() => makeAdapter({ scratchDir: 'relative/scratch' })).toThrow();
  });

  it('accepts a model that is also an implementer model', async () => {
    const implementerModel = 'openrouter/openai/gpt-6-luna';
    const executor = new FakeExecutor(() => success(answerStream()));
    const adapter = makeAdapter({ executor, model: implementerModel });

    const result = await adapter.ask(REQUEST);

    expect(result.kind).toBe('answered');
    expect(executor.calls[0]?.argv).toContain(implementerModel);
  });

  it('refuses a stream with any tool call other than reading the snapshot file', async () => {
    const statuses = ['pending', 'running', 'completed', 'error'];
    for (const status of statuses) {
      const executor = new FakeExecutor(() =>
        success(
          stream({
            text: 'This answer must be discarded.',
            tool: {
              type: 'tool',
              tool: 'execute',
              state: { status },
            },
          }),
        ),
      );
      const result = await makeAdapter({ executor }).ask(REQUEST);
      expect(result).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    }

    const executeEventExecutor = new FakeExecutor(() =>
      success(
        [
          JSON.stringify({
            type: 'execute',
            name: 'read',
            state: { status: 'running', input: { filePath: '.lane/snapshot.md' } },
          }),
          JSON.stringify({ type: 'text', text: 'This answer must be discarded.' }),
        ].join('\n'),
      ),
    );
    const executeEvent = await makeAdapter({ executor: executeEventExecutor }).ask(REQUEST);
    expect(executeEvent).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });

    const otherPathExecutor = new FakeExecutor(() =>
      success(
        stream({
          text: 'This answer must be discarded.',
          tool: {
            type: 'tool',
            tool: 'read',
            state: { status: 'completed', input: { filePath: 'README.md' } },
          },
        }),
      ),
    );
    const refused = await makeAdapter({ executor: otherPathExecutor }).ask(REQUEST);
    expect(refused).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });

    for (const status of statuses) {
      const allowedExecutor = new FakeExecutor(() =>
        success(stream({ text: 'Only the snapshot was read.', tool: readSnapshotTool(status) })),
      );
      const allowed = await makeAdapter({ executor: allowedExecutor }).ask(REQUEST);
      expect(allowed.kind).toBe('answered');
      if (allowed.kind !== 'answered') return;
      expect(allowed.text).toBe('Only the snapshot was read.');
      expect(allowed.usage.inputTokens).toBeNull();
      expect(allowed.usage.outputTokens).toBeNull();
      expect(allowed.usage.costUsd).toBeNull();
    }
  });

  it('maps empty output, busy, timeout, quota, malformed output and a throwing writer to reason codes', async () => {
    const empty = await makeAdapter({
      executor: new FakeExecutor(() => success('')),
    }).ask(REQUEST);
    expect(empty).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'empty' });

    const busy = await makeAdapter({
      executor: new FakeExecutor(() => ({ exitCode: 75, signal: null, stdout: '', stderr: 'busy' })),
    }).ask(REQUEST);
    expect(busy).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'transport' });

    const timedOut = await makeAdapter({
      executor: new FakeExecutor(() => ({
        exitCode: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        errorCode: 'timeout',
      })),
    }).ask(REQUEST);
    expect(timedOut).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'timeout' });

    const quotaWithoutExit = await makeAdapter({
      executor: new FakeExecutor(() => ({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: 'HTTP 429 Too Many Requests',
      })),
    }).ask(REQUEST);
    expect(quotaWithoutExit).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'quota' });

    const rateLimited = await makeAdapter({
      executor: new FakeExecutor(() => ({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'HTTP 429 Too Many Requests',
      })),
    }).ask(REQUEST);
    expect(rateLimited).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'quota' });

    const paymentRequired = await makeAdapter({
      executor: new FakeExecutor(() =>
        success(`${JSON.stringify({ type: 'error', error: { statusCode: 402 } })}\n`),
      ),
    }).ask(REQUEST);
    expect(paymentRequired).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'quota' });

    const failedWithQuotaEvent = await makeAdapter({
      executor: new FakeExecutor(() => ({
        exitCode: 1,
        signal: null,
        stdout: `${JSON.stringify({ type: 'error', error: { statusCode: 429 } })}\n`,
        stderr: '',
      })),
    }).ask(REQUEST);
    expect(failedWithQuotaEvent).toEqual({
      kind: 'unavailable',
      seatId: SEAT_ID,
      reason: 'quota',
    });

    const malformed = await makeAdapter({
      executor: new FakeExecutor(() => success('{not-json\n')),
    }).ask(REQUEST);
    expect(malformed).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });

    const failed = await makeAdapter({
      executor: new FakeExecutor(() => ({ exitCode: 1, signal: null, stdout: '', stderr: 'failed' })),
    }).ask(REQUEST);
    expect(failed).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });

    const executor = new FakeExecutor();
    const throwingWriter = await makeAdapter({
      executor,
      writeSnapshot: async () => {
        throw new Error('writer failed');
      },
    }).ask(REQUEST);
    expect(throwingWriter).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'transport' });
    expect(executor.calls).toHaveLength(0);
  });

  it('captures usage, reports missing numbers as null and measures the duration', async () => {
    // A clock the executor moves by exactly 5 ms: the measured duration does not depend on the machine's load.
    vi.useFakeTimers({ toFake: ['Date'] });
    const measured = await makeAdapter({
      executor: new FakeExecutor(async () => {
        vi.advanceTimersByTime(5);
        return success(stream({ text: 'Measured.', inputTokens: 123, outputTokens: 45, costUsd: 0.25 }));
      }),
    }).ask(REQUEST);
    vi.useRealTimers();

    expect(measured.kind).toBe('answered');
    if (measured.kind !== 'answered') return;
    expect(measured.usage.inputTokens).toBe(123);
    expect(measured.usage.outputTokens).toBe(45);
    expect(measured.usage.costUsd).toBe(0.25);
    expect(measured.usage.durationMs).not.toBeNull();
    expect(measured.usage.durationMs).toBe(5);

    const missing = await makeAdapter({
      executor: new FakeExecutor(() => success(stream({ text: 'Partial usage.', inputTokens: 9 }))),
    }).ask(REQUEST);
    expect(missing.kind).toBe('answered');
    if (missing.kind !== 'answered') return;
    expect(missing.usage.inputTokens).toBe(9);
    expect(missing.usage.outputTokens).toBeNull();
    expect(missing.usage.costUsd).toBeNull();
  });

  it('refuses a second concurrent ask for the same scratch worktree', async () => {
    let release: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = new FakeExecutor(async () => {
      markStarted?.();
      await gate;
      return success(answerStream());
    });
    const writeSnapshot = vi.fn(async (_scratchDir: string, _content: string) => Promise.resolve());
    const firstAdapter = makeAdapter({ executor, writeSnapshot });
    const secondExecutor = new FakeExecutor();
    const secondWriter = vi.fn(async (_scratchDir: string, _content: string) => Promise.resolve());
    const secondAdapter = makeAdapter({ executor: secondExecutor, writeSnapshot: secondWriter });

    const first = firstAdapter.ask(REQUEST);
    await started;
    const second = await secondAdapter.ask(REQUEST);

    expect(second).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'transport' });
    expect(executor.calls).toHaveLength(1);
    expect(secondExecutor.calls).toHaveLength(0);
    expect(writeSnapshot).toHaveBeenCalledTimes(1);
    expect(secondWriter).not.toHaveBeenCalled();

    release?.();
    const firstResult = await first;
    expect(firstResult.kind).toBe('answered');
  });
});

describe('OpencodeOrchestratorModelAdapter agent permissions', () => {
  const refusedWith = async (rules: unknown, id?: string) => {
    const executor = new FakeExecutor(() => success(answerStream()));
    const writeSnapshot = vi.fn(async (_dir: string, _content: string) => Promise.resolve());
    const adapter = makeAdapter({ executor, writeSnapshot, readAgents: async () => agentList(rules, id) });
    const result = await adapter.ask(REQUEST);
    return { result, executor, writeSnapshot };
  };

  it('asks the server for the agent permissions before every call and runs only for a read-only agent', async () => {
    const readAgents = vi.fn(async (_dir: string) => agentList(READ_ONLY_RULES));
    const executor = new FakeExecutor(() => success(answerStream()));
    const adapter = makeAdapter({ executor, readAgents });
    expect((await adapter.ask(REQUEST)).kind).toBe('answered');
    expect((await adapter.ask(REQUEST)).kind).toBe('answered');
    expect(readAgents).toHaveBeenCalledTimes(2);
    expect(readAgents).toHaveBeenCalledWith(SCRATCH_DIR);
    expect(executor.calls).toHaveLength(2);
  });

  it.each([
    ['an agent that allows everything', [{ action: '*', resource: '*', effect: 'allow' }]],
    ['no broad deny rule', [{ action: 'read', resource: '*', effect: 'allow' }]],
    ['a later rule that allows execute', [...READ_ONLY_RULES, { action: 'execute', resource: '*', effect: 'allow' }]],
    ['a later rule that asks for edit', [...READ_ONLY_RULES, { action: 'edit', resource: '*', effect: 'ask' }]],
    ['a later allow on a narrower resource', [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }, { action: 'edit', resource: 'docs/*', effect: 'allow' }]],
    ['a custom tool allowed after the broad deny', [...READ_ONLY_RULES, { action: 'my-tool', resource: '*', effect: 'allow' }]],
    ['an empty permission list', []],
    ['a missing permission list', undefined],
    ['a malformed rule', [{ action: '*', resource: '*', effect: 'maybe' }]],
  ])('refuses %s without writing or running anything', async (_name, rules) => {
    const { result, executor, writeSnapshot } = await refusedWith(rules);
    expect(result).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    expect(executor.calls).toHaveLength(0);
    expect(writeSnapshot).not.toHaveBeenCalled();
  });

  it('refuses an agent the server does not list and a list that is not a list', async () => {
    expect((await refusedWith(READ_ONLY_RULES, 'someone-else')).result).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    for (const body of [null, 'x', 7, { data: 'x' }, {}]) {
      const executor = new FakeExecutor(() => success(answerStream()));
      const adapter = makeAdapter({ executor, readAgents: async () => body });
      expect(await adapter.ask(REQUEST)).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
      expect(executor.calls).toHaveLength(0);
    }
  });

  it('maps a list that cannot be read to transport and one that never answers to timeout', async () => {
    const executor = new FakeExecutor(() => success(answerStream()));
    const failing = makeAdapter({ executor, readAgents: async () => { throw new Error('connection refused with a secret-looking token abc123'); } });
    const failed = await failing.ask(REQUEST);
    expect(failed).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'transport' });
    expect(JSON.stringify(failed)).not.toContain('abc123');
    vi.useFakeTimers();
    try {
      const hanging = makeAdapter({ executor, scratchDir: '/lane-host/scratch/hanging-read', timeoutMs: 20, readAgents: () => new Promise<unknown>(() => undefined) });
      const pending = hanging.ask(REQUEST);
      await vi.advanceTimersByTimeAsync(21);
      expect(await pending).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'timeout' });
      expect(executor.calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks again when a cold server answers an empty list, up to three more times', async () => {
    const answers = [{ data: [] }, [], agentList(READ_ONLY_RULES)];
    const readAgents = vi.fn(async (_dir: string) => answers.shift());
    const sleep = vi.fn(async (_ms: number) => undefined);
    const executor = new FakeExecutor(() => success(answerStream()));
    const wide = { ...REQUEST, timeoutMs: 60_000 };
    const adapter = makeAdapter({ executor, readAgents, sleep, timeoutMs: 60_000 });
    expect((await adapter.ask(wide)).kind).toBe('answered');
    expect(readAgents).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const alwaysEmpty = vi.fn(async (_dir: string) => ({ data: [] }));
    const refused = makeAdapter({ executor, readAgents: alwaysEmpty, sleep, timeoutMs: 60_000 });
    expect(await refused.ask(wide)).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    expect(alwaysEmpty).toHaveBeenCalledTimes(4);
    // A non-empty list is judged at once: no further ask.
    const permissive = vi.fn(async (_dir: string) => agentList([{ action: '*', resource: '*', effect: 'allow' }]));
    await makeAdapter({ executor, readAgents: permissive, sleep }).ask(REQUEST);
    expect(permissive).toHaveBeenCalledTimes(1);
  });

  it('refuses at construction without an agent list reader', () => {
    expect(() => new OpencodeOrchestratorModelAdapter({
      seatId: SEAT_ID, model: MODEL, agent: AGENT, scratchDir: SCRATCH_DIR,
      host: { transport: 'ssh', sshAlias: 'lane-host', remotePort: 4_096, authFile: null },
      executor: new FakeExecutor(), writeSnapshot: async () => undefined, timeoutMs: 1_000,
    } as never)).toThrow('readAgents is required');
  });

  it('matches permission patterns the way the server does', () => {
    expect(permissionsAreReadOnly(READ_ONLY_RULES)).toBe(true);
    expect(permissionsAreReadOnly([{ action: '*', resource: '*', effect: 'deny' }])).toBe(true);
    expect(permissionsAreReadOnly([{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }, { action: 'ex?cute', resource: '*', effect: 'allow' }])).toBe(false);
    expect(permissionsAreReadOnly([{ action: '*', resource: '*', effect: 'deny' }, { action: 'e*', resource: '*', effect: 'allow' }])).toBe(false);
  });
});

describe('OpencodeOrchestratorModelAdapter bounds', () => {
  it('refuses an answer larger than the bound and a stream with too many events', async () => {
    const big = makeAdapter({ executor: new FakeExecutor(() => success(stream({ text: 'x'.repeat(1024 * 1024 + 1) }))) });
    expect(await big.ask(REQUEST)).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    const many = makeAdapter({ executor: new FakeExecutor(() => success('{"type":"step_start"}\n'.repeat(100_001))) });
    expect(await many.ask(REQUEST)).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
  });

  it('never returns an empty or malformed answer as a clean result', async () => {
    for (const stdout of ['', '\n', 'not json\n', '{"type":"step_start"}\n', stream({ text: '   ' })]) {
      const result = await makeAdapter({ executor: new FakeExecutor(() => success(stdout)) }).ask(REQUEST);
      expect(result.kind).toBe('unavailable');
    }
  });

  it('sums the usage of every step and reports a field unknown when one step lacks it', async () => {
    const two = [
      stream({ text: 'A', inputTokens: 10, outputTokens: 2, costUsd: 0.5 }),
      stream({ inputTokens: 5, outputTokens: 3, costUsd: 0.25 }),
    ].join('');
    const summed = await makeAdapter({ executor: new FakeExecutor(() => success(two)) }).ask(REQUEST);
    if (summed.kind !== 'answered') throw new Error('the tick did not answer');
    expect(summed.usage.inputTokens).toBe(15);
    expect(summed.usage.outputTokens).toBe(5);
    expect(summed.usage.costUsd).toBe(0.75);

    const partial = [
      stream({ text: 'A', inputTokens: 10, outputTokens: 2, costUsd: 0.5 }),
      stream({ inputTokens: 5, outputTokens: 3 }),
    ].join('');
    const unknownCost = await makeAdapter({ executor: new FakeExecutor(() => success(partial)) }).ask(REQUEST);
    if (unknownCost.kind !== 'answered') throw new Error('the tick did not answer');
    expect(unknownCost.usage.inputTokens).toBe(15);
    expect(unknownCost.usage.costUsd).toBeNull();
  });

  it('shares one deadline between the agent-list reads, their waits and the run', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let reads = 0;
      const executor = new FakeExecutor(() => success(answerStream()));
      const adapter = makeAdapter({
        executor,
        timeoutMs: 5_000,
        readAgents: async () => {
          reads += 1;
          return { data: [] };
        },
        sleep: async (ms) => {
          vi.advanceTimersByTime(ms);
        },
      });

      const result = await adapter.ask({ ...REQUEST, timeoutMs: 5_000 });

      expect(result).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'timeout' });
      expect(reads).toBe(2);
      expect(executor.calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the run only what is left of the call deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const executor = new FakeExecutor(() => success(answerStream()));
      const adapter = makeAdapter({
        executor,
        timeoutMs: 20_000,
        readAgents: async () => {
          vi.advanceTimersByTime(8_000);
          return agentList(READ_ONLY_RULES);
        },
      });

      await adapter.ask({ ...REQUEST, timeoutMs: 12_000 });

      expect(executor.calls).toHaveLength(1);
      expect(executor.calls[0]?.options?.timeoutMs).toBe(4_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a quota status on a failed run only, and never a bare number', async () => {
    const failed = (stderr: string) =>
      makeAdapter({ executor: new FakeExecutor(() => ({ exitCode: 1, signal: null, stdout: '', stderr })) }).ask(REQUEST);
    expect(await failed('copied 429 bytes in 402 ms')).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    expect(await failed('listening on port 4290')).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'refused' });
    expect(await failed('status: 429')).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'quota' });
    const clean = await makeAdapter({
      executor: new FakeExecutor(() => ({ exitCode: 0, signal: null, stdout: answerStream(), stderr: 'HTTP 429 Too Many Requests' })),
    }).ask(REQUEST);
    expect(clean.kind).toBe('answered');
  });

  it('types an executor that throws, and a spawn error, as transport', async () => {
    const thrown = await makeAdapter({
      executor: new FakeExecutor(() => {
        throw new Error('the host is unreachable');
      }),
    }).ask(REQUEST);
    expect(thrown).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'transport' });
  });

  it('bounds a retry wait that never settles, and an executor that never answers', async () => {
    vi.useFakeTimers();
    try {
      const stuckSleep = makeAdapter({
        scratchDir: '/lane-host/scratch/stuck-sleep',
        timeoutMs: 10_000,
        readAgents: async () => ({ data: [] }),
        sleep: () => new Promise<void>(() => undefined),
      }).ask({ ...REQUEST, timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await stuckSleep).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'timeout' });

      const hungExecutor: CommandExecutorPort = { run: () => new Promise<CommandRunResult>(() => undefined) };
      const stuckRun = makeAdapter({ executor: hungExecutor, timeoutMs: 10_000, scratchDir: '/lane-host/scratch/stuck-run' }).ask({ ...REQUEST, timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await stuckRun).toEqual({ kind: 'unavailable', seatId: SEAT_ID, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts every finished step: usage is known only when every step reported every field', async () => {
    const full = (text?: string) => stream({ ...(text === undefined ? {} : { text }), inputTokens: 10, outputTokens: 2, costUsd: 0.5 });
    const bare = (text?: string) => stream(text === undefined ? {} : { text });
    const usageOf = async (steps: string[]) => {
      const result = await makeAdapter({ executor: new FakeExecutor(() => success(steps.join(''))) }).ask(REQUEST);
      if (result.kind !== 'answered') throw new Error('the tick did not answer');
      return result.usage;
    };
    const unknown = { inputTokens: null, outputTokens: null, costUsd: null };
    // No usage in the first, the middle or the last of three steps: unknown, never the partial sum.
    for (const steps of [
      [bare('A'), full(), full()],
      [full('A'), bare(), full()],
      [full('A'), full(), bare()],
    ]) {
      expect(await usageOf(steps)).toMatchObject(unknown);
    }
    // Every step reported everything: the sum.
    expect(await usageOf([full('A'), full(), full()])).toMatchObject({ inputTokens: 30, outputTokens: 6, costUsd: 1.5 });
    // No step finished at all: unknown.
    const noStep = await makeAdapter({
      executor: new FakeExecutor(() => success(`${JSON.stringify({ type: 'text', text: 'A' })}\n`)),
    }).ask(REQUEST);
    if (noStep.kind !== 'answered') throw new Error('the tick did not answer');
    expect(noStep.usage).toMatchObject(unknown);
  });
});

