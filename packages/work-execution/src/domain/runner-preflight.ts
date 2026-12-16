/**
 * C4/C5: the pure health rules of one (host, runner kind) pair. A pair whose zero-slot preflight fails is
 * quarantined (no new admissions to that pair only). Each change of status is one transition, which the
 * caller notifies once; a pair already quarantined that fails again raises no second notice.
 */
import type { RunnerKind } from './execution-records.js';

/** One lane-runner (host, runner) pair, the unit that is quarantined and re-admitted. */
export interface RunnerPair {
  readonly host: string;
  readonly kind: RunnerKind;
}

/** What a preflight checks: the runner endpoint, the runner CLI, the reserve capacity, or the probe's own time limit. */
export type PreflightCheck = 'endpoint' | 'cli' | 'reserve' | 'timeout';

export type PreflightVerdict = { readonly ok: true } | { readonly ok: false; readonly check: PreflightCheck };

/** The cap on one pair's preflight probe. */
export const PREFLIGHT_PROBE_TIMEOUT_MS = 5_000;

export type PairHealth =
  | { readonly status: 'admitted' }
  | {
      readonly status: 'quarantined';
      readonly check: PreflightCheck;
      readonly sinceIso: string;
    };

export type PairTransition =
  | { readonly kind: 'none' }
  | { readonly kind: 'quarantined'; readonly check: PreflightCheck };

export const ADMITTED: PairHealth = { status: 'admitted' };

export function pairKey(pair: RunnerPair): string {
  return `${pair.host}/${pair.kind}`;
}

/** The next health of a pair after one preflight, and the transition (if any) to notify. */
export function nextPairHealth(
  previous: PairHealth,
  verdict: PreflightVerdict,
  nowIso: string,
): { readonly health: PairHealth; readonly transition: PairTransition } {
  if (previous.status === 'admitted') {
    if (verdict.ok) {
      return { health: ADMITTED, transition: { kind: 'none' } };
    }
    return {
      health: { status: 'quarantined', check: verdict.check, sinceIso: nowIso },
      transition: { kind: 'quarantined', check: verdict.check },
    };
  }
  // Already quarantined: a repeat failure changes nothing and raises no second notice.
  return { health: verdict.ok ? previous : { ...previous, check: verdict.check }, transition: { kind: 'none' } };
}
