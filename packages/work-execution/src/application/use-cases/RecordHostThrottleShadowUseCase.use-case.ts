/**
 * RecordHostThrottleShadowUseCase: one raw shadow row per lane host, once per conductor pass.
 *
 * The pass is observational. It reads each host's pressure through the host-pressure port and
 * derives three counts from the conductor's own facts, then appends one row per host to the shadow
 * journal within one shared deadline. A probe that is unavailable before the deadline is recorded
 * as `sample-unavailable` with every signal null. A probe that misses the deadline is counted as
 * unavailable and gets no row. Nothing here reads a row to admit, refuse, stop or delay a run,
 * and nothing is written to a run, its journal, a reservation or an attempt.
 *
 * The request and every dependency answer are decoded once at the boundary through a schema
 * (`createCodec` / `decodeJsonDocument`) or the bounded dense-array reader; every later read uses
 * the decoded value. Every schema is exact, nested records included, so an unknown key at any
 * depth refuses the answer instead of being dropped. Unread pressure signals arrive as
 * `'unknown'` or `null` and both decode to `null`, never to a healthy default.
 */

import {
  createCodec,
  decodeJsonDocument,
  isValidHostName,
  snapshotPlainData,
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
import type { HostPressureReading, PressureValue } from '../../domain/host-pressure-reading.js';
import { laneRunJournalState, LANE_RUN_JOURNAL_OUTCOMES, type LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { LANE_RUN_MAX_SEAT_INDEX } from '../../domain/lane-run-keys.js';
import {
  CI_UNREADABLE_COUNT_CAP,
  LANE_RUN_PARK_REASONS,
  LANE_RUN_REVIEW_RETRY_STEPS,
} from '../../domain/lane-run-records.js';
import { MAX_ORPHAN_RESERVATION_SCAN, MAX_RUN_SCAN } from '../../domain/orphan-reservations.js';
import { LANE_RUN_PARK_CLASSES } from '../../domain/park-class.js';
import { PARK_FINDINGS_MAX_COUNT } from '../../domain/park-findings-view.js';
import { readBoundedDenseArray } from '../../domain/plain-record-reads.js';
import {
  isTerminalLaneRunState,
  LANE_RUN_RESUMABLE_STATES,
  LANE_RUN_STATES,
  type LaneRunStateValue,
} from '../../domain/value-objects/LaneRunState.vo.js';
import type {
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

const SIGNAL_KEYS = [
  'memAvailableBytes',
  'psiCpuSome10',
  'psiCpuSome300',
  'psiCpuFull10',
  'psiCpuFull300',
  'psiMemorySome10',
  'psiMemorySome300',
  'psiMemoryFull10',
  'psiMemoryFull300',
  'psiIoSome10',
  'psiIoSome300',
  'psiIoFull10',
  'psiIoFull300',
  'worktreeFreeBytes',
  'rootFreeBytes',
  'btrfsCommitMs',
  'gateQueueDepth',
  'gateWaitMs',
  'gateHeldSlots',
] as const;

const ZERO_COUNTS = Object.freeze({ activeRuns: 0, continuingPending: 0, lookAheadGateDemand: 0 });

interface HostCounts {
  readonly activeRuns: number;
  readonly continuingPending: number;
  readonly lookAheadGateDemand: number;
}

type CountField = keyof HostCounts;

interface Facts {
  readonly byHost: ReadonlyMap<string, HostCounts>;
  readonly ok: boolean;
}

interface ValidHost {
  readonly hostName: string;
  readonly configuredMaxLanes: number;
  readonly pressure: HostPressureRequest;
}

interface ValidRequest {
  readonly hosts: readonly ValidHost[];
  readonly nowIso: string;
  readonly deadlineMs: number;
}

interface Deadline {
  readonly durationMs: number;
  readonly expiresAt: number;
  readonly timeout: Promise<{ readonly kind: 'timeout' }>;
  expired: boolean;
  timer: unknown;
}

type Bounded<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'failed' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'expired' };

type Sample =
  | { readonly kind: 'reading'; readonly reading: HostPressureReading }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'late' };

interface HostOutcome {
  readonly unavailable: boolean;
  readonly appended: boolean;
  readonly refused: boolean;
}

const str = (maxLength: number): CodecSchema => ({ kind: 'string', maxLength });
const num = (): CodecSchema => ({ kind: 'number', min: 0 });
const int = (min = 0, max?: number): CodecSchema => ({
  kind: 'integer',
  min,
  ...(max === undefined ? {} : { max }),
});
/** An integer of any value: an exit code may be negative. */
const anyInt = (): CodecSchema => ({ kind: 'integer' });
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

/** The reservation's exact stored keys; legacy optional fields remain optional. */
const RESERVATION_SCHEMA = exact({
  schemaVersion: optional(int(1)),
  id: str(256),
  attemptId: str(256),
  hostId: str(128),
  slotIndex: int(0),
  held: bool,
  seatTool: nullable(str(64)),
  hostName: optional(nullable(str(128))),
  hostKind: optional(nullable(str(64))),
  transport: optional(nullable(enumeration(['local', 'ssh']))),
  sshAlias: optional(nullable(str(128))),
  port: optional(nullable(int(0))),
  worktreePath: optional(nullable(str(4_096))),
  workOrderId: optional(nullable(str(256))),
  reservedAtIso: str(64),
  releasedAtIso: nullable(str(64)),
});

/**
 * The nested records a stored run carries: every one of them has its own exact
 * key set, so an unknown key inside `cursors`, `parked` or `lease` refuses the
 * read exactly like an unknown key at the top of the record. The key sets and
 * the field bounds come from the domain's own stored shapes
 * (`domain/entities/LaneRun.ts`, `domain/lane-run-records.ts`,
 * `domain/park-findings-view.ts`).
 */

/** The seat cursor of each role: a seat index or null, and never another key. */
const CURSORS_SCHEMA = exact({
  'first-pass': nullable(int(0, LANE_RUN_MAX_SEAT_INDEX)),
  fix: nullable(int(0, LANE_RUN_MAX_SEAT_INDEX)),
  review: nullable(int(0, LANE_RUN_MAX_SEAT_INDEX)),
});

/** One bounded park finding: exactly the five stored fields. */
const PARK_FINDING_SCHEMA = exact({
  findingId: str(128),
  severity: enumeration(['blocker', 'major', 'minor', 'nit']),
  summary: str(512),
  filePath: nullable(str(256)),
  line: nullable(int(0)),
});
const PARK_FINDINGS_SCHEMA: CodecSchema = {
  kind: 'array',
  items: PARK_FINDING_SCHEMA,
  maxItems: PARK_FINDINGS_MAX_COUNT,
};

/** The park record's exact keys; the findings snapshot and the class are optional. */
const PARKED_SCHEMA = exact({
  reason: enumeration(LANE_RUN_PARK_REASONS),
  qualifier: nullable(str(64)),
  parkedFrom: enumeration(LANE_RUN_RESUMABLE_STATES),
  questionId: nullable(str(256)),
  findings: optional(nullable(PARK_FINDINGS_SCHEMA)),
  class: optional(enumeration(LANE_RUN_PARK_CLASSES)),
});

/** The lease record's exact keys. */
const LEASE_SCHEMA = exact({
  holderId: str(256),
  fence: int(1),
  leaseUntilIso: str(64),
});

/** The review-transport retry record's exact keys; the first busy stamp is optional. */
const REVIEW_RETRY_SCHEMA = exact({
  step: enumeration(LANE_RUN_REVIEW_RETRY_STEPS),
  head12: str(64),
  count: int(0, 100),
  nextRetryAtIso: str(64),
  firstBusyAtIso: optional(str(64)),
});

/** The seat escalation record's exact keys. */
const SEAT_ESCALATION_SCHEMA = exact({
  seat: str(256),
  freshSession: { kind: 'literal', value: true },
  findings: PARK_FINDINGS_SCHEMA,
});

/** The unreadable-CI counter's exact keys; the first unknown stamp is optional. */
const CI_UNREADABLE_SCHEMA = exact({
  head12: str(64),
  count: int(0, CI_UNREADABLE_COUNT_CAP),
  firstUnknownAtIso: optional(str(64)),
});

/** The run's exact stored keys; every nested record carries its own exact keys. */
const RUN_SCHEMA = exact({
  version: int(1),
  runId: str(64),
  workOrderId: str(256),
  tier: int(1),
  seatPlanRef: str(256),
  cursors: CURSORS_SCHEMA,
  round: int(0),
  attemptIds: { kind: 'array', items: str(256), maxItems: 1_024 },
  prNumber: nullable(int(0)),
  parked: nullable(PARKED_SCHEMA),
  parkCount: int(0),
  lease: nullable(LEASE_SCHEMA),
  revision: int(0),
  runPolicyRevision: str(256),
  branchName: optional(str(256)),
  baseBranch: optional(str(64)),
  provenance: optional(enumeration(['started', 'adopted'])),
  fixRoundLimit: optional(int(1)),
  fanOut: optional(enumeration(['off', 'best-of-n'])),
  fanOutN: optional(int(0)),
  fanOutBudgetUsd: optional(num()),
  fanOutWinnerAttemptId: optional(nullable(str(256))),
  schemaVersion: optional(int(1)),
  reviewTransportRetry: optional(nullable(REVIEW_RETRY_SCHEMA)),
  seatEscalation: optional(nullable(SEAT_ESCALATION_SCHEMA)),
  ciUnreadable: optional(nullable(CI_UNREADABLE_SCHEMA)),
});

/** The premerge carry's exact keys; the path list is bounded by the codec's own cap. */
const CARRY_SCHEMA = exact({
  attemptId: str(256),
  fromHeadSha: str(64),
  toHeadSha: str(64),
  mainParentSha: str(64),
  mainRangeBaseSha: str(64),
  changedPaths: { kind: 'array', items: str(4_096), maxItems: 1_024 },
  decidedAtIso: str(64),
  reason: enumeration(['base-merge-clean']),
});

/** The gate failure's exact keys. */
const GATE_FAILURE_SCHEMA = exact({
  name: str(160),
  exitCode: nullable(anyInt()),
  cause: nullable(str(64)),
  durationMs: int(0),
  outputDigest: nullable(str(128)),
  outputTail: nullable(str(1_024)),
});

/** The run-journal entry's exact stored keys, including the optional recovery metadata. */
const JOURNAL_ENTRY_SCHEMA = exact({
  version: int(1),
  entryId: str(64),
  kind: enumeration(['intent', 'result', 'conduct']),
  key: nullable(str(512)),
  runId: nullable(str(64)),
  recordedAtIso: str(64),
  mode: nullable(str(64)),
  expectedRevision: nullable(int(0)),
  mintedId: nullable(str(256)),
  outcome: nullable(enumeration(LANE_RUN_JOURNAL_OUTCOMES)),
  reasonCode: nullable(str(128)),
  detail: nullable(str(256)),
  grantId: nullable(str(256)),
  state: nullable(enumeration(LANE_RUN_STATES)),
  schemaVersion: optional(int(1)),
  digest: optional(nullable(str(256))),
  reasonKind: optional(nullable(str(64))),
  linkedId: optional(nullable(str(256))),
  carry: optional(nullable(CARRY_SCHEMA)),
  gateFailure: optional(nullable(GATE_FAILURE_SCHEMA)),
});

const REQUEST_CODEC = compiled('host-throttle-shadow.request', REQUEST_SCHEMA);
const RESERVATION_LIST_CODEC = listCodec(compiled('host-throttle-shadow.reservation', RESERVATION_SCHEMA), MAX_ORPHAN_RESERVATION_SCAN);
const RUN_LIST_CODEC = listCodec(compiled('host-throttle-shadow.run', RUN_SCHEMA), MAX_RUN_SCAN);
const JOURNAL_LIST_CODEC = listCodec(compiled('host-throttle-shadow.journal-entry', JOURNAL_ENTRY_SCHEMA), MAX_RUN_JOURNAL_SCAN);

/** Decode one element at a time, refusing any array over `cap` instead of cutting it. */
function listCodec(element: Codec<unknown>, cap: number): Codec<unknown> {
  return {
    schemaId: 'host-throttle-shadow.list',
    decode(input: unknown): DecodeResult<unknown> {
      const dense = readBoundedDenseArray(input, cap);
      if (dense === null) {
        return { ok: false, reason: 'out-of-bounds', path: null };
      }
      const items: unknown[] = [];
      for (let index = 0; index < dense.length; index += 1) {
        const decoded = element.decode(dense.array[index]);
        if (!decoded.ok) {
          return decoded;
        }
        items.push(decoded.value);
      }
      return { ok: true, value: Object.freeze(items) as unknown };
    },
  } as unknown as Codec<unknown>;
}

/** Replace the reading's `'unknown'` signal marker with `null` inside the boundary decode. */
function normalizeUnknown(value: unknown, depth: number): unknown {
  if (value === 'unknown') {
    return null;
  }
  if (depth <= 0 || typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeUnknown(item, depth - 1));
  }
  // A null-prototype object keeps every key as an own data property, including `__proto__`.
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    out[key] = normalizeUnknown(item, depth - 1);
  }
  return out;
}

/** Normalize inside one codec boundary; `snapshotPlainData` runs before any property walk. */
function normalizedCodec(inner: Codec<unknown>): Codec<unknown> {
  return {
    schemaId: inner.schemaId,
    decode(input: unknown): DecodeResult<unknown> {
      const snap = snapshotPlainData(input, () => false);
      if (!snap.ok) {
        return snap;
      }
      return inner.decode(normalizeUnknown(snap.value, NORMALIZE_DEPTH));
    },
  } as unknown as Codec<unknown>;
}

/** Decode serialized text once at the boundary; every later read uses the decoded value. */
function decodeBoundary(
  raw: unknown,
  codec: Codec<unknown>,
  maxBytes: number,
  normalize = false,
): unknown | null {
  const active = normalize ? normalizedCodec(codec) : codec;
  try {
    const answer = typeof raw === 'string' || raw instanceof Uint8Array
      ? decodeJsonDocument(raw, active, { maxBytes })
      : active.decode(raw);
    return answer.ok ? answer.value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes('..') &&
    !value.includes('\\') &&
    !/[\0\r\n]/.test(value)
  );
}

function validatePressure(raw: unknown): HostPressureRequest | null {
  if (!isRecord(raw) || !Array.isArray(raw.paths) || raw.paths.length < 1) {
    return null;
  }
  const paths: string[] = [];
  for (const candidate of raw.paths) {
    if (!isSafePath(candidate)) {
      return null;
    }
    paths.push(candidate);
  }
  const lockDir = raw.gateSlotLockDir;
  if (lockDir !== undefined && !isSafePath(lockDir)) {
    return null;
  }
  const slotCount = raw.gateSlotCount;
  return {
    paths,
    ...(lockDir === undefined ? {} : { gateSlotLockDir: lockDir }),
    ...(slotCount === undefined ? {} : { gateSlotCount: slotCount as number }),
  };
}

function validateHost(raw: unknown): ValidHost | null {
  if (!isRecord(raw)) {
    return null;
  }
  const hostName = raw['hostName'];
  const configuredMaxLanes = raw['configuredMaxLanes'];
  const pressure = validatePressure(raw['pressure']);
  if (
    typeof hostName !== 'string' ||
    !isValidHostName(hostName) ||
    typeof configuredMaxLanes !== 'number' ||
    pressure === null
  ) {
    return null;
  }
  return { hostName, configuredMaxLanes, pressure };
}

function validateRequest(raw: unknown): ValidRequest | null {
  const decoded = decodeBoundary(raw, REQUEST_CODEC, REQUEST_MAX_BYTES, true);
  if (!isRecord(decoded)) {
    return null;
  }
  const hostsRaw = decoded['hosts'];
  const nowIso = decoded['nowIso'];
  const deadlineMs = decoded['deadlineMs'];
  if (!Array.isArray(hostsRaw) || hostsRaw.length < 1 || !isZonedIsoDateTime(nowIso)) {
    return null;
  }
  const names = new Set<string>();
  const hosts: ValidHost[] = [];
  for (const entry of hostsRaw) {
    const host = validateHost(entry);
    if (host === null || names.has(host.hostName)) {
      return null;
    }
    names.add(host.hostName);
    hosts.push(host);
  }
  return {
    hosts,
    nowIso,
    deadlineMs: typeof deadlineMs === 'number' ? deadlineMs : DEFAULT_DEADLINE_MS,
  };
}

/** The reading of one timely `ok` probe, or null for an unavailable or inconsistent answer. */
function readingOf(decoded: unknown): HostPressureReading | null {
  if (!isRecord(decoded)) {
    return null;
  }
  const reading = decoded['reading'];
  const valid =
    decoded['outcome'] === 'ok' &&
    decoded['reason'] === undefined &&
    isRecord(reading);
  return valid ? (reading as unknown as HostPressureReading) : null;
}

function probeCodec(paths: readonly string[]): Codec<unknown> {
  const pathFields: Record<string, CodecSchema> = {};
  for (const path of paths) {
    pathFields[path] = nullable(num());
  }
  return compiled('host-throttle-shadow.probe', exact({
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
}

function numericOrNull(value: PressureValue<number>): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A PSI average is a percent from 0 to 100; an out-of-range reading is unread, not capped. */
function psiOrNull(value: PressureValue<number>): number | null {
  const number = numericOrNull(value);
  return number === null || number > 100 ? null : number;
}

function waitMsOrNull(seconds: PressureValue<number>): number | null {
  const number = numericOrNull(seconds);
  if (number === null) {
    return null;
  }
  const milliseconds = number * 1000;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

/** Pure mapping from one reading to the journal's signal shape; every unread field is null. */
function signalsOf(reading: HostPressureReading, paths: readonly string[]): HostThrottleShadowSignals {
  const freeBytes = (path: string): number | null => numericOrNull(reading.freeBytesByPath[path]);
  const worktreePath = paths.find((path) => path !== '/');
  const btrfs = reading.btrfsCommitStats;
  const gate = reading.gateSlot;
  return {
    memAvailableBytes: numericOrNull(reading.memAvailableBytes),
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
    btrfsCommitMs: btrfs === 'unknown' || btrfs === null ? null : numericOrNull(btrfs.lastCommitMs),
    gateQueueDepth: numericOrNull(gate.queueDepth),
    gateWaitMs: waitMsOrNull(gate.oldestWaitSeconds),
    gateHeldSlots: numericOrNull(gate.heldSlots),
  };
}

/** Every signal is null: an unavailable sample never carries a healthy default. */
function nullSignals(): HostThrottleShadowSignals {
  const out: Record<string, null> = {};
  for (const key of SIGNAL_KEYS) {
    out[key] = null;
  }
  return out as unknown as HostThrottleShadowSignals;
}

function hasAnySignal(signals: HostThrottleShadowSignals): boolean {
  return SIGNAL_KEYS.some((key) => signals[key] !== null);
}

function reasonCodeOf(unavailable: boolean, factsOk: boolean): 'sample-unavailable' | 'ok' | 'facts-unavailable' {
  if (unavailable) {
    return 'sample-unavailable';
  }
  return factsOk ? 'ok' : 'facts-unavailable';
}

function addCount(
  counts: Map<string, HostCounts>,
  hostName: string,
  field: CountField,
  amount: number,
): void {
  const current = counts.get(hostName) ?? { ...ZERO_COUNTS };
  counts.set(hostName, { ...current, [field]: current[field] + amount });
}

/** Host of each held reservation's attempt, from `domain/execution-records.ts` (`CapacityReservationRecord`). */
function hostByAttemptOf(reservations: readonly unknown[]): Map<string, string> {
  const byAttempt = new Map<string, string>();
  for (const record of reservations) {
    if (!isRecord(record) || record['held'] !== true) {
      continue;
    }
    const attemptId = record['attemptId'];
    const hostName = record['hostName'];
    if (
      typeof attemptId === 'string' &&
      typeof hostName === 'string' &&
      isValidHostName(hostName) &&
      !byAttempt.has(attemptId)
    ) {
      byAttempt.set(attemptId, hostName);
    }
  }
  return byAttempt;
}

/** Every host of a run's attempts that still hold a reservation. */
function hostsOfRun(run: unknown, byAttempt: ReadonlyMap<string, string>): ReadonlySet<string> {
  const hosts = new Set<string>();
  if (!isRecord(run) || !Array.isArray(run['attemptIds'])) {
    return hosts;
  }
  for (const attemptId of run['attemptIds']) {
    if (typeof attemptId === 'string') {
      const hostName = byAttempt.get(attemptId);
      if (hostName !== undefined) {
        hosts.add(hostName);
      }
    }
  }
  return hosts;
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
      return await this.recordWithinDeadline(valid.hosts, valid.nowIso, deadline);
    } finally {
      this.clear(deadline.timer);
    }
  }

  /** Start the one timer and absolute deadline shared by every read, probe and append. */
  private startDeadline(durationMs: number): Deadline {
    let resolveTimeout: (value: { readonly kind: 'timeout' }) => void = () => undefined;
    const timeout = new Promise<{ readonly kind: 'timeout' }>((resolve) => {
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
      resolveTimeout({ kind: 'timeout' });
    }, durationMs);
    return deadline;
  }

  /** The complete pass, bounded by the one shared deadline. */
  private async recordWithinDeadline(
    hosts: readonly ValidHost[],
    nowIso: string,
    deadline: Deadline,
  ): Promise<RecordHostThrottleShadowResult> {
    const facts = await this.readFacts(deadline);
    const outcomes = await Promise.all(hosts.map(async (host): Promise<HostOutcome> => {
      const sample = await this.sample(host.pressure, deadline);
      if (sample.kind === 'late') {
        return { unavailable: true, appended: false, refused: false };
      }
      const row = this.rowOf(host, sample, facts, nowIso);
      const appended = await this.append(row, deadline);
      return {
        unavailable: sample.kind === 'unavailable' || !hasAnySignal(row.signals),
        appended: appended === 'appended',
        refused: appended === 'refused',
      };
    }));

    let appended = 0;
    let unavailable = 0;
    let appendRefused = 0;
    for (const outcome of outcomes) {
      if (outcome.unavailable) unavailable += 1;
      if (outcome.appended) appended += 1;
      if (outcome.refused) appendRefused += 1;
    }
    return { outcome: 'recorded', appended, unavailable, appendRefused };
  }

  private rowOf(
    host: ValidHost,
    sample: Sample,
    facts: Facts,
    nowIso: string,
  ): HostThrottleShadowRow {
    const reading = sample.kind === 'reading' ? sample.reading : null;
    const signals = reading === null ? nullSignals() : signalsOf(reading, host.pressure.paths);
    const unavailable = reading === null || !hasAnySignal(signals);
    const reasonCode = reasonCodeOf(unavailable, facts.ok);
    const counts = facts.ok ? (facts.byHost.get(host.hostName) ?? ZERO_COUNTS) : ZERO_COUNTS;
    return {
      kind: 'host-throttle-shadow',
      recordedAtIso: nowIso,
      hostName: host.hostName,
      configuredMaxLanes: host.configuredMaxLanes,
      activeRuns: counts.activeRuns,
      continuingPending: counts.continuingPending,
      lookAheadGateDemand: counts.lookAheadGateDemand,
      reasonCode,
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
      return { kind: 'expired' };
    }
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(operation());
    } catch {
      return { kind: 'failed' };
    }
    pending.catch(() => undefined);
    try {
      const answer: Bounded<T> = await Promise.race([
        pending.then((value): { readonly kind: 'value'; readonly value: T } => ({ kind: 'value', value })),
        deadline.timeout,
      ]);
      if (answer.kind === 'timeout') {
        deadline.expired = true;
        return answer;
      }
      if (this.remainingMs(deadline) <= 0) {
        return { kind: 'expired' };
      }
      return answer;
    } catch {
      return { kind: 'failed' };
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

  /** One probe bounded by the shared deadline. A late probe never causes an append. */
  private async sample(request: HostPressureRequest, deadline: Deadline): Promise<Sample> {
    const answer = await this.bounded(deadline, () => this.deps.hostPressure.readHostPressure(request));
    if (answer.kind === 'expired' || answer.kind === 'timeout') {
      return { kind: 'late' };
    }
    if (answer.kind === 'failed') {
      return { kind: 'unavailable' };
    }
    const reading = readingOf(decodeBoundary(answer.value, probeCodec(request.paths), PROBE_MAX_BYTES, true));
    return reading === null ? { kind: 'unavailable' } : { kind: 'reading', reading };
  }

  /** A refused, throwing or timed-out journal append is counted; it is never retried. */
  private async append(row: HostThrottleShadowRow, deadline: Deadline): Promise<'appended' | 'refused'> {
    const answer = await this.bounded(deadline, () => this.deps.journal.append(row));
    if (answer.kind !== 'value') {
      return 'refused';
    }
    return answer.value.outcome === 'appended' ? 'appended' : 'refused';
  }

  /**
   * Derive the three counts from the conductor's own read-only facts, bounded by
   * `MAX_RUN_SCAN` and `MAX_ORPHAN_RESERVATION_SCAN` from `domain/orphan-reservations.ts`.
   * Any unreadable or over-bound list makes the counts unusable for the whole pass.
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
    if (!Array.isArray(reservations) || !Array.isArray(runs)) return unavailable;

    const byAttempt = hostByAttemptOf(reservations);
    const runAttemptIds = new Set<string>();
    for (const run of runs) {
      if (!isRecord(run) || !Array.isArray(run['attemptIds'])) return unavailable;
      for (const id of run['attemptIds']) {
        if (typeof id === 'string') runAttemptIds.add(id);
      }
    }
    const counts = this.continuingPendingOf(reservations, runAttemptIds);
    return this.countRuns(runs, byAttempt, counts, deadline);
  }

  private continuingPendingOf(
    reservations: readonly unknown[],
    runAttemptIds: ReadonlySet<string>,
  ): Map<string, HostCounts> {
    const counts = new Map<string, HostCounts>();
    for (const record of reservations) {
      if (!isRecord(record) || record['held'] !== true) continue;
      const attemptId = record['attemptId'];
      const hostName = record['hostName'];
      if (typeof attemptId !== 'string' || runAttemptIds.has(attemptId)) continue;
      if (typeof hostName !== 'string' || !isValidHostName(hostName)) continue;
      addCount(counts, hostName, 'continuingPending', 1);
    }
    return counts;
  }

  /** Add each host-bound run to its host's active and look-ahead counts from its journal state. */
  private async countRuns(
    runs: readonly unknown[],
    byAttempt: ReadonlyMap<string, string>,
    counts: Map<string, HostCounts>,
    deadline: Deadline,
  ): Promise<Facts> {
    for (const run of runs) {
      const hostNames = hostsOfRun(run, byAttempt);
      if (hostNames.size === 0) continue;
      const runId = (run as Record<string, unknown>)['runId'];
      if (typeof runId !== 'string') return { byHost: new Map(), ok: false };
      const entriesRaw = await this.bounded(deadline, () => this.deps.runJournal.listForRun(runId));
      if (entriesRaw.kind !== 'value') return { byHost: new Map(), ok: false };
      const entries = decodeBoundary(entriesRaw.value, JOURNAL_LIST_CODEC, FACTS_MAX_BYTES);
      if (!Array.isArray(entries)) return { byHost: new Map(), ok: false };
      const state = laneRunJournalState(entries as unknown as readonly LaneRunJournalEntryRecord[], runId);
      for (const hostName of hostNames) {
        if (!isTerminalLaneRunState(state)) addCount(counts, hostName, 'activeRuns', 1);
        if (isBeforeGating(state)) addCount(counts, hostName, 'lookAheadGateDemand', 1);
      }
    }
    return { byHost: counts, ok: true };
  }
}
