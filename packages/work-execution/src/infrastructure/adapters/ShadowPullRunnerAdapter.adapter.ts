/**
 * ShadowPullRunnerAdapter decorates an SSH ExecutionRunnerPort in shadow mode.
 * `startSession` runs the SSH start first and always returns, or rethrows,
 * that exact result. Only a started session records a `shadow-pending` entry,
 * and a failure in the shadow write is swallowed so the SSH result stands. It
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
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';

export interface ShadowPullRunnerAdapterOptions {
  readonly mode: 'shadow';
  readonly inner: ExecutionRunnerPort;
  readonly ledger: ShadowLedgerPort;
  /** The runner id recorded on every pending entry. */
  readonly runnerId: string;
  /** The dispatch run id recorded on every pending entry. */
  readonly runId: string;
  /**
   * The work order's repository. StartRunnerSessionRequest carries none, so the
   * composition root reads it from the run's work order and passes it here.
   */
  readonly repository: string;
  /** Bound on the shadow ledger write, clamped to 1..2000; defaults to 250. */
  readonly lockTimeoutMs?: number;
  readonly nowIso?: () => string;
}

const DEFAULT_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 2000;

function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.trunc(value), MAX_TIMEOUT_MS));
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('shadow ledger write timed out')), timeoutMs);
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
  private readonly runId: string;
  private readonly repository: string;
  private readonly timeoutMs: number;
  private readonly nowIso: () => string;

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
    if (!isNonBlank(options.runnerId) || !isNonBlank(options.repository)) {
      throw new TypeError('ShadowPullRunnerAdapter requires a non-blank runnerId and repository');
    }
    if (!isNonBlank(options.runId)) {
      throw new TypeError('ShadowPullRunnerAdapter requires a non-blank runId');
    }
    const inner = options.inner;
    this.inner = inner;
    this.ledger = options.ledger;
    this.runnerId = options.runnerId;
    this.runId = options.runId;
    this.repository = options.repository;
    this.timeoutMs = clampTimeout(options.lockTimeoutMs);
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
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
    await this.recordPending(request, result);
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
  ): Promise<void> {
    try {
      if (result.outcome !== 'started') return;
      const input: ShadowLedgerPendingInput = {
        attemptId: request.attemptId,
        runId: isNonBlank(request.runId) ? request.runId : this.runId,
        runnerId: this.runnerId,
        baseCommit: request.baseCommit,
        sshSessionId: result.sessionId,
        at: this.nowIso(),
        repository: this.repository,
        worktree: request.worktreePath,
        briefRef: request.briefPackagePath,
        seat: seatOf(request),
        timeoutSeconds: request.timeLimitSeconds,
      };
      await withTimeout(this.ledger.appendPending(input), this.timeoutMs);
    } catch {
      // The shadow record is best effort; the SSH result stands unchanged.
    }
  }
}
