/**
 * ShadowPullRunnerAdapter decorates an SSH ExecutionRunnerPort in shadow mode.
 * `startSession` runs the SSH start first and always returns, or rethrows,
 * that exact result. Only a started session records a `shadow-pending` entry,
 * and a failure in the shadow write is reported as a fixed code only, so the SSH result stands. It
 * never submits a job, never calls the producer and never admits: admission
 * runs in the observer, off the dispatch path. The other methods delegate
 * untouched; optional methods exist only when the inner runner has them.
 */

import type {
  AbortWorktreeRunRequest,
  AbortWorktreeRunResult,
  ExecutionRunnerPort,
  ListRunnerSessionsRef,
  ListRunnerSessionsResult,
  RunnerIsolationCapabilities,
  RunnerSessionRef,
  RunnerSessionStatus,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
  StopRunnerSessionRequest,
  StopRunnerSessionResult,
  WorktreeRunRef,
  WorktreeRunState,
} from '../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { ShadowLedgerPendingInput, ShadowLedgerPort, ShadowSeat } from '../../application/ports/out/ShadowLedgerPort.out-port.js';
import { isShadowLedgerIdentifier } from './ShadowLedgerFileAdapter.adapter.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';

export type ShadowPullRunnerResolvedValue = string | null | undefined;

/**
 * A run-scoped value of the pending entry. A composition root is process-wide
 * while the dispatch run id and the work order's repository are per run, so it
 * may pass them statically or resolve them from the start request (the
 * attempt's work order and lane run). A resolver that answers blank, a
 * non-string or a rejection yields no pending entry for that start; the SSH
 * result stands.
 */
export type ShadowPullRunnerValue =
  | string
  | ((request: StartRunnerSessionRequest) => ShadowPullRunnerResolvedValue | Promise<ShadowPullRunnerResolvedValue>);

export interface ShadowPullRunnerAdapterOptions {
  readonly mode: 'shadow';
  readonly inner: ExecutionRunnerPort;
  readonly ledger: ShadowLedgerPort;
  /** The runner id recorded on every pending entry; a ledger identifier. */
  readonly runnerId: string;
  /** The dispatch run id recorded on every pending entry; `request.runId` wins when it is set. */
  readonly runId: ShadowPullRunnerValue;
  /**
   * The work order's repository. StartRunnerSessionRequest carries none, so the
   * composition root reads it from the run's work order and passes it here.
   */
  readonly repository: ShadowPullRunnerValue;
  /** Bound on the shadow ledger write, clamped to 1..2000; defaults to 250. */
  readonly lockTimeoutMs?: number;
  readonly nowIso?: () => string;
  /** Called with a fixed code when a started session was not recorded, or not within the bound. */
  readonly onNotRecorded?: (code: ShadowRecordFailureCode) => void;
}

export type ShadowRecordFailureCode = 'start-record-timeout' | 'start-record-failed' | 'start-record-unresolved';

const DEFAULT_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 2000;

function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.trunc(value), MAX_TIMEOUT_MS));
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveValue(
  value: ShadowPullRunnerValue,
  request: StartRunnerSessionRequest,
): Promise<ShadowPullRunnerResolvedValue> {
  if (typeof value !== 'function') return Promise.resolve(isNonBlank(value) ? value : null);
  return Promise.resolve()
    .then(() => value(request))
    .catch(() => null);
}

function withTimeout(
  work: Promise<ShadowRecordFailureCode | null>,
  timeoutMs: number,
): Promise<ShadowRecordFailureCode | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<ShadowRecordFailureCode>((resolve) => {
    timer = setTimeout(() => resolve('start-record-timeout'), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function seatOf(request: StartRunnerSessionRequest): ShadowSeat {
  const assignment = request.modelAssignment;
  return {
    agent: request.agent ?? assignment?.agent ?? null,
    model: request.model ?? assignment?.model ?? null,
    variant: request.variant ?? assignment?.variant ?? null,
  };
}

export class ShadowPullRunnerAdapter implements ExecutionRunnerPort {
  private readonly inner: ExecutionRunnerPort;
  private readonly ledger: ShadowLedgerPort;
  private readonly runnerId: string;
  private readonly runId: ShadowPullRunnerValue;
  private readonly repository: ShadowPullRunnerValue;
  private readonly timeoutMs: number;
  private readonly nowIso: () => string;
  private readonly onNotRecorded: ((code: ShadowRecordFailureCode) => void) | undefined;

  describeRunner?: () => AttemptRunnerRecord | undefined;
  inspectWorktreeRun?: (ref: WorktreeRunRef) => Promise<WorktreeRunState>;
  abortWorktreeRun?: (request: AbortWorktreeRunRequest) => Promise<AbortWorktreeRunResult>;
  listSessions?: (ref?: ListRunnerSessionsRef) => Promise<ListRunnerSessionsResult>;

  constructor(options: ShadowPullRunnerAdapterOptions) {
    if (options?.mode !== 'shadow') {
      throw new TypeError('ShadowPullRunnerAdapter requires mode "shadow"');
    }
    if (options.inner === null || typeof options.inner !== 'object') {
      throw new TypeError('ShadowPullRunnerAdapter requires an inner runner');
    }
    if (options.ledger === null || typeof options.ledger !== 'object') {
      throw new TypeError('ShadowPullRunnerAdapter requires a shadow ledger');
    }
    if (!isShadowLedgerIdentifier(options.runnerId)) {
      // The ledger refuses any runnerId outside its identifier grammar, and a
      // refused pending append is swallowed — so an invalid id has to be
      // rejected here, at construction, where it can still fail loudly.
      throw new TypeError('ShadowPullRunnerAdapter requires a runnerId the shadow ledger accepts');
    }
    if (typeof options.runId !== 'function' && !isNonBlank(options.runId)) {
      throw new TypeError('ShadowPullRunnerAdapter requires a non-blank runId or a runId resolver');
    }
    if (typeof options.repository !== 'function' && !isNonBlank(options.repository)) {
      throw new TypeError(
        'ShadowPullRunnerAdapter requires a non-blank repository or a repository resolver',
      );
    }
    const inner = options.inner;
    this.inner = inner;
    this.ledger = options.ledger;
    this.runnerId = options.runnerId;
    this.runId = options.runId;
    this.repository = options.repository;
    this.timeoutMs = clampTimeout(options.lockTimeoutMs);
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.onNotRecorded = options.onNotRecorded;
    if (typeof inner.describeRunner === 'function') {
      this.describeRunner = () => inner.describeRunner?.();
    }
    if (typeof inner.inspectWorktreeRun === 'function') {
      this.inspectWorktreeRun = (ref) => inner.inspectWorktreeRun!(ref);
    }
    if (typeof inner.abortWorktreeRun === 'function') {
      this.abortWorktreeRun = (request) => inner.abortWorktreeRun!(request);
    }
    if (typeof inner.listSessions === 'function') {
      this.listSessions = (ref) => inner.listSessions!(ref);
    }
  }

  describeCapabilities(): RunnerIsolationCapabilities {
    return this.inner.describeCapabilities();
  }

  async startSession(request: StartRunnerSessionRequest): Promise<StartRunnerSessionResult> {
    const result = await this.inner.startSession(request);
    try {
      // The whole shadow record — per-run resolution included — is bounded by
      // the same lock timeout and never thrown: the SSH result stands unchanged.
      const failure = await withTimeout(this.recordPending(request, result), this.timeoutMs);
      if (failure !== null) this.onNotRecorded?.(failure);
    } catch {
      // The shadow record is best effort; the SSH result stands unchanged.
    }
    return result;
  }

  inspectSession(session: RunnerSessionRef): Promise<RunnerSessionStatus> {
    return this.inner.inspectSession(session);
  }

  stopSession(request: StopRunnerSessionRequest): Promise<StopRunnerSessionResult> {
    return this.inner.stopSession(request);
  }

  private async recordPending(
    request: StartRunnerSessionRequest,
    result: StartRunnerSessionResult,
  ): Promise<ShadowRecordFailureCode | null> {
    try {
      if (result.outcome !== 'started') return null;
      // `request.runId` wins when the dispatch use case wires it; otherwise the
      // composition root's static id or per-run resolver answers. A blank
      // resolution yields no entry: the observer could not associate it anyway.
      const resolvedRunId = isNonBlank(request.runId)
        ? request.runId
        : await resolveValue(this.runId, request);
      const resolvedRepository = await resolveValue(this.repository, request);
      if (!isNonBlank(resolvedRunId) || !isNonBlank(resolvedRepository)) return 'start-record-unresolved';
      const runId: string = resolvedRunId;
      const repository: string = resolvedRepository;
      const input: ShadowLedgerPendingInput = {
        attemptId: request.attemptId,
        runId,
        runnerId: this.runnerId,
        baseCommit: request.baseCommit,
        sshSessionId: result.sessionId,
        at: this.nowIso(),
        repository,
        worktree: request.worktreePath,
        briefRef: request.briefPackagePath,
        seat: seatOf(request),
        timeoutSeconds: request.timeLimitSeconds,
      };
      return (await this.ledger.appendPending(input)).ok ? null : 'start-record-failed';
    } catch {
      return 'start-record-failed';
    }
  }
}
