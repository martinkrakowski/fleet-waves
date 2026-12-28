// @generated outbound contract scaffold — refined for migration step 1.
/**
 * ExecutionRunnerPort: start, inspect and stop a matching attempt/session with
 * explicit capabilities and strict per-lane directory isolation. The first
 * adapter is OpenCode through `ocm-run` on the attempt's port; it is not
 * implemented in this step.
 */

import type {
  AgyRunUsageRecord,
  AttemptRunnerRecord,
  AttemptSeatOverrideRecord,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import type { AgyGuardCheckRecord } from '../../../domain/agy-guard-check.js';
import type { StopReasonValue } from '../../../domain/value-objects/StopReason.vo.js';

/**
 * Isolation capabilities a runner must declare before an attempt may be
 * dispatched to it. The attempt's requirements must fit this profile;
 * Kubernetes objects and other vendor types stay out of this contract.
 *
 * `filesystemScope: "unknown"` reports an undeclared runner (D4): dispatch
 * refuses it and no flag can waive the refusal. `source` reports how the
 * capability profile was established (D4): `declared` for a v2 declaration,
 * `legacy-asserted` for the v1 and env-only mapping, `undeclared` when the
 * runner carries no declaration. It is optional so records and tests that
 * predate D4 keep their meaning.
 */
export interface RunnerIsolationCapabilities {
  readonly filesystemScope: 'scoped-worktree' | 'inherited-directory' | 'unknown';
  readonly networkEgressRestricted: boolean;
  readonly cpuAndMemoryLimited: boolean;
  readonly processTreeTermination: boolean;
  readonly authoritativeCompletion: boolean;
  readonly artifactPersistence: boolean;
  readonly source?: 'declared' | 'undeclared' | 'legacy-asserted';
}

export type RunnerReachability = 'reachable' | 'unreachable' | 'unknown';

export type WorkspacePreparationState =
  | 'unprepared'
  | 'preparing'
  | 'prepared'
  | 'failed';

export type WorkerCommandPhase = 'not-started' | 'active' | 'ended';

/**
 * Runner states reported separately. They must not collapse into one
 * "running" flag.
 */
export interface RunnerSessionStatusBase {
  readonly runnerReachable: RunnerReachability;
  readonly workspacePreparation: WorkspacePreparationState;
  readonly workerCommand: WorkerCommandPhase;
  readonly completionReceipt: CommandCompletionReceipt | null;
  readonly artifactsCollected: boolean;
}

/**
 * The status of a runner that reports how a start settled after it returned:
 * the start result (`started`, `refused`, `runner-unavailable` or `blocked`)
 * and the guard checks of that start. A failed result comes with
 * `completionReceipt: null`, so a reader that does not know this field never
 * sees a success.
 */
export interface RunnerSessionStatusWithSettledStart extends RunnerSessionStatusBase {
  readonly settledStart?: {
    readonly result: Exclude<StartRunnerSessionResult, { readonly outcome: 'unknown' }>;
    readonly guardChecks?: readonly AgyGuardCheckRecord[];
  };
}

/**
 * A session status. Runners that do not report a settled start answer the
 * base shape alone; `settledStart` is absent for them.
 */
export type RunnerSessionStatus = RunnerSessionStatusBase | RunnerSessionStatusWithSettledStart;

export interface StartRunnerSessionRequest {
  readonly attemptId: string;
  /**
   * The dispatch run that produced the attempt. Optional on the runner
   * contract for callers that predate shadow mode, but the shadow decorator
   * needs it to link the pending ledger entry to its run.
   */
  readonly runId?: string;
  /**
   * The attempt's `dispatchRevision` for this start: with the attempt id it names one start and no other. Absent for
   * callers that keep no attempt record.
   */
  readonly dispatchRevision?: number;
  readonly worktreePath: string;
  readonly briefPackagePath: string;
  readonly baseCommit: string;
  readonly stepLimit: number;
  readonly timeLimitSeconds: number;
  readonly requiredCapabilities: RunnerIsolationCapabilities;
  readonly agent?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly seatOverride?: AttemptSeatOverrideRecord;
  readonly modelAssignment?: {
    readonly model: string;
    readonly variant?: string;
    readonly fallbackModel?: string;
    readonly agent?: string;
  };
}

/**
 * Dispatch outcomes: a session id proves the start only when the runner
 * confirmed it. `unknown` retains the reservation and enters reconciliation;
 * it is never retried blindly and never releases capacity.
 */
export type StartRunnerSessionResult =
  | {
      readonly outcome: 'started';
      readonly sessionId: string;
      /** The numbers agy-run printed for this start; absent for every other runner. */
      readonly usage?: AgyRunUsageRecord;
      readonly runner?: AttemptRunnerRecord;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: string;
      /** Optional typed class (S1); when absent the use case classifies `reason`. */
      readonly reasonClass?: StopReasonValue;
    }
  | { readonly outcome: 'unknown'; readonly reason: string }
  /**
   * The start failed before any session id existed: exit status, no named
   * session id and an empty `--status` lookup say so; message text never does.
   */
  | { readonly outcome: 'runner-unavailable'; readonly reason: string }
  /**
   * The start created nothing, a session may be live in the worktree, so the
   * reservation is kept and the attempt is resolved by reconcile or stop.
   */
  | {
      readonly outcome: 'blocked';
      readonly reason: string;
      readonly runner?: AttemptRunnerRecord;
    };

export interface RunnerSessionRef {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly worktreePath?: string;
  readonly runner?: AttemptRunnerRecord | null;
}

export interface StopRunnerSessionRequest {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly gracePeriodSeconds: number;
  readonly worktreePath?: string;
  readonly runner?: AttemptRunnerRecord | null;
}

/**
 * Stop sequence: signal the worker process group, wait a bounded grace,
 * escalate, confirm termination, then release capacity. Capacity is released
 * only on a confirmed `terminated` receipt.
 */
export type StopRunnerSessionResult =
  | { readonly outcome: 'terminated'; readonly receipt: CommandCompletionReceipt }
  | { readonly outcome: 'still-running'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * A runner command addressed to a worktree directory rather than to a
 * recorded session id: used when an attempt carries no session id but the
 * worktree may still hold a live lane (a `blocked` start).
 */
export interface WorktreeRunRef {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly runner?: AttemptRunnerRecord | null;
}

/** What runs in a worktree directory, without a session id. */
export type WorktreeRunState =
  | { readonly state: 'idle' }
  | { readonly state: 'running'; readonly sessionId: string }
  | { readonly state: 'unknown'; readonly reason: string };

/** Abort whatever runs in a worktree directory, by directory. */
export interface AbortWorktreeRunRequest extends WorktreeRunRef {
  readonly gracePeriodSeconds: number;
}

export type AbortWorktreeRunResult =
  | { readonly outcome: 'aborted'; readonly endedAtIso: string }
  | { readonly outcome: 'still-running'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

/**
 * A read-only session listing addressed to a worktree directory rather than
 * to a recorded session id. The runner record, when given, must match the
 * adapter's own configuration before any command runs.
 */
export interface ListRunnerSessionsRef {
  readonly worktreePath?: string;
  readonly runner?: AttemptRunnerRecord | null;
}

/** Why a session listing could not be read: the runner was unreachable or its output was unreadable. */
export type ListRunnerSessionsError = 'unreachable' | 'unreadable';

/**
 * The session ids a runner reports for a worktree directory, or a typed
 * refusal. Every failure fails closed: an unknown state is never success and
 * never an empty list.
 */
export type ListRunnerSessionsResult =
  | { readonly ok: true; readonly sessions: readonly string[] }
  | { readonly ok: false; readonly error: ListRunnerSessionsError; readonly reason: string };

export interface ExecutionRunnerPort {
  /** Capabilities this runner can actually enforce, declared before dispatch. */
  describeCapabilities(): RunnerIsolationCapabilities;

  /** Optional runner configuration details for attempt recording and port fidelity. */
  describeRunner?(): AttemptRunnerRecord | undefined;

  /** Start one prepared attempt's worker command in its scoped worktree. */
  startSession(request: StartRunnerSessionRequest): Promise<StartRunnerSessionResult>;

  /**
   * Optional: the guard checks made for the attempt's latest start, whatever
   * that start answered and also when it threw. They are handed over once. A
   * missing method means the runner has no guard to report.
   */
  takeAgyGuardChecks?(attemptId: string): readonly AgyGuardCheckRecord[];

  /** Report the separately tracked runner states for a session. */
  inspectSession(session: RunnerSessionRef): Promise<RunnerSessionStatus>;

  /** Request cancellation and establish the session's actual end. */
  stopSession(request: StopRunnerSessionRequest): Promise<StopRunnerSessionResult>;

  /**
   * Optional: report what runs in a worktree directory, without a session id.
   * A missing method means "cannot tell".
   */
  inspectWorktreeRun?(ref: WorktreeRunRef): Promise<WorktreeRunState>;

  /**
   * Optional: abort whatever runs in a worktree directory, by directory.
   * A missing method means "cannot tell".
   */
  abortWorktreeRun?(request: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult>;

  /**
   * Optional: list the session ids a runner reports for a worktree
   * directory. A missing method means "cannot tell".
   */
  listSessions?(ref?: ListRunnerSessionsRef): Promise<ListRunnerSessionsResult>;
}
