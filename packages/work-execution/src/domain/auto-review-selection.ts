/**
 * AUTOREV-1: select the open pull requests that need an automatic review.
 *
 * Pure and unwired. The caller supplies the forge's open-pull-request facts,
 * the recorded reviews and the per-pass cap. A pull request is eligible only
 * when it is not a draft, carries exactly one of the two tier labels and that
 * label is `tier:2`, every required check is `passed`, and the exact
 * `(number, headSha)` has no recorded review. `premerge` is never a required
 * check, so its state cannot block selection.
 *
 * All caller data is untrusted. Each list is copied exactly once through
 * `snapshotPlainData`; only the frozen copy is read afterwards. A getter is
 * never run, a Proxy is detected before reflection, and every malformed or
 * hostile shape is a typed refusal rather than an exception.
 *
 * Cost bound: O(own keys), one enumeration per record, plus O(items), where
 * pull requests, reviews, labels, checks and text are bounded by the named
 * constants below. The fixed-width radix pass orders pull-request numbers in
 * O(items); no unbound iteration is possible.
 */

import {
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataSnapshot,
} from "@fleet/shared";

export const AUTO_REVIEW_MAX_PULL_REQUESTS = 500;
export const AUTO_REVIEW_MAX_REVIEWS = 500;
export const AUTO_REVIEW_MAX_LABELS = 32;
export const AUTO_REVIEW_MAX_CHECKS = 64;
export const AUTO_REVIEW_MAX_TEXT_LENGTH = 256;

export const AUTO_REVIEW_SKIP_REASONS = Object.freeze([
  "draft",
  "tier-unclear",
  "tier-not-2",
  "checks-not-passed",
  "already-reviewed",
  "max-per-pass",
] as const);

export type AutoReviewSkipReason = (typeof AUTO_REVIEW_SKIP_REASONS)[number];

export type AutoReviewCheckState = "passed" | "failed" | "pending" | "unknown";

export interface AutoReviewCheckFact {
  readonly name: string;
  readonly state: AutoReviewCheckState;
  readonly required: boolean;
}

export interface AutoReviewPullRequestFact {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly labels: readonly string[];
  readonly checks: readonly AutoReviewCheckFact[];
  readonly draft: boolean;
}

export interface AutoReviewRecordedReview {
  readonly number: number;
  readonly headSha: string;
}

export interface AutoReviewSelectedPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
}

export interface AutoReviewSkippedPullRequest {
  readonly number: number;
  readonly reason: AutoReviewSkipReason;
}

export type AutoReviewSelectionResult =
  | {
      readonly ok: true;
      readonly selected: readonly AutoReviewSelectedPullRequest[];
      readonly skipped: readonly AutoReviewSkippedPullRequest[];
    }
  | {
      readonly ok: false;
      readonly reason: "invalid-input" | "over-bound";
      readonly selected: readonly [];
      readonly skipped: readonly [];
    };

export const AUTO_REVIEW_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: AUTO_REVIEW_MAX_PULL_REQUESTS,
  maxNodes: 160_000,
  maxStringLength: 512,
});

const PULL_REQUEST_KEYS = Object.freeze([
  "number",
  "headSha",
  "baseRef",
  "labels",
  "checks",
  "draft",
] as const);
const REVIEW_KEYS = Object.freeze(["number", "headSha"] as const);
const CHECK_KEYS = Object.freeze(["name", "state", "required"] as const);
const TIER_ONE_LABEL = "tier:1";
const TIER_TWO_LABEL = "tier:2";
const PREMERGE_CHECK = "premerge";
const SHA_40 = /^[0-9a-f]{40}$/;
const NUMBER_RADIX_PASSES = 7;

const EMPTY_RESULT = Object.freeze({
  ok: false,
  reason: "invalid-input",
  selected: Object.freeze([]),
  skipped: Object.freeze([]),
}) as AutoReviewSelectionResult;

const OVER_BOUND_RESULT = Object.freeze({
  ok: false,
  reason: "over-bound",
  selected: Object.freeze([]),
  skipped: Object.freeze([]),
}) as AutoReviewSelectionResult;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(record);
  return (
    own.length === keys.length &&
    keys.every((key) => Object.hasOwn(record, key))
  );
}

function isPullRequestNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isMaxPerPass(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHeadSha(value: unknown): value is string {
  return typeof value === "string" && SHA_40.test(value);
}

function isText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= AUTO_REVIEW_MAX_TEXT_LENGTH
  );
}

function isCheckState(value: unknown): value is AutoReviewCheckState {
  return (
    value === "passed" ||
    value === "failed" ||
    value === "pending" ||
    value === "unknown"
  );
}

function readLabels(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > AUTO_REVIEW_MAX_LABELS) {
    return null;
  }
  const labels: string[] = [];
  for (const label of value) {
    if (!isText(label)) {
      return null;
    }
    labels.push(label);
  }
  return labels;
}

function readChecks(value: unknown): readonly AutoReviewCheckFact[] | null {
  if (!Array.isArray(value) || value.length > AUTO_REVIEW_MAX_CHECKS) {
    return null;
  }
  const checks: AutoReviewCheckFact[] = [];
  const names = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || !hasExactKeys(entry, CHECK_KEYS)) {
      return null;
    }
    const { name, state, required } = entry;
    if (
      !isText(name) ||
      !isCheckState(state) ||
      typeof required !== "boolean" ||
      names.has(name)
    ) {
      return null;
    }
    names.add(name);
    checks.push(Object.freeze({ name, state, required }));
  }
  return Object.freeze(checks);
}

function readPullRequest(value: unknown): AutoReviewPullRequestFact | null {
  if (!isRecord(value) || !hasExactKeys(value, PULL_REQUEST_KEYS)) {
    return null;
  }
  const { number, headSha, baseRef, labels, checks, draft } = value;
  const labelFacts = readLabels(labels);
  const checkFacts = readChecks(checks);
  if (
    !isPullRequestNumber(number) ||
    !isHeadSha(headSha) ||
    !isText(baseRef) ||
    labelFacts === null ||
    checkFacts === null ||
    typeof draft !== "boolean"
  ) {
    return null;
  }
  return Object.freeze({
    number,
    headSha,
    baseRef,
    labels: Object.freeze([...labelFacts]),
    checks: checkFacts,
    draft,
  });
}

function readReview(value: unknown): AutoReviewRecordedReview | null {
  if (!isRecord(value) || !hasExactKeys(value, REVIEW_KEYS)) {
    return null;
  }
  const { number, headSha } = value;
  if (!isPullRequestNumber(number) || !isHeadSha(headSha)) {
    return null;
  }
  return Object.freeze({ number, headSha });
}

function readPullRequests(
  value: unknown,
): readonly AutoReviewPullRequestFact[] | null {
  if (!Array.isArray(value) || value.length > AUTO_REVIEW_MAX_PULL_REQUESTS) {
    return null;
  }
  const pullRequests: AutoReviewPullRequestFact[] = [];
  const numbers = new Set<number>();
  for (const entry of value) {
    const pullRequest = readPullRequest(entry);
    if (pullRequest === null || numbers.has(pullRequest.number)) {
      return null;
    }
    numbers.add(pullRequest.number);
    pullRequests.push(pullRequest);
  }
  return pullRequests;
}

function readReviews(
  value: unknown,
): ReadonlyMap<number, ReadonlySet<string>> | null {
  if (!Array.isArray(value) || value.length > AUTO_REVIEW_MAX_REVIEWS) {
    return null;
  }
  const reviews = new Map<number, Set<string>>();
  for (const entry of value) {
    const review = readReview(entry);
    if (review === null) {
      return null;
    }
    const heads = reviews.get(review.number) ?? new Set<string>();
    heads.add(review.headSha);
    reviews.set(review.number, heads);
  }
  return reviews;
}

function refusalFor(snapshot: PlainDataSnapshot): AutoReviewSelectionResult {
  if (
    !snapshot.ok &&
    snapshot.reason === "too-many-items" &&
    snapshot.path === null
  ) {
    return OVER_BOUND_RESULT;
  }
  return EMPTY_RESULT;
}

function tierLabels(labels: readonly string[]): readonly string[] {
  return labels.filter(
    (label) => label === TIER_ONE_LABEL || label === TIER_TWO_LABEL,
  );
}

function skipReason(
  pullRequest: AutoReviewPullRequestFact,
  reviewedHeads: ReadonlySet<string> | undefined,
): AutoReviewSkipReason | null {
  if (pullRequest.draft) {
    return "draft";
  }
  const tiers = tierLabels(pullRequest.labels);
  if (tiers.length !== 1) {
    return "tier-unclear";
  }
  if (tiers[0] !== TIER_TWO_LABEL) {
    return "tier-not-2";
  }
  const requiredCheckFailed = pullRequest.checks.some(
    (check) =>
      check.required &&
      check.name !== PREMERGE_CHECK &&
      check.state !== "passed",
  );
  if (requiredCheckFailed) {
    return "checks-not-passed";
  }
  if (reviewedHeads?.has(pullRequest.headSha) === true) {
    return "already-reviewed";
  }
  return null;
}

/**
 * Order positive safe-integer pull-request numbers with a fixed-width radix
 * pass. Seven byte passes cover every safe integer, so this is O(items), not
 * O(items log items), and the item count is bounded above.
 */
function orderByNumber(
  pullRequests: readonly AutoReviewPullRequestFact[],
): readonly AutoReviewPullRequestFact[] {
  const ordered = [...pullRequests];
  const buckets: AutoReviewPullRequestFact[][] = Array.from(
    { length: 256 },
    () => [],
  );
  for (let pass = 0; pass < NUMBER_RADIX_PASSES; pass += 1) {
    for (const bucket of buckets) {
      bucket.length = 0;
    }
    const shift = pass * 8;
    for (const pullRequest of ordered) {
      const byte = Math.floor(pullRequest.number / 2 ** shift) % 256;
      buckets[byte].push(pullRequest);
    }
    let index = 0;
    for (const bucket of buckets) {
      for (const pullRequest of bucket) {
        ordered[index] = pullRequest;
        index += 1;
      }
    }
  }
  return ordered;
}

/**
 * Select the pull requests that need a review in this pass. A malformed fact,
 * review, check or cap is `invalid-input`; more than the named bound in either
 * input list is `over-bound`. Both refusals select and skip nothing.
 */
export function selectPullRequestsForAutomaticReview(
  pullRequests: unknown,
  recordedReviews: unknown,
  maxPerPass: unknown,
  isProxy: IsProxy,
): AutoReviewSelectionResult {
  try {
    if (!isMaxPerPass(maxPerPass)) {
      return EMPTY_RESULT;
    }
    const pullRequestSnapshot = snapshotPlainData(
      pullRequests,
      isProxy,
      AUTO_REVIEW_SNAPSHOT_LIMITS,
    );
    if (!pullRequestSnapshot.ok) {
      return refusalFor(pullRequestSnapshot);
    }
    const reviewSnapshot = snapshotPlainData(
      recordedReviews,
      isProxy,
      AUTO_REVIEW_SNAPSHOT_LIMITS,
    );
    if (!reviewSnapshot.ok) {
      return refusalFor(reviewSnapshot);
    }
    const parsedPullRequests = readPullRequests(pullRequestSnapshot.value);
    const parsedReviews = readReviews(reviewSnapshot.value);
    if (parsedPullRequests === null || parsedReviews === null) {
      return EMPTY_RESULT;
    }

    const selected: AutoReviewSelectedPullRequest[] = [];
    const skipped: AutoReviewSkippedPullRequest[] = [];
    for (const pullRequest of orderByNumber(parsedPullRequests)) {
      const reason = skipReason(
        pullRequest,
        parsedReviews.get(pullRequest.number),
      );
      if (reason !== null) {
        skipped.push(Object.freeze({ number: pullRequest.number, reason }));
        continue;
      }
      if (selected.length >= maxPerPass) {
        skipped.push(
          Object.freeze({ number: pullRequest.number, reason: "max-per-pass" }),
        );
        continue;
      }
      selected.push(
        Object.freeze({
          number: pullRequest.number,
          headSha: pullRequest.headSha,
          baseRef: pullRequest.baseRef,
        }),
      );
    }
    return Object.freeze({
      ok: true,
      selected: Object.freeze(selected),
      skipped: Object.freeze(skipped),
    });
  } catch {
    return EMPTY_RESULT;
  }
}
