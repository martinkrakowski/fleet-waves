/**
 * PF3: the pass timing record. One conductor pass's wall time and a
 * per-phase breakdown (milliseconds spent, remote executor calls and GitHub
 * commands made), stored beside the pass trace. Pure: no clock, no I/O, never
 * throws. A stored timing that does not read cleanly is dropped by the trace
 * reader, never guessed. Only fixed tokens and non-negative integers are
 * carried.
 */

export const CONDUCTOR_PASS_PHASES = [
  'decide',
  'gate-poll',
  'diff-check',
  'pr-ops',
  'collect',
  'remote-probe',
] as const;
export type ConductorPassPhase = (typeof CONDUCTOR_PASS_PHASES)[number];

import { isPlainRecordObject } from './record-schema-version.js';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';

const MAX_COUNT = 1_000_000_000;

export const CONDUCTOR_GATE_POLL_SOURCES = ['brief-manifest-reread', 'batched-status', 'diff-predicate', 'receipt-reads'] as const;
export type ConductorGatePollSource = (typeof CONDUCTOR_GATE_POLL_SOURCES)[number];

/** Timing for one gate-poll source: remote call count and wall-clock ms. */
export interface ConductorGatePollSourceTiming {
  readonly source: ConductorGatePollSource;
  readonly remoteCalls: number;
  readonly ms: number;
}

/** Per-phase remote-call duration summary (milliseconds, rounded). */
export interface RemoteCallDurationSummary {
  readonly sumMs: number;
  readonly p50Ms: number;
  readonly maxMs: number;
}

export interface ConductorPassPhaseTiming {
  readonly phase: ConductorPassPhase;
  readonly ms: number;
  /** Remote executor calls made while this phase was active. */
  readonly remoteCalls: number;
  /** Host agent verb calls made while this phase was active; absent in older stored timings, which read as 0. */
  readonly verbCalls?: number;
  /** Verb calls that fell back to the older command path; absent reads as 0. */
  readonly verbFallbacks?: number;
  /** Verb answers that differed from the older command path's; absent reads as 0. */
  readonly shadowMismatches?: number;
  /**
   * GitHub commands started while this phase was active; absent when the phase
   * started none, so a timing without GitHub commands reads exactly as it did
   * before the counter existed.
   */
  readonly forgeCalls?: number;
  /** Wall-time summary of those calls; sums per-call wall time (overlapping calls can exceed the phase ms); absent when none recorded. */
  readonly remoteCallMs?: RemoteCallDurationSummary;
  /**
   * Wall time of whole-file state reads in this phase, summed over concurrent work; absent when none or not
   * recorded. Each figure is rounded on its own, so the phases can differ from the per-file totals by a few ms.
   */
  readonly stateReadMs?: number;
  /** Wall time of state writes in this phase, summed the same way; absent when none or not recorded. */
  readonly stateWriteMs?: number;
  /** Wall time writers in this phase waited for a store lock, summed the same way; absent when none or not recorded. */
  readonly lockWaitMs?: number;
}

/** The state files whose reads, writes and lock waits a pass measures. */
export const CONDUCTOR_STATE_READ_FILES = ['attempts', 'run-journal', 'lane-runs', 'assessments'] as const;
export type ConductorStateReadFile = (typeof CONDUCTOR_STATE_READ_FILES)[number];

/** Reads, writes or lock waits of one state file during a pass: how many, and their summed wall time (milliseconds, rounded). */
export interface ConductorStateReadTiming {
  readonly file: ConductorStateReadFile;
  readonly count: number;
  readonly totalMs: number;
}

export interface ConductorPassTiming {
  readonly durationMs: number;
  /** Every phase, in `CONDUCTOR_PASS_PHASES` order. */
  readonly phases: readonly ConductorPassPhaseTiming[];
  /** Whole-file state reads made during the pass, one entry per file read at least once; absent when none or not recorded. */
  readonly stateReads?: readonly ConductorStateReadTiming[];
  /** State writes made during the pass, one entry per file written at least once; absent when none or not recorded. */
  readonly stateWrites?: readonly ConductorStateReadTiming[];
  /** Store lock acquisitions made during the pass and the time they waited, one entry per file; absent when none or not recorded. */
  readonly lockWaits?: readonly ConductorStateReadTiming[];
  /** Gate-poll source timings, one entry per source in `CONDUCTOR_GATE_POLL_SOURCES` order; omitted when absent or empty. */
  readonly gatePollSources?: readonly ConductorGatePollSourceTiming[];
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
}

function isPhase(value: unknown): value is ConductorPassPhase {
  return typeof value === 'string' && (CONDUCTOR_PASS_PHASES as readonly string[]).includes(value);
}

/**
 * Reads a remote-call duration summary. Every field must already be a count
 * (a number, never coerced from another type); anything else is undefined.
 */
function readRemoteCallMs(value: unknown): RemoteCallDurationSummary | undefined {
  if (!isPlainRecordObject(value)) {
    return undefined;
  }
  const record: Record<string, unknown> = value;
  const { sumMs, p50Ms, maxMs } = record;
  if (!isCount(sumMs) || !isCount(p50Ms) || !isCount(maxMs)) {
    return undefined;
  }
  return { sumMs, p50Ms, maxMs };
}

/** Rounds each field of a live summary (numbers only), then validates it as a stored one. */
function roundedRemoteCallMs(value: RemoteCallDurationSummary): RemoteCallDurationSummary | undefined {
  const round = (n: unknown): unknown => (typeof n === 'number' ? Math.round(n) : n);
  return readRemoteCallMs({ sumMs: round(value.sumMs), p50Ms: round(value.p50Ms), maxMs: round(value.maxMs) });
}

function isStateReadFile(value: unknown): value is ConductorStateReadFile {
  return typeof value === 'string' && (CONDUCTOR_STATE_READ_FILES as readonly string[]).includes(value);
}

const GATE_POLL_SOURCE_KEYS: readonly string[] = ['source', 'remoteCalls', 'ms'];

function isGatePollSource(value: unknown): value is ConductorGatePollSource {
  return typeof value === 'string' && (CONDUCTOR_GATE_POLL_SOURCES as readonly string[]).includes(value);
}

/**
 * Validates a snapshotted gate-poll source list: an array of at most one entry
 * per source token, each exactly `{ source, remoteCalls, ms }`. Both live and
 * stored readings must already be non-negative integers within `MAX_COUNT`:
 * the recorder rounds at accumulation time, so the builder never clamps a
 * negative into a zero, never rounds a fraction, and never coerces a wrong
 * type into a zero. Anything invalid is undefined.
 */
function readGatePollSources(value: unknown): readonly ConductorGatePollSourceTiming[] | undefined {
  if (!Array.isArray(value) || value.length > CONDUCTOR_GATE_POLL_SOURCES.length) {
    return undefined;
  }
  const seen = new Set<ConductorGatePollSource>();
  const out: ConductorGatePollSourceTiming[] = [];
  for (const item of value as unknown[]) {
    if (!isPlainRecordObject(item)) {
      return undefined;
    }
    const record: Record<string, unknown> = item;
    const keys = Object.keys(record);
    if (keys.length !== GATE_POLL_SOURCE_KEYS.length || !keys.every((key) => GATE_POLL_SOURCE_KEYS.includes(key))) {
      return undefined;
    }
    const { source, remoteCalls, ms } = record;
    if (!isGatePollSource(source) || seen.has(source) || !isCount(remoteCalls) || !isCount(ms)) {
      return undefined;
    }
    seen.add(source);
    out.push({ source, remoteCalls, ms });
  }
  return out;
}

/**
 * Whether a snapshot refusal is confined to the record's `gatePollSources`
 * field. The snapshot builds its paths from the root record, so only that
 * field's own refusals (`gatePollSources`, `gatePollSources[i]`, deeper) match;
 * a root-level refusal (a Proxy root, a non-plain root, a hostile root getter)
 * has a different or null path and never matches.
 */
function isGatePollSourcesRefusalPath(path: string | null): boolean {
  return path !== null
    && (path === 'gatePollSources' || path.startsWith('gatePollSources.') || path.startsWith('gatePollSources['));
}

/**
 * Copies a plain record without its `gatePollSources` key. The caller only
 * gets here after `snapshotPlainData` refused the raw record with a refusal
 * path inside `gatePollSources` — so the copy is over a shape the snapshot
 * already walked into, never over a Proxy.
 *
 * Every own property (including the hostile `gatePollSources`) is carried
 * over by descriptor alone: no value is read here, so no getter can run —
 * not even a sibling getter the first snapshot never descriptor-checked,
 * because it stopped at the `gatePollSources` refusal before reaching a
 * later key. The copy is snapshotted again before any further read, and that
 * retry descriptor-checks and reads every remaining property itself,
 * refusing an accessor, a symbol key or a hidden key exactly as it would
 * have on the original record (a null-prototype copy keeps every own key an
 * own data or accessor descriptor, never an inherited one).
 */
function recordWithoutGatePollSources(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  try {
    const descriptors = Object.getOwnPropertyDescriptors(raw) as Record<string, PropertyDescriptor>;
    delete descriptors.gatePollSources;
    return Object.create(null, descriptors) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const STATE_READ_KEYS: readonly string[] = ['file', 'count', 'totalMs'];

/**
 * Validates a snapshotted state-read, state-write or lock-wait list: an array of at most one entry per
 * file token, each exactly `{ file, count, totalMs }`. `round` rounds the
 * numeric fields first (live readings); anything invalid is undefined.
 */
function readStateReads(value: unknown, round: boolean): readonly ConductorStateReadTiming[] | undefined {
  if (!Array.isArray(value) || value.length > CONDUCTOR_STATE_READ_FILES.length) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: ConductorStateReadTiming[] = [];
  for (const item of value as unknown[]) {
    if (!isPlainRecordObject(item)) {
      return undefined;
    }
    const entry: Record<string, unknown> = item;
    const keys = Object.keys(entry);
    if (keys.length !== STATE_READ_KEYS.length || !keys.every((key) => STATE_READ_KEYS.includes(key))) {
      return undefined;
    }
    const { file, count, totalMs } = entry;
    if (!isStateReadFile(file) || seen.has(file) || typeof count !== 'number' || typeof totalMs !== 'number') {
      return undefined;
    }
    const readCount = round ? Math.max(0, Math.round(count)) : count;
    const readTotalMs = round ? Math.max(0, Math.round(totalMs)) : totalMs;
    if (!isCount(readCount) || !isCount(readTotalMs)) {
      return undefined;
    }
    seen.add(file);
    out.push({ file, count: readCount, totalMs: readTotalMs });
  }
  return out;
}

interface PhaseReading {
  readonly ms: number;
  readonly remoteCalls: number;
  readonly verbCalls?: number;
  readonly verbFallbacks?: number;
  readonly shadowMismatches?: number;
  readonly forgeCalls?: number;
  readonly remoteCallMs?: RemoteCallDurationSummary;
  readonly stateReadMs?: number;
  readonly stateWriteMs?: number;
  readonly lockWaitMs?: number;
}

interface StateCostFields {
  readonly stateReadMs?: number;
  readonly stateWriteMs?: number;
  readonly lockWaitMs?: number;
}

/** The state-cost fields of one phase, live (rounded) or stored; an absent or malformed field is left out on its own. */
function stateCostFieldsOf(phase: Readonly<Record<string, unknown>> | StateCostFields | undefined, round: boolean): StateCostFields {
  const one = (value: unknown): number | undefined => {
    const count = round && typeof value === 'number' ? Math.round(value) : value;
    return isCount(count) ? count : undefined;
  };
  const stateReadMs = one(phase?.stateReadMs);
  const stateWriteMs = one(phase?.stateWriteMs);
  const lockWaitMs = one(phase?.lockWaitMs);
  return {
    ...(stateReadMs === undefined ? {} : { stateReadMs }),
    ...(stateWriteMs === undefined ? {} : { stateWriteMs }),
    ...(lockWaitMs === undefined ? {} : { lockWaitMs }),
  };
}

interface VerbCounts {
  readonly verbCalls: number;
  readonly verbFallbacks: number;
  readonly shadowMismatches: number;
}

/**
 * The GitHub command count of one phase reading: absent when the reading
 * carries none, when the count is 0 (the count is left out entirely, so a
 * timing without GitHub commands reads exactly as it did before the counter
 * existed) or when the value is not a count. A live reading rounds a
 * fraction first; a stored one is taken as it is, so a `null`, a negative
 * number, a fraction or a wrong type costs only the count and never the
 * timing.
 */
function forgeCallsOf(value: unknown, round: boolean): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const count = round && typeof value === 'number' ? Math.round(value) : value;
  if (!isCount(count)) {
    return undefined;
  }
  return count === 0 ? undefined : count;
}

/** Live verb counts of one reading: absent is 0, fractions round, anything negative, non-numeric or over the cap is undefined. */
function liveVerbCounts(reading: PhaseReading | undefined): VerbCounts | undefined {
  const one = (value: unknown): number | undefined => {
    if (value === undefined) {
      return 0;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return undefined;
    }
    const rounded = Math.round(value);
    return rounded >= 0 && isCount(rounded) ? rounded : undefined;
  };
  const verbCalls = one(reading?.verbCalls);
  const verbFallbacks = one(reading?.verbFallbacks);
  const shadowMismatches = one(reading?.shadowMismatches);
  return verbCalls === undefined || verbFallbacks === undefined || shadowMismatches === undefined
    ? undefined
    : { verbCalls, verbFallbacks, shadowMismatches };
}

interface PassStart {
  readonly snapped: Readonly<Partial<Record<ConductorPassPhase, PhaseReading>>>;
  readonly total: number;
}

/**
 * Snapshots the readings and validates the pass duration, in today's order:
 * the snapshot and its plain-record check first, then the duration checks.
 * Null refuses.
 */
function passStartOf(
  readings: Readonly<Partial<Record<ConductorPassPhase, PhaseReading>>>,
  durationMs: number,
  isProxy: IsProxy,
): PassStart | null {
  const snap = snapshotPlainData(readings, isProxy);
  if (!snap.ok || !isPlainRecordObject(snap.value)) {
    return null;
  }
  const snapped = snap.value as Readonly<Partial<Record<ConductorPassPhase, PhaseReading>>>;
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 || !isCount(Math.round(durationMs))) {
    return null;
  }
  return { snapped, total: Math.round(durationMs) };
}

interface PhaseFields extends VerbCounts, StateCostFields {
  readonly ms: number;
  readonly remoteCalls: number;
  readonly forgeCalls?: number;
  readonly remoteCallMs?: RemoteCallDurationSummary;
}

/**
 * Validates one non-decide phase reading in today's read order: ms,
 * remoteCalls, the verb counts, then remoteCallMs. Null refuses; a malformed
 * remoteCallMs or state-cost field is only dropped.
 */
function livePhaseFieldsOf(reading: PhaseReading | undefined): PhaseFields | null {
  const ms = reading === undefined ? 0 : Math.max(0, Math.round(reading.ms));
  const calls = reading === undefined ? 0 : Math.max(0, Math.round(reading.remoteCalls));
  if (!isCount(ms) || !isCount(calls)) {
    return null;
  }
  const verbs = liveVerbCounts(reading);
  if (verbs === undefined) {
    return null;
  }
  const forgeCalls = forgeCallsOf(reading?.forgeCalls, true);
  const remoteCallMs = reading?.remoteCallMs === undefined ? undefined : roundedRemoteCallMs(reading.remoteCallMs);
  return {
    ms,
    remoteCalls: calls,
    ...verbs,
    ...(forgeCalls === undefined ? {} : { forgeCalls }),
    ...(remoteCallMs === undefined ? {} : { remoteCallMs }),
    ...stateCostFieldsOf(reading, true),
  };
}

/**
 * Builds the decide entry after the phase loop, reading remoteCallMs, the verb
 * counts and remoteCalls in today's order. Null refuses.
 */
function decidePhaseTimingOf(
  reading: PhaseReading | undefined,
  total: number,
  accounted: number,
): ConductorPassPhaseTiming | null {
  const remoteCallMs = reading?.remoteCallMs === undefined ? undefined : roundedRemoteCallMs(reading.remoteCallMs);
  const verbs = liveVerbCounts(reading);
  if (verbs === undefined) {
    return null;
  }
  const forgeCalls = forgeCallsOf(reading?.forgeCalls, true);
  return {
    phase: 'decide',
    ms: Math.max(0, total - accounted),
    remoteCalls: reading === undefined ? 0 : Math.max(0, Math.round(reading.remoteCalls)),
    ...verbs,
    ...(forgeCalls === undefined ? {} : { forgeCalls }),
    ...(remoteCallMs === undefined ? {} : { remoteCallMs }),
    ...stateCostFieldsOf(reading, true),
  };
}

/**
 * Snapshots and reads the optional gate-poll source list, sorted into
 * CONDUCTOR_GATE_POLL_SOURCES order. Undefined when absent, null refuses.
 */
function sortedGatePollSourcesOf(
  value: readonly ConductorGatePollSourceTiming[] | undefined,
  isProxy: IsProxy,
): readonly ConductorGatePollSourceTiming[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  // A gate-poll source list is its own argument, so it is snapshotted on its
  // own. Any invalid input (non-array, sparse, hostile, malformed entry)
  // refuses the whole timing with null, exactly like an invalid stateReads
  // list does; the snapshot value is an array, so it goes straight to
  // `readGatePollSources` (an array is not a plain record object).
  const snap = snapshotPlainData(value, isProxy);
  const read = snap.ok ? readGatePollSources(snap.value) : undefined;
  if (read === undefined) {
    return null;
  }
  // The stored list is always in CONDUCTOR_GATE_POLL_SOURCES order,
  // whatever order the live readings arrived in.
  return [...read].sort(
    (a, b) => CONDUCTOR_GATE_POLL_SOURCES.indexOf(a.source) - CONDUCTOR_GATE_POLL_SOURCES.indexOf(b.source),
  );
}

/**
 * Snapshots and reads the optional state-read list (live readings, so its
 * numbers are rounded). Undefined when absent, null refuses.
 */
function liveStateReadsOf(
  value: readonly ConductorStateReadTiming[] | undefined,
  isProxy: IsProxy,
): readonly ConductorStateReadTiming[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  const snap = snapshotPlainData(value, isProxy);
  if (!snap.ok) {
    return null;
  }
  const reads = readStateReads(snap.value, true);
  if (reads === undefined) {
    return null;
  }
  return reads;
}

/** The live state writes and lock waits of a pass, one entry per file. */
export interface ConductorStateCosts {
  readonly stateWrites?: readonly ConductorStateReadTiming[];
  readonly lockWaits?: readonly ConductorStateReadTiming[];
}

/** The write and lock-wait lists of a record; a list that is absent, empty or unreadable is left out on its own. */
function stateCostListsOf(writes: unknown, waits: unknown, round: boolean): ConductorStateCosts {
  const stateWrites = readStateReads(writes, round);
  const lockWaits = readStateReads(waits, round);
  return {
    ...(stateWrites === undefined || stateWrites.length === 0 ? {} : { stateWrites }),
    ...(lockWaits === undefined || lockWaits.length === 0 ? {} : { lockWaits }),
  };
}

/** Snapshots the live costs once, before any member is read; unreadable costs are left out and never cost the timing. */
function liveStateCostsOf(costs: ConductorStateCosts | undefined, isProxy: IsProxy): ConductorStateCosts {
  const snap = snapshotPlainData(costs, isProxy);
  if (!snap.ok || typeof snap.value !== 'object' || snap.value === null) {
    return {};
  }
  const { stateWrites, lockWaits } = snap.value as Readonly<Record<string, unknown>>;
  return stateCostListsOf(stateWrites, lockWaits, true);
}

/** The returned record: the optional lists are omitted when absent or empty. */
function passTimingRecordOf(
  total: number,
  phases: readonly ConductorPassPhaseTiming[],
  readStates: readonly ConductorStateReadTiming[] | undefined,
  gatePollSources: readonly ConductorGatePollSourceTiming[] | undefined,
  stateCosts: ConductorStateCosts,
): ConductorPassTiming {
  return {
    durationMs: total,
    phases,
    ...(readStates === undefined || readStates.length === 0 ? {} : { stateReads: readStates }),
    ...stateCosts,
    ...(gatePollSources === undefined || gatePollSources.length === 0 ? {} : { gatePollSources }),
  };
}

/**
 * Builds the stored timing from raw per-phase readings: `decide` is the pass
 * time no other phase accounted for (never negative); every phase is present.
 */
export function conductorPassTimingOf(
  durationMs: number,
  readings: Readonly<Partial<Record<ConductorPassPhase, PhaseReading>>>,
  stateReads?: readonly ConductorStateReadTiming[],
  isProxy: IsProxy = () => false,
  gatePollSources?: readonly ConductorGatePollSourceTiming[],
  stateCosts?: ConductorStateCosts,
): ConductorPassTiming | null {
  try {
    const start = passStartOf(readings, durationMs, isProxy);
    if (start === null) {
      return null;
    }
    const { snapped, total } = start;
    const phases: ConductorPassPhaseTiming[] = [];
    let accounted = 0;
    for (const phase of CONDUCTOR_PASS_PHASES) {
      if (phase === 'decide') {
        phases.push({ phase, ms: 0, remoteCalls: 0, verbCalls: 0, verbFallbacks: 0, shadowMismatches: 0 });
        continue;
      }
      const fields = livePhaseFieldsOf(snapped[phase]);
      if (fields === null) {
        return null;
      }
      accounted += fields.ms;
      phases.push({ phase, ...fields });
    }
    const decide = decidePhaseTimingOf(snapped.decide, total, accounted);
    if (decide === null) {
      return null;
    }
    phases[0] = decide;
    const gatePollSourcesFinal = sortedGatePollSourcesOf(gatePollSources, isProxy);
    if (gatePollSourcesFinal === null) {
      return null;
    }
    const readStates = liveStateReadsOf(stateReads, isProxy);
    if (readStates === null) {
      return null;
    }
    return passTimingRecordOf(total, phases, readStates, gatePollSourcesFinal, liveStateCostsOf(stateCosts, isProxy));
  } catch {
    return null;
  }
}

/** Reads a stored timing record (already snapshotted); anything unreadable is null. */
function readStoredTiming(record: Record<string, unknown>): ConductorPassTiming | null {
  if (!isCount(record.durationMs) || !Array.isArray(record.phases)) {
    return null;
  }
  if (record.phases.length !== CONDUCTOR_PASS_PHASES.length) {
    return null;
  }
  const phases: ConductorPassPhaseTiming[] = [];
  for (let i = 0; i < CONDUCTOR_PASS_PHASES.length; i += 1) {
    const item: unknown = record.phases[i];
    if (!isPlainRecordObject(item) || item.phase !== CONDUCTOR_PASS_PHASES[i]) {
      return null;
    }
    const phase: Record<string, unknown> = item;
    if (!isPhase(phase.phase) || !isCount(phase.ms) || !isCount(phase.remoteCalls)) {
      return null;
    }
    const storedVerbs: number[] = [];
    for (const value of [phase.verbCalls, phase.verbFallbacks, phase.shadowMismatches]) {
      if (value !== undefined && !isCount(value)) {
        return null;
      }
      storedVerbs.push(value ?? 0);
    }
    const [verbCalls = 0, verbFallbacks = 0, shadowMismatches = 0] = storedVerbs;
    // A GitHub command count that is not a count costs only itself: the phase
    // timing and the whole record stay valid, and the count reads as absent.
    const forgeCalls = forgeCallsOf(phase.forgeCalls, false);
    const remoteCallMs = readRemoteCallMs(phase.remoteCallMs);
    phases.push({ phase: phase.phase, ms: phase.ms, remoteCalls: phase.remoteCalls, verbCalls, verbFallbacks, shadowMismatches, ...(forgeCalls === undefined ? {} : { forgeCalls }), ...(remoteCallMs === undefined ? {} : { remoteCallMs }), ...stateCostFieldsOf(phase, false) });
  }
  // An unreadable stateReads costs only itself: the phase timing is still valid.
  const stateReads = record.stateReads === undefined ? undefined : readStateReads(record.stateReads, false);
  // An unreadable gatePollSources costs only itself too: the snapshot already
  // holds a plain array, so it reads straight through `readGatePollSources`
  // (an array is not a plain record object) with no second snapshot.
  const gatePollSources = record.gatePollSources === undefined ? undefined : readGatePollSources(record.gatePollSources);
  return {
    durationMs: record.durationMs,
    phases,
    ...(stateReads === undefined || stateReads.length === 0 ? {} : { stateReads }),
    ...stateCostListsOf(record.stateWrites, record.lockWaits, false),
    ...(gatePollSources === undefined || gatePollSources.length === 0 ? {} : { gatePollSources }),
  };
}

/** Reads a stored timing; anything unreadable is null. */
export function readConductorPassTiming(raw: unknown, isProxy: IsProxy = () => false): ConductorPassTiming | null {
  try {
    const snap = snapshotPlainData(raw, isProxy);
    if (!snap.ok) {
      // A hostile gatePollSources (a throwing getter, a Proxy, a hole inside
      // it) costs only itself: the field is dropped without ever re-reading
      // it and the valid phases are preserved. The refusal path names the
      // field, so a root-level refusal (a Proxy or a hostile root getter)
      // still refuses the whole timing with null.
      if (!isGatePollSourcesRefusalPath(snap.path)) {
        return null;
      }
      const stripped = recordWithoutGatePollSources(raw);
      if (stripped === null) {
        return null;
      }
      const retry = snapshotPlainData(stripped, isProxy);
      if (!retry.ok || !isPlainRecordObject(retry.value)) {
        return null;
      }
      return readStoredTiming(retry.value);
    }
    if (!isPlainRecordObject(snap.value)) {
      return null;
    }
    return readStoredTiming(snap.value);
  } catch {
    return null;
  }
}

/** The phase with the most time (earliest on a tie); null when no phase spent any. */
export function slowestPhaseOf(timing: ConductorPassTiming): ConductorPassPhaseTiming | null {
  let best: ConductorPassPhaseTiming | null = null;
  for (const phase of timing.phases) {
    if (phase.ms > 0 && (best === null || phase.ms > best.ms)) {
      best = phase;
    }
  }
  return best;
}

/** Median of a list of numbers (the mean of the two middle values for an even count); null when empty. */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
