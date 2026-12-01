/**
 * H21: classifying open pull requests against the conductor's runs. Pure: no
 * I/O and no clock. A conducted pull request's head branch is
 * `fleet/<runId>`; it is an orphan when its run is unknown, ended without
 * merging (`stopped`), was merged while its pull request stayed open, or the
 * run's work order is now conducted by another run. Parked runs are live (the
 * stall attention covers them). A pull request on any other branch is
 * reported and never judged. Ids, numbers and fixed codes only.
 */

import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

/** The label an orphaned conducted pull request carries. */
export const ORPHAN_PULL_REQUEST_LABEL = 'orphaned';
/** The label a pull request carries when a newer run conducts the same work order. */
export const SUPERSEDED_PULL_REQUEST_LABEL = 'superseded';
/** The attention kind of one orphan pull request item. */
export const ORPHAN_PULL_REQUEST_ATTENTION_KIND = 'conductor-orphan-pr';

const CONDUCTED_HEAD_PREFIX = 'fleet/';

export type OrphanCause = 'run-stopped' | 'run-unknown' | 'run-merged-pr-open' | 'run-superseded';

/** One open pull request as the forge lists it: number and branches only. */
export interface OpenPullRequestHead {
  readonly number: number;
  readonly headRef: string;
  readonly baseRef: string;
}

/** What the classifier needs of one run: its journal state and its pull request, if any. */
export interface OrphanRunFact {
  readonly runId: string;
  readonly workOrderId: string;
  readonly state: LaneRunStateValue;
  readonly prNumber: number | null;
}

export type OrphanPullRequestFinding =
  | { readonly kind: 'live'; readonly number: number; readonly runId: string }
  | {
      readonly kind: 'orphan';
      readonly number: number;
      readonly runId: string;
      readonly workOrderId: string | null;
      readonly cause: OrphanCause;
      /** The newer run conducting the same work order, when one exists. */
      readonly successorRunId: string | null;
      /** That run's pull request, when it has one. */
      readonly successorPrNumber: number | null;
    }
  | { readonly kind: 'not-conducted'; readonly number: number; readonly headRef: string };

/** The run id a conducted head branch names, or null when the branch is not `fleet/<runId>`. */
export function conductedRunIdOfHead(headRef: string): string | null {
  if (typeof headRef !== 'string' || !headRef.startsWith(CONDUCTED_HEAD_PREFIX)) {
    return null;
  }
  const candidate = headRef.slice(CONDUCTED_HEAD_PREFIX.length);
  return LANE_RUN_ID_PATTERN.test(candidate) ? candidate : null;
}

/** The label a cause carries: `superseded` for a re-dispatched work order, `orphaned` otherwise. */
export function labelOfCause(cause: OrphanCause): string {
  return cause === 'run-superseded' ? SUPERSEDED_PULL_REQUEST_LABEL : ORPHAN_PULL_REQUEST_LABEL;
}

/** The newest run of the work order that is NEWER than `run` (ULIDs sort by time) and has not stopped, or null. */
function successorOf(run: OrphanRunFact, runs: readonly OrphanRunFact[]): OrphanRunFact | null {
  let best: OrphanRunFact | null = null;
  for (const other of runs) {
    if (other.runId <= run.runId || other.workOrderId !== run.workOrderId || other.state === 'stopped') {
      continue;
    }
    if (best === null || other.runId > best.runId) {
      best = other;
    }
  }
  return best;
}

/** Classify every open pull request; the order of `open` is kept. */
export function classifyOpenPullRequests(
  open: readonly OpenPullRequestHead[],
  runs: readonly OrphanRunFact[],
): readonly OrphanPullRequestFinding[] {
  const byId = new Map<string, OrphanRunFact>();
  for (const run of runs) {
    byId.set(run.runId, run);
  }
  return open.map((pullRequest): OrphanPullRequestFinding => {
    const runId = conductedRunIdOfHead(pullRequest.headRef);
    if (runId === null) {
      return { kind: 'not-conducted', number: pullRequest.number, headRef: pullRequest.headRef };
    }
    const run = byId.get(runId);
    if (run === undefined) {
      return {
        kind: 'orphan',
        number: pullRequest.number,
        runId,
        workOrderId: null,
        cause: 'run-unknown',
        successorRunId: null,
        successorPrNumber: null,
      };
    }
    if (run.state === 'merged') {
      return {
        kind: 'orphan',
        number: pullRequest.number,
        runId,
        workOrderId: run.workOrderId,
        cause: 'run-merged-pr-open',
        successorRunId: null,
        successorPrNumber: null,
      };
    }
    if (run.state !== 'stopped') {
      return { kind: 'live', number: pullRequest.number, runId };
    }
    const successor = successorOf(run, runs);
    if (successor !== null && successor.prNumber === pullRequest.number) {
      // The work order was re-dispatched and the new run carries this very pull request: handed over.
      return { kind: 'live', number: pullRequest.number, runId: successor.runId };
    }
    return {
      kind: 'orphan',
      number: pullRequest.number,
      runId,
      workOrderId: run.workOrderId,
      cause: successor === null ? 'run-stopped' : 'run-superseded',
      successorRunId: successor?.runId ?? null,
      successorPrNumber: successor?.prNumber ?? null,
    };
  });
}
