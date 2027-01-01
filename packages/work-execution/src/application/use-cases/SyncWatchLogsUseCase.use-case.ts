/**
 * SyncWatchLogsUseCase copies the new output of the running lanes into their
 * watch logs, best effort.
 *
 * One call reads at most four runs, one window of 64 KiB each, and writes
 * every line through the pure watch-log planner, so a secret shape can never
 * reach a watch log unredacted. The use case never fails, parks or holds back
 * a run: an unreadable source, a refused writer and a broken planner are
 * counted, the offset of that run stays where it was, and the next call tries
 * again. Nothing is journalled; the result holds counters only.
 *
 * The state per run id lives in memory: the session, the byte offset of the
 * lane log, the bytes already charged against the log's cap, the private key
 * context, whether the last answer was overlong and whether a read is still
 * unsettled. A run that leaves the caller's list loses its entry, and a log
 * that exists without an entry means another process wrote it: the log is
 * removed and the copy starts again at zero.
 */

import type { IsProxy } from '@fleet/shared';

import {
  pemContextAfterOverlongLine,
  planWatchLogAppend,
  WATCH_LINE_DROPPED_SIGN,
} from '../../domain/watch-log-plan.js';
import type {
  SyncWatchLogsPort,
  SyncWatchLogsRequest,
  SyncWatchLogsResult,
  SyncWatchLogsRun,
} from '../ports/in/SyncWatchLogsPort.in-port.js';
import type {
  WatchLogReadRequest,
  WatchLogReadResult,
  WatchLogSourcePort,
} from '../ports/out/WatchLogSourcePort.out-port.js';
import type {
  WatchLogSizeResult,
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
/** The fixed line written in place of a source line that is too long. */
const DROPPED_SIGN_LINE = `${WATCH_LINE_DROPPED_SIGN}\n`;
const DROPPED_SIGN_BYTES = new TextEncoder().encode(DROPPED_SIGN_LINE).byteLength;

/** What one run of one call remembers between the calls. */
interface RunState {
  sessionId: string;
  offset: number;
  written: number;
  inPem: boolean;
  lastOverlong: boolean;
  unsettled: boolean;
}

/** The counters one call adds up. */
interface SyncCounters {
  synced: number;
  skippedByCap: number;
  skippedByDeadline: number;
  unsettled: number;
  overlong: number;
  restarted: number;
  errors: number;
  cut: number;
}

type ReadOutcome =
  | { readonly kind: 'answer'; readonly answer: WatchLogReadResult }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'failed' };

type WatchLogOkResult = Extract<WatchLogReadResult, { readonly outcome: 'ok' }>;

function emptyCounters(): SyncCounters {
  return {
    synced: 0,
    skippedByCap: 0,
    skippedByDeadline: 0,
    unsettled: 0,
    overlong: 0,
    restarted: 0,
    errors: 0,
    cut: 0,
  };
}

/** The next byte offset of a read, or the current one when the source gave none. */
function safeOffset(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return fallback;
  }
  return value;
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
    try {
      const listed = request?.runs;
      const runs: readonly SyncWatchLogsRun[] = Array.isArray(listed) ? listed : [];
      const deadlineAt = this.now() + CALL_DEADLINE_MS;
      for (const run of runs.slice(0, MAX_RUNS_PER_CALL)) {
        await this.syncRun(writer, source, run, deadlineAt, counters);
      }
      this.forgetRunsNotIn(runs);
    } catch {
      // The port never throws: a failing clock or an unexpected fault leaves
      // the counters of the work that was done.
    }
    return Object.freeze(counters);
  }

  /** Copies one run: it is read once and its new lines are planned and written. */
  private async syncRun(
    writer: WatchLogWriterPort,
    source: WatchLogSourcePort,
    run: SyncWatchLogsRun,
    deadlineAt: number,
    counters: SyncCounters,
  ): Promise<void> {
    const known = this.states.get(run.runId);
    if (known !== undefined && known.unsettled) {
      counters.unsettled += 1;
      return;
    }
    const now = this.now();
    if (now >= deadlineAt) {
      counters.skippedByDeadline += 1;
      return;
    }
    const budget = Math.min(READ_BUDGET_MS, deadlineAt - now);
    const state = known ?? (await this.startRun(writer, run, counters));
    if (state === null) {
      return;
    }
    if (state.sessionId !== run.sessionId) {
      // A new lane session writes a new log: the copy starts at zero again,
      // but the bytes already written to the watch log stay charged.
      state.sessionId = run.sessionId;
      state.offset = 0;
      state.inPem = false;
    }
    const outcome = await this.read(source, run, state.offset, budget, () => {
      state.unsettled = false;
    });
    if (outcome.kind === 'timeout') {
      state.unsettled = true;
      counters.unsettled += 1;
      return;
    }
    if (outcome.kind === 'failed') {
      counters.errors += 1;
      return;
    }
    const answer = outcome.answer;
    if (answer.outcome === 'none') {
      return;
    }
    if (answer.outcome === 'unavailable') {
      counters.errors += 1;
      return;
    }
    await this.applyAnswer(writer, run, state, answer, counters);
  }

  /**
   * The state of a run this use case has not seen: a log that exists was
   * written by another process, so it is removed and the copy starts again.
   */
  private async startRun(
    writer: WatchLogWriterPort,
    run: SyncWatchLogsRun,
    counters: SyncCounters,
  ): Promise<RunState | null> {
    let size: WatchLogSizeResult;
    try {
      size = await writer.size(run.runId);
    } catch {
      counters.errors += 1;
      return null;
    }
    if (size.outcome === 'refused') {
      counters.errors += 1;
      return null;
    }
    if (size.outcome === 'ok') {
      if (!(await this.remove(writer, run.runId))) {
        counters.errors += 1;
        return null;
      }
      counters.restarted += 1;
    }
    const state: RunState = {
      sessionId: run.sessionId,
      offset: 0,
      written: 0,
      inPem: false,
      lastOverlong: false,
      unsettled: false,
    };
    this.states.set(run.runId, state);
    return state;
  }

  /** One read of one window, bounded by its budget. */
  private async read(
    source: WatchLogSourcePort,
    run: SyncWatchLogsRun,
    offset: number,
    budgetMs: number,
    onSettled: () => void,
  ): Promise<ReadOutcome> {
    const request: WatchLogReadRequest = {
      runId: run.runId,
      host: run.host,
      worktreePath: run.worktreePath,
      sessionId: run.sessionId,
      offset,
      maxBytes: READ_WINDOW_BYTES,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = Promise.resolve(source.readNew(request));
      pending.catch(() => {
        // The race consumes the rejection; this keeps a late failure from being unhandled.
      });
      const bounded = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), budgetMs);
      });
      const answer = await Promise.race([pending, bounded]);
      if (answer === 'timeout') {
        // The read is still open: the run waits for it and is skipped meanwhile.
        pending.then(onSettled, onSettled);
        return { kind: 'timeout' };
      }
      return { kind: 'answer', answer };
    } catch {
      return { kind: 'failed' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Plans the new lines of one answer and writes them. The offset moves only
   * after the write succeeded, so a refused writer costs the copy, never the
   * position.
   */
  private async applyAnswer(
    writer: WatchLogWriterPort,
    run: SyncWatchLogsRun,
    state: RunState,
    answer: WatchLogOkResult,
    counters: SyncCounters,
  ): Promise<void> {
    const nextOffset = answer.reset ? 0 : safeOffset(answer.nextOffset, state.offset);
    const inPem = this.nextContext(state.inPem, answer);
    if (answer.overlong) {
      counters.overlong += 1;
    }
    const written = await this.writeSign(writer, run.runId, state, answer.overlong, counters);
    if (written === null) {
      return;
    }
    const plan = planWatchLogAppend(
      { chunk: answer.text, inPem, written, capBytes: LOG_CAP_BYTES },
      this.isProxy,
    );
    if (!plan.ok) {
      counters.errors += 1;
      return;
    }
    if (plan.appendText !== '') {
      if (!(await this.append(writer, run.runId, plan.appendText))) {
        counters.errors += 1;
        return;
      }
      counters.synced += 1;
    }
    if (plan.cut) {
      counters.cut += 1;
      if (plan.appendText === '') {
        counters.skippedByCap += 1;
      }
    }
    state.offset = nextOffset;
    state.written = plan.written;
    state.inPem = plan.inPem;
    state.lastOverlong = answer.overlong;
    state.unsettled = false;
  }

  /**
   * The private key context of the lines after the answer: a reset opens it
   * again, and the text the source moved past is read for the header of a key
   * even though it is never written.
   */
  private nextContext(inPem: boolean, answer: WatchLogOkResult): boolean {
    const opened = answer.reset ? false : inPem;
    if (typeof answer.skipped !== 'string' || answer.skipped === '') {
      return opened;
    }
    return pemContextAfterOverlongLine(answer.skipped, opened);
  }

  /**
   * The sign that stands in place of a source line that is longer than a
   * window, and the bytes it charges. Null when the sign could not be
   * written: the answer is then left for the next call.
   */
  private async writeSign(
    writer: WatchLogWriterPort,
    runId: string,
    state: RunState,
    overlong: boolean,
    counters: SyncCounters,
  ): Promise<number | null> {
    if (!overlong || state.lastOverlong) {
      return state.written;
    }
    if (!(await this.append(writer, runId, DROPPED_SIGN_LINE))) {
      counters.errors += 1;
      return null;
    }
    return state.written + DROPPED_SIGN_BYTES;
  }

  /** One append; a refusal and a fault are the same failure here. */
  private async append(writer: WatchLogWriterPort, runId: string, text: string): Promise<boolean> {
    try {
      const result = await writer.append(runId, text);
      return result.outcome === 'appended';
    } catch {
      return false;
    }
  }

  /** One removal; a refusal and a fault are the same failure here. */
  private async remove(writer: WatchLogWriterPort, runId: string): Promise<boolean> {
    try {
      const result = await writer.removeForRun(runId);
      return result.outcome !== 'refused';
    } catch {
      return false;
    }
  }

  /** The entries of the runs that left the caller's list are dropped. */
  private forgetRunsNotIn(runs: readonly SyncWatchLogsRun[]): void {
    const live = new Set(runs.map((run) => run.runId));
    for (const runId of [...this.states.keys()]) {
      if (!live.has(runId)) {
        this.states.delete(runId);
      }
    }
  }
}
