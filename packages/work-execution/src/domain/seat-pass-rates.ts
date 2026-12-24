/**
 * Gate and review pass rates by seat, role and tier, read from run records, run journals and attempt records.
 * Pure. A report only: its proposal is for an operator to act on, and nothing changes configuration.
 *
 * A two-phase gate counts once both phases are known: its slow phase is judged by the accept step. A gate that
 * could not run or be tracked is not a verdict on the seat and is not counted.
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
  /** The last gate pass covered only the fast phase: the accept step decides the rest. */
  fastPhaseOnly?: boolean;
}

/** `gate-passed` details of a gate that covered only its fast phase. */
const FAST_PHASE_DETAILS: ReadonlySet<string> = new Set(['phased', 'phased-after-targeted-rerun']);

/** `gate-failed` details that say the gate itself could not run or be tracked: no verdict on the work. */
const GATE_INFRASTRUCTURE_DETAILS: ReadonlySet<string> = new Set(['command-not-found', 'gate-record-unwritable']);

function gateVerdictOf(entry: LaneRunJournalEntryRecord): Pick<Verdicts, 'gate' | 'fastPhaseOnly'> | null {
  if (entry.reasonCode === 'gate-passed') {
    return FAST_PHASE_DETAILS.has(entry.detail ?? '') ? { gate: undefined, fastPhaseOnly: true } : { gate: true, fastPhaseOnly: false };
  }
  if (entry.reasonCode !== 'gate-failed' || GATE_INFRASTRUCTURE_DETAILS.has(entry.detail ?? '')) {
    return null;
  }
  return { gate: false, fastPhaseOnly: false };
}

/** The accept step runs the slow half of a two-phase gate: only then does it say anything about the gate. */
function acceptVerdictOf(entry: LaneRunJournalEntryRecord, own: Verdicts): Pick<Verdicts, 'gate'> | null {
  if (own.fastPhaseOnly !== true) {
    return null;
  }
  if (entry.reasonCode === 'accepted') {
    return { gate: true };
  }
  return entry.reasonCode === 'acceptance-rejected' && entry.detail === 'slow-gate' ? { gate: false } : null;
}

/** What one completed step result says about the attempt, or null when it says nothing. */
function stepVerdictOf(step: string, entry: LaneRunJournalEntryRecord, own: Verdicts): Verdicts | null {
  if (step === 'gate') {
    return gateVerdictOf(entry);
  }
  if (step === 'accept') {
    return acceptVerdictOf(entry, own);
  }
  if (step === 'code-review' && (entry.reasonCode === 'review-passed' || entry.reasonCode === 'review-failed')) {
    return { review: entry.reasonCode === 'review-passed' };
  }
  return null;
}

/** The last gate and code-review verdict each attempt of one run received. */
function verdictsByAttempt(entries: readonly LaneRunJournalEntryRecord[]): Map<string, Verdicts> {
  const verdicts = new Map<string, Verdicts>();
  let current: string | null = null;
  for (const entry of entries) {
    const parsed = entry.key === null ? null : parseLaneRunKey(entry.key);
    if (entry.kind === 'intent' && parsed?.kind === 'step' && parsed.step === 'dispatch') {
      current = typeof entry.mintedId === 'string' && entry.mintedId.length > 0 ? entry.mintedId : null;
      continue;
    }
    if (entry.kind !== 'result' || entry.outcome !== 'completed' || current === null || parsed?.kind !== 'step') {
      continue;
    }
    const own = verdicts.get(current) ?? {};
    const verdict = stepVerdictOf(parsed.step, entry, own);
    if (verdict !== null) {
      verdicts.set(current, { ...own, ...verdict });
    }
  }
  return verdicts;
}

interface SeatTally {
  readonly seatId: string;
  readonly role: string;
  readonly tier: number;
  readonly gate: [number, number];
  readonly review: [number, number];
}

function addVerdict(counter: [number, number], passed: boolean | undefined): void {
  if (passed === undefined) {
    return;
  }
  counter[0] += passed ? 1 : 0;
  counter[1] += 1;
}

function tallyRunVerdicts(
  run: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  attempts: ReadonlyMap<string, AttemptRecord>,
  counts: Map<string, SeatTally>,
): void {
  for (const [attemptId, verdict] of verdictsByAttempt(entries)) {
    const selection = attempts.get(attemptId)?.seatSelection;
    if (!selection) {
      continue;
    }
    const key = JSON.stringify([selection.seatId, selection.role, run.tier]);
    const row = counts.get(key) ?? {
      seatId: selection.seatId,
      role: selection.role,
      tier: run.tier,
      gate: [0, 0],
      review: [0, 0],
    };
    addVerdict(row.gate, verdict.gate);
    addVerdict(row.review, verdict.review);
    counts.set(key, row);
  }
}

function proposalOf(sampleSufficient: boolean, meetsBar: boolean): SeatProposal {
  if (!sampleSufficient) {
    return 'insufficient-sample';
  }
  return meetsBar ? 'propose-promotion' : 'keep';
}

export function seatPassRates(input: {
  readonly runs: readonly LaneRunRecord[];
  readonly journals: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly attempts: readonly AttemptRecord[];
  readonly minSample: number;
}): SeatPassRateRow[] {
  const attempts = new Map(input.attempts.map((attempt) => [attempt.id, attempt] as const));
  const counts = new Map<string, SeatTally>();
  for (const run of input.runs) {
    tallyRunVerdicts(run, input.journals.get(run.runId) ?? [], attempts, counts);
  }
  const countOf = ([passed, total]: [number, number]): PassCount => ({
    passed,
    total,
    rate: total >= input.minSample && total > 0 ? passed / total : null,
  });
  return [...counts.keys()]
    .sort((left, right) => left.localeCompare(right))
    .map((key) => {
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
        proposal: proposalOf(sampleSufficient, meetsBar),
      };
    });
}
