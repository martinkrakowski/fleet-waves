/**
 * PF3: the pass timing record. One conductor pass's wall time and a
 * per-phase breakdown (milliseconds spent and remote executor calls made),
 * stored beside the pass trace. Pure: no clock, no I/O, never throws. A stored
 * timing that does not read cleanly is dropped by the trace reader, never
 * guessed. Only fixed tokens and non-negative integers are carried.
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
  /** Wall-time summary of those calls; sums per-call wall time (overlapping calls can exceed the phase ms); absent when none recorded. */
  readonly remoteCallMs?: RemoteCallDurationSummary;
}

/** The whole-file state reads a pass measures. */
export const CONDUCTOR_STATE_READ_FILES = ['attempts', 'run-journal', 'lane-runs'] as const;
export type ConductorStateReadFile = (typeof CONDUCTOR_STATE_READ_FILES)[number];

/** Whole-file reads of one state file during a pass: how many, and their summed wall time (milliseconds, rounded). */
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
 * gets here after `snapshotPlainData` accepted the root record itself (its
 * refusal path is inside `gatePollSources`), so the key enumeration is over a
 * checked shape, never over a Proxy. Nothing outside that key is read through
 * a getter when the record is plain stored data, and the copy is snapshotted
 * again before any further read. A shape the snapshot would have refused — a
 * symbol key, a hidden (non-enumerable) key — keeps that refusal as null.
 */
function recordWithoutGatePollSources(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  try {
    // Symbol and hidden string keys are invisible to `Object.keys`; the
    // snapshot refuses both, so the retry refuses them too.
    if (Object.getOwnPropertySymbols(raw).length > 0 || Object.getOwnPropertyNames(raw).length !== Object.keys(raw).length) {
      return null;
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
      if (key === 'gatePollSources') {
        continue;
      }
      // `defineProperty` keeps a `'__proto__'` key an own data property.
      Object.defineProperty(copy, key, {
        value: (raw as Record<string, unknown>)[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } catch {
    return null;
  }
}

const STATE_READ_KEYS: readonly string[] = ['file', 'count', 'totalMs'];

/**
 * Validates a snapshotted state-read list: an array of at most one entry per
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
  readonly remoteCallMs?: RemoteCallDurationSummary;
}

interface VerbCounts {
  readonly verbCalls: number;
  readonly verbFallbacks: number;
  readonly shadowMismatches: number;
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
): ConductorPassTiming | null {
  try {
    const snap = snapshotPlainData(readings, isProxy);
    if (!snap.ok || !isPlainRecordObject(snap.value)) {
      return null;
    }
    const snapped = snap.value as Readonly<Partial<Record<ConductorPassPhase, PhaseReading>>>;
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 || !isCount(Math.round(durationMs))) {
      return null;
    }
    const total = Math.round(durationMs);
    const phases: ConductorPassPhaseTiming[] = [];
    let accounted = 0;
    for (const phase of CONDUCTOR_PASS_PHASES) {
      if (phase === 'decide') {
        phases.push({ phase, ms: 0, remoteCalls: 0, verbCalls: 0, verbFallbacks: 0, shadowMismatches: 0 });
        continue;
      }
      const reading = snapped[phase];
      const ms = reading === undefined ? 0 : Math.max(0, Math.round(reading.ms));
      const calls = reading === undefined ? 0 : Math.max(0, Math.round(reading.remoteCalls));
      if (!isCount(ms) || !isCount(calls)) {
        return null;
      }
      const verbs = liveVerbCounts(reading);
      if (verbs === undefined) {
        return null;
      }
      const remoteCallMs = reading?.remoteCallMs === undefined ? undefined : roundedRemoteCallMs(reading.remoteCallMs);
      accounted += ms;
      phases.push({ phase, ms, remoteCalls: calls, ...verbs, ...(remoteCallMs === undefined ? {} : { remoteCallMs }) });
    }
    const decideReading = snapped.decide;
    const decideRemoteCallMs = decideReading?.remoteCallMs === undefined ? undefined : roundedRemoteCallMs(decideReading.remoteCallMs);
    const decideVerbs = liveVerbCounts(decideReading);
    if (decideVerbs === undefined) {
      return null;
    }
    phases[0] = {
      phase: 'decide',
      ms: Math.max(0, total - accounted),
      remoteCalls: decideReading === undefined ? 0 : Math.max(0, Math.round(decideReading.remoteCalls)),
      ...decideVerbs,
      ...(decideRemoteCallMs === undefined ? {} : { remoteCallMs: decideRemoteCallMs }),
    };
    // A gate-poll source list is its own argument, so it is snapshotted on its
    // own. Any invalid input (non-array, sparse, hostile, malformed entry)
    // refuses the whole timing with null, exactly like an invalid stateReads
    // list does; the snapshot value is an array, so it goes straight to
    // `readGatePollSources` (an array is not a plain record object).
    let gatePollSourcesFinal: readonly ConductorGatePollSourceTiming[] | undefined;
    if (gatePollSources !== undefined) {
      const gateSnap = snapshotPlainData(gatePollSources, isProxy);
      const gateRead = gateSnap.ok ? readGatePollSources(gateSnap.value) : undefined;
      if (gateRead === undefined) {
        return null;
      }
      // The stored list is always in CONDUCTOR_GATE_POLL_SOURCES order,
      // whatever order the live readings arrived in.
      gatePollSourcesFinal = [...gateRead].sort(
        (a, b) => CONDUCTOR_GATE_POLL_SOURCES.indexOf(a.source) - CONDUCTOR_GATE_POLL_SOURCES.indexOf(b.source),
      );
    }
    let readStates: readonly ConductorStateReadTiming[] | undefined;
    if (stateReads !== undefined) {
      const stateSnap = snapshotPlainData(stateReads, isProxy);
      if (!stateSnap.ok) {
        return null;
      }
      readStates = readStateReads(stateSnap.value, true);
      if (readStates === undefined) {
        return null;
      }
    }
    return {
      durationMs: total,
      phases,
      ...(readStates === undefined || readStates.length === 0 ? {} : { stateReads: readStates }),
      ...(gatePollSourcesFinal === undefined || gatePollSourcesFinal.length === 0 ? {} : { gatePollSources: gatePollSourcesFinal }),
    };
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
    const remoteCallMs = readRemoteCallMs(phase.remoteCallMs);
    phases.push({ phase: phase.phase, ms: phase.ms, remoteCalls: phase.remoteCalls, verbCalls, verbFallbacks, shadowMismatches, ...(remoteCallMs === undefined ? {} : { remoteCallMs }) });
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
