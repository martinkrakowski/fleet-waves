/**
 * Premerge carry on a pure main update (TRAIN-CARRY-1) and merge-queue park
 * reason counts.
 *
 * `decidePremergeCarry` answers one question: does an existing verified
 * premerge attestation carry onto the new head after a pure `main` update?
 * The carry holds only when the repository is the same, the head moved, the
 * patch id is the same, the merge tier is the same and the reviewer family
 * is the same. `summarizeMergeParkReasons` counts merge-queue park events by
 * a closed reason list; an unknown reason refuses the whole count, so a
 * summary never hides an unclassified park behind an `other` bucket.
 *
 * This module is a decision about facts, not about evidence: it does not
 * read a receipt, does not call `qualifyBaseMergeCarry` and does not call
 * `readAdoptedCarry`. Separate from the `PremergeCarry` record of
 * `receipt-carry.ts` on purpose; the record keeps its own name and its own
 * decision.
 *
 * Pure: no I/O, no clock, no console. Both exports take `unknown`, read it
 * ONLY through `snapshotPlainData` (the injected `isProxy` detector runs
 * before any reflection, so a hostile proxy is refused without a trap running,
 * and an own accessor is refused from its descriptor without the getter
 * running), never throw, and answer a typed refusal instead. No value, no
 * segment and no snapshot path is ever echoed into a refusal.
 *
 * Cost bound: `decidePremergeCarry` performs ONE bounded `snapshotPlainData`
 * pass under `PREMERGE_CARRY_LIMITS` (a fixed ten-key record with two
 * two-key repositories) and ONE pass over the copied fields, O(1).
 * `summarizeMergeParkReasons` performs ONE bounded `snapshotPlainData` pass
 * under `PARK_SUMMARY_LIMITS`; an over-cap length refuses from the length
 * descriptor BEFORE any element is walked, and the counted pass visits at
 * most `PARK_REASON_EVENT_CAP` copied records, O(cap).
 */

import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  MERGE_PARK_REASONS,
  MERGE_QUEUE_ORDER_CAP,
  MERGE_QUEUE_TIERS,
  isMergeHex40,
  type MergeQueueTier,
} from './merge-queue-records.js';
import { LANE_RUN_JOURNAL_REASON_CODE_PATTERN } from './lane-run-journal.js';

/** The bounded snapshot limits for the ten-key carry record. */
export const PREMERGE_CARRY_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 12,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 128,
});

/** Why a carry does not happen. `invalid-input` covers every malformed or hostile input. */
export type PremergeCarryRefusalReason =
  | 'invalid-input'
  | 'repository-mismatch'
  | 'same-head'
  | 'patch-id-mismatch'
  | 'tier-mismatch'
  | 'reviewer-family-mismatch';

/** The carry that a pure main update leaves in force on the new head. */
export interface MainUpdateCarry {
  readonly owner: string;
  readonly repo: string;
  readonly priorAttestedHeadOid: string;
  readonly newHeadOid: string;
  /** The normalized patch id: trimmed ends, lowercased, 40 lowercase hex. */
  readonly patchId: string;
  readonly tier: MergeQueueTier;
  /** The normalized reviewer family: trimmed ends, lowercased, a reason token. */
  readonly reviewerFamily: string;
}

/** The typed decision. `ok: false` never carries a partial carry. */
export type PremergeCarryDecision =
  | { readonly ok: true; readonly carry: MainUpdateCarry }
  | { readonly ok: false; readonly reason: PremergeCarryRefusalReason };

/** The park reasons the summary counts, in the order the counts are assigned. */
export const MERGE_PARK_SUMMARY_REASONS = Object.freeze([
  'behind-main',
  'premerge-not-carried',
  ...MERGE_PARK_REASONS,
] as const);

/** One park reason the summary counts. */
export type MergeParkSummaryReason = (typeof MERGE_PARK_SUMMARY_REASONS)[number];

/** The count of every closed park reason; every key is always present. */
export type MergeParkReasonCounts = { readonly [reason in MergeParkSummaryReason]: number };

/** The park-event count cap; the merge queue's own order cap. */
export const PARK_REASON_EVENT_CAP = MERGE_QUEUE_ORDER_CAP;

/**
 * The bounded snapshot limits for the park-event list: one array node, one
 * record node and one string node per event, so a full cap list of 5000
 * events is 10001 nodes and fits under `maxNodes`.
 */
export const PARK_SUMMARY_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: 4,
  maxArrayLength: PARK_REASON_EVENT_CAP,
  maxNodes: PARK_REASON_EVENT_CAP * 2 + 8,
  maxStringLength: 64,
});

/** Why a park summary is refused. */
export type ParkReasonSummaryRefusal = 'invalid-input' | 'unknown-reason' | 'too-many-events';

/** The typed park summary. `ok: false` never carries a partial count. */
export type MergeParkSummary =
  | { readonly ok: true; readonly counts: MergeParkReasonCounts; readonly total: number }
  | { readonly ok: false; readonly reason: ParkReasonSummaryRefusal };

const INVALID_CARRY = Object.freeze({ ok: false, reason: 'invalid-input' } as const);
const REPOSITORY_MISMATCH = Object.freeze({ ok: false, reason: 'repository-mismatch' } as const);
const SAME_HEAD = Object.freeze({ ok: false, reason: 'same-head' } as const);
const PATCH_ID_MISMATCH = Object.freeze({ ok: false, reason: 'patch-id-mismatch' } as const);
const TIER_MISMATCH = Object.freeze({ ok: false, reason: 'tier-mismatch' } as const);
const REVIEWER_FAMILY_MISMATCH = Object.freeze({ ok: false, reason: 'reviewer-family-mismatch' } as const);

const INVALID_SUMMARY = Object.freeze({ ok: false, reason: 'invalid-input' } as const);
const UNKNOWN_REASON = Object.freeze({ ok: false, reason: 'unknown-reason' } as const);
const TOO_MANY_EVENTS = Object.freeze({ ok: false, reason: 'too-many-events' } as const);

/** The exact own keys of the carry record: no extras, no omissions. */
const CARRY_KEYS = [
  'priorRepository',
  'newRepository',
  'priorAttestedHeadOid',
  'newHeadOid',
  'priorPatchId',
  'newPatchId',
  'tier',
  'policyTier',
  'reviewerFamily',
  'policyReviewerFamily',
] as const;

/** The exact own keys of a repository reference. */
const REPOSITORY_KEYS = ['owner', 'repo'] as const;

/** The exact own key of a park event. */
const EVENT_KEYS = ['reason'] as const;

/** A repository segment: no path separators, no whitespace, no secret shape. */
const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;

/** The reviewer family length cap, checked on the declared value. */
const REVIEWER_FAMILY_MAX_LENGTH = 64;

/**
 * Whether a value carries exactly the given own keys. The snapshot copy has
 * a null prototype and only own enumerable data properties, so this walk sees
 * the declared keys and nothing else.
 */
function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * A repository segment, with the same rules as the merge queue's own segment
 * reader: the pattern, neither `.` nor `..`, and no secret shape.
 */
function isRepositorySegment(value: unknown): value is string {
  if (typeof value !== 'string' || !REPOSITORY_SEGMENT_PATTERN.test(value)) {
    return false;
  }
  if (value === '.' || value === '..') {
    return false;
  }
  return !containsSecretShape(value);
}

interface RepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

/** A repository reference read from the snapshot copy; `null` when it is not one. */
function readRepository(value: unknown): RepositoryRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!hasExactKeys(value, REPOSITORY_KEYS)) {
    return null;
  }
  const fields = value as { owner: unknown; repo: unknown };
  if (!isRepositorySegment(fields.owner) || !isRepositorySegment(fields.repo)) {
    return null;
  }
  return { owner: fields.owner, repo: fields.repo };
}

/**
 * A patch id normalized to its comparable form: trimmed ends, then lowercased.
 * The lowercase step is ASCII in effect, because the result must still be 40
 * lowercase hex characters. `null` when the value is not a usable patch id.
 */
function normalizePatchId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return isMergeHex40(normalized) ? normalized : null;
}

/** A merge tier: exactly `0`, `1` or `2`. `null` for anything else. */
function readTier(value: unknown): MergeQueueTier | null {
  if (typeof value !== 'number') {
    return null;
  }
  // `Object.is` so negative zero is not read as tier 0.
  return MERGE_QUEUE_TIERS.find((tier) => Object.is(tier, value)) ?? null;
}

/**
 * A reviewer family normalized to its comparable form: trimmed ends, then
 * lowercased, then the journal's reason-token shape. `null` when the value is
 * not a usable family.
 */
function normalizeReviewerFamily(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > REVIEWER_FAMILY_MAX_LENGTH) {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(normalized) ? normalized : null;
}

/** Whether a reason token is one of the closed park reasons. */
function isSummaryReason(value: string): value is MergeParkSummaryReason {
  return (MERGE_PARK_SUMMARY_REASONS as readonly string[]).includes(value);
}

/** A fresh count map with every closed reason at zero, in closed-list order. */
function emptyCounts(): Record<string, number> {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const reason of MERGE_PARK_SUMMARY_REASONS) {
    counts[reason] = 0;
  }
  return counts;
}

/**
 * Whether a verified premerge attestation carries onto the new head after a
 * pure main update.
 *
 * The rules run in a fixed order and the first hit wins: the snapshot, then
 * the record shape, then the validity of every field. Only a wholly
 * well-formed record can report a business disagreement, in repository, head,
 * patch id, tier, then reviewer-family order. A malformed or hostile input is
 * `invalid-input`; a well-formed input that disagrees with the policy is one
 * of the four mismatch refusals. The answer never throws and never carries a
 * partial carry.
 *
 * Cost bound: one bounded snapshot pass under `PREMERGE_CARRY_LIMITS` and one
 * pass over the copied fields, O(1).
 */
export function decidePremergeCarry(input: unknown, isProxy: IsProxy): PremergeCarryDecision {
  try {
    const snapshot = snapshotPlainData(input, isProxy, PREMERGE_CARRY_LIMITS);
    if (!snapshot.ok) {
      return INVALID_CARRY;
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return INVALID_CARRY;
    }
    if (!hasExactKeys(value, CARRY_KEYS)) {
      return INVALID_CARRY;
    }
    const fields = value as Record<string, unknown>;

    const priorRepository = readRepository(fields.priorRepository);
    const newRepository = readRepository(fields.newRepository);
    if (priorRepository === null || newRepository === null) {
      return INVALID_CARRY;
    }

    const priorHead = fields.priorAttestedHeadOid;
    const newHead = fields.newHeadOid;
    if (!isMergeHex40(priorHead) || !isMergeHex40(newHead)) {
      return INVALID_CARRY;
    }

    const priorPatchId = normalizePatchId(fields.priorPatchId);
    const newPatchId = normalizePatchId(fields.newPatchId);
    if (priorPatchId === null || newPatchId === null) {
      return INVALID_CARRY;
    }

    const tier = readTier(fields.tier);
    const policyTier = readTier(fields.policyTier);
    if (tier === null || policyTier === null) {
      return INVALID_CARRY;
    }

    const reviewerFamily = normalizeReviewerFamily(fields.reviewerFamily);
    const policyReviewerFamily = normalizeReviewerFamily(fields.policyReviewerFamily);
    if (reviewerFamily === null || policyReviewerFamily === null) {
      return INVALID_CARRY;
    }

    // Every field is valid before a business mismatch is considered, so a
    // malformed field cannot be masked by an earlier disagreement.
    // The repository is compared case-sensitively: `Fleet` is not `fleet`.
    if (priorRepository.owner !== newRepository.owner || priorRepository.repo !== newRepository.repo) {
      return REPOSITORY_MISMATCH;
    }
    if (priorHead === newHead) {
      return SAME_HEAD;
    }
    if (priorPatchId !== newPatchId) {
      return PATCH_ID_MISMATCH;
    }
    if (tier !== policyTier) {
      return TIER_MISMATCH;
    }
    if (reviewerFamily !== policyReviewerFamily) {
      return REVIEWER_FAMILY_MISMATCH;
    }

    return Object.freeze({
      ok: true,
      carry: Object.freeze({
        owner: priorRepository.owner,
        repo: priorRepository.repo,
        priorAttestedHeadOid: priorHead,
        newHeadOid: newHead,
        patchId: priorPatchId,
        tier,
        reviewerFamily,
      }),
    });
  } catch {
    return INVALID_CARRY;
  }
}

/**
 * The count of merge-queue park events by reason.
 *
 * Every event names one reason from the closed list; a well-formed token
 * outside the list refuses the whole count with `unknown-reason`, so a
 * successful summary never hides an unclassified park. The same multiset of
 * reasons yields the same counts in any order.
 *
 * Cost bound: one bounded snapshot pass under `PARK_SUMMARY_LIMITS` — an
 * over-cap length refuses from the length descriptor before any element is
 * walked — and one counted pass over at most `PARK_REASON_EVENT_CAP` copied
 * records, O(cap).
 */
export function summarizeMergeParkReasons(events: unknown, isProxy: IsProxy): MergeParkSummary {
  try {
    const snapshot = snapshotPlainData(events, isProxy, PARK_SUMMARY_LIMITS);
    if (!snapshot.ok) {
      return snapshot.reason === 'too-many-items' ? TOO_MANY_EVENTS : INVALID_SUMMARY;
    }
    const value = snapshot.value;
    if (!Array.isArray(value)) {
      return INVALID_SUMMARY;
    }
    const counts = emptyCounts();
    let total = 0;
    for (const event of value) {
      if (typeof event !== 'object' || event === null || Array.isArray(event)) {
        return INVALID_SUMMARY;
      }
      if (!hasExactKeys(event, EVENT_KEYS)) {
        return INVALID_SUMMARY;
      }
      const reason = (event as { reason: unknown }).reason;
      if (typeof reason !== 'string' || !LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(reason)) {
        return INVALID_SUMMARY;
      }
      if (!isSummaryReason(reason)) {
        return UNKNOWN_REASON;
      }
      counts[reason] += 1;
      total += 1;
    }
    return Object.freeze({
      ok: true,
      counts: Object.freeze(counts) as MergeParkReasonCounts,
      total,
    });
  } catch {
    return INVALID_SUMMARY;
  }
}
