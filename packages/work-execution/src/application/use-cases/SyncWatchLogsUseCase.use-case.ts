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
 * context, the tail of the last skipped piece, whether the last answer was
 * overlong and whether a read is still unsettled. A run that leaves the
 * caller's list loses its entry, and a log that exists without an entry means
 * another process wrote it: the log is removed and the copy starts again at
 * zero.
 *
 * An entry whose copy is still in flight is never dropped: the run waits for
 * that copy and is skipped meanwhile. A run that left the list while its copy
 * was in flight loses its entry once that copy has settled, so a later call
 * can neither remove the log under the copy that is still appending nor read
 * the same run at the old offset and write it twice.
 */

import type { IsProxy } from '@fleet/shared';

import {
  PEM_CONTEXT_OVERLAP_CHARS,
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

/** What one run of one call remembers between the calls. */
interface RunState {
  sessionId: string;
  offset: number;
  written: number;
  inPem: boolean;
  pemTail: string;
  lastOverlong: boolean;
  unsettled: boolean;
  /** The run left the caller's list while its copy was still in flight. */
  forgotten: boolean;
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

/** The planned sign line and the state after it, or no sign for this answer. */
interface SignPlan {
  readonly text: string;
  readonly written: number;
  readonly cut: boolean;
}

/** The private key context and skipped tail after one answer. */
interface PemContext {
  readonly inPem: boolean;
  readonly pemTail: string;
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
    const startedAt = this.now();
    if (startedAt >= deadlineAt) {
      counters.skippedByDeadline += 1;
      return;
    }
    const state = known ?? (await this.startRun(writer, run, counters));
    if (state === null) {
      return;
    }
    // Setup may have consumed the remaining deadline: measure it again before
    // starting the read, and keep the cached reading only when nothing awaited.
    const readAt = known === undefined ? this.now() : startedAt;
    if (readAt >= deadlineAt) {
      this.settle(run.runId, state);
      counters.skippedByDeadline += 1;
      return;
    }
    const budget = Math.min(READ_BUDGET_MS, deadlineAt - readAt);
    this.startSession(state, run.sessionId);
    state.unsettled = true;
    const outcome = await this.read(source, run, state.offset, budget, () => {
      this.settle(run.runId, state);
    });
    if (outcome.kind === 'timeout') {
      counters.unsettled += 1;
      return;
    }
    if (outcome.kind === 'failed') {
      this.settle(run.runId, state);
      counters.errors += 1;
      return;
    }
    const answer = outcome.answer;
    if (answer.outcome === 'none') {
      this.settle(run.runId, state);
      return;
    }
    if (answer.outcome === 'unavailable') {
      this.settle(run.runId, state);
      counters.errors += 1;
      return;
    }
    if (this.states.get(run.runId) !== state) {
      this.settle(run.runId, state);
      return;
    }
    try {
      await this.applyAnswer(writer, run.runId, state, answer, counters);
    } finally {
      this.settle(run.runId, state);
    }
  }

  /**
   * The state of a run this use case has not seen: a log that exists was
   * written by another process, so it is removed and the copy starts again.
   * The entry is claimed before the first await so a concurrent call skips it.
   */
  private async startRun(
    writer: WatchLogWriterPort,
    run: SyncWatchLogsRun,
    counters: SyncCounters,
  ): Promise<RunState | null> {
    const state: RunState = {
      sessionId: run.sessionId,
      offset: 0,
      written: 0,
      inPem: false,
      pemTail: '',
      lastOverlong: false,
      unsettled: true,
      forgotten: false,
    };
    this.states.set(run.runId, state);
    let size: WatchLogSizeResult;
    try {
      size = await writer.size(run.runId);
    } catch {
      this.dropPending(run.runId, state);
      counters.errors += 1;
      return null;
    }
    if (size.outcome === 'refused') {
      this.dropPending(run.runId, state);
      counters.errors += 1;
      return null;
    }
    if (size.outcome === 'ok') {
      if (!(await this.remove(writer, run.runId))) {
        this.dropPending(run.runId, state);
        counters.errors += 1;
        return null;
      }
      counters.restarted += 1;
    }
    return state;
  }

  /** Removes an entry, keeping any newer entry that replaced it. */
  private dropPending(runId: string, state: RunState): void {
    if (this.states.get(runId) === state) {
      this.states.delete(runId);
    }
  }

  /**
   * Marks one run as settled. A run that left the caller's list while its
   * copy was in flight loses its entry now: the copy has written its lines,
   * so a later call may start the run again without racing that copy.
   */
  private settle(runId: string, state: RunState): void {
    state.unsettled = false;
    if (state.forgotten) {
      this.dropPending(runId, state);
    }
  }

  /** A new lane session starts a new log at zero but keeps the bytes charged. */
  private startSession(state: RunState, sessionId: string): void {
    if (state.sessionId === sessionId) {
      return;
    }
    state.sessionId = sessionId;
    state.offset = 0;
    state.inPem = false;
    state.pemTail = '';
    state.lastOverlong = false;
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
   * Plans the new lines of one answer and writes them in one append. The sign
   * of an overlong line is planned beside the text, both inside the cap, and
   * the offset and state move only after the append succeeded.
   */
  private async applyAnswer(
    writer: WatchLogWriterPort,
    runId: string,
    state: RunState,
    answer: WatchLogOkResult,
    counters: SyncCounters,
  ): Promise<void> {
    const nextOffset = answer.reset ? 0 : safeOffset(answer.nextOffset, state.offset);
    const context = this.contextAfter(state, answer);
    if (answer.overlong) {
      counters.overlong += 1;
    }
    const sign = this.planSign(state, answer);
    if (sign === null) {
      counters.errors += 1;
      return;
    }
    const plan = planWatchLogAppend(
      {
        chunk: answer.text,
        inPem: context.inPem,
        written: sign.written,
        capBytes: LOG_CAP_BYTES,
      },
      this.isProxy,
    );
    if (!plan.ok) {
      counters.errors += 1;
      return;
    }
    const appendText = `${sign.text}${plan.appendText}`;
    const cut = sign.cut || plan.cut;
    if (appendText !== '' && !(await this.append(writer, runId, appendText))) {
      counters.errors += 1;
      return;
    }
    if (appendText !== '' && plan.appendText !== '') {
      counters.synced += 1;
    }
    if (cut) {
      counters.cut += 1;
      if (appendText === '') {
        counters.skippedByCap += 1;
      }
    }
    state.offset = nextOffset;
    state.written = plan.written;
    state.inPem = plan.inPem;
    state.pemTail = context.pemTail;
    state.lastOverlong = answer.overlong;
  }

  /**
   * The private key context of the lines after the answer: a reset opens it
   * again, and the text the source moved past is read for the header of a key
   * even though it is never written. Successive skipped pieces are joined
   * with the tail of the previous piece so a marker split across them is read
   * whole.
   */
  private contextAfter(state: RunState, answer: WatchLogOkResult): PemContext {
    const opened = answer.reset ? false : state.inPem;
    const priorTail = answer.reset ? '' : state.pemTail;
    if (typeof answer.skipped !== 'string' || answer.skipped === '') {
      return { inPem: opened, pemTail: '' };
    }
    const combined = `${priorTail}${answer.skipped}`;
    return {
      inPem: pemContextAfterOverlongLine(combined, opened),
      pemTail: combined.slice(-PEM_CONTEXT_OVERLAP_CHARS),
    };
  }

  /**
   * The planned sign line that stands in place of a source line longer than a
   * window. Null when planning refused it: the answer is then left for the
   * next call.
   */
  private planSign(state: RunState, answer: WatchLogOkResult): SignPlan | null {
    const previousOverlong = answer.reset ? false : state.lastOverlong;
    if (!answer.overlong || previousOverlong) {
      return { text: '', written: state.written, cut: false };
    }
    const plan = planWatchLogAppend(
      {
        chunk: DROPPED_SIGN_LINE,
        inPem: false,
        written: state.written,
        capBytes: LOG_CAP_BYTES,
      },
      this.isProxy,
    );
    if (!plan.ok) {
      return null;
    }
    return { text: plan.appendText, written: plan.written, cut: plan.cut };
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

  /**
   * The entries of the runs that left the caller's list are dropped. An entry
   * whose copy is still in flight stays until that copy settles: dropping it
   * now would let a later call start the same run again while the copy is
   * still appending, and the two would race over the same log.
   */
  private forgetRunsNotIn(runs: readonly SyncWatchLogsRun[]): void {
    const live = new Set(runs.map((run) => run.runId));
    for (const [runId, state] of [...this.states.entries()]) {
      if (live.has(runId)) {
        state.forgotten = false;
        continue;
      }
      if (state.unsettled) {
        state.forgotten = true;
        continue;
      }
      this.states.delete(runId);
    }
  }
}
