import { afterEach, describe, expect, test, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunErrorCode,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
} from '../../application/ports/out/OrchestratorModelPort.out-port.js';
import { AgyOrchestratorModelAdapter } from './AgyOrchestratorModelAdapter.adapter.js';
import { OpencodeOrchestratorModelAdapter } from './OpencodeOrchestratorModelAdapter.adapter.js';

/**
 * One contract, two ports: the agy and the opencode orchestrator model ports
 * must answer alike for the same situations. Each case is run against both,
 * through a fake executor; nothing here starts a process or reaches a host.
 */

type Writer = (dir: string, text: string) => Promise<void>;

/** How often each injected dependency other than the executor was used; agy has no agent list or sleep. */
interface Counts {
  writer: number;
  readAgents: number;
  sleep: number;
}

function newCounts(): Counts {
  return { writer: 0, readAgents: 0, sleep: 0 };
}

/** Nothing was started: no writer, agent-list read, sleep or executor call, on either port. */
function expectNothingStarted(counts: Counts, executor: RecordingExecutor): void {
  expect(counts).toEqual({ writer: 0, readAgents: 0, sleep: 0 });
  expect(executor.calls).toHaveLength(0);
}

interface Reply {
  readonly exitCode: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly errorCode?: CommandRunErrorCode;
  readonly throws?: boolean;
}

class RecordingExecutor implements CommandExecutorPort {
  readonly calls: Array<{ argv: readonly string[]; options: CommandRunOptions | undefined }> = [];

  constructor(private readonly reply: Reply) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv: [...argv], options });
    if (this.reply.throws === true) throw new Error('the host is unreachable');
    return {
      exitCode: this.reply.exitCode,
      signal: null,
      stdout: this.reply.stdout ?? '',
      stderr: this.reply.stderr ?? '',
      ...(this.reply.errorCode === undefined ? {} : { errorCode: this.reply.errorCode }),
    };
  }
}

/** What differs between the ports: how each one is built and how its answers look on the wire. */
interface Harness {
  readonly name: string;
  readonly make: (
    executor: CommandExecutorPort,
    seatTimeoutMs: number,
    writer: Writer,
    counts: Counts,
    scratchDir: string,
  ) => OrchestratorModelPort;
  /** A failed run whose stderr carries quota text next to what would otherwise be an empty answer. */
  readonly quotaBesideEmpty: Reply;
  readonly answered: (text: string) => Reply;
  readonly emptyAnswer: readonly Reply[];
  readonly failedWith: (stderr: string) => Reply;
}

const AGY_EMPTY_LINE = 'agy-run: agy returned an EMPTY response; that is a failed run, never a clean result';

const AGY: Harness = {
  name: 'agy',
  make: (executor, seatTimeoutMs, writer, _counts, scratchDir) =>
    new AgyOrchestratorModelAdapter({
      seatId: 'seat',
      model: 'claude-sonnet-5-5-high',
      scratchDir,
      executor,
      writeBrief: writer,
      timeoutMs: seatTimeoutMs,
    }),
  answered: (text) => ({ exitCode: 0, stdout: JSON.stringify({ response: text }) }),
  emptyAnswer: [
    { exitCode: 1, stderr: AGY_EMPTY_LINE },
    { exitCode: 0, stdout: '{"response":""}' },
  ],
  failedWith: (stderr) => ({ exitCode: 1, stderr }),
  quotaBesideEmpty: { exitCode: 1, stderr: `agy: quota exceeded\n${AGY_EMPTY_LINE}` },
};

const READ_ONLY = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
];

const OPENCODE: Harness = {
  name: 'opencode',
  make: (executor, seatTimeoutMs, writer, counts, scratchDir) =>
    new OpencodeOrchestratorModelAdapter({
      seatId: 'seat',
      model: 'openrouter/minimax/minimax-m3.1-flash',
      agent: 'orchestrator-tick',
      scratchDir,
      host: { transport: 'ssh', sshAlias: 'lane-host', remotePort: 4_096, authFile: '/run/auth.env' },
      executor,
      writeSnapshot: writer,
      timeoutMs: seatTimeoutMs,
      readAgents: async () => {
        counts.readAgents += 1;
        return { data: [{ id: 'orchestrator-tick', permissions: READ_ONLY }] };
      },
      sleep: async () => {
        counts.sleep += 1;
      },
    }),
  answered: (text) => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ type: 'text', text })}\n${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } })}\n`,
  }),
  emptyAnswer: [
    { exitCode: 0, stdout: `${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } })}\n` },
    { exitCode: 0, stdout: `${JSON.stringify({ type: 'text', text: '   ' })}\n` },
  ],
  failedWith: (stderr) => ({ exitCode: 1, stderr }),
  quotaBesideEmpty: { exitCode: 1, stderr: 'request failed: status 429' },
};

const SEAT_BUDGET_MS = 10 * 60 * 1000;

/**
 * A scratch directory of its own for every call under test: a step that never settles holds its directory
 * until the process ends, so cases must not share one.
 */
let scratchCounter = 0;
function freshScratchDir(): string {
  scratchCounter += 1;
  return `/lane/scratch/${String(scratchCounter)}`;
}

function request(timeoutMs: number = SEAT_BUDGET_MS) {
  return { tickId: 'tick-1', prompt: 'Propose the next actions.', snapshotText: '{"runs":[]}', timeoutMs };
}

async function ask(
  harness: Harness,
  reply: Reply,
  timeoutMs?: unknown,
): Promise<{
  readonly result: OrchestratorModelResult;
  readonly executor: RecordingExecutor;
  readonly counts: Counts;
}> {
  const executor = new RecordingExecutor(reply);
  const counts = newCounts();
  const writer: Writer = async () => {
    counts.writer += 1;
  };
  const asked = timeoutMs === undefined ? { ...request(), timeoutMs: undefined } : request(timeoutMs as number);
  const result = await harness.make(executor, SEAT_BUDGET_MS, writer, counts, freshScratchDir()).ask(asked as ReturnType<typeof request>);
  return { result, executor, counts };
}

function reasonOf(result: OrchestratorModelResult): string {
  return result.kind === 'answered' ? 'answered' : result.reason;
}

describe.each([AGY, OPENCODE])('the $name orchestrator model port', (harness) => {
  test('answers with the model text', async () => {
    const { result } = await ask(harness, harness.answered('a proposal'));
    expect(result.kind).toBe('answered');
    if (result.kind === 'answered') expect(result.text).toBe('a proposal');
  });

  test('types every empty answer as empty', async () => {
    for (const reply of harness.emptyAnswer) {
      expect(reasonOf((await ask(harness, reply)).result)).toBe('empty');
    }
  });

  test('refuses an answer over 1 MiB and accepts one of exactly 1 MiB', async () => {
    const limit = 'a'.repeat(1024 * 1024);
    expect(reasonOf((await ask(harness, harness.answered(limit))).result)).toBe('answered');
    expect(reasonOf((await ask(harness, harness.answered(`${limit}a`))).result)).toBe('refused');
  });

  test('keeps a clean run with quota text on stderr an answer', async () => {
    const clean = { ...harness.answered('a proposal'), stderr: 'upstream said status 429 once' };
    expect(reasonOf((await ask(harness, clean)).result)).toBe('answered');
  });

  test('types quota text beside an empty answer as quota', async () => {
    expect(reasonOf((await ask(harness, harness.quotaBesideEmpty)).result)).toBe('quota');
  });

  test('never runs longer than the caller bound and never raises it', async () => {
    // The clock is frozen, so no time passes between the bound being read and the run starting: the outcome for
    // a bound that sits exactly on a port's minimum does not depend on how loaded the machine is.
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const bound of [90_000, 30_000]) {
      const { result, executor, counts } = await ask(harness, harness.answered('a proposal'), bound);
      if (executor.calls.length === 0) {
        // One answer for "too little time", whatever the port: timeout, nothing started.
        expect(reasonOf(result)).toBe('timeout');
        expectNothingStarted(counts, executor);
      } else {
        expect(executor.calls[0]?.options?.timeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(bound);
      }
      if (bound === 90_000) {
        // Enough time for a run on both ports: it started, with the bound passed on.
        expect(executor.calls).toHaveLength(1);
        expect(result.kind).toBe('answered');
      }
    }
  });

  test('uses the seat budget only when the caller sets no bound', async () => {
    const { result, executor } = await ask(harness, harness.answered('a proposal'), undefined);
    expect(result.kind).toBe('answered');
    expect(executor.calls[0]?.options?.timeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(SEAT_BUDGET_MS);
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5000', null])(
    'answers timeout at once and starts nothing for the unusable bound %s',
    async (bound) => {
      const { result, executor, counts } = await ask(harness, harness.answered('a proposal'), bound);
      expect(reasonOf(result)).toBe('timeout');
      // Every injected dependency, on both ports: the writer, the agent list, the sleep and the executor.
      expectNothingStarted(counts, executor);
    },
  );

  test('answers timeout for a writer that never finishes, and runs nothing', async () => {
    vi.useFakeTimers();
    const executor = new RecordingExecutor(harness.answered('a proposal'));
    const hung: Writer = () => new Promise<void>(() => undefined);
    const counts = newCounts();
    const pending = harness.make(executor, SEAT_BUDGET_MS, hung, counts, freshScratchDir()).ask(request());
    await vi.advanceTimersByTimeAsync(SEAT_BUDGET_MS + 1_000);
    expect(reasonOf(await pending)).toBe('timeout');
    expect(counts.sleep).toBe(0);
    expect(executor.calls).toHaveLength(0);
  });

  test('gives the run only what is left after a slow writer', async () => {
    vi.useFakeTimers();
    const executor = new RecordingExecutor(harness.answered('a proposal'));
    const slow: Writer = async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    };
    const result = await harness.make(executor, SEAT_BUDGET_MS, slow, newCounts(), freshScratchDir()).ask(request());
    expect(result.kind).toBe('answered');
    expect(executor.calls[0]?.options?.timeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      SEAT_BUDGET_MS - 120_000,
    );
  });
});

describe.each([AGY, OPENCODE])('the $name port takes only a scratch directory in its own normalised form', (harness) => {
  test.each([
    '/lane/scratch/job/',
    '/lane/scratch/./job',
    '/lane/scratch//job',
    '/lane/scratch/job/..',
    '/lane/scratch/../job',
    'lane/scratch/job',
    './job',
    '/',
    '',
    ' /lane/scratch/job',
    '/lane/scratch/job ',
    '/lane/scratch/job\u0000',
    '/lane/scratch/job\n',
    '/lane/scratch/job\u007f',
  ])('refuses %j when it is built', (scratchDir) => {
    const executor = new RecordingExecutor({ exitCode: 0 });
    expect(() => harness.make(executor, SEAT_BUDGET_MS, async () => undefined, newCounts(), scratchDir)).toThrow();
  });

  test('accepts the clean form', () => {
    const executor = new RecordingExecutor({ exitCode: 0 });
    expect(() => harness.make(executor, SEAT_BUDGET_MS, async () => undefined, newCounts(), '/lane/scratch/clean')).not.toThrow();
  });
});

describe.each([AGY, OPENCODE])('the $name port holds its scratch directory until every step has settled', (harness) => {
  function lateWriterCase() {
    vi.useFakeTimers();
    const executor = new RecordingExecutor(harness.answered('a proposal'));
    const counts = newCounts();
    const scratchDir = freshScratchDir();
    let release: () => void = () => undefined;
    const lateWrites: string[] = [];
    const lateWriter: Writer = (_dir, text) =>
      new Promise<void>((resolve) => {
        release = () => {
          lateWrites.push(text);
          resolve();
        };
      });
    const writes: string[] = [];
    const ownWriter: Writer = async (_dir, text) => {
      writes.push(text);
    };
    const first = harness.make(executor, SEAT_BUDGET_MS, lateWriter, counts, scratchDir);
    const second = harness.make(executor, SEAT_BUDGET_MS, ownWriter, newCounts(), scratchDir);
    return { executor, first, second, release: () => release(), writes, lateWrites };
  }

  test('refuses a second call while a timed-out writer is unsettled and runs it once the writer has settled', async () => {
    const { executor, first, second, release, writes } = lateWriterCase();
    const timedOut = first.ask(request());
    await vi.advanceTimersByTimeAsync(SEAT_BUDGET_MS + 1_000);
    expect(reasonOf(await timedOut)).toBe('timeout');

    // The writer is still running: a second call is refused at once and starts nothing.
    const refused = await second.ask({ ...request(), prompt: 'second' });
    expect(reasonOf(refused)).toBe('transport');
    expect(writes).toHaveLength(0);
    expect(executor.calls).toHaveLength(0);

    // The late writer settles; only then may a second call write its own brief and run.
    release();
    await vi.advanceTimersByTimeAsync(0);
    const answered = await second.ask({ ...request(), prompt: 'third' });
    expect(answered.kind).toBe('answered');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('third');
  });

  test('keeps refusing while a writer never settles', async () => {
    const { executor, first, second, writes } = lateWriterCase();
    const timedOut = first.ask(request());
    await vi.advanceTimersByTimeAsync(SEAT_BUDGET_MS + 1_000);
    expect(reasonOf(await timedOut)).toBe('timeout');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(reasonOf(await second.ask(request()))).toBe('transport');
    }
    expect(writes).toHaveLength(0);
    expect(executor.calls).toHaveLength(0);
  });
});

/**
 * The failure table: the same failed runs against both ports. A wanted
 * difference is a named row with its own expectation per port, never a gap.
 */
const FAILURES: ReadonlyArray<{
  readonly row: string;
  readonly reply: Reply;
  readonly agy: string;
  readonly opencode: string;
}> = [
  { row: 'an executor that throws', reply: { exitCode: null, throws: true }, agy: 'transport', opencode: 'transport' },
  { row: 'a spawn error', reply: { exitCode: null, errorCode: 'spawn-error' }, agy: 'transport', opencode: 'transport' },
  {
    row: 'a spawn error with quota text on stderr (the command never ran, so the text is not the provider)',
    reply: { exitCode: null, errorCode: 'spawn-error', stderr: 'request failed: status 429' },
    agy: 'transport',
    opencode: 'transport',
  },
  { row: 'no exit status and no typed cause', reply: { exitCode: null }, agy: 'transport', opencode: 'transport' },
  {
    row: 'ssh exit 255 with a connection timeout message',
    reply: { exitCode: 255, stderr: 'ssh: connect to host lane: Connection timed out' },
    agy: 'transport',
    opencode: 'transport',
  },
  { row: 'a spent budget', reply: { exitCode: null, errorCode: 'timeout' }, agy: 'timeout', opencode: 'timeout' },
  { row: 'an output overflow', reply: { exitCode: null, errorCode: 'max-buffer' }, agy: 'refused', opencode: 'refused' },
  { row: 'a failed run naming a 429 status', reply: { exitCode: 1, stderr: 'request failed: status 429' }, agy: 'quota', opencode: 'quota' },
  {
    row: 'a failed run with rate-limit wording and no status (the agy CLI gives no status; opencode does)',
    reply: { exitCode: 1, stderr: 'rate limit exceeded, retry later' },
    agy: 'quota',
    opencode: 'refused',
  },
  { row: 'a failed run with no cause', reply: { exitCode: 2, stderr: 'usage error' }, agy: 'refused', opencode: 'refused' },
];

describe('the failure table', () => {
  test.each(FAILURES)('$row', async ({ reply, agy, opencode }) => {
    expect(reasonOf((await ask(AGY, reply)).result)).toBe(agy);
    expect(reasonOf((await ask(OPENCODE, reply)).result)).toBe(opencode);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
