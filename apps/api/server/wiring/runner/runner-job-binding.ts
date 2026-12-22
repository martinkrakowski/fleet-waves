// Ties a submitted runner job to the attempt it names: a job is queued only when the conductor's own records hold
// that attempt, in the state that kind of job belongs to, with exactly the worktree, brief, commit, seat, time limit
// and repository the request carries. The host the attempt is recorded on picks the runner.
import { posix } from "node:path";

import { decodeLaneDispatchArgs, type LaneDispatchArgs } from "@fleet/hostd-protocol";
import type { AttemptRecord } from "@fleet/work-execution";

import { workComposition } from "../work/composition";
import { handleSubmitRunnerJob, refuseRunnerJobAnswer, type RunnerJobAnswer, type RunnerJobDeps } from "./runner-jobs.js";

export interface RunnerJobRecords {
  /** The attempt and its work order's repository, or null when either is not known. Throws when they cannot be read. */
  find(attemptId: string): Promise<{ readonly attempt: AttemptRecord; readonly repository: string } | null>;
}

const storedRecords: RunnerJobRecords = {
  find: async (attemptId) => {
    const work = workComposition();
    const found = await work.inspectAttempt.inspectAttempt({ attemptId });
    if (found.outcome !== "found") {
      return null;
    }
    const order = await work.inspectWorkOrder.inspectWorkOrder({ workOrderId: found.attempt.workOrderId });
    return order.outcome === "found" ? { attempt: found.attempt, repository: order.workOrder.repository } : null;
  },
};

let configuredRecords: RunnerJobRecords | null = null;

/** Replace where attempts are read from (tests); null reads the API's own work records. */
export function configureRunnerJobRecords(records: RunnerJobRecords | null): void {
  configuredRecords = records;
}

/**
 * A start job, `<attemptId>.p<n>`, belongs to an attempt that is being dispatched for the n-th time right now and has
 * no session. A shadow job, `<attemptId>.s<n>`, follows a start that already happened, so any state will do.
 */
function fitsState({ attemptId, jobId }: LaneDispatchArgs, attempt: AttemptRecord): boolean {
  if (attempt.dispatchRevision !== undefined && jobId === `${attemptId}.p${attempt.dispatchRevision}`) {
    return attempt.state === "dispatching" && attempt.sessionId === null;
  }
  const shadow = `${attemptId}.s`;
  return jobId.startsWith(shadow) && /^[1-9][0-9]*$/.test(jobId.slice(shadow.length));
}

function fitsAttempt(args: LaneDispatchArgs, attempt: AttemptRecord, repository: string): boolean {
  const { seat, worktree } = args;
  const { runner, briefPackagePath } = attempt;
  return (
    attempt.id === args.attemptId &&
    repository === args.repository &&
    attempt.worktreePath === worktree &&
    attempt.baseCommit === args.baseCommit &&
    attempt.dispatchedTimeLimitSeconds === args.timeoutSeconds &&
    typeof briefPackagePath === "string" &&
    posix.resolve(worktree, briefPackagePath) === posix.resolve(worktree, args.briefRef) &&
    runner?.model === seat.model &&
    (runner.agent ?? undefined) === seat.agent &&
    (runner.variant ?? undefined) === seat.variant &&
    fitsState(args, attempt)
  );
}

/** POST /v1/runner-jobs: an unknown or different attempt is refused like an unknown repository, with nothing queued. */
export async function handleSubmitAttemptJob(rawBody: unknown, deps: RunnerJobDeps & { readonly records?: RunnerJobRecords } = {}): Promise<RunnerJobAnswer> {
  const decoded = decodeLaneDispatchArgs(rawBody);
  if (!decoded.ok) {
    return refuseRunnerJobAnswer(400);
  }
  let found: Awaited<ReturnType<RunnerJobRecords["find"]>>;
  try {
    found = await (deps.records ?? configuredRecords ?? storedRecords).find(decoded.value.attemptId);
  } catch {
    return refuseRunnerJobAnswer(503);
  }
  const hostName = found?.attempt.runner?.hostName;
  if (found === null || typeof hostName !== "string" || !fitsAttempt(decoded.value, found.attempt, found.repository)) {
    return refuseRunnerJobAnswer(404);
  }
  return handleSubmitRunnerJob(decoded.value, { ...deps, hostName });
}
