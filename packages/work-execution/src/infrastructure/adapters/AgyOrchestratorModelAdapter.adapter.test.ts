import { afterEach, describe, expect, test, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunErrorCode,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  OrchestratorModelResult,
  OrchestratorModelUnavailableReason,
} from '../../application/ports/out/OrchestratorModelPort.out-port.js';
import { AGY_RUNNER_ENV_ALLOWLIST, resolveBundledAgyRunPath } from './AgyRunnerAdapter.adapter.js';
import { AgyOrchestratorModelAdapter, agyTickArgv } from './AgyOrchestratorModelAdapter.adapter.js';

/**
 * The agy tick adapter never runs agy: a fake executor records the argv and
 * the environment it was handed and answers with a prepared run, and a fake
 * writer records the brief the tick wrote into its scratch worktree.
 */

const SEAT = 'agy-tick';
const MODEL = 'claude-sonnet-5-5-high';
const SCRATCH = '/srv/fleet/agy-scratch/tick-1';
const IMPLEMENTER_MODEL = 'openrouter/minimax/minimax-m3.1-flash';
const PROMPT = 'Propose the next actions for this run.';
const SNAPSHOT = '{"runId":"run-1","state":"parked"}';
const TICK_ID = 'tick-1';
const TICK_BUDGET_MS = 45 * 60 * 1000;

/** The constructor's options, as the adapter takes them. */
type SeatOptions = ConstructorParameters<typeof AgyOrchestratorModelAdapter>[0];

/**
 * The adapter's own options carry no runner path: the reviewed `bin/agy-run`
 * is the only executable a tick may start. A re-added option makes this
 * constant's type `never`, which no value satisfies, so the typecheck fails.
 */
const NO_RUNNER_PATH_OPTION: 'agyRunBin' extends keyof SeatOptions ? never : true = true;

/** A prepared run the fake executor answers with. */
interface FakeRun {
  readonly exitCode: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly errorCode?: CommandRunErrorCode;
}

/** An executor that records every call and answers with the run it was built with. */
class FakeExecutor implements CommandExecutorPort {
  readonly calls: Array<{ argv: readonly string[]; options: CommandRunOptions | undefined }> = [];

  constructor(private readonly reply: FakeRun) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv: [...argv], options });
    return {
      exitCode: this.reply.exitCode,
      signal: null,
      stdout: this.reply.stdout ?? '',
      stderr: this.reply.stderr ?? '',
      ...(this.reply.errorCode !== undefined ? { errorCode: this.reply.errorCode } : {}),
    };
  }
}

/** An executor that never answers: it throws, as a broken transport does. */
class ThrowingExecutor implements CommandExecutorPort {
  async run(): Promise<CommandRunResult> {
    throw new Error('the lane host is unreachable');
  }
}

/** The writer that places the tick's brief in the scratch worktree. */
class FakeWriter {
  readonly writes: Array<{ dir: string; text: string }> = [];

  constructor(private readonly failure: Error | null = null) {}

  async writeBrief(dir: string, text: string): Promise<void> {
    if (this.failure !== null) throw this.failure;
    this.writes.push({ dir, text });
  }
}

/**
 * The seat's options, widened so a test can hand the constructor an option it
 * has to refuse: the adapter's own type has no such option, and the refusal
 * is about the value that reaches it, not about the type.
 */
function seatOptions(extra: Record<string, unknown> = {}): SeatOptions {
  return {
    seatId: SEAT,
    model: MODEL,
    scratchDir: SCRATCH,
    executor: new FakeExecutor({ exitCode: 0, stdout: '{"response":"a proposal"}' }),
    writeBrief: async (): Promise<void> => undefined,
    timeoutMs: TICK_BUDGET_MS,
    ...extra,
  } as unknown as SeatOptions;
}

/** One adapter over the given fake executor and writer. */
function adapterOver(
  executor: CommandExecutorPort,
  writer: FakeWriter,
  overrides: Partial<{ model: string; scratchDir: string; timeoutMs: number }> = {},
): AgyOrchestratorModelAdapter {
  return new AgyOrchestratorModelAdapter({
    seatId: SEAT,
    model: overrides.model ?? MODEL,
    scratchDir: overrides.scratchDir ?? SCRATCH,
    executor,
    writeBrief: (dir: string, text: string) => writer.writeBrief(dir, text),
    timeoutMs: overrides.timeoutMs ?? TICK_BUDGET_MS,
  });
}

/** One tick's request. */
function request(overrides: Partial<{ prompt: string; snapshotText: string; timeoutMs: number }> = {}) {
  return {
    tickId: TICK_ID,
    prompt: overrides.prompt ?? PROMPT,
    snapshotText: overrides.snapshotText ?? SNAPSHOT,
    timeoutMs: overrides.timeoutMs ?? TICK_BUDGET_MS,
  };
}

/** A run that answered with the given text. */
function answeredRun(text: string): FakeRun {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      conversation_id: 'c-1',
      status: 'SUCCESS',
      response: text,
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    }),
  };
}

/** The reason of an unavailable result, or a marker when it answered. */
function reasonOf(result: OrchestratorModelResult): OrchestratorModelUnavailableReason | 'answered' {
  return result.kind === 'answered' ? 'answered' : result.reason;
}

describe('AgyOrchestratorModelAdapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('runs agy-run in plan mode with a fixed argv', async () => {
    // A frozen clock: the run's print timeout is what is left of the budget, so no time may pass.
    vi.useFakeTimers({ toFake: ['Date'] });
    const executor = new FakeExecutor(answeredRun('a proposal'));
    const writer = new FakeWriter();
    const adapter = adapterOver(executor, writer);

    const result = await adapter.ask(request());

    expect(result.kind).toBe('answered');
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]?.argv).toEqual([
      resolveBundledAgyRunPath(),
      '--dir',
      SCRATCH,
      '--model',
      MODEL,
      '--mode',
      'plan',
      '--sandbox',
      '--timeout',
      '44m',
    ]);
    const env = executor.calls[0]?.options?.env ?? {};
    expect(Object.keys(env).every((key) => AGY_RUNNER_ENV_ALLOWLIST.includes(key))).toBe(true);
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBeUndefined();
  });

  test('writes the snapshot only into the brief file', async () => {
    const executor = new FakeExecutor(answeredRun('a proposal'));
    const writer = new FakeWriter();
    const adapter = adapterOver(executor, writer);

    await adapter.ask(request());

    expect(writer.writes).toEqual([{ dir: SCRATCH, text: `${PROMPT}\n\n${SNAPSHOT}` }]);
    const argv = (executor.calls[0]?.argv ?? []).join(' ');
    const env = executor.calls[0]?.options?.env ?? {};
    expect(argv).not.toContain(SNAPSHOT);
    expect(argv).not.toContain(PROMPT);
    expect(Object.values(env).join(' ')).not.toContain(SNAPSHOT);
    expect(Object.values(env).join(' ')).not.toContain(PROMPT);
  });

  test('refuses a flag-shaped model and any widening mode option', () => {
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ model: '--dangerously-skip-permissions' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ model: '-x' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ model: 'model with space' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ mode: 'full' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ mode: 'auto' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ agyMode: 'accept-edits' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ isolationDeclared: true }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ dangerouslySkipPermissions: true }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ sandbox: false }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ extraArgs: ['--mode', 'full'] }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ argv: ['--isolation-declared'] }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions())).not.toThrow();
  });

  test('runs the reviewed agy-run and refuses an option that names another executable', async () => {
    // The reviewed runner is the only executable a tick may start: an option
    // that names another one is refused before any process is spawned.
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ agyRunBin: '/tmp/other-runner' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ agyBin: '/tmp/other-runner' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ bin: '/tmp/other-runner' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ command: 'other-runner' }))).toThrow();
    expect(() => new AgyOrchestratorModelAdapter(seatOptions({ script: 'other-runner' }))).toThrow();
    expect(NO_RUNNER_PATH_OPTION).toBe(true);

    // The environment steers the runner neither: the argv names the reviewed
    // script by its bundled absolute path whatever the operator host carries
    // in its variables, so a substitute on the lane host's PATH is never run.
    const previous = process.env['FLEET_AGY_RUN_BIN'];
    process.env['FLEET_AGY_RUN_BIN'] = '/tmp/other-runner';
    try {
      const executor = new FakeExecutor(answeredRun('a proposal'));
      await adapterOver(executor, new FakeWriter()).ask(request());
      expect(executor.calls[0]?.argv[0]).toBe(resolveBundledAgyRunPath());
      expect(executor.calls[0]?.argv[0]).not.toBe('agy-run');
    } finally {
      if (previous === undefined) {
        delete process.env['FLEET_AGY_RUN_BIN'];
      } else {
        process.env['FLEET_AGY_RUN_BIN'] = previous;
      }
    }
  });

  test('maps exit codes, empty responses, quota signals and a throwing writer to reason codes', async () => {
    const cases: ReadonlyArray<{
      readonly run: FakeRun;
      readonly reason: OrchestratorModelUnavailableReason;
    }> = [
      { run: { exitCode: 0, stdout: '{"response":""}' }, reason: 'empty' },
      { run: { exitCode: 0, stdout: 'no json at all' }, reason: 'refused' },
      { run: { exitCode: 1, stderr: 'agy-run: agy is not on PATH' }, reason: 'refused' },
      { run: { exitCode: 3, stderr: 'agy-run: a lane is running' }, reason: 'refused' },
      { run: { exitCode: 4, stderr: 'AGY_ERROR: model or agent error' }, reason: 'refused' },
      { run: { exitCode: 5, stderr: 'agy-run: denied actions' }, reason: 'refused' },
      { run: { exitCode: 6, stderr: 'agy-run: the lane widened its own settings' }, reason: 'refused' },
      { run: { exitCode: 75, stderr: 'agy-run: refused, another lane runs here' }, reason: 'transport' },
      { run: { exitCode: 124 }, reason: 'timeout' },
      { run: { exitCode: 137 }, reason: 'refused' },
      { run: { exitCode: 129 }, reason: 'refused' },
      { run: { exitCode: 130 }, reason: 'refused' },
      { run: { exitCode: 143 }, reason: 'refused' },
      { run: { exitCode: 2, stderr: 'agy-run: usage error' }, reason: 'refused' },
      { run: { exitCode: null, errorCode: 'timeout' }, reason: 'timeout' },
      { run: { exitCode: null, errorCode: 'spawn-error' }, reason: 'transport' },
      { run: { exitCode: 1, stderr: 'quota exceeded 429' }, reason: 'quota' },
      { run: { exitCode: 4, stderr: 'AGY_ERROR: resource-exhausted' }, reason: 'quota' },
    ];

    for (const testCase of cases) {
      const result = await adapterOver(new FakeExecutor(testCase.run), new FakeWriter()).ask(request());
      expect(result.kind).toBe('unavailable');
      expect(reasonOf(result)).toBe(testCase.reason);
    }

    const failingWriter = new FakeWriter(new Error('the scratch worktree is gone'));
    const writerResult = await adapterOver(
      new FakeExecutor(answeredRun('a proposal')),
      failingWriter,
    ).ask(request());
    expect(writerResult.kind).toBe('unavailable');
    expect(reasonOf(writerResult)).toBe('transport');

    const executorResult = await adapterOver(new ThrowingExecutor(), new FakeWriter()).ask(request());
    expect(executorResult.kind).toBe('unavailable');
    expect(reasonOf(executorResult)).toBe('transport');
  });

  test('captures usage, reports missing numbers as null and measures the duration', async () => {
    const executor = new FakeExecutor(answeredRun('a proposal'));
    const writer = new FakeWriter();

    const result = await adapterOver(executor, writer).ask(request());

    expect(result.kind).toBe('answered');
    if (result.kind !== 'answered') throw new Error('the tick answered');
    expect(result.usage.inputTokens).toBe(5);
    expect(result.usage.outputTokens).toBe(1);
    expect(result.usage.costUsd).toBeNull();
    expect(typeof result.usage.durationMs).toBe('number');
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);

    const partial = new FakeExecutor({
      exitCode: 0,
      stdout: JSON.stringify({ response: 'a proposal', usage: { total_tokens: 6 } }),
    });
    const partialResult = await adapterOver(partial, new FakeWriter()).ask(request());
    expect(partialResult.kind).toBe('answered');
    if (partialResult.kind !== 'answered') throw new Error('the tick answered');
    expect(partialResult.usage.inputTokens).toBeNull();
    expect(partialResult.usage.outputTokens).toBeNull();
    expect(partialResult.usage.costUsd).toBeNull();
    expect(typeof partialResult.usage.durationMs).toBe('number');
  });

  test('accepts a model that is also an implementer model', async () => {
    const executor = new FakeExecutor(answeredRun('a proposal'));
    const writer = new FakeWriter();
    const adapter = adapterOver(executor, writer, { model: IMPLEMENTER_MODEL });

    const result = await adapter.ask(request());

    expect(result.kind).toBe('answered');
    expect(executor.calls[0]?.argv).toContain(IMPLEMENTER_MODEL);
    expect(executor.calls[0]?.argv).toContain('--mode');
    expect(executor.calls[0]?.argv).toContain('plan');
  });

  test('never lets a request lengthen the seat budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const executor = new FakeExecutor(answeredRun('a proposal'));
    const adapter = adapterOver(executor, new FakeWriter(), { timeoutMs: 10 * 60 * 1000 });

    await adapter.ask(request({ timeoutMs: 6 * 60 * 60 * 1000 }));
    await adapter.ask(request({ timeoutMs: 2 * 60 * 1000 }));

    // The run's limit is the bound minus the abort's 30 s reserve, rounded down to whole minutes for agy-run.
    expect(executor.calls[0]?.options?.timeoutMs).toBe(10 * 60 * 1000 - 30_000);
    expect(executor.calls[0]?.argv).toContain('9m');
    expect(executor.calls[1]?.options?.timeoutMs).toBe(2 * 60 * 1000 - 30_000);
    expect(executor.calls[1]?.argv).toContain('1m');
  });

  test('treats a malformed or empty answer as unavailable, never as an empty proposal', async () => {
    const malformed = ['not json at all', '[]', '"text"', '{"response":42}', '{"response":"   "}', '{}'];
    for (const stdout of malformed) {
      const adapter = adapterOver(new FakeExecutor({ exitCode: 0, stdout }), new FakeWriter());
      const result = await adapter.ask(request());
      expect(result.kind).toBe('unavailable');
    }
  });

  test('types an empty answer as empty and an answer over 1 MiB as refused', async () => {
    const blank = ['', '   ', '{"response":""}', '{"response":"  \\n "}'];
    for (const stdout of blank) {
      const result = await adapterOver(new FakeExecutor({ exitCode: 0, stdout }), new FakeWriter()).ask(request());
      expect(reasonOf(result)).toBe('empty');
    }
    const edge = 'a'.repeat(1024 * 1024);
    const atLimit = await adapterOver(new FakeExecutor(answeredRun(edge)), new FakeWriter()).ask(request());
    expect(atLimit.kind).toBe('answered');
    const over = await adapterOver(new FakeExecutor(answeredRun(`${edge}a`)), new FakeWriter()).ask(request());
    expect(reasonOf(over)).toBe('refused');
    const wide = await adapterOver(new FakeExecutor(answeredRun('é'.repeat(600 * 1024))), new FakeWriter()).ask(request());
    expect(reasonOf(wide)).toBe('refused');
  });

  test('types an ssh failure as transport before any quota text, and reads quota text only from stderr', async () => {
    const sshTimeout = new FakeExecutor({ exitCode: 255, stderr: 'ssh: connect to host lane: Connection timed out' });
    expect(reasonOf(await adapterOver(sshTimeout, new FakeWriter()).ask(request()))).toBe('transport');
    const sshQuota = new FakeExecutor({ exitCode: 255, stderr: 'Connection reset; 429 too many requests' });
    expect(reasonOf(await adapterOver(sshQuota, new FakeWriter()).ask(request()))).toBe('transport');
    const fromStderr = new FakeExecutor({ exitCode: 1, stderr: 'agy: 429 too many requests' });
    expect(reasonOf(await adapterOver(fromStderr, new FakeWriter()).ask(request()))).toBe('quota');
    const fromAnswer = new FakeExecutor({ exitCode: 1, stdout: '{"response":"quota exceeded rate limit"}', stderr: '' });
    expect(reasonOf(await adapterOver(fromAnswer, new FakeWriter()).ask(request()))).toBe('refused');
  });

  test('ends the remote run when the budget is spent and keeps agy-run inside the budget', async () => {
    // A frozen clock: the print timeout is whole minutes of what is left, so no time may pass.
    vi.useFakeTimers({ toFake: ['Date'] });
    const executor = new FakeExecutor({ exitCode: null, errorCode: 'timeout' });
    const adapter = adapterOver(executor, new FakeWriter(), { timeoutMs: 150_000 });

    const result = await adapter.ask(request({ timeoutMs: 150_000 }));

    expect(reasonOf(result)).toBe('timeout');
    expect(executor.calls).toHaveLength(2);
    expect(executor.calls[0]?.argv).toContain('2m');
    expect(executor.calls[1]?.argv).toEqual([resolveBundledAgyRunPath(), '--abort', '--dir', SCRATCH]);
    expect(executor.calls[1]?.options?.timeoutMs).toBeLessThanOrEqual(60_000);
    const slow = new FakeExecutor({ exitCode: 0, stdout: '{"response":"x"}' });
    await adapterOver(slow, new FakeWriter(), { timeoutMs: 119_999 }).ask(request({ timeoutMs: 119_999 }));
    expect(slow.calls).toHaveLength(1);
    expect(slow.calls[0]?.argv).toContain('1m');
    expect(() => adapterOver(slow, new FakeWriter(), { timeoutMs: 59_999 })).toThrow();
  });

  test('kills the process tree, bounds the output and types an overflow as refused', async () => {
    const executor = new FakeExecutor({ exitCode: null, errorCode: 'max-buffer' });
    const result = await adapterOver(executor, new FakeWriter()).ask(request());
    expect(reasonOf(result)).toBe('refused');
    expect(executor.calls[0]?.options?.killProcessTree).toBe(true);
    expect(executor.calls[0]?.options?.maxBufferBytes).toBe(64 * 1024 * 1024);
    expect(executor.calls).toHaveLength(2);
    expect(executor.calls[1]?.argv).toContain('--abort');
  });

  test('reports a cost value that is present', async () => {
    const stdout = JSON.stringify({ response: 'a proposal', usage: { input_tokens: 5, output_tokens: 1, cost_usd: 0.25 } });
    const result = await adapterOver(new FakeExecutor({ exitCode: 0, stdout }), new FakeWriter()).ask(request());
    if (result.kind !== 'answered') throw new Error('the tick did not answer');
    expect(result.usage.costUsd).toBe(0.25);
    const zero = JSON.stringify({ response: 'a proposal', usage: { cost_usd: 0 } });
    const free = await adapterOver(new FakeExecutor({ exitCode: 0, stdout: zero }), new FakeWriter()).ask(request());
    if (free.kind !== 'answered') throw new Error('the tick did not answer');
    expect(free.usage.costUsd).toBe(0);
  });

  test('starts nothing when less than a minute is left after the writer, and rounds the remote limit down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const slowWriter = async (): Promise<void> => {
      vi.advanceTimersByTime(2);
    };
    const tooLate = new FakeExecutor(answeredRun('a proposal'));
    const late = new AgyOrchestratorModelAdapter({
      seatId: SEAT,
      model: MODEL,
      scratchDir: SCRATCH,
      executor: tooLate,
      writeBrief: slowWriter,
      timeoutMs: TICK_BUDGET_MS,
    });
    expect(reasonOf(await late.ask(request({ timeoutMs: 90_001 })))).toBe('timeout');
    expect(tooLate.calls).toHaveLength(0);

    const justEnough = new FakeExecutor(answeredRun('a proposal'));
    const enough = new AgyOrchestratorModelAdapter({
      seatId: SEAT,
      model: MODEL,
      scratchDir: SCRATCH,
      executor: justEnough,
      writeBrief: async (): Promise<void> => undefined,
      timeoutMs: TICK_BUDGET_MS,
    });
    expect((await enough.ask(request({ timeoutMs: 90_000 }))).kind).toBe('answered');
    expect(justEnough.calls[0]?.argv).toContain('1m');
    expect(justEnough.calls[0]?.options?.timeoutMs).toBe(60_000);

    for (const remainingMs of [60_000, 60_001, 119_999, 120_000, 179_999, 45 * 60_000]) {
      const argv = agyTickArgv({ scratchDir: SCRATCH, model: MODEL, timeoutMs: remainingMs });
      const minutes = Number.parseInt(argv[argv.length - 1] ?? '', 10);
      expect(minutes * 60_000).toBeLessThanOrEqual(remainingMs);
    }
  });

  test('bounds an executor that ignores its own timeout', async () => {
    vi.useFakeTimers();
    const hung: CommandExecutorPort = { run: () => new Promise<CommandRunResult>(() => undefined) };
    const adapter = adapterOver(hung, new FakeWriter(), { timeoutMs: 120_000, scratchDir: '/srv/fleet/agy-scratch/hung-1' });
    const pending = adapter.ask(request({ timeoutMs: 120_000 }));
    await vi.advanceTimersByTimeAsync(121_000 + 31_000);
    expect(reasonOf(await pending)).toBe('timeout');
  });

  test('returns within the bound with a hung run and a hung abort', async () => {
    vi.useFakeTimers();
    const calls: Array<readonly string[]> = [];
    const hung: CommandExecutorPort = {
      run: (argv) => {
        calls.push([...argv]);
        return new Promise<CommandRunResult>(() => undefined);
      },
    };
    const bound = 150_000;
    const adapter = adapterOver(hung, new FakeWriter(), { timeoutMs: bound, scratchDir: '/srv/fleet/agy-scratch/hung-2' });
    const startedAt = Date.now();
    let settledAt: number | null = null;
    const pending = adapter.ask(request({ timeoutMs: bound })).then((result) => {
      settledAt = Date.now();
      return result;
    });
    for (let step = 0; step < 200 && settledAt === null; step += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(reasonOf(await pending)).toBe('timeout');
    // The run, then exactly one abort, and the abort names the remote session (the scratch worktree).
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([resolveBundledAgyRunPath(), '--abort', '--dir', '/srv/fleet/agy-scratch/hung-2']);
    // The run and the abort never settled: the scratch directory stays held, a second call is refused at once.
    const again = await adapter.ask(request({ timeoutMs: bound }));
    expect(reasonOf(again)).toBe('transport');
    expect(calls).toHaveLength(2);
    expect(settledAt).not.toBeNull();
    expect((settledAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThanOrEqual(bound);
  });
});
