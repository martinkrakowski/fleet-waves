/**
 * RecordHostThrottleShadowUseCase: one raw shadow row per lane host, once per conductor pass.
 *
 * The pass is observational. It reads each host's pressure through the host-pressure port and
 * derives three counts from the conductor's own facts, then appends one row per host to the shadow
 * journal within one shared deadline, of which the fact reads may use at most half. A probe that is
 * unavailable is recorded with every signal null; facts that could not be completed are recorded as
 * `facts-unavailable`, whatever the probe answered. A probe that misses the deadline is counted as
 * unavailable, and a host whose probe never started is counted as not sampled; neither gets a row.
 * Nothing here reads a row to admit, refuse, stop or delay a run, and nothing is written to a run,
 * its journal, a reservation or an attempt.
 *
 * The request and every dependency answer are decoded once at the boundary: runs and run-journal
 * entries by the domain readers that own those records, everything else through an exact schema.
 * An unknown key at any depth, or a record version other than the one those readers accept,
 * refuses the answer instead of being dropped. Unread pressure signals arrive as `'unknown'` or
 * `null` and both decode to `null`, never to a healthy default.
 */

import {
  createCodec,
  decodeJsonDocument,
  isValidHostName,
  type Codec,
  type CodecEnv,
  type CodecFields,
  type CodecSchema,
  type DecodeResult,
  type ObjectSchema,
  type OptionalField,
  type RootCodecSchema,
} from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { readLaneRunRecord } from '../../domain/entities/LaneRun.js';
import type { CapacityReservationRecord, RunnerKind } from '../../domain/execution-records.js';
import type { HostPressureReading, PressureValue } from '../../domain/host-pressure-reading.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { laneRunJournalState, readLaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { MAX_ORPHAN_RESERVATION_SCAN, MAX_RUN_SCAN } from '../../domain/orphan-reservations.js';
import { readBoundedDenseArray } from '../../domain/plain-record-reads.js';
import { INITIAL_RECORD_SCHEMA_VERSION, type VersionedRecordRead } from '../../domain/record-schema-version.js';
import { isTerminalLaneRunState, LANE_RUN_STATES, type LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type {
  RecordHostThrottleShadowHost,
  RecordHostThrottleShadowPort,
  RecordHostThrottleShadowRequest,
  RecordHostThrottleShadowResult,
} from '../ports/in/RecordHostThrottleShadowPort.in-port.js';
import type { HostPressureRequest } from '../ports/out/HostPressurePort.out-port.js';
import type {
  HostThrottleShadowJournalPort,
  HostThrottleShadowRow,
  HostThrottleShadowSignals,
} from '../ports/out/HostThrottleShadowJournalPort.out-port.js';

/** Only the serialized reads the pass needs; composition supplies the same stores the reaper reads. */
export interface RecordHostThrottleShadowDependencies {
  readonly hostPressure: { readonly readHostPressure: (request: HostPressureRequest) => Promise<string | Uint8Array> };
  readonly journal: Pick<HostThrottleShadowJournalPort, 'append'>;
  readonly executionJournal: { readonly listActiveReservations: () => Promise<string | Uint8Array> };
  readonly laneRunRepo: { readonly list: () => Promise<string | Uint8Array> };
  readonly runJournal: { readonly listForRun: (runId: string) => Promise<string | Uint8Array> };
  /** Injected one-shot timer: the deadline never depends on a real sleep in tests. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  /** Injected millisecond clock, used to check the one absolute deadline. */
  readonly nowMs?: () => number;
}

const MAX_HOSTS = 8;
const MAX_PATHS = 32;
const MAX_PATH_LENGTH = 128;
const MAX_GATE_SLOTS = 64;
const DEFAULT_DEADLINE_MS = 5_000;
const MAX_DEADLINE_MS = 30_000;
const MAX_RUN_JOURNAL_SCAN = 4_096;
const GATING_INDEX = LANE_RUN_STATES.indexOf('gating');

/** Byte caps on serialized boundary answers, before any parsing. */
const REQUEST_MAX_BYTES = 256 * 1_024;
const PROBE_MAX_BYTES = 64 * 1_024;
const FACTS_MAX_BYTES = 8 * 1024 * 1_024;

/** Parsed text holds no accessor and no trap, so the codec needs no Proxy detector. */
const CODEC_ENV: CodecEnv = { isProxy: () => false };
const NORMALIZE_DEPTH = 8;

const PROBE_REASONS = [
  'invalid-request', 'budget-exhausted', 'timeout', 'command-failed',
  'empty-output', 'executor-error', 'missing-port-method',
] as const;

/** Every signal is null: an unavailable sample never carries a healthy default. */
const NULL_SIGNALS: HostThrottleShadowSignals = Object.freeze({
  memAvailableBytes: null,
  psiCpuSome10: null, psiCpuSome300: null, psiCpuFull10: null, psiCpuFull300: null,
  psiMemorySome10: null, psiMemorySome300: null, psiMemoryFull10: null, psiMemoryFull300: null,
  psiIoSome10: null, psiIoSome300: null, psiIoFull10: null, psiIoFull300: null,
  worktreeFreeBytes: null, rootFreeBytes: null, btrfsCommitMs: null,
  gateQueueDepth: null, gateWaitMs: null, gateHeldSlots: null,
});

const ZERO_COUNTS = Object.freeze({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });

type CountField = keyof typeof ZERO_COUNTS;
type HostCounts = Record<CountField, number>;

interface Facts {
  readonly byHost: ReadonlyMap<string, HostCounts>;
  readonly ok: boolean;
}

type ValidRequest = RecordHostThrottleShadowRequest & { readonly deadlineMs: number };

interface Deadline {
  readonly durationMs: number;
  readonly expiresAt: number;
  readonly timeout: Promise<{ readonly kind: 'late' }>;
  expired: boolean;
  timer: unknown;
}

/** `not-started`: no time was left to start; `late`: started, and unanswered when the time ran out. */
type Bounded<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'failed' | 'late' | 'not-started' };

type Tally = Exclude<keyof Extract<RecordHostThrottleShadowResult, { outcome: 'recorded' }>, 'outcome'>;

const str = (maxLength: number): CodecSchema => ({ kind: 'string', maxLength });
const num = (): CodecSchema => ({ kind: 'number', min: 0 });
const int = (min = 0, max?: number): CodecSchema => ({
  kind: 'integer',
  min,
  ...(max === undefined ? {} : { max }),
});
const bool: CodecSchema = { kind: 'boolean' };
const nullable = (of: CodecSchema): CodecSchema => ({ kind: 'nullable', of });
const optional = (of: CodecSchema): OptionalField => ({ optional: of });
const exact = (fields: CodecFields): ObjectSchema => ({ kind: 'object', exact: true, fields });
const enumeration = (values: readonly string[]): CodecSchema => ({ kind: 'enum', values });

function compiled(schemaId: string, schema: ObjectSchema | CodecSchema): Codec<unknown> {
  return createCodec(schemaId, schema as RootCodecSchema, CODEC_ENV) as unknown as Codec<unknown>;
}

const PRESSURE_REQUEST_SCHEMA = exact({
  paths: { kind: 'array', items: str(MAX_PATH_LENGTH), maxItems: MAX_PATHS },
  gateSlotLockDir: optional(str(MAX_PATH_LENGTH)),
  gateSlotCount: optional(int(1, MAX_GATE_SLOTS)),
});
const REQUEST_SCHEMA = exact({
  hosts: {
    kind: 'array',
    items: exact({
      hostName: str(128),
      configuredMaxLanes: int(0),
      pressure: PRESSURE_REQUEST_SCHEMA,
    }),
    maxItems: MAX_HOSTS,
  },
  nowIso: str(64),
  deadlineMs: optional(int(1, MAX_DEADLINE_MS)),
});

const PSI_SCHEMA = exact({
  someAvg10: nullable(num()), fullAvg10: nullable(num()),
  someAvg300: nullable(num()), fullAvg300: nullable(num()),
});
const BTRFS_SCHEMA = exact({
  commits: nullable(num()), lastCommitMs: nullable(num()), maxCommitMs: nullable(num()),
});
const GATE_SCHEMA = exact({
  heldSlots: nullable(num()), queueDepth: nullable(num()), oldestWaitSeconds: nullable(num()),
});

/**
 * The reservation's exact stored keys; legacy optional fields remain optional. The shared
 * reservation reader drops unknown keys and this pass refuses them, so it keeps its own schema.
 */
const RUNNER_KINDS = ['opencode', 'agy'] as const satisfies readonly RunnerKind[];
const RESERVATION_SCHEMA = exact({
  schemaVersion: optional({ kind: 'literal', value: INITIAL_RECORD_SCHEMA_VERSION }),
  id: str(256),
  attemptId: str(256),
  hostId: str(128),
  slotIndex: int(0),
  held: bool,
  seatTool: nullable(enumeration(RUNNER_KINDS)),
  hostName: optional(nullable(str(128))),
  hostKind: optional(nullable(enumeration(RUNNER_KINDS))),
  transport: optional(nullable(enumeration(['local', 'ssh']))),
  sshAlias: optional(nullable(str(128))),
  port: optional(nullable(int(0))),
  worktreePath: optional(nullable(str(4_096))),
  workOrderId: optional(nullable(str(256))),
  reservedAtIso: str(64),
  releasedAtIso: nullable(str(64)),
});

const REQUEST_CODEC = compiled('host-throttle-shadow.request', REQUEST_SCHEMA);
const RESERVATION_CODEC = compiled('host-throttle-shadow.reservation', RESERVATION_SCHEMA);
const RESERVATION_LIST_CODEC = listCodec(
  (item) => RESERVATION_CODEC.decode(item) as unknown as DecodeResult<CapacityReservationRecord>,
  MAX_ORPHAN_RESERVATION_SCAN,
);
const RUN_LIST_CODEC = listCodec((item) => recordResult(readLaneRunRecord(item)), MAX_RUN_SCAN);
const JOURNAL_LIST_CODEC = listCodec(
  (item) => recordResult(readLaneRunJournalEntryRecord(item)),
  MAX_RUN_JOURNAL_SCAN,
);

/** A domain reader's answer in the codec's result shape. */
function recordResult<T>(read: VersionedRecordRead<T>): DecodeResult<T> {
  return read.ok ? { ok: true, value: read.record } : { ok: false, reason: 'wrong-type', path: null };
}

/** Decode one element at a time, refusing any array over `cap` instead of cutting it. */
function listCodec<T>(decodeItem: (item: unknown) => DecodeResult<T>, cap: number): Codec<readonly T[]> {
  const decode = (input: unknown): DecodeResult<readonly T[]> => {
    const dense = readBoundedDenseArray(input, cap);
    if (dense === null) {
      return { ok: false, reason: 'out-of-bounds', path: null };
    }
    const items: T[] = [];
    for (const item of dense.array) {
      const decoded = decodeItem(item);
      if (!decoded.ok) {
        return decoded;
      }
      items.push(decoded.value);
    }
    return { ok: true, value: Object.freeze(items) };
  };
  return { schemaId: 'host-throttle-shadow.list', decode } as unknown as Codec<readonly T[]>;
}

/** Replace each unread marker, `'unknown'` or a number no row can hold (-0, not finite), with `null`. */
function normalizeUnread(value: unknown, depth: number): unknown {
  if (value === 'unknown' || Object.is(value, -0) || (typeof value === 'number' && !Number.isFinite(value))) {
    return null;
  }
  if (depth <= 0 || typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  // A null-prototype object keeps every key as an own data property, including `__proto__`.
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    out[key] = normalizeUnread(item, depth - 1);
  }
  return out;
}

/** Decode serialized text once at the boundary; every later read uses the decoded value. */
function decodeBoundary<T>(raw: unknown, codec: Codec<T>, maxBytes: number): T | null {
  try {
    const answer = typeof raw === 'string' || raw instanceof Uint8Array
      ? decodeJsonDocument(raw, codec, { maxBytes })
      : codec.decode(raw);
    return answer.ok ? (answer.value as T) : null;
  } catch {
    return null;
  }
}

function isSafePath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.includes('..') &&
    !value.includes('\\') &&
    !/[\0\r\n]/.test(value)
  );
}

function isValidHost({ hostName, pressure }: RecordHostThrottleShadowHost): boolean {
  const { paths, gateSlotLockDir } = pressure;
  return (
    isValidHostName(hostName) &&
    paths.length >= 1 &&
    paths.every(isSafePath) &&
    (gateSlotLockDir === undefined || isSafePath(gateSlotLockDir))
  );
}

function validateRequest(raw: unknown): ValidRequest | null {
  const decoded = decodeBoundary(raw, REQUEST_CODEC, REQUEST_MAX_BYTES) as RecordHostThrottleShadowRequest | null;
  if (decoded === null || !isZonedIsoDateTime(decoded.nowIso)) {
    return null;
  }
  const { hosts, nowIso, deadlineMs = DEFAULT_DEADLINE_MS } = decoded;
  const distinct = new Set(hosts.map((host) => host.hostName)).size === hosts.length;
  return hosts.length >= 1 && distinct && hosts.every(isValidHost) ? { hosts, nowIso, deadlineMs } : null;
}

/** The reading of one timely `ok` probe, or null for an unavailable or inconsistent answer. */
function readingOf(decoded: unknown): HostPressureReading | null {
  const probe = decoded as { outcome: string; reading?: HostPressureReading; reason?: string } | null;
  return probe?.outcome === 'ok' && probe.reason === undefined ? (probe.reading ?? null) : null;
}

function probeCodec(paths: readonly string[]): Codec<unknown> {
  const pathFields: Record<string, CodecSchema> = {};
  for (const path of paths) {
    pathFields[path] = nullable(num());
  }
  const codec = compiled('host-throttle-shadow.probe', exact({
    outcome: enumeration(['ok', 'unavailable']),
    reading: optional(exact({
      psi: exact({ cpu: PSI_SCHEMA, memory: PSI_SCHEMA, io: PSI_SCHEMA }),
      memAvailableBytes: nullable(num()),
      freeBytesByPath: exact(pathFields),
      btrfsCommitStats: nullable(BTRFS_SCHEMA),
      gateSlot: GATE_SCHEMA,
    })),
    reason: optional(enumeration(PROBE_REASONS)),
  }));
  return { schemaId: codec.schemaId, decode: (input) => codec.decode(normalizeUnread(input, NORMALIZE_DEPTH)) };
}

/** A signal in the range its row accepts; anything outside is unread, not capped. */
function signalOrNull(value: PressureValue<number>, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === 'number' && value >= 0 && value <= max ? value : null;
}

/** A PSI average is a percent from 0 to 100. */
const psiOrNull = (value: PressureValue<number>): number | null => signalOrNull(value, 100);

/** Pure mapping from one reading to the journal's signal shape; every unread field is null. */
function signalsOf(reading: HostPressureReading, paths: readonly string[]): HostThrottleShadowSignals {
  const freeBytes = (path: string): number | null => signalOrNull(reading.freeBytesByPath[path]);
  const worktreePath = paths.find((path) => path !== '/');
  const btrfs = reading.btrfsCommitStats;
  const gate = reading.gateSlot;
  return {
    memAvailableBytes: signalOrNull(reading.memAvailableBytes),
    psiCpuSome10: psiOrNull(reading.psi.cpu.someAvg10),
    psiCpuSome300: psiOrNull(reading.psi.cpu.someAvg300),
    psiCpuFull10: psiOrNull(reading.psi.cpu.fullAvg10),
    psiCpuFull300: psiOrNull(reading.psi.cpu.fullAvg300),
    psiMemorySome10: psiOrNull(reading.psi.memory.someAvg10),
    psiMemorySome300: psiOrNull(reading.psi.memory.someAvg300),
    psiMemoryFull10: psiOrNull(reading.psi.memory.fullAvg10),
    psiMemoryFull300: psiOrNull(reading.psi.memory.fullAvg300),
    psiIoSome10: psiOrNull(reading.psi.io.someAvg10),
    psiIoSome300: psiOrNull(reading.psi.io.someAvg300),
    psiIoFull10: psiOrNull(reading.psi.io.fullAvg10),
    psiIoFull300: psiOrNull(reading.psi.io.fullAvg300),
    worktreeFreeBytes: worktreePath === undefined ? null : freeBytes(worktreePath),
    rootFreeBytes: freeBytes('/'),
    // The last commit, never the since-mount maximum: one old slow commit must not latch a host.
    btrfsCommitMs: btrfs === 'unknown' || btrfs === null ? null : signalOrNull(btrfs.lastCommitMs),
    gateQueueDepth: signalOrNull(gate.queueDepth),
    gateWaitMs: typeof gate.oldestWaitSeconds === 'number' ? signalOrNull(gate.oldestWaitSeconds * 1000) : null,
    gateHeldSlots: signalOrNull(gate.heldSlots),
  };
}

function hasAnySignal(signals: HostThrottleShadowSignals): boolean {
  return Object.values(signals).some((signal) => signal !== null);
}

/** Unknown counts come first: a row must never show zeros that only mean the facts were not read. */
function reasonCodeOf(sampled: boolean, factsOk: boolean): HostThrottleShadowRow['reasonCode'] {
  if (!factsOk) {
    return 'facts-unavailable';
  }
  return sampled ? 'ok' : 'sample-unavailable';
}

/** Add one to `fields` for each host; false, and counts not to be used, when a host is not known. */
function addCounts(counts: Map<string, HostCounts>, hosts: Iterable<string | null>, fields: readonly CountField[]): boolean {
  for (const hostName of hosts) {
    if (hostName === null) return false;
    const next = { ...(counts.get(hostName) ?? ZERO_COUNTS) };
    for (const field of fields) next[field] += 1;
    counts.set(hostName, next);
  }
  return true;
}

/** The reservation's host, or null when the record names none (the older shape) or an invalid one. */
function hostOf({ hostName }: CapacityReservationRecord): string | null {
  return typeof hostName === 'string' && isValidHostName(hostName) ? hostName : null;
}

/** Hosts of each held reservation's attempt, null for an unknown one (`CapacityReservationRecord`). */
function hostsByAttemptOf(held: readonly CapacityReservationRecord[]): Map<string, Set<string | null>> {
  const byAttempt = new Map<string, Set<string | null>>();
  for (const record of held) {
    byAttempt.set(record.attemptId, (byAttempt.get(record.attemptId) ?? new Set()).add(hostOf(record)));
  }
  return byAttempt;
}

/**
 * Look-ahead gate demand: runs in a state before `gating` are future gate-slot demand, added to
 * the observed queue because gates run on the lane host itself. The order is the one declared by
 * `LANE_RUN_STATES` in `domain/value-objects/LaneRunState.vo.ts`; the rule is from the Design
 * section of `docs/planning/2026-12-02_adaptive-lane-admission.md`.
 */
function isBeforeGating(state: LaneRunStateValue): boolean {
  const index = LANE_RUN_STATES.indexOf(state);
  return index >= 0 && index < GATING_INDEX;
}

export class RecordHostThrottleShadowUseCase implements RecordHostThrottleShadowPort {
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly deps: RecordHostThrottleShadowDependencies) {
    this.setTimer = deps?.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = deps?.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = deps?.nowMs ?? (() => Date.now());
  }

  async recordHostThrottleShadow(request: RecordHostThrottleShadowRequest): Promise<RecordHostThrottleShadowResult> {
    try {
      return await this.record(request);
    } catch {
      return { outcome: 'refused', reasonCode: 'invalid-request' };
    }
  }

  private async record(raw: RecordHostThrottleShadowRequest): Promise<RecordHostThrottleShadowResult> {
    const valid = validateRequest(raw as unknown);
    if (valid === null) {
      return { outcome: 'refused', reasonCode: 'invalid-request' };
    }
    const deadline = this.startDeadline(valid.deadlineMs);
    try {
      return await this.recordWithinDeadline(valid, deadline);
    } finally {
      this.clear(deadline.timer);
    }
  }

  /** Start a timer and absolute deadline: one for the pass, and a shorter one for its fact reads. */
  private startDeadline(durationMs: number): Deadline {
    let resolveTimeout: (value: { readonly kind: 'late' }) => void = () => undefined;
    const timeout = new Promise<{ readonly kind: 'late' }>((resolve) => {
      resolveTimeout = resolve;
    });
    const deadline: Deadline = {
      durationMs,
      expiresAt: this.now() + durationMs,
      timeout,
      expired: false,
      timer: undefined,
    };
    deadline.timer = this.setTimer(() => {
      deadline.expired = true;
      resolveTimeout({ kind: 'late' });
    }, durationMs);
    return deadline;
  }

  /** The complete pass; slow fact reads leave the probes and appends at least half of its time. */
  private async recordWithinDeadline(
    { hosts, nowIso, deadlineMs }: ValidRequest,
    deadline: Deadline,
  ): Promise<RecordHostThrottleShadowResult> {
    const factsDeadline = this.startDeadline(Math.ceil(deadlineMs / 2));
    const facts = await this.readFacts(factsDeadline).finally(() => this.clear(factsDeadline.timer));
    const tallies = await Promise.all(hosts.map(async (host): Promise<readonly Tally[]> => {
      const sample = await this.sample(host.pressure, deadline);
      if (sample === 'not-started') return ['notSampled'];
      if (sample === 'late') return ['unavailable'];
      const row = this.rowOf(host, sample, facts, nowIso);
      const appended = await this.append(row, deadline);
      return hasAnySignal(row.signals) ? [appended] : ['unavailable', appended];
    }));
    const count = (tally: Tally): number => tallies.flat().filter((entry) => entry === tally).length;
    return {
      outcome: 'recorded',
      appended: count('appended'),
      unavailable: count('unavailable'),
      notSampled: count('notSampled'),
      appendRefused: count('appendRefused'),
      appendUnknown: count('appendUnknown'),
    };
  }

  private rowOf(
    host: RecordHostThrottleShadowHost,
    reading: HostPressureReading | null,
    facts: Facts,
    nowIso: string,
  ): HostThrottleShadowRow {
    const signals = reading === null ? NULL_SIGNALS : signalsOf(reading, host.pressure.paths);
    const counts = facts.ok ? (facts.byHost.get(host.hostName) ?? ZERO_COUNTS) : ZERO_COUNTS;
    return {
      kind: 'host-throttle-shadow',
      recordedAtIso: nowIso,
      hostName: host.hostName,
      configuredMaxLanes: host.configuredMaxLanes,
      activeRuns: counts.activeRuns,
      continuingPending: counts.continuingPending,
      lookAheadGateDemand: counts.lookAheadGateDemand,
      reasonCode: reasonCodeOf(hasAnySignal(signals), facts.ok),
      signals,
    };
  }

  /** The time left in the one operation-wide deadline, never more than its original budget. */
  private remainingMs(deadline: Deadline): number {
    if (deadline.expired) {
      return 0;
    }
    const remaining = deadline.expiresAt - this.now();
    if (remaining <= 0) {
      deadline.expired = true;
      return 0;
    }
    return Math.min(deadline.durationMs, remaining);
  }

  /** One dependency call bounded by the shared deadline; a late answer is ignored. */
  private async bounded<T>(deadline: Deadline, operation: () => Promise<T>): Promise<Bounded<T>> {
    if (this.remainingMs(deadline) <= 0) {
      return { kind: 'not-started' };
    }
    // Starts at once, and a synchronous throw becomes a rejection like any other failure.
    const pending = (async (): Promise<T> => operation())();
    pending.catch(() => undefined);
    try {
      const answer: Bounded<T> = await Promise.race([
        pending.then((value): Bounded<T> => ({ kind: 'value', value })),
        deadline.timeout,
      ]);
      return this.remainingMs(deadline) <= 0 ? { kind: 'late' } : answer;
    } catch {
      return { kind: this.remainingMs(deadline) <= 0 ? 'late' : 'failed' };
    }
  }

  /** Timer cleanup never turns a completed or failed read into an escaping error. */
  private clear(handle: unknown): void {
    try {
      this.clearTimer(handle);
    } catch {
      // The deadline result is already decided; cleanup cannot change it.
    }
  }

  /** One probe bounded by the shared deadline: its reading, or null for an unavailable one. */
  private async sample(
    request: HostPressureRequest,
    deadline: Deadline,
  ): Promise<HostPressureReading | null | 'late' | 'not-started'> {
    const answer = await this.bounded(deadline, () => this.deps.hostPressure.readHostPressure({ ...request }));
    if (answer.kind === 'value') {
      return readingOf(decodeBoundary(answer.value, probeCodec(request.paths), PROBE_MAX_BYTES));
    }
    return answer.kind === 'failed' ? null : answer.kind;
  }

  /** One append, never retried. One that is late may still commit, so it is unknown and not refused. */
  private async append(row: HostThrottleShadowRow, deadline: Deadline): Promise<Tally> {
    const answer = await this.bounded(deadline, () => this.deps.journal.append(row));
    if (answer.kind === 'late') return 'appendUnknown';
    const result: { readonly outcome?: unknown } | null = answer.kind === 'value' ? answer.value : null;
    return result?.outcome === 'appended' ? 'appended' : 'appendRefused';
  }

  /**
   * Derive the three counts from the conductor's own read-only facts, bounded by
   * `MAX_RUN_SCAN` and `MAX_ORPHAN_RESERVATION_SCAN` from `domain/orphan-reservations.ts`.
   * Any unreadable or over-bound list makes the counts unusable for the whole pass, and so does a
   * held reservation without a known host, unless every run that names its attempt has ended.
   *
   * - `activeRuns`: non-terminal runs holding a reservation on the host; terminal states from
   *   `domain/value-objects/LaneRunState.vo.ts` (`LANE_RUN_TERMINAL_STATES`).
   * - `continuingPending`: held reservations whose attempt no run names; held reservations from
   *   `domain/execution-records.ts` (`CapacityReservationRecord`), run attempts from
   *   `domain/lane-run-records.ts` (`LaneRunRecord.attemptIds`), following
   *   `ReapOrphanReservationsUseCase.readHeldAttemptIds`.
   * - `lookAheadGateDemand`: runs holding a reservation and in a state before `gating`; state
   *   order from `domain/value-objects/LaneRunState.vo.ts` (`LANE_RUN_STATES`) and run journal
   *   state from `domain/lane-run-journal.ts` (`laneRunJournalState`).
   */
  private async readFacts(deadline: Deadline): Promise<Facts> {
    const unavailable: Facts = { byHost: new Map(), ok: false };
    const reservationsRaw = await this.bounded(deadline, () => this.deps.executionJournal.listActiveReservations());
    if (reservationsRaw.kind !== 'value') return unavailable;
    const runsRaw = await this.bounded(deadline, () => this.deps.laneRunRepo.list());
    if (runsRaw.kind !== 'value') return unavailable;

    const reservations = decodeBoundary(reservationsRaw.value, RESERVATION_LIST_CODEC, FACTS_MAX_BYTES);
    const runs = decodeBoundary(runsRaw.value, RUN_LIST_CODEC, FACTS_MAX_BYTES);
    if (reservations === null || runs === null) return unavailable;

    const held = reservations.filter((record) => record.held);
    const runAttemptIds = new Set(runs.flatMap((run) => run.attemptIds));
    const pendingHosts = held.filter((record) => !runAttemptIds.has(record.attemptId)).map(hostOf);
    const counts = new Map<string, HostCounts>();
    const known = addCounts(counts, pendingHosts, ['continuingPending'])
      && await this.countRuns(runs, hostsByAttemptOf(held), counts, deadline);
    return known ? { byHost: counts, ok: true } : unavailable;
  }

  /** Add each run that has not ended to the counts of its hosts; false when a fact is not known. */
  private async countRuns(
    runs: readonly LaneRunRecord[],
    byAttempt: ReadonlyMap<string, ReadonlySet<string | null>>,
    counts: Map<string, HostCounts>,
    deadline: Deadline,
  ): Promise<boolean> {
    for (const run of runs) {
      const hostNames = new Set(run.attemptIds.flatMap((attemptId) => [...(byAttempt.get(attemptId) ?? [])]));
      if (hostNames.size === 0) continue;
      const entriesRaw = await this.bounded(deadline, () => this.deps.runJournal.listForRun(run.runId));
      if (entriesRaw.kind !== 'value') return false;
      const entries = decodeBoundary(entriesRaw.value, JOURNAL_LIST_CODEC, FACTS_MAX_BYTES);
      if (entries === null) return false;
      const state = laneRunJournalState(entries, run.runId);
      if (isTerminalLaneRunState(state)) continue;
      const fields: readonly CountField[] = isBeforeGating(state) ? ['activeRuns', 'lookAheadGateDemand'] : ['activeRuns'];
      if (!addCounts(counts, hostNames, fields)) return false;
    }
    return true;
  }
}
