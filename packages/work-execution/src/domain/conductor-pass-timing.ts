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

const MAX_COUNT = 1_000_000_000;

export interface ConductorPassPhaseTiming {
  readonly phase: ConductorPassPhase;
  readonly ms: number;
  /** Remote executor calls made while this phase was active. */
  readonly remoteCalls: number;
}

export interface ConductorPassTiming {
  readonly durationMs: number;
  /** Every phase, in `CONDUCTOR_PASS_PHASES` order. */
  readonly phases: readonly ConductorPassPhaseTiming[];
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
}

function isPhase(value: unknown): value is ConductorPassPhase {
  return typeof value === 'string' && (CONDUCTOR_PASS_PHASES as readonly string[]).includes(value);
}

/**
 * Builds the stored timing from raw per-phase readings: `decide` is the pass
 * time no other phase accounted for (never negative); every phase is present.
 */
export function conductorPassTimingOf(
  durationMs: number,
  readings: Readonly<Partial<Record<ConductorPassPhase, { readonly ms: number; readonly remoteCalls: number }>>>,
): ConductorPassTiming | null {
  try {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 || !isCount(Math.round(durationMs))) {
      return null;
    }
    const total = Math.round(durationMs);
    const phases: ConductorPassPhaseTiming[] = [];
    let accounted = 0;
    for (const phase of CONDUCTOR_PASS_PHASES) {
      if (phase === 'decide') {
        phases.push({ phase, ms: 0, remoteCalls: 0 });
        continue;
      }
      const reading = readings[phase];
      const ms = reading === undefined ? 0 : Math.max(0, Math.round(reading.ms));
      const calls = reading === undefined ? 0 : Math.max(0, Math.round(reading.remoteCalls));
      if (!isCount(ms) || !isCount(calls)) {
        return null;
      }
      accounted += ms;
      phases.push({ phase, ms, remoteCalls: calls });
    }
    const decideReading = readings.decide;
    phases[0] = {
      phase: 'decide',
      ms: Math.max(0, total - accounted),
      remoteCalls: decideReading === undefined ? 0 : Math.max(0, Math.round(decideReading.remoteCalls)),
    };
    return { durationMs: total, phases };
  } catch {
    return null;
  }
}

/** Reads a stored timing; anything unreadable is null. */
export function readConductorPassTiming(raw: unknown): ConductorPassTiming | null {
  try {
    if (!isPlainRecordObject(raw) || !isCount(raw.durationMs) || !Array.isArray(raw.phases)) {
      return null;
    }
    if (raw.phases.length !== CONDUCTOR_PASS_PHASES.length) {
      return null;
    }
    const phases: ConductorPassPhaseTiming[] = [];
    for (let i = 0; i < CONDUCTOR_PASS_PHASES.length; i += 1) {
      const item: unknown = raw.phases[i];
      if (!isPlainRecordObject(item) || item.phase !== CONDUCTOR_PASS_PHASES[i]) {
        return null;
      }
      if (!isPhase(item.phase) || !isCount(item.ms) || !isCount(item.remoteCalls)) {
        return null;
      }
      phases.push({ phase: item.phase, ms: item.ms, remoteCalls: item.remoteCalls });
    }
    return { durationMs: raw.durationMs, phases };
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
