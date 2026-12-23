/**
 * The shadow pull client: submits one recorded shadow job to the API's runner
 * job routes, reads its status, cancels it, lists the runners and decides
 * admission. Every call is bounded in time and in response size, reads its
 * scope's token from that scope's own file at call time, and answers with fixed
 * codes only: no token, URL, path or error text ever leaves this module.
 */

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { types } from 'node:util';

import { readRunnerRegistryFile } from '@fleet/onboarding';
import { snapshotPlainData } from '@fleet/shared';
import type {
  PullStartAdmission,
  PullStartClientPort,
  PullStartJob,
  PullStartRead,
  PullStartSubmission,
  ShadowAdmissionPort,
  ShadowAdmissionReasonCode,
  ShadowAdmissionRequest,
  ShadowAdmissionResult,
  ShadowJobProducerPort,
  ShadowJobSubmitResult,
  ShadowPendingEntry,
} from '@fleet/work-execution';

import { normalizeWakeBaseUrl } from './conductor-wake.js';
import { parseRunnerHeartbeatEnvelope, type RunnerHeartbeat } from './runner-heartbeats.js';

/** The longest any one HTTP call may take; a caller may ask for less, never more. */
export const SHADOW_PULL_CALL_TIMEOUT_MS = 2_000;
export const SHADOW_PULL_MAX_RESPONSE_BYTES = 262_144;
const MAX_TOKEN_FILE_BYTES = 4_096;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
/** The job id grammar of the runner job routes. */
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A runner's reason or code is recorded only when it is a short fixed code; free text never is. */
const REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export type ShadowPullFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ShadowPullCallOptions {
  readonly timeoutMs?: number;
}

export type ShadowPullFailure =
  | 'invalid-input'
  | 'token-unavailable'
  | 'request-failed'
  | 'timeout'
  | 'malformed-response';

export type ShadowPullStatusResult =
  | {
      readonly ok: true;
      readonly state: 'pending' | 'completed' | 'refused' | 'unknown';
      readonly outcome: string;
      readonly reason: string;
    }
  | { readonly ok: false; readonly reason: ShadowPullFailure | 'not-found' | 'unauthorized' };

export type ShadowPullCancelResult =
  | { readonly ok: true; readonly outcome: 'cancelled' | 'not-live' | 'conflict' }
  | { readonly ok: false; readonly reason: ShadowPullFailure };

export type ShadowPullRunnersResult =
  | { readonly ok: true; readonly runners: readonly RunnerHeartbeat[] }
  | { readonly ok: false; readonly reason: ShadowPullFailure };

export interface ShadowPullConfig {
  /** The owner-placed runner registry file. */
  readonly registryPath: string;
  /** Null when `FLEET_API_URL` is missing or refused; every call then fails closed. */
  readonly baseUrl: string | null;
  readonly operateTokenFile: string;
  readonly readTokenFile: string;
}

export interface ShadowPullClientOptions extends ShadowPullConfig {
  /** Whether the ledger holds a submitted shadow job of the runner without a result. */
  readonly hasUnfinishedJob: (runnerId: string) => Promise<boolean>;
  readonly fetchImpl?: ShadowPullFetch;
}

/** Null when `FLEET_SHADOW_PULL_RUNNERS` is unset or blank: the shadow is off. */
export function resolveShadowPullConfig(env: Readonly<Record<string, string | undefined>>): ShadowPullConfig | null {
  const registryPath = env.FLEET_SHADOW_PULL_RUNNERS;
  if (registryPath === undefined || registryPath.trim() === '') return null;
  return {
    registryPath,
    baseUrl: normalizeWakeBaseUrl(env.FLEET_API_URL),
    operateTokenFile: env.FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE ?? '',
    readTokenFile: env.FLEET_SHADOW_PULL_READ_TOKEN_FILE ?? '',
  };
}

/**
 * The first line of an absolute, regular 0600 file of at most 4096 bytes. The
 * path must be the canonical one, with no link or `..` in any component. The
 * file is opened without following a link, and its type, mode and content are
 * read from that one descriptor. Every failure is null.
 */
export function readShadowPullToken(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath.startsWith('/')) return null;
  let descriptor: number | undefined;
  try {
    if (realpathSync(filePath) !== filePath) return null;
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600 || stats.size > MAX_TOKEN_FILE_BYTES) return null;
    const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    const token = buffer.toString('utf8', 0, length).split(/\r?\n/, 1)[0]?.trim() ?? '';
    return TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

type Fields = Readonly<Record<string, unknown>>;

/** A plain copy of an untrusted record, read without running a getter or a proxy trap; null for anything else. */
function fieldsOf(value: unknown): Fields | null {
  const snapshot = snapshotPlainData(value, types.isProxy);
  if (!snapshot.ok) return null;
  const copy = snapshot.value;
  return typeof copy === 'object' && copy !== null && !Array.isArray(copy) ? (copy as Fields) : null;
}

/** The routes take the brief as a path inside the worktree; the ledger holds the absolute path of the real start. */
function briefRefInWorktree(worktree: string, briefRef: string): string {
  return briefRef.startsWith(`${worktree}/`) ? briefRef.slice(worktree.length + 1) : briefRef;
}

function submitBody(job: unknown): (Fields & { readonly jobId: string }) | null {
  const entry = fieldsOf(job);
  const seat = fieldsOf(entry?.seat);
  if (entry === null || seat === null) return null;
  const { repository, worktree, briefRef, attemptId, jobId, leaseId, epoch, timeoutSeconds, baseCommit } = entry;
  if (typeof jobId !== 'string' || typeof worktree !== 'string' || typeof briefRef !== 'string') return null;
  if (typeof seat.model !== 'string') return null;
  return {
    repository,
    worktree,
    briefRef: briefRefInWorktree(worktree, briefRef),
    attemptId,
    jobId,
    leaseId,
    epoch,
    seat: {
      model: seat.model,
      ...(typeof seat.agent === 'string' ? { agent: seat.agent } : {}),
      ...(typeof seat.variant === 'string' ? { variant: seat.variant } : {}),
    },
    timeoutSeconds,
    baseCommit,
  };
}

/** Whether the record has these keys, given in order, and no others. */
function hasExactly(fields: Fields | null, keys: readonly string[]): fields is Fields {
  return fields !== null && Object.keys(fields).sort((a, b) => (a < b ? -1 : 1)).join() === keys.join();
}

/** The fields of the answer to a submit or a cancel, and of the answer to a read. */
const WRITE_KEYS = ['jobId', 'status'] as const;
const READ_KEYS = ['jobId', 'outcome', 'state'] as const;

/** The job record in a route's `{ operationId, code: 'OK', result }` answer, only when it is about `jobId` and has exactly these fields. */
function jobRecordOf(body: unknown, jobId: string, keys: readonly string[]): Fields | null {
  const envelope = fieldsOf(body);
  if (envelope === null || envelope.code !== 'OK' || typeof envelope.operationId !== 'string') return null;
  const record = fieldsOf(envelope.result);
  return hasExactly(record, keys) && record.jobId === jobId ? record : null;
}

function reasonCode(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  return typeof value === 'string' && REASON_CODE_PATTERN.test(value) ? value : 'other';
}

/** One own field of a value that `JSON.parse` returned, as it is: no copy, so no size limit but that of the whole answer. */
function parsedField(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Fields)[key] : undefined;
}

/**
 * The alarm of a shadow job that says it started, or null. It is read before the bounded copy and before any check of
 * the form, so that neither an oversized field nor a wrong one can hide it.
 */
function startedStatus(body: unknown, jobId: string): ShadowPullStatusResult | null {
  const record = parsedField(body, 'result');
  if (parsedField(body, 'code') !== 'OK' || parsedField(record, 'jobId') !== jobId || parsedField(record, 'state') !== 'complete') return null;
  const result = parsedField(parsedField(record, 'outcome'), 'result');
  if (parsedField(result, 'outcome') !== 'started') return null;
  return { ok: true, state: 'completed', outcome: 'started', reason: reasonCode(parsedField(result, 'reason')) };
}

/** The outcome of a complete job that does not say it started: exactly `{ ok: true, result }` of the dispatch verb, or `{ ok: false, code }`. */
function completedStatus(value: unknown): ShadowPullStatusResult {
  const payload = fieldsOf(value);
  const result = fieldsOf(payload?.result);
  if (hasExactly(payload, ['code', 'ok']) && payload.ok === false && typeof payload.code === 'string') {
    return { ok: true, state: 'refused', outcome: 'job-failed', reason: reasonCode(payload.code) };
  }
  // The answer counts only when it is complete and names no session: otherwise it does not show that nothing was launched.
  const complete = hasExactly(payload, ['ok', 'result']) && payload.ok === true && hasExactly(result, ['outcome', 'reason', 'sessionId']);
  if (!complete || result.sessionId !== null || (result.reason !== null && typeof result.reason !== 'string')) {
    return { ok: false, reason: 'malformed-response' };
  }
  switch (result.outcome) {
    case 'refused':
      return { ok: true, state: 'refused', outcome: 'refused', reason: reasonCode(result.reason) };
    case 'blocked':
    case 'runner-unavailable':
    case 'unknown':
      return { ok: true, state: 'unknown', outcome: result.outcome, reason: reasonCode(result.reason) };
    default:
      return { ok: false, reason: 'malformed-response' };
  }
}

type HttpResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: ShadowPullFailure; readonly status?: number };

/** The body as JSON, read up to the byte limit; the stream is cancelled past it. Throws on anything else. */
async function readJson(response: Response): Promise<unknown> {
  if (response.body === null) throw new TypeError('empty');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > SHADOW_PULL_MAX_RESPONSE_BYTES) throw new RangeError('too large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

function callTimeout(options: ShadowPullCallOptions | undefined): number {
  const asked = options?.timeoutMs;
  return typeof asked === 'number' && asked >= 1 ? Math.min(asked, SHADOW_PULL_CALL_TIMEOUT_MS) : SHADOW_PULL_CALL_TIMEOUT_MS;
}

function refusedAdmission(reasonCode: ShadowAdmissionReasonCode): ShadowAdmissionResult {
  return { outcome: 'refused', reasonCode };
}

/** The statuses the submit route answers with only when nothing was queued. A 409 may be about this very job. */
const NOT_QUEUED: ReadonlySet<number | undefined> = new Set([400, 401, 403, 404, 413, 415, 429]);
const START_OUTCOMES = ['started', 'refused', 'blocked', 'runner-unavailable', 'unknown'] as const;

/** A session id as the dispatch verb allows it: 1 to 128 characters, none of them a control character, the last one included (`$` without the `m` flag is the end of the text). */
// eslint-disable-next-line no-control-regex
const SESSION_ID_PATTERN = /^[^\u0000-\u001f\u007f]{1,128}$/;

/** The captured end of a start job: `{ ok: true, result }` of the dispatch verb, or `{ ok: false, code }`. */
function endedStart(value: unknown): PullStartRead {
  const payload = fieldsOf(value);
  if (hasExactly(payload, ['code', 'ok']) && payload.ok === false && typeof payload.code === 'string') return { state: 'failed', code: reasonCode(payload.code) };
  const result = hasExactly(payload, ['ok', 'result']) && payload.ok === true ? fieldsOf(payload.result) : null;
  const malformed: PullStartRead = { state: 'unreadable', reason: 'malformed-response' };
  if (!hasExactly(result, ['outcome', 'reason', 'sessionId'])) return malformed;
  const { sessionId, reason } = result;
  const outcome = START_OUTCOMES.find((known) => known === result.outcome);
  if (outcome === undefined || (reason !== null && typeof reason !== 'string')) return malformed;
  if (sessionId !== null && (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId))) return malformed;
  // Only a started lane has a session. An answer that says otherwise says nothing about whether one runs.
  if ((outcome === 'started') !== (sessionId !== null)) return malformed;
  return { state: 'ended', outcome, sessionId, reason: reason === null ? null : reasonCode(reason) };
}

/** The client of real starts, or null when a setting is missing or a token file cannot be used: the lane then starts over ssh. */
export function createPullStartClient(env: Readonly<Record<string, string | undefined>>): PullStartClientPort | null {
  const config = resolveShadowPullConfig(env);
  if (config === null || config.baseUrl === null) return null;
  if ([config.operateTokenFile, config.readTokenFile].some((file) => readShadowPullToken(file) === null)) return null;
  return new ShadowPullClient({ ...config, hasUnfinishedJob: async () => false });
}

export class ShadowPullClient implements ShadowJobProducerPort, ShadowAdmissionPort, PullStartClientPort {
  constructor(private readonly options: ShadowPullClientOptions) {}

  /** `unknown` whenever the server may hold the job without having said so. Never retried here. */
  async submit(job: ShadowPendingEntry, options?: ShadowPullCallOptions): Promise<ShadowJobSubmitResult> {
    const body = submitBody(job);
    if (body === null) return { outcome: 'refused', reason: 'invalid-request' };
    const answer = await this.request('POST', '/v1/runner-jobs', 'operate', options, body);
    if (answer.ok) {
      return jobRecordOf(answer.body, body.jobId, WRITE_KEYS)?.status === 'queued'
        ? { outcome: 'submitted', jobId: body.jobId }
        : { outcome: 'unknown', reason: 'submit-unconfirmed' };
    }
    if (answer.reason === 'token-unavailable') return { outcome: 'refused', reason: 'unavailable' };
    const status = answer.status ?? 0;
    if (status === 400) return { outcome: 'refused', reason: 'invalid-request' };
    if (status === 404) return { outcome: 'refused', reason: 'not-admitted' };
    // Any other 4xx was refused before the job was queued; a 5xx may come from a proxy after it was.
    return status >= 400 && status < 500
      ? { outcome: 'refused', reason: 'unavailable' }
      : { outcome: 'unknown', reason: 'submit-unconfirmed' };
  }

  async status(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullStatusResult> {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) return { ok: false, reason: 'invalid-input' };
    const answer = await this.request('GET', `/v1/runner-jobs/${encodeURIComponent(jobId)}`, 'read', options);
    if (!answer.ok) {
      if (answer.status === 404) return { ok: false, reason: 'not-found' };
      return { ok: false, reason: answer.status === 401 ? 'unauthorized' : answer.reason };
    }
    const started = startedStatus(answer.body, jobId);
    if (started !== null) return started;
    const record = jobRecordOf(answer.body, jobId, READ_KEYS);
    if (record === null || typeof record.state !== 'string') return { ok: false, reason: 'malformed-response' };
    switch (record.state) {
      case 'pending':
        return { ok: true, state: 'pending', outcome: 'pending', reason: 'none' };
      case 'complete':
        return completedStatus(record.outcome);
      case 'too-large':
        return { ok: true, state: 'unknown', outcome: 'too-large', reason: 'none' };
      default:
        return { ok: true, state: 'unknown', outcome: 'unrecognized-status', reason: 'none' };
    }
  }

  async cancel(jobId: string, options?: ShadowPullCallOptions): Promise<ShadowPullCancelResult> {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) return { ok: false, reason: 'invalid-input' };
    const answer = await this.request('POST', `/v1/runner-jobs/${encodeURIComponent(jobId)}/cancel`, 'operate', options);
    if (answer.ok) {
      return jobRecordOf(answer.body, jobId, WRITE_KEYS)?.status === 'cancel-queued'
        ? { ok: true, outcome: 'cancelled' }
        : { ok: false, reason: 'malformed-response' };
    }
    if (answer.status === 404) return { ok: true, outcome: 'not-live' };
    if (answer.status === 409) return { ok: true, outcome: 'conflict' };
    return { ok: false, reason: answer.reason };
  }

  /** The age of each runner's last authenticated pull. */
  async runners(options?: ShadowPullCallOptions): Promise<ShadowPullRunnersResult> {
    const answer = await this.request('GET', '/v1/runners', 'read', options);
    if (!answer.ok) return { ok: false, reason: answer.reason };
    const parsed = parseRunnerHeartbeatEnvelope(answer.body);
    return parsed.ok ? { ok: true, runners: parsed.heartbeats } : { ok: false, reason: 'malformed-response' };
  }

  /** Enrolled and healthy; a start waits its turn, so a busy runner is not a reason to refuse. */
  async admitStart(runnerId: string): Promise<PullStartAdmission> {
    const refusal = await this.unfitness(runnerId).catch(() => 'unavailable');
    return refusal === null ? { admitted: true } : { admitted: false, reason: refusal };
  }

  async submitStart(job: PullStartJob): Promise<PullStartSubmission> {
    const body = submitBody(job);
    if (body === null) return { outcome: 'refused', reason: 'pull-invalid-request' };
    const answer = await this.request('POST', '/v1/runner-jobs', 'operate', undefined, body);
    if (answer.ok) {
      return jobRecordOf(answer.body, body.jobId, WRITE_KEYS)?.status === 'queued'
        ? { outcome: 'submitted' }
        : { outcome: 'unknown', reason: 'pull-submit-unconfirmed' };
    }
    if (answer.reason === 'token-unavailable') return { outcome: 'refused', reason: 'pull-token-unavailable' };
    return NOT_QUEUED.has(answer.status)
      ? { outcome: 'refused', reason: `pull-submit-${String(answer.status)}` }
      : { outcome: 'unknown', reason: 'pull-submit-unconfirmed' };
  }

  async readStart(jobId: string): Promise<PullStartRead> {
    const answer = await this.request('GET', `/v1/runner-jobs/${encodeURIComponent(jobId)}`, 'read', undefined);
    if (!answer.ok) return { state: 'unreadable', reason: answer.status === 404 ? 'not-found' : answer.reason };
    const record = jobRecordOf(answer.body, jobId, READ_KEYS);
    if (record?.state === 'pending') return { state: 'pending' };
    return record?.state === 'complete' ? endedStart(record.outcome) : { state: 'unreadable', reason: 'malformed-response' };
  }

  async cancelStart(jobId: string): Promise<void> {
    await this.cancel(jobId);
  }

  /** Why the runner cannot take a job now, or null when it is enrolled and healthy. */
  private async unfitness(runnerId: string, options?: ShadowPullCallOptions): Promise<ShadowAdmissionReasonCode | null> {
    const registry = await readRunnerRegistryFile(this.options.registryPath);
    if (!registry.ok) return 'unavailable';
    const entry = registry.registry.runners.find((candidate) => candidate.runnerId === runnerId);
    if (entry === undefined) return 'runner-not-enrolled';
    const listed = await this.runners(options);
    if (!listed.ok) return 'unavailable';
    const age = listed.runners.find((runner) => runner.runnerId === runnerId)?.ageMs;
    if (age === undefined) return 'doctor-not-ok';
    return age <= entry.maxHeartbeatAgeMs ? null : 'liveness-stale';
  }

  /**
   * Enrolled, then healthy, then idle; anything that cannot be told is `unavailable`, never admitted. Healthy means a
   * recent pull: only an authenticated pull counts, and the agent checks its own credential file before each one, so
   * nothing is asked of the runner's host here.
   */
  async check(request: ShadowAdmissionRequest, options?: ShadowPullCallOptions): Promise<ShadowAdmissionResult> {
    try {
      const runnerId = fieldsOf(request)?.runnerId;
      if (typeof runnerId !== 'string') return refusedAdmission('unavailable');
      const refusal = await this.unfitness(runnerId, options);
      if (refusal !== null) return refusedAdmission(refusal);
      const busy = await this.options.hasUnfinishedJob(runnerId);
      return busy === false ? { outcome: 'admitted', reasonCode: null } : refusedAdmission('runner-busy');
    } catch {
      return refusedAdmission('unavailable');
    }
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    scope: 'operate' | 'read',
    options: ShadowPullCallOptions | undefined,
    body?: Fields,
  ): Promise<HttpResult> {
    const token = readShadowPullToken(scope === 'operate' ? this.options.operateTokenFile : this.options.readTokenFile);
    if (token === null) return { ok: false, reason: 'token-unavailable' };
    if (this.options.baseUrl === null) return { ok: false, reason: 'request-failed' };
    const controller = new AbortController();
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        // The API refuses a write without this type, a write without a body included.
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
      redirect: 'error',
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<HttpResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), callTimeout(options));
    });
    try {
      return await Promise.race([this.send(`${this.options.baseUrl}${path}`, init), expired]);
    } finally {
      clearTimeout(timer);
      // Ends a call that is still open and releases a body that was not read.
      controller.abort();
    }
  }

  private async send(url: string, init: RequestInit): Promise<HttpResult> {
    let response: Response;
    let status: number;
    try {
      response = await (this.options.fetchImpl ?? globalThis.fetch)(url, init);
      status = response.status;
    } catch {
      return { ok: false, reason: 'request-failed' };
    }
    if (status < 200 || status > 299) return { ok: false, reason: 'request-failed', status };
    try {
      return { ok: true, body: await readJson(response) };
    } catch {
      return { ok: false, reason: 'malformed-response', status };
    }
  }
}
