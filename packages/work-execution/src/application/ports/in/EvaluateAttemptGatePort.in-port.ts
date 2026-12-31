// In-port — the conductor's gate step evaluates the frozen gate alone.

import type { GatePhaseRequest } from '../../../domain/gate-phases.js';
import type { GatePredicateResult } from '../out/GatePredicatePort.out-port.js';

/**
 * Evaluate the frozen acceptance spec of a collected attempt at its exact
 * collected head, or read the stored outcome when the gate already ran at
 * that head.
 */
export interface EvaluateAttemptGateRequest {
  readonly attemptId: string;
  /** The exact collected head; any other head is `unknown`. */
  readonly candidateHeadSha: string;
  /**
   * Retry run number for this head: an integer 1–9; absent means the latest stored run (run 0 when none is stored).
   * Each run journals under its own prefix, so a congested run never seals
   * the head against a later run. Out-of-range values return `unknown` and
   * run nothing.
   */
  readonly gateRun?: number;
  /**
   * ASYNC-GATE: the caller accepts `pending` — the gate's commands run as
   * detached host jobs and a later call collects them. Absent: the call
   * returns only a decided verdict, as before.
   */
  readonly allowPending?: true;
  /**
   * Which part of a two-phase gate to evaluate: `fast` (the commands that run before review), `slow` (the
   * commands that run after the reviews pass) or `all` (both, in that order). Absent reads as `all`. When the
   * gate is not two-phase (the split is not enabled, or the command list does not split), `fast` and `all`
   * evaluate every command and `slow` has nothing left to run and answers `passed` with no results.
   */
  readonly phase?: GatePhaseRequest;
  /**
   * Take the suites CI covers from CI's `gate` at the exact head instead of running them on the lane host;
   * every other command is then part of the fast phase. The same value must be given for both phases of a head.
   */
  readonly slowInCi?: true;
}

/**
 * `reason` is display text only; callers decide on `verdict`. A `passed` or
 * `failed` verdict carries the parsed predicate results it was decided from
 * (KF-13a), so the conductor gate can record one verification receipt per
 * acceptance check; `unknown` keeps `reason` only.
 */
export type EvaluateAttemptGateResult =
  /** Only when the request set `allowPending`: a detached gate job is still running; nothing is journalled as a result. */
  | { readonly verdict: 'pending'; readonly reason: string }
  | {
      readonly verdict: 'passed';
      readonly results?: readonly GatePredicateResult[];
      /** The frozen-command indexes the command results cover, when a phase narrowed them; absent means every command. */
      readonly commandIndexes?: readonly number[];
    }
  | {
      readonly verdict: 'failed';
      readonly reason: string;
      readonly results?: readonly GatePredicateResult[];
      /** The frozen-command indexes the command results cover, when a phase narrowed them; absent means every command. */
      readonly commandIndexes?: readonly number[];
    }
  | {
      readonly verdict: 'unknown';
      readonly reason: string;
      /**
       * Set only when every non-pass predicate result is a gate-slot
       * congestion and nothing failed (KF-30c); any other `unknown` omits it.
       */
      readonly congested?: true;
      /**
       * Set when the gate's job records could not be journalled on repeated
       * passes, so the jobs cannot be tracked.
       */
      readonly recordsUnwritable?: true;
      /**
       * GC2: set when an explicit gate run was refused before anything ran
       * (nothing journalled). `failures-exhausted`: two stored runs already
       * failed; `prior-run-ineligible`: the stored predecessor grants no run.
       */
      readonly refused?: 'failures-exhausted' | 'prior-run-ineligible';
      /** The check wrapper's reason when the worktree's `.git` folder changed: it wins over every other result. */
      readonly gitFolderChanged?: string;
    };

export interface EvaluateAttemptGatePort {
  /** Run (or read the stored outcome of) the frozen gate at one collected head; never requests a review. */
  evaluateAttemptGate(request: EvaluateAttemptGateRequest): Promise<EvaluateAttemptGateResult>;
}
