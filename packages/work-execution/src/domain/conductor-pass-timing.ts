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
    };
  } catch {
    return null;
  }
}

/** Reads a stored timing; anything unreadable is null. */
export function readConductorPassTiming(raw: unknown, isProxy: IsProxy = () => false): ConductorPassTiming | null {
  try {
    const snap = snapshotPlainData(raw, isProxy);
    if (!snap.ok || !isPlainRecordObject(snap.value)) {
      return null;
    }
    const record: Record<string, unknown> = snap.value;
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
    return {
      durationMs: record.durationMs,
      phases,
      ...(stateReads === undefined || stateReads.length === 0 ? {} : { stateReads }),
    };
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
