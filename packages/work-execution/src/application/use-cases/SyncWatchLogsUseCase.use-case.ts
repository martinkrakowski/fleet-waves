/**
 * SyncWatchLogsUseCase copies the new output of the running lanes into their
 * watch logs, best effort.
 *
 * One call reads at most four runs, one window of 64 KiB each, and writes
 * every line through the pure watch-log planner, so a secret shape can never
 * reach a watch log unredacted. The use case never fails, parks or holds back
 * a run: every fault is counted, the position of that run stays where it was,
 * and the next call tries again. Nothing is journalled.
 *
 * Before each copy the real size of the log is compared with the bytes counted
 * for it, so the cap always counts what the file holds. After an append without
 * a known end the size tells how much of the piece arrived: none, and the lane
 * log is read again; a part, and only the rest is written; all, and the position
 * moves. Any other size means the log was removed or replaced: it is removed and
 * copied again from zero.
 *
 * One call at a time. A call that starts while another has not returned does
 * nothing and says so in `overlapped`; every call returns within its deadline.
 *
 * Every port call is bounded by the time left of the call. One that does not
 * settle in time ends the work on its run, and the call goes on. The run stays
 * `busy` until that port call settles: later calls skip it and count it
 * `unsettled`, so nothing, a new session included, is started behind a port
 * call that may still take effect. What it does to the state when it settles:
 * - append, `appended`: the position moves past the piece, as if in time;
 * - append, refused or failed: the position stays, the next call measures the log;
 * - read: the answer is dropped and never written, the position stays;
 * - size or remove: nothing, the next call measures the log again.
 * A port call that never settles keeps its run busy for the life of this
 * object: that watch log stops growing, which each call shows in `unsettled`.
 *
 * The state lives in memory. A call drops the runs that are not in its list,
 * except busy ones. A log that exists for an unknown run was written by another
 * process, or before the run was dropped: its key context is lost, so it is
 * removed and copied again from zero.
 */

import type { IsProxy } from '@fleet/shared';

import {
  PEM_CONTEXT_OVERLAP_CHARS,
  pemContextAfterOverlongLine,
  planWatchLogAppend,
  WATCH_LINE_DROPPED_SIGN,
  type WatchLogAppendPlanResult,
} from '../../domain/watch-log-plan.js';
import type {
  SyncWatchLogsPort,
  SyncWatchLogsRequest,
  SyncWatchLogsResult,
  SyncWatchLogsRun,
} from '../ports/in/SyncWatchLogsPort.in-port.js';
import type {
  WatchLogReadResult,
  WatchLogSourcePort,
} from '../ports/out/WatchLogSourcePort.out-port.js';
import type {
  WatchLogAppendResult,
  WatchLogPiece,
  WatchLogWriterPort,
} from '../ports/out/WatchLogWriterPort.out-port.js';

/** At most this many runs are read in one call. */
const MAX_RUNS_PER_CALL = 4;
/** The window one read takes, in bytes. */
const READ_WINDOW_BYTES = 65_536;
/** The byte cap of one watch log. */
const LOG_CAP_BYTES = 2_097_152;
/** The deadline of one whole call, in milliseconds. */
const CALL_DEADLINE_MS = 3_000;
/** The budget of one read, in milliseconds. */
const READ_BUDGET_MS = 2_000;
const UTF8_ENCODER = new TextEncoder();
/** The fixed line written in place of a source line that is too long. */
const DROPPED_SIGN_LINE = `${WATCH_LINE_DROPPED_SIGN}\n`;

/** One append: its bytes and what they stand for. */
interface Piece {
  readonly bytes: Uint8Array;
  readonly copy: PlannedCopy;
}

/** What is remembered of one run between the calls. */
interface RunState {
  sessionId: string;
  /** The byte position in the lane log up to which everything was handled. */
  offset: number;
  /** The bytes charged against the cap; they outlive a session. */
  written: number;
  /** Whether the position is inside a private key block. */
  inPem: boolean;
  /**
   * The end of the skipped text when the position is inside a line longer
   * than a window; null when the position is at the start of a line.
   */
  longLineTail: string | null;
  /** A port call of an earlier step is still open; nothing may be started for the run. */
  busy: boolean;
  /** The log is known to hold only what this object wrote. */
  ready: boolean;
  /** The bytes of the log that are behind the position. */
  size: number;
  /** The last append while it is not known to be whole; its bytes start at `size`. */
  unfinished: Piece | null;
}

type SyncCounters = { -readonly [Key in keyof SyncWatchLogsResult]: number };

/** One operation on one run, started by one call. */
interface Operation {
  readonly run: SyncWatchLogsRun;
  readonly state: RunState;
  readonly deadlineAt: number;
  readonly counters: SyncCounters;
}

type WatchLogOkResult = Extract<WatchLogReadResult, { readonly outcome: 'ok' }>;

/** The text of one append and the position after it. */
interface PlannedCopy {
  readonly text: string;
  readonly hasLines: boolean;
  readonly cut: boolean;
  readonly next: Pick<RunState, 'offset' | 'written' | 'inPem' | 'longLineTail'>;
}

function emptyCounters(): SyncCounters {
  return {
    overlapped: 0,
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
}

/** The start of a lane log: position zero, outside any line and any key. */
function rewind(state: RunState): void {
  state.offset = 0;
  state.inPem = false;
  state.longLineTail = null;
}

/** Moves the position past a copy whose bytes are all in the log. */
function moveTo(state: RunState, copy: PlannedCopy): void {
  Object.assign(state, copy.next);
  state.size += state.unfinished?.bytes.length ?? 0;
  state.unfinished = null;
}

/**
 * The private key context in front of the answer's text. Skipped text is never
 * written but read for key markers, joined with the end of the piece before
 * it, so a marker split between two pieces is read whole. When a long line
 * goes on in the text itself, its first line is joined too, and the context
 * is open if either reading says so: in doubt the lines are redacted.
 */
function contextBefore(state: RunState, answer: WatchLogOkResult): boolean {
  const passed = `${state.longLineTail ?? ''}${answer.skipped}`;
  const inPem = pemContextAfterOverlongLine(passed, state.inPem);
  if (state.longLineTail === null || answer.skipped !== '') {
    return inPem;
  }
  const firstLine = answer.text.slice(0, answer.text.indexOf('\n') + 1);
  return inPem || pemContextAfterOverlongLine(`${passed}${firstLine}`, inPem);
}

export interface SyncWatchLogsDependencies {
  /** The watch log writer; without it the use case does nothing. */
  readonly writer?: WatchLogWriterPort | null;
  /** The lane output source; without it the use case does nothing. */
  readonly source?: WatchLogSourcePort | null;
  /** The clock the call deadline is measured on; defaults to `Date.now`. */
  readonly nowMs?: () => number;
  /** The proxy detector the planner decodes its input with. */
  readonly isProxy?: IsProxy;
}

export class SyncWatchLogsUseCase implements SyncWatchLogsPort {
  private calling = false;
  private readonly states = new Map<string, RunState>();
  private readonly writer: WatchLogWriterPort | null;
  private readonly source: WatchLogSourcePort | null;
  private readonly now: () => number;
  private readonly isProxy: IsProxy;

  constructor(deps: SyncWatchLogsDependencies = {}) {
    this.writer = deps.writer ?? null;
    this.source = deps.source ?? null;
    this.now = typeof deps.nowMs === 'function' ? deps.nowMs : () => Date.now();
    this.isProxy = typeof deps.isProxy === 'function' ? deps.isProxy : () => false;
  }

  async syncWatchLogs(request: SyncWatchLogsRequest): Promise<SyncWatchLogsResult> {
    const counters = emptyCounters();
    const writer = this.writer;
    const source = this.source;
    if (writer === null || source === null) {
      return Object.freeze(counters);
    }
    if (this.calling) {
      return Object.freeze({ ...counters, overlapped: 1 });
    }
    this.calling = true;
    try {
      this.dropRunsNotIn(request.runs);
      const deadlineAt = this.now() + CALL_DEADLINE_MS;
      for (const run of request.runs.slice(0, MAX_RUNS_PER_CALL)) {
        await this.syncRun(writer, source, run, deadlineAt, counters);
      }
    } catch {
      // The port never throws: a failing clock or a malformed request is counted.
      counters.errors += 1;
    } finally {
      this.calling = false;
    }
    return Object.freeze(counters);
  }

  /** Copies one run, unless a port call of an earlier call is still open for it. */
  private async syncRun(
    writer: WatchLogWriterPort,
    source: WatchLogSourcePort,
    run: SyncWatchLogsRun,
    deadlineAt: number,
    counters: SyncCounters,
  ): Promise<void> {
    const known = this.states.get(run.runId);
    if (known?.busy) {
      counters.unsettled += 1;
      return;
    }
    const state: RunState = known ?? {
      sessionId: run.sessionId,
      offset: 0,
      written: 0,
      inPem: false,
      longLineTail: null,
      busy: false,
      ready: false,
      size: 0,
      unfinished: null,
    };
    this.states.set(run.runId, state);
    try {
      await this.copyRun(writer, source, { run, state, deadlineAt, counters });
    } catch {
      counters.errors += 1;
    }
  }

  /**
   * One port call, bounded by the time left. Null when there is no value to go
   * on with: no time was left and nothing was started, the port call failed,
   * or it is still open. An open one keeps the run busy until it settles;
   * `onLate` then sees its value first.
   */
  private async bounded<T>(
    operation: Operation,
    limitMs: number,
    start: () => Promise<T>,
    onLate?: (value: T) => void,
  ): Promise<T | null> {
    const { state, counters } = operation;
    const budget = Math.min(limitMs, operation.deadlineAt - this.now());
    if (!(budget > 0)) {
      counters.skippedByDeadline += 1;
      return null;
    }
    const pending = (async () => ({ value: await start() }))().catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budget);
    });
    const first = await Promise.race([pending, timeout]);
    clearTimeout(timer);
    if (first === 'timeout') {
      state.busy = true;
      counters.unsettled += 1;
      void pending
        .then((settled) => settled !== null && onLate?.(settled.value))
        .catch(() => undefined)
        .then(() => {
          state.busy = false;
        });
      return null;
    }
    if (first === null) {
      counters.errors += 1;
      return null;
    }
    return first.value;
  }

  /** The port calls of one operation, in order; the first without a value ends it. */
  private async copyRun(
    writer: WatchLogWriterPort,
    source: WatchLogSourcePort,
    operation: Operation,
  ): Promise<void> {
    const { run, state, counters } = operation;
    const ready = state.ready
      ? await this.settleLog(writer, operation)
      : await this.prepareLog(writer, operation);
    if (!ready) {
      return;
    }
    if (state.sessionId !== run.sessionId) {
      state.sessionId = run.sessionId;
      rewind(state);
    }
    const { runId, host, worktreePath, sessionId } = run;
    const { offset } = state;
    const answer = await this.bounded(operation, READ_BUDGET_MS, () =>
      source.readNew({ runId, host, worktreePath, sessionId, offset, maxBytes: READ_WINDOW_BYTES }),
    );
    if (answer === null) {
      return;
    }
    if (answer.outcome === 'none') {
      // The position stays: the log may be back at the next call. The source
      // reports a shorter log as `reset`, and that one is read from zero.
      counters.missing += 1;
      return;
    }
    if (answer.outcome !== 'ok') {
      counters.errors += 1;
      return;
    }
    const copy = this.planAnswer(operation, answer);
    if (copy !== null) {
      await this.writeCopy(writer, operation, copy);
    }
  }

  /** Makes sure that an unknown run starts with no log. */
  private async prepareLog(writer: WatchLogWriterPort, operation: Operation): Promise<boolean> {
    const { run, state, counters } = operation;
    const size = await this.bounded(operation, CALL_DEADLINE_MS, () => writer.size(run.runId));
    if (size === null) {
      return false;
    }
    if (size.outcome === 'ok') {
      const removed = await this.bounded(operation, CALL_DEADLINE_MS, () =>
        writer.removeForRun(run.runId),
      );
      if (removed === null) {
        return false;
      }
      state.ready = removed.outcome !== 'refused';
      counters.restarted += state.ready ? 1 : 0;
    } else {
      state.ready = size.outcome === 'absent';
    }
    counters.errors += state.ready ? 0 : 1;
    return state.ready;
  }

  /**
   * Compares the log with what is known of it and finishes an append that
   * stopped halfway. True when the lane log may be read.
   */
  private async settleLog(writer: WatchLogWriterPort, operation: Operation): Promise<boolean> {
    const { run, state, counters } = operation;
    const found = await this.bounded(operation, CALL_DEADLINE_MS, () => writer.size(run.runId));
    if (found === null) {
      return false;
    }
    if (found.outcome === 'refused') {
      counters.errors += 1;
      return false;
    }
    const arrived = (found.outcome === 'ok' ? found.size : 0) - state.size;
    const piece = state.unfinished;
    const length = piece?.bytes.length ?? 0;
    if (arrived < 0 || arrived > length) {
      rewind(state);
      Object.assign(state, { ready: false, written: 0, size: 0, unfinished: null });
      return this.prepareLog(writer, operation);
    }
    if (piece !== null && arrived > 0) {
      // When all of it arrived the rest is empty, and the writer confirms just that.
      await this.appendPiece(writer, operation, piece, piece.bytes.subarray(arrived));
      return false;
    }
    state.unfinished = null;
    return true;
  }

  /** What to write for one answer; null when there is nothing to write or to move past. */
  private planAnswer({ state, counters }: Operation, answer: WatchLogOkResult): PlannedCopy | null {
    if (answer.reset) {
      rewind(state);
      return null;
    }
    if (answer.misaligned && state.longLineTail === null) {
      // The position was at the start of a line, so this is another file whose
      // key context is unknown: nothing of it is written, it is read from zero.
      counters.errors += 1;
      rewind(state);
      return null;
    }
    const { nextOffset, text, skipped } = answer;
    if (nextOffset === state.offset && text === '' && skipped === '') {
      // No whole line yet. A long line stays open, with the end of its text.
      return null;
    }
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= state.offset) {
      counters.errors += 1;
      return null;
    }
    counters.overlong += answer.overlong ? 1 : 0;
    // One sign per long line, written with the first piece of it.
    const signLine = answer.overlong && state.longLineTail === null ? DROPPED_SIGN_LINE : '';
    const sign = this.plan(signLine, false, state.written);
    const lines = sign.ok ? this.plan(text, contextBefore(state, answer), sign.written) : sign;
    if (!sign.ok || !lines.ok) {
      counters.errors += 1;
      return null;
    }
    const passed = `${state.longLineTail ?? ''}${skipped}`;
    return {
      text: `${sign.appendText}${lines.appendText}`,
      hasLines: lines.appendText !== '',
      cut: sign.cut || lines.cut,
      next: {
        offset: nextOffset,
        written: lines.written,
        inPem: lines.inPem,
        longLineTail: answer.overlong ? passed.slice(-PEM_CONTEXT_OVERLAP_CHARS) : null,
      },
    };
  }

  private plan(chunk: string, inPem: boolean, written: number): WatchLogAppendPlanResult {
    return planWatchLogAppend({ chunk, inPem, written, capBytes: LOG_CAP_BYTES }, this.isProxy);
  }

  /** Writes one copy, or only moves the position when there is nothing to write. */
  private async writeCopy(
    writer: WatchLogWriterPort,
    operation: Operation,
    copy: PlannedCopy,
  ): Promise<void> {
    if (copy.text === '') {
      moveTo(operation.state, copy);
      this.countCopy(operation.counters, copy);
      return;
    }
    const piece = { bytes: UTF8_ENCODER.encode(copy.text), copy };
    operation.state.unfinished = piece;
    await this.appendPiece(writer, operation, piece, copy.text);
  }

  /**
   * Appends a piece or the rest of it. The position moves only when the writer
   * says every byte was written, in time or late; until then the piece stays
   * unfinished and the next call measures the log.
   */
  private async appendPiece(
    writer: WatchLogWriterPort,
    operation: Operation,
    piece: Piece,
    rest: WatchLogPiece,
  ): Promise<void> {
    const { run, state, counters } = operation;
    const settle = (result: WatchLogAppendResult): boolean => {
      const appended = result.outcome === 'appended';
      if (appended) {
        moveTo(state, piece.copy);
      }
      return appended;
    };
    const result = await this.bounded(
      operation,
      CALL_DEADLINE_MS,
      () => writer.append(run.runId, rest),
      settle,
    );
    if (result === null) {
      return;
    }
    if (!settle(result)) {
      counters.errors += 1;
      return;
    }
    this.countCopy(counters, piece.copy);
  }

  private countCopy(counters: SyncCounters, copy: PlannedCopy): void {
    counters.synced += copy.hasLines ? 1 : 0;
    counters.cut += copy.cut ? 1 : 0;
    counters.skippedByCap += copy.cut && copy.text === '' ? 1 : 0;
  }

  /** Drops the runs that are not in the list; a busy one stays until nothing is open. */
  private dropRunsNotIn(runs: readonly SyncWatchLogsRun[]): void {
    const live = new Set(runs.map((run) => run.runId));
    for (const [runId, state] of [...this.states.entries()]) {
      if (!live.has(runId) && !state.busy) {
        this.states.delete(runId);
      }
    }
  }
}
