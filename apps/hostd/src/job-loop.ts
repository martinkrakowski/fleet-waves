import {
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_ARTIFACT_NAME_LENGTH,
  MAX_LOG_CHUNK_BYTES,
  MAX_TTL_MS,
  encodeArtifactFrame,
  encodeLeaseRenewFrame,
  encodeLogChunkFrame,
  lookupVerb,
  type CancelFrame,
  type HostdErrorCode,
  type JobFrame,
  type JobProtocolFrame,
  type LeaseGrantFrame,
  type LogStream,
} from '@fleet/hostd-protocol';
import { argsDigest, type AuditEntry, type AuditLog } from './audit-log.js';
import type { ProcessGroup } from './process-group.js';
import type { VerbHandler, VerbHandlerOutcome } from './session.js';
import { isArtifactName, splitStream } from './stream-chunker.js';
import type { HostdTransport } from './transport.js';

export type JobEndCode =
  | 'ok'
  | HostdErrorCode
  | 'cancelled'
  | 'lease-stale'
  | 'lease-lost'
  | 'refused-verb'
  | 'audit-failed'
  | 'transport-failed';

export interface JobEnd {
  readonly jobId: string;
  readonly epoch: number;
  readonly end: JobEndCode;
  /** Present and true when log bytes were dropped (a cap, a full transport queue, or a non-byte input). */
  readonly logTruncated?: true;
}

export interface JobContext {
  readonly signal: AbortSignal;
  readonly group: ProcessGroup;
  /**
   * Best effort diagnostics. Bytes past `MAX_LOG_CALL_BYTES` in one call, or past
   * `MAX_LOG_BYTES_PER_JOB` for the lease, are dropped and the lease is marked log-truncated; this
   * never degrades the job.
   */
  log(stream: LogStream, bytes: Uint8Array): void;
  /**
   * Sends one whole named artifact (`final` on its last frame). Returns false, sends nothing and
   * degrades the lease, so an otherwise ok job ends `internal`, when the name is invalid or reserved
   * (`outcome.json`) or already sent, the count or byte caps are exceeded, `bytes` is not a
   * `Uint8Array`, or the lease is closing. A transport failure while sending ends the lease
   * `transport-failed` and also returns false.
   */
  artifact(name: string, bytes: Uint8Array): boolean;
}

export type JobExecutor = (
  job: { readonly verb: string; readonly args: unknown },
  ctx: JobContext,
) => Promise<VerbHandlerOutcome>;

export interface JobLoopOptions {
  readonly transport: HostdTransport;
  readonly executor: JobExecutor;
  readonly registered: ReadonlySet<string>;
  readonly audit: AuditLog;
  readonly group: ProcessGroup;
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly maxJobs: number;
  /** How long a killed executor may take to settle before the job ends anyway. */
  readonly killGraceMs?: number;
  /** Write-class verbs this loop may run. Only `lane.dispatch` is ever honoured here; absent means none. */
  readonly admittedWriteVerbs?: ReadonlySet<string>;
}

const DEFAULT_KILL_GRACE_MS = 1_000;
const OUTCOME_ARTIFACT = 'outcome.json';
/** One `ctx.log` call forwards at most 8 chunks; the transport, not the loop, decides how many it will queue (see `MIN_TRANSPORT_QUEUE`). */
export const MAX_LOG_CALL_BYTES = 8 * MAX_LOG_CHUNK_BYTES;
export const MAX_LOG_BYTES_PER_JOB = 16 * MAX_LOG_CHUNK_BYTES;
export const MAX_ARTIFACT_BYTES = 8 * MAX_ARTIFACT_CHUNK_BYTES;
export const MAX_ARTIFACT_BYTES_PER_JOB = 16 * MAX_ARTIFACT_CHUNK_BYTES;
export const MAX_ARTIFACTS_PER_JOB = 8;
/**
 * The smallest transport queue the loop is sized for: the log frames one call may leave queued (8), every
 * artifact frame a job may send (`MAX_ARTIFACT_BYTES_PER_JOB`, 16), the outcome artifact and one lease
 * renewal: 26. The transport must refuse `log.chunk` frames once its occupancy reaches `maxQueued - 2`, so the
 * outcome and a renewal always fit; the loop then drops the log chunk (see `JobEnd.logTruncated`). An artifact
 * is refused (the lease is degraded, never `transport-failed`) when `transport.headroom()` is below its frames
 * plus 2. Wiring must assert `maxQueued >= MIN_TRANSPORT_QUEUE`; below it a job's frames can still meet a full
 * queue and end the lease `transport-failed`.
 */
export const MIN_TRANSPORT_QUEUE =
  MAX_LOG_CALL_BYTES / MAX_LOG_CHUNK_BYTES + MAX_ARTIFACT_BYTES_PER_JOB / MAX_ARTIFACT_CHUNK_BYTES + 2;

type Step =
  | { readonly ok: false }
  | { readonly ok: true; readonly done: true }
  | { readonly ok: true; readonly done: false; readonly value: Record<string, unknown> };

interface Lease {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  token: string;
  expiresAt: number;
  ttlMs: number;
  started: boolean;
  closed: boolean;
  degraded: boolean;
  reason: JobEndCode | undefined;
  /** What the executor produced, when it settled; read once when the job's single outcome artifact is sent. */
  produced: VerbHandlerOutcome | undefined;
  /** The end written to the result audit entry; once set, the reported end is this one. */
  sealed: JobEndCode | undefined;
  sendFailed: boolean;
  outcomeSent: boolean;
  readonly controller: AbortController;
  readonly woken: Promise<void>;
  readonly wake: () => void;
  readonly offsets: Record<LogStream, number>;
  logBytes: number;
  logTruncated: boolean;
  artifactBytes: number;
  readonly artifactNames: Set<string>;
  readonly timers: unknown[];
  done: Promise<void> | undefined;
}

const truncation = (lease: { readonly logTruncated: boolean }): { readonly logTruncated?: true } =>
  lease.logTruncated ? { logTruncated: true } : {};

function newLease(frame: LeaseGrantFrame): Lease {
  let wake: () => void = () => undefined;
  const woken = new Promise<void>((resolve) => {
    wake = resolve;
  });
  return {
    jobId: frame.jobId,
    leaseId: frame.leaseId,
    epoch: frame.epoch,
    token: frame.jobToken,
    expiresAt: frame.expiresAt,
    ttlMs: 0,
    started: false,
    closed: false,
    degraded: false,
    reason: undefined,
    produced: undefined,
    sealed: undefined,
    sendFailed: false,
    outcomeSent: false,
    controller: new AbortController(),
    woken,
    wake,
    offsets: { stdout: 0, stderr: 0 },
    logBytes: 0,
    logTruncated: false,
    artifactBytes: 0,
    artifactNames: new Set<string>(),
    timers: [],
    done: undefined,
  };
}

/** A grant is taken only when its expiry is after `at` and no more than `MAX_TTL_MS` ahead. */
function windowOk(expiresAt: number, at: number): boolean {
  return expiresAt > at && expiresAt - at <= MAX_TTL_MS;
}

function endOf(outcome: VerbHandlerOutcome, degraded: boolean): JobEndCode {
  if (!outcome.ok) return outcome.code;
  return degraded ? 'internal' : 'ok';
}

/** Wraps a handler map as an executor: a throw, a refusal or an unreadable result is never `ok`. */
export function handlerExecutor(handlers: ReadonlyMap<string, VerbHandler>): JobExecutor {
  return async (job) => {
    const handler = handlers.get(job.verb);
    const definition = lookupVerb(job.verb);
    if (handler === undefined || definition === undefined) return { ok: false, code: 'unknown-verb' };
    try {
      const produced = await handler.handle(job.args);
      if (!produced.ok) return { ok: false, code: produced.code };
      return definition.decodeResult(produced.result).ok ? produced : { ok: false, code: 'internal' };
    } catch {
      return { ok: false, code: 'internal' };
    }
  };
}

/**
 * Runs pulled jobs one lease at a time. Expiry values are milliseconds since the
 * Unix epoch, as `now()` reports them. Returns one entry per ended job once the
 * transport stops or `maxJobs` jobs have ended.
 */
export async function runJobLoop(options: JobLoopOptions): Promise<JobEnd[]> {
  const { transport, executor, registered, audit, group, now, setTimer, clearTimer, maxJobs } = options;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const admittedWriteVerbs = options.admittedWriteVerbs ?? new Set<string>();
  const ends: JobEnd[] = [];
  let held: Lease | undefined;
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const current = (): Lease | undefined => held;

  const record = (end: JobEnd): void => {
    ends.push(end);
    if (ends.length >= maxJobs || end.end === 'transport-failed') stop();
  };

  const clearTimers = (lease: Lease): void => {
    for (const handle of lease.timers.splice(0)) clearTimer(handle);
  };

  const release = (lease: Lease): void => {
    lease.closed = true;
    clearTimers(lease);
    if (held === lease) held = undefined;
  };

  const killGroup = (lease: Lease): void => {
    try {
      group.killAll();
    } catch {
      lease.degraded = true;
    }
  };

  const finish = (lease: Lease, reason: JobEndCode): void => {
    if (lease.reason !== undefined) return;
    lease.reason = reason;
    clearTimers(lease);
    killGroup(lease);
    lease.controller.abort();
    lease.wake();
    if (!lease.started) {
      // No job frame arrived, but the grant names the job: still report one typed outcome.
      if (reason !== 'transport-failed') sendOutcome(lease, reason);
      release(lease);
      record({ jobId: lease.jobId, epoch: lease.epoch, end: lease.sendFailed ? 'transport-failed' : reason, ...truncation(lease) });
    }
  };

  const emit = (lease: Lease, build: () => JobProtocolFrame): boolean => {
    try {
      transport.send({ ...build() });
      return true;
    } catch {
      lease.sendFailed = true;
      finish(lease, 'transport-failed');
      return false;
    }
  };

  const renew = (lease: Lease): void => {
    if (lease.reason !== undefined) return;
    emit(lease, () =>
      encodeLeaseRenewFrame({
        jobId: lease.jobId,
        leaseId: lease.leaseId,
        epoch: lease.epoch,
        jobToken: lease.token,
        requestedTtlMs: lease.ttlMs,
      }),
    );
  };

  /** Renews at half the granted time; the lease is lost at its expiry unless a renewal is accepted first. */
  const schedule = (lease: Lease, at: number): void => {
    clearTimers(lease);
    lease.ttlMs = Math.max(1, Math.floor(lease.expiresAt - at));
    lease.timers.push(setTimer(() => finish(lease, 'lease-lost'), lease.expiresAt - at));
    lease.timers.push(setTimer(() => renew(lease), Math.floor(lease.ttlMs / 2)));
  };

  const forwardLog = (lease: Lease, stream: LogStream, bytes: Uint8Array): void => {
    if (lease.closed || lease.reason !== undefined) return;
    if (!(bytes instanceof Uint8Array)) {
      lease.logTruncated = true;
      return;
    }
    const allowed = Math.min(bytes.byteLength, MAX_LOG_CALL_BYTES, MAX_LOG_BYTES_PER_JOB - lease.logBytes);
    if (allowed < bytes.byteLength) lease.logTruncated = true;
    if (allowed <= 0) return;
    for (const chunk of splitStream(bytes.subarray(0, allowed), lease.offsets[stream], MAX_LOG_CHUNK_BYTES, false)) {
      if (lease.closed || lease.reason !== undefined) return;
      try {
        transport.send({
          ...encodeLogChunkFrame({
            jobId: lease.jobId,
            leaseId: lease.leaseId,
            epoch: lease.epoch,
            stream,
            offset: chunk.offset,
            data: chunk.data,
          }),
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'queue-full') {
          // A full queue costs diagnostics, not the job: this chunk and the rest of the call are dropped,
          // the offset does not advance, and the end record says so.
          lease.logTruncated = true;
          return;
        }
        lease.sendFailed = true;
        finish(lease, 'transport-failed');
        return;
      }
      lease.offsets[stream] = chunk.offset + chunk.data.byteLength;
      lease.logBytes += chunk.data.byteLength;
    }
  };

  const sendArtifactBytes = (lease: Lease, name: string, bytes: Uint8Array): boolean => {
    for (const chunk of splitStream(bytes, 0, MAX_ARTIFACT_CHUNK_BYTES, true)) {
      const sent = emit(lease, () =>
        encodeArtifactFrame({
          jobId: lease.jobId,
          leaseId: lease.leaseId,
          epoch: lease.epoch,
          name,
          offset: chunk.offset,
          final: chunk.final,
          data: chunk.data,
        }),
      );
      if (!sent) return false;
    }
    return true;
  };

  /** The transport's free queue slots, or unbounded when it reports none (or reports nonsense). */
  const headroomOf = (): number => {
    try {
      const room = transport.headroom?.();
      return typeof room === 'number' && Number.isFinite(room) ? room : Number.POSITIVE_INFINITY;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };

  const sendArtifact = (lease: Lease, name: unknown, bytes: unknown): boolean => {
    const refuse = (): false => {
      lease.degraded = true;
      return false;
    };
    if (lease.closed || lease.reason !== undefined) return refuse();
    if (!isArtifactName(name, MAX_ARTIFACT_NAME_LENGTH) || name === OUTCOME_ARTIFACT || lease.artifactNames.has(name)) {
      return refuse();
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ARTIFACT_BYTES) return refuse();
    if (lease.artifactNames.size >= MAX_ARTIFACTS_PER_JOB) return refuse();
    if (lease.artifactBytes + bytes.byteLength > MAX_ARTIFACT_BYTES_PER_JOB) return refuse();
    const frames = Math.max(1, Math.ceil(bytes.byteLength / MAX_ARTIFACT_CHUNK_BYTES));
    if (headroomOf() < frames + 2) return refuse();
    lease.artifactNames.add(name);
    lease.artifactBytes += bytes.byteLength;
    return sendArtifactBytes(lease, name, bytes);
  };

  /** Sends the job's one `outcome.json`; a second call for the same lease sends nothing. */
  const sendOutcome = (lease: Lease, end: JobEndCode): void => {
    if (lease.outcomeSent) return;
    lease.outcomeSent = true;
    const outcome = lease.produced;
    const payload = end === 'ok' && outcome?.ok === true ? { ok: true, result: outcome.result } : { ok: false, code: end };
    sendArtifactBytes(lease, OUTCOME_ARTIFACT, new TextEncoder().encode(JSON.stringify(payload)));
  };

  const guarded = (lease: Lease): ProcessGroup => ({
    run: async (file, args, runOptions) => {
      if (lease.closed || lease.reason !== undefined) {
        lease.degraded = true;
        return { ok: false, exitCode: null, signal: null, timedOut: false, truncated: false };
      }
      const result = await group.run(file, args, runOptions);
      if (!result.ok) lease.degraded = true;
      return result;
    },
    killAll: () => group.killAll(),
  });

  const runJob = async (lease: Lease, frame: JobFrame): Promise<JobEndCode> => {
    const definition = lookupVerb(frame.verb);
    const digest = argsDigest(frame.args);
    const journal = async (suffix: 'intent' | 'result', outcome: string): Promise<boolean> => {
      const entry: AuditEntry = {
        id: `${frame.jobId}/${suffix}`,
        verb: frame.verb,
        epoch: frame.epoch,
        argsDigest: digest,
        outcome,
      };
      try {
        return (await audit.record(entry)).ok;
      } catch {
        return false;
      }
    };
    const concludeResult = async (end: JobEndCode): Promise<JobEndCode> => {
      lease.sealed = end;
      if (await journal('result', end)) return end;
      lease.sealed = 'audit-failed';
      return 'audit-failed';
    };

    if (definition === undefined || !registered.has(frame.verb)) return concludeResult('refused-verb');
    const admitted =
      definition.verbClass === 'read' || (frame.verb === 'lane.dispatch' && admittedWriteVerbs.has('lane.dispatch'));
    if (!admitted) return concludeResult('refused-verb');
    const args = definition.decodeArgs(frame.args);
    if (!args.ok) return concludeResult('invalid-args');
    if (!(await journal('intent', 'intent'))) {
      lease.sealed = 'audit-failed';
      return 'audit-failed';
    }
    if (lease.reason !== undefined) return concludeResult(lease.reason);

    const context: JobContext = {
      signal: lease.controller.signal,
      group: guarded(lease),
      log: (stream, bytes) => forwardLog(lease, stream, bytes),
      artifact: (name, bytes) => sendArtifact(lease, name, bytes),
    };
    const run = (async () => executor({ verb: frame.verb, args: args.value }, context))().catch(
      (): VerbHandlerOutcome => ({ ok: false, code: 'internal' }),
    );
    const outcome = await Promise.race([run, lease.woken.then(() => undefined)]);
    if (outcome === undefined) {
      let timer: unknown = undefined;
      await Promise.race([
        run,
        new Promise<void>((resolve) => {
          timer = setTimer(resolve, killGraceMs);
        }),
      ]);
      clearTimer(timer);
    }
    killGroup(lease);
    const end = lease.reason ?? (outcome === undefined ? 'internal' : endOf(outcome, lease.degraded));
    lease.produced = outcome;
    lease.sealed = end;
    if (!(await journal('result', end))) {
      lease.sealed = 'audit-failed';
      return 'audit-failed';
    }
    return end;
  };

  const complete = (lease: Lease, end: JobEndCode): void => {
    killGroup(lease);
    let final = lease.sealed ?? lease.reason ?? end;
    if (final !== 'transport-failed') {
      sendOutcome(lease, final);
      // A failed send ends the lease as transport-failed; the record must say so.
      if (lease.sendFailed) final = 'transport-failed';
    }
    release(lease);
    record({ jobId: lease.jobId, epoch: lease.epoch, end: final, ...truncation(lease) });
  };

  const onGrant = (frame: LeaseGrantFrame): void => {
    const at = now();
    const lease = current();
    if (lease === undefined) {
      if (!windowOk(frame.expiresAt, at)) {
        record({ jobId: frame.jobId, epoch: frame.epoch, end: 'lease-stale' });
        return;
      }
      const fresh = newLease(frame);
      held = fresh;
      schedule(fresh, at);
      return;
    }
    if (lease.reason !== undefined || frame.epoch < lease.epoch) return;
    if (frame.epoch > lease.epoch) {
      finish(lease, 'lease-stale');
      return;
    }
    if (frame.jobId !== lease.jobId || frame.leaseId !== lease.leaseId) return;
    if (frame.expiresAt <= lease.expiresAt || !windowOk(frame.expiresAt, at)) {
      finish(lease, 'lease-stale');
      return;
    }
    lease.token = frame.jobToken;
    lease.expiresAt = frame.expiresAt;
    schedule(lease, at);
  };

  const onJob = (frame: JobFrame): void => {
    const lease = current();
    if (lease === undefined) {
      record({ jobId: frame.jobId, epoch: frame.epoch, end: 'lease-stale' });
      return;
    }
    if (lease.reason !== undefined || frame.epoch < lease.epoch) return;
    if (frame.epoch > lease.epoch) {
      finish(lease, 'lease-stale');
      return;
    }
    if (frame.jobId !== lease.jobId || frame.leaseId !== lease.leaseId) {
      // A same-epoch job frame for another lease violates the held grant: end the held lease.
      finish(lease, 'lease-stale');
      return;
    }
    if (lease.started) return;
    lease.started = true;
    lease.done = runJob(lease, frame).then(
      (end) => complete(lease, end),
      () => complete(lease, 'internal'),
    );
  };

  const onCancel = (frame: CancelFrame): void => {
    const lease = current();
    if (lease === undefined || lease.reason !== undefined || frame.epoch < lease.epoch) return;
    if (frame.epoch > lease.epoch) {
      finish(lease, 'lease-stale');
      return;
    }
    if (frame.jobId !== lease.jobId || frame.leaseId !== lease.leaseId) return;
    finish(lease, frame.reason === 'operator' || frame.reason === 'shutdown' ? 'cancelled' : 'lease-stale');
  };

  const onFrame = (frame: JobProtocolFrame): void => {
    if (frame.type === 'lease.grant') onGrant(frame);
    else if (frame.type === 'job') onJob(frame);
    else if (frame.type === 'cancel') onCancel(frame);
    else throw new Error('bad-frame');
  };

  const pull = async (iterator: AsyncIterator<Record<string, unknown>>): Promise<Step> => {
    try {
      const next = await iterator.next();
      if (next.done) return { ok: true, done: true };
      return { ok: true, done: false, value: next.value };
    } catch {
      return { ok: false };
    }
  };

  const iterator = transport.receive()[Symbol.asyncIterator]();
  let pending: Promise<Step> | undefined;
  for (;;) {
    if (pending === undefined) pending = pull(iterator);
    const step: Step | 'stopped' = await Promise.race([pending, stopped.then((): 'stopped' => 'stopped')]);
    if (step === 'stopped') break;
    pending = undefined;
    if (!step.ok || step.done) {
      const lease = current();
      if (lease !== undefined) finish(lease, 'transport-failed');
      break;
    }
    try {
      onFrame(step.value as unknown as JobProtocolFrame);
    } catch {
      const lease = current();
      if (lease !== undefined) finish(lease, 'transport-failed');
      break;
    }
  }
  const last = current();
  if (last?.done !== undefined) await last.done;
  // Nothing may outlive the loop: close the transport, then settle the outstanding read and the iterator.
  try {
    await transport.close();
  } catch {
    // closing is best effort
  }
  const returned = Promise.resolve(iterator.return?.()).catch(() => undefined);
  await Promise.all([pending, returned]);
  return ends;
}
