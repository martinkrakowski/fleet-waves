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
 * kept while the outcome is not known. The starts in flight are known only to
 * this process.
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
  isSafeAgyWorktreePath,
  readPlainRequest,
  stoppedByRequestResult,
  unknownStatus,
} from "./AgyRunnerAdapter.adapter.js";

/** The agy runner this adapter drives, with the methods it relies on. */
export type AgyCopyRunner = ExecutionRunnerPort &
  Required<Pick<ExecutionRunnerPort, "describeRunner" | "inspectWorktreeRun" | "abortWorktreeRun">>;

/** The starts in flight, by copy path; `stopped` is set by a confirmed stop. */
export type AgyStartsInFlight = Map<string, { stopped: boolean }>;

export interface AgyWorktreeRunnerAdapterOptions {
  readonly inner: AgyCopyRunner;
  readonly transfer: AgyEditTransferPort;
  /** The agy host's worktree root, which holds the copies. */
  readonly agyRoot: string;
  /** Shared by every instance of one composition; absent, this instance's own. */
  readonly startsInFlight?: AgyStartsInFlight;
  readonly resolveWorktreePath?: (attemptId: string) => Promise<string | null> | string | null;
  readonly resolveAttempt?: (attemptId: string) => Promise<AttemptRecord | null> | AttemptRecord | null;
}

const LOOKUP_FAILED = Symbol("attempt lookup failed");
const LOOKUP_FAILED_REASON = "The recorded attempt could not be read";
const COPY_UNREADABLE_REASON = "The agy copy could not be checked";
const STOPPED_REASON = "agy start was stopped; its edits were discarded";

type CopyRef = Pick<RunnerSessionRef, "attemptId" | "worktreePath" | "runner">;

export class AgyWorktreeRunnerAdapter implements ExecutionRunnerPort {
  private readonly startsInFlight: AgyStartsInFlight;

  constructor(private readonly options: AgyWorktreeRunnerAdapterOptions) {
    this.startsInFlight = options.startsInFlight ?? new Map();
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
    if (this.startsInFlight.has(containerPath)) {
      return this.blocked("Worktree already has an agy start in flight");
    }
    const start = { stopped: false };
    this.startsInFlight.set(containerPath, start);
    try {
      return await this.runOnCopy(request, containerPath, start);
    } finally {
      this.startsInFlight.delete(containerPath);
    }
  }

  private async runOnCopy(
    request: StartRunnerSessionRequest,
    containerPath: string,
    start: { readonly stopped: boolean },
  ): Promise<StartRunnerSessionResult> {
    const leftover = await this.clearLeftover(request.attemptId, containerPath);
    if (leftover !== null) return leftover;

    const paths = { homeWorktreePath: request.worktreePath, containerPath };
    const seed = await this.options.transfer.seed(paths);
    if (seed.status !== "seeded") {
      await this.discard(containerPath);
      return seed.status === "refused"
        ? { outcome: "refused", reason: `agy seed refused: ${seed.reason}` }
        : { outcome: "runner-unavailable", reason: `agy seed unknown: ${seed.reason}` };
    }
    if (start.stopped) return this.discardAndRefuse(containerPath, STOPPED_REASON);

    // A throw keeps the copy: the lane may still be running in it.
    const result = await this.options.inner.startSession({ ...request, worktreePath: containerPath });
    if (result.outcome === "blocked" || result.outcome === "unknown") return result;
    if (result.outcome !== "started") {
      await this.discard(containerPath);
      return result;
    }
    if (start.stopped) return this.discardAndRefuse(containerPath, STOPPED_REASON);

    const collected = await this.options.transfer.collect({ ...paths, seedTree: seed.seedTree });
    if (collected.status === "unknown") {
      return this.blocked(`agy edits could not be collected: ${collected.reason}`, result.runner);
    }
    if (collected.status === "refused") {
      return this.discardAndRefuse(containerPath, `agy edits refused: ${collected.reason}`);
    }
    await this.discard(containerPath);
    return result;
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
    if (this.startsInFlight.has(containerPath)) return activeStatus();

    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return endedStatus(session);
    if (found.status !== "present") return unknownStatus();
    const status = await this.options.inner.inspectSession(this.onCopy(session, containerPath));
    if (status.workerCommand !== "ended") return status;
    // A start may have begun while the status command ran: its copy stays.
    if (this.startsInFlight.has(containerPath)) return activeStatus();
    return (await this.discard(containerPath)) ? status : unknownStatus();
  }

  async inspectWorktreeRun(rawRef: WorktreeRunRef): Promise<WorktreeRunState> {
    const ref = readPlainRequest<WorktreeRunRef>(rawRef);
    if (ref === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const containerPath = await this.copyPathFor(ref);
    if (containerPath === LOOKUP_FAILED) return { state: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { state: "unknown", reason: "Not an agy lane worktree" };
    const running = { state: "running", sessionId: `agy-${ref.attemptId}` } as const;
    if (this.startsInFlight.has(containerPath)) return running;

    const unreadable = { state: "unknown", reason: COPY_UNREADABLE_REASON } as const;
    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") return { state: "idle" };
    if (found.status !== "present") return unreadable;
    const state = await this.options.inner.inspectWorktreeRun(this.onCopy(ref, containerPath));
    if (state.state !== "idle") return state;
    if (this.startsInFlight.has(containerPath)) return running;
    return (await this.discard(containerPath)) ? state : unreadable;
  }

  async stopSession(rawRequest: StopRunnerSessionRequest): Promise<StopRunnerSessionResult> {
    const unresolved = "Worktree directory not resolved for agy session abort";
    const request = readPlainRequest<StopRunnerSessionRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const containerPath = await this.copyPathFor(request);
    if (containerPath === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { outcome: "refused", reason: unresolved };

    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") {
      // Nothing runs without a copy, and `agy-run` cannot be asked about a missing directory.
      await this.afterConfirmedStop(containerPath, false);
      return stoppedByRequestResult(request);
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.stopSession(this.onCopy(request, containerPath));
    if (result.outcome === "terminated") await this.afterConfirmedStop(containerPath, true);
    return result;
  }

  async abortWorktreeRun(rawRequest: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult> {
    const unresolved = "Worktree directory not resolved for agy worktree abort";
    const request = readPlainRequest<AbortWorktreeRunRequest>(rawRequest);
    if (request === null) return { outcome: "refused", reason: unresolved };
    const containerPath = await this.copyPathFor(request);
    if (containerPath === LOOKUP_FAILED) return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    if (containerPath === null) return { outcome: "refused", reason: unresolved };

    const found = await this.options.transfer.exists({ containerPath });
    if (found.status === "absent") {
      await this.afterConfirmedStop(containerPath, false);
      return { outcome: "aborted", endedAtIso: new Date().toISOString() };
    }
    if (found.status !== "present") return { outcome: "unknown", reason: COPY_UNREADABLE_REASON };
    const result = await this.options.inner.abortWorktreeRun(this.onCopy(request, containerPath));
    if (result.outcome === "aborted") await this.afterConfirmedStop(containerPath, true);
    return result;
  }

  /** A start in flight is told and removes its copy itself; otherwise the copy goes, uncollected. */
  private async afterConfirmedStop(containerPath: string, hasCopy: boolean): Promise<void> {
    const start = this.startsInFlight.get(containerPath);
    if (start !== undefined) start.stopped = true;
    else if (hasCopy) await this.discard(containerPath);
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
  private async discard(containerPath: string): Promise<boolean> {
    return (await this.options.transfer.discard({ containerPath })).status === "discarded";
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
