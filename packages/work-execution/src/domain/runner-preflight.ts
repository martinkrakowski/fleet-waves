/**
 * C4/C5: the pure health rules of one (host, runner kind) pair. A pair whose zero-slot preflight fails is
 * quarantined (no new admissions to that pair only); a quarantined pair that passes the preflight on
 * `READMIT_AFTER_PASSES` consecutive passes is re-admitted. A failure resets the count, so a flapping
 * pair needs two passes in a row. Each change of status is one transition, which the caller notifies once.
 */
import type { RunnerKind } from './execution-records.js';

/** One lane-runner (host, runner) pair, the unit that is quarantined and re-admitted. */
export interface RunnerPair {
  readonly host: string;
  readonly kind: RunnerKind;
}

/** What a preflight checks: the runner endpoint, the runner CLI, the reserve capacity, or the probe's own time limit. */
export type PreflightCheck = 'endpoint' | 'cli' | 'reserve' | 'timeout';

/** Why a probe was not made: a slot of the pair is reserved, or no seat that is turned on would use it. */
export type PreflightSkip = 'reserved' | 'no-active-seat';

/** Who asks: the periodic pass over every pair, or an admission that wants this pair now. */
export type PreflightPurpose = 'pass' | 'admission';

/** What a probe that was made found. */
export type PreflightResult = { readonly ok: true } | { readonly ok: false; readonly check: PreflightCheck };

/** A skipped probe is not `ok` and is no failure either: it says nothing about the pair. */
export type PreflightVerdict = PreflightResult | { readonly ok: false; readonly skipped: PreflightSkip };

/** A pair is re-admitted after this many consecutive passing preflights. */
export const READMIT_AFTER_PASSES = 2;

/** The cap on one pair's preflight probe. */
export const PREFLIGHT_PROBE_TIMEOUT_MS = 5_000;

export type PairHealth =
  | { readonly status: 'admitted' }
  | {
      readonly status: 'quarantined';
      readonly check: PreflightCheck;
      readonly sinceIso: string;
      /** Consecutive passing preflights since the last failure. */
      readonly consecutivePasses: number;
    };

export type PairTransition =
  | { readonly kind: 'none' }
  | { readonly kind: 'quarantined'; readonly check: PreflightCheck }
  | { readonly kind: 'readmitted'; readonly quarantinedSinceIso: string };

export const ADMITTED: PairHealth = { status: 'admitted' };

export function pairKey(pair: RunnerPair): string {
  return `${pair.host}/${pair.kind}`;
}

/** The next health of a pair after one preflight, and the transition (if any) to notify. */
export function nextPairHealth(
  previous: PairHealth,
  verdict: PreflightResult,
  nowIso: string,
): { readonly health: PairHealth; readonly transition: PairTransition } {
  if (previous.status === 'admitted') {
    if (verdict.ok) {
      return { health: ADMITTED, transition: { kind: 'none' } };
    }
    return {
      health: { status: 'quarantined', check: verdict.check, sinceIso: nowIso, consecutivePasses: 0 },
      transition: { kind: 'quarantined', check: verdict.check },
    };
  }
  if (!verdict.ok) {
    // Still quarantined: the pass count restarts, and no second notice is due.
    return { health: { ...previous, check: verdict.check, consecutivePasses: 0 }, transition: { kind: 'none' } };
  }
  const passes = previous.consecutivePasses + 1;
  if (passes >= READMIT_AFTER_PASSES) {
    return { health: ADMITTED, transition: { kind: 'readmitted', quarantinedSinceIso: previous.sinceIso } };
  }
  return { health: { ...previous, consecutivePasses: passes }, transition: { kind: 'none' } };
}
