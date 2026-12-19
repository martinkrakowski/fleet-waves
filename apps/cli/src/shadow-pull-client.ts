/**
 * The shadow-pull producer client and admission gate.
 *
 * The client submits one recorded shadow job to the API's runner-job route,
 * reads its status, cancels it and lists runner liveness. Every call reads its
 * scope's token from its own 0600 file at call time; a token is never accepted
 * in argv, cached across calls, shared with another scope or written to an
 * error. Every HTTP call is bounded by two seconds.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { types } from 'node:util';

import {
  checkRunnerEntry,
  readRunnerRegistryFile,
  type RunnerDoctorProbes,
} from '@fleet/onboarding';
import type {
  ShadowAdmissionRequest,
  ShadowAdmissionResult,
  ShadowJobProducerPort,
  ShadowJobState,
  ShadowJobSubmitResult,
  ShadowPendingEntry,
} from '@fleet/work-execution';

import { normalizeWakeBaseUrl } from './conductor-wake.js';

export const SHADOW_PULL_RUNNERS_ENV = 'FLEET_SHADOW_PULL_RUNNERS';
export const SHADOW_PULL_OPERATE_TOKEN_FILE_ENV = 'FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE';
export const SHADOW_PULL_READ_TOKEN_FILE_ENV = 'FLEET_SHADOW_PULL_READ_TOKEN_FILE';
export const SHADOW_PULL_CALL_TIMEOUT_MS = 2_000;
export const SHADOW_PULL_JOB_TIMEOUT_MS = 180_000;
export const SHADOW_PULL_MAX_PENDING_PER_PASS = 8;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const RUNNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RESPONSE_BYTES = 262_144;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type ShadowPullFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ShadowPullCallOptions {
  /** A lower per-call budget. Values above two seconds are clamped to two seconds. */
  readonly timeoutMs?: number;
  /** An observer deadline. Aborting it ends the call and reports `timeout`. */
  readonly signal?: AbortSignal;
}

export type ShadowPullRequestFailure =
  | 'request-failed'
  | 'malformed-response'
  | 'token-unavailable'
  | 'timeout'
  | 'invalid-input';

export type ShadowPullStatusFailure = ShadowPullRequestFailure | 'not-found' | 'unauthorized';

export type ShadowPullStatusResult =
  | {
      readonly ok: true;
      readonly state: Extract<ShadowJobState, 'pending' | 'completed' | 'refused' | 'unknown'>;
      readonly outcome: string;
    }
  | { readonly ok: false; readonly reason: ShadowPullStatusFailure };

export type ShadowPullCancelResult =
  | { readonly ok: true; readonly outcome: 'cancelled' | 'not-live' | 'conflict' }
  | { readonly ok: false; readonly reason: ShadowPullRequestFailure };

export interface ShadowPullRunner {
  readonly runnerId: string;
  readonly ageMs: number;
}

export type ShadowPullRunnersResult =
  | { readonly ok: true; readonly runners: readonly ShadowPullRunner[] }
  | { readonly ok: false; readonly reason: ShadowPullRequestFailure };

export interface ShadowPullClientConfig {
  readonly baseUrl: string;
  readonly operateTokenFile: string;
  readonly readTokenFile: string;
}

export interface ShadowPullClientOptions extends ShadowPullClientConfig {
  /** The owner-placed JSON runner registry used by admission. */
  readonly registryPath: string;
  readonly fetchImpl?: ShadowPullFetch;
  /** Reads the credential file mode on the runner host; it never reads the file. */
  readonly fileMode?: RunnerDoctorProbes['fileMode'];
  /** A durable unfinished-job check, used in addition to this client's live jobs. */
  readonly hasUnfinishedJob?: (runnerId: string) => Promise<boolean> | boolean;
  /** The default per-call budget; at most two seconds. */
  readonly timeoutMs?: number;
  /** The clock used to turn runner-list ages into heartbeat timestamps. */
  readonly nowMs?: () => number;
}

interface OwnData {
  readonly ok: boolean;
  readonly value?: unknown;
}

/** Reads one own data property without invoking a getter or a proxy trap. */
function ownData(record: object, key: string): OwnData {
  try {
    if (types.isProxy(record)) return { ok: false };
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return { ok: false };
    return { ok: true, value: descriptor.value };
  } catch {
    return { ok: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !types.isProxy(value);
  } catch {
    return false;
  }
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The routes' operation id: `randomUUID()` per answer (there is no per-route constant to compare with). */
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `result` of one successful route answer. The routes answer exactly `{ operationId, code: 'OK', result }`:
 * the key set is exactly those three, the code is `OK` and the operation id has the form the routes mint. Any other
 * outer shape (a missing, extra or malformed key, a different code, an `ok` marker of its own) is not an answer of
 * the routes and confirms nothing.
 */
function routeEnvelopeResult(body: unknown): { readonly result: unknown } | null {
  if (!isRecord(body)) return null;
  try {
    const keys = Object.keys(body);
    if (keys.length !== 3 || !['code', 'operationId', 'result'].every((key) => keys.includes(key))) return null;
  } catch {
    return null;
  }
  const operationId = ownData(body, 'operationId');
  const code = ownData(body, 'code');
  const result = ownData(body, 'result');
  if (!operationId.ok || typeof operationId.value !== 'string' || !OPERATION_ID_PATTERN.test(operationId.value)) return null;
  if (!code.ok || code.value !== 'OK' || !result.ok) return null;
  return { result: result.value };
}

/** The job record of a successful runner-job answer: the envelope's `result`, which must be an object. */
function successfulRunnerJobResult(body: unknown): Record<string, unknown> | null {
  const envelope = routeEnvelopeResult(body);
  return envelope !== null && isRecord(envelope.result) ? envelope.result : null;
}

/**
 * Read one scope's token from an absolute, regular, non-symlink 0600 file.
 * The first line is trimmed and must contain at least 32 identifier characters.
 * Every failure is null; no path or file content is returned.
 */
export function readShadowPullToken(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || filePath.length === 0 || !filePath.startsWith('/')) return null;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600) return null;
    const content = readFileSync(descriptor, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > 4096) return null;
    const firstLine = content.split(/\r?\n/)[0]?.trim() ?? '';
    return TOKEN_PATTERN.test(firstLine) ? firstLine : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The answer is already fixed.
      }
    }
  }
}

/** Normalize the API base URL under the same rule as the conductor wake feed. */
export function normalizeShadowPullBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return normalizeWakeBaseUrl(raw);
}

/**
 * Resolve the client's environment configuration. Token files are not read
 * here: every call reads its own file so a rotated token takes effect at once.
 */
export function resolveShadowPullClientConfig(
  env: Readonly<Record<string, string | undefined>>,
): ShadowPullClientConfig | null {
  try {
    const configuredBase = normalizeShadowPullBaseUrl(env['FLEET_API_URL']);
    const operateTokenFile = env['FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE'];
    const readTokenFile = env['FLEET_SHADOW_PULL_READ_TOKEN_FILE'];
    if (configuredBase === null || !nonBlank(operateTokenFile) || !nonBlank(readTokenFile)) return null;
    return { baseUrl: configuredBase, operateTokenFile, readTokenFile };
  } catch {
    return null;
  }
}

/** Alias kept short for composition call sites. */
export const resolveShadowPullConfig = resolveShadowPullClientConfig;

interface PendingSnapshot {
  readonly repository: string;
  readonly worktree: string;
  readonly briefRef: string;
  readonly attemptId: string;
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly seat: {
    readonly model: string;
    readonly agent?: string;
    readonly variant?: string;
  };
  readonly timeoutSeconds: number;
  readonly baseCommit: string;
  readonly runnerId: string;
}

/** Decodes a pending entry without invoking a getter or coercing a value. */
function snapshotPending(value: unknown): PendingSnapshot | null {
  if (!isRecord(value)) return null;
  const kind = ownData(value, 'kind');
  if (!kind.ok || kind.value !== 'shadow-pending') return null;
  const repository = ownData(value, 'repository');
  const worktree = ownData(value, 'worktree');
  const briefRef = ownData(value, 'briefRef');
  const attemptId = ownData(value, 'attemptId');
  const jobId = ownData(value, 'jobId');
  const leaseId = ownData(value, 'leaseId');
  const epoch = ownData(value, 'epoch');
  const seatValue = ownData(value, 'seat');
  const timeoutSeconds = ownData(value, 'timeoutSeconds');
  const baseCommit = ownData(value, 'baseCommit');
  const runnerId = ownData(value, 'runnerId');
  if (
    !repository.ok ||
    !nonBlank(repository.value) ||
    !worktree.ok ||
    !nonBlank(worktree.value) ||
    !briefRef.ok ||
    !nonBlank(briefRef.value) ||
    !attemptId.ok ||
    !nonBlank(attemptId.value) ||
    !jobId.ok ||
    !nonBlank(jobId.value) ||
    !leaseId.ok ||
    !nonBlank(leaseId.value) ||
    !epoch.ok ||
    typeof epoch.value !== 'number' ||
    !Number.isSafeInteger(epoch.value) ||
    epoch.value < 1 ||
    !timeoutSeconds.ok ||
    typeof timeoutSeconds.value !== 'number' ||
    !Number.isSafeInteger(timeoutSeconds.value) ||
    timeoutSeconds.value < 1 ||
    !baseCommit.ok ||
    !nonBlank(baseCommit.value) ||
    !runnerId.ok ||
    !nonBlank(runnerId.value) ||
    !seatValue.ok ||
    !isRecord(seatValue.value)
  ) {
    return null;
  }
  const model = ownData(seatValue.value, 'model');
  const agent = ownData(seatValue.value, 'agent');
  const variant = ownData(seatValue.value, 'variant');
  if (!model.ok || !nonBlank(model.value)) return null;
  if (agent.ok && agent.value !== null && !nonBlank(agent.value)) return null;
  if (variant.ok && variant.value !== null && !nonBlank(variant.value)) return null;
  const agentValue = agent.ok && typeof agent.value === 'string' ? agent.value : undefined;
  const variantValue = variant.ok && typeof variant.value === 'string' ? variant.value : undefined;
  return {
    repository: repository.value,
    worktree: worktree.value,
    briefRef: briefRef.value,
    attemptId: attemptId.value,
    jobId: jobId.value,
    leaseId: leaseId.value,
    epoch: epoch.value,
    seat: {
      model: model.value,
      ...(agentValue === undefined ? {} : { agent: agentValue }),
      ...(variantValue === undefined ? {} : { variant: variantValue }),
    },
    timeoutSeconds: timeoutSeconds.value,
    baseCommit: baseCommit.value,
    runnerId: runnerId.value,
  };
}

interface HttpFailure {
  readonly ok: false;
  readonly reason: ShadowPullRequestFailure;
  readonly status?: number;
}

interface HttpSuccess {
  readonly ok: true;
  readonly status: number;
  readonly body: unknown;
}

type HttpResult = HttpFailure | HttpSuccess;

const TIMED_OUT = Symbol('shadow-pull-timeout');

function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return SHADOW_PULL_CALL_TIMEOUT_MS;
  }
  return Math.max(1, Math.min(Math.trunc(value), SHADOW_PULL_CALL_TIMEOUT_MS, MAX_TIMEOUT_MS));
}

/** Release a response whose body is not read. Never throws and never waits. */
function discardBody(response: Response): void {
  let stream: ReadableStream<Uint8Array> | null | undefined;
  try {
    stream = response.body;
  } catch {
    return;
  }
  if (stream === null || stream === undefined || typeof stream.cancel !== 'function') return;
  const open = stream;
  Promise.resolve()
    .then(() => open.cancel())
    .catch(() => undefined);
}

/**
 * Read a response body as JSON through one bounded reader, for every call. The stream is read with a running byte
 * count and cancelled at `MAX_RESPONSE_BYTES`, whatever a Content-Length header declares (or omits); a body that
 * never ends is cancelled when the call's signal aborts. Anything unreadable, over the limit, not UTF-8 or not
 * JSON is `{ ok: false }`, never a partial value. Cost: O(MAX_RESPONSE_BYTES).
 */
async function decodeJson(
  response: Response,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = (): void => {
    if (reader !== undefined) reader.cancel().catch(() => undefined);
  };
  try {
    const stream = response.body;
    if (stream === null || stream === undefined || typeof stream.getReader !== 'function') return { ok: false };
    const declared = response.headers?.get?.('content-length') ?? null;
    reader = stream.getReader();
    if (declared !== null && Number(declared) > MAX_RESPONSE_BYTES) {
      cancel();
      return { ok: false };
    }
    if (signal.aborted) {
      cancel();
      return { ok: false };
    }
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        const chunk = read.value;
        if (!(chunk instanceof Uint8Array)) {
          cancel();
          return { ok: false };
        }
        total += chunk.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          cancel();
          return { ok: false };
        }
        chunks.push(chunk);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    // The bytes are decoded strictly and parsed by the platform's own JSON reader.
    const value: unknown = await new Response(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).json();
    return { ok: true, value };
  } catch {
    cancel();
    return { ok: false };
  }
}

export class ShadowPullClient implements ShadowJobProducerPort {
  private readonly baseUrl: string | null;
  private readonly operateTokenFile: string;
  private readonly readTokenFile: string;
  private readonly registryPath: string;
  private readonly fetchImpl: ShadowPullFetch | undefined;
  private readonly fileMode: RunnerDoctorProbes['fileMode'] | undefined;
  private readonly hasUnfinishedJob: ((runnerId: string) => Promise<boolean> | boolean) | undefined;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;
  /** Live jobs submitted by this process, keyed by job id and carrying their runner id. */
  private readonly liveJobs = new Map<string, string>();

  constructor(options: ShadowPullClientOptions) {
    this.baseUrl = normalizeShadowPullBaseUrl(options?.baseUrl);
    this.operateTokenFile = typeof options?.operateTokenFile === 'string' ? options.operateTokenFile : '';
    this.readTokenFile = typeof options?.readTokenFile === 'string' ? options.readTokenFile : '';
    this.registryPath = typeof options?.registryPath === 'string' ? options.registryPath : '';
    this.fetchImpl = options?.fetchImpl;
    this.fileMode = options?.fileMode;
    this.hasUnfinishedJob = options?.hasUnfinishedJob;
    this.timeoutMs = clampTimeout(options?.timeoutMs);
    this.nowMs = typeof options?.nowMs === 'function' ? options.nowMs : () => Date.now();
  }

  /** Submit one pending entry. An unconfirmed request is unknown, never success. */
  async submit(job: ShadowPendingEntry, options?: ShadowPullCallOptions): Promise<ShadowJobSubmitResult> {
    const pending = snapshotPending(job);
    if (pending === null) return { outcome: 'refused', reason: 'invalid-request' };
    const response = await this.request(
      'POST',
      '/v1/runner-jobs',
      'operate',
      {
        repository: pending.repository,
        worktree: pending.worktree,
        briefRef: pending.briefRef,
        attemptId: pending.attemptId,
        jobId: pending.jobId,
        leaseId: pending.leaseId,
        epoch: pending.epoch,
        seat: pending.seat,
        timeoutSeconds: pending.timeoutSeconds,
        baseCommit: pending.baseCommit,
      },
      options,
    );
    if (!response.ok) {
      if (response.reason === 'timeout') return { outcome: 'refused', reason: 'timeout' };
      if (response.reason === 'token-unavailable') return { outcome: 'refused', reason: 'unavailable' };
      // A 2xx whose body cannot be read may have queued the job: unconfirmed, never a refusal.
      if (response.reason === 'malformed-response') return { outcome: 'unknown', reason: 'submit-unconfirmed' };
      if (response.status === 400) return { outcome: 'refused', reason: 'invalid-request' };
      if (response.status === 404) return { outcome: 'refused', reason: 'not-admitted' };
      if (response.status !== undefined) return { outcome: 'refused', reason: 'unavailable' };
      return { outcome: 'unknown', reason: 'submit-unconfirmed' };
    }
    const result = successfulRunnerJobResult(response.body);
    if (result === null) return { outcome: 'unknown', reason: 'submit-unconfirmed' };
    const jobId = ownData(result, 'jobId');
    if (!jobId.ok || !nonBlank(jobId.value)) return { outcome: 'unknown', reason: 'submit-unconfirmed' };
    this.liveJobs.set(jobId.value, pending.runnerId);
    return { outcome: 'submitted', jobId: jobId.value };
  }

  /** Read one job's current state through the read scope. */
  async status(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullStatusResult> {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
      return { ok: false, reason: 'invalid-input' };
    }
    const response = await this.request('GET', `/v1/runner-jobs/${encodeURIComponent(jobId)}`, 'read', undefined, options);
    if (!response.ok) {
      if (response.status === 404) {
        this.liveJobs.delete(jobId);
        return { ok: false, reason: 'not-found' };
      }
      if (response.status === 401) {
        this.liveJobs.delete(jobId);
        return { ok: false, reason: 'unauthorized' };
      }
      return { ok: false, reason: response.reason };
    }
    const job = successfulRunnerJobResult(response.body);
    if (job === null) return { ok: false, reason: 'malformed-response' };
    const answeredJobId = ownData(job, 'jobId');
    const state = ownData(job, 'state');
    if (!answeredJobId.ok || answeredJobId.value !== jobId || !state.ok || typeof state.value !== 'string') {
      return { ok: false, reason: 'malformed-response' };
    }
    if (state.value === 'pending' || state.value === 'too-large') {
      if (state.value === 'too-large') {
        this.liveJobs.delete(jobId);
        return { ok: true, state: 'unknown', outcome: 'too-large' };
      }
      return { ok: true, state: 'pending', outcome: 'pending' };
    }
    if (state.value === 'complete') {
      const outcome = ownData(job, 'outcome');
      if (!outcome.ok || !isRecord(outcome.value)) return { ok: false, reason: 'malformed-response' };
      const ok = ownData(outcome.value, 'ok');
      if (!ok.ok || typeof ok.value !== 'boolean') return { ok: false, reason: 'malformed-response' };
      if (ok.value === false) {
        const code = ownData(outcome.value, 'code');
        if (!code.ok || !nonBlank(code.value)) return { ok: false, reason: 'malformed-response' };
        this.liveJobs.delete(jobId);
        return { ok: true, state: 'refused', outcome: code.value };
      }
      const result = ownData(outcome.value, 'result');
      if (!result.ok || !isRecord(result.value)) return { ok: false, reason: 'malformed-response' };
      const dispatchOutcome = ownData(result.value, 'outcome');
      if (!dispatchOutcome.ok || typeof dispatchOutcome.value !== 'string') {
        return { ok: false, reason: 'malformed-response' };
      }
      this.liveJobs.delete(jobId);
      if (dispatchOutcome.value === 'started') return { ok: true, state: 'completed', outcome: 'started' };
      if (dispatchOutcome.value === 'refused') return { ok: true, state: 'refused', outcome: 'refused' };
      return { ok: true, state: 'unknown', outcome: dispatchOutcome.value };
    }
    if (state.value === 'absent') {
      this.liveJobs.delete(jobId);
      return { ok: false, reason: 'not-found' };
    }
    return { ok: true, state: 'unknown', outcome: 'unrecognized-status' };
  }

  /** Cancel one job through the operate scope. */
  async cancel(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullCancelResult> {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
      return { ok: false, reason: 'invalid-input' };
    }
    const response = await this.request(
      'POST',
      `/v1/runner-jobs/${encodeURIComponent(jobId)}/cancel`,
      'operate',
      undefined,
      options,
    );
    if (!response.ok) {
      if (response.status === 404) {
        this.liveJobs.delete(jobId);
        return { ok: true, outcome: 'not-live' };
      }
      if (response.status === 409) return { ok: true, outcome: 'conflict' };
      return { ok: false, reason: response.reason };
    }
    if (response.status === 200) {
      // HTTP 200 alone confirms nothing: the answer must be the routes' own `cancel-queued` for this job.
      const answered = successfulRunnerJobResult(response.body);
      const answeredJobId = answered === null ? { ok: false } : ownData(answered, 'jobId');
      const answeredStatus = answered === null ? { ok: false } : ownData(answered, 'status');
      if (
        !answeredJobId.ok ||
        answeredJobId.value !== jobId ||
        !answeredStatus.ok ||
        answeredStatus.value !== 'cancel-queued'
      ) {
        return { ok: false, reason: 'malformed-response' };
      }
      this.liveJobs.delete(jobId);
      return { ok: true, outcome: 'cancelled' };
    }
    if (response.status === 404) return { ok: true, outcome: 'not-live' };
    if (response.status === 409) return { ok: true, outcome: 'conflict' };
    return { ok: false, reason: 'request-failed' };
  }

  /** List runner heartbeat ages through the read scope. */
  async runners(options?: ShadowPullCallOptions): Promise<ShadowPullRunnersResult> {
    const response = await this.request('GET', '/v1/runners', 'read', undefined, options);
    if (!response.ok) return { ok: false, reason: response.reason };
    const envelope = routeEnvelopeResult(response.body);
    if (envelope === null) return { ok: false, reason: 'malformed-response' };
    const list = envelope.result;
    let listIsArray = false;
    try {
      listIsArray = Array.isArray(list);
    } catch {
      return { ok: false, reason: 'malformed-response' };
    }
    if (!listIsArray || types.isProxy(list)) return { ok: false, reason: 'malformed-response' };
    const array = list as readonly unknown[];
    const length = ownData(array, 'length');
    if (!length.ok || typeof length.value !== 'number' || !Number.isSafeInteger(length.value) || length.value < 0) {
      return { ok: false, reason: 'malformed-response' };
    }
    const runners: ShadowPullRunner[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length.value; index += 1) {
      const slot = ownData(array, String(index));
      if (!slot.ok || !isRecord(slot.value)) return { ok: false, reason: 'malformed-response' };
      const runnerId = ownData(slot.value, 'runnerId');
      const ageMs = ownData(slot.value, 'ageMs');
      if (
        !runnerId.ok ||
        typeof runnerId.value !== 'string' ||
        !RUNNER_ID_PATTERN.test(runnerId.value) ||
        !ageMs.ok ||
        typeof ageMs.value !== 'number' ||
        !Number.isFinite(ageMs.value) ||
        ageMs.value < 0 ||
        seen.has(runnerId.value)
      ) {
        return { ok: false, reason: 'malformed-response' };
      }
      seen.add(runnerId.value);
      runners.push({ runnerId: runnerId.value, ageMs: ageMs.value });
    }
    return { ok: true, runners };
  }

  /** Decide whether one pending entry may be submitted. */
  async check(request: ShadowAdmissionRequest, options?: ShadowPullCallOptions): Promise<ShadowAdmissionResult> {
    if (!isRecord(request)) return { outcome: 'refused', reasonCode: 'unavailable' };
    const attemptId = ownData(request, 'attemptId');
    const runnerId = ownData(request, 'runnerId');
    const sshSessionId = ownData(request, 'sshSessionId');
    if (!attemptId.ok || !nonBlank(attemptId.value) || !runnerId.ok || !nonBlank(runnerId.value) || !sshSessionId.ok || !nonBlank(sshSessionId.value)) {
      return { outcome: 'refused', reasonCode: 'unavailable' };
    }
    let registry: Awaited<ReturnType<typeof readRunnerRegistryFile>>;
    try {
      registry = await readRunnerRegistryFile(this.registryPath);
    } catch {
      return { outcome: 'refused', reasonCode: 'unavailable' };
    }
    if (!registry.ok) return { outcome: 'refused', reasonCode: 'unavailable' };
    const entry = registry.registry.runners.find((candidate) => candidate.runnerId === runnerId.value);
    if (entry === undefined) return { outcome: 'refused', reasonCode: 'runner-not-enrolled' };

    const listed = await this.runners(options);
    if (!listed.ok) return { outcome: 'refused', reasonCode: 'unavailable' };
    if (this.fileMode === undefined) return { outcome: 'refused', reasonCode: 'unavailable' };
    let nowMs: number;
    try {
      nowMs = this.nowMs();
    } catch {
      return { outcome: 'refused', reasonCode: 'unavailable' };
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return { outcome: 'refused', reasonCode: 'unavailable' };
    const ages = new Map(listed.runners.map((runner) => [runner.runnerId, runner.ageMs] as const));
    let lines: Awaited<ReturnType<typeof checkRunnerEntry>>;
    try {
      lines = await checkRunnerEntry(
        entry,
        {
          fileMode: this.fileMode,
          runnerHeartbeatMs: async (id) => {
            const age = ages.get(id);
            return age === undefined ? undefined : nowMs - age;
          },
        },
        { nowMs: () => nowMs, timeoutMs: remainingTimeout(options, this.timeoutMs) },
      );
    } catch {
      return { outcome: 'refused', reasonCode: 'unavailable' };
    }
    const doctor = classifyDoctorLines(lines);
    if (doctor !== null) return { outcome: 'refused', reasonCode: doctor };

    let durableBusy = false;
    if (this.hasUnfinishedJob !== undefined) {
      try {
        durableBusy = await this.hasUnfinishedJob(runnerId.value);
      } catch {
        return { outcome: 'refused', reasonCode: 'unavailable' };
      }
      if (typeof durableBusy !== 'boolean') return { outcome: 'refused', reasonCode: 'unavailable' };
    }
    const liveBusy = [...this.liveJobs.values()].some((id) => id === runnerId.value);
    if (liveBusy || durableBusy) return { outcome: 'refused', reasonCode: 'runner-busy' };
    return { outcome: 'admitted', reasonCode: null };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    scope: 'operate' | 'read',
    body: unknown,
    options: ShadowPullCallOptions | undefined,
  ): Promise<HttpResult> {
    const tokenFile = scope === 'operate' ? this.operateTokenFile : this.readTokenFile;
    const token = readShadowPullToken(tokenFile);
    if (token === null) return { ok: false, reason: 'token-unavailable' };
    if (this.baseUrl === null) return { ok: false, reason: 'request-failed' };
    const fetchImpl = this.fetchImpl ?? (globalThis.fetch as unknown as ShadowPullFetch | undefined);
    if (typeof fetchImpl !== 'function') return { ok: false, reason: 'request-failed' };

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let externalAbort: (() => void) | undefined;
    if (options?.signal !== undefined) {
      if (options.signal.aborted) return { ok: false, reason: 'timeout' };
      externalAbort = () => controller.abort();
      options.signal.addEventListener('abort', externalAbort, { once: true });
    }
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(TIMED_OUT);
      }, remainingTimeout(options, this.timeoutMs));
    });
    timeout.catch(() => undefined);
    try {
      let response: Response;
      try {
        response = await Promise.race([
          fetchImpl(`${this.baseUrl}${path}`, {
            method,
            headers: {
              accept: 'application/json',
              authorization: `Bearer ${token}`,
              ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: controller.signal,
            redirect: 'error',
          }),
          timeout,
        ]);
      } catch (error) {
        if (error === TIMED_OUT || controller.signal.aborted) return { ok: false, reason: 'timeout' };
        return { ok: false, reason: 'request-failed' };
      }
      let status: number;
      try {
        status = response.status;
      } catch {
        return { ok: false, reason: 'request-failed' };
      }
      if (!Number.isInteger(status) || status < 200 || status > 299) {
        // A refusal body is never read; its stream is released so the connection is not held open.
        discardBody(response);
        return { ok: false, reason: 'request-failed', status };
      }
      let decoded: Awaited<ReturnType<typeof decodeJson>>;
      try {
        decoded = await Promise.race([decodeJson(response, controller.signal), timeout]);
      } catch (error) {
        if (error === TIMED_OUT || controller.signal.aborted) return { ok: false, reason: 'timeout' };
        return { ok: false, reason: 'request-failed' };
      }
      if (!decoded.ok) return { ok: false, reason: 'malformed-response', status };
      return { ok: true, status, body: decoded.value };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (options?.signal !== undefined && externalAbort !== undefined) {
        options.signal.removeEventListener('abort', externalAbort);
      }
    }
  }
}

function remainingTimeout(options: ShadowPullCallOptions | undefined, fallback: number): number {
  if (options?.timeoutMs === undefined) return fallback;
  return clampTimeout(options.timeoutMs);
}

/** Classifies the three doctor lines in their fixed order; null means all pass. */
function classifyDoctorLines(
  lines: readonly { readonly check?: unknown; readonly status?: unknown }[],
): 'doctor-not-ok' | 'liveness-stale' | null {
  if (lines.length !== 3) return 'doctor-not-ok';
  const checks = ['lease-scope', 'heartbeat-age', 'credential-mode'];
  const statuses: string[] = [];
  for (let index = 0; index < checks.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.check !== checks[index] || typeof line.status !== 'string') {
      return 'doctor-not-ok';
    }
    statuses.push(line.status);
  }
  if (statuses.every((status) => status === 'PASS')) return null;
  if (statuses[0] === 'PASS' && statuses[1] === 'FAIL' && statuses[2] === 'PASS') return 'liveness-stale';
  return 'doctor-not-ok';
}
