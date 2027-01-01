import { describe, expect, it } from 'vitest';

import type {
  SyncWatchLogsRun,
} from '../../ports/in/SyncWatchLogsPort.in-port.js';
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

/** A clock that moves by a fixed step on every reading. */
function steppingClock(stepMs: number): () => number {
  let now = 0;
  return () => {
    const reading = now;
    now += stepMs;
    return reading;
  };
}

/** A clock that returns the given readings in order, then repeats the last. */
function sequenceClock(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)] ?? 0;
    index += 1;
    return value;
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
  readonly size?: (runId: string) => WatchLogSizeResult | Error;
  readonly append?: (
    runId: string,
    text: string,
  ) => WatchLogAppendResult | Error | Promise<WatchLogAppendResult | Error>;
  readonly remove?: (runId: string) => WatchLogRemoveResult | Error;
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
    const answer = this.options.size?.(runId);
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
    const answer = this.options.remove?.(runId);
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

describe('SyncWatchLogsUseCase', () => {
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
    const source = new FakeSource(() => ({ outcome: 'none' }));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    const result = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    expect(result.errors).toBe(0);
    expect(result.synced).toBe(0);
    expect(writer.appends).toEqual([]);
    expect(source.reads).toHaveLength(1);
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
    const source = new FakeSource(() => okAnswer('hello\n'));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: steppingClock(600) });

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

    const written = writer.appends.map((entry) => entry.text).join('');
    expect(written).toContain('the lane printed');
    expect(written).toContain('[REDACTED:github-token]');
    expect(written).not.toContain(token);
  });

  it('keeps key lines redacted after a header in skipped text', async () => {
    const header = '-----' + 'BEGIN RSA ' + 'PRIVATE KEY' + '-----';
    const body = 'MIIEowIBAAKCAQEAx7' + 'Q'.repeat(40);
    const source = new FakeSource(() => okAnswer(`${body}\n`, { skipped: header }));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const written = writer.appends.map((entry) => entry.text).join('');
    expect(written).toContain('[REDACTED:private-key-body]');
    expect(written).not.toContain(body);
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
    let call = 0;
    const source = new FakeSource(() => {
      const answer = answers[Math.min(call, answers.length - 1)];
      call += 1;
      return answer;
    });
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

  it('skips a run whose read has not settled', async () => {
    const source = new FakeSource(() => new Promise<WatchLogReadResult>(() => {}));
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({
      source,
      writer,
      nowMs: sequenceClock([0, 1000, 2999]),
    });

    const first = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(first.unsettled).toBe(1);
    expect(first.errors).toBe(0);

    const second = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(second.unsettled).toBe(1);
    expect(source.reads).toHaveLength(1);
  });

  it('keeps key lines redacted after a header split across skipped pieces', async () => {
    const header = '-----' + 'BEGIN RSA ' + 'PRIVATE KEY' + '-----';
    const body = 'MIIEowIBAAKCAQEAx7' + 'Q'.repeat(40);
    const answers: OkAnswer[] = [
      okAnswer('', { skipped: header.slice(0, 20), nextOffset: 20, overlong: true }),
      okAnswer('', { skipped: header.slice(20), nextOffset: header.length, overlong: true }),
      okAnswer(`${body}\n`, { nextOffset: header.length + body.length + 1 }),
    ];
    let call = 0;
    const source = new FakeSource(() => {
      const answer = answers[Math.min(call, answers.length - 1)];
      call += 1;
      return answer;
    });
    const writer = new FakeWriter();
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    for (let round = 0; round < answers.length; round += 1) {
      await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    }

    const written = writer.appends.map((entry) => entry.text).join('');
    expect(written).toContain('[REDACTED:private-key-body]');
    expect(written).not.toContain(body);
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
    let sizeCalls = 0;
    const writer: WatchLogWriterPort = {
      async append() {
        return { outcome: 'appended', bytes: 0 };
      },
      async size() {
        sizeCalls += 1;
        now = 4000;
        return { outcome: 'absent' };
      },
      async removeForRun() {
        return { outcome: 'absent' };
      },
    };
    const source = new FakeSource(() => okAnswer('hello\n'));
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => now });

    const result = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    expect(sizeCalls).toBe(1);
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
    let call = 0;
    const source = new FakeSource(() => {
      const answer = answers[Math.min(call, answers.length - 1)];
      call += 1;
      return answer;
    });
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

  it('does not copy a run twice while an earlier copy is appending', async () => {
    const source = growingSource();
    const { writer, appendStarted, release } = writerWithHeldAppend(2);
    const useCase = new SyncWatchLogsUseCase({ source, writer, nowMs: () => 0 });

    await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });

    const inFlight = useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    await appendStarted;

    const duringAppend = await useCase.syncWatchLogs({ runs: [run(RUN_ID)] });
    expect(duringAppend.unsettled).toBe(1);
    expect(duringAppend.synced).toBe(0);
    expect(source.reads).toHaveLength(2);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['first\n']);

    release();
    const finished = await inFlight;
    expect(finished.synced).toBe(1);
    expect(writer.appends.map((entry) => entry.text)).toEqual(['first\n', 'second\n']);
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
});
