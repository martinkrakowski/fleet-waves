/**
 * The shadow pull observer. At the start of a conductor pass it follows the
 * shadow jobs already submitted and submits the ones the dispatch runner
 * recorded since, all within one two-second budget. The ledger is its only
 * state, so a restart resumes where the last pass stopped. It never throws,
 * and nothing it does reaches the real lane.
 *
 * A job's `shadow-submitted` row is written before the request is sent, and a
 * job with that row is never sent again: a submit whose answer was lost is
 * settled by the next status read. Any `shadow-result` row ends a job; after a
 * `timeout` only an unconfirmed cancel is repeated.
 */

import {
  ShadowLedgerFileAdapter,
  type ShadowAdmissionRefusalCode,
  type ShadowAdmissionRequest,
  type ShadowAdmissionResult,
  type ShadowJobState,
  type ShadowJobSubmitResult,
  type ShadowLedgerEntry,
  type ShadowLedgerPort,
  type ShadowPendingEntry,
  type ShadowSubmittedEntry,
} from '@fleet/work-execution';

import {
  resolveShadowPullConfig,
  ShadowPullClient,
  type ShadowPullCallOptions,
  type ShadowPullCancelResult,
  type ShadowPullClientOptions,
  type ShadowPullStatusResult,
} from './shadow-pull-client.js';

/** The hard bound on one observation, whatever the API or the ledger does. */
export const SHADOW_PULL_PASS_TIMEOUT_MS = 2_000;
/** One call's share of the pass: an admission (one call, one probe) and its submit always fit an otherwise idle pass. */
export const SHADOW_PULL_PASS_CALL_MS = 500;
export const SHADOW_PULL_JOB_TIMEOUT_MS = 180_000;
export const SHADOW_PULL_MAX_PENDING_PER_PASS = 8;
export const SHADOW_PULL_CANCEL_RETRIES = 3;

/** Cancel reasons that are final; after any other the cancel is repeated. */
const SETTLED_CANCELS: ReadonlySet<string> = new Set(['cancel-cancelled', 'cancel-not-live', 'cancel-unavailable']);

export interface ShadowPullObserverProducer {
  submit(job: ShadowPendingEntry, options?: ShadowPullCallOptions): Promise<ShadowJobSubmitResult>;
  status(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullStatusResult>;
  cancel?(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullCancelResult>;
}

export interface ShadowPullObserverAdmission {
  check(request: ShadowAdmissionRequest, options?: ShadowPullCallOptions): Promise<ShadowAdmissionResult>;
}

export interface ShadowPullObserverOptions {
  readonly ledger: ShadowLedgerPort;
  readonly producer: ShadowPullObserverProducer;
  readonly admission: ShadowPullObserverAdmission;
  readonly now?: () => Date;
}

interface FollowedJob {
  readonly submitted: ShadowSubmittedEntry;
  /** `timeout` rows of the job; more than zero means only its cancel is still open. */
  readonly timeouts: number;
}

interface OpenJobs {
  readonly followed: readonly FollowedJob[];
  readonly pending: readonly ShadowPendingEntry[];
}

const startOf = (entry: { readonly attemptId: string; readonly sshSessionId: string }): string =>
  JSON.stringify([entry.attemptId, entry.sshSessionId]);

/** The jobs the ledger leaves open, oldest first. */
function openJobsOf(entries: readonly ShadowLedgerEntry[]): OpenJobs {
  const skipped = new Set<string>();
  const submitted = new Set<string>();
  const ended = new Set<string>();
  const timeouts = new Map<string, number>();
  const openCancels = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'shadow-skipped') skipped.add(startOf(entry));
    if (entry.kind === 'shadow-submitted') submitted.add(entry.jobId);
    if (entry.kind !== 'shadow-result') continue;
    ended.add(entry.jobId);
    openCancels.delete(entry.jobId);
    if (entry.state !== 'timeout') continue;
    const count = (timeouts.get(entry.jobId) ?? 0) + 1;
    timeouts.set(entry.jobId, count);
    if (count <= SHADOW_PULL_CANCEL_RETRIES && !SETTLED_CANCELS.has(entry.reason)) openCancels.add(entry.jobId);
  }
  return {
    followed: entries
      .filter((entry) => entry.kind === 'shadow-submitted')
      .filter((entry) => !ended.has(entry.jobId) || openCancels.has(entry.jobId))
      .map((entry) => ({ submitted: entry, timeouts: timeouts.get(entry.jobId) ?? 0 })),
    pending: entries
      .filter((entry) => entry.kind === 'shadow-pending')
      .filter((entry) => !submitted.has(entry.jobId) && !ended.has(entry.jobId) && !skipped.has(startOf(entry))),
  };
}

/** Whether a submitted shadow job of the runner has no result yet. Throws when the ledger cannot be read. */
export async function hasUnfinishedShadowJob(ledger: ShadowLedgerPort, runnerId: string): Promise<boolean> {
  const read = await ledger.readEntries();
  if (!read.ok) throw new Error('shadow ledger unavailable');
  const own = new Set(
    read.entries.flatMap((entry) => (entry.kind === 'shadow-pending' && entry.runnerId === runnerId ? [entry.jobId] : [])),
  );
  return openJobsOf(read.entries).followed.some((job) => job.timeouts === 0 && own.has(job.submitted.jobId));
}

/** One observation's deadline and errors. */
class Pass {
  readonly errors = new Set<string>();
  private readonly deadline = performance.now() + SHADOW_PULL_PASS_TIMEOUT_MS;

  /** Whether `calls` more calls fit before the deadline. */
  fits(calls: number): boolean {
    return performance.now() + calls * SHADOW_PULL_PASS_CALL_MS <= this.deadline;
  }
}

const CALL: ShadowPullCallOptions = { timeoutMs: SHADOW_PULL_PASS_CALL_MS };

export class ShadowPullObserver {
  private running = false;

  constructor(private readonly options: ShadowPullObserverOptions) {}

  /**
   * One bounded observation, answered with the distinct fixed codes of what went wrong: never an id, a path or an
   * error text. Never throws or rejects, and never overlaps an earlier one that is still ending.
   */
  async observe(): Promise<readonly string[]> {
    if (this.running) return ['observer-still-running'];
    this.running = true;
    const pass = new Pass();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        pass.errors.add('observer-capped');
        resolve();
      }, SHADOW_PULL_PASS_TIMEOUT_MS);
    });
    const work = this.run(pass)
      .catch(() => void pass.errors.add('observer-failed'))
      .then(() => {
        this.running = false;
      });
    await Promise.race([work, capped]);
    clearTimeout(timer);
    return [...pass.errors];
  }

  private async run(pass: Pass): Promise<void> {
    const read = await this.options.ledger.readEntries();
    if (!read.ok) {
      pass.errors.add(read.reason);
      return;
    }
    const open = openJobsOf(read.entries);
    for (const job of open.followed) {
      if (!pass.fits(2)) return;
      await this.follow(job, pass);
    }
    for (const entry of open.pending.slice(0, SHADOW_PULL_MAX_PENDING_PER_PASS)) {
      if (!pass.fits(1)) return;
      await this.offer(entry, pass);
    }
  }

  /** Read a submitted job once; past its time limit, cancel it and record `timeout` whatever the cancel answers. */
  private async follow({ submitted, timeouts }: FollowedJob, pass: Pass): Promise<void> {
    const { jobId } = submitted;
    if (timeouts === 0) {
      const status = await this.statusOf(jobId);
      if (status.ok && status.state !== 'pending') {
        await this.end(jobId, status.state, status.outcome, status.reason, pass);
        return;
      }
      if (!status.ok) {
        // Only a job the API does not know is lost; a refused token says nothing about the job.
        if (status.reason === 'not-found') {
          await this.end(jobId, 'lost', 'lost', 'status-not-found', pass);
          return;
        }
        pass.errors.add(`status-${status.reason}`);
      }
      const age = this.now().getTime() - Date.parse(submitted.at);
      if (age < SHADOW_PULL_JOB_TIMEOUT_MS) return;
    }
    await this.end(jobId, 'timeout', 'timeout', await this.cancel(jobId), pass);
  }

  /** Admit one recorded start and submit it, or record why it was skipped. */
  private async offer(entry: ShadowPendingEntry, pass: Pass): Promise<void> {
    const refusal = await this.refusalOf(entry);
    // Without room for the submit nothing is recorded: the next pass asks again.
    if (!pass.fits(1)) return;
    const { attemptId, sshSessionId, jobId, leaseId, epoch } = entry;
    if (refusal !== null) {
      const skipped = await this.options.ledger.appendSkipped({ attemptId, reason: refusal, sshSessionId, at: this.at() });
      if (!skipped.ok) pass.errors.add(skipped.reason);
      return;
    }
    const recorded = await this.options.ledger.appendSubmitted({ jobId, leaseId, epoch, at: this.at() });
    if (!recorded.ok) {
      pass.errors.add(recorded.reason);
      return;
    }
    const answer = await this.submit(entry);
    if (answer.outcome === 'refused') await this.end(jobId, 'refused', 'not-submitted', `submit-${answer.reason}`, pass);
    if (answer.outcome === 'unknown') pass.errors.add(answer.reason);
  }

  private async refusalOf({ attemptId, runnerId, sshSessionId }: ShadowPendingEntry): Promise<ShadowAdmissionRefusalCode | null> {
    try {
      const answer = await this.options.admission.check({ attemptId, runnerId, sshSessionId }, CALL);
      if (answer.outcome === 'admitted') return null;
      return answer.outcome === 'refused' ? answer.reasonCode : 'admission-invalid';
    } catch {
      return 'admission-unavailable';
    }
  }

  private async submit(entry: ShadowPendingEntry): Promise<ShadowJobSubmitResult> {
    try {
      return await this.options.producer.submit(entry, CALL);
    } catch {
      return { outcome: 'unknown', reason: 'submit-unconfirmed' };
    }
  }

  private async statusOf(jobId: string): Promise<ShadowPullStatusResult> {
    try {
      return await this.options.producer.status(jobId, CALL);
    } catch {
      return { ok: false, reason: 'request-failed' };
    }
  }

  private async cancel(jobId: string): Promise<string> {
    if (this.options.producer.cancel === undefined) return 'cancel-unavailable';
    try {
      const answer = await this.options.producer.cancel(jobId, CALL);
      return `cancel-${answer.ok ? answer.outcome : answer.reason}`;
    } catch {
      return 'cancel-request-failed';
    }
  }

  private async end(jobId: string, state: ShadowJobState, outcome: string, reason: string, pass: Pass): Promise<void> {
    const appended = await this.options.ledger.appendResult({ jobId, state, outcome, reason, at: this.at() });
    if (!appended.ok) pass.errors.add(appended.reason);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private at(): string {
    return this.now().toISOString();
  }
}

/** The observer of a durable state directory, or null when `FLEET_SHADOW_PULL_RUNNERS` is unset. */
export function createShadowPullObserver(options: {
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileMode: ShadowPullClientOptions['fileMode'];
}): ShadowPullObserver | null {
  const config = resolveShadowPullConfig(options.env);
  if (config === null) return null;
  const ledger = new ShadowLedgerFileAdapter({ stateDir: options.stateDir });
  const client = new ShadowPullClient({
    ...config,
    fileMode: options.fileMode,
    hasUnfinishedJob: (runnerId) => hasUnfinishedShadowJob(ledger, runnerId),
  });
  return new ShadowPullObserver({ ledger, producer: client, admission: client });
}
