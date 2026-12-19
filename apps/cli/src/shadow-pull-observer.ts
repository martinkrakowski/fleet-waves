/**
 * The conductor's shadow-pull observer.
 *
 * One pass reads the durable shadow ledger, admits and submits pending work,
 * polls submitted work and appends `shadow-result` rows. The whole pass has a
 * hard two-second budget. A timed-out job is cancelled once, recorded as
 * `timeout` immediately and never polled again; a failed cancel may be retried
 * on at most three later passes. Every error is recorded in the returned
 * report and never escapes into the conductor pass.
 */

import { types } from 'node:util';

import {
  ShadowLedgerFileAdapter,
  type ShadowAdmissionPort,
  type ShadowAdmissionResult,
  type ShadowJobProducerPort,
  type ShadowJobState,
  type ShadowJobSubmitResult,
  type ShadowLedgerPort,
  type ShadowPendingEntry,
  type ShadowResultEntry,
  type ShadowSubmittedEntry,
} from '@fleet/work-execution';
import type { RunnerDoctorProbes } from '@fleet/onboarding';

import {
  resolveShadowPullClientConfig,
  ShadowPullClient,
  SHADOW_PULL_CALL_TIMEOUT_MS,
  SHADOW_PULL_JOB_TIMEOUT_MS,
  SHADOW_PULL_MAX_PENDING_PER_PASS,
  type ShadowPullCallOptions,
  type ShadowPullCancelResult,
  type ShadowPullStatusResult,
} from './shadow-pull-client.js';

export interface ShadowPullObserverProducer extends ShadowJobProducerPort {
  submit(
    job: ShadowPendingEntry,
    options?: ShadowPullCallOptions,
  ): Promise<ShadowJobSubmitResult>;
  status?(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullStatusResult>;
  cancel?(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullCancelResult>;
}

export interface ShadowPullObserverError {
  readonly code: string;
  readonly jobId?: string;
}

export interface ShadowPullObserverReport {
  readonly outcome: 'completed' | 'failed' | 'capped';
  readonly processedPending: number;
  readonly submitted: number;
  readonly polled: number;
  readonly errors: readonly ShadowPullObserverError[];
}

export interface ShadowPullAdmissionPort extends ShadowAdmissionPort {
  check(
    request: Parameters<ShadowAdmissionPort['check']>[0],
    options?: ShadowPullCallOptions,
  ): Promise<ShadowAdmissionResult>;
}

export interface ShadowPullObserverOptions {
  readonly ledger: ShadowLedgerPort;
  readonly producer: ShadowPullObserverProducer;
  readonly admission: ShadowPullAdmissionPort;
  /** The observer's job-age clock. */
  readonly now?: () => Date;
  /** The timestamp written to result rows. */
  readonly nowIso?: () => string;
  /** The hard total pass budget; at most two seconds. */
  readonly totalTimeoutMs?: number;
}

interface ObserverState {
  outcome: 'completed' | 'failed' | 'capped';
  processedPending: number;
  submitted: number;
  polled: number;
  errors: ShadowPullObserverError[];
  capped: boolean;
}

const TERMINAL_RESULT_STATES: ReadonlySet<ShadowJobState> = new Set([
  'completed',
  'refused',
  'lost',
  'timeout',
  'unknown',
]);

/**
 * A cancel that was not confirmed is repeated on a later pass (at most three times): a conflict, a failed or
 * timed-out call, an unreadable answer and an unreadable token. A confirmed cancel (`cancelled`, `not-live`) and
 * an absent cancel method are final. A 404 (`not-live`) is a real answer of the server: the job is gone, so it is
 * final and never retried.
 */
const RETRYABLE_CANCEL_REASONS: ReadonlySet<string> = new Set([
  'cancel-conflict',
  'cancel-request-failed',
  'cancel-timeout',
  'cancel-malformed-response',
  'cancel-token-unavailable',
]);

const ADMISSION_REASON_CODES: ReadonlySet<string> = new Set([
  'runner-not-enrolled',
  'doctor-not-ok',
  'liveness-stale',
  'runner-busy',
  'unavailable',
]);

interface ObserverOwnData {
  readonly present: boolean;
  readonly value?: unknown;
}

/** Reads one own data property without invoking a getter or a proxy trap. */
function ownData(value: unknown, key: string): ObserverOwnData {
  try {
    if (typeof value !== 'object' || value === null || types.isProxy(value)) {
      return { present: false };
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

function clampTotalTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return SHADOW_PULL_CALL_TIMEOUT_MS;
  }
  return Math.max(1, Math.min(Math.trunc(value), SHADOW_PULL_CALL_TIMEOUT_MS));
}

function boundedReason(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return 'unknown';
  return value.length <= 512 ? value : value.slice(0, 512);
}

function boundedOutcome(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return 'unknown';
  return value.length <= 128 ? value : value.slice(0, 128);
}

function validResultState(value: unknown): value is ShadowJobState {
  return (
    value === 'pending' ||
    value === 'refused' ||
    value === 'completed' ||
    value === 'unknown'
  );
}

/** True when a submitted job has no terminal result in the durable ledger. */
export async function hasUnfinishedShadowJob(
  ledger: ShadowLedgerPort,
  runnerId: string,
): Promise<boolean> {
  const read = await ledger.readEntries();
  if (!read.ok) throw new Error('shadow ledger unavailable');
  const pendingRunner = new Map<string, string>();
  const submitted = new Set<string>();
  const terminal = new Set<string>();
  for (const entry of read.entries) {
    if (entry.kind === 'shadow-pending') pendingRunner.set(entry.jobId, entry.runnerId);
    if (entry.kind === 'shadow-submitted') submitted.add(entry.jobId);
    if (entry.kind === 'shadow-result' && TERMINAL_RESULT_STATES.has(entry.state)) {
      terminal.add(entry.jobId);
    }
  }
  for (const jobId of submitted) {
    if (terminal.has(jobId)) continue;
    if (pendingRunner.get(jobId) === runnerId) return true;
  }
  return false;
}

export class ShadowPullObserver {
  private readonly ledger: ShadowLedgerPort;
  private readonly producer: ShadowPullObserverProducer;
  private readonly admission: ShadowPullAdmissionPort;
  private readonly now: () => Date;
  private readonly nowIso: () => string;
  private readonly totalTimeoutMs: number;

  constructor(options: ShadowPullObserverOptions) {
    this.ledger = options.ledger;
    this.producer = options.producer;
    this.admission = options.admission;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.nowIso = typeof options.nowIso === 'function' ? options.nowIso : () => new Date().toISOString();
    this.totalTimeoutMs = clampTotalTimeout(options.totalTimeoutMs);
  }

  /** Run one bounded observation pass. It never throws or rejects. */
  async observe(): Promise<ShadowPullObserverReport> {
    const state: ObserverState = {
      outcome: 'completed',
      processedPending: 0,
      submitted: 0,
      polled: 0,
      errors: [],
      capped: false,
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<'capped'>((resolve) => {
      timer = setTimeout(() => {
        state.capped = true;
        state.outcome = 'capped';
        controller.abort();
        resolve('capped');
      }, this.totalTimeoutMs);
    });
    const work = this.run(controller.signal, state);
    try {
      await Promise.race([work, cap]);
    } catch {
      state.outcome = 'failed';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (state.outcome === 'completed' && state.errors.length > 0) state.outcome = 'failed';
    return {
      outcome: state.outcome,
      processedPending: state.processedPending,
      submitted: state.submitted,
      polled: state.polled,
      errors: [...state.errors],
    };
  }

  private async run(signal: AbortSignal, state: ObserverState): Promise<void> {
    try {
      const read = await this.ledger.readEntries();
      if (state.capped || signal.aborted) return;
      if (!read.ok) {
        state.outcome = 'failed';
        state.errors.push({ code: read.reason });
        return;
      }
      const entries = read.entries;
      const pending = entries.filter((entry) => entry.kind === 'shadow-pending');
      const submitted = entries.filter((entry) => entry.kind === 'shadow-submitted');
      const results = entries.filter((entry) => entry.kind === 'shadow-result');
      const skippedAttempts = new Set(
        entries.filter((entry) => entry.kind === 'shadow-skipped').map((entry) => entry.attemptId),
      );
      const submittedJobs = new Set(submitted.map((entry) => entry.jobId));
      const latestResult = new Map<string, (typeof results)[number]>();
      const resultCount = new Map<string, number>();
      for (const entry of results) {
        latestResult.set(entry.jobId, entry);
        if (entry.state === 'timeout') {
          resultCount.set(entry.jobId, (resultCount.get(entry.jobId) ?? 0) + 1);
        }
      }

      const pendingWork = pending
        .filter(
          (entry) =>
            !skippedAttempts.has(entry.attemptId) &&
            !submittedJobs.has(entry.jobId) &&
            !latestResult.has(entry.jobId),
        )
        .slice(0, SHADOW_PULL_MAX_PENDING_PER_PASS);
      for (const entry of pendingWork) {
        if (this.expired(state, signal)) return;
        state.processedPending += 1;
        const admitted = await this.admit(entry, state, signal);
        if (!admitted) continue;
        const answer = await this.submit(entry, state, signal);
        if (answer === null) continue;
      }

      for (const entry of submitted) {
        if (this.expired(state, signal)) return;
        await this.observeSubmitted(entry, latestResult, resultCount, state, signal);
      }
    } catch {
      state.outcome = 'failed';
      state.errors.push({ code: 'observer-failed' });
    }
  }

  private expired(state: ObserverState, signal: AbortSignal): boolean {
    return state.capped || signal.aborted;
  }

  private async admit(
    entry: ShadowPendingEntry,
    state: ObserverState,
    signal: AbortSignal,
  ): Promise<boolean> {
    let answer: Awaited<ReturnType<ShadowAdmissionPort['check']>>;
    try {
      answer = await this.admission.check(
        {
          attemptId: entry.attemptId,
          runnerId: entry.runnerId,
          sshSessionId: entry.sshSessionId,
        },
        this.callOptions(signal),
      );
    } catch {
      answer = { outcome: 'refused', reasonCode: 'unavailable' };
    }
    if (this.expired(state, signal)) return false;
    const outcome = ownData(answer, 'outcome');
    const reasonCode = ownData(answer, 'reasonCode');
    if (outcome.present && outcome.value === 'admitted' && reasonCode.present && reasonCode.value === null) {
      return true;
    }
    if (
      outcome.present &&
      outcome.value === 'refused' &&
      reasonCode.present &&
      typeof reasonCode.value === 'string' &&
      ADMISSION_REASON_CODES.has(reasonCode.value)
    ) {
      await this.appendSkipped(entry, reasonCode.value, state);
      return false;
    }
    await this.appendSkipped(entry, 'unavailable', state);
    return false;
  }

  private async submit(
    entry: ShadowPendingEntry,
    state: ObserverState,
    signal: AbortSignal,
  ): Promise<boolean | null> {
    if (this.expired(state, signal)) return null;
    // The real submit route is NOT idempotent: a second submit of a known job id answers 409. A submit whose answer
    // was lost (the server accepted it after this pass's budget ended) left no row, so the job id is asked for first:
    // a job the server already holds is recorded as submitted once and never submitted again; only an id the server
    // does not know (404) is submitted; any other answer leaves the entry pending for the next pass.
    const known = await this.knownToServer(entry, state, signal);
    if (known === 'unreadable') return null;
    if (known === 'known') return await this.recordSubmitted(entry, state);
    if (this.expired(state, signal)) return null;
    let answer: ShadowJobSubmitResult;
    try {
      answer = await this.producer.submit(entry, this.callOptions(signal));
    } catch {
      state.errors.push({ code: 'submit-failed', jobId: entry.jobId });
      await this.appendResult(entry.jobId, 'unknown', 'submit-failed', state);
      return null;
    }
    if (this.expired(state, signal)) return null;
    const outcome = ownData(answer, 'outcome');
    if (outcome.present && outcome.value === 'submitted') {
      const jobId = ownData(answer, 'jobId');
      if (!jobId.present || jobId.value !== entry.jobId) {
        state.errors.push({ code: 'submit-job-mismatch', jobId: entry.jobId });
        await this.appendResult(entry.jobId, 'unknown', 'submit-job-mismatch', state);
        return null;
      }
      return await this.recordSubmitted(entry, state);
    }
    if (outcome.present && outcome.value === 'unknown') {
      await this.appendResult(entry.jobId, 'unknown', 'submit-unconfirmed', state);
      return null;
    }
    const reason = ownData(answer, 'reason');
    if (
      outcome.present &&
      outcome.value === 'refused' &&
      reason.present &&
      typeof reason.value === 'string'
    ) {
      await this.appendResult(entry.jobId, 'refused', reason.value, state);
      return null;
    }
    state.errors.push({ code: 'submit-malformed', jobId: entry.jobId });
    await this.appendResult(entry.jobId, 'unknown', 'submit-malformed', state);
    return null;
  }

  /** Append the submitted row of a job the server holds; null when the row cannot be written. */
  private async recordSubmitted(entry: ShadowPendingEntry, state: ObserverState): Promise<boolean | null> {
    const appended = await this.ledger.appendSubmitted({
      jobId: entry.jobId,
      leaseId: entry.leaseId,
      epoch: entry.epoch,
      at: this.timestamp(),
    });
    if (!appended.ok) {
      state.errors.push({ code: appended.reason, jobId: entry.jobId });
      return null;
    }
    state.submitted += 1;
    return true;
  }

  /**
   * Whether the server already holds this job id: `known` for any readable job state, `absent` for a 404 (or when
   * the producer cannot ask), `unreadable` for anything else, which leaves the entry pending.
   */
  private async knownToServer(
    entry: ShadowPendingEntry,
    state: ObserverState,
    signal: AbortSignal,
  ): Promise<'known' | 'absent' | 'unreadable'> {
    if (this.producer.status === undefined) return 'absent';
    let answer: ShadowPullStatusResult;
    try {
      answer = await this.producer.status(entry.jobId, this.callOptions(signal));
    } catch {
      state.errors.push({ code: 'submit-precheck-failed', jobId: entry.jobId });
      return 'unreadable';
    }
    if (this.expired(state, signal)) return 'unreadable';
    const ok = ownData(answer, 'ok');
    if (ok.present && ok.value === true) return 'known';
    const reason = ownData(answer, 'reason');
    if (ok.present && ok.value === false && reason.present && reason.value === 'not-found') return 'absent';
    state.errors.push({ code: 'submit-precheck-failed', jobId: entry.jobId });
    return 'unreadable';
  }

  private async observeSubmitted(
    entry: ShadowSubmittedEntry,
    latestResult: Map<string, ShadowResultEntry>,
    resultCount: Map<string, number>,
    state: ObserverState,
    signal: AbortSignal,
  ): Promise<void> {
    const previous = latestResult.get(entry.jobId);
    if (previous?.state === 'timeout') {
      const count = resultCount.get(entry.jobId) ?? 0;
      if (count < 4 && RETRYABLE_CANCEL_REASONS.has(previous.reason)) {
        await this.cancelAndRecord(entry.jobId, state, signal);
      }
      return;
    }
    if (previous !== undefined && TERMINAL_RESULT_STATES.has(previous.state)) return;
    if (previous !== undefined && previous.state === 'unknown') return;

    const submittedAt = Date.parse(entry.at);
    const now = this.currentTime();
    if (!Number.isFinite(submittedAt) || !Number.isFinite(now)) {
      await this.appendResult(entry.jobId, 'unknown', 'invalid-submitted-at', state);
      return;
    }
    if (now - submittedAt >= SHADOW_PULL_JOB_TIMEOUT_MS) {
      await this.cancelAndRecord(entry.jobId, state, signal);
      return;
    }
    if (this.producer.status === undefined) {
      state.errors.push({ code: 'status-unavailable', jobId: entry.jobId });
      return;
    }
    if (this.expired(state, signal)) return;
    let status: ShadowPullStatusResult;
    try {
      status = await this.producer.status(entry.jobId, this.callOptions(signal));
    } catch {
      state.errors.push({ code: 'status-failed', jobId: entry.jobId });
      return;
    }
    if (this.expired(state, signal)) return;
    state.polled += 1;
    const ok = ownData(status, 'ok');
    if (!ok.present) {
      await this.appendResult(entry.jobId, 'unknown', 'malformed-response', state);
      return;
    }
    if (ok.value === false) {
      const reason = ownData(status, 'reason');
      if (
        reason.present &&
        (reason.value === 'not-found' || reason.value === 'unauthorized')
      ) {
        await this.appendResult(entry.jobId, 'lost', `status-${reason.value}`, state);
        return;
      }
      if (reason.present && reason.value === 'malformed-response') {
        await this.appendResult(entry.jobId, 'unknown', 'malformed-response', state);
        return;
      }
      state.errors.push({
        code: `status-${typeof reason.value === 'string' ? reason.value : 'unknown'}`,
        jobId: entry.jobId,
      });
      return;
    }
    if (ok.value !== true) {
      await this.appendResult(entry.jobId, 'unknown', 'malformed-response', state);
      return;
    }
    const resultState = ownData(status, 'state');
    const outcome = ownData(status, 'outcome');
    if (
      !resultState.present ||
      !validResultState(resultState.value) ||
      !outcome.present ||
      typeof outcome.value !== 'string'
    ) {
      await this.appendResult(entry.jobId, 'unknown', 'unrecognized-status', state);
      return;
    }
    await this.appendResult(
      entry.jobId,
      resultState.value,
      resultState.value === 'pending' ? 'status-pending' : boundedOutcome(outcome.value),
      state,
    );
  }

  private async cancelAndRecord(
    jobId: string,
    state: ObserverState,
    signal: AbortSignal,
  ): Promise<void> {
    let reason = 'cancel-unavailable';
    if (this.producer.cancel !== undefined) {
      try {
        const answer = await this.producer.cancel(jobId, this.callOptions(signal));
        reason = cancelReason(answer);
      } catch {
        reason = 'cancel-request-failed';
      }
    }
    // The timeout row is the durable decision: record it as soon as the
    // cancel answer arrives, even if the pass budget expired during the call.
    await this.appendResult(jobId, 'timeout', reason, state);
  }

  private async appendSkipped(
    entry: ShadowPendingEntry,
    reason: string,
    state: ObserverState,
  ): Promise<void> {
    const appended = await this.ledger.appendSkipped({
      attemptId: entry.attemptId,
      reason,
      sshSessionId: entry.sshSessionId,
      at: this.timestamp(),
    });
    if (!appended.ok) state.errors.push({ code: appended.reason, jobId: entry.jobId });
  }

  private async appendResult(
    jobId: string,
    resultState: ShadowJobState,
    reason: string,
    state: ObserverState,
  ): Promise<void> {
    const appended = await this.ledger.appendResult({
      jobId,
      state: resultState,
      outcome: boundedOutcome(resultState),
      reason: boundedReason(reason),
      at: this.timestamp(),
    });
    if (!appended.ok) state.errors.push({ code: appended.reason, jobId });
  }

  private currentTime(): number {
    try {
      return this.now().getTime();
    } catch {
      return Date.now();
    }
  }

  private timestamp(): string {
    try {
      const value = this.nowIso();
      if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value;
    } catch {
      // Fall through to the system clock.
    }
    return new Date().toISOString();
  }

  private callOptions(signal: AbortSignal): ShadowPullCallOptions {
    return { signal, timeoutMs: this.totalTimeoutMs };
  }
}

function cancelReason(answer: ShadowPullCancelResult): string {
  const ok = ownData(answer, 'ok');
  if (ok.present && ok.value === true) {
    const outcome = ownData(answer, 'outcome');
    if (outcome.value === 'cancelled') return 'cancel-cancelled';
    if (outcome.value === 'not-live') return 'cancel-not-live';
    if (outcome.value === 'conflict') return 'cancel-conflict';
    return 'cancel-request-failed';
  }
  const reason = ownData(answer, 'reason');
  if (reason.value === 'request-failed') return 'cancel-request-failed';
  if (reason.value === 'timeout') return 'cancel-timeout';
  if (reason.value === 'token-unavailable') return 'cancel-token-unavailable';
  if (reason.value === 'malformed-response') return 'cancel-malformed-response';
  return 'cancel-request-failed';
}

export interface CreateShadowPullObserverOptions {
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileMode?: RunnerDoctorProbes['fileMode'];
}

/** Compose the observer for a durable state directory, or undefined when shadow pull is off. */
export function createShadowPullObserver(
  options: CreateShadowPullObserverOptions,
): ShadowPullObserver | undefined {
  const registryPath = options.env['FLEET_SHADOW_PULL_RUNNERS'];
  if (typeof registryPath !== 'string' || registryPath.trim().length === 0) return undefined;
  if (typeof options.stateDir !== 'string' || options.stateDir.trim().length === 0) return undefined;
  const ledger = new ShadowLedgerFileAdapter({ stateDir: options.stateDir });
  const config = resolveShadowPullClientConfig(options.env);
  const client = new ShadowPullClient({
    baseUrl: config?.baseUrl ?? '',
    operateTokenFile: config?.operateTokenFile ?? '',
    readTokenFile: config?.readTokenFile ?? '',
    registryPath,
    ...(options.fileMode === undefined ? {} : { fileMode: options.fileMode }),
    hasUnfinishedJob: async (runnerId) => await hasUnfinishedShadowJob(ledger, runnerId),
  });
  return new ShadowPullObserver({
    ledger,
    producer: client,
    admission: client,
  });
}
