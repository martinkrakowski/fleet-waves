/**
 * AgyWorktreeRunnerAdapter implements ExecutionRunnerPort for an agy host
 * that names a `worktreeHost`. The named host holds the worktree; `agy-run`
 * only ever works on a throwaway copy of it on the agy host. A start seeds
 * the copy, runs the inner agy runner on it, brings the edits back to the
 * worktree and removes the copy.
 *
 * Every method takes the worktree's own path (from the request, else the
 * recorded attempt) and hands the inner runner the copy's path. An inspect
 * never collects: an idle copy with no start in flight is discarded. A copy is
 * kept while the outcome is not known. A start waits for any discard of its path,
 * and a stop is not confirmed while the edits are being collected. The starts in
 * flight are known only to this process.
 */

import { createHash } from "node:crypto";

import type { AgyEditTransferPort } from "../../application/ports/out/AgyEditTransferPort.out-port.js";
import type {
  AbortWorktreeRunRequest,
  AbortWorktreeRunResult,
  ExecutionRunnerPort,
  RunnerIsolationCapabilities,
  RunnerSessionRef,
  RunnerSessionStatus,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
  StopRunnerSessionRequest,
  StopRunnerSessionResult,
  WorktreeRunRef,
  WorktreeRunState,
} from "../../application/ports/out/ExecutionRunnerPort.out-port.js";
import type { AgyGuardCheckRecord } from "../../domain/agy-guard-check.js";
import { laneFolderFormOf, type AttemptRecord, type AttemptRunnerRecord } from "../../domain/execution-records.js";
import {
  isSafeAgyWorktreePath,
  readPlainRequest,
  stoppedByRequestResult,
  unknownStatus,
} from "./AgyRunnerAdapter.adapter.js";

/** The agy runner this adapter drives, with the methods it relies on. */
export type AgyCopyRunner = ExecutionRunnerPort &
  Required<Pick<ExecutionRunnerPort, "describeRunner" | "inspectWorktreeRun" | "abortWorktreeRun">>;

/** One start in flight; `stopped` is set by a confirmed stop. */
interface AgyStart {
  readonly attemptId: string;
  stopped: boolean;
  collecting: boolean;
}

/** What one composition's instances know of the copies, by copy path. */
export interface AgyCopyState {
  readonly starts: Map<string, AgyStart>;
  /** How many starts each path has had. */
  readonly startCounts: Map<string, number>;
  /** Settles once every discard issued for the path has. */
  readonly discards: Map<string, Promise<unknown>>;
}

export function newAgyCopyState(): AgyCopyState {
  return { starts: new Map(), startCounts: new Map(), discards: new Map() };
}

export interface AgyWorktreeRunnerAdapterOptions {
  readonly inner: AgyCopyRunner;
  readonly transfer: AgyEditTransferPort;
  /** The agy host's worktree root, which holds the copies. */
  readonly agyRoot: string;
  /** Shared by every instance of one composition; absent, this instance's own. */
  readonly copies?: AgyCopyState;
  readonly resolveWorktreePath?: (attemptId: string) => Promise<string | null> | string | null;
  readonly resolveAttempt?: (attemptId: string) => Promise<AttemptRecord | null> | AttemptRecord | null;
}

const LOOKUP_FAILED = Symbol("attempt lookup failed");
const LOOKUP_FAILED_REASON = "The recorded attempt could not be read";
const COPY_UNREADABLE_REASON = "The agy copy could not be checked";
const STOPPED_REASON = "agy start was stopped; its edits were discarded";
const COLLECTING_REASON = "agy edits are being collected; ask again once the start has ended";

type CopyRef = Pick<RunnerSessionRef, "attemptId" | "worktreePath" | "runner">;

export class AgyWorktreeRunnerAdapter implements ExecutionRunnerPort {
  private readonly copies: AgyCopyState;

  constructor(private readonly options: AgyWorktreeRunnerAdapterOptions) {
    this.copies = options.copies ?? newAgyCopyState();
  }

  describeCapabilities(): RunnerIsolationCapabilities {
    return this.options.inner.describeCapabilities();
  }

  describeRunner(): AttemptRunnerRecord | undefined {
    return this.options.inner.describeRunner();
  }

  takeAgyGuardChecks(attemptId: string): readonly AgyGuardCheckRecord[] {
    return this.options.inner.takeAgyGuardChecks?.(attemptId) ?? [];
  }

  async startSession(rawRequest: StartRunnerSessionRequest): Promise<StartRunnerSessionResult> {
    const request = readPlainRequest<StartRunnerSessionRequest>(rawRequest, "requiredCapabilities");
    if (request === null) {
      return { outcome: "refused", reason: "Runner start request is malformed or hostile" };
    }
    if (!isSafeAgyWorktreePath(request.worktreePath) || typeof request.attemptId !== "string") {
      return { outcome: "refused", reason: "Worktree path is invalid" };
    }
    const containerPath = this.containerPathOf(request.worktreePath);
    if (this.copies.starts.has(containerPath)) {
      return this.blocked("Worktree already has an agy start in flight");
    }
    const start = { attemptId: request.attemptId, stopped: false, collecting: false };
    this.copies.starts.set(containerPath, start);
    this.copies.startCounts.set(containerPath, this.startCount(containerPath) + 1);
    try {
      await this.copies.discards.get(containerPath);
      return await this.runOnCopy(request, containerPath, start);
    } finally {
      this.copies.starts.delete(containerPath);
    }
  }

  private async runOnCopy(
    request: StartRunnerSessionRequest,
    containerPath: string,
    start: AgyStart,
  ): Promise<StartRunnerSessionResult> {
    const leftover = await this.clearLeftover(request.attemptId, containerPath);
    if (leftover !== null) return leftover;
    if (start.stopped) return { outcome: "refused", reason: STOPPED_REASON };

    let attempt: AttemptRecord | null | undefined;
    try {
      attempt = await this.options.resolveAttempt?.(request.attemptId);
    } catch {
      return { outcome: "refused", reason: LOOKUP_FAILED_REASON };
    }
    const paths = {
      homeWorktreePath: request.worktreePath,
      containerPath,
      ...(attempt == null ? {} : { laneFolder: laneFolderFormOf(attempt) }),
    };
    const seed = await this.options.transfer.seed(paths);
    if (seed.status !== "seeded") {
      // A copy that was already there is not this start's to remove.
      if (seed.status !== "refused" || seed.reason !== "destination-exists") {
        await this.discard(containerPath);
      }
      return seed.status === "refused"
        ? { outcome: "refused", reason: `agy seed refused: ${seed.reason}` }
        : { outcome: "runner-unavailable", reason: `agy seed unknown: ${seed.reason}` };
    }
    if (start.stopped) return this.discardAndRefuse(containerPath, STOPPED_REASON);

    // A throw keeps the copy: the lane may still be running in it.
    const result = await this.options.inner.startSession({ ...request, worktreePath: containerPath });
    if (result.outcome === "blocked" || result.outcome === "unknown") {
      // A confirmed stop leaves the copy to this start, once nothing runs in it.
      if (!start.stopped || !(await this.isIdle(request.attemptId, containerPath))) return result;
      return this.discardAndRefuse(containerPath, STOPPED_REASON);
    }
    if (result.outcome !== "started") {
      await this.discard(containerPath);
      return result;
    }
    if (start.stopped) return this.discardAndRefuse(containerPath, STOPPED_REASON);

    start.collecting = true;
    const collected = await this.options.transfer.collect({ ...paths, seedTree: seed.seedTree });
    if (collected.status === "unknown") {
      const written = collected.homeMayBeWritten === true ? "; the worktree may hold the edits" : "";
      return this.blocked(`agy edits could not be collected: ${collected.reason}${written}`, result.runner);
    }
    if (collected.status === "refused") {
      return this.discardAndRefuse(containerPath, `agy edits refused: ${collected.reason}`);
    }
    await this.discard(containerPath);
    return result;
  }

  private async isIdle(attemptId: string, containerPath: string): Promise<boolean> {
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return true;
    if (found.status !== "present") return false;
    const state = await this.options.inner.inspectWorktreeRun(this.onCopy({ attemptId }, containerPath));
    return state.state === "idle";
  }

  /** Removes an idle copy an earlier start left; null when the path is free. */
  private async clearLeftover(
    attemptId: string,
    containerPath: string,
  ): Promise<StartRunnerSessionResult | null> {
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return null;
    const unavailable = { outcome: "runner-unavailable", reason: COPY_UNREADABLE_REASON } as const;
    if (found.status !== "present") return unavailable;
    const state = await this.options.inner.inspectWorktreeRun(this.onCopy({ attemptId }, containerPath));
    if (state.state === "running") return this.blocked("Worktree already has an active session");
    if (state.state === "unknown") return this.blocked(COPY_UNREADABLE_REASON);
    return (await this.discard(containerPath)) ? null : unavailable;
  }

  async inspectSession(rawSession: RunnerSessionRef): Promise<RunnerSessionStatus> {
    const session = readPlainRequest<RunnerSessionRef>(rawSession);
    if (session === null) return unknownStatus();
    const containerPath = await this.copyPathFor(session);
    if (typeof containerPath !== "string") return unknownStatus();
    const start = this.copies.starts.get(containerPath);
    // A path holds one run at a time: another attempt's start means this session has ended.
    if (start !== undefined) {
      return start.attemptId === session.attemptId ? activeStatus() : endedStatus(session);
    }

    const count = this.startCount(containerPath);
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return endedStatus(session);
    if (found.status !== "present") return unknownStatus();
    const status = await this.options.inner.inspectSession(this.onCopy(session, containerPath));
    if (status.workerCommand !== "ended") return status;
    // A start may have begun while the status command ran: its copy stays.
    if (this.startCount(containerPath) !== count) {
      const later = this.copies.starts.get(containerPath);
      if (later === undefined) return unknownStatus();
      return later.attemptId === session.attemptId ? activeStatus() : endedStatus(session);
    }
    return (await this.discard(containerPath)) ? status : unknownStatus();
  }

  async inspectWorktreeRun(rawRef: WorktreeRunRef): Promise<WorktreeRunState> {
    const ref = readPlainRequest<WorktreeRunRef>(rawRef);
    if (ref === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const containerPath = await this.copyPathFor(ref);
    if (containerPath === LOOKUP_FAILED) return { state: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const running = (attemptId: string): WorktreeRunState => ({ state: "running", sessionId: `agy-${attemptId}` });
    const start = this.copies.starts.get(containerPath);
    if (start !== undefined) return running(start.attemptId);

    const unreadable = { state: "unknown", reason: COPY_UNREADABLE_REASON } as const;
    const count = this.startCount(containerPath);
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return { state: "idle" };
    if (found.status !== "present") return unreadable;
    const state = await this.options.inner.inspectWorktreeRun(this.onCopy(ref, containerPath));
    if (state.state !== "idle") return state;
    if (this.startCount(containerPath) !== count) {
      const later = this.copies.starts.get(containerPath);
      return later === undefined ? unreadable : running(later.attemptId);
    }
    return (await this.discard(containerPath)) ? state : unreadable;
  }

  async stopSession(rawRequest: StopRunnerSessionRequest): Promise<StopRunnerSessionResult> {
    const unresolved = "Worktree directory not resolved for agy session abort";
    const request = readPlainRequest<StopRunnerSessionRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const containerPath = await this.copyPathFor(request);
    if (containerPath === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { outcome: "refused", reason: unresolved };

    const collecting = { outcome: "still-running", reason: COLLECTING_REASON } as const;
    const found = await this.options.transfer.exists({ containerPath });
    // Another attempt's start holds the path, so this session has ended and its copy is not ours.
    const start = this.copies.starts.get(containerPath);
    if (start !== undefined && start.attemptId !== request.attemptId) return stoppedByRequestResult(request);
    if (start?.collecting === true) return collecting;
    if (found.status === "absent") {
      // Nothing runs without a copy, and `agy-run` cannot be asked about a missing directory.
      const stopped = await this.afterConfirmedStop(containerPath, false, request.attemptId);
      return stopped ? stoppedByRequestResult(request) : collecting;
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.stopSession(this.onCopy(request, containerPath));
    if (result.outcome !== "terminated") return result;
    return (await this.afterConfirmedStop(containerPath, true, request.attemptId)) ? result : collecting;
  }

  async abortWorktreeRun(rawRequest: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult> {
    const unresolved = "Worktree directory not resolved for agy worktree abort";
    const request = readPlainRequest<AbortWorktreeRunRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const containerPath = await this.copyPathFor(request);
    if (containerPath === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { outcome: "refused", reason: unresolved };

    const collecting = { outcome: "still-running", reason: COLLECTING_REASON } as const;
    const found = await this.options.transfer.exists({ containerPath });
    if (this.copies.starts.get(containerPath)?.collecting === true) return collecting;
    if (found.status === "absent") {
      const stopped = await this.afterConfirmedStop(containerPath, false);
      return stopped ? { outcome: "aborted", endedAtIso: new Date().toISOString() } : collecting;
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.abortWorktreeRun(this.onCopy(request, containerPath));
    if (result.outcome !== "aborted") return result;
    return (await this.afterConfirmedStop(containerPath, true)) ? result : collecting;
  }

  /**
   * A start in flight is told and removes its copy itself; otherwise the copy
   * goes, uncollected. False when the start is already collecting. A stop names
   * its attempt and leaves another attempt's start alone; an abort is by
   * directory and names none.
   */
  private async afterConfirmedStop(
    containerPath: string,
    hasCopy: boolean,
    attemptId?: string,
  ): Promise<boolean> {
    const start = this.copies.starts.get(containerPath);
    if (start === undefined) {
      if (hasCopy) await this.discard(containerPath);
    } else if (attemptId === undefined || start.attemptId === attemptId) {
      if (start.collecting) return false;
      start.stopped = true;
    }
    return true;
  }

  private startCount(containerPath: string): number {
    return this.copies.startCounts.get(containerPath) ?? 0;
  }

  /** The copy of a recorded agy lane's worktree, or null when the ref is not one. */
  private async copyPathFor(ref: CopyRef): Promise<string | null | typeof LOOKUP_FAILED> {
    try {
      if (typeof ref.attemptId !== "string") return null;
      const runner = ref.runner ?? (await this.options.resolveAttempt?.(ref.attemptId))?.runner;
      if (runner?.kind !== "agy") return null;
      const home =
        ref.worktreePath ??
        (await this.options.resolveWorktreePath?.(ref.attemptId)) ??
        (await this.options.resolveAttempt?.(ref.attemptId))?.worktreePath;
      return isSafeAgyWorktreePath(home) ? this.containerPathOf(home) : null;
    } catch {
      return LOOKUP_FAILED;
    }
  }

  private containerPathOf(homeWorktreePath: string): string {
    const name = createHash("sha256").update(homeWorktreePath).digest("hex").slice(0, 32);
    return `${this.options.agyRoot}/${name}`;
  }

  /** `ref` as the inner runner is to see it: on the copy, under its own runner record. */
  private onCopy<T extends { readonly attemptId: string }>(
    ref: T,
    containerPath: string,
  ): T & { readonly worktreePath: string; readonly runner: AttemptRunnerRecord | undefined } {
    return { ...ref, worktreePath: containerPath, runner: this.options.inner.describeRunner() };
  }

  private blocked(reason: string, runner?: AttemptRunnerRecord): StartRunnerSessionResult {
    const record = runner ?? this.options.inner.describeRunner();
    return { outcome: "blocked", reason, ...(record !== undefined ? { runner: record } : {}) };
  }

  /** False when the copy may still be there; the next start or inspect tries again. */
  private discard(containerPath: string): Promise<boolean> {
    const removed = this.options.transfer
      .discard({ containerPath })
      .then((result) => result.status === "discarded");
    const settled = removed.catch(() => false);
    const pending: Promise<void> = Promise.all([this.copies.discards.get(containerPath), settled]).then(() => {
      // The entry goes once nothing is left to wait for.
      if (this.copies.discards.get(containerPath) === pending) this.copies.discards.delete(containerPath);
    });
    this.copies.discards.set(containerPath, pending);
    return removed;
  }

  private async discardAndRefuse(
    containerPath: string,
    reason: string,
  ): Promise<StartRunnerSessionResult> {
    await this.discard(containerPath);
    return { outcome: "refused", reason };
  }
}

function activeStatus(): RunnerSessionStatus {
  return {
    runnerReachable: "reachable",
    workspacePreparation: "prepared",
    workerCommand: "active",
    completionReceipt: null,
    artifactsCollected: false,
  };
}

/** The status of a session that left no copy: ended, with no exit status of its own. */
function endedStatus(session: RunnerSessionRef): RunnerSessionStatus {
  return {
    runnerReachable: "reachable",
    workspacePreparation: "prepared",
    workerCommand: "ended",
    completionReceipt: {
      attemptId: session.attemptId,
      sessionId: session.sessionId,
      endedAtIso: new Date().toISOString(),
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: false,
    },
    artifactsCollected: false,
  };
}
