import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SyncWatchLogsRun } from '../../ports/in/SyncWatchLogsPort.in-port.js';
import type {
  WatchLogReadRequest,
  WatchLogReadResult,
  WatchLogSourcePort,
  WatchLogSourceRef,
  WatchLogSourceSizeResult,
} from '../../ports/out/WatchLogSourcePort.out-port.js';
import type {
  WatchLogAppendResult,
  WatchLogRemoveResult,
  WatchLogSizeResult,
  WatchLogWriterPort,
} from '../../ports/out/WatchLogWriterPort.out-port.js';
import { SyncWatchLogsUseCase } from '../SyncWatchLogsUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const SECOND_RUN_ID = 'run-01JB0000000000000000000001';
const THIRD_RUN_ID = 'run-01JB0000000000000000000002';
const FOURTH_RUN_ID = 'run-01JB0000000000000000000003';
const FIFTH_RUN_ID = 'run-01JB0000000000000000000004';
const SIXTH_RUN_ID = 'run-01JB0000000000000000000005';
const HOST = 'lane-host-1';
const WORKTREE = '/srv/fleet/worktrees/run-1';
const SESSION = 'ses_2f7a';
const NO_COUNTERS = {
  synced: 0,
  missing: 0,
  skippedByCap: 0,
  skippedByDeadline: 0,
  unsettled: 0,
  overlong: 0,
  restarted: 0,
  errors: 0,
  cut: 0,
};

type OkAnswer = Extract<WatchLogReadResult, { readonly outcome: 'ok' }>;
type SourceAnswer = WatchLogReadResult | Error;

function run(runId: string = RUN_ID, sessionId: string = SESSION): SyncWatchLogsRun {
  return { runId, host: HOST, worktreePath: WORKTREE, sessionId };
}

function okAnswer(text: string, overrides: Partial<OkAnswer> = {}): OkAnswer {
  return {
    outcome: 'ok',
    text,
    skipped: '',
    nextOffset: text.length,
    reset: false,
    misaligned: false,
    overlong: false,
    ...overrides,
  };
}

class FakeSource implements WatchLogSourcePort {
  readonly reads: WatchLogReadRequest[] = [];

  constructor(
    private readonly answer: (
      request: WatchLogReadRequest,
      call: number,
    ) => SourceAnswer | Promise<SourceAnswer>,
  ) {}

  async readNew(request: WatchLogReadRequest): Promise<WatchLogReadResult> {
    this.reads.push(request);
    const answer = await this.answer(request, this.reads.length - 1);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  }

  async sizeOf(_ref: WatchLogSourceRef): Promise<WatchLogSourceSizeResult> {
    return { outcome: 'none' };
  }
}

interface WriterOptions {
  readonly size?: (
    runId: string,
  ) => WatchLogSizeResult | Error | Promise<WatchLogSizeResult>;
  readonly append?: (
    runId: string,
    text: string,
  ) => WatchLogAppendResult | Error | Promise<WatchLogAppendResult | Error>;
  readonly remove?: (
    runId: string,
  ) => WatchLogRemoveResult | Error | Promise<WatchLogRemoveResult>;
}

class FakeWriter implements WatchLogWriterPort {
  readonly appends: { runId: string; text: string }[] = [];
  readonly removals: string[] = [];
  readonly sizes: string[] = [];
  private readonly logs = new Map<string, number>();

  constructor(private readonly options: WriterOptions = {}) {}

  async append(runId: string, text: string): Promise<WatchLogAppendResult> {
    const answer = await this.options.append?.(runId, text);
    if (answer instanceof Error) {
      throw answer;
    }
    if (answer !== undefined && answer.outcome !== 'appended') {
      return answer;
    }
    const bytes = new TextEncoder().encode(text).byteLength;
    this.logs.set(runId, (this.logs.get(runId) ?? 0) + bytes);
    this.appends.push({ runId, text });
    return { outcome: 'appended', bytes };
  }

  async size(runId: string): Promise<WatchLogSizeResult> {
    this.sizes.push(runId);
    const answer = await this.options.size?.(runId);
    if (answer instanceof Error) {
      throw answer;
    }
    if (answer !== undefined) {
      return answer;
    }
    const size = this.logs.get(runId);
    return size === undefined ? { outcome: 'absent' } : { outcome: 'ok', size };
  }

  async removeForRun(runId: string): Promise<WatchLogRemoveResult> {
    this.removals.push(runId);
    const answer = await this.options.remove?.(runId);
    if (answer instanceof Error) {
      throw answer;
    }
    if (answer !== undefined) {
      return answer;
    }
    this.logs.delete(runId);
    return { outcome: 'removed' };
  }
}

/** A source that gives the answers in order, then repeats the last. */
function scriptedSource(answers: readonly WatchLogReadResult[]): FakeSource {
  return new FakeSource((_request, call) => answers[Math.min(call, answers.length - 1)]!);
}

/** All text in the order it was written. */
function writtenText(writer: FakeWriter): string {
  return writer.appends.map((entry) => entry.text).join('');
}

const KEY_HEADER = '-----' + 'BEGIN RSA ' + 'PRIVATE KEY' + '-----';
const KEY_BODY = 'MIIEowIBAAKCAQEAx7' + 'Q'.repeat(40);

/** A source that answers with one more line for every read of a run. */
function growingSource(): FakeSource {
  return new FakeSource((request) => {
    const text = request.offset === 0 ? 'first\n' : 'second\n';
    return okAnswer(text, { nextOffset: request.offset + text.length });
  });
}

/**
 * A writer whose append stays open until it is released, with the promise
 * that reports the moment that append was started. The first append is held
 * open by default.
 */
function writerWithHeldAppend(heldAt = 1): {
  readonly writer: FakeWriter;
  readonly appendStarted: Promise<void>;
  readonly release: () => void;
} {
  let signalStarted: (() => void) | undefined;
  let releaseAppend: (() => void) | undefined;
  const appendStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let appends = 0;
  const writer = new FakeWriter({
    append: () => {
      appends += 1;
      if (appends === heldAt) {
        signalStarted?.();
        return new Promise<WatchLogAppendResult>((resolve) => {
          releaseAppend = () => resolve({ outcome: 'appended', bytes: 7 });
        });
      }
      return { outcome: 'appended', bytes: 6 };
    },
  });
  return { writer, appendStarted, release: () => releaseAppend?.() };
}

/** Lets every settled promise run its handlers, without any time passing. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('SyncWatchLogsUseCase', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('copies new lane output through the planner and the writer for each running run', async () => {
    const source = new FakeSource(() => okAnswer('the lane says hello\n'));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const result = await useCase.syncWatchLogs({ runs: [run(RUN_ID), run(SECOND_RUN_ID)] });

    expect(source.reads.map((read) => read.runId)).toEqual([RUN_ID, SECOND_RUN_ID]);
    expect(writer.appends.map((entry) => entry.text)).toEqual([
      'the lane says hello\n',
      'the lane says hello\n',
    ]);
    expect(result).toEqual({ ...NO_COUNTERS, synced: 2 });
  });

  it('never fails a run when the source or the writer fails and counts the error', async () => {
    const cases: {
      readonly label: string;
      readonly source: FakeSource;
      readonly writer: FakeWriter;
    }[] = [
      {
        label: 'the source is unavailable',
        source: new FakeSource(() => ({ outcome: 'unavailable', reason: 'command-failed' })),
        writer: new FakeWriter(),
      },
      {
        label: 'the source throws',
        source: new FakeSource(() => new Error('the lane host is gone')),
        writer: new FakeWriter(),
      },
      {
        label: 'the writer refuses the append',
        source: new FakeSource(() => okAnswer('hello\n')),
        writer: new FakeWriter({ append: () => ({ outcome: 'refused', reason: 'io-error' }) }),
      },
      {
        label: 'the writer refuses the size',
        source: new FakeSource(() => okAnswer('hello\n')),
        writer: new FakeWriter({ size: () => ({ outcome: 'refused', reason: 'io-error' }) }),
      },
      {
        label: 'the planner refuses the text',
        source: new FakeSource(() => okAnswer('a line without its feed')),
        writer: new FakeWriter(),
      },
    ];

    for (const testCase of cases) {
      const useCase = new SyncWatchLogsUseCase({
        source: testCase.source,
        writer: testCase.writer,
        nowMs: () => 0,
      });
      const result = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

      expect(result.errors, testCase.label).toBe(1);
      expect(result.synced, testCase.label).toBe(0);
      expect(testCase.writer.appends, testCase.label).toEqual([]);

      const again = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
      expect(again.errors, testCase.label).toBe(1);
      expect(
        testCase.source.reads.every((read) => read.offset === 0),
        testCase.label,
      ).toBe(true);
    }
  });

  it('treats a missing lane log as nothing to copy', async () => {
    const source = scriptedSource([
      okAnswer('before\n'),
      { outcome: 'none' },
      okAnswer('a new log\n'),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run()] });
    const result = await useCase.syncWatchLogs({ runs: [run()] });
    expect(result).toEqual({ ...NO_COUNTERS, missing: 1 });
    expect(writtenText(writer)).toBe('before\n');

    // A log that appears later is read from its start.
    await useCase.syncWatchLogs({ runs: [run()] });
    expect(source.reads.map((read) => read.offset)).toEqual([0, 7, 0]);
    expect(writtenText(writer)).toBe('before\na new log\n');
  });

  it('tells an empty lane log from a missing one', async () => {
    const source = scriptedSource([okAnswer('')]);
    const useCase = new SyncWatchLogsUseCase({ source, writer: new FakeWriter(), nowMs: () => 0 });

    expect(await useCase.syncWatchLogs({ runs: [run()] })).toEqual(NO_COUNTERS);
  });

  it('does nothing without an injected writer and source', async () => {
    const withoutBoth = await new SyncWatchLogsUseCase().syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(withoutBoth).toEqual(NO_COUNTERS);

    const writerOnly = new FakeWriter();
    const withoutSource = await new SyncWatchLogsUseCase({ writer: writerOnly }).syncWatchLogs({
      runs: [run(RUN_ID)],
    });
    expect(withoutSource).toEqual(NO_COUNTERS);
    expect(writerOnly.sizes).toEqual([]);
    expect(writerOnly.appends).toEqual([]);

    const sourceOnly = new FakeSource(() => okAnswer('hello\n'));
    const withoutWriter = await new SyncWatchLogsUseCase({ source: sourceOnly }).syncWatchLogs({
      runs: [run(RUN_ID)],
    });
    expect(withoutWriter).toEqual(NO_COUNTERS);
    expect(sourceOnly.reads).toEqual([]);
  });

  it('stops starting reads after the deadline and counts the skipped runs', async () => {
    let now = 0;
    const source = new FakeSource(() => okAnswer('hello\n'));
    const writer = new FakeWriter({
      append: () => {
        now += 1600;
        return { outcome: 'appended', bytes: 6 };
      },
    });
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => now });

    const result = await useCase.syncWatchLogs({
      runs: [run(RUN_ID), run(SECOND_RUN_ID), run(THIRD_RUN_ID), run(FOURTH_RUN_ID)],
    });

    expect(source.reads.map((read) => read.runId)).toEqual([RUN_ID, SECOND_RUN_ID]);
    expect(result.skippedByDeadline).toBe(2);
    expect(result.synced).toBe(2);
    expect(result.errors).toBe(0);
  });

  it('reads at most four runs and at most 65536 bytes per run', async () => {
    const source = new FakeSource(() => okAnswer('hello\n'));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const result = await useCase.syncWatchLogs({
      runs: [
        run(RUN_ID),
        run(SECOND_RUN_ID),
        run(THIRD_RUN_ID),
        run(FOURTH_RUN_ID),
        run(FIFTH_RUN_ID),
        run(SIXTH_RUN_ID),
      ],
    });

    expect(source.reads).toHaveLength(4);
    expect(source.reads.every((read) => read.maxBytes === 65_536)).toBe(true);
    expect(result.synced).toBe(4);
  });

  it('writes only redacted lines', async () => {
    const token = 'gh' + 'p_' + 'x'.repeat(36);
    const source = new FakeSource(() => okAnswer(`the lane printed ${token}\n`));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const written = writtenText(writer);
    expect(written).toContain('the lane printed');
    expect(written).toContain('[REDACTED:github-token]');
    expect(written).not.toContain(token);
  });

  it('keeps key lines redacted after a header in skipped text', async () => {
    const source = new FakeSource(() => okAnswer(`${KEY_BODY}\n`, { skipped: KEY_HEADER }));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const written = writtenText(writer);
    expect(written).toContain('[REDACTED:private-key-body]');
    expect(written).not.toContain(KEY_BODY);
  });

  it('starts a new session of the same run at zero', async () => {
    const source = new FakeSource((request) => {
      const text = `line at ${request.offset}\n`;
      return okAnswer(text, { nextOffset: request.offset + text.length });
    });
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_first')] });
    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });

    expect(source.reads.map((read) => read.offset)).toEqual([0, 0]);
    expect(source.reads.map((read) => read.sessionId)).toEqual(['ses_first', 'ses_second']);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['line at 0\n', 'line at 0\n']);
  });

  it('removes and copies the log again after a restart', async () => {
    const source = new FakeSource(() => okAnswer('hello\n'));
    const writer = new FakeWriter();
    const first = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await first.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(writer.removals).toEqual([]);

    // Another process wrote the log: the new instance keeps no state of it.
    const second = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });
    const result = await second.syncWatchLogs({ runs: [run(RUN_ID)] });

    expect(result.restarted).toBe(1);
    expect(writer.removals).toEqual([RUN_ID]);
    expect(source.reads.map((read) => read.offset)).toEqual([0, 0]);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['hello\n', 'hello\n']);
  });

  it('writes one sign for a line longer than several windows and keeps the line after it', async () => {
    const answers: OkAnswer[] = [
      okAnswer('', { skipped: 'x'.repeat(64), nextOffset: 64, overlong: true }),
      okAnswer('', { skipped: 'y'.repeat(64), nextOffset: 128, overlong: true }),
      okAnswer('the line after it\n', { nextOffset: 144 }),
    ];
    const source = scriptedSource(answers);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const results = [];
    for (let round = 0; round < answers.length; round += 1) {
      results.push(await useCase.syncWatchLogs({ runs: [run(RUN_ID)] }));
    }

    expect(writer.appends.map((entry) => entry.text)).toEqual([
      '[watch line dropped: too long]\n',
      'the line after it\n',
    ]);
    expect(results.reduce((sum, result) => sum + result.overlong, 0)).toBe(2);
    expect(results[2].synced).toBe(1);
  });

  it('lets one concurrent call read a run while the other counts it unsettled', async () => {
    let call = 0;
    let resolveFirst: ((answer: WatchLogReadResult) => void) | undefined;
    const source = new FakeSource(() => {
      call += 1;
      if (call === 1) {
        return new Promise<WatchLogReadResult>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return okAnswer('second\n');
    });
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const first = useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_first')] });
    const second = useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });
    const secondResult = await second;
    expect(secondResult.unsettled).toBe(1);
    expect(secondResult.synced).toBe(0);

    while (source.reads.length === 0) {
      await Promise.resolve();
    }
    resolveFirst?.(okAnswer('first\n'));
    const firstResult = await first;
    expect(firstResult.synced).toBe(1);
    expect(source.reads).toHaveLength(1);

    const third = await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });
    expect(third.synced).toBe(1);
    expect(source.reads.map((read) => read.sessionId)).toEqual(['ses_first', 'ses_second']);
    expect(source.reads.map((read) => read.offset)).toEqual([0, 0]);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['first\n', 'second\n']);
  });

  it('skips a read when setup consumes the remaining deadline', async () => {
    let now = 1000;
    const writer = new FakeWriter({
      size: () => {
        now = 4000;
        return { outcome: 'absent' };
      },
    });
    const source = new FakeSource(() => okAnswer('hello\n'));
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => now });

    const result = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    expect(writer.sizes).toHaveLength(1);
    expect(source.reads).toEqual([]);
    expect(result.skippedByDeadline).toBe(1);
    expect(result.errors).toBe(0);
  });

  it('writes a new dropped sign for the first overlong line of a new session', async () => {
    const source = new FakeSource(() =>
      okAnswer('', { skipped: 'x'.repeat(64), nextOffset: 64, overlong: true }),
    );
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_first')] });
    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });

    expect(writer.appends.map((entry) => entry.text)).toEqual([
      '[watch line dropped: too long]\n',
      '[watch line dropped: too long]\n',
    ]);
  });

  it('plans the dropped sign with the text so a refused plan appends neither', async () => {
    const answers: OkAnswer[] = [
      okAnswer('unterminated', { skipped: 'x'.repeat(64), nextOffset: 64, overlong: true }),
      okAnswer('ok\n', { skipped: 'x'.repeat(64), nextOffset: 70, overlong: true }),
    ];
    const source = scriptedSource(answers);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const failed = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(failed.errors).toBe(1);
    expect(writer.appends).toEqual([]);

    const retried = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(retried.errors).toBe(0);
    expect(retried.synced).toBe(1);
    expect(writer.appends).toEqual([
      { runId: RUN_ID, text: '[watch line dropped: too long]\nok\n' },
    ]);
  });

  it('keeps the state of a run whose copy is in flight when another call omits it', async () => {
    const source = growingSource();
    const { writer, appendStarted, release } = writerWithHeldAppend(2);
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const inFlight = useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    await appendStarted;

    const omitted = await useCase.syncWatchLogs({ runs: [] });
    expect(omitted.synced).toBe(0);

    const duringAppend = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(duringAppend.unsettled).toBe(1);
    expect(duringAppend.synced).toBe(0);
    expect(writer.removals).toEqual([]);
    expect(source.reads).toHaveLength(2);

    release();
    const finished = await inFlight;
    expect(finished.synced).toBe(1);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['first\n', 'second\n']);
    expect(writer.removals).toEqual([]);

    const after = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(after.restarted).toBe(0);
    expect(source.reads.map((read) => read.offset)).toEqual([0, 6, 13]);
  });

  it('does not write the same lane output twice when a call omits a run whose first copy is in flight', async () => {
    const source = growingSource();
    const { writer, appendStarted, release } = writerWithHeldAppend(1);
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const inFlight = useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    await appendStarted;

    await useCase.syncWatchLogs({ runs: [] });

    const duringAppend = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(duringAppend.unsettled).toBe(1);
    expect(duringAppend.synced).toBe(0);
    expect(source.reads).toHaveLength(1);
    expect(source.reads.map((read) => read.offset)).toEqual([0]);
    expect(writer.appends).toEqual([]);

    release();
    const finished = await inFlight;
    expect(finished.synced).toBe(1);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['first\n']);
  });

  it('drops the state of an omitted run once its copy has settled', async () => {
    const source = growingSource();
    const { writer, appendStarted, release } = writerWithHeldAppend(2);
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const inFlight = useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    await appendStarted;

    await useCase.syncWatchLogs({ runs: [] });
    release();
    await inFlight;

    // The entry is gone now, so the next call that names the run finds a log
    // without an entry and copies the lane output again from zero.
    const after = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(after.restarted).toBe(1);
    expect(writer.removals).toEqual([RUN_ID]);
    expect(source.reads.map((read) => read.offset)).toEqual([0, 6, 0]);
  });

  it('keeps key lines redacted after a header split across skipped pieces with an empty read between', async () => {
    const source = scriptedSource([
      okAnswer('', { skipped: KEY_HEADER.slice(0, 20), nextOffset: 20, overlong: true }),
      okAnswer('', { nextOffset: 20, misaligned: true }),
      okAnswer(`${KEY_BODY}\n`, {
        skipped: `${KEY_HEADER.slice(20)}\n`,
        nextOffset: 200,
        misaligned: true,
      }),
      okAnswer(`${KEY_BODY}\n`, { nextOffset: 300 }),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    for (let round = 0; round < 4; round += 1) {
      await useCase.syncWatchLogs({ runs: [run()] });
    }

    expect(writtenText(writer)).toBe(
      '[watch line dropped: too long]\n' + '[REDACTED:private-key-body]\n'.repeat(2),
    );
  });

  it('keeps key lines redacted when a split header ends in the text itself', async () => {
    const source = scriptedSource([
      okAnswer('', { skipped: KEY_HEADER.slice(0, 20), nextOffset: 20, overlong: true }),
      okAnswer(`${KEY_HEADER.slice(20)}\n${KEY_BODY}\n`, { nextOffset: 200 }),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run()] });
    await useCase.syncWatchLogs({ runs: [run()] });

    expect(writtenText(writer)).toContain('[REDACTED:private-key-body]');
    expect(writtenText(writer)).not.toContain(KEY_BODY);
  });

  it('writes nothing of an unexpectedly misaligned answer and reads from zero', async () => {
    const source = scriptedSource([
      okAnswer('first\n'),
      okAnswer(`${KEY_BODY}\n`, { skipped: 'rest\n', nextOffset: 90, misaligned: true }),
      okAnswer(`${KEY_HEADER}\n${KEY_BODY}\n`),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run()] });
    const replaced = await useCase.syncWatchLogs({ runs: [run()] });
    await useCase.syncWatchLogs({ runs: [run()] });

    expect(replaced).toEqual({ ...NO_COUNTERS, errors: 1 });
    expect(source.reads.map((read) => read.offset)).toEqual([0, 6, 0]);
    expect(writtenText(writer)).not.toContain(KEY_BODY);
  });

  it('starts a new session outside the key block and the long line of the old one', async () => {
    const source = scriptedSource([
      okAnswer('', { skipped: `${KEY_HEADER}abc`, nextOffset: 40, overlong: true }),
      okAnswer('plain\n'),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_first')] });
    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });

    expect(writtenText(writer)).toBe('[watch line dropped: too long]\nplain\n');
  });

  it('keeps the dropped sign inside the cap of the log', async () => {
    const cap = 2_097_152;
    const block = `${'lane '.repeat(204)}abc\n`.repeat(256);
    const answers = Array.from({ length: 8 }, (_unused, index) =>
      okAnswer(index === 7 ? block.slice(30) : block, { nextOffset: index + 1 }),
    );
    const long = { skipped: 'x'.repeat(64), overlong: true };
    const source = scriptedSource([
      ...answers,
      okAnswer('', { ...long, nextOffset: 9 }),
      okAnswer('', { ...long, nextOffset: 10 }),
    ]);
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    for (let round = 0; round < answers.length; round += 1) {
      await useCase.syncWatchLogs({ runs: [run()] });
    }
    expect(writtenText(writer)).toHaveLength(cap - 30);
    expect((await useCase.syncWatchLogs({ runs: [run()] })).cut).toBe(1);
    expect((await useCase.syncWatchLogs({ runs: [run()] })).errors).toBe(0);

    expect(writer.appends.slice(8).map((entry) => entry.text)).toEqual([
      '[watch log cut: size limit]\n',
    ]);
    expect(writtenText(writer).length).toBeLessThanOrEqual(cap);
  });

  it.each(['size', 'remove', 'read', 'append'] as const)(
    'returns at the deadline when %s never settles and starts nothing more for that run',
    async (hanging) => {
      vi.useFakeTimers();
      let started = 0;
      const hang = (): Promise<never> => {
        started += 1;
        return new Promise<never>(() => {});
      };
      const source = hanging === 'read' ? new FakeSource(hang) : growingSource();
      const writer = new FakeWriter({
        size: () => (hanging === 'size' ? hang() : { outcome: 'ok', size: 5 }),
        ...(hanging === 'remove' ? { remove: hang } : {}),
        ...(hanging === 'append' ? { append: hang } : {}),
      });
      const useCase = new SyncWatchLogsUseCase({ source, writer });

      const first = useCase.syncWatchLogs({ runs: [run()] });
      await vi.advanceTimersByTimeAsync(3000);
      expect((await first).unsettled).toBe(1);

      const reads = source.reads.length;
      const next = await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });
      expect(next).toEqual({ ...NO_COUNTERS, unsettled: 1 });
      expect(started).toBe(1);
      expect(source.reads).toHaveLength(reads);
    },
  );

  it.each([
    { late: 'appended', offsets: [0, 6], text: 'first\nsecond\n' },
    { late: 'refused', offsets: [0, 0], text: 'first\n' },
  ] as const)(
    'goes on from the right position after a late append was $late',
    async ({ late, offsets, text }) => {
      vi.useFakeTimers();
      const held: ((result: WatchLogAppendResult) => void)[] = [];
      const source = growingSource();
      const writer = new FakeWriter({
        append: () =>
          held.length === 0
            ? new Promise<WatchLogAppendResult>((resolve) => held.push(resolve))
            : { outcome: 'appended', bytes: 6 },
      });
      const useCase = new SyncWatchLogsUseCase({ source, writer });

      const first = useCase.syncWatchLogs({ runs: [run()] });
      await vi.advanceTimersByTimeAsync(3000);
      const result = await first;
      held[0]?.(
        late === 'appended'
          ? { outcome: 'appended', bytes: 6 }
          : { outcome: 'refused', reason: 'io-error' },
      );
      await flush();
      await useCase.syncWatchLogs({ runs: [run()] });

      expect(result).toEqual({ ...NO_COUNTERS, unsettled: 1 });
      expect(source.reads.map((read) => read.offset)).toEqual(offsets);
      expect(writtenText(writer)).toBe(text);
      expect(writer.removals).toEqual([]);
    },
  );

  it('never writes the answer of a read that settled late', async () => {
    vi.useFakeTimers();
    let answerLate: ((answer: WatchLogReadResult) => void) | undefined;
    const source = new FakeSource((_request, call) =>
      call === 0
        ? new Promise<WatchLogReadResult>((resolve) => {
            answerLate = resolve;
          })
        : okAnswer('new session\n'),
    );
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer });

    const first = useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_first')] });
    await vi.advanceTimersByTimeAsync(2000);
    expect((await first).unsettled).toBe(1);
    // Omitted while the read is open: the run stays known until it settles.
    await useCase.syncWatchLogs({ runs: [] });
    expect((await useCase.syncWatchLogs({ runs: [run()] })).unsettled).toBe(1);

    answerLate?.(okAnswer('old session\n'));
    await flush();
    expect(writer.appends).toEqual([]);
    await useCase.syncWatchLogs({ runs: [run(RUN_ID, 'ses_second')] });
    expect(writtenText(writer)).toBe('new session\n');
    expect(writer.sizes).toHaveLength(1);
  });
});
