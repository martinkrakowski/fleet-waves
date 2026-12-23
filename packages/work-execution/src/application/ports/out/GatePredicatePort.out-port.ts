// The gate port of plan S2: predicates are data from the frozen manifest;
// model reports are never an input; results carry no command output.
/**
 * GatePredicatePort evaluates a frozen acceptance spec on an attempt's
 * worktree host. The spec is data frozen into the brief manifest, never
 * anything a model reported: the commit predicate checks the candidate head
 * and a clean tree, the diff-check predicate runs the lane diff check with
 * the frozen allowed path prefixes, and each command predicate runs a fixed
 * argv with its declared coverage. A command never runs after the commit or
 * diff-check predicate did not pass (it is reported skipped). With more than
 * one declared gate slot the commands
 * run concurrently under the host's slot budget (KS3); with one they run in
 * order and the first non-pass skips the rest. Results come back in
 * declared order, each as that predicate really ended, and the gate's verdict
 * is decided from the first non-pass in declared order. Results carry no
 * command output.
 */

import type { CheckCoverage } from '@fleet/evidence-and-acceptance';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { AcceptanceSpecProps } from '../../../domain/value-objects/AcceptanceSpec.vo.js';

export type GatePredicateKind = 'commit' | 'diff-check' | 'command';
/**
 * `not-applicable` is a command that did not run because it does not apply to the change (CI's suites on a
 * documents-only change). It holds nothing back, and it is never recorded as a pass.
 */
export type GatePredicateVerdict = 'pass' | 'fail' | 'unknown' | 'skipped' | 'not-applicable';
/**
 * Why a command verdict is `unknown` without being the command's own result,
 * or why a `fail` is a typed host-side classification rather than the
 * command's own verdict: `gate-slot-wait-limit` is host congestion (exit 75
 * with the fixed gate-slot stderr line); `resource-exhausted` is the OS or
 * cgroup killing the command (exit 137 SIGKILL or 143 SIGTERM);
 * `environment-not-installed` is the worktree's dependencies being missing
 * (no `node_modules/.yarn-state.yml` and a failed or ineffective `yarn
 * install --immutable`), or a command whose output names a missing module
 * while the state file is absent. `missing-generated-types` is a failing
 * `typecheck` whose worktree host probe confirms the generated Next.js
 * types (`apps/web/.next/types`) are absent — a generated-artifact gap, not
 * a source error. `lint-arch-timeout` is a `lint:arch` command whose
 * executor reports the typed `errorCode: 'timeout'` — the architecture
 * budget, not a finding.
 */
export type GatePredicateCause =
  | 'gate-slot-wait-limit'
  | 'resource-exhausted'
  | 'environment-not-installed'
  | 'missing-generated-types'
  | 'lint-arch-timeout';

export interface GatePredicateResult {
  /** 'commit', 'diff-check', or 'command <n>: <argv joined by spaces, cut to 120 characters>'. */
  readonly name: string;
  readonly kind: GatePredicateKind;
  readonly verdict: GatePredicateVerdict;
  /** Commands only; null for other kinds, for a skipped command and for a run with no exit code. */
  readonly exitCode: number | null;
  readonly durationMs: number;
  /** One short line; never command output. */
  readonly detail: string;
  /**
   * Set only when a command verdict is not the command's own unclassified
   * result (KF-30c and TP5A1): `gate-slot-wait-limit` is host congestion (exit 75 with
   * the fixed gate-slot stderr line); `resource-exhausted` is the command
   * terminated by the OS or cgroup with exit 137 (SIGKILL) or 143 (SIGTERM);
   * `environment-not-installed` is the worktree's dependencies missing (no
   * `node_modules/.yarn-state.yml` after one bounded `yarn install
   * --immutable`, or a missing-module failure while the state file is
   * absent); `missing-generated-types` is a failing `typecheck` whose host
   * probe confirms `apps/web/.next/types` is absent (verdict `fail`);
   * `lint-arch-timeout` is a `lint:arch` command the executor classified as
   * `errorCode: 'timeout'` (verdict `fail`). Any other result omits it.
   */
  readonly cause?: GatePredicateCause;
  /** Commands with a coverage declaration that ran. */
  readonly coverage?: CheckCoverage;
  /**
   * PT1a: on a failing command, the screened repo-relative file its output names, or null when
   * none could be determined. Absent on every other result. Never command output.
   */
  readonly failingFile?: string | null;
  /**
   * GT2a: on a failing command, every distinct screened repo-relative file its output
   * names, in first-seen order; `failingFile` is the first entry or `null`. Absent on every
   * other result. Never command output.
   */
  readonly failingFiles?: readonly string[];
  /**
   * GT2a: `true` when the journalled `failingFiles` list was capped at `MAX_JOURNAL_FAILING_FILES`.
   * Absent unless the list was capped; absent on every other result.
   */
  readonly failingFilesTruncated?: boolean;
  /**
   * GD2: the bounded, secret-redacted tail of combined stdout and stderr.
   * On a failing command this is the command's own tail (last 32 KiB / 200
   * lines). On `environment-not-installed` it is the failed install's tail
   * bounded to 4 KiB, or the command's own tail when a missing-module failure
   * was reclassified while the dependency state file was absent. Empty or
   * whitespace-only streams omit it. Absent on pass, skipped, and on unknown
   * results that are not this environment failure (including other congestion).
   * Never part of the journal `detail`: when the predicate's verdict is `fail`
   * — a failing command, or an `environment-not-installed` result the
   * acceptance use case has classified as a persistent install failure — the
   * tail is archived through the evidence archive and only its `evidence://`
   * reference is journalled in the execution journal. The first failing
   * predicate's last 512 bytes are also journalled on the run journal's
   * `gate-failed` result (`gateFailure`, GATEDETAIL).
   */
  readonly outputTail?: string;
  /**
   * GD2: reference to the archived failed output tail (`evidence://…`), set
   * by the acceptance use case on a journalled failing predicate when
   * archiving succeeded. Absent when no archive is wired, the archive fails
   * or the predicate is not a failing command.
   */
  readonly outputEvidenceRef?: string;
}

/**
 * The host that evaluates an agy candidate gate. The relay runs the gate in a
 * detached worktree of the bare clone; the agy container itself is never a gate
 * host. The paths are installation-controlled and are checked against the
 * operator's trusted relay roots before any write.
 */
export interface GateRelayTarget {
  readonly runner: AttemptRunnerRecord;
  readonly barePath: string;
  readonly worktreeRoot: string;
}

export interface EvaluateGatePredicatesRequest {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly runner: AttemptRunnerRecord | null;
  /** The relay host and trusted paths for an agy gate; absent for an ordinary opencode gate. */
  readonly relay?: GateRelayTarget;
  readonly baseCommit: string;
  readonly candidateHeadSha: string;
  readonly allowedPathPrefixes: readonly string[];
  /** The frozen brief's owned paths; omitted leaves the owned rule of the diff check inactive. */
  readonly ownedPaths?: readonly string[];
  /** The frozen brief's expected artifact paths, which pass the owned rule of the diff check. */
  readonly expectedArtifacts?: readonly string[];
  readonly spec: AcceptanceSpecProps;
  /**
   * ASYNC-GATE opt-in: a stable key of this gate run (attempt, head, run). With it
   * the adapter may start the long commands as detached host jobs and answer
   * `pending` instead of waiting for them; every later call with the same key
   * polls the same jobs and never starts a second one. Absent: the gate runs
   * synchronously, exactly as before.
   */
  readonly jobKey?: string;
  /** Jobs a previous call already reported (journalled). A reported job whose record is gone is lost, never re-run. */
  readonly knownJobs?: readonly GateJobRecord[];
  /**
   * Journals a job's record (with its key) BEFORE the job is started on the host. When it rejects, the
   * adapter does not start the job and answers pending, so a failed append leaves no orphan job whose
   * key was lost; the next call simply starts it. If the record is journalled but the host never creates
   * the job (the process dies or ssh fails between the two), the next call reads it as lost and the gate
   * decides unknown; a journalled job is never silently restarted. A gate sequence has one
   * record, its supervisor's: once that supervisor is gone, a command of its list that never ran is started. Absent: the record is journalled only after the call.
   */
  readonly recordJob?: (job: GateJobRecord) => Promise<void>;
}

/** One detached gate job the host is (or was) running; durable on the host and in the journal. */
export interface GateJobRecord {
  readonly jobRef: string;
  /** The ssh alias or host name the job runs on; never a credential. */
  readonly host: string;
  readonly startedAtIso: string;
  readonly deadlineIso: string;
  /** Per-job secret that authenticates the job's result; kept in conductor state only, never put on the host's disk. */
  readonly key: string;
}

export type EvaluateGatePredicatesResult =
  | { readonly outcome: 'evaluated'; readonly results: readonly GatePredicateResult[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  /**
   * Only for a request carrying `jobKey`: a detached job is still running, or, with an empty list, another
   * evaluation holds this gate. Nothing is decided yet.
   */
  | { readonly outcome: 'pending'; readonly jobs: readonly GateJobRecord[] };

/**
 * The sweep of one attempt's kept relay gate worktrees, after its gate was
 * given up. The worktrees carry the attempt's name hash, never its id, so the
 * sweep removes only this attempt's trees and only once no journalled job of
 * the attempt may still be running in one.
 */
export interface ReapRelayGateWorktreesRequest {
  readonly attemptId: string;
  readonly relay: GateRelayTarget;
  /** The latest deadline of the attempt's journalled gate jobs; null when it has none. */
  readonly jobsEndByIso: string | null;
}

export type ReapRelayGateWorktreesResult =
  | { readonly outcome: 'swept'; readonly removed: number; readonly locked: number; readonly failed: number }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-request' | 'jobs-may-run' }
  | { readonly outcome: 'unavailable'; readonly reason: string };

export interface GatePredicatePort {
  evaluateGatePredicates(request: EvaluateGatePredicatesRequest): Promise<EvaluateGatePredicatesResult>;
  /**
   * Removes the relay gate worktrees one attempt left behind and counts the
   * ones it could not remove. Optional until the caller that gives up a gate
   * wires it; the adapter has implemented it from the start.
   */
  reapRelayGateWorktrees?(request: ReapRelayGateWorktreesRequest): Promise<ReapRelayGateWorktreesResult>;
}
