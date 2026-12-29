// Lease store for the /runner path space. Jobs are queued per runner identity; the job token is
// minted inside take() for the authenticated identity and only its SHA-256 digest is kept. The
// store is process-local and bounded; without a memory a restart drops everything and the runner
// re-pulls. With a memory the last epoch of each job, its cancels, results and late results are kept
// over a restart. What decides an epoch is saved first and done afterwards: a grant, and an accepted
// epoch that replaces an older one, happen only once they are saved; a refused save changes nothing.
// No value that could carry a token is ever placed in an error or a return other than the single
// grant frame handed to the authenticated puller, and the memory holds no token and no digest of one.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  decodeLaneDispatchResult,
  type CancelReason,
  type JobProtocolFrame,
  type JsonObject,
  type LaneDispatchResult,
  type LeaseRenewFrame,
} from "@fleet/hostd-protocol";
import { pullStartJobId } from "@fleet/work-execution";

import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";
import type {
  RunnerMemory,
  RunnerMemoryCancel,
  RunnerMemoryEpoch,
  RunnerMemoryLateResult,
  RunnerMemoryLoadResult,
  RunnerMemoryOutcome,
} from "./runner-memory-file.js";

export const LEASE_MIN_TTL_MS = 1_000;
export const LEASE_MAX_TTL_MS = 900_000;
export const LEASE_MAX_LIFE_MS = 3_600_000;
export const MAX_QUEUED_JOBS = 1024;
export const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
export const MAX_CANCELLED_JOBS = 10_000;
export const MAX_LIVE_LEASES = 1024;
export const MAX_SINK_BYTES_PER_JOB = 16 * 1024 * 1024;
export const MAX_SINK_BYTES_TOTAL = 128 * 1024 * 1024;
export const MAX_FRAMES_PER_PULL = 16;
export const MAX_SINK_CHUNKS_PER_JOB = 4096;
export const SINK_CHUNK_OVERHEAD_BYTES = 128;
/** Bounded rotation grace: after a rotation the previous token, and a body still in flight under it, is accepted for at most this long. */
export const TOKEN_GRACE_MS = 5_000;
export const MAX_QUEUE_AGE_MS = 900_000;
export const MAX_EPOCH_MARKS = 10_000;
/**
 * How long a job's last granted epoch and its cancel are remembered. Longer than a job can be queued and live
 * together, and past it a submit is refused on other grounds: its attempt is no longer in the state the job needs.
 */
export const JOB_MEMORY_MS = 86_400_000;
/** Bounds of the late-result memory: separate from captured outcomes, never evicting an accepted result. */
export const MAX_LATE_RESULTS = 256;
export const MAX_LATE_RESULTS_PER_RUNNER = 64;
export const MAX_LATE_RESULT_BYTES = 8 * 1024;
const MAX_VERBS = 64;
/** Names no job may have in a memory; a store without one keeps them as ordinary map keys. */
export const RESERVED_JOB_IDS: ReadonlySet<unknown> = new Set(["__proto__", "constructor", "prototype"]);

export interface RunnerTarget {
  readonly runnerId: string;
  readonly hostScope: string;
}

/** A frame sent after the grant. Absent leaseId or epoch default to the lease's own (set them to script a stale frame). */
export type TrailingFrame =
  | { readonly type: "job"; readonly verb: string; readonly args: JsonObject; readonly leaseId?: string; readonly epoch?: number }
  | { readonly type: "cancel"; readonly reason: CancelReason; readonly leaseId?: string; readonly epoch?: number };

export interface LeaseSpec {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly ttlMs: number;
  readonly trailing: readonly TrailingFrame[];
  /** Dropped when no runner took it within this time; at most, and by default, MAX_QUEUE_AGE_MS. */
  readonly maxQueueAgeMs?: number;
  /**
   * When what the job belongs to was created, as the caller has it on record. Only a job whose record is younger than
   * the loss of a memory is queued while the store is `recovered`; without a time nothing is assumed.
   */
  readonly createdAt?: number;
}

export type EnqueueResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid" | "queue-full" | "duplicate" | "stale-epoch" | "cancelled" | "recovering" };

export type BatchFrame =
  | { readonly kind: "renew"; readonly frame: LeaseRenewFrame }
  | { readonly kind: "chunk"; readonly frame: { readonly jobId: string; readonly leaseId: string; readonly epoch: number }; readonly chunk: SinkChunk };
export type BatchResult = "ok" | "unknown" | "stale" | "full";
export type RenewResult = "ok" | "unknown" | "stale";
export type SinkResult = "ok" | "full" | "stale";
export type LateResultAnswer = "ok" | "unsaved" | "invalid" | "unknown" | "stale" | "busy" | "full";

/** A lane start's result, claimed for one grant after its lease ended; every field is decoded at the boundary. */
export interface LateResultClaim {
  readonly jobId: unknown;
  readonly leaseId: unknown;
  readonly epoch: unknown;
  readonly result: unknown;
}

export interface SinkChunk {
  readonly type: "log.chunk" | "artifact";
  readonly name: string;
  readonly offset: number;
  readonly data: Uint8Array;
  /** Artifact frames only: whether this chunk is the artifact's last one. */
  readonly final?: boolean;
}

/** The one outcome artifact a job sends; its name is fixed by the host agent. */
export const OUTCOME_ARTIFACT_NAME = "outcome.json";

/** What `outcomeOf` reports: the captured bytes, a fixed state, or nothing recorded. */
export type OutcomeRead =
  | { readonly state: "complete"; readonly bytes: Uint8Array }
  | { readonly state: "pending" }
  | { readonly state: "too-large" }
  | { readonly state: "unknown" }
  | { readonly state: "absent" };

/**
 * The store's memory: what it keeps over a restart and where it keeps it. The memory module
 * answers both calls; `load` answers the decoded value or `ok: false`, `save` answers whether the
 * memory is on disk. Neither call throws: every refusal is an answer.
 */
export interface LeaseMemory {
  load(): RunnerMemoryLoadResult;
  save(memory: RunnerMemory): boolean;
}

export interface LeaseStoreOptions {
  readonly now?: () => number;
  readonly randomToken?: () => string;
  /** Lower the byte ceilings (tests); never raise above the exported constants. */
  readonly sinkPerJobBytes?: number;
  readonly sinkTotalBytes?: number;
  /** The memory the store keeps over a restart. Without one the store keeps nothing on disk. */
  readonly memory?: LeaseMemory;
}

/** An epoch of a job that was accepted, and when. */
interface AcceptedEpoch {
  readonly epoch: number;
  readonly at: number;
}

interface EpochMark extends AcceptedEpoch {
  /** Who was granted the epoch under which lease; null when it was loaded as accepted but never granted, so no claim can match it. */
  readonly grant: (RunnerTarget & { readonly leaseId: string }) | null;
  /** The newer accepted epoch of the job, if any: this grant is superseded by it and its late result is stale. */
  newer: AcceptedEpoch | null;
  /** Digest of the start this grant's lease reported, kept when the captured outcome itself is pushed out. */
  knownStart: Buffer | null;
}

/** What a save writes for one job in place of what the store holds: its new epoch, if it has one, and no older result. */
interface EpochChange {
  readonly jobId: string;
  readonly epoch: RunnerMemoryEpoch | null;
}

/** A late result and the runner it came from; a loaded one without its grant names no runner. */
interface LateResult {
  readonly runnerId: string | null;
  readonly hostScope: string | null;
  readonly bytes: Uint8Array;
  /** When the result was recorded. */
  readonly at: number;
}

/** A captured outcome and when it was recorded. */
type StoredOutcome =
  | { readonly state: "complete"; readonly bytes: Uint8Array; readonly at: number }
  | { readonly state: "too-large"; readonly at: number };

interface Queued extends RunnerTarget {
  readonly spec: LeaseSpec;
  readonly bytes: number;
  readonly queuedAt: number;
}

interface Live extends RunnerTarget {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly grantedAt: number;
  readonly ttlMs: number;
  digest: Buffer;
  /** Digest of the token before the last rotation, valid for a short grace or until the new token is first used. */
  previousDigest: Buffer | null;
  previousUntil: number;
  expiresAt: number;
  regrant: boolean;
  /** A higher epoch of the job was accepted while this lease was live: its outcome is no longer the job's, unless a cancel closes the job first. */
  superseded: boolean;
  pending: TrailingFrame[];
  sink: SinkChunk[];
  /** Charged bytes: data plus name plus a fixed overhead per chunk. */
  sinkBytes: number;
}

const chargeOf = (chunk: SinkChunk): number => chunk.data.byteLength + chunk.name.length + SINK_CHUNK_OVERHEAD_BYTES;
const digestOf = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest();
const DUMMY_DIGEST = digestOf("runner-job-token-dummy");
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const isSafeNonNegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const LATE_CLAIM_KEYS = ["jobId", "leaseId", "epoch", "result"];
const KNOWN_START_KEYS = ["ok", "result"];
const hasExactKeys = (value: object, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Whether the pull runner names a lane start like this: the id must be the one it builds for some dispatch, 0 included. */
function isLaneStartJob(jobId: string): boolean {
  const at = jobId.lastIndexOf(".p");
  const dispatch = Number(jobId.slice(at + 2));
  return at > 0 && Number.isSafeInteger(dispatch) && dispatch >= 0 && pullStartJobId(jobId.slice(0, at), dispatch) === jobId;
}

interface DecodedLateClaim {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly bytes: Uint8Array;
}

/** Canonical bytes of `{ ok: true, result }`; the protocol decoder fixes the result's key order. */
function canonicalStartBytes(result: LaneDispatchResult): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ ok: true, result }));
}

const startDigest = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();

/** Decode the claim once, at the boundary; every later read uses only these values. */
function decodeLateClaim(claim: LateResultClaim): DecodedLateClaim | null {
  try {
    if (typeof claim !== "object" || claim === null || Array.isArray(claim)) return null;
    if (!hasExactKeys(claim, LATE_CLAIM_KEYS)) return null;
    const { jobId, leaseId, epoch, result } = claim;
    if (!isId(jobId) || !isId(leaseId) || !isSafeNonNegative(epoch)) return null;
    const decoded = decodeLaneDispatchResult(result);
    if (!decoded.ok) return null;
    const bytes = canonicalStartBytes(decoded.value);
    return bytes.byteLength <= MAX_LATE_RESULT_BYTES ? { jobId, leaseId, epoch, bytes } : null;
  } catch {
    return null;
  }
}

/** Canonical bytes of an outcome that already says a start succeeded, or null for anything else. */
function knownStartBytes(bytes: Uint8Array): Uint8Array | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    if (!hasExactKeys(parsed, KNOWN_START_KEYS)) return null;
    const { ok, result } = parsed as { ok?: unknown; result?: unknown };
    if (ok !== true) return null;
    const decoded = decodeLaneDispatchResult(result);
    return decoded.ok ? canonicalStartBytes(decoded.value) : null;
  } catch {
    return null;
  }
}

/** The text of the bytes, or null when they are not text: a memory holds text only. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function sameIdentity(a: RunnerTarget, b: RunnerTarget): boolean {
  return a.runnerId === b.runnerId && a.hostScope === b.hostScope;
}

function frameOf(lease: Live, frame: TrailingFrame): JobProtocolFrame {
  const base = { v: 1 as const, jobId: lease.jobId, leaseId: frame.leaseId ?? lease.leaseId, epoch: frame.epoch ?? lease.epoch };
  return frame.type === "job"
    ? { ...base, type: "job", verb: frame.verb, args: frame.args, expiresAt: lease.expiresAt }
    : { ...base, type: "cancel", reason: frame.reason };
}

/**
 * One job id over its epochs. "Accepted" is the last epoch `enqueue` took; only that epoch's outcome is ever reported.
 *
 * | job state                | submit of a higher epoch     | cancel                              | status                      |
 * | ------------------------ | ---------------------------- | ----------------------------------- | --------------------------- |
 * | unknown                  | queued                       | false, nothing remembered           | absent                      |
 * | N queued                 | duplicate                    | dropped, job closed for good        | pending                     |
 * | N live                   | queued, cancel frame to N    | cancel frame to N, job closed       | pending                     |
 * | N live, N+1 queued       | duplicate                    | N+1 dropped, frame to N, job closed | pending                     |
 * | N live, its frames full  | queue-full, nothing changes  | false, nothing changes              | pending                     |
 * | N+1 granted              | as "N live"                  | as "N live"                         | pending (N's lease is gone) |
 * | N ended with an outcome  | queued, the outcome dropped  | false, nothing remembered           | complete or too-large       |
 * | N ended without one      | queued                       | false, nothing remembered           | absent                      |
 * | N+1 aged out, N live     | queued                       | cancel frame to N, job closed       | pending, then absent        |
 * | closed by a cancel       | cancelled                    | as its lease, if one is still live  | as its lease or its outcome |
 *
 * An epoch at or below the last granted one is `stale-epoch`. A superseded lease is told to stop with a `superseded`
 * cancel frame. The later epoch is granted, to any runner, only once that frame was taken or the lease has expired. Up to
 * that grant the older lease's posts are answered as before, but its outcome is not recorded, unless a cancel closes the
 * job while it is live: no later epoch can follow then, so the job's outcome is that lease's, and an ungranted newer
 * epoch's mark is cleared so this lease's late result is accepted once it ends. A newer accepted epoch supersedes the
 * older grant with it: the older grant keeps its mark, but its late result is dropped with it and every later claim
 * for that grant is stale, so a dropped result cannot come back. Epochs and cancels are remembered for
 * JOB_MEMORY_MS and never dropped earlier: a full memory refuses new jobs until entries age out. All of it is lost with
 * the process, unless the store was given a memory.
 */
export class LeaseStore {
  private readonly now: () => number;
  private readonly randomToken: () => string;
  private queue: Queued[] = [];
  private queuedBytes = 0;
  private readonly live = new Map<string, Live>();
  private sinkTotal = 0;
  /** The last granted epoch of each job, with the grant's identity, oldest first. */
  private readonly epochMarks = new Map<string, EpochMark>();
  /** Bounded completed-outcome capture, insertion-ordered; a captured outcome evicts the oldest past MAX_COMPLETED_OUTCOMES. Never holds a token. */
  private readonly outcomes = new Map<string, StoredOutcome>();
  /** Results of starts whose lease ended, tied to the job's grant; bounded, never evicting an accepted result. */
  private readonly lateResults = new Map<string, LateResult>();
  /** When each job was cancelled, oldest first: a lease of one is not queued while it is remembered. */
  private readonly cancelled = new Map<string, number>();
  private readonly sinkPerJob: number;
  private readonly sinkTotalMax: number;
  /** The memory the store keeps over a restart; null when there is none or it could not be loaded. */
  private readonly memory: LeaseMemory | null;
  /** Until then an earlier process may have granted, cancelled or recorded what the memory no longer tells. */
  private readonly recoveredUntil: number;
  /** The memory on disk may differ from what the store holds: it is saved again at the next change or pull. */
  private memoryUnsaved = false;

  constructor(options: LeaseStoreOptions = {}) {
    this.sinkPerJob = Math.min(options.sinkPerJobBytes ?? MAX_SINK_BYTES_PER_JOB, MAX_SINK_BYTES_PER_JOB);
    this.sinkTotalMax = Math.min(options.sinkTotalBytes ?? MAX_SINK_BYTES_TOTAL, MAX_SINK_BYTES_TOTAL);
    this.now = options.now ?? Date.now;
    this.randomToken = options.randomToken ?? (() => randomBytes(32).toString("base64url"));
    const loaded = options.memory?.load();
    if (loaded?.ok !== true) {
      this.memory = null;
      this.recoveredUntil = 0;
      return;
    }
    this.memory = options.memory ?? null;
    this.recoveredUntil = loaded.recovered ? loaded.recoveredUntil : 0;
    this.loadMemory(loaded.memory);
  }

  /**
   * Whether the store keeps its memory over a restart: one was given and its load did not answer `ok: false`.
   * A store that is not durable saves nothing and grants as one without a memory, so whoever needs the
   * memory checks this before serving.
   */
  get durable(): boolean {
    return this.memory !== null;
  }

  /**
   * Whether what happened before the restart may be unknown, because an unreadable or missing memory was found.
   * Only a job that is provably younger than that is queued then, and a missing result reads `unknown`. It ends
   * once everything from before would have been forgotten anyway.
   */
  get recovered(): boolean {
    return this.now() < this.recoveredUntil;
  }

  /** Whether the job can have been granted before the memory was lost. Only a creation time after the loss, and not in the future, rules it out. */
  private mayBeLost({ createdAt }: LeaseSpec): boolean {
    return this.recovered && !(isSafeNonNegative(createdAt) && createdAt > this.recoveredUntil - JOB_MEMORY_MS && createdAt <= this.now());
  }

  /** Save everything the store holds now. A refused save is tried again at the next change or pull. */
  saveNow(): boolean {
    return this.saveMemory();
  }

  /** Load what the memory holds: the grants, the cancels, the results and the late results. Live leases and queued jobs are not kept: their tokens are gone. */
  private loadMemory(memory: RunnerMemory): void {
    for (const entry of memory.grants) {
      const grant = "pending" in entry ? null : { leaseId: entry.leaseId, runnerId: entry.runnerId, hostScope: entry.hostScope };
      this.epochMarks.set(entry.jobId, { epoch: entry.epoch, at: entry.at, grant, newer: null, knownStart: null });
    }
    for (const cancel of memory.cancels) {
      this.cancelled.set(cancel.jobId, cancel.at);
    }
    for (const outcome of memory.outcomes) {
      if ("tooLarge" in outcome) {
        this.outcomes.set(outcome.jobId, { state: "too-large", at: outcome.at });
        continue;
      }
      const bytes = new TextEncoder().encode(outcome.body);
      this.outcomes.set(outcome.jobId, { state: "complete", bytes, at: outcome.at });
      // A known start keeps its digest: a late result that contradicts it stays stale.
      const mark = this.epochMarks.get(outcome.jobId);
      const start = knownStartBytes(bytes);
      if (mark !== undefined && start !== null) {
        mark.knownStart = startDigest(start);
      }
    }
    for (const late of memory.lateResults) {
      const mark = this.epochMarks.get(late.jobId);
      this.lateResults.set(late.jobId, {
        bytes: new TextEncoder().encode(late.body),
        runnerId: mark?.grant?.runnerId ?? null,
        hostScope: mark?.grant?.hostScope ?? null,
        at: late.at,
      });
    }
  }

  /** The memory as it is saved, with `change` in place of what the store holds of that job. */
  private memoryOf(change?: EpochChange): RunnerMemory {
    const grants: RunnerMemoryEpoch[] = [];
    for (const [jobId, mark] of this.epochMarks) {
      if (jobId !== change?.jobId) {
        grants.push(this.entryOf(jobId, mark));
      }
    }
    if (change !== undefined && change.epoch !== null) {
      grants.push(change.epoch);
    }
    const cancels: RunnerMemoryCancel[] = [];
    for (const [jobId, at] of this.cancelled) {
      cancels.push({ jobId, at });
    }
    const outcomes: RunnerMemoryOutcome[] = [];
    for (const [jobId, entry] of this.outcomes) {
      if (jobId === change?.jobId) {
        continue;
      }
      if (entry.state === "too-large") {
        outcomes.push({ jobId, at: entry.at, tooLarge: true });
        continue;
      }
      const body = textOf(entry.bytes);
      // The memory holds text: an outcome that is not text ends with the process and keeps nothing else from being saved.
      if (body !== null) {
        outcomes.push({ jobId, at: entry.at, body });
      }
    }
    const lateResults: RunnerMemoryLateResult[] = [];
    for (const [jobId, late] of this.lateResults) {
      const body = textOf(late.bytes);
      if (jobId !== change?.jobId && body !== null) {
        // A late result ages with its grant, so that the memory drops both together.
        lateResults.push({ jobId, at: this.epochMarks.get(jobId)?.at ?? late.at, body });
      }
    }
    return { grants, cancels, outcomes, lateResults };
  }

  /** What the memory keeps of a job's epoch: the newest accepted one, as a grant only if it was granted. */
  private entryOf(jobId: string, mark: EpochMark): RunnerMemoryEpoch {
    if (mark.newer !== null || mark.grant === null) {
      const { epoch, at } = mark.newer ?? mark;
      return { jobId, epoch, at, pending: true };
    }
    return { jobId, ...mark.grant, epoch: mark.epoch, at: mark.at };
  }

  /**
   * Save what the store holds, or what it will hold once `change` is made. A save that is refused may still have
   * reached the disk, so the store then writes what it holds again at the next change or pull.
   */
  private saveMemory(change?: EpochChange): boolean {
    if (this.memory === null) {
      return true;
    }
    this.memoryUnsaved = !this.memory.save(this.memoryOf(change));
    return !this.memoryUnsaved;
  }

  /** Whether everything the store holds is saved, after one more try when it was not. */
  private flushMemory(): boolean {
    return !this.memoryUnsaved || this.saveMemory();
  }

  /** Queue one lease for the runner. Holds no token and no digest. */
  enqueue(target: RunnerTarget, spec: LeaseSpec): EnqueueResult {
    this.sweep();
    if (
      !isId(target.runnerId) || !isId(target.hostScope) || !isId(spec.jobId) || !isId(spec.leaseId) ||
      !isSafeNonNegative(spec.epoch) || !Number.isFinite(spec.ttlMs) || !Number.isFinite(spec.maxQueueAgeMs ?? 0) || !Array.isArray(spec.trailing) ||
      spec.trailing.length > MAX_FRAMES_PER_PULL - 1
    ) {
      return { ok: false, reason: "invalid" };
    }
    if (this.memory !== null && RESERVED_JOB_IDS.has(spec.jobId)) {
      // The memory takes no such name, so the job could never be granted and would hold up the queue.
      return { ok: false, reason: "invalid" };
    }
    if (this.queue.some((entry) => entry.spec.jobId === spec.jobId)) {
      return { ok: false, reason: "duplicate" };
    }
    if (this.cancelled.has(spec.jobId)) {
      return { ok: false, reason: "cancelled" };
    }
    const live = this.live.get(spec.jobId);
    const mark = this.epochMarks.get(spec.jobId);
    if (spec.epoch <= Math.max(live?.epoch ?? -1, mark?.epoch ?? -1)) {
      return { ok: false, reason: "stale-epoch" };
    }
    if (this.mayBeLost(spec)) {
      // This very epoch may have been granted before the memory was lost.
      return { ok: false, reason: "recovering" };
    }
    if (this.cancelled.size >= MAX_CANCELLED_JOBS || (mark === undefined && this.epochMarks.size >= MAX_EPOCH_MARKS)) {
      return { ok: false, reason: "queue-full" };
    }
    const bytes = Buffer.byteLength(JSON.stringify(spec), "utf8") + 256;
    if (this.queue.length >= MAX_QUEUED_JOBS || this.queuedBytes + bytes > MAX_QUEUED_BYTES) {
      return { ok: false, reason: "queue-full" };
    }
    if (live !== undefined && live.pending.length >= MAX_FRAMES_PER_PULL) {
      return { ok: false, reason: "queue-full" };
    }
    const now = this.now();
    if (!this.saveReplacement(spec, mark, now)) {
      return { ok: false, reason: "queue-full" };
    }
    // A re-enqueue at a higher epoch is a new attempt: drop the previous epoch's captured outcome and
    // late result so a retry that never completes reports absent or pending, never the result it was
    // submitted to replace. The older grant is superseded with it: its late result is stale from here
    // on, so a dropped result cannot come back when the queued epoch is cancelled or ages out.
    this.outcomes.delete(spec.jobId);
    this.lateResults.delete(spec.jobId);
    if (mark !== undefined) {
      mark.newer = { epoch: spec.epoch, at: now };
    }
    if (live !== undefined) {
      live.superseded = true;
      live.pending.push({ type: "cancel", reason: "superseded" });
    }
    this.queue.push({ runnerId: target.runnerId, hostScope: target.hostScope, spec, bytes, queuedAt: now });
    this.queuedBytes += bytes;
    return { ok: true };
  }

  /**
   * Save that the job's older grant and results are replaced, before the new epoch is accepted: otherwise a restart
   * would take the older ones for the job's own again. A job without any has nothing to save until it is granted.
   */
  private saveReplacement({ jobId, epoch }: LeaseSpec, mark: EpochMark | undefined, at: number): boolean {
    if (mark === undefined && !this.outcomes.has(jobId) && !this.lateResults.has(jobId)) {
      return true;
    }
    return this.saveMemory({ jobId, epoch: mark === undefined ? null : { jobId, epoch, at, pending: true } });
  }

  /**
   * Frames for an authenticated puller: pending renewal re-grants, pending cancels, then the oldest
   * queued lease this identity can serve (every scripted job verb must be in `verbs` when given).
   * The token is minted here; a higher-epoch grant revokes the prior lease of the same job,
   * and waits until that lease's runner, which may be another one, took its cancel frame or the lease expired.
   */
  take(identity: RunnerTarget, verbs?: readonly string[]): JobProtocolFrame[] | null {
    const now = this.sweep();
    this.flushMemory();
    const out: JobProtocolFrame[] = [];
    for (const lease of this.live.values()) {
      if (!sameIdentity(lease, identity)) {
        continue;
      }
      if (lease.regrant && out.length < MAX_FRAMES_PER_PULL) {
        const token = this.randomToken();
        lease.previousDigest = lease.digest;
        lease.previousUntil = Math.min(now + TOKEN_GRACE_MS, lease.expiresAt);
        lease.digest = digestOf(token);
        lease.regrant = false;
        out.push({ v: 1, type: "lease.grant", jobId: lease.jobId, leaseId: lease.leaseId, epoch: lease.epoch, expiresAt: lease.expiresAt, jobToken: token });
      }
      const room = MAX_FRAMES_PER_PULL - out.length;
      for (const frame of lease.pending.splice(0, Math.max(0, room))) {
        out.push(frameOf(lease, frame));
      }
    }
    if (out.length === 0) {
      const index = this.queue.findIndex(
        (entry) => sameIdentity(entry, identity) && !this.awaitsStop(entry) && (verbs === undefined || entry.spec.trailing.every((f) => f.type !== "job" || verbs.includes(f.verb))),
      );
      if (index === -1) {
        return null;
      }
      const entry = this.queue[index]!;
      const existing = this.live.get(entry.spec.jobId);
      const mark = Math.max(existing?.epoch ?? -1, this.epochMarks.get(entry.spec.jobId)?.epoch ?? -1);
      if (entry.spec.epoch <= mark) {
        this.dropQueued(index);
        return null;
      }
      if (existing === undefined && this.live.size >= MAX_LIVE_LEASES) {
        return null;
      }
      const ttlMs = clamp(entry.spec.ttlMs, LEASE_MIN_TTL_MS, LEASE_MAX_TTL_MS);
      const token = this.randomToken();
      const lease: Live = {
        runnerId: entry.runnerId, hostScope: entry.hostScope, jobId: entry.spec.jobId, leaseId: entry.spec.leaseId,
        epoch: entry.spec.epoch, grantedAt: now, ttlMs, digest: digestOf(token), previousDigest: null, previousUntil: 0,
        expiresAt: now + ttlMs, regrant: false, superseded: false, pending: [], sink: [], sinkBytes: 0,
      };
      // The grant is saved before it leaves the process: a grant that is not saved is not given,
      // and nothing changes while it is refused.
      const { jobId, leaseId, epoch, runnerId, hostScope } = lease;
      if (!this.saveMemory({ jobId, epoch: { jobId, leaseId, epoch, runnerId, hostScope, at: now } })) {
        return null;
      }
      this.dropQueued(index);
      this.markEpoch(lease, now);
      if (existing !== undefined) {
        this.release(existing);
      }
      this.live.set(lease.jobId, lease);
      out.push({ v: 1, type: "lease.grant", jobId: lease.jobId, leaseId: lease.leaseId, epoch: lease.epoch, expiresAt: lease.expiresAt, jobToken: token });
      for (const frame of entry.spec.trailing) {
        out.push(frameOf(lease, frame));
      }
    }
    return out.length === 0 ? null : out;
  }

  /** Whether an older lease of the entry's job is live and its runner has not taken the cancel frame yet; granting now would drop both. */
  private awaitsStop({ spec }: Queued): boolean {
    return this.live.get(spec.jobId)?.pending.some((frame) => frame.type === "cancel") ?? false;
  }

  /** Whether `token` is the job's current token (or its previous one within the rotation grace) and the lease has not expired. Constant-time either way. */
  verifyToken(token: unknown, jobId: unknown): boolean {
    const now = this.sweep();
    const lease = typeof jobId === "string" ? this.live.get(jobId) : undefined;
    // Read-only: a request the guard accepts but whose body is then refused must not end the previous token's grace.
    return this.peekToken(lease, typeof token === "string" ? token : "", now) !== null;
  }

  /** Non-mutating: which of the lease's digests `token` matches. Both are always compared in constant time. */
  private peekToken(lease: Live | undefined, token: string, now: number): "current" | "previous" | null {
    const presented = digestOf(token);
    const current = timingSafeEqual(presented, lease?.digest ?? DUMMY_DIGEST);
    const previous = timingSafeEqual(presented, lease?.previousDigest ?? DUMMY_DIGEST);
    if (lease === undefined) {
      return null;
    }
    if (current) {
      return "current";
    }
    return previous && lease.previousDigest !== null && now < lease.previousUntil ? "previous" : null;
  }

  /** Using the current token ends the previous token's grace. */
  private tokenMatches(lease: Live, token: string, now: number): boolean {
    const which = this.peekToken(lease, token, now);
    if (which === "current") {
      lease.previousDigest = null;
    }
    return which !== null;
  }

  isLive(jobId: string, leaseId: string, epoch: number): boolean {
    this.sweep();
    const lease = this.live.get(jobId);
    return lease !== undefined && lease.leaseId === leaseId && lease.epoch === epoch;
  }

  /** Accept a decoded renewal: digest compare, then lease and epoch, then a clamped extension. The frame goes nowhere else. */
  renew(frame: LeaseRenewFrame): RenewResult {
    const now = this.sweep();
    const lease = this.live.get(frame.jobId);
    if (lease === undefined) {
      return "unknown";
    }
    return this.renewLease(lease, frame, now);
  }

  /** The renewal of one live lease at `now`; the caller has swept. */
  private renewLease(lease: Live, frame: LeaseRenewFrame, now: number): RenewResult {
    if (!this.tokenMatches(lease, frame.jobToken, now)) {
      return "unknown";
    }
    if (lease.leaseId !== frame.leaseId || lease.epoch !== frame.epoch) {
      return "stale";
    }
    const capAt = lease.grantedAt + LEASE_MAX_LIFE_MS;
    if (lease.expiresAt >= capAt) {
      return "stale";
    }
    const requested = isSafeNonNegative(frame.requestedTtlMs) ? frame.requestedTtlMs : lease.ttlMs;
    const extension = clamp(requested, LEASE_MIN_TTL_MS, lease.ttlMs);
    lease.expiresAt = Math.min(Math.max(now + extension, lease.expiresAt), capAt);
    lease.regrant = true;
    return "ok";
  }

  /** Record decoded log or artifact bytes for a live lease under the per-job and global byte ceilings. */
  append(jobId: string, leaseId: string, epoch: number, chunk: SinkChunk): SinkResult {
    this.sweep();
    const lease = this.live.get(jobId);
    if (lease === undefined || lease.leaseId !== leaseId || lease.epoch !== epoch) {
      return "stale";
    }
    return this.appendChunk(lease, chunk);
  }

  /** Record one chunk on a live lease; the caller has swept. */
  private appendChunk(lease: Live, chunk: SinkChunk): SinkResult {
    const charge = chargeOf(chunk);
    if (
      lease.sink.length >= MAX_SINK_CHUNKS_PER_JOB ||
      lease.sinkBytes + charge > this.sinkPerJob ||
      this.sinkTotal + charge > this.sinkTotalMax
    ) {
      return "full";
    }
    lease.sink.push(chunk);
    lease.sinkBytes += charge;
    this.sinkTotal += charge;
    return "ok";
  }

  /**
   * Apply one decoded request batch atomically at apply time: the bearer must still be the lease's current token
   * (or its previous one within the rotation grace), every frame's lease and epoch must still be the current ones,
   * renewals must verify by digest, and the cumulative sink charge must fit. Nothing changes unless every check passes.
   */
  applyBatch(jobId: string, bearer: string, frames: readonly BatchFrame[]): BatchResult {
    const now = this.sweep();
    const lease = this.live.get(jobId);
    const bearerKind = this.peekToken(lease, bearer, now);
    if (lease === undefined || bearerKind === null) {
      return "unknown";
    }
    const capAt = lease.grantedAt + LEASE_MAX_LIFE_MS;
    // Validation is read-only: nothing, including the previous token's grace, changes until every check has passed.
    let simulatedExpiry = lease.expiresAt;
    let bytes = 0;
    let chunks = 0;
    for (const item of frames) {
      const frame = item.frame;
      if (frame.jobId !== jobId || frame.leaseId !== lease.leaseId || frame.epoch !== lease.epoch) {
        return "stale";
      }
      if (item.kind === "renew") {
        if (this.peekToken(lease, item.frame.jobToken, now) === null) {
          return "unknown";
        }
        if (simulatedExpiry >= capAt) {
          return "stale";
        }
        const requested = isSafeNonNegative(item.frame.requestedTtlMs) ? item.frame.requestedTtlMs : lease.ttlMs;
        simulatedExpiry = Math.min(Math.max(now + clamp(requested, LEASE_MIN_TTL_MS, lease.ttlMs), simulatedExpiry), capAt);
      } else {
        bytes += chargeOf(item.chunk);
        chunks += 1;
      }
    }
    if (
      lease.sink.length + chunks > MAX_SINK_CHUNKS_PER_JOB ||
      lease.sinkBytes + bytes > this.sinkPerJob ||
      this.sinkTotal + bytes > this.sinkTotalMax
    ) {
      return "full";
    }
    for (const item of frames) {
      if (item.kind === "renew") {
        this.renewLease(lease, item.frame, now);
      } else {
        this.appendChunk(lease, item.chunk);
      }
    }
    if (bearerKind === "current") {
      lease.previousDigest = null;
    }
    // Capture happens strictly before finish() drops the lease and its sink.
    if (this.captureOutcome(lease) !== "none") {
      this.finish(jobId);
    }
    return "ok";
  }

  /** Test and operator view: recorded chunks of a live lease. */
  sinkOf(jobId: string): readonly SinkChunk[] {
    return this.live.get(jobId)?.sink ?? [];
  }

  /**
   * Read a captured outcome: its bytes (a defensive copy) or a fixed state. Sweeps first so an expired lease
   * with a complete outcome is captured before the read. A queued or live job is pending even when an earlier
   * epoch's outcome is still recorded: the retry must report on itself, not on the attempt it replaces.
   */
  outcomeOf(jobId: unknown): OutcomeRead {
    this.sweep();
    if (typeof jobId !== "string" || jobId.length === 0) {
      return { state: "absent" };
    }
    if (this.live.has(jobId) || this.queue.some((queued) => queued.spec.jobId === jobId)) {
      return { state: "pending" };
    }
    const late = this.lateResults.get(jobId);
    if (late !== undefined) {
      return { state: "complete", bytes: late.bytes.slice() };
    }
    const entry = this.outcomes.get(jobId);
    if (entry !== undefined) {
      return entry.state === "too-large" ? { state: "too-large" } : { state: "complete", bytes: entry.bytes.slice() };
    }
    // A recovered memory cannot prove there was no result before the restart.
    return this.recovered ? { state: "unknown" } : { state: "absent" };
  }

  /**
   * Record the result of a lane start for the exact grant its epoch mark remembers, after the lease ended.
   * Never touches a live lease, never replaces a start that is already known, and never evicts another result.
   * A grant that a newer accepted epoch superseded is stale: its late result was dropped with it and cannot come back.
   * With a memory the answer is `ok` only once the result is saved; a save that is refused answers `unsaved`
   * and the result is kept, to be saved at the next change or pull.
   */
  acceptLateResult(identity: RunnerTarget, claim: LateResultClaim): LateResultAnswer {
    this.sweep();
    const decoded = decodeLateClaim(claim);
    if (decoded === null) return "invalid";
    const { jobId, leaseId, epoch, bytes } = decoded;
    if (!isLaneStartJob(jobId) || !this.markIdentityMatches(jobId, identity)) return "unknown";
    const mark = this.epochMarks.get(jobId)!;
    const sameGrant = mark.grant?.leaseId === leaseId && mark.epoch === epoch;
    if (mark.newer !== null || !sameGrant || this.queue.some((entry) => entry.spec.jobId === jobId)) return "stale";
    if (this.live.has(jobId)) return "busy";
    const held = this.lateResults.get(jobId)?.bytes;
    const known = held === undefined ? mark.knownStart : startDigest(held);
    if (known !== null && !known.equals(startDigest(bytes))) return "stale";
    // A known start whose captured outcome was pushed out is taken again, so that it can be read.
    if (held === undefined && (known === null || !this.outcomes.has(jobId))) {
      if (!this.lateRoomFor(identity)) return "full";
      this.lateResults.set(jobId, { bytes, runnerId: identity.runnerId, hostScope: identity.hostScope, at: this.now() });
      this.memoryUnsaved = this.memory !== null;
    }
    return this.flushMemory() ? "ok" : "unsaved";
  }

  /** Whether the job's last grant went to this runner and host scope. */
  private markIdentityMatches(jobId: string, identity: RunnerTarget): boolean {
    const grant = this.epochMarks.get(jobId)?.grant ?? null;
    return grant !== null && typeof identity === "object" && identity !== null && sameIdentity(grant, identity);
  }

  /** Whether this identity has room for another late result under both the global and per-identity caps. */
  private lateRoomFor(identity: RunnerTarget): boolean {
    if (this.lateResults.size >= MAX_LATE_RESULTS) return false;
    let count = 0;
    for (const entry of this.lateResults.values()) {
      if (entry.runnerId === identity.runnerId && entry.hostScope === identity.hostScope) count += 1;
    }
    return count < MAX_LATE_RESULTS_PER_RUNNER;
  }

  /** Record a captured outcome for the lease's job, evicting the oldest past the entry cap. A superseded lease records nothing. */
  private storeOutcome({ jobId, leaseId, epoch, superseded }: Live, entry: { readonly state: "complete"; readonly bytes: Uint8Array } | { readonly state: "too-large" }): void {
    if (superseded) {
      return;
    }
    const start = entry.state === "complete" ? knownStartBytes(entry.bytes) : null;
    const mark = this.epochMarks.get(jobId);
    if (start !== null && mark?.grant?.leaseId === leaseId && mark.epoch === epoch) {
      mark.knownStart = startDigest(start);
    }
    this.outcomes.delete(jobId);
    this.outcomes.set(jobId, entry.state === "complete"
      ? { state: "complete", bytes: entry.bytes, at: this.now() }
      : { state: "too-large", at: this.now() });
    while (this.outcomes.size > MAX_COMPLETED_OUTCOMES) {
      const oldest = this.outcomes.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.outcomes.delete(oldest);
    }
    this.saveMemory();
  }

  /**
   * Reassemble the lease's `outcome.json` from its sink chunks and record it bounded: whole, or as
   * `too-large` — never truncated, never logged. Anything incomplete (no final chunk, missing offset 0,
   * a gap, an overlap) captures nothing.
   */
  private captureOutcome(lease: Live): "none" | "complete" | "too-large" {
    const chunks = lease.sink
      .filter((chunk) => chunk.type === "artifact" && chunk.name === OUTCOME_ARTIFACT_NAME)
      .sort((a, b) => a.offset - b.offset);
    if (chunks.length === 0 || !chunks.some((chunk) => chunk.final === true)) {
      return "none";
    }
    if (!chunks.every((chunk) => isSafeNonNegative(chunk.offset))) {
      return "none";
    }
    let expectedOffset = 0;
    for (const chunk of chunks) {
      if (chunk.offset !== expectedOffset) {
        return "none";
      }
      expectedOffset += chunk.data.byteLength;
    }
    // The final chunk must be the one that ends the artifact; a final flag on an earlier chunk is not the end.
    if (!chunks.some((chunk) => chunk.final === true && chunk.offset + chunk.data.byteLength === expectedOffset)) {
      return "none";
    }
    if (expectedOffset > MAX_OUTCOME_BYTES) {
      this.storeOutcome(lease, { state: "too-large" });
      return "too-large";
    }
    const bytes = new Uint8Array(expectedOffset);
    for (const chunk of chunks) {
      bytes.set(chunk.data, chunk.offset);
    }
    this.storeOutcome(lease, { state: "complete", bytes });
    return "complete";
  }

  /** Drop the lease now: its token answers unknown from here on. */
  revoke(jobId: string): boolean {
    const lease = this.live.get(jobId);
    if (lease === undefined) {
      return false;
    }
    this.release(lease);
    return true;
  }

  /** The runner finished the job; same effect as revoke, kept distinct for callers. */
  finish(jobId: string): boolean {
    return this.revoke(jobId);
  }

  /**
   * Cancel a job: drop every still-queued lease of it, remember the cancel so a later epoch of the
   * same job is never queued or granted, and queue a cancel frame for the live lease, which stays
   * live so its outcome lands and is the job's, also after a retry that was never granted. Nothing changes and false is returned when the job is neither
   * queued nor live, or when the live lease's frame queue is full (so a cancel never half-applies).
   */
  cancel(jobId: string, reason: CancelReason, scripted: { leaseId?: string; epoch?: number } = {}): boolean {
    this.sweep();
    const lease = this.live.get(jobId);
    const queued = this.queue.some((entry) => entry.spec.jobId === jobId);
    if ((lease === undefined && !queued) || (lease !== undefined && lease.pending.length >= MAX_FRAMES_PER_PULL)) {
      return false;
    }
    this.queue = this.queue.filter((entry) => {
      if (entry.spec.jobId !== jobId) {
        return true;
      }
      this.queuedBytes -= entry.bytes;
      return false;
    });
    this.tombstone(jobId);
    if (lease !== undefined) {
      lease.superseded = false;
      // Closing the job while this lease is live makes its grant the job's last one: clear the mark
      // of an ungranted newer retry so the saved memory still accepts this lease's late result.
      const mark = this.epochMarks.get(jobId);
      if (mark !== undefined && mark.newer !== null) {
        mark.newer = null;
      }
      lease.pending.push({ type: "cancel", reason, ...scripted });
    }
    // A refused save keeps the cancel here; it is saved again at the next change or pull.
    this.saveMemory();
    return true;
  }

  /** Never evicted by count, or a cancelled job could be granted later. */
  private tombstone(jobId: string): void {
    this.cancelled.delete(jobId);
    this.cancelled.set(jobId, this.now());
  }

  /** Queue further job or cancel frames for the next pull of the lease's runner (the lease stays as it is). */
  script(jobId: string, frames: readonly TrailingFrame[]): boolean {
    const lease = this.live.get(jobId);
    if (lease === undefined || lease.pending.length + frames.length > MAX_FRAMES_PER_PULL) {
      return false;
    }
    lease.pending.push(...frames);
    return true;
  }

  clear(): void {
    this.queue = [];
    this.queuedBytes = 0;
    this.live.clear();
    this.sinkTotal = 0;
    this.epochMarks.clear();
    this.cancelled.clear();
    this.outcomes.clear();
    this.lateResults.clear();
    this.saveMemory();
  }

  private markEpoch({ jobId, leaseId, epoch, runnerId, hostScope }: Live, at: number): void {
    this.epochMarks.delete(jobId);
    this.epochMarks.set(jobId, { epoch, at, grant: { leaseId, runnerId, hostScope }, newer: null, knownStart: null });
    // The late result of a job belongs to the grant that this new epoch replaces.
    this.lateResults.delete(jobId);
  }

  private dropQueued(index: number): void {
    const [entry] = this.queue.splice(index, 1);
    if (entry !== undefined) {
      this.queuedBytes -= entry.bytes;
    }
  }

  private release(lease: Live): void {
    // Release and expiry must not lose a complete outcome still sitting in the sink.
    if (this.outcomes.get(lease.jobId) === undefined) {
      this.captureOutcome(lease);
    }
    this.sinkTotal -= lease.sinkBytes;
    this.live.delete(lease.jobId);
  }

  /** Returns the time it judged expiry at: a caller acts on the leases it kept at that same time. */
  private sweep(): number {
    const now = this.now();
    const waiting = ({ queuedAt, spec }: Queued): boolean => now - queuedAt < Math.min(spec.maxQueueAgeMs ?? MAX_QUEUE_AGE_MS, MAX_QUEUE_AGE_MS);
    if (!this.queue.every(waiting)) {
      this.queue = this.queue.filter(waiting);
      this.queuedBytes = this.queue.reduce((sum, entry) => sum + entry.bytes, 0);
    }
    for (const lease of [...this.live.values()]) {
      if (lease.expiresAt <= now) {
        this.release(lease);
      }
    }
    // Both maps are ordered by time, so the first entry that is still remembered ends the scan.
    for (const [jobId, at] of this.cancelled) {
      if (now - at < JOB_MEMORY_MS) break;
      this.cancelled.delete(jobId);
    }
    for (const [jobId, { at }] of this.epochMarks) {
      if (now - at < JOB_MEMORY_MS) break;
      this.epochMarks.delete(jobId);
      this.lateResults.delete(jobId);
    }
    return now;
  }
}

let store = new LeaseStore();
export function getLeaseStore(): LeaseStore {
  return store;
}
/** Replace the process store (tests and startup); returns the new one. */
export function resetLeaseStore(options?: LeaseStoreOptions): LeaseStore {
  store = new LeaseStore(options);
  return store;
}

export function readPullVerbs(body: unknown): readonly string[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const keys = Object.keys(body);
  const record = body as Record<string, unknown>;
  if (keys.length !== 2 || !keys.includes("v") || !keys.includes("verbs") || record.v !== 1) {
    return null;
  }
  const verbs = record.verbs;
  if (!Array.isArray(verbs) || verbs.length > MAX_VERBS) {
    return null;
  }
  const seen: string[] = [];
  for (const verb of verbs) {
    if (typeof verb !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(verb)) {
      return null;
    }
    seen.push(verb);
  }
  return seen;
}
