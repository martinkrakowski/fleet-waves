import { parseIsoInstantMs } from '@fleet/shared';

import type { AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import type { StartRunnerSessionResult } from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { PullStartClientPort, PullStartRead } from '../ports/out/PullStartClientPort.out-port.js';
import type { PullStartJob, PullStartLedgerPort } from '../ports/out/PullStartLedgerPort.out-port.js';

/** The codes a runner ends a start job with before its launcher is asked to do anything. */
const NOT_LAUNCHED_CODES: ReadonlySet<string> = new Set([
  'invalid-args',
  'not-registered',
  'path-refused',
  'stale-epoch',
  'busy',
  'refused-verb',
]);
/** The answer of a runner that is not set up to start lanes: another host fault, not a refusal of this lane. */
const SHADOW_REFUSAL = 'shadow-mode-not-launched';

/** How old a pull-start record must be before its result can settle an attempt. */
const LATE_PULL_START_SETTLE_MS = 180_000;

/** The job id of one dispatch's pull start; a cancel of that start names the same job. */
export function pullStartJobId(attemptId: string, dispatchRevision: number): string {
  return `${attemptId}.p${dispatchRevision}`;
}

/**
 * How one pull start ended, as the runner's own answer: the outcome, the
 * reason and the session id when the start created one. The runner record of
 * the lane is not part of it; the adapter adds that itself.
 *
 * A start that certainly did not happen is `runner-unavailable`; every other
 * end that cannot be read as one is `unknown`, so an end that names a session
 * never becomes "nothing runs".
 */
export function pullStartResultOf(
  read: Extract<PullStartRead, { state: 'ended' | 'failed' }>,
): StartRunnerSessionResult {
  if (read.state === 'failed') {
    const reason = `pull-start-${read.code}`;
    return NOT_LAUNCHED_CODES.has(read.code)
      ? { outcome: 'runner-unavailable', reason }
      : { outcome: 'unknown', reason };
  }
  const reason = read.reason ?? 'pull-start-no-reason';
  if (read.outcome === 'started') {
    return read.sessionId === null ? { outcome: 'unknown', reason } : { outcome: 'started', sessionId: read.sessionId };
  }
  // An end that names a session does not prove that nothing runs.
  if (read.sessionId !== null) return { outcome: 'unknown', reason };
  if (read.outcome === 'refused' && read.reason === SHADOW_REFUSAL) return { outcome: 'runner-unavailable', reason };
  return { outcome: read.outcome, reason };
}

/** The attempt facts a late pull-start record must match. */
export type LatePullStartAttempt = Pick<
  AttemptRecord,
  'id' | 'dispatchRevision' | 'worktreePath' | 'runner'
>;

/** The result of one attempt's late pull start, or null when it cannot be established. */
export type LatePullStartReader = (
  attempt: LatePullStartAttempt,
) => Promise<StartRunnerSessionResult | null>;

export interface LatePullStartReaderDependencies {
  readonly ledger: PullStartLedgerPort;
  readonly client: () => PullStartClientPort | null;
  readonly now: () => number;
}

/** Whether the stored intent names exactly this attempt's dispatch. */
function matchesAttempt(
  intent: PullStartJob & { readonly at: string },
  jobId: string,
  attempt: LatePullStartAttempt,
): boolean {
  return (
    intent.jobId === jobId
    && intent.leaseId === `${jobId}.l1`
    && intent.epoch === 1
    && intent.attemptId === attempt.id
    && intent.worktree === attempt.worktreePath
  );
}

/** Whether the intent is old enough for its result to settle the attempt. */
function hasSettled(
  intent: PullStartJob & { readonly at: string },
  now: number,
): boolean {
  const at = parseIsoInstantMs(intent.at);
  return at !== null && now - at > LATE_PULL_START_SETTLE_MS;
}

/** The attempt's runner record with the seat that the stored job actually used. */
function runnerFor(
  attempt: LatePullStartAttempt,
  intent: PullStartJob,
): AttemptRunnerRecord | undefined {
  if (attempt.runner === undefined || attempt.runner === null) return undefined;
  return {
    ...attempt.runner,
    model: intent.seat.model,
    agent: intent.seat.agent ?? null,
    variant: intent.seat.variant ?? null,
  };
}

/** A started result with the attempt's runner record; every other result stays unchanged. */
function withRunner(
  result: StartRunnerSessionResult,
  attempt: LatePullStartAttempt,
  intent: PullStartJob,
): StartRunnerSessionResult {
  if (result.outcome !== 'started') return result;
  const runner = runnerFor(attempt, intent);
  return runner === undefined ? result : { ...result, runner };
}

/**
 * Read the result of one attempt's late pull start. The stored intent must
 * match the attempt's dispatch and have settled for more than three minutes;
 * only then is the runner asked once. Every unreadable or mismatched answer
 * is null, never an error.
 */
export function createLatePullStartReader(
  dependencies: LatePullStartReaderDependencies,
): LatePullStartReader {
  return async (attempt) => {
    try {
      if (
        attempt.dispatchRevision === undefined
        || !Number.isSafeInteger(attempt.dispatchRevision)
        || attempt.dispatchRevision < 0
      ) {
        return null;
      }
      const jobId = pullStartJobId(attempt.id, attempt.dispatchRevision);
      const readIntent = dependencies.ledger.readIntent;
      if (readIntent === undefined) return null;
      const intent = await readIntent.call(dependencies.ledger, jobId);
      if (intent === null || !matchesAttempt(intent, jobId, attempt)) return null;
      if (!hasSettled(intent, dependencies.now())) return null;

      const client = dependencies.client();
      if (client === null) return null;
      const read = await client.readStart(jobId);
      if (read.state !== 'ended' && read.state !== 'failed') return null;
      return withRunner(pullStartResultOf(read), attempt, intent);
    } catch {
      return null;
    }
  };
}
