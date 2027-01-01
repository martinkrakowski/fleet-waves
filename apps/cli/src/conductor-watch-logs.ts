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
  type WatchLogRemoveResult,
  type WatchLogSizeResult,
  type WatchLogWriterPort,
} from '@fleet/work-execution';
import type { FleetCliRuntime } from './composition.js';
const MAX_RUNS_PER_CALL = 4;
const WATCH_LOG_REMOVAL_BUDGET_MS = 1_000;
type CompletedPass = Extract<RunConductorPassResult, { readonly outcome: 'completed' }>;
type ReapResult = ReapLaneWorktreesResult;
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
}
/** Serialises log removal with an append that may still write an open handle. */
export class CoordinatedWatchLogWriter implements WatchLogWriterPort {
  private readonly epochs = new Map<string, number>();
  private readonly closed = new Set<string>();
  private lateErrors = 0;
  constructor(private readonly inner: WatchLogWriterPort) {}
  async append(runId: string, appendText: string): Promise<WatchLogAppendResult> {
    if (this.closed.has(runId)) return { outcome: 'refused', reason: 'io-error' };
    const epoch = this.epochs.get(runId) ?? 0;
    try {
      return await this.inner.append(runId, appendText);
    } finally {
      if ((this.epochs.get(runId) ?? 0) !== epoch) await this.removeAgain(runId);
    }
  }
  size(runId: string): Promise<WatchLogSizeResult> { return this.inner.size(runId); }
  removeForRun(runId: string): Promise<WatchLogRemoveResult> {
    this.bump(runId); return this.inner.removeForRun(runId);
  }
  removeForReap(runId: string): Promise<WatchLogRemoveResult> {
    this.closed.add(runId); this.bump(runId); return this.inner.removeForRun(runId);
  }
  takeLateErrors(): number { const count = this.lateErrors; this.lateErrors = 0; return count; }
  private bump(runId: string): void { this.epochs.set(runId, (this.epochs.get(runId) ?? 0) + 1); }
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
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('watch log removal timed out')), ms);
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
  private pending: Promise<void> | null = null;
  private nextRun = 0;
  private extraErrors = 0;
  private extraOverlaps = 0;
  constructor(dependencies: ConductorWatchLogsDependencies) {
    this.runtime = dependencies.runtime;
    this.sync = dependencies.sync;
    this.writer = dependencies.writer;
    this.print = dependencies.print;
    this.nowMs = dependencies.nowMs ?? Date.now;
    this.takeLateErrors = dependencies.takeLateErrors ?? (() => 0);
  }
  /** Starts the side step without waiting for it. */
  start(pass: CompletedPass): void {
    if (pass.halted) return;
    const runIds = [...new Set(pass.runs.map((run) => run.runId))];
    if (this.pending !== null) {
      this.extraOverlaps += 1;
      return;
    }
    const work = this.runStep(runIds);
    this.pending = work;
    void work.then(
      () => this.finish(work),
      () => this.finish(work),
    );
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
   * again from zero and not from a position of the file that is gone.
   */
  private async runStep(runIds: readonly string[]): Promise<void> {
    let result = emptyCounters();
    try {
      const runs = await this.readRuns(runIds);
      result = await this.sync.syncWatchLogs({ runs: this.turn(runs) });
    } catch {
      this.extraErrors += 1;
    } finally {
      this.report(result);
    }
  }
  private async readRuns(runIds: readonly string[]): Promise<readonly SyncWatchLogsRun[]> {
    const runs: SyncWatchLogsRun[] = [];
    for (const runId of runIds) {
      const record = await this.runtime.conductor.laneRunRepository.get(runId);
      if (record === null || record.parked !== null) continue;
      const attemptId = record.attemptIds.at(-1);
      if (attemptId === undefined) continue;
      const attempt = await this.runtime.execution.attemptRepository.findAttemptById(attemptId);
      const running = runningRunOf(attempt);
      if (running === null) continue;
      runs.push({ ...running, runId });
    }
    return runs;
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
  private async removeLogs(result: Extract<ReapResult, { readonly outcome: 'reaped' }>): Promise<void> {
    const runIds = [
      ...result.removed.map((entry) => entry.runId),
      ...result.alreadyRemoved.map((entry) => entry.runId),
    ];
    const deadline = this.nowMs() + WATCH_LOG_REMOVAL_BUDGET_MS;
    for (const runId of runIds) {
      const remaining = deadline - this.nowMs();
      if (remaining <= 0) {
        this.extraErrors += 1;
        return;
      }
      try {
        const removal = await within(this.writer.removeForRun(runId), remaining);
        if (removal.outcome === 'refused') this.extraErrors += 1;
      } catch {
        this.extraErrors += 1;
        if (this.nowMs() >= deadline) return;
      }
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
  });
}
