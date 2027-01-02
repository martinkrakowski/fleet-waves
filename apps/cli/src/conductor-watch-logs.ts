/** The conductor's watch-log side step: it copies lane output and removes a log with its worktree. */
import { resolve } from 'node:path';
import { types } from 'node:util';
import { resolveConductorPolicy } from '@fleet/installation';
import {
  SyncWatchLogsUseCase,
  WatchLogSourceAdapter,
  WatchLogWriterAdapter,
  type AttemptRecord,
  type ReapLaneWorktreesRequest,
  type ReapLaneWorktreesResult,
  type RunConductorPassResult,
  type SyncWatchLogsPort,
  type SyncWatchLogsResult,
  type SyncWatchLogsRun,
  type WatchLogAppendResult,
  type WatchLogPiece,
  type WatchLogRemoveResult,
  type WatchLogSizeResult,
  type WatchLogWriterPort,
} from '@fleet/work-execution';
import type { FleetCliRuntime } from './composition.js';
import { WatchLogRemovals, WatchLogSteps } from './conductor-watch-log-state.js';
const MAX_RUNS_PER_CALL = 4;
const WATCH_LOG_REMOVAL_BUDGET_MS = 1_000;
/** The deadline of reading one run list from the stores, in milliseconds. */
const RUN_LIST_DEADLINE_MS = 10_000;
/** The deadline of reading one run from the stores, in milliseconds. */
const RUN_READ_DEADLINE_MS = 3_000;
type CompletedPass = Extract<RunConductorPassResult, { readonly outcome: 'completed' }>;
type ReapResult = ReapLaneWorktreesResult;
interface ReadRunsResult {
  readonly runs: readonly SyncWatchLogsRun[];
  /** The runs without a record, or whose earlier read is still open. */
  readonly missing: number;
  /** The runs whose read failed. */
  readonly failed: number;
}
type ReadRunResult = SyncWatchLogsRun | 'not-running' | 'missing' | 'failed';
interface WatchLogRemoval {
  readonly outcome: 'removed' | 'absent' | 'refused';
  readonly reason?: string;
}
export interface ConductorWatchLogsDependencies {
  readonly runtime: FleetCliRuntime;
  readonly sync: Pick<SyncWatchLogsPort, 'syncWatchLogs'>;
  readonly writer: { readonly removeForRun: (runId: string) => Promise<WatchLogRemoval> };
  readonly print: (line: string) => void;
  readonly nowMs?: () => number;
  readonly takeLateErrors?: () => number;
  /** Called before a step reads its run list, when no other step is open. */
  readonly beforeStep?: () => void;
}
/** One append that has not settled, and whether its log was removed meanwhile. */
interface OpenAppend {
  readonly runId: string;
  removed: boolean;
}
/** Serialises log removal with an append that may still write an open handle. */
export class CoordinatedWatchLogWriter implements WatchLogWriterPort {
  private readonly open = new Set<OpenAppend>();
  private readonly closed = new Set<string>();
  private lateErrors = 0;
  constructor(private readonly inner: WatchLogWriterPort) {}
  async append(runId: string, piece: WatchLogPiece): Promise<WatchLogAppendResult> {
    if (this.closed.has(runId)) return { outcome: 'refused', reason: 'io-error' };
    const append: OpenAppend = { runId, removed: false };
    this.open.add(append);
    try {
      return await this.inner.append(runId, piece);
    } finally {
      this.open.delete(append);
      if (append.removed) await this.removeAgain(runId);
    }
  }
  size(runId: string): Promise<WatchLogSizeResult> { return this.inner.size(runId); }
  removeForRun(runId: string): Promise<WatchLogRemoveResult> {
    this.markRemoved(runId); return this.inner.removeForRun(runId);
  }
  removeForReap(runId: string): Promise<WatchLogRemoveResult> {
    this.closed.add(runId); this.markRemoved(runId); return this.inner.removeForRun(runId);
  }
  takeLateErrors(): number { const count = this.lateErrors; this.lateErrors = 0; return count; }
  /**
   * Forgets the reaped runs. Only a step that was open at the reap can still name
   * one, so this is called between two steps; an append that is still open keeps its own mark.
   */
  forgetReaped(): void { this.closed.clear(); }
  /** The number of entries held: the reaped runs and the open appends. */
  get tracked(): number { return this.closed.size + this.open.size; }
  private markRemoved(runId: string): void {
    for (const append of this.open) if (append.runId === runId) append.removed = true;
  }
  private async removeAgain(runId: string): Promise<void> {
    try {
      const removal = await this.inner.removeForRun(runId);
      if (removal.outcome === 'refused') this.lateErrors += 1;
    } catch { this.lateErrors += 1; }
  }
}
/** Whether a pass may start the detached watch-log step. */
export function watchLogsStepAllowed(input: {
  readonly mode: 'live' | 'dry-run';
  readonly once: boolean;
  readonly halted: boolean;
}): boolean {
  return input.mode === 'live' && !input.once && !input.halted;
}
function emptyCounters(): SyncWatchLogsResult {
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
function safeCounter(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function hasWork(counters: SyncWatchLogsResult): boolean {
  return Object.values(counters).some((value) => value !== 0);
}
function runningRunOf(attempt: AttemptRecord | null): SyncWatchLogsRun | null {
  if (
    attempt === null ||
    attempt.state !== 'running' ||
    attempt.runner?.kind !== 'opencode' ||
    typeof attempt.sessionId !== 'string' ||
    attempt.sessionId === ''
  ) {
    return null;
  }
  const host = attempt.runner.hostName?.trim() ?? '';
  if (host === '') return null;
  return {
    runId: '',
    host,
    worktreePath: attempt.worktreePath,
    sessionId: attempt.sessionId,
  };
}
class DeadlineError extends Error {}
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError('watch log deadline passed')), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
/**
 * The live watch-log step. One detached call is open at a time. A new pass
 * never waits for it and never starts a second call beside it.
 */
export class ConductorWatchLogs {
  private readonly runtime: FleetCliRuntime;
  private readonly sync: Pick<SyncWatchLogsPort, 'syncWatchLogs'>;
  private readonly writer: ConductorWatchLogsDependencies['writer'];
  private readonly print: (line: string) => void;
  private readonly nowMs: () => number;
  private readonly takeLateErrors: () => number;
  private readonly beforeStep: () => void;
  private pending: Promise<void> | null = null;
  private nextRun = 0;
  private extraErrors = 0;
  private extraOverlaps = 0;
  private stopped = false;
  private readonly steps = new WatchLogSteps();
  private readonly removals = new WatchLogRemovals();
  /** The runs already read for a list that ran out of time; the next step reads only the others. */
  private readonly answered = new Map<string, SyncWatchLogsRun | 'not-running'>();
  constructor(dependencies: ConductorWatchLogsDependencies) {
    this.runtime = dependencies.runtime;
    this.sync = dependencies.sync;
    this.writer = dependencies.writer;
    this.print = dependencies.print;
    this.nowMs = dependencies.nowMs ?? Date.now;
    this.takeLateErrors = dependencies.takeLateErrors ?? (() => 0);
    this.beforeStep = dependencies.beforeStep ?? (() => undefined);
  }
  /** Starts the side step without waiting for it. */
  start(pass: CompletedPass): void {
    if (this.stopped || pass.halted) return;
    const runIds = [...new Set(pass.runs.map((run) => run.runId))];
    this.removals.reopen(runIds);
    if (this.pending !== null) {
      this.extraOverlaps += 1;
      return;
    }
    this.beforeStep();
    const work = this.runStep(runIds);
    this.pending = work;
    void work.then(
      () => this.finish(work),
      () => this.finish(work),
    );
  }
  /** Stops the side step and waits a bounded time for an open step. */
  async stop(waitMs = 2_000): Promise<void> {
    this.stopped = true;
    this.steps.end();
    const pending = this.pending;
    if (pending === null) return;
    const limit = Number.isFinite(waitMs) ? Math.max(0, waitMs) : 0;
    try {
      await within(pending, limit);
    } catch {
      // A failed or late side step never blocks driver exit.
    }
  }
  /** Waits for the current side step; the driver never calls this. */
  async whenIdle(): Promise<void> {
    while (this.pending !== null) {
      await this.pending;
    }
  }
  /**
   * A runtime whose worktree reap removes a removed run's watch log. The
   * reap object inherits from the real one and changes only its method.
   */
  runtimeForCleanup(runtime: FleetCliRuntime): FleetCliRuntime {
    const real = runtime.conductor.reapLaneWorktrees;
    const reap = Object.create(real) as typeof real;
    Object.defineProperty(reap, 'reapLaneWorktrees', {
      value: async (request: ReapLaneWorktreesRequest): Promise<ReapResult> => {
        const result = await real.reapLaneWorktrees(request);
        if (result.outcome === 'reaped' && !result.dryRun) {
          await this.removeLogs(result);
        }
        return result;
      },
    });
    const conductor = Object.create(runtime.conductor);
    Object.defineProperty(conductor, 'reapLaneWorktrees', { value: reap });
    const child = Object.create(runtime);
    Object.defineProperty(child, 'conductor', { value: conductor });
    return child as FleetCliRuntime;
  }
  private finish(work: Promise<void>): void {
    if (this.pending === work) this.pending = null;
  }
  /**
   * One copy of the pass's runs. An empty list still calls the use case: it
   * forgets the runs it knows, so a lane whose source log was replaced starts
   * again from zero and not from a position of the file that is gone. Every
   * empty pass calls it, because a run with an open port call is only forgotten
   * by a call made after that one settled.
   *
   * Reading the list has a deadline. A list that is late is counted and its copy
   * does not start; the next pass starts a new step that reads only the runs
   * without an answer, so a slow store delays the copy and never stops it. A run that cannot
   * be read skips the step, so its position is not forgotten; after three skipped
   * steps in a row it is left out and the others are copied.
   */
  private async runStep(runIds: readonly string[]): Promise<void> {
    let result = emptyCounters();
    const step = this.steps.begin();
    try {
      const read = await within(this.readRuns(runIds, step), RUN_LIST_DEADLINE_MS);
      if (!this.steps.isCurrent(step)) return;
      this.extraErrors += read.failed;
      result = { ...result, missing: read.missing };
      if (!this.steps.commit(read.missing + read.failed)) return;
      // These runs are copied now: the next list is read anew. A skipped step keeps its answers.
      this.answered.clear();
      const synced = await this.sync.syncWatchLogs({ runs: this.turn(read.runs) });
      result = { ...synced, missing: safeCounter(synced.missing) + read.missing };
    } catch (error) {
      if (error instanceof DeadlineError) result = { ...result, skippedByDeadline: 1 };
      else this.extraErrors += 1;
    } finally {
      if (this.steps.isCurrent(step)) this.steps.end();
      this.report(result);
    }
  }
  /** Reads the list and changes nothing but the places of its open reads. */
  private async readRuns(runIds: readonly string[], step: number): Promise<ReadRunsResult> {
    const runs: SyncWatchLogsRun[] = [];
    let missing = 0;
    let failed = 0;
    this.forgetAbsent(runIds);
    for (const runId of runIds) {
      const run = this.answered.get(runId) ?? (await this.readRun(runId, step));
      if (!this.steps.isCurrent(step)) break;
      if (run !== 'missing' && run !== 'failed') this.answered.set(runId, run);
      if (run === 'missing') missing += 1;
      else if (run === 'failed') failed += 1;
      else if (run !== 'not-running') runs.push(run);
      if (missing + failed > 0 && !this.steps.leavesOut) break;
    }
    return { runs, missing, failed };
  }

  private forgetAbsent(runIds: readonly string[]): void {
    for (const runId of this.answered.keys()) {
      if (!runIds.includes(runId)) this.answered.delete(runId);
    }
  }
  private async readRun(runId: string, step: number): Promise<ReadRunResult> {
    if (this.steps.isReading(runId)) return 'missing';
    if (this.steps.readsFull) throw new DeadlineError('too many watch log reads are open');
    try {
      return await within(this.steps.read(runId, () => this.lookUp(runId, step)), RUN_READ_DEADLINE_MS);
    } catch (error) {
      return error instanceof DeadlineError ? 'missing' : 'failed';
    }
  }
  private async lookUp(runId: string, step: number): Promise<ReadRunResult> {
    const record = await this.runtime.conductor.laneRunRepository.get(runId);
    if (record === null) return 'missing';
    const attemptId = record.attemptIds.at(-1);
    if (record.parked !== null || attemptId === undefined) return 'not-running';
    // A step that is over reads nothing more.
    if (!this.steps.isCurrent(step)) return 'not-running';
    const attempt = await this.runtime.execution.attemptRepository.findAttemptById(attemptId);
    if (attempt === null) return 'missing';
    const running = runningRunOf(attempt);
    return running === null ? 'not-running' : { ...running, runId };
  }
  /** Turns the whole list so the next call starts four runs after this one. */
  private turn(runs: readonly SyncWatchLogsRun[]): readonly SyncWatchLogsRun[] {
    if (runs.length === 0) return [];
    const offset = this.nextRun % runs.length;
    this.nextRun = (offset + MAX_RUNS_PER_CALL) % runs.length;
    return [...runs.slice(offset), ...runs.slice(0, offset)];
  }
  private report(result: SyncWatchLogsResult): void {
    const counters: SyncWatchLogsResult = {
      overlapped: safeCounter(result.overlapped) + this.extraOverlaps,
      synced: safeCounter(result.synced),
      missing: safeCounter(result.missing),
      skippedByCap: safeCounter(result.skippedByCap),
      skippedByDeadline: safeCounter(result.skippedByDeadline),
      unsettled: safeCounter(result.unsettled),
      overlong: safeCounter(result.overlong),
      restarted: safeCounter(result.restarted),
      errors: safeCounter(result.errors) + this.extraErrors + safeCounter(this.takeLateErrors()),
      cut: safeCounter(result.cut),
    };
    this.extraErrors = 0;
    this.extraOverlaps = 0;
    if (!hasWork(counters)) return;
    try {
      this.print(`${JSON.stringify({ watchLogs: counters })}\n`);
    } catch {
      // A failed diagnostic line never changes the pass.
    }
  }
  /**
   * Removes the logs of a clean-up within its budget. A removal that does not
   * settle keeps its place and its run is not tried again while it is open; the
   * other runs go on with the next clean-up.
   */
  private async removeLogs(result: Extract<ReapResult, { readonly outcome: 'reaped' }>): Promise<void> {
    const removed = result.removed.map((entry) => entry.runId);
    this.removals.reopen(removed);
    const due = this.removals.due(removed, result.alreadyRemoved.map((entry) => entry.runId));
    const deadline = this.nowMs() + WATCH_LOG_REMOVAL_BUDGET_MS;
    for (const runId of due) {
      if (this.removals.isOpen(runId)) {
        this.extraErrors += 1;
        continue;
      }
      const remaining = deadline - this.nowMs();
      if (remaining <= 0 || this.removals.full) {
        this.extraErrors += 1;
        return;
      }
      const end = await this.removeLog(runId, remaining);
      if (end !== 'gone') this.extraErrors += 1;
      if (end === 'late') return;
    }
  }
  private async removeLog(runId: string, waitMs: number): Promise<'gone' | 'failed' | 'late'> {
    const removal = this.removals.remove(runId, async () => {
      const { outcome } = await this.writer.removeForRun(runId);
      return outcome === 'removed' || outcome === 'absent';
    });
    try {
      return (await within(removal, waitMs)) ? 'gone' : 'failed';
    } catch (error) {
      return error instanceof DeadlineError ? 'late' : 'failed';
    }
  }
}
/**
 * Composes the real watch-log side step. With the key off, or without a state
 * directory, this builds no adapter and reads no store.
 */
export function composeConductorWatchLogs(
  runtime: FleetCliRuntime,
  stateDir: string | undefined,
  print: (line: string) => void,
): ConductorWatchLogs | null {
  const policy = resolveConductorPolicy(runtime.installation?.policy);
  if (policy.watchLogs?.enabled !== true || stateDir === undefined || stateDir.trim() === '') {
    return null;
  }
  const writer = new CoordinatedWatchLogWriter(
    new WatchLogWriterAdapter({ rootDir: resolve(stateDir, 'watch-logs') }),
  );
  const source = new WatchLogSourceAdapter({
    executorForHost: (host) => {
      try {
        const resolved = runtime.execution.executorForHostName(host);
        return resolved.ok ? resolved.executor : null;
      } catch {
        return null;
      }
    },
    worktreeRootForHost: (host) => {
      const installation = runtime.installation;
      if (installation?.schemaVersion !== 2) return null;
      return installation.hosts?.[host]?.worktreeRoot ?? null;
    },
  });
  const sync = new SyncWatchLogsUseCase({ writer, source, isProxy: types.isProxy });
  return new ConductorWatchLogs({
    runtime,
    sync,
    writer: { removeForRun: (runId) => writer.removeForReap(runId) },
    print,
    takeLateErrors: () => writer.takeLateErrors(),
    beforeStep: () => writer.forgetReaped(),
  });
}
