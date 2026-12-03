/**
 * Sentinel blindness (INV-CAP): a check that stays `unknown` run after run is a sentinel that cannot see,
 * and `unknown` alone never reaches the doctor. This pure module finds the checks that have been unknown for
 * `blindAfterRuns` consecutive runs and turns them into failures of kind `probe-unavailable` for the
 * suggest-only doctor path. No I/O, no clock, never throws, ids and counts only.
 */

import { INVARIANT_IDS, type InvariantId, type InvariantResult } from './invariant-checks.js';

/** Default number of consecutive unknown runs before a check is reported blind (6 runs, about 30 minutes). */
export const DEFAULT_BLIND_AFTER_RUNS = 6;
/** Bounds of the policy value; the journal read is bounded by the upper one. */
export const MIN_BLIND_AFTER_RUNS = 2;
export const MAX_BLIND_AFTER_RUNS = 64;

export interface BlindCheck {
  readonly id: InvariantId;
  /** Consecutive runs, the latest included, in which the check was unknown. */
  readonly consecutive: number;
}

export function isValidBlindAfterRuns(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= MIN_BLIND_AFTER_RUNS && (value as number) <= MAX_BLIND_AFTER_RUNS;
}

/**
 * `history` is oldest first and ends with the latest run. A check is blind when its verdict is `unknown` in
 * each of the last `blindAfterRuns` entries. A run that lacks a check, or answers anything else, breaks the streak.
 */
export function findBlindChecks(
  history: readonly (readonly InvariantResult[])[],
  blindAfterRuns: number = DEFAULT_BLIND_AFTER_RUNS,
): readonly BlindCheck[] {
  try {
    if (!isValidBlindAfterRuns(blindAfterRuns) || !Array.isArray(history)) return [];
    const blind: BlindCheck[] = [];
    for (const id of INVARIANT_IDS) {
      let streak = 0;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const run = history[i];
        const entry = Array.isArray(run) ? run.find((result) => result?.id === id) : undefined;
        if (entry?.verdict !== 'unknown') break;
        streak += 1;
      }
      if (streak >= blindAfterRuns) blind.push({ id, consecutive: streak });
    }
    return blind;
  } catch {
    return [];
  }
}

/** The results with each blind check re-stated as a `fail` of kind `probe-unavailable`; the rest unchanged. */
export function withBlindFailures(
  results: readonly InvariantResult[],
  blind: readonly BlindCheck[],
): readonly InvariantResult[] {
  if (blind.length === 0) return results;
  return results.map((result) => {
    const hit = blind.find((entry) => entry.id === result.id);
    if (hit === undefined) return result;
    return Object.freeze({
      id: result.id,
      verdict: 'fail' as const,
      evidence: Object.freeze([
        'kind:probe-unavailable',
        'sentinel-blind',
        `consecutive-unknown=${hit.consecutive}`,
        ...result.evidence.slice(0, 5),
      ]),
      observedAt: result.observedAt,
    });
  });
}
