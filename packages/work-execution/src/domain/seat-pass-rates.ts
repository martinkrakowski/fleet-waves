/**
 * Gate and review pass rates by seat, role and tier, read from run records, run journals and attempt records.
 * Pure. A report only: its proposal is for an operator to act on, and nothing changes configuration.
 *
 * The rule: with at least `minSample` gate verdicts and `minSample` review verdicts, a row whose gate rate and
 * review rate both reach the bar reads `propose-promotion`, and any other such row `keep`. With fewer of
 * either it reads `insufficient-sample`.
 */

import type { AttemptRecord } from './execution-records.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { parseLaneRunKey } from './lane-run-keys.js';

export const PROMOTION_MIN_GATE_RATE = 0.8;
export const PROMOTION_MIN_REVIEW_RATE = 0.8;

export type SeatProposal = 'propose-promotion' | 'keep' | 'insufficient-sample';

export interface PassCount {
  readonly passed: number;
  readonly total: number;
  /** Null until `total` reaches the minimum sample size. */
  readonly rate: number | null;
}

export interface SeatPassRateRow {
  readonly seatId: string;
  readonly role: string;
  readonly tier: number;
  readonly gate: PassCount;
  readonly review: PassCount;
  /** True when both counts reach the minimum sample size. */
  readonly sampleSufficient: boolean;
  readonly proposal: SeatProposal;
}

interface Verdicts {
  gate?: boolean;
  review?: boolean;
}

/** The last gate and code-review verdict each attempt of one run received. */
function verdictsByAttempt(entries: readonly LaneRunJournalEntryRecord[]): Map<string, Verdicts> {
  const verdicts = new Map<string, Verdicts>();
  let current: string | null = null;
  for (const entry of entries) {
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (entry.kind === 'intent' && parsed?.kind === 'step' && parsed.step === 'dispatch') {
      current = entry.mintedId ?? current;
      continue;
    }
    if (entry.kind !== 'result' || entry.outcome !== 'completed' || current === null) {
      continue;
    }
    const own = verdicts.get(current) ?? {};
    if (
      (entry.reasonCode === 'gate-passed' || entry.reasonCode === 'gate-failed') &&
      parsed?.kind === 'step' &&
      parsed.step === 'gate'
    ) {
      own.gate = entry.reasonCode === 'gate-passed';
    } else if (
      (entry.reasonCode === 'review-passed' || entry.reasonCode === 'review-failed') &&
      parsed?.kind === 'step' &&
      parsed.step === 'code-review'
    ) {
      own.review = entry.reasonCode === 'review-passed';
    } else {
      continue;
    }
    verdicts.set(current, own);
  }
  return verdicts;
}

export function seatPassRates(input: {
  readonly runs: readonly LaneRunRecord[];
  readonly journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly attempts: readonly AttemptRecord[];
  readonly minSample: number;
}): SeatPassRateRow[] {
  const attempts = new Map(input.attempts.map((attempt) => [attempt.id, attempt] as const));
  const counts = new Map<
    string,
    { seatId: string; role: string; tier: number; gate: [number, number]; review: [number, number] }
  >();
  for (const run of input.runs) {
    for (const [attemptId, verdict] of verdictsByAttempt(input.journals.get(run.runId) ?? [])) {
      const selection = attempts.get(attemptId)?.seatSelection;
      if (!selection) {
        continue;
      }
      const key = JSON.stringify([selection.seatId, selection.role, run.tier]);
      const row = counts.get(key) ?? {
        seatId: selection.seatId, role: selection.role, tier: run.tier, gate: [0, 0], review: [0, 0],
      };
      for (const kind of ['gate', 'review'] as const) {
        if (verdict[kind] !== undefined) {
          row[kind][0] += verdict[kind] ? 1 : 0;
          row[kind][1] += 1;
        }
      }
      counts.set(key, row);
    }
  }
  const countOf = ([passed, total]: [number, number]): PassCount => ({
    passed,
    total,
    rate: total >= input.minSample && total > 0 ? passed / total : null,
  });
  return [...counts.keys()].sort().map((key) => {
    const row = counts.get(key)!;
    const gate = countOf(row.gate);
    const review = countOf(row.review);
    const sampleSufficient = gate.rate !== null && review.rate !== null;
    const meetsBar = (gate.rate ?? 0) >= PROMOTION_MIN_GATE_RATE && (review.rate ?? 0) >= PROMOTION_MIN_REVIEW_RATE;
    return {
      seatId: row.seatId,
      role: row.role,
      tier: row.tier,
      gate,
      review,
      sampleSufficient,
      proposal: !sampleSufficient ? 'insufficient-sample' : meetsBar ? 'propose-promotion' : 'keep',
    };
  });
}
