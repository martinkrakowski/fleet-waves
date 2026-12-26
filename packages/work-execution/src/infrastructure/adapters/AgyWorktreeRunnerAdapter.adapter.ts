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
import type { AttemptRecord, AttemptRunnerRecord } from "../../domain/execution-records.js";
import {
  type ActiveAttemptIdsResolver,
  HELD_BY_ANOTHER_REASON,
  checkOtherActiveAttemptForWorktree,
  endedStatus,
  isSafeAgyWorktreePath,
  readPlainGuardRequest,
  readPlainRequest,
  stoppedByRequestResult,
  unknownStatus,
} from "./AgyRunnerAdapter.adapter.js";

/** The agy runner this adapter drives, with the methods it relies on. */
export type AgyCopyRunner = ExecutionRunnerPort &
  Required<Pick<ExecutionRunnerPort, "describeRunner" | "inspectWorktreeRun" | "abortWorktreeRun">>;

/** One start in flight; `seeded` once the copy is its own, `stopped` set by a confirmed stop. */
interface AgyStart {
  readonly attemptId: string;
  seeded: boolean;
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
  /** Asked with the worktree's own path, never the copy's. */
  readonly resolveActiveAttemptIdsForWorktree?: ActiveAttemptIdsResolver;
}

const LOOKUP_FAILED = Symbol("attempt lookup failed");
const LOOKUP_FAILED_REASON = "The recorded attempt could not be read";
const COPY_UNREADABLE_REASON = "The agy copy could not be checked";
const LANE_IN_COPY_REASON = "A lane runs, or may run, in the agy copy";
const STOPPED_REASON = "agy start was stopped; its edits were discarded";
const COLLECTING_REASON = "agy edits are being collected; ask again once the start has ended";

type CopyRef = Pick<RunnerSessionRef, "attemptId" | "worktreePath" | "runner">;

interface CopyPaths {
  readonly homeWorktreePath: string;
  readonly containerPath: string;
}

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
    const start = { attemptId: request.attemptId, seeded: false, stopped: false, collecting: false };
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

    const paths = { homeWorktreePath: request.worktreePath, containerPath };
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
    start.seeded = true;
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
    const session = readPlainGuardRequest<RunnerSessionRef>(rawSession);
    if (session === null) return unknownStatus();
    const paths = await this.copyPathsFor(session);
    if (paths === LOOKUP_FAILED || paths === null) return unknownStatus();
    const { containerPath } = paths;
    const holder = await this.otherHolderOf(paths.homeWorktreePath, session.attemptId);
    if (holder === "failed") return unknownStatus();
    const start = this.copies.starts.get(containerPath);
    // This process's own start outweighs what the records say about who holds the path.
    if (start?.attemptId === session.attemptId) return activeStatus();
    if (holder === "other") return endedStatus(session);
    if (holder === "shared") {
      return (await this.isIdle(session.attemptId, containerPath)) ? endedStatus(session) : unknownStatus();
    }
    // A path holds one run at a time: another attempt's start means this session has ended.
    if (start !== undefined) return endedStatus(session);

    const count = this.startCount(containerPath);
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return endedStatus(session);
    if (found.status !== "present") return unknownStatus();
    const status = await this.options.inner.inspectSession(this.onCopy(session, containerPath));
    if (status.workerCommand !== "ended") return status;
    // The inner answer can be unprobed (a finished or stale session id): ask the copy itself.
    const idle = await this.isIdle(session.attemptId, containerPath);
    // A start may have begun while the status command ran: its copy stays.
    if (this.startCount(containerPath) !== count) {
      const later = this.copies.starts.get(containerPath);
      if (later === undefined) return unknownStatus();
      return later.attemptId === session.attemptId ? activeStatus() : endedStatus(session);
    }
    if (!idle) return unknownStatus();
    return (await this.discard(containerPath)) ? status : unknownStatus();
  }

  async inspectWorktreeRun(rawRef: WorktreeRunRef): Promise<WorktreeRunState> {
    const ref = readPlainGuardRequest<WorktreeRunRef>(rawRef);
    if (ref === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const paths = await this.copyPathsFor(ref);
    if (paths === LOOKUP_FAILED) return { state: "unknown", reason: LOOKUP_FAILED_REASON };
    if (paths === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const { containerPath } = paths;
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
    const request = readPlainGuardRequest<StopRunnerSessionRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const paths = await this.copyPathsFor(request);
    if (paths === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (paths === null) return { outcome: "refused", reason: unresolved };
    const { containerPath } = paths;
    const holder = await this.otherHolderOf(paths.homeWorktreePath, request.attemptId);
    if (holder === "failed") return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    const own = this.copies.starts.get(containerPath);
    const ownStart = own?.attemptId === request.attemptId;
    const count = this.startCount(containerPath);
    // A copy this process seeded for this attempt holds its lane, whatever the records say.
    if (holder !== "none" && !(ownStart && own.seeded)) {
      return this.stopOnHeldPath(request, containerPath, holder === "other", ownStart);
    }

    const collecting = { outcome: "still-running", reason: COLLECTING_REASON } as const;
    const found = await this.options.transfer.exists({ containerPath });
    // The wait may have outlived the own start or the recorded holder: both are read again.
    const holderNow = await this.otherHolderOf(paths.homeWorktreePath, request.attemptId);
    if (holderNow === "failed") return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    // Another attempt's start holds the path, so this session has ended and its copy is not ours.
    const start = this.copies.starts.get(containerPath);
    if (start !== undefined && start.attemptId !== request.attemptId) return stoppedByRequestResult(request);
    if (start?.collecting === true) return collecting;
    if (holderNow !== "none" && !(own?.seeded === true && ownStart && start === own)) {
      // A start of this attempt that has since ended may have left its lane in the copy.
      const onlyOthers = holderNow === "other" && !ownStart;
      return this.stopOnHeldPath(request, containerPath, onlyOthers, start !== undefined);
    }
    if (found.status === "absent") {
      // Nothing runs without a copy, and `agy-run` cannot be asked about a missing directory.
      const stopped = await this.afterConfirmedStop(containerPath, false, request.attemptId);
      return stopped ? stoppedByRequestResult(request) : collecting;
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.stopSession(this.onCopy(request, containerPath));
    if (result.outcome !== "terminated") return result;
    // As in an inspect: a finished or stale session is answered without asking what runs.
    if (!(await this.isIdle(request.attemptId, containerPath))) {
      return { outcome: "still-running", reason: LANE_IN_COPY_REASON };
    }
    const mayDiscard = await this.stillUnheld(paths, request.attemptId, count);
    return (await this.afterConfirmedStop(containerPath, mayDiscard, request.attemptId)) ? result : collecting;
  }

  /** False once another attempt may hold the path, or a start has begun since `count` was read. */
  private async stillUnheld(paths: CopyPaths, attemptId: string, count: number): Promise<boolean> {
    const holder = await this.otherHolderOf(paths.homeWorktreePath, attemptId);
    return holder === "none" && this.startCount(paths.containerPath) === count;
  }

  /** Touches nothing: terminated only when the session cannot be what runs on the path. */
  private async stopOnHeldPath(
    request: StopRunnerSessionRequest,
    containerPath: string,
    onlyOthers: boolean,
    ownStart: boolean,
  ): Promise<StopRunnerSessionResult> {
    const over = !ownStart && (onlyOthers || (await this.isIdle(request.attemptId, containerPath)));
    return over ? stoppedByRequestResult(request) : { outcome: "unknown", reason: HELD_BY_ANOTHER_REASON };
  }

  async abortWorktreeRun(rawRequest: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult> {
    const unresolved = "Worktree directory not resolved for agy worktree abort";
    const request = readPlainGuardRequest<AbortWorktreeRunRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const paths = await this.copyPathsFor(request);
    if (paths === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (paths === null) return { outcome: "refused", reason: unresolved };
    const { containerPath } = paths;
    const holder = await this.otherHolderOf(paths.homeWorktreePath, request.attemptId);
    if (holder === "failed") return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    const held = { outcome: "refused", reason: HELD_BY_ANOTHER_REASON } as const;
    if (holder !== "none" || this.startOfAnother(containerPath, request.attemptId)) return held;

    const collecting = { outcome: "still-running", reason: COLLECTING_REASON } as const;
    const found = await this.options.transfer.exists({ containerPath });
    // A start may have begun while the copy was looked for.
    if (this.startOfAnother(containerPath, request.attemptId)) return held;
    if (this.copies.starts.get(containerPath)?.collecting === true) return collecting;
    if (found.status === "absent") {
      const stopped = await this.afterConfirmedStop(containerPath, false, request.attemptId);
      return stopped ? { outcome: "aborted", endedAtIso: new Date().toISOString() } : collecting;
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.abortWorktreeRun(this.onCopy(request, containerPath));
    if (result.outcome !== "aborted") return result;
    return (await this.afterConfirmedStop(containerPath, true, request.attemptId)) ? result : collecting;
  }

  /**
   * A start of the named attempt is told and removes its copy itself; with no start in flight the
   * copy goes, uncollected, when `hasCopy` says there is one to remove. Another attempt's start is left alone. False when the start is already
   * collecting.
   */
  private async afterConfirmedStop(
    containerPath: string,
    hasCopy: boolean,
    attemptId: string,
  ): Promise<boolean> {
    const start = this.copies.starts.get(containerPath);
    if (start === undefined) {
      if (hasCopy) await this.discard(containerPath);
    } else if (start.attemptId === attemptId) {
      if (start.collecting) return false;
      start.stopped = true;
    }
    return true;
  }

  private startOfAnother(containerPath: string, attemptId: string): boolean {
    const start = this.copies.starts.get(containerPath);
    return start !== undefined && start.attemptId !== attemptId;
  }

  private otherHolderOf(homeWorktreePath: string, attemptId: string) {
    return checkOtherActiveAttemptForWorktree(
      this.options.resolveActiveAttemptIdsForWorktree,
      homeWorktreePath,
      attemptId,
    );
  }

  private startCount(containerPath: string): number {
    return this.copies.startCounts.get(containerPath) ?? 0;
  }

  /** The worktree and copy of a recorded agy lane, or null when the ref is not one. */
  private async copyPathsFor(ref: CopyRef): Promise<CopyPaths | null | typeof LOOKUP_FAILED> {
    try {
      if (typeof ref.attemptId !== "string") return null;
      const runner = ref.runner ?? (await this.options.resolveAttempt?.(ref.attemptId))?.runner;
      if (runner?.kind !== "agy") return null;
      const home =
        ref.worktreePath ??
        (await this.options.resolveWorktreePath?.(ref.attemptId)) ??
        (await this.options.resolveAttempt?.(ref.attemptId))?.worktreePath;
      if (!isSafeAgyWorktreePath(home)) return null;
      return { homeWorktreePath: home, containerPath: this.containerPathOf(home) };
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
