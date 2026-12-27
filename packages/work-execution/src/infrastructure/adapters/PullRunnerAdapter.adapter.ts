/**
 * PullRunnerAdapter starts lanes through a pull runner and leaves everything else to the ssh runner it wraps: stop,
 * inspect, abort and list are the wrapped runner's own.
 *
 * Until the start's intent is recorded, any obstacle (no dispatch revision, an unknown repository, a brief outside
 * the worktree, a runner that is not ready, a ledger that cannot be written) starts the lane over ssh instead. From
 * the intent on, the ssh runner is never asked to start this attempt: what is not known stays `unknown`, which keeps
 * the reservation until reconciliation has looked at the worktree.
 */
import * as path from 'node:path';

import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import type {
  ExecutionRunnerPort,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
} from '../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { PullStartClientPort, PullStartRead } from '../../application/ports/out/PullStartClientPort.out-port.js';
import type { PullStartJob, PullStartLedgerPort } from '../../application/ports/out/PullStartLedgerPort.out-port.js';

/** How long a start is waited for before its one cancel. */
export const PULL_START_WAIT_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
/** The longest lane time limit a runner job may carry (`lane.dispatch`); a longer lane starts over ssh. */
export const PULL_START_MAX_TIME_LIMIT_SECONDS = 86_400;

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

export interface PullRunnerAdapterOptions {
  readonly inner: ExecutionRunnerPort;
  readonly client: PullStartClientPort;
  readonly ledger: PullStartLedgerPort;
  readonly runnerId: string;
  /** The repository of the attempt's work order. */
  readonly repository: (request: StartRunnerSessionRequest) => Promise<string | null | undefined>;
  /** Told, as a fixed code, that a start went over ssh instead. */
  readonly onFallback?: (code: string) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

type Prepared = { readonly ok: true; readonly job: PullStartJob } | { readonly ok: false; readonly code: string };

const notReady = (code: string): Prepared => ({ ok: false, code });
const text = (value: string | null | undefined): string | undefined => (value === undefined || value === null || value.trim() === '' ? undefined : value);

/** The brief as a path inside the worktree, or undefined when it is not one. */
function briefInside(worktree: string, brief: string): string | undefined {
  const relative = path.posix.relative(worktree, path.posix.resolve(worktree, brief));
  return relative === '' || relative === '..' || relative.startsWith('../') ? undefined : relative;
}

function seatOf(request: StartRunnerSessionRequest): PullStartJob['seat'] | undefined {
  const model = text(request.seatOverride?.model ?? request.model ?? request.modelAssignment?.model);
  const agent = text(request.seatOverride?.agent ?? request.agent ?? request.modelAssignment?.agent);
  const variant = text(request.seatOverride?.variant ?? request.variant ?? request.modelAssignment?.variant);
  if (model === undefined) return undefined;
  return { model, ...(agent === undefined ? {} : { agent }), ...(variant === undefined ? {} : { variant }) };
}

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

export class PullRunnerAdapter implements ExecutionRunnerPort {
  describeRunner?: ExecutionRunnerPort['describeRunner'];
  inspectWorktreeRun?: ExecutionRunnerPort['inspectWorktreeRun'];
  abortWorktreeRun?: ExecutionRunnerPort['abortWorktreeRun'];
  listSessions?: ExecutionRunnerPort['listSessions'];

  constructor(private readonly options: PullRunnerAdapterOptions) {
    const { inner } = options;
    this.describeRunner = inner.describeRunner?.bind(inner);
    this.inspectWorktreeRun = inner.inspectWorktreeRun?.bind(inner);
    this.abortWorktreeRun = inner.abortWorktreeRun?.bind(inner);
    this.listSessions = inner.listSessions?.bind(inner);
  }

  describeCapabilities(): ReturnType<ExecutionRunnerPort['describeCapabilities']> {
    return this.options.inner.describeCapabilities();
  }
  inspectSession(...args: Parameters<ExecutionRunnerPort['inspectSession']>): ReturnType<ExecutionRunnerPort['inspectSession']> {
    return this.options.inner.inspectSession(...args);
  }
  stopSession(...args: Parameters<ExecutionRunnerPort['stopSession']>): ReturnType<ExecutionRunnerPort['stopSession']> {
    return this.options.inner.stopSession(...args);
  }

  async startSession(request: StartRunnerSessionRequest): Promise<StartRunnerSessionResult> {
    const { inner, ledger, onFallback } = this.options;
    const prepared = await this.prepare(request).catch(() => notReady('pull-not-ready'));
    if (!prepared.ok) {
      onFallback?.(prepared.code);
      return inner.startSession(request);
    }
    const { job } = prepared;
    const intent = await ledger.recordIntent(job, this.nowIso());
    if (intent === 'failed') {
      onFallback?.('pull-intent-not-recorded');
      return inner.startSession(request);
    }
    if (intent === 'exists') return { outcome: 'unknown', reason: 'pull-start-already-recorded' };
    const result = await this.run(job).catch((): StartRunnerSessionResult => ({ outcome: 'unknown', reason: 'pull-start-unconfirmed' }));
    await ledger.recordOutcome(job.jobId, {
      outcome: result.outcome,
      reason: 'reason' in result ? result.reason : null,
      sessionId: result.outcome === 'started' ? result.sessionId : null,
      at: this.nowIso(),
    });
    return result;
  }

  private async prepare(request: StartRunnerSessionRequest): Promise<Prepared> {
    const { dispatchRevision, attemptId, worktreePath } = request;
    if (dispatchRevision === undefined || !Number.isSafeInteger(dispatchRevision) || dispatchRevision < 0) return notReady('pull-no-dispatch-revision');
    if (request.timeLimitSeconds > PULL_START_MAX_TIME_LIMIT_SECONDS) return notReady('pull-time-limit-too-long');
    const seat = seatOf(request);
    if (seat === undefined) return notReady('pull-no-model');
    const briefRef = briefInside(worktreePath, request.briefPackagePath);
    if (briefRef === undefined) return notReady('pull-brief-outside-worktree');
    const repository = text(await this.options.repository(request));
    if (repository === undefined) return notReady('pull-no-repository');
    const admission = await this.options.client.admitStart(this.options.runnerId);
    if (!admission.admitted) return notReady(`pull-${admission.reason}`);
    const jobId = pullStartJobId(attemptId, dispatchRevision);
    return {
      ok: true,
      job: { jobId, leaseId: `${jobId}.l1`, epoch: 1, attemptId, repository, worktree: worktreePath, briefRef, baseCommit: request.baseCommit, timeoutSeconds: request.timeLimitSeconds, seat },
    };
  }

  /** Submits the job once, reads it until it ends or the wait is over, and then cancels it once. */
  private async run(job: PullStartJob): Promise<StartRunnerSessionResult> {
    const { client } = this.options;
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const until = now() + PULL_START_WAIT_MS;
    const submission = await client.submitStart(job);
    if (submission.outcome === 'refused') return { outcome: 'runner-unavailable', reason: submission.reason };
    let last: PullStartRead = { state: 'pending' };
    do {
      last = await client.readStart(job.jobId);
      if (last.state === 'ended' || last.state === 'failed') return this.resultOf(last, job);
      await sleep(POLL_INTERVAL_MS);
    } while (now() < until);
    await client.cancelStart(job.jobId).catch(() => undefined);
    return { outcome: 'unknown', reason: last.state === 'unreadable' ? `pull-start-${last.reason}` : 'pull-start-timeout' };
  }

  /** The runner's own answer to a pull start, with the runner record of the lane added. */
  private resultOf(read: Extract<PullStartRead, { state: 'ended' | 'failed' }>, job: PullStartJob): StartRunnerSessionResult {
    const result = pullStartResultOf(read);
    return result.outcome === 'started' ? { ...result, ...this.runnerOf(job) } : result;
  }

  /** The same runner record an ssh start leaves, because every later step reaches the session the ssh way. */
  private runnerOf({ seat }: PullStartJob): { readonly runner?: AttemptRunnerRecord } {
    const described = this.options.inner.describeRunner?.();
    return described === undefined ? {} : { runner: { ...described, model: seat.model, agent: seat.agent ?? null, variant: seat.variant ?? null } };
  }

  private nowIso(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }
}
