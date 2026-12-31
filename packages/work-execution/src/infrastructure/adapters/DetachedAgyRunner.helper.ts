/**
 * DetachedAgyRunner: an `ExecutionRunnerPort` around the runner an agy host
 * has today, where the lane is started inside a detached job of
 * `DetachedAgyLaneJobs`. `startSession` starts a job and answers `started`
 * with the job id at once; an inspect reports the job and, at its end, the
 * outcome in `settledStart`. With the option `startsJobs` false a start goes
 * straight to the inner runner, but a job that already exists is still read
 * and stopped, so that turning jobs off never loses an open one. While a job
 * is alive the inner runner is never asked: it knows nothing of the job's
 * copy and would remove it.
 *
 * The job's time limit is the request's own minus `reserveSeconds`, at least
 * sixty seconds but never more than the request's own, so the checks after the
 * run stay inside the limit whenever it leaves room for them; the hard
 * limit the job may be killed at is the request's own plus a slack of ten
 * minutes. Both travel on the start input: the request text carries the time
 * limit alone, because the job request's schema is exact.
 *
 * The hostile input of this unit: the job states come decoded from the
 * injected job functions and the record from the store, decoded once at that
 * boundary, so this unit reads no text of its own and the bounds of the job
 * helper stay. A request that misses a field, holds a `null` or a wrong type
 * is a typed refusal for a start and an unknown status for an inspect, never
 * a named error. An unknown key of a request is passed on unchanged to the
 * inner runner and left out of a job, whose schema is exact. An attempt id is
 * only ever part of a checked job id, never a key, so a reserved key
 * (`__proto__`, `constructor`, `prototype`) can occur nowhere; an id that
 * cannot make one is refused. No array is read here except the guard checks,
 * which the job helper already decoded.
 */

import {
  agyLaneJobId,
  encodeAgyLaneJobRequest,
  parseAgyLaneJobId,
  type AgyLaneJobResult,
  type AgyLaneStartRequestPlain,
} from "../../domain/agy-lane-job.js";
import type {
  AgyLaneJobReadResult,
  AgyLaneJobSelector,
  AgyLaneJobStartInput,
  AgyLaneJobStartResult,
  AgyLaneJobStopResult,
} from "./DetachedAgyLaneJobs.helper.js";
import type {
  AbortWorktreeRunRequest,
  AbortWorktreeRunResult,
  ExecutionRunnerPort,
  ListRunnerSessionsRef,
  ListRunnerSessionsResult,
  RunnerSessionRef,
  RunnerSessionStatus,
  RunnerIsolationCapabilities,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
  StopRunnerSessionRequest,
  StopRunnerSessionResult,
  WorktreeRunRef,
  WorktreeRunState,
} from "../../application/ports/out/ExecutionRunnerPort.out-port.js";
import type { AgyGuardCheckRecord } from "../../domain/agy-guard-check.js";
import type { AttemptRecord } from "../../domain/execution-records.js";
import { validateRecordedHost } from "../../domain/relaunch-plan-validation.js";
import { readPlainRequest, unknownStatus, AGY_RUN_TIMEOUT_MARGIN_SECONDS } from "./AgyRunnerAdapter.adapter.js";
import { AGY_GUARD_TIMEOUT_MS } from "./AgyGuardAdapter.adapter.js";

/**
 * The start input of a job: the job helper's own input, plus the hard limit
 * the job's wrapper may kill at. The helper's functions take this input too;
 * the extra field is for the command that runs inside the job.
 */
export type DetachedAgyJobStartInput = AgyLaneJobStartInput & {
  readonly hardLimitSeconds: number;
};

/**
 * The functions of `DetachedAgyLaneJobs`, injected as one object, each bound
 * to its executor and options by the composition.
 */
export interface DetachedAgyLaneJobFunctions {
  readonly startAgyLaneJob: (
    input: DetachedAgyJobStartInput,
  ) => Promise<AgyLaneJobStartResult>;
  readonly readAgyLaneJob: (
    job: AgyLaneJobSelector,
  ) => Promise<AgyLaneJobReadResult>;
  readonly requestAgyLaneJobStop: (
    job: AgyLaneJobSelector,
  ) => Promise<AgyLaneJobStopResult>;
}

export interface DetachedAgyRunnerOptions {
  /** The runner an agy host has today, which the jobs drive. */
  readonly inner: ExecutionRunnerPort;
  /** The installation's name of the host the jobs run on. */
  readonly hostName: string;
  readonly jobs: DetachedAgyLaneJobFunctions;
  /** Whether a start starts a job; false starts through the inner runner. */
  readonly startsJobs: boolean;
  /**
   * Seconds taken out of the request's time limit for the checks after the
   * run. A value that is not a non-negative whole number of seconds refuses
   * a job start.
   */
  readonly reserveSeconds: number;
  /**
   * How long a stop reads the job every second before it gives up. Never longer than the longest settle time
   * plus one guard check; a value that is negative or not finite means one read and no wait.
   */
  readonly stopWaitSeconds: number;
  /** The recorded attempt; its dispatch revision and worktree path. */
  readonly resolveAttempt?: (
    attemptId: string,
  ) => Promise<AttemptRecord | null> | AttemptRecord | null;
  /** The pause between two reads of a stopping job; a real timer by default. */
  readonly sleep?: (seconds: number) => Promise<void>;
  /** The clock of the receipts and of the stop window; the real one by default. */
  readonly clock?: () => Date;
}

/** Seconds the job keeps for its own checks after the run, even on a short limit. */
const MIN_JOB_SECONDS = 60;

/** Slack the hard limit adds to the request's limit, in seconds. */
const HARD_LIMIT_SLACK_SECONDS = 600;

/** The longest wait of a stop: a settle time of an hour, one guard check of two minutes and ten seconds. */
const MAX_STOP_WAIT_SECONDS = 3730;

/** The pause between two reads of a stopping job. */
const STOP_POLL_SECONDS = 1;

const HOSTILE_START_REASON =
  "The agy lane start request is malformed or hostile";
const INVALID_START_REASON =
  "The agy lane start request misses a field or holds an invalid value";
const NO_DISPATCH_REASON = "No dispatch revision names no agy lane job";
const BAD_LIMIT_REASON =
  "The time limit of an agy lane job must be a positive whole number of seconds";
const BAD_ATTEMPT_REASON = "The attempt id cannot name an agy lane job";
const START_UNKNOWN_REASON = "The agy lane job start could not be confirmed";
const JOB_UNREADABLE_REASON = "The agy lane job could not be read";
const JOB_STOP_UNREADABLE_REASON =
  "The agy lane job could not be asked to stop";
const JOB_STILL_RUNNING_REASON = "The agy lane job has not ended yet";
const DEAD_JOB_START_REASON = "The agy lane job ended without its result";
const LOOKUP_FAILED_REASON = "The recorded attempt could not be read";
const STOP_UNRESOLVED_REASON =
  "Worktree directory not resolved for the agy lane stop";
const NOT_A_LANE_WORKTREE_REASON = "Not an agy lane worktree";
const BAD_RESERVE_REASON =
  "The reserve time of an agy lane job must be a non-negative whole number of seconds";

/** Seconds for copying the worktree out and the edits back. */
export const AGY_LANE_JOB_COPY_SECONDS = 60;

/**
 * What a lane leaves of the attempt's time limit for the end of its job: the
 * margin a run may take past its own limit, the settle time, the last guard
 * check and the copies. The caller's deadline stays the attempt's own limit.
 */
export function agyLaneJobReserveSeconds(settleSeconds: number): number {
  return (
    AGY_RUN_TIMEOUT_MARGIN_SECONDS +
    settleSeconds +
    AGY_GUARD_TIMEOUT_MS / 1000 +
    AGY_LANE_JOB_COPY_SECONDS
  );
}

/** One stop request a job stop can be asked with, beside the job it names. */
interface JobStopRequest {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly gracePeriodSeconds: number;
  readonly worktreePath?: string;
}

export class DetachedAgyRunner implements ExecutionRunnerPort {
  constructor(private readonly options: DetachedAgyRunnerOptions) {}

  describeCapabilities(): RunnerIsolationCapabilities {
    return this.options.inner.describeCapabilities();
  }

  describeRunner() {
    return this.options.inner.describeRunner?.();
  }

  /**
   * The checks of the inner runner are handed over as they are; those of a job
   * travel in the `settledStart` of its finished inspect.
   */
  takeAgyGuardChecks(attemptId: string): readonly AgyGuardCheckRecord[] {
    return this.options.inner.takeAgyGuardChecks?.(attemptId) ?? [];
  }

  async listSessions(
    ref?: ListRunnerSessionsRef,
  ): Promise<ListRunnerSessionsResult> {
    const listed = this.options.inner.listSessions?.(ref);
    return (
      listed ?? {
        ok: false,
        error: "unreadable",
        reason: "The inner runner reports no session list",
      }
    );
  }

  async startSession(
    rawRequest: StartRunnerSessionRequest,
  ): Promise<StartRunnerSessionResult> {
    const request = readPlainRequest<StartRunnerSessionRequest>(
      rawRequest,
      "requiredCapabilities",
    );
    if (request === null)
      return { outcome: "refused", reason: HOSTILE_START_REASON };
    if (!this.options.startsJobs) {
      // Before any other check, and without a look at the jobs: the body of a
      // job starts its lane this way, so a look here would attach it to itself.
      if (!startRequestShapeWellFormed(request)) {
        return { outcome: "refused", reason: INVALID_START_REASON };
      }
      return this.options.inner.startSession(request);
    }
    if (request.dispatchRevision === undefined) {
      return { outcome: "runner-unavailable", reason: NO_DISPATCH_REASON };
    }
    if (!isPositiveWholeSeconds(request.timeLimitSeconds)) {
      return { outcome: "refused", reason: BAD_LIMIT_REASON };
    }
    const dispatchRevision = request.dispatchRevision;
    const id = agyLaneJobId(request.attemptId, dispatchRevision);
    if (id === null) {
      return { outcome: "refused", reason: BAD_ATTEMPT_REASON };
    }
    if (!isNonNegativeSafeInteger(this.options.reserveSeconds)) {
      return { outcome: "refused", reason: BAD_RESERVE_REASON };
    }
    const timeLimitSeconds = Math.min(
      request.timeLimitSeconds,
      Math.max(
        MIN_JOB_SECONDS,
        request.timeLimitSeconds - this.options.reserveSeconds,
      ),
    );
    const jobRequest = {
      hostName: this.options.hostName,
      start: jobStartFields(request, timeLimitSeconds),
    };
    if (encodeAgyLaneJobRequest(jobRequest) === null) {
      return { outcome: "refused", reason: INVALID_START_REASON };
    }
    const answer = await this.options.jobs.startAgyLaneJob({
      attemptId: request.attemptId,
      dispatchRevision,
      hardLimitSeconds: request.timeLimitSeconds + HARD_LIMIT_SLACK_SECONDS,
      request: jobRequest,
    });
    return this.mapStartAnswer(answer, id, {
      attemptId: request.attemptId,
      dispatchRevision,
    });
  }

  async inspectSession(
    rawSession: RunnerSessionRef,
  ): Promise<RunnerSessionStatus> {
    const session = readPlainRequest<RunnerSessionRef>(rawSession);
    if (session === null || !sessionRefWellFormed(session)) {
      return unknownStatus();
    }
    const job = parseAgyLaneJobId(session.sessionId);
    if (job === null || job.attemptId !== session.attemptId) {
      return this.options.inner.inspectSession(session);
    }
    const read = await this.options.jobs.readAgyLaneJob({
      attemptId: job.attemptId,
      dispatchRevision: job.dispatchRevision,
    });
    if (read.outcome === "running") return activeStatus();
    if (read.outcome === "finished") {
      return finishedStatus(session.attemptId, session.sessionId, read.result);
    }
    if (read.outcome === "unknown") return unknownStatus();
    return this.inspectLaneLeftByJob(session.attemptId, session.worktreePath);
  }

  async inspectWorktreeRun(rawRef: WorktreeRunRef): Promise<WorktreeRunState> {
    const ref = readPlainRequest<WorktreeRunRef>(rawRef);
    if (ref === null || !worktreeRefWellFormed(ref)) {
      return { state: "unknown", reason: NOT_A_LANE_WORKTREE_REASON };
    }
    let record: AttemptRecord | null;
    try {
      record = (await this.options.resolveAttempt?.(ref.attemptId)) ?? null;
    } catch {
      return { state: "unknown", reason: LOOKUP_FAILED_REASON };
    }
    if (record === null) {
      return { state: "unknown", reason: LOOKUP_FAILED_REASON };
    }
    if (record.dispatchRevision === undefined) {
      return this.innerWorktreeState(ref);
    }
    if (!isNonNegativeSafeInteger(record.dispatchRevision)) {
      return { state: "unknown", reason: JOB_UNREADABLE_REASON };
    }
    const dispatchRevision = record.dispatchRevision;
    const id = agyLaneJobId(ref.attemptId, dispatchRevision);
    if (id === null) {
      return { state: "unknown", reason: JOB_UNREADABLE_REASON };
    }
    const read = await this.options.jobs.readAgyLaneJob({
      attemptId: ref.attemptId,
      dispatchRevision,
    });
    if (read.outcome === "running") return { state: "running", sessionId: id };
    if (
      read.outcome === "finished" &&
      dispatchStillOpen(record, dispatchRevision)
    ) {
      return { state: "running", sessionId: id };
    }
    if (read.outcome === "unknown")
      return { state: "unknown", reason: JOB_UNREADABLE_REASON };
    return this.innerWorktreeState(ref);
  }

  async stopSession(
    rawRequest: StopRunnerSessionRequest,
  ): Promise<StopRunnerSessionResult> {
    const request = readPlainRequest<StopRunnerSessionRequest>(rawRequest);
    if (
      request === null ||
      !sessionRefWellFormed(request) ||
      !graceWellFormed(request.gracePeriodSeconds)
    ) {
      return { outcome: "refused", reason: STOP_UNRESOLVED_REASON };
    }
    const job = parseAgyLaneJobId(request.sessionId);
    if (job === null || job.attemptId !== request.attemptId) {
      return this.options.inner.stopSession(request);
    }
    return this.stopJobRun(
      { attemptId: job.attemptId, dispatchRevision: job.dispatchRevision },
      request,
    );
  }

  async abortWorktreeRun(
    rawRequest: AbortWorktreeRunRequest,
  ): Promise<AbortWorktreeRunResult> {
    const request = readPlainRequest<AbortWorktreeRunRequest>(rawRequest);
    if (
      request === null ||
      !worktreeRefWellFormed(request) ||
      !graceWellFormed(request.gracePeriodSeconds)
    ) {
      return { outcome: "refused", reason: STOP_UNRESOLVED_REASON };
    }
    const record = await this.attemptRecord(request.attemptId);
    if (record === null) {
      return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    }
    if (record.dispatchRevision === undefined) return this.innerAbort(request);
    if (!isNonNegativeSafeInteger(record.dispatchRevision)) {
      return { outcome: "unknown", reason: BAD_ATTEMPT_REASON };
    }
    const id = agyLaneJobId(request.attemptId, record.dispatchRevision);
    if (id === null) {
      return { outcome: "unknown", reason: BAD_ATTEMPT_REASON };
    }
    const job = {
      attemptId: request.attemptId,
      dispatchRevision: record.dispatchRevision,
      id,
    };
    const read = await this.options.jobs.readAgyLaneJob(job);
    if (read.outcome === "unknown") {
      return { outcome: "unknown", reason: JOB_UNREADABLE_REASON };
    }
    if (read.outcome === "running") {
      const stopped = await this.stopJobRun(job, {
        ...request,
        sessionId: job.id,
      });
      return abortAnswerOf(stopped);
    }
    if (read.outcome === "finished" && read.result.start.outcome !== "blocked") {
      return { outcome: "aborted", endedAtIso: read.result.endedAtIso };
    }
    if (read.outcome === "absent") return this.innerAbort(request);
    return abortAnswerOf(
      await this.stopLaneLeftByJob({
        attemptId: job.attemptId,
        sessionId: job.id,
        gracePeriodSeconds: request.gracePeriodSeconds,
        worktreePath: request.worktreePath,
      }),
    );
  }

  // The start answers

  private async mapStartAnswer(
    answer: AgyLaneJobStartResult,
    id: string,
    job: AgyLaneJobSelector,
  ): Promise<StartRunnerSessionResult> {
    const started = { outcome: "started", sessionId: id } as const;
    switch (answer.outcome) {
      case "started":
      case "exists":
        return started;
      case "busy":
        return {
          outcome: "runner-unavailable",
          reason: "one agy lane at a time",
        };
      case "no-scope":
        return {
          outcome: "runner-unavailable",
          reason: "the agy job host has no process scope",
        };
      case "refused":
        return {
          outcome: "runner-unavailable",
          reason: `the agy job start refused: ${answer.reason}`,
        };
      case "unknown": {
        const read = await this.options.jobs.readAgyLaneJob(job);
        return jobMayHaveRun(read)
          ? started
          : { outcome: "unknown", reason: START_UNKNOWN_REASON };
      }
    }
  }

  // The inspect answers

  /**
   * A job that ended without its result may have left a lane alive; only the
   * inner runner can tell, by the lane's own directory. An idle lane is an
   * ended session that never completed: `runner-unavailable`, never a success.
   */
  private async inspectLaneLeftByJob(
    attemptId: string,
    worktreePath?: string,
  ): Promise<RunnerSessionStatus> {
    const record = await this.attemptRecord(attemptId);
    const path = worktreePath ?? record?.worktreePath;
    if (typeof path !== "string") return unknownStatus();
    const status = await this.options.inner.inspectSession({
      attemptId,
      sessionId: `agy-${attemptId}`,
      worktreePath: path,
      runner: this.options.inner.describeRunner?.(),
    });
    if (status.workerCommand === "active") return status;
    if (status.workerCommand !== "ended") return unknownStatus();
    return {
      runnerReachable: "reachable",
      workspacePreparation: "prepared",
      workerCommand: "ended",
      completionReceipt: null,
      artifactsCollected: false,
      settledStart: {
        result: {
          outcome: "runner-unavailable",
          reason: DEAD_JOB_START_REASON,
        },
      },
    };
  }

  // The stop answers

  /**
   * Asks the job to stop and reads it every second until it has ended, for at
   * most `stopWaitSeconds`: the job still settles and checks the guard after
   * the lane has ended. How it ended then decides the answer, before any
   * `terminated`.
   */
  private async stopJobRun(
    job: AgyLaneJobSelector,
    request: JobStopRequest,
  ): Promise<StopRunnerSessionResult> {
    const stopped = await this.options.jobs.requestAgyLaneJobStop(job);
    if (stopped.outcome === "unknown")
      return { outcome: "unknown", reason: JOB_STOP_UNREADABLE_REASON };
    const ended =
      stopped.outcome === "requested"
        ? await this.awaitJobEnd(job)
        : await this.options.jobs.readAgyLaneJob(job);
    if (ended.outcome === "running")
      return { outcome: "still-running", reason: JOB_STILL_RUNNING_REASON };
    if (ended.outcome === "unknown")
      return { outcome: "unknown", reason: JOB_UNREADABLE_REASON };
    if (
      ended.outcome === "finished" &&
      ended.result.start.outcome !== "blocked"
    ) {
      return {
        outcome: "terminated",
        receipt: {
          attemptId: request.attemptId,
          sessionId: request.sessionId,
          endedAtIso: ended.result.endedAtIso,
          authoritative: true,
          exitStatus: null,
          stoppedByRequest: true,
        },
      };
    }
    return this.stopLaneLeftByJob(request);
  }

  /**
   * A job that ended without a result, or with `blocked`, may have left a lane
   * alive. It is stopped through the inner runner with the session id
   * `agy-<attempt id>`, never with the job id: only that id can name a live
   * lane, and every other one reads as a finished run that ends nothing.
   */
  private async stopLaneLeftByJob(
    request: JobStopRequest,
  ): Promise<StopRunnerSessionResult> {
    const record = await this.attemptRecord(request.attemptId);
    const path = request.worktreePath ?? record?.worktreePath;
    if (typeof path !== "string")
      return { outcome: "unknown", reason: LOOKUP_FAILED_REASON };
    return this.options.inner.stopSession({
      attemptId: request.attemptId,
      sessionId: `agy-${request.attemptId}`,
      gracePeriodSeconds: request.gracePeriodSeconds,
      worktreePath: path,
      runner: this.options.inner.describeRunner?.(),
    });
  }

  /** Reads the job every second until it has ended, for at most `stopWaitSeconds`. */
  private async awaitJobEnd(
    job: AgyLaneJobSelector,
  ): Promise<AgyLaneJobReadResult> {
    const deadline =
      this.nowMs() + stopWaitSecondsOf(this.options.stopWaitSeconds) * 1000;
    for (;;) {
      const read = await this.options.jobs.readAgyLaneJob(job);
      if (read.outcome === "running" || read.outcome === "unknown") {
        if (this.nowMs() >= deadline) return read;
        await this.pause();
        continue;
      }
      return read;
    }
  }

  // Shared reads

  private async attemptRecord(
    attemptId: string,
  ): Promise<AttemptRecord | null> {
    try {
      const record = await this.options.resolveAttempt?.(attemptId);
      return record ?? null;
    } catch {
      return null;
    }
  }

  private async innerWorktreeState(
    ref: WorktreeRunRef,
  ): Promise<WorktreeRunState> {
    const state = this.options.inner.inspectWorktreeRun?.(ref);
    return (
      (await state) ?? { state: "unknown", reason: NOT_A_LANE_WORKTREE_REASON }
    );
  }

  private innerAbort(
    request: AbortWorktreeRunRequest,
  ): Promise<AbortWorktreeRunResult> {
    const aborted = this.options.inner.abortWorktreeRun?.(request);
    return (
      aborted ??
      Promise.resolve({
        outcome: "unknown",
        reason: NOT_A_LANE_WORKTREE_REASON,
      })
    );
  }

  private nowMs(): number {
    return (this.options.clock?.() ?? new Date()).getTime();
  }

  private pause(): Promise<void> {
    const sleep = this.options.sleep;
    return sleep !== undefined
      ? sleep(STOP_POLL_SECONDS)
      : new Promise((resolve) => setTimeout(resolve, STOP_POLL_SECONDS * 1000));
  }
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** Whether an optional runner ref carries a complete recorded runner. */
function isOptionalRunner(value: unknown): boolean {
  return value === undefined || validateRecordedHost(value).ok;
}

function graceWellFormed(value: unknown): boolean {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= 0
  );
}

/** Whether a session ref carries every field its contract requires, with usable types. */
function sessionRefWellFormed(ref: {
  readonly attemptId: unknown;
  readonly sessionId?: unknown;
  readonly worktreePath?: unknown;
  readonly runner?: unknown;
}): boolean {
  return (
    typeof ref.attemptId === "string" &&
    typeof ref.sessionId === "string" &&
    isOptionalString(ref.worktreePath) &&
    isOptionalRunner(ref.runner)
  );
}

/** Whether a worktree ref carries every field its contract requires, with usable types. */
function worktreeRefWellFormed(ref: {
  readonly attemptId: unknown;
  readonly worktreePath?: unknown;
  readonly runner?: unknown;
}): boolean {
  return (
    typeof ref.attemptId === "string" &&
    typeof ref.worktreePath === "string" &&
    isOptionalRunner(ref.runner)
  );
}

// Plain helpers

/** A finished job counts as running while its dispatch has not moved on. */
function dispatchStillOpen(
  record: AttemptRecord,
  dispatchRevision: number,
): boolean {
  return (
    (record.state === "dispatching" || record.state === "reconciling") &&
    record.sessionId === null &&
    record.dispatchRevision === dispatchRevision
  );
}

/** The seconds a stop may wait: a wait that is negative or not finite is none, a longer one is cut to the maximum. */
function stopWaitSecondsOf(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_STOP_WAIT_SECONDS)
    : 0;
}

function isPositiveWholeSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

/**
 * Whether a start request carries every field its contract requires, with
 * usable types. Unknown keys are left out of the probe, as they are left out
 * of a job; a job's own codec is the authority on the declared fields.
 */
function startRequestShapeWellFormed(
  request: StartRunnerSessionRequest,
): boolean {
  if (
    request.dispatchRevision !== undefined &&
    !isNonNegativeSafeInteger(request.dispatchRevision)
  ) {
    return false;
  }
  const start = jobStartFields(request, request.timeLimitSeconds);
  return (
    encodeAgyLaneJobRequest({ hostName: "agy-lanes", start }) !== null
  );
}

/** Whether a job read says the job existed and may have run its lane. */
function jobMayHaveRun(read: AgyLaneJobReadResult): boolean {
  return (
    read.outcome === "running" ||
    read.outcome === "finished" ||
    read.outcome === "ended-without-result"
  );
}

/**
 * The fields of the request a job carries. Only the declared keys go in: an
 * unknown key of a request is passed on unchanged to the inner runner and left
 * out of the job, whose schema is exact.
 */
function jobStartFields(
  request: StartRunnerSessionRequest,
  timeLimitSeconds: number,
): AgyLaneStartRequestPlain {
  const fields = {
    attemptId: request.attemptId,
    worktreePath: request.worktreePath,
    briefPackagePath: request.briefPackagePath,
    baseCommit: request.baseCommit,
    stepLimit: request.stepLimit,
    timeLimitSeconds,
    requiredCapabilities: request.requiredCapabilities,
  };
  return {
    ...fields,
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    // The job checks its own directory against the attempt and this number.
    ...(request.dispatchRevision === undefined
      ? {}
      : { dispatchRevision: request.dispatchRevision }),
    ...(request.agent === undefined ? {} : { agent: request.agent }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.variant === undefined ? {} : { variant: request.variant }),
    ...(request.seatOverride === undefined
      ? {}
      : { seatOverride: request.seatOverride }),
    ...(request.modelAssignment === undefined
      ? {}
      : { modelAssignment: request.modelAssignment }),
  };
}

/** The status of a job that reads as running. */
function activeStatus(): RunnerSessionStatus {
  return {
    runnerReachable: "reachable",
    workspacePreparation: "prepared",
    workerCommand: "active",
    completionReceipt: null,
    artifactsCollected: false,
  };
}

/**
 * A finished job: ended, with the job's own start outcome and its guard
 * checks in `settledStart`. An authoritative receipt exists only for a start
 * that was `started`; every other outcome stays receipt-less, so a reader
 * that does not know `settledStart` never sees a success.
 */
function finishedStatus(
  attemptId: string,
  jobId: string,
  result: AgyLaneJobResult,
): RunnerSessionStatus {
  const started = result.start.outcome === "started";
  const start = started
    ? { ...result.start, sessionId: jobId }
    : result.start;
  const receipt = started
    ? {
        attemptId,
        sessionId: jobId,
        endedAtIso: result.endedAtIso,
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: false,
      }
    : null;
  return {
    runnerReachable: "reachable",
    workspacePreparation: "prepared",
    workerCommand: "ended",
    completionReceipt: receipt,
    artifactsCollected: false,
    settledStart: { result: start, guardChecks: result.guardChecks },
  };
}

/** A stop answer as the same abort answer, by directory. */
function abortAnswerOf(
  result: StopRunnerSessionResult,
): AbortWorktreeRunResult {
  switch (result.outcome) {
    case "terminated":
      return { outcome: "aborted", endedAtIso: result.receipt.endedAtIso };
    case "still-running":
      return { outcome: "still-running", reason: result.reason };
    case "refused":
      return { outcome: "refused", reason: result.reason };
    case "unknown":
      return { outcome: "unknown", reason: result.reason };
  }
}
