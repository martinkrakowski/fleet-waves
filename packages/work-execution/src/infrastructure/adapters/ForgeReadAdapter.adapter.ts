// @generated adapter scaffold — implemented for lane AM4b-2.
/**
 * ForgeReadAdapter implements ForgeReadPort through the reviewed GitHub CLI
 * subprocess: one read-only `gh pr view` per call, by number or head branch,
 * with an optional per-call repository. Anything that cannot be read or
 * verified is unavailable, never a guess and never absence. Auto-merge A13
 * and the conductor's reconcile read it; the work board (WB5c) adds the list
 * read to this same port.
 */

import type {
  ForgeListedPullRequest,
  ForgeReadPort,
  ListedPullRequestCiState,
  ListPullRequestsRequest,
  ListPullRequestsResult,
  ListMergedPullRequestsRequest,
  ListMergedPullRequestsResult,
  ListMergedPullRequestsSinceRequest,
  ListMergedPullRequestsSinceResult,
  ListOpenPullRequestHeadsRequest,
  ListOpenPullRequestHeadsResult,
  ListOpenPullRequestReviewFactsRequest,
  ListOpenPullRequestReviewFactsResult,
  OpenPullRequestHeadSummary,
  OpenPullRequestReviewFacts,
  PullRequestCheckConclusion,
  PullRequestCheckFact,
  ReadPullRequestDiffRequest,
  ReadPullRequestDiffResult,
  ListOpenPullRequestsByBaseRequest,
  ListOpenPullRequestsByBaseResult,
  MergedPullRequestSinceSummary,
  MergedPullRequestSummary,
  MergedPullRequestUnavailableReason,
  OpenPullRequestSummary,
  BaseBranchCiUnavailableReason,
  ReadBaseBranchCiStateRequest,
  ReadBaseBranchCiStateResult,
  CommitContextUnavailableReason,
  PullRequestCiCost,
  PullRequestCiCostUnavailableReason,
  PullRequestBodyUnavailableReason,
  PullRequestChangedFilesUnknownReason,
  PullRequestRef,
  PullRequestSnapshot,
  ReadCommitContextRequest,
  ReadCommitContextResult,
  ReadPullRequestBodyRequest,
  ReadPullRequestBodyResult,
  ReadPullRequestChangedFilesRequest,
  ReadPullRequestChangedFilesResult,
  ReadPullRequestCiCostRequest,
  ReadPullRequestCiCostResult,
  ReadPullRequestRequest,
  ReadPullRequestResult,
  WorkflowCiCost,
  ChangedFileStatus,
  CommitChangedFile,
  MergeRuleReadUnavailableReason,
  ReadCommitChangesRequest,
  ReadCommitChangesResult,
  ReadFileFirstLineRequest,
  ReadFileFirstLineResult,
  ReadRepositoryVisibilityRequest,
  ReadRepositoryVisibilityResult,
  ListDocumentedPackagesRequest,
  ListDocumentedPackagesResult,
  ListPullRequestFileSizesRequest,
  ListPullRequestFileSizesResult,
  PullRequestFileSize,
  ReadPullRequestSizeRequest,
  ReadPullRequestSizeResult,
} from '../../application/ports/out/ForgeReadPort.out-port.js';
import {
  MAX_PULL_REQUEST_CHANGED_FILES,
  MAX_PULL_REQUEST_NUMBER,
  screenRepoRelativePath,
} from '../../domain/held-work-order.js';
import {
  DEFAULT_MERGED_PULL_REQUESTS_SINCE_LIMIT,
  MAX_MERGED_PULL_REQUESTS,
  MAX_MERGE_RECORD_BACKFILL,
  MAX_MERGED_PULL_REQUESTS_SINCE,
  MAX_OPEN_PULL_REQUEST_REVIEW_FACTS,
  MAX_PULL_REQUEST_DIFF_BYTES,
  CHANGED_FILE_STATUSES,
  MAX_COMMIT_CHANGED_FILES,
} from '../../application/ports/out/ForgeReadPort.out-port.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import type { ContainsCommitRequest, ContainsCommitResult } from '../../application/ports/out/ForgeAncestryPort.out-port.js';
import type { ForgeAncestryPort } from '../../application/ports/out/ForgeAncestryPort.out-port.js';
import { parseBaseBranch } from '../../domain/base-branch.js';
import {
  readExactPlainRecord,
  readPlainRecordWithOptionalKeys,
} from '../../domain/plain-record-reads.js';
import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
} from '@fleet/shared';
import { types } from 'node:util';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isSafeBranchName } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';

export interface ForgeReadAdapterOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** Test hook: overrides the read deadline (READ_TIMEOUT_MS). */
  readonly timeoutMs?: number;
}

/** Always ask for state and head: `--json number` alone is answered without the forge. */
export const PULL_REQUEST_VIEW_FIELDS =
  'number,state,headRefOid,headRefName,baseRefName,mergedAt,closedAt,mergeCommit,mergeStateStatus,isCrossRepository,headRepositoryOwner';

/** The only keys one `gh pr view` answer may carry: exactly the fields asked for. */
const PULL_REQUEST_VIEW_KEYS: readonly string[] = PULL_REQUEST_VIEW_FIELDS.split(',');

const HEX_40 = /^[0-9a-f]{40}$/;
const ALL_DIGITS = /^\d+$/;

/** Deadline for one `gh pr view`; a read that outlives it is unavailable. */
const READ_TIMEOUT_MS = 30_000;
/** Stdout above one mebibyte is not parsed; it is unavailable. */
const READ_MAX_STDOUT_BYTES = 1_048_576;

/** Marker error for the losing read deadline inside the race. */
const READ_TIMED_OUT = 'gh pr view timed out';

const UNAVAILABLE_UNREADABLE: ReadPullRequestResult = {
  outcome: 'unavailable',
  reason: 'gh pr view returned an unreadable pull request',
};

const UNAVAILABLE_DIFFERENT: ReadPullRequestResult = {
  outcome: 'unavailable',
  reason: 'gh pr view answered for a different pull request',
};

const UNAVAILABLE_UNREADABLE_COMPARE: ContainsCommitResult = {
  outcome: 'unavailable',
  reason: 'gh api compare returned an unreadable answer',
};

function isValidRepository(repository: {
  readonly owner?: unknown;
  readonly repo?: unknown;
}): repository is { readonly owner: string; readonly repo: string } {
  return isValidRepositorySegment(repository.owner) && isValidRepositorySegment(repository.repo);
}

function parseSafeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function parseState(value: unknown): PullRequestSnapshot['state'] | null {
  if (value === 'OPEN') return 'open';
  if (value === 'MERGED') return 'merged';
  if (value === 'CLOSED') return 'closed';
  return null;
}

/** CLEAN → clean, BEHIND → behind, BLOCKED/DIRTY/UNSTABLE → blocked, anything else or absent → unknown. */
export function parseMergeStateStatus(value: unknown): PullRequestSnapshot['mergeState'] {
  if (value === 'CLEAN') return 'clean';
  if (value === 'BEHIND') return 'behind';
  if (value === 'BLOCKED' || value === 'DIRTY' || value === 'UNSTABLE') return 'blocked';
  return 'unknown';
}

function parseHex40(value: unknown): string | null {
  return typeof value === 'string' && HEX_40.test(value) ? value : null;
}

function parseNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Returns `undefined` when invalid, `null` for an absent timestamp. */
function parseTimestamp(value: unknown): string | null | undefined {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  if (Number.isNaN(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

/** Returns `undefined` when invalid, `null` when no merge commit. */
function parseMergeCommit(value: unknown): string | null | undefined {
  if (value === null) return null;
  const oid = readExactPlainRecord(value, ['oid'])?.oid;
  return typeof oid === 'string' && HEX_40.test(oid) ? oid : undefined;
}

/**
 * The head repository's owner login from one `gh pr view` record: GitHub
 * answers an owner object carrying `login`, and at most `id` and `name` beside
 * it; a plain string is also accepted.
 * `null` when absent or unreadable — never assumed same-repository.
 */
function parseHeadRepositoryOwner(value: unknown): string | null {
  if (typeof value === 'string') {
    return value.length > 0 ? value : null;
  }
  const login = readPlainRecordWithOptionalKeys(value, ['login'], ['id', 'name'])?.login;
  return typeof login === 'string' && login.length > 0 ? login : null;
}

/** Pure parse of one `gh pr view --json PULL_REQUEST_VIEW_FIELDS` stdout, checked against the ref. */
export function parsePullRequestView(stdout: string, ref: PullRequestRef): ReadPullRequestResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return UNAVAILABLE_UNREADABLE;
  }
  // A key outside the requested fields is unreadable. An absent one is judged
  // by its own field check below.
  const record = readPlainRecordWithOptionalKeys(parsed, [], PULL_REQUEST_VIEW_KEYS);
  if (record === null) {
    return UNAVAILABLE_UNREADABLE;
  }
  const number = parseSafeInteger(record.number);
  const state = parseState(record.state);
  const headSha = parseHex40(record.headRefOid);
  const headRef = parseNonEmptyString(record.headRefName);
  const baseRef = parseNonEmptyString(record.baseRefName);
  const mergedAtIso = parseTimestamp(record.mergedAt);
  const closedAtIso = parseTimestamp(record.closedAt);
  const mergeCommitSha = parseMergeCommit(record.mergeCommit);
  const mergeState = parseMergeStateStatus(record.mergeStateStatus);
  const isCrossRepository = typeof record.isCrossRepository === 'boolean' ? record.isCrossRepository : null;
  const headRepositoryOwner = parseHeadRepositoryOwner(record.headRepositoryOwner);
  if (
    number === null ||
    state === null ||
    headSha === null ||
    headRef === null ||
    baseRef === null ||
    mergedAtIso === undefined ||
    closedAtIso === undefined ||
    mergeCommitSha === undefined ||
    // A missing or unreadable fork field refuses the whole read: unknown stays
    // unknown, and a consumer never assumes same-repository.
    isCrossRepository === null ||
    headRepositoryOwner === null
  ) {
    return UNAVAILABLE_UNREADABLE;
  }
  if ((state === 'merged') !== (mergedAtIso !== null)) {
    return UNAVAILABLE_UNREADABLE;
  }
  if (ref.kind === 'number' && ref.number !== number) {
    return UNAVAILABLE_DIFFERENT;
  }
  // A branch name only identifies a pull request of this repository; a number
  // names one pull request, wherever its head lives.
  if (ref.kind === 'branch' && (ref.branchName !== headRef || isCrossRepository !== false)) {
    return UNAVAILABLE_DIFFERENT;
  }
  const pullRequest: PullRequestSnapshot = {
    number,
    state,
    mergeState,
    ...(record.mergeStateStatus === 'DIRTY' ? { conflicted: true } : {}),
    headSha,
    headRef,
    baseRef,
    isCrossRepository,
    headRepositoryOwner,
    mergedAtIso,
    closedAtIso,
    mergeCommitSha,
  };
  return { outcome: 'found', pullRequest };
}

/**
 * Pure parse of one `gh api repos/<owner>/<repo>/compare/<base>...<head>`
 * stdout (CT-2b): `identical` or `ahead` means the head contains the base;
 * `behind` or `diverged` means it does not; anything else (unparsable,
 * missing or an unknown status) is unavailable, never a guess.
 */
export function parseCompareStatus(stdout: string): ContainsCommitResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return UNAVAILABLE_UNREADABLE_COMPARE;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return UNAVAILABLE_UNREADABLE_COMPARE;
  }
  const status = (parsed as Record<string, unknown>).status;
  if (status === 'identical' || status === 'ahead') {
    return { outcome: 'answered', contains: true };
  }
  if (status === 'behind' || status === 'diverged') {
    return { outcome: 'answered', contains: false };
  }
  return UNAVAILABLE_UNREADABLE_COMPARE;
}

/**
 * The jq program that reduces every page to one line per pull request with
 * only the three fields the port returns, so no title, body, author or label
 * ever reaches this process.
 */
export const OPEN_PULL_REQUESTS_JQ = '.[] | {number: .number, head: {sha: .head.sha}, base: {ref: .base.ref}}';

/** Same-repository pull requests only: a fork's branch of the same name is never a conducted head. */
export const OPEN_PULL_REQUEST_HEADS_JQ =
  '.[] | select(.head.repo != null and .head.repo.full_name == .base.repo.full_name) | {number: .number, head: {ref: .head.ref}, base: {ref: .base.ref}}';

const MAX_OPEN_PULL_REQUEST_HEADS = 1000;
const HEAD_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * Pure parse of the `OPEN_PULL_REQUEST_HEADS_JQ` stdout: one JSON object per
 * line. A line that is not exactly `{number, head: {ref}, base: {ref}}` with
 * well-formed names makes the whole answer unavailable, never a shorter list.
 */
export function parseOpenPullRequestHeads(stdout: string): ListOpenPullRequestHeadsResult {
  const unreadable: ListOpenPullRequestHeadsResult = {
    outcome: 'unavailable',
    reason: 'gh api pulls returned an unreadable answer',
  };
  const seen = new Set<number>();
  const pullRequests: OpenPullRequestHeadSummary[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim().length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return unreadable;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return unreadable;
    }
    const record = parsed as Record<string, unknown>;
    const head = record.head as Record<string, unknown> | null | undefined;
    const base = record.base as Record<string, unknown> | null | undefined;
    const number = parseSafeInteger(record.number);
    const headRef = head !== null && typeof head === 'object' ? head.ref : undefined;
    const baseRef = base !== null && typeof base === 'object' ? base.ref : undefined;
    if (
      number === null ||
      typeof headRef !== 'string' ||
      typeof baseRef !== 'string' ||
      !HEAD_REF_PATTERN.test(headRef) ||
      !HEAD_REF_PATTERN.test(baseRef)
    ) {
      return unreadable;
    }
    if (!seen.has(number)) {
      seen.add(number);
      pullRequests.push({ number, headRef, baseRef });
    }
    if (pullRequests.length > MAX_OPEN_PULL_REQUEST_HEADS) {
      return { outcome: 'unavailable', reason: 'too many open pull requests' };
    }
  }
  return { outcome: 'listed', pullRequests };
}

// --- Open-pull-request review facts and unified diff ------------------------

export { MAX_OPEN_PULL_REQUEST_REVIEW_FACTS, MAX_PULL_REQUEST_DIFF_BYTES };

/**
 * The exact fields requested from `gh pr list`; no title, body or author is
 * read. The answer is judged in this process and is never projected by a
 * filter outside it: such a projection drops the reserved keys of a pull
 * request, a label or a check before the validation can refuse them, and the
 * answer then reads as complete when the forge never sent it that way.
 */
export const OPEN_PULL_REQUEST_REVIEW_FACTS_JSON_FIELDS =
  'number,headRefOid,baseRefName,labels,statusCheckRollup,isDraft,isCrossRepository';

/** GitHub answers a label or check connection in pages of 100: that many may be cut. */
export const MAX_REVIEW_FACT_PAGE_ITEMS = 100;

/** The media type that makes the pull-request API answer with a unified diff. */
export const PULL_REQUEST_DIFF_ACCEPT = 'application/vnd.github.v3.diff';

const REVIEW_FACT_NAME_MAX_LENGTH = 256;
/** Control, format, lone surrogate and line/paragraph separator characters. */
const REVIEW_FACT_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

type ReviewFactsParseFailure = 'page-limit' | 'unreadable-review-facts';

type ParsedReviewFact =
  | { readonly kind: 'fact'; readonly fact: OpenPullRequestReviewFacts }
  | { readonly kind: 'cross-repository' }
  | { readonly kind: 'fail'; readonly reason: ReviewFactsParseFailure };

type ReviewFactsPart<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'fail'; readonly reason: ReviewFactsParseFailure };

function reviewFactsUnavailable(reason: ReviewFactsParseFailure): ListOpenPullRequestReviewFactsResult {
  return { outcome: 'unavailable', reason };
}

/** A label name, check name or base branch: 1 to 256 UTF-16 units of screened text. */
function isSafeReviewFactName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REVIEW_FACT_NAME_MAX_LENGTH &&
    !REVIEW_FACT_NAME_FORBIDDEN.test(value) &&
    !isSecretShapedText(value)
  );
}

/** The conclusion of a completed check run; null when the forge's value is malformed. */
function completedCheckConclusion(value: unknown): PullRequestCheckConclusion | null {
  if (value === 'SUCCESS') return 'success';
  if (value === 'FAILURE' || value === 'STARTUP_FAILURE') return 'failure';
  if (value === 'CANCELLED') return 'cancelled';
  if (value === 'SKIPPED') return 'skipped';
  if (value === 'TIMED_OUT') return 'timed-out';
  if (value === 'ACTION_REQUIRED') return 'action-required';
  if (value === 'NEUTRAL') return 'neutral';
  if (value === 'STALE') return 'stale';
  if (value === null || typeof value === 'string') return 'other';
  return null;
}

/**
 * The conclusion of a check run: a completed run by its conclusion, a known
 * in-flight status with no conclusion as pending, anything else unreadable.
 */
function checkRunConclusion(status: unknown, conclusion: unknown): PullRequestCheckConclusion | null {
  if (status === 'COMPLETED') {
    return completedCheckConclusion(conclusion);
  }
  if (typeof status === 'string' && IN_FLIGHT_CHECK_STATUSES.has(status) && (conclusion === null || conclusion === '')) {
    return 'pending';
  }
  return null;
}

/** The conclusion of a legacy commit status context; null when malformed. */
function statusContextConclusion(value: unknown): PullRequestCheckConclusion | null {
  if (value === 'SUCCESS') return 'success';
  if (value === 'FAILURE' || value === 'ERROR') return 'failure';
  if (value === 'PENDING' || value === 'EXPECTED') return 'pending';
  if (typeof value === 'string') return 'other';
  return null;
}

/** Parse the label names of one pull request; a duplicate name is unreadable. */
function parseReviewFactLabels(value: unknown): ReviewFactsPart<readonly string[]> {
  if (!Array.isArray(value)) {
    return { kind: 'fail', reason: 'unreadable-review-facts' };
  }
  if (value.length >= MAX_REVIEW_FACT_PAGE_ITEMS) {
    return { kind: 'fail', reason: 'page-limit' };
  }
  const names: string[] = [];
  for (const entry of value) {
    const label = plainRecordWithoutReservedKeys(entry);
    if (label === null || !isSafeReviewFactName(label.name)) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    if (names.includes(label.name)) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    names.push(label.name);
  }
  return { kind: 'ok', value: names };
}

/** Parse one check run or status context into a name and a normalized conclusion. */
function parseReviewFactCheck(value: unknown): ReviewFactsPart<PullRequestCheckFact> {
  const check = plainRecordWithoutReservedKeys(value);
  if (check === null) {
    return { kind: 'fail', reason: 'unreadable-review-facts' };
  }
  if (check.__typename === 'CheckRun') {
    if (!isSafeReviewFactName(check.name)) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    const conclusion = checkRunConclusion(check.status, check.conclusion);
    if (conclusion === null) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    return { kind: 'ok', value: { name: check.name, conclusion } };
  }
  if (check.__typename === 'StatusContext') {
    if (!isSafeReviewFactName(check.context)) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    const conclusion = statusContextConclusion(check.state);
    if (conclusion === null) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    return { kind: 'ok', value: { name: check.context, conclusion } };
  }
  return { kind: 'fail', reason: 'unreadable-review-facts' };
}

/** Parse the check rollup of one pull request; a duplicate check name is unreadable. */
function parseReviewFactChecks(value: unknown): ReviewFactsPart<readonly PullRequestCheckFact[]> {
  if (!Array.isArray(value)) {
    return { kind: 'fail', reason: 'unreadable-review-facts' };
  }
  if (value.length >= MAX_REVIEW_FACT_PAGE_ITEMS) {
    return { kind: 'fail', reason: 'page-limit' };
  }
  const checks: PullRequestCheckFact[] = [];
  for (const entry of value) {
    const parsed = parseReviewFactCheck(entry);
    if (parsed.kind === 'fail') {
      return parsed;
    }
    if (checks.some((check) => check.name === parsed.value.name)) {
      return { kind: 'fail', reason: 'unreadable-review-facts' };
    }
    checks.push(parsed.value);
  }
  return { kind: 'ok', value: checks };
}

/** True only when the node's own `isCrossRepository` is exactly `true`; no other field is read. */
function isCrossRepositoryNode(value: unknown): boolean {
  const node = objectAt(value);
  return node !== null && ownField(node, 'isCrossRepository') === true;
}

/**
 * Parse one pull-request record. A fork is intentionally outside this read, so
 * it is left out before anything else in it is judged; every other node must
 * say `isCrossRepository: false` and pass the whole validation.
 */
function parseReviewFact(value: unknown): ParsedReviewFact {
  if (isCrossRepositoryNode(value)) {
    return { kind: 'cross-repository' };
  }
  const record = plainRecordWithoutReservedKeys(value);
  if (record === null || record.isCrossRepository !== false) {
    return { kind: 'fail', reason: 'unreadable-review-facts' };
  }
  const number = parseSafeInteger(record.number);
  const headSha = parseHex40(record.headRefOid);
  if (
    number === null ||
    number > MAX_PULL_REQUEST_NUMBER ||
    headSha === null ||
    !isSafeReviewFactName(record.baseRefName) ||
    typeof record.isDraft !== 'boolean'
  ) {
    return { kind: 'fail', reason: 'unreadable-review-facts' };
  }
  const labels = parseReviewFactLabels(record.labels);
  if (labels.kind === 'fail') {
    return labels;
  }
  const checks = parseReviewFactChecks(record.statusCheckRollup);
  if (checks.kind === 'fail') {
    return checks;
  }
  return {
    kind: 'fact',
    fact: {
      number,
      headSha,
      baseRef: record.baseRefName,
      labelNames: labels.value,
      checks: checks.value,
      draft: record.isDraft,
    },
  };
}

/**
 * Parse the complete `gh pr list --json` answer, the forge's own nodes and
 * not a projection of them. A cross-repository record is deliberately omitted
 * and only its `isCrossRepository` is read. Any other node that carries a
 * reserved key (`__proto__`, `constructor`, `prototype`) is unreadable, so the
 * whole answer is unavailable: the reserved key is never dropped before it is
 * judged. Every same-repository record must be readable and unique; a
 * malformed one or a list at the forge's page size makes the whole answer
 * unavailable, never a shorter list.
 */
export function parseOpenPullRequestReviewFacts(stdout: string): ListOpenPullRequestReviewFactsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return reviewFactsUnavailable('unreadable-review-facts');
  }
  if (!Array.isArray(parsed)) {
    return reviewFactsUnavailable('unreadable-review-facts');
  }
  if (parsed.length >= MAX_OPEN_PULL_REQUEST_REVIEW_FACTS) {
    return reviewFactsUnavailable('page-limit');
  }
  const seen = new Set<number>();
  const pullRequests: OpenPullRequestReviewFacts[] = [];
  for (const value of parsed) {
    const fact = parseReviewFact(value);
    if (fact.kind === 'fail') {
      return reviewFactsUnavailable(fact.reason);
    }
    if (fact.kind === 'cross-repository') {
      continue;
    }
    if (seen.has(fact.fact.number)) {
      return reviewFactsUnavailable('unreadable-review-facts');
    }
    seen.add(fact.fact.number);
    pullRequests.push(fact.fact);
  }
  return { outcome: 'listed', pullRequests };
}

/** One open hunk's remaining old and new line counts. */
interface DiffHunkCounts {
  readonly oldRemaining: number;
  readonly newRemaining: number;
}

/** A hunk header: `@@ -old,count +new,count @@`, 1..9 digit values, optional trailing context. */
const DIFF_HUNK_HEADER = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: |$)/;

const DIFF_NO_NEWLINE_MARKER = '\\ No newline at end of file';

/**
 * Parse a unified-diff hunk header into its declared old and new line counts;
 * null when the header is malformed or announces no line at all.
 */
function parseDiffHunkCounts(line: string): DiffHunkCounts | null {
  const match = DIFF_HUNK_HEADER.exec(line);
  if (match === null) {
    return null;
  }
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  if (oldCount === 0 && newCount === 0) {
    return null;
  }
  return { oldRemaining: oldCount, newRemaining: newCount };
}

/** One consumed hunk body line: the remaining counts and whether it used any. */
interface DiffHunkLine {
  readonly counts: DiffHunkCounts;
  readonly counted: boolean;
}

/**
 * Consume one hunk body line against the counts the header declared. The
 * first character decides: a space uses one old and one new line, `-` one old
 * line, `+` one new line (also for `--- old` and `+++ new` inside a hunk). The
 * no-newline marker uses no line. Null when the line cannot fit.
 */
function consumeDiffHunkLine(line: string, counts: DiffHunkCounts): DiffHunkLine | null {
  if (line === DIFF_NO_NEWLINE_MARKER) {
    return { counts, counted: false };
  }
  const first = line.charAt(0);
  if (first === ' ') {
    if (counts.oldRemaining < 1 || counts.newRemaining < 1) {
      return null;
    }
    return {
      counts: { oldRemaining: counts.oldRemaining - 1, newRemaining: counts.newRemaining - 1 },
      counted: true,
    };
  }
  if (first === '-') {
    if (counts.oldRemaining < 1) {
      return null;
    }
    return { counts: { oldRemaining: counts.oldRemaining - 1, newRemaining: counts.newRemaining }, counted: true };
  }
  if (first === '+') {
    if (counts.newRemaining < 1) {
      return null;
    }
    return { counts: { oldRemaining: counts.oldRemaining, newRemaining: counts.newRemaining - 1 }, counted: true };
  }
  return null;
}

/** The state one walk over the diff keeps between lines. */
interface DiffWalkState {
  /** The open hunk's remaining counts, or null outside a hunk. */
  hunk: DiffHunkCounts | null;
  /** The previous line was counted inside the open hunk, so a marker may follow. */
  lastCounted: boolean;
  /** A hunk just ended: one marker, another hunk, a new file or the end may follow. */
  afterHunk: boolean;
  /** The one marker after a finished hunk was already seen. */
  markerSeen: boolean;
  /** The previous line started with `--- `, so `+++ ` must follow. */
  afterOldName: boolean;
  /** The previous line started with `+++ ` after `--- `, so a hunk header must follow. */
  afterNewName: boolean;
}

/** Open a hunk at a validated header line. */
function openDiffHunk(line: string, state: DiffWalkState): boolean {
  const counts = parseDiffHunkCounts(line);
  if (counts === null) {
    return false;
  }
  state.hunk = counts;
  state.lastCounted = false;
  state.afterHunk = false;
  state.markerSeen = false;
  state.afterOldName = false;
  state.afterNewName = false;
  return true;
}

/** Consume one line inside an open hunk; false when it overruns the counts. */
function consumeDiffHunkBodyLine(line: string, state: DiffWalkState): boolean {
  const hunk = state.hunk;
  if (hunk === null) {
    return false;
  }
  if (line === DIFF_NO_NEWLINE_MARKER && !state.lastCounted) {
    return false;
  }
  const consumed = consumeDiffHunkLine(line, hunk);
  if (consumed === null) {
    return false;
  }
  state.hunk = consumed.counts;
  state.lastCounted = consumed.counted;
  if (consumed.counts.oldRemaining === 0 && consumed.counts.newRemaining === 0) {
    state.hunk = null;
    state.afterHunk = true;
    state.markerSeen = false;
  }
  return true;
}

/**
 * Consume one line outside an open hunk. Only a line starting with `@@`,
 * `--- ` or `+++ ` is judged: a hunk header must follow `+++ ` (or a finished
 * hunk), `--- ` must be followed by `+++ `, and after a finished hunk only one
 * marker, another hunk, a new file section or the end may follow. Every other
 * metadata line, a rename, a binary marker or a path with a space passes.
 */
function consumeDiffStructureLine(line: string, state: DiffWalkState): boolean {
  if (state.afterOldName) {
    if (!line.startsWith('+++ ')) {
      return false;
    }
    state.afterOldName = false;
    state.afterNewName = true;
    return true;
  }
  if (state.afterNewName) {
    return openDiffHunk(line, state);
  }
  if (line.startsWith('@@')) {
    return state.afterHunk && openDiffHunk(line, state);
  }
  if (state.afterHunk) {
    if (line === DIFF_NO_NEWLINE_MARKER && !state.markerSeen) {
      state.markerSeen = true;
      return true;
    }
    if (line.startsWith('diff --git ')) {
      state.afterHunk = false;
      state.markerSeen = false;
      return true;
    }
    return false;
  }
  if (line.startsWith('diff --git ')) {
    return true;
  }
  if (line.startsWith('--- ')) {
    state.afterOldName = true;
    return true;
  }
  return line !== DIFF_NO_NEWLINE_MARKER;
}

/**
 * Whether the payload is a structurally complete unified diff: it starts with
 * a file section and ends with a line break, every hunk carries exactly the
 * old and new line counts its header declares, and every file section ends
 * cleanly. A cut exactly between two files, two hunks or two metadata lines
 * cannot be seen in the text; there the forge's exit code is the only guard.
 */
function isCompleteUnifiedDiff(diff: string): boolean {
  if (!diff.startsWith('diff --git ') || !diff.endsWith('\n')) {
    return false;
  }
  const lines = diff.slice(0, -1).split('\n');
  const state: DiffWalkState = {
    hunk: null,
    lastCounted: false,
    afterHunk: false,
    markerSeen: false,
    afterOldName: false,
    afterNewName: false,
  };
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const outside = state.hunk === null;
    const trailingName = index === lines.length - 1 && (line.startsWith('--- ') || line.startsWith('+++ '));
    if (outside && trailingName) {
      return false;
    }
    const accepted = outside ? consumeDiffStructureLine(line, state) : consumeDiffHunkBodyLine(line, state);
    if (!accepted) {
      return false;
    }
  }
  return state.hunk === null && !state.afterOldName && !state.afterNewName;
}

/**
 * Parse the GitHub diff media type's payload. Only a structurally complete
 * unified patch is found; any other non-empty payload is unreadable, never a
 * guessed or cut diff. A cut exactly between two files, two hunks or two
 * metadata lines cannot be seen in the text: the forge's exit code is the
 * only guard there.
 */
export function parsePullRequestDiff(diff: string): ReadPullRequestDiffResult {
  if (typeof diff !== 'string' || diff.length === 0 || !isCompleteUnifiedDiff(diff)) {
    return { outcome: 'unavailable', reason: 'unreadable-diff' };
  }
  return { outcome: 'found', diff };
}

/**
 * One request snapshot: plain data carrying only the allowed keys, read once
 * through the shared plain-data screen. The request comes from our own use
 * case, never from outside, so this existing screen is the whole boundary.
 */
function readReviewFactRequest(
  request: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> | null {
  const record = snapshotPlainDataRecord(request);
  if (record === null) {
    return null;
  }
  const allowed = [...required, ...optional];
  if (Object.keys(record).some((key) => !allowed.includes(key))) {
    return null;
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      return null;
    }
  }
  return record;
}

/** A request timeout read from plain data; never guessed and never clamped. */
function readReviewFactTimeout(value: unknown):
  | { readonly kind: 'ok'; readonly timeoutMs: number | undefined }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'timed-out' } {
  if (value === undefined) {
    return { kind: 'ok', timeoutMs: undefined };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { kind: 'invalid' };
  }
  if (value <= 0) {
    return { kind: 'timed-out' };
  }
  return { kind: 'ok', timeoutMs: value };
}

/** One repository override read without running a getter or accepting an extra key. */
function readReviewFactRepository(value: unknown): { readonly owner: string; readonly repo: string } | null {
  const record = readExactPlainRecord(value, ['owner', 'repo']);
  if (record === null || !isValidRepository(record)) {
    return null;
  }
  return { owner: record.owner, repo: record.repo };
}

type ReviewFactRepositoryResult =
  | { readonly kind: 'ok'; readonly repository: { readonly owner: string; readonly repo: string } }
  | { readonly kind: 'invalid-repository' }
  | { readonly kind: 'forge-not-configured' };

/** Resolve the request's repository override or the adapter's configured one. */
function resolveReviewFactRepository(
  request: Record<string, unknown>,
  owner: string | undefined,
  repo: string | undefined,
): ReviewFactRepositoryResult {
  if (request.repository === undefined) {
    const configured = { owner, repo };
    if (!isValidRepository(configured)) {
      return { kind: 'forge-not-configured' };
    }
    return { kind: 'ok', repository: { owner: configured.owner, repo: configured.repo } };
  }
  const override = readReviewFactRepository(request.repository);
  if (override === null) {
    return { kind: 'invalid-repository' };
  }
  return { kind: 'ok', repository: override };
}

type ReviewFactTargetResult =
  | {
      readonly kind: 'ok';
      readonly repository: { readonly owner: string; readonly repo: string };
      readonly timeoutMs: number | undefined;
    }
  | {
      readonly kind: 'refused';
      readonly reason: 'invalid-request' | 'invalid-repository' | 'timed-out' | 'forge-not-configured';
    };

/** Resolve the common timeout and repository target of one review-facts read. */
function readReviewFactTarget(
  request: Record<string, unknown>,
  owner: string | undefined,
  repo: string | undefined,
): ReviewFactTargetResult {
  const timeout = readReviewFactTimeout(request.timeoutMs);
  if (timeout.kind === 'invalid') {
    return { kind: 'refused', reason: 'invalid-request' };
  }
  if (timeout.kind === 'timed-out') {
    return { kind: 'refused', reason: 'timed-out' };
  }
  const resolved = resolveReviewFactRepository(request, owner, repo);
  if (resolved.kind === 'invalid-repository') {
    return { kind: 'refused', reason: 'invalid-repository' };
  }
  if (resolved.kind === 'forge-not-configured') {
    return { kind: 'refused', reason: 'forge-not-configured' };
  }
  return { kind: 'ok', repository: resolved.repository, timeoutMs: timeout.timeoutMs };
}

/** Screen and parse one complete diff payload without ever returning forge text in a refusal. */
function readBoundedPullRequestDiff(stdout: unknown): ReadPullRequestDiffResult {
  if (typeof stdout !== 'string' || stdout.length === 0) {
    return { outcome: 'unavailable', reason: 'unreadable-diff' };
  }
  if (Buffer.byteLength(stdout, 'utf8') > MAX_PULL_REQUEST_DIFF_BYTES) {
    return { outcome: 'unavailable', reason: 'too-large' };
  }
  if (isSecretShapedText(stdout)) {
    return { outcome: 'unavailable', reason: 'secret-shape' };
  }
  return parsePullRequestDiff(stdout);
}

const UNAVAILABLE_UNREADABLE_LIST: ListOpenPullRequestsByBaseResult = {
  outcome: 'unavailable',
  reason: 'gh api pulls returned an unreadable answer',
};

/** One line of the open-pull-request listing; `null` when it is not exactly the requested shape. */
function parseOpenPullRequestLine(line: string, base: string): OpenPullRequestSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const head = record.head;
  const baseRecord = record.base;
  const number = parseSafeInteger(record.number);
  const headSha =
    head !== null && typeof head === 'object' && !Array.isArray(head)
      ? parseHex40((head as Record<string, unknown>).sha)
      : null;
  const baseRef =
    baseRecord !== null && typeof baseRecord === 'object' && !Array.isArray(baseRecord)
      ? (baseRecord as Record<string, unknown>).ref
      : undefined;
  if (number === null || headSha === null || baseRef !== base) {
    return null;
  }
  return { number, headSha, baseRef: base };
}

/**
 * Pure parse of the `gh api --paginate --jq OPEN_PULL_REQUESTS_JQ` stdout: one
 * JSON object per line, from every page. Every line must be an object with an
 * integer `number`, a 40-hex `head.sha` and exactly the requested `base.ref`;
 * one line that is not (a partial page, another base, anything else) makes the
 * whole answer unavailable, never a shorter list. Empty stdout is the forge's
 * answer of no open pull request; a failed or cut-short call never reaches here
 * because its exit code is not zero.
 */
export function parseOpenPullRequests(stdout: string, base: string): ListOpenPullRequestsByBaseResult {
  const seen = new Set<number>();
  const pullRequests: OpenPullRequestSummary[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim().length === 0) {
      continue;
    }
    const summary = parseOpenPullRequestLine(line, base);
    if (summary === null) {
      return UNAVAILABLE_UNREADABLE_LIST;
    }
    if (!seen.has(summary.number)) {
      seen.add(summary.number);
      pullRequests.push(summary);
    }
  }
  return { outcome: 'listed', pullRequests };
}

// --- CO20: read-only merged-PR CI cost --------------------------------------

/** Pagination pages above this are never read again: the answer stays partial. */
export const MAX_CI_COST_PAGES = 20;
/** Distinct workflows above this make the whole answer too large. */
export const MAX_CI_COST_WORKFLOWS = 256;
/** A workflow name outside 1..128 characters is unreadable, never truncated. */
export const WORKFLOW_NAME_MAX_LENGTH = 128;

/** The GraphQL query: one page of a merged pull request's last commit's check suites. */
export const PULL_REQUEST_CI_COST_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      state
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            oid
            checkSuites(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                workflowRun { workflow { name } }
                checkRuns(first: 100) {
                  pageInfo { hasNextPage }
                  nodes { status startedAt completedAt }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;
const PATH_SHAPED = /[/\\]/;

/**
 * True when a workflow name is a plain, bounded identifier: no control
 * character, no path separator, not `.` or `..`, and never secret-shaped
 * (the name is echoed into the use case's counts, so the check is fail-closed).
 */
export function isSafeWorkflowName(value: string): boolean {
  if (value.length === 0 || value.length > WORKFLOW_NAME_MAX_LENGTH) {
    return false;
  }
  if (CONTROL_CHARACTER.test(value) || PATH_SHAPED.test(value) || value === '.' || value === '..') {
    return false;
  }
  return !containsSecretShape(value) && !LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(value));
}

/**
 * The parsed contribution of one check suite: its workflow name and the
 * billed minutes of its completed check runs; `null` for a non-Actions
 * (external) suite that carries no workflow run.
 */
export interface ParsedCheckSuite {
  readonly workflowName: string | null;
  readonly checkRuns: number;
  readonly billedMinutes: number;
}

/** The pure parse of one GraphQL page of the merged-PR CI-cost read. */
export type PullRequestCiCostPageParse =
  | {
      readonly kind: 'page';
      readonly headSha: string;
      readonly suites: readonly ParsedCheckSuite[];
      readonly hasMore: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'fail'; readonly reason: PullRequestCiCostUnavailableReason };

function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && !(value as unknown[]).some((_, index) => !(index in (value as unknown[])));
}

/**
 * A plain record only: prototype exactly `Object.prototype` or `null`, and
 * not an array. The same rule `readExactPlainRecord` uses (`isPlainRecordObject`).
 * A class instance is unreadable, never a match.
 */
function objectAt(value: unknown): Record<string, unknown> | null {
  return isPlainRecordObject(value) ? value : null;
}

function isoMsOf(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0 || Number.isNaN(Date.parse(value))) {
    return null;
  }
  return Date.parse(value);
}

/**
 * The pure parse of one page: every field is verified, a present non-empty
 * `errors` array is unreadable, a missing pull request is known absence only
 * on page 1 (later pages are partial), and the state must be MERGED for a
 * pull request numbered exactly as asked with one head commit whose oid
 * matches the head and carries sparse-free check suites. A truncated check
 * run list or an incomplete check run is partial; an unmerged pull request
 * is named; nothing is guessed and nothing is echoed but ids and codes.
 */
export function parsePullRequestCiCostPage(
  stdout: unknown,
  pullRequestNumber: number,
  pageIndex: number,
  expectedHeadSha: string | null,
): PullRequestCiCostPageParse {
  let parsed: unknown;
  try {
    parsed = typeof stdout === 'string' ? JSON.parse(stdout) : stdout;
  } catch {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const root = objectAt(parsed);
  if (root === null) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const errors = root.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const data = objectAt(root.data);
  if (data === null) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const repository = objectAt(data.repository);
  if (repository === null) {
    return pageIndex === 0 ? { kind: 'not-found' } : { kind: 'fail', reason: 'partial-ci-cost' };
  }
  const pullRequest = objectAt(repository.pullRequest);
  if (pullRequest === null) {
    return pageIndex === 0 ? { kind: 'not-found' } : { kind: 'fail', reason: 'partial-ci-cost' };
  }
  const number = pullRequest.number;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number !== pullRequestNumber) {
    return { kind: 'fail', reason: 'different-pull-request' };
  }
  if (pullRequest.state !== 'MERGED') {
    return { kind: 'fail', reason: 'pull-request-not-merged' };
  }
  const headSha = pullRequest.headRefOid;
  if (typeof headSha !== 'string' || !HEX_40.test(headSha)) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  if (expectedHeadSha !== null && headSha !== expectedHeadSha) {
    return { kind: 'fail', reason: 'partial-ci-cost' };
  }
  const commits = objectAt(pullRequest.commits);
  if (commits === null) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const nodes = commits.nodes;
  if (!isPlainArray(nodes) || nodes.length !== 1) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const commit = objectAt(objectAt(nodes[0])?.commit);
  if (commit === null || commit.oid !== headSha) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const checkSuites = objectAt(commit.checkSuites);
  if (checkSuites === null) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const suiteNodes = checkSuites.nodes;
  if (!isPlainArray(suiteNodes)) {
    return { kind: 'fail', reason: 'unreadable-ci-cost' };
  }
  const suites: ParsedCheckSuite[] = [];
  for (const suiteNode of suiteNodes) {
    const suite = objectAt(suiteNode);
    if (suite === null) {
      return { kind: 'fail', reason: 'unreadable-ci-cost' };
    }
    const workflowRun = suite.workflowRun;
    if (workflowRun === null) {
      // A non-Actions (external) check suite carries no workflow run.
      continue;
    }
    const run = objectAt(workflowRun);
    const name = run === null ? undefined : objectAt(run.workflow)?.name;
    if (typeof name !== 'string' || !isSafeWorkflowName(name)) {
      return { kind: 'fail', reason: 'unreadable-ci-cost' };
    }
    const checkRuns = objectAt(suite.checkRuns);
    if (checkRuns === null) {
      return { kind: 'fail', reason: 'unreadable-ci-cost' };
    }
    const checkRunsPageInfo = objectAt(checkRuns.pageInfo);
    if (checkRunsPageInfo?.hasNextPage === true) {
      return { kind: 'fail', reason: 'partial-ci-cost' };
    }
    const runNodes = checkRuns.nodes;
    if (!isPlainArray(runNodes)) {
      return { kind: 'fail', reason: 'unreadable-ci-cost' };
    }
    let checkRunCount = 0;
    let billedMinutes = 0;
    for (const runNode of runNodes) {
      const checkRun = objectAt(runNode);
      if (checkRun === null) {
        return { kind: 'fail', reason: 'unreadable-ci-cost' };
      }
      if (checkRun.status !== 'COMPLETED') {
        return { kind: 'fail', reason: 'partial-ci-cost' };
      }
      const startedMs = isoMsOf(checkRun.startedAt);
      const completedMs = isoMsOf(checkRun.completedAt);
      if (startedMs === null || completedMs === null || completedMs < startedMs) {
        return { kind: 'fail', reason: 'unreadable-ci-cost' };
      }
      const minutes = completedMs === startedMs ? 0 : Math.ceil((completedMs - startedMs) / 60_000);
      if (!Number.isSafeInteger(minutes) || minutes < 0) {
        return { kind: 'fail', reason: 'unreadable-ci-cost' };
      }
      checkRunCount += 1;
      const total = billedMinutes + minutes;
      if (!Number.isSafeInteger(total)) {
        return { kind: 'fail', reason: 'ci-cost-too-large' };
      }
      billedMinutes = total;
    }
    suites.push({ workflowName: name, checkRuns: checkRunCount, billedMinutes });
  }
  const pageInfo = objectAt(checkSuites.pageInfo);
  const hasMore = pageInfo?.hasNextPage === true;
  const endCursor = typeof pageInfo?.endCursor === 'string' && pageInfo.endCursor.length > 0 ? pageInfo.endCursor : null;  if (hasMore && endCursor === null) {
    return { kind: 'fail', reason: 'partial-ci-cost' };
  }
  return { kind: 'page', headSha, suites, hasMore, endCursor };
}

// --- SH10: one named check context at one exact commit ----------------------

/** Pagination pages above this are never read again: the answer stays partial. */
export const MAX_COMMIT_CONTEXT_PAGES = 10;

/** The GraphQL query: one page of one commit's check-rollup contexts. */
export const COMMIT_CONTEXT_QUERY = `query($owner: String!, $repo: String!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $repo) {
    object(oid: $oid) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun { name status conclusion }
              ... on StatusContext { context state }
            }
          }
        }
      }
    }
  }
}`;

/** A context name: bounded, not flag-shaped, and never secret-shaped. */
const CONTEXT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,119}$/;

/** One matched node's closed state. `missing` and `ambiguous` are decided across pages. */
export type CommitContextNodeState = 'success' | 'failure' | 'pending' | 'other';

/** The pure parse of one GraphQL page of the commit-context read. */
export type CommitContextPageParse =
  | {
      readonly kind: 'page';
      readonly states: readonly CommitContextNodeState[];
      readonly hasMore: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'no-rollup' }
  | { readonly kind: 'fail'; readonly reason: 'unreadable-contexts' };

const UNREADABLE_CONTEXT_PAGE: CommitContextPageParse = { kind: 'fail', reason: 'unreadable-contexts' };

type GraphqlStdoutKind = 'timed-out' | 'failed' | 'too-large';

type GraphqlStdoutRead = { readonly kind: 'stdout'; readonly stdout: string } | { readonly kind: GraphqlStdoutKind };

/**
 * True when a context name is a plain bounded identifier and not secret-shaped.
 * The same `containsSecretShape` + `LANE_DIFF_SECRET_PATTERNS` pair as a workflow name.
 */
function isSafeContextName(value: unknown): value is string {
  if (typeof value !== 'string' || !CONTEXT_NAME_PATTERN.test(value)) {
    return false;
  }
  return !containsSecretShape(value) && !LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(value));
}

function jsonRecord(stdout: unknown): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = typeof stdout === 'string' ? JSON.parse(stdout) : stdout;
  } catch {
    return null;
  }
  return objectAt(parsed);
}

function graphqlDataRecord(stdout: unknown): Record<string, unknown> | null {
  const root = jsonRecord(stdout);
  if (root === null) {
    return null;
  }
  if ('errors' in root && (!Array.isArray(root.errors) || root.errors.length > 0)) {
    return null;
  }
  return objectAt(root.data);
}

/** The commit object, `absent` when page 0 names no such object, or null when unreadable. */
function commitRecord(
  data: Record<string, unknown>,
  pageIndex: number,
): Record<string, unknown> | 'absent' | null {
  const repository = objectAt(data.repository);
  if (repository === null) {
    return null;
  }
  if (repository.object === null) {
    return pageIndex === 0 ? 'absent' : null;
  }
  return objectAt(repository.object);
}

/** The contexts connection, `no-rollup` only on page 0, or null when unreadable. */
function rollupContexts(
  commit: Record<string, unknown>,
  pageIndex: number,
): Record<string, unknown> | 'no-rollup' | null {
  if (commit.statusCheckRollup === null) {
    return pageIndex === 0 ? 'no-rollup' : null;
  }
  const rollup = objectAt(commit.statusCheckRollup);
  if (rollup === null) {
    return null;
  }
  return objectAt(rollup.contexts);
}

/**
 * `pageInfo` is strict. `hasNextPage` is a boolean and `endCursor` is present.
 * The brief's cursor is `string | null`: null is allowed only when there is
 * no next page. A missing key, an empty cursor or any other type is unreadable.
 */
function pageCursor(pageInfo: unknown): { readonly hasMore: boolean; readonly endCursor: string | null } | null {
  const info = objectAt(pageInfo);
  if (info === null || !Object.hasOwn(info, 'hasNextPage') || !Object.hasOwn(info, 'endCursor')) {
    return null;
  }
  if (typeof info.hasNextPage !== 'boolean') {
    return null;
  }
  return cursorWhen(info.hasNextPage, info.endCursor);
}

function cursorWhen(
  hasNextPage: boolean,
  endCursor: unknown,
): { readonly hasMore: boolean; readonly endCursor: string | null } | null {
  if (typeof endCursor === 'string' && endCursor.length > 0) {
    return { hasMore: hasNextPage, endCursor };
  }
  if (endCursor === null && !hasNextPage) {
    return { hasMore: false, endCursor: null };
  }
  return null;
}

function mapCheckRun(status: string, conclusion: string | null): CommitContextNodeState {
  if (status !== 'COMPLETED') {
    return 'pending';
  }
  if (conclusion === 'SUCCESS') {
    return 'success';
  }
  if (conclusion === 'FAILURE') {
    return 'failure';
  }
  return 'other';
}

function mapStatusState(state: string): CommitContextNodeState {
  if (state === 'SUCCESS') {
    return 'success';
  }
  if (state === 'FAILURE' || state === 'ERROR') {
    return 'failure';
  }
  if (state === 'PENDING' || state === 'EXPECTED') {
    return 'pending';
  }
  return 'other';
}

/** A matched state, a well-typed non-match, or a field the page cannot trust. */
type ContextNodeRead = CommitContextNodeState | 'skip' | 'unreadable';

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** Own data only. A missing key is `undefined`, never a value inherited from the prototype. */
function ownField(node: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(node, key) ? node[key] : undefined;
}

/** A missing or wrong-typed `name`, `status` or `conclusion` fails the page, on every CheckRun. */
function checkRunRead(node: Record<string, unknown>, contextName: string): ContextNodeRead {
  const name = ownField(node, 'name');
  const status = ownField(node, 'status');
  const conclusion = ownField(node, 'conclusion');
  if (typeof name !== 'string' || typeof status !== 'string' || !isStringOrNull(conclusion)) {
    return 'unreadable';
  }
  if (name !== contextName) {
    return 'skip';
  }
  return mapCheckRun(status, conclusion);
}

/** A missing or wrong-typed `context` or `state` fails the page, on every StatusContext. */
function statusContextRead(node: Record<string, unknown>, contextName: string): ContextNodeRead {
  const context = ownField(node, 'context');
  const state = ownField(node, 'state');
  if (typeof context !== 'string' || typeof state !== 'string') {
    return 'unreadable';
  }
  if (context !== contextName) {
    return 'skip';
  }
  return mapStatusState(state);
}

function matchedNodeState(node: Record<string, unknown>, contextName: string): ContextNodeRead {
  const typename = ownField(node, '__typename');
  if (typeof typename !== 'string') {
    return 'unreadable';
  }
  if (typename === 'CheckRun') {
    return checkRunRead(node, contextName);
  }
  if (typename === 'StatusContext') {
    return statusContextRead(node, contextName);
  }
  // The brief skips any other typename; it is not a match and not a failure.
  return 'skip';
}

function matchedStates(nodes: readonly unknown[], contextName: string): CommitContextNodeState[] | null {
  const states: CommitContextNodeState[] = [];
  for (const node of nodes) {
    const record = objectAt(node);
    if (record === null) {
      return null;
    }
    const read = matchedNodeState(record, contextName);
    if (read === 'unreadable') {
      return null;
    }
    if (read !== 'skip') {
      states.push(read);
    }
  }
  return states;
}

/**
 * The pure parse of one page. A present non-empty `errors` array, a field of
 * the wrong type, an oid other than `headSha`, or a broken cursor is
 * unreadable. A null commit object or a null rollup is known only on page 0;
 * a later page that loses either is unreadable. A node that is not a plain
 * object fails the page. A CheckRun or StatusContext with a missing or
 * wrong-typed field fails the page; a missing field is never a non-match.
 * Any other typename is skipped.
 */
export function parseCommitContextPage(
  stdout: unknown,
  headSha: string,
  contextName: string,
  pageIndex: number,
): CommitContextPageParse {
  const data = graphqlDataRecord(stdout);
  if (data === null) {
    return UNREADABLE_CONTEXT_PAGE;
  }
  const commit = commitRecord(data, pageIndex);
  if (commit === 'absent') {
    return { kind: 'not-found' };
  }
  if (commit === null || commit.oid !== headSha) {
    return UNREADABLE_CONTEXT_PAGE;
  }
  const contexts = rollupContexts(commit, pageIndex);
  if (contexts === 'no-rollup') {
    return { kind: 'no-rollup' };
  }
  if (contexts === null || !isPlainArray(contexts.nodes)) {
    return UNREADABLE_CONTEXT_PAGE;
  }
  const states = matchedStates(contexts.nodes, contextName);
  if (states === null) {
    return UNREADABLE_CONTEXT_PAGE;
  }
  const cursor = pageCursor(contexts.pageInfo);
  if (cursor === null) {
    return UNREADABLE_CONTEXT_PAGE;
  }
  return { kind: 'page', states, hasMore: cursor.hasMore, endCursor: cursor.endCursor };
}

/** Read-only `gh api graphql` argv: `-f`/`-F` bindings, then an optional cursor. */
function graphqlPageArgs(
  query: string,
  owner: string,
  repo: string,
  bindings: readonly (readonly [string, string])[],
  cursor: string | null,
): string[] {
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`];
  for (const [flag, assignment] of bindings) {
    args.push(flag, assignment);
  }
  if (cursor !== null) {
    args.push('-f', `after=${cursor}`);
  }
  return args;
}

const CI_COST_TRANSPORT: { readonly [Key in GraphqlStdoutKind]: PullRequestCiCostUnavailableReason } = {
  'timed-out': 'ci-cost-timed-out',
  failed: 'ci-cost-failed',
  'too-large': 'ci-cost-too-large',
};

const CONTEXT_TRANSPORT: { readonly [Key in GraphqlStdoutKind]: CommitContextUnavailableReason } = {
  'timed-out': 'context-timed-out',
  failed: 'context-failed',
  'too-large': 'context-too-large',
};

// --- Base-branch CI state (AB-TP6A2) -----------------------------------------

/** Pagination pages above this are never read again: the answer stays partial. */
export const MAX_BASE_CI_PAGES = 10;

/** The required-checks list is bounded to `1..MAX_REQUIRED_BASE_CHECKS` entries. */
export const MAX_REQUIRED_BASE_CHECKS = 256;

/** The GraphQL query: one page of one base branch's head-commit check rollup. */
export const BASE_BRANCH_CI_QUERY = `query($owner: String!, $repo: String!, $qualifiedName: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    ref(qualifiedName: $qualifiedName) {
      target {
        ... on Commit {
          oid
          statusCheckRollup {
            contexts(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on CheckRun { name status conclusion }
                ... on StatusContext { context state }
              }
            }
          }
        }
      }
    }
  }
}`;

const BRANCH_TRANSPORT: { readonly [Key in GraphqlStdoutKind]: BaseBranchCiUnavailableReason } = {
  'timed-out': 'ci-timed-out',
  failed: 'ci-failed',
  'too-large': 'ci-too-large',
};

const RESERVED_OWN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * A plain record with no reserved own key (`__proto__`, `constructor`,
 * `prototype`) and no symbol, accessor or non-enumerable key. The snapshot
 * preserves reserved keys, so they are rejected here explicitly. Cost: one
 * bounded copy plus three `hasOwn` checks.
 */
function plainRecordWithoutReservedKeys(value: unknown): Record<string, unknown> | null {
  const record = snapshotPlainDataRecord(value);
  if (record === null) {
    return null;
  }
  for (const key of RESERVED_OWN_KEYS) {
    if (Object.hasOwn(record, key)) {
      return null;
    }
  }
  return record;
}

/** Mutable fold state carried across the pages of one base-branch CI read. */
export interface BaseBranchCiFoldState {
  hasRed: boolean;
  hasPending: boolean;
  readonly greenChecks: Set<string>;
  /** The head SHA seen so far, `null` before the first page's commit. */
  headSha: string | null;
}

export function emptyBaseBranchCiFoldState(): BaseBranchCiFoldState {
  return { hasRed: false, hasPending: false, greenChecks: new Set<string>(), headSha: null };
}

/** One page's outcome for the base-branch CI fold. */
export type BaseBranchCiPageOutcome =
  | { readonly kind: 'folded'; readonly hasMore: boolean; readonly endCursor: string | null }
  /** Page 0 only: the rollup is `null`, so the state is pending. */
  | { readonly kind: 'rollup-null' }
  /** Page 0 only: the base branch has no ref. */
  | { readonly kind: 'not-found' }
  /** Page > 0 only: the ref disappeared mid-pagination. */
  | { readonly kind: 'partial' }
  | { readonly kind: 'fail'; readonly reason: 'unreadable-ci' };

const UNREADABLE_PAGE: BaseBranchCiPageOutcome = { kind: 'fail', reason: 'unreadable-ci' };

/** The strict `pageInfo` read: a boolean `hasNextPage` and a cursor that is a
 * non-empty string when there is a next page, `null` only when there is not.
 * A next page without a usable cursor is `'partial'`, never unreadable. */
function baseCiPageCursor(
  pageInfo: unknown,
): { hasMore: boolean; endCursor: string | null } | 'partial' | null {
  const info = plainRecordWithoutReservedKeys(pageInfo);
  if (info === null || !Object.hasOwn(info, 'hasNextPage') || !Object.hasOwn(info, 'endCursor')) {
    return null;
  }
  if (typeof info.hasNextPage !== 'boolean') {
    return null;
  }
  if (typeof info.endCursor === 'string' && info.endCursor.length > 0) {
    return { hasMore: info.hasNextPage, endCursor: info.endCursor };
  }
  if (info.endCursor === null) {
    return info.hasNextPage ? 'partial' : { hasMore: false, endCursor: null };
  }
  return null;
}

const IN_FLIGHT_CHECK_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED']);

/** Fold one required CheckRun node into the state; `false` when unreadable. */
function foldCheckRunNode(record: Record<string, unknown>, state: BaseBranchCiFoldState, requiredSet: ReadonlySet<string>): boolean {
  const name = record.name;
  const status = record.status;
  const conclusion = record.conclusion;
  if (typeof name !== 'string' || typeof status !== 'string' || !(conclusion === null || typeof conclusion === 'string')) {
    return false;
  }
  if (!requiredSet.has(name)) {
    return true;
  }
  if (status !== 'COMPLETED') {
    // A known in-flight status with no conclusion is pending; an unknown
    // status, or an in-flight status that already carries a conclusion, is an
    // inconsistent read and is unreadable rather than a downgrade of a result.
    if (conclusion !== null || !IN_FLIGHT_CHECK_STATUSES.has(status)) {
      return false;
    }
    state.hasPending = true;
    return true;
  }
  if (conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') {
    return true;
  }
  if (conclusion === 'FAILURE' || conclusion === 'CANCELLED' || conclusion === 'TIMED_OUT') {
    state.hasRed = true;
    return true;
  }
  if (conclusion === 'SUCCESS') {
    state.greenChecks.add(name);
    return true;
  }
  return false;
}

/** Fold one required StatusContext node into the state; `false` when unreadable. */
function foldStatusContextNode(record: Record<string, unknown>, state: BaseBranchCiFoldState, requiredSet: ReadonlySet<string>): boolean {
  const context = record.context;
  const rollupState = record.state;
  if (typeof context !== 'string' || typeof rollupState !== 'string') {
    return false;
  }
  if (!requiredSet.has(context)) {
    return true;
  }
  if (rollupState === 'FAILURE' || rollupState === 'ERROR') {
    state.hasRed = true;
    return true;
  }
  if (rollupState === 'PENDING' || rollupState === 'EXPECTED') {
    state.hasPending = true;
    return true;
  }
  if (rollupState === 'SUCCESS') {
    state.greenChecks.add(context);
    return true;
  }
  return false;
}

/**
 * The pure fold of one GraphQL page of the base-branch CI read. `page` is the
 * raw parsed JSON value: it is screened through `snapshotPlainData` (so a
 * Proxy, a getter, a symbol key, a sparse or oversized array is refused) and
 * every nested object is checked for reserved own keys before any field is
 * read. Cost: one bounded snapshot plus O(nodes) exact-key reads, all under
 * the snapshot's node bound.
 */
export function foldBaseBranchCiPage(
  page: unknown,
  isProxy: IsProxy,
  requiredSet: ReadonlySet<string>,
  pageIndex: number,
  state: BaseBranchCiFoldState,
): BaseBranchCiPageOutcome {
  const snapped = snapshotPlainData(page, isProxy);
  if (!snapped.ok) {
    return UNREADABLE_PAGE;
  }
  const root = plainRecordWithoutReservedKeys(snapped.value);
  if (root === null) {
    return UNREADABLE_PAGE;
  }
  if ('errors' in root && (!Array.isArray(root.errors) || root.errors.length > 0)) {
    return UNREADABLE_PAGE;
  }
  const data = plainRecordWithoutReservedKeys(root.data);
  if (data === null) {
    return UNREADABLE_PAGE;
  }
  const repository = plainRecordWithoutReservedKeys(data.repository);
  if (repository === null) {
    return UNREADABLE_PAGE;
  }
  const rawRef = Object.hasOwn(repository, 'ref') ? repository.ref : undefined;
  if (rawRef === undefined || rawRef === null) {
    return pageIndex === 0 ? { kind: 'not-found' } : { kind: 'partial' };
  }
  const ref = plainRecordWithoutReservedKeys(rawRef);
  if (ref === null) {
    return UNREADABLE_PAGE;
  }
  const target = plainRecordWithoutReservedKeys(ref.target);
  if (target === null) {
    return UNREADABLE_PAGE;
  }
  const oid = target.oid;
  if (typeof oid !== 'string' || !/^[0-9a-f]{40}$/.test(oid)) {
    return UNREADABLE_PAGE;
  }
  if (state.headSha === null) {
    state.headSha = oid;
  } else if (state.headSha !== oid) {
    return UNREADABLE_PAGE;
  }
  if (Object.hasOwn(target, 'statusCheckRollup') && target.statusCheckRollup === null) {
    return pageIndex === 0 ? { kind: 'rollup-null' } : UNREADABLE_PAGE;
  }
  const rollup = plainRecordWithoutReservedKeys(target.statusCheckRollup);
  if (rollup === null) {
    return UNREADABLE_PAGE;
  }
  const contexts = plainRecordWithoutReservedKeys(rollup.contexts);
  if (contexts === null) {
    return UNREADABLE_PAGE;
  }
  const nodes = contexts.nodes;
  if (!Array.isArray(nodes)) {
    return UNREADABLE_PAGE;
  }
  for (const node of nodes) {
    if (plainRecordWithoutReservedKeys(node) === null) {
      return UNREADABLE_PAGE;
    }
    const typename = (node as Record<string, unknown>).__typename;
    if (typeof typename !== 'string') {
      return UNREADABLE_PAGE;
    }
    if (typename === 'CheckRun') {
      const record = readExactPlainRecord(node, ['__typename', 'name', 'status', 'conclusion']);
      if (record === null || !foldCheckRunNode(record, state, requiredSet)) {
        return UNREADABLE_PAGE;
      }
    } else if (typename === 'StatusContext') {
      const record = readExactPlainRecord(node, ['__typename', 'context', 'state']);
      if (record === null || !foldStatusContextNode(record, state, requiredSet)) {
        return UNREADABLE_PAGE;
      }
    }
  }
  const cursor = baseCiPageCursor(contexts.pageInfo);
  if (cursor === null) {
    return UNREADABLE_PAGE;
  }
  if (cursor === 'partial') {
    return { kind: 'partial' };
  }
  return { kind: 'folded', hasMore: cursor.hasMore, endCursor: cursor.endCursor };
}

function isPlainDataRequest(request: unknown): request is Record<string, unknown> {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(request);
  return prototype === Object.prototype || prototype === null;
}

/** The CI-cost request screen, plus the head and the context name. Null means the request may proceed. */
function screenCommitContextRequest(request: unknown): ReadCommitContextResult | null {
  if (!isPlainDataRequest(request)) {
    return { outcome: 'unavailable', reason: 'invalid-request' };
  }
  const timeoutMs = request.timeoutMs;
  if (typeof request.headSha !== 'string' || !HEX_40.test(request.headSha) || !isSafeContextName(request.contextName)) {
    return { outcome: 'unavailable', reason: 'invalid-request' };
  }
  if (timeoutMs === undefined) {
    return null;
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return { outcome: 'unavailable', reason: 'invalid-request' };
  }
  if (timeoutMs <= 0) {
    return { outcome: 'unavailable', reason: 'context-timed-out' };
  }
  return null;
}

function commitContextFromStates(headSha: string, states: readonly CommitContextNodeState[]): ReadCommitContextResult {
  const first = states[0];
  if (first === undefined) {
    return { outcome: 'found', headSha, state: 'missing' };
  }
  for (const state of states) {
    if (state !== first) {
      return { outcome: 'found', headSha, state: 'ambiguous' };
    }
  }
  return { outcome: 'found', headSha, state: first };
}

/**
 * One parsed page folded into the running match list. Null means the caller
 * follows a present cursor; every other answer is final.
 */
function commitContextPageDecision(
  page: CommitContextPageParse,
  headSha: string,
  matched: CommitContextNodeState[],
  pageIndex: number,
): ReadCommitContextResult | null {
  if (page.kind === 'not-found') {
    return { outcome: 'not-found' };
  }
  if (page.kind === 'fail') {
    return { outcome: 'unavailable', reason: 'unreadable-contexts' };
  }
  if (page.kind === 'no-rollup') {
    return { outcome: 'found', headSha, state: 'missing' };
  }
  matched.push(...page.states);
  if (!page.hasMore) {
    return commitContextFromStates(headSha, matched);
  }
  if (page.endCursor === null || pageIndex + 1 >= MAX_COMMIT_CONTEXT_PAGES) {
    return { outcome: 'unavailable', reason: 'partial-contexts' };
  }
  return null;
}

// --- PT1ca: read-only open-PR changed files ---------------------------------

/** Stdout above four mebibytes is not parsed; the changed-file read is unknown. */
export const MAX_PULL_REQUEST_FILES_STDOUT_BYTES = 4_194_304;

/** `gh pr view --json files` lists at most this many files; a longer list is read page by page. */
const PULL_REQUEST_VIEW_LISTED_FILES = 100;

/** One `{ path }` line per changed file, from every page. */
const PULL_REQUEST_FILES_JQ = '.[] | {path: .filename}';

const CHANGED_FILES_REQUEST_KEYS: readonly string[] = ['pullRequestNumber', 'repository', 'timeoutMs'];

function unknownChangedFiles(reason: PullRequestChangedFilesUnknownReason): ReadPullRequestChangedFilesResult {
  return { outcome: 'unknown', reason };
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The view lists its first files only: the pull request changes this many, to be read page by page. */
interface PagedChangedFiles {
  readonly outcome: 'paged';
  readonly changedFiles: number;
}

/**
 * Pure parse of one `gh pr view --json files,changedFiles` stdout: a plain
 * object whose `files` is a dense array of `{ path }` entries, every path
 * already screened and exactly as the forge named it, and `changedFiles` is a
 * non-negative integer equal to `files.length`. From 100 files on the view is
 * cut short, so the answer is `paged` and the caller reads every page.
 * When `changedFiles` is missing or not a non-negative integer, or
 * `changedFiles !== files.length` (an inconsistent forge count is unknown,
 * in either direction), or the pull request reaches
 * `MAX_PULL_REQUEST_CHANGED_FILES`, the read is `unknown`; the result is
 * deduplicated and sorted in code-unit order.
 */
export function parsePullRequestChangedFiles(stdout: string): ReadPullRequestChangedFilesResult | PagedChangedFiles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unknownChangedFiles('unreadable-files');
  }
  const root = snapshotPlainDataRecord(parsed);
  const files: unknown = root === null ? undefined : root.files;
  if (!Array.isArray(files)) {
    return unknownChangedFiles('unreadable-files');
  }
  const changedFiles: unknown = root === null ? undefined : root.changedFiles;
  if (typeof changedFiles !== 'number' || !Number.isSafeInteger(changedFiles) || changedFiles < 0) {
    return unknownChangedFiles('unreadable-files');
  }
  if (changedFiles >= MAX_PULL_REQUEST_CHANGED_FILES) {
    return unknownChangedFiles('too-many-files');
  }
  if (changedFiles >= PULL_REQUEST_VIEW_LISTED_FILES) {
    return { outcome: 'paged', changedFiles };
  }
  return screenChangedFiles(files, changedFiles);
}

/**
 * Pure parse of the paginated files listing: one `{ path }` object per line,
 * exactly `changedFiles` lines. One line that is not JSON makes the whole read
 * unknown, never a shorter list.
 */
export function parsePullRequestFilePages(stdout: string, changedFiles: number): ReadPullRequestChangedFilesResult {
  const files: unknown[] = [];
  try {
    for (const line of stdout.split('\n')) {
      if (line.trim().length > 0) {
        files.push(JSON.parse(line));
      }
    }
  } catch {
    return unknownChangedFiles('unreadable-files');
  }
  return screenChangedFiles(files, changedFiles);
}

/** Every entry screened and the count equal to the forge's own, or `unknown`. */
function screenChangedFiles(files: readonly unknown[], changedFiles: number): ReadPullRequestChangedFilesResult {
  if (changedFiles !== files.length) {
    return unknownChangedFiles('too-many-files');
  }
  const paths = new Set<string>();
  for (let index = 0; index < files.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(files, index)) {
      return unknownChangedFiles('unreadable-files');
    }
    const entry = snapshotPlainDataRecord(files[index]);
    const path: unknown = entry === null ? undefined : entry.path;
    if (typeof path !== 'string' || path !== path.trim() || screenRepoRelativePath(path) !== path) {
      return unknownChangedFiles('unreadable-files');
    }
    paths.add(path);
  }
  return { outcome: 'found', files: [...paths].sort(compareCodeUnits) };
}

// --- Reads for the merge rules ----------------------------------------------

const COMMIT_CHANGES_JQ =
  '{mergeBaseSha: .merge_base_commit.sha, files: [.files[] | {path: .filename, status: .status, previousPath: .previous_filename}]}';

const REPOSITORY_VISIBILITY_JQ = '{visibility: .visibility}';

/** The tree of one commit: the forge's tree read takes the id of a tree, never the id of a commit. */
const COMMIT_TREE_JQ = '{treeSha: .tree.sha}';

/** Only blobs of package/app documentation: a README.md or a file under docs/. */
const DOCUMENTED_PACKAGES_JQ =
  '{truncated: .truncated, paths: [.tree[] | select(.type == "blob" and (.path | test("^(packages|apps)/[^/]+/(README\\\\.md|docs/.+)$"))) | .path]}';

/** The same paths the tree filter asks for, checked again on the answer. */
const DOCUMENTED_PATH = /^(?:packages|apps)\/[^/]+\/(?:README\.md|docs\/.+)$/;

/**
 * One entry of the tree of one commit. The contents call of the forge follows a link and does not say so, and its
 * 404 is the same for a missing file and a missing repository; this answer tells all of them apart.
 */
const FILE_AT_COMMIT_QUERY =
  'query($owner:String!,$repo:String!,$oid:GitObjectID!,$path:String!){repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{file(path:$path){mode object{... on Blob{text}}}}}}}';

/** The path of the one error with which the forge says that the commit has no such entry. */
const MISSING_FILE_ERROR_PATH = 'repository.object.file';

/** The file type bits of a git mode, and their value for a regular file: a link, a folder and a submodule differ. */
const MODE_TYPE_BITS = 0o170000;
const MODE_REGULAR_FILE = 0o100000;

/** A first line above this many bytes is unreadable, never cut. */
const MAX_FIRST_LINE_BYTES = 1_000;

/** Half of a surrogate pair: no file name has one, and it would reach the forge as another character. */
const LONE_SURROGATE = /\p{Surrogate}/u;

interface MergeRuleUnavailable {
  readonly outcome: 'unavailable';
  readonly reason: MergeRuleReadUnavailableReason;
}

function mergeRuleUnavailable(reason: MergeRuleReadUnavailableReason): MergeRuleUnavailable {
  return { outcome: 'unavailable', reason };
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isChangedFileStatus(value: unknown): value is ChangedFileStatus {
  return (CHANGED_FILE_STATUSES as readonly unknown[]).includes(value);
}

/** A path exactly as the forge named it; `null` when it does not pass the screen unchanged. */
function unchangedRepoPath(value: unknown): string | null {
  return typeof value === 'string' && !LONE_SURROGATE.test(value) && screenRepoRelativePath(value) === value ? value : null;
}

function readCommitChangedFile(value: unknown): CommitChangedFile | null {
  const record = readExactPlainRecord(value, ['path', 'status', 'previousPath']);
  const path = unchangedRepoPath(record?.path);
  const previousPath = record?.previousPath === null ? null : unchangedRepoPath(record?.previousPath);
  const status = record?.status;
  if (record === null || path === null || !isChangedFileStatus(status) || (previousPath === null && record.previousPath !== null)) {
    return null;
  }
  return { path, status, previousPath };
}

/** Pure parse of one comparison: one unreadable or repeated file makes the whole answer unreadable. */
export function parseCommitChanges(stdout: string): ReadCommitChangesResult {
  const root = readExactPlainRecord(parseJsonText(stdout), ['mergeBaseSha', 'files']);
  const mergeBaseSha = root?.mergeBaseSha;
  const listed = root?.files;
  if (typeof mergeBaseSha !== 'string' || !HEX_40.test(mergeBaseSha)) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  if (!Array.isArray(listed) || listed.length > MAX_COMMIT_CHANGED_FILES) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  const files = listed.map(readCommitChangedFile).filter((file) => file !== null);
  if (new Set(files.map((file) => file.path)).size !== listed.length) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  return { outcome: 'found', mergeBaseSha, files, listMayBeCut: files.length >= MAX_COMMIT_CHANGED_FILES };
}

/** Pure parse of one repository visibility answer: `internal` counts as private, any other word is unreadable. */
export function parseRepositoryVisibility(stdout: string): ReadRepositoryVisibilityResult {
  const visibility = readExactPlainRecord(parseJsonText(stdout), ['visibility'])?.visibility;
  if (visibility === 'public' || visibility === 'private') {
    return { outcome: 'found', visibility };
  }
  if (visibility === 'internal') {
    return { outcome: 'found', visibility: 'private' };
  }
  return mergeRuleUnavailable('unreadable-answer');
}

/** Pure parse of one commit answer: the id of the tree the commit names, or `null` when it names none. */
export function parseCommitTreeSha(stdout: string): string | null {
  const treeSha = readExactPlainRecord(parseJsonText(stdout), ['treeSha'])?.treeSha;
  return typeof treeSha === 'string' && HEX_40.test(treeSha) ? treeSha : null;
}

/** Pure parse of one commit tree answer: a cut tree or one unusable path makes the whole answer unavailable. */
export function parseDocumentedPackages(stdout: string): ListDocumentedPackagesResult {
  const root = readExactPlainRecord(parseJsonText(stdout), ['truncated', 'paths']);
  if (root === null) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  if (root.truncated === true) {
    return mergeRuleUnavailable('too-large');
  }
  if (root.truncated !== false || !Array.isArray(root.paths)) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  const packages = new Set<string>();
  for (const value of root.paths) {
    const path = unchangedRepoPath(value);
    if (path === null || !DOCUMENTED_PATH.test(path)) {
      return mergeRuleUnavailable('unreadable-answer');
    }
    packages.add(path.split('/').slice(0, 2).join('/'));
  }
  return { outcome: 'found', packages: [...packages].sort(compareCodeUnits) };
}

/** The first line of a text without its line end; `null` when it is too long or holds a character the forge could not decode. */
function firstLineOf(text: string): string | null {
  const end = text.indexOf('\n');
  const line = end === -1 ? text : text.slice(0, end);
  return Buffer.byteLength(line, 'utf8') > MAX_FIRST_LINE_BYTES || line.includes('\uFFFD') ? null : line.replace(/\r$/, '');
}

/** The one record under `data.repository.object`; `undefined` when the answer has another form. */
function objectAtCommit(data: unknown): unknown {
  const repository = readExactPlainRecord(readExactPlainRecord(data, ['repository'])?.repository, ['object']);
  return repository === null ? undefined : repository.object;
}

/** Pure parse of one file answer: only the text of a regular file is read. */
export function parseFileFirstLine(stdout: string): ReadFileFirstLineResult {
  const object = objectAtCommit(readExactPlainRecord(parseJsonText(stdout), ['data'])?.data);
  if (object === null) {
    return { outcome: 'not-found' };
  }
  const file = readExactPlainRecord(readExactPlainRecord(object, ['file'])?.file, ['mode', 'object']);
  const mode = file?.mode;
  const text = readExactPlainRecord(file?.object, ['text'])?.text;
  if (typeof mode !== 'number' || (mode & MODE_TYPE_BITS) !== MODE_REGULAR_FILE || typeof text !== 'string') {
    return mergeRuleUnavailable('unreadable-answer');
  }
  const firstLine = firstLineOf(text);
  return firstLine === null ? mergeRuleUnavailable('unreadable-answer') : { outcome: 'found', firstLine };
}

/** Whether a failed answer says that the commit is there and has no such entry, and nothing else went wrong. */
function saysFileIsMissing(stdout: string): boolean {
  const root = readExactPlainRecord(parseJsonText(stdout), ['data', 'errors']);
  const object = readExactPlainRecord(objectAtCommit(root?.data), ['file']);
  if (object?.file !== null || !Array.isArray(root?.errors) || root.errors.length !== 1) {
    return false;
  }
  const error = objectAt(root.errors[0]);
  return error?.type === 'NOT_FOUND' && Array.isArray(error.path) && error.path.join('.') === MISSING_FILE_ERROR_PATH;
}

const PULL_REQUEST_SIZE_JQ =
  '{headSha: .head.sha, changedFiles: .changed_files, additions: .additions, deletions: .deletions}';
const PULL_REQUEST_FILE_SIZES_JQ = '.[] | {path: .filename, status: .status, changedLines: .changes}';

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Pure parse of the size of one pull request. */
export function parsePullRequestSize(stdout: string): ReadPullRequestSizeResult {
  const record = readExactPlainRecord(parseJsonText(stdout), ['headSha', 'changedFiles', 'additions', 'deletions']);
  if (record === null) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  const { headSha, changedFiles, additions, deletions } = record;
  if (typeof headSha !== 'string' || !HEX_40.test(headSha) || !isCount(changedFiles) || !isCount(additions) || !isCount(deletions)) {
    return mergeRuleUnavailable('unreadable-answer');
  }
  return { outcome: 'found', headSha, changedFiles, changedLines: additions + deletions };
}

function readPullRequestFileSize(line: string): PullRequestFileSize | null {
  const record = readExactPlainRecord(parseJsonText(line), ['path', 'status', 'changedLines']);
  const path = unchangedRepoPath(record?.path);
  const status = record?.status;
  const changedLines = record?.changedLines;
  return path !== null && isChangedFileStatus(status) && isCount(changedLines) ? { path, status, changedLines } : null;
}

/** Pure parse of the paged list, one file per line: exactly `changedFiles` readable, different files, or null. */
export function parsePullRequestFileSizes(stdout: string, changedFiles: number): readonly PullRequestFileSize[] | null {
  const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
  const files = lines.map(readPullRequestFileSize).filter((file) => file !== null);
  const paths = new Set(files.map((file) => file.path));
  return lines.length === changedFiles && paths.size === changedFiles ? files : null;
}

interface PullRequestSizeTarget {
  /** `repos/<owner>/<repo>/pulls/<n>` */
  readonly endpoint: string;
  readonly timeoutMs: number | undefined;
}

// --- PREREQ-1: read-only pull-request body ----------------------------------

/** Stdout above one mebibyte is not parsed; the body read is unavailable. */
export const MAX_PULL_REQUEST_BODY_STDOUT_BYTES = 1_048_576;

/** A body above this many UTF-8 bytes is unreadable, never truncated. */
export const MAX_PULL_REQUEST_BODY_BYTES = 262_144;

/** The request keys one body read accepts; anything else is refused. */
const BODY_REQUEST_KEYS: readonly string[] = ['pullRequestNumber', 'repository', 'timeoutMs'];

function unavailableBody(reason: PullRequestBodyUnavailableReason): ReadPullRequestBodyResult {
  return { outcome: 'unavailable', reason };
}

/**
 * Pure parse of one `gh pr view --json body` stdout: a plain record whose
 * `body` is a string of at most `MAX_PULL_REQUEST_BODY_BYTES` UTF-8 bytes.
 * An unreadable record, an absent or non-string body and an oversized body
 * are unavailable, never an empty body: a pull request without a body and a
 * pull request whose body could not be read are different answers.
 */
export function parsePullRequestBody(stdout: string): ReadPullRequestBodyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unavailableBody('unreadable-body');
  }
  const record = snapshotPlainDataRecord(parsed);
  const body: unknown = record === null ? undefined : record.body;
  if (typeof body !== 'string') {
    return unavailableBody('unreadable-body');
  }
  if (Buffer.byteLength(body, 'utf8') > MAX_PULL_REQUEST_BODY_BYTES) {
    return unavailableBody('body-too-large');
  }
  return { outcome: 'found', body };
}

/**
 * The screened request of one body read: the pull request number and the
 * timeout cap. A malformed, hostile or unknown-key request is refused
 * before the forge is called.
 */
function screenBodyRequest(request: unknown):
  | {
    readonly ok: true;
    readonly pullRequestNumber: number;
    readonly timeoutMs: number | undefined;
    /** The repository as the screened copy holds it, still unchecked. */
    readonly repository: unknown;
  }
  | { readonly ok: false; readonly reason: PullRequestBodyUnavailableReason } {
  const record = snapshotPlainDataRecord(request);
  if (record === null) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (Object.keys(record).some((key) => !BODY_REQUEST_KEYS.includes(key))) {
    return { ok: false, reason: 'invalid-request' };
  }
  const pullRequestNumber = record.pullRequestNumber;
  if (
    typeof pullRequestNumber !== 'number' ||
    !Number.isSafeInteger(pullRequestNumber) ||
    pullRequestNumber < 1 ||
    pullRequestNumber > MAX_PULL_REQUEST_NUMBER
  ) {
    return { ok: false, reason: 'invalid-request' };
  }
  const timeoutMs = record.timeoutMs;
  if (timeoutMs === undefined) {
    return { ok: true, pullRequestNumber, timeoutMs: undefined, repository: record.repository };
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (timeoutMs <= 0) {
    return { ok: false, reason: 'body-timed-out' };
  }
  return { ok: true, pullRequestNumber, timeoutMs, repository: record.repository };
}

// The port's declared bound on one merged-PR listing, re-exported here so callers
// importing the adapter see the same value the port validates against.
export { MAX_MERGED_PULL_REQUESTS } from '../../application/ports/out/ForgeReadPort.out-port.js';

/** Pagination pages above this are never read again: the answer stays partial (PV6-1). */
export const MAX_MERGED_PULL_REQUESTS_PAGES = 5;

/** The GraphQL query: one page of a repository's merged pull requests. */
export const MERGED_PULL_REQUESTS_QUERY = `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: MERGED, first: 100, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number headRefName title mergedAt }
    }
  }
}`;

/** A screened title: secret-shaped titles are replaced wholesale, never echoed. */
export const WITHHELD_TITLE = 'title withheld';

/** Titles above this UTF-8 byte count are truncated on a code-point boundary (PV6-1). */
export const MERGED_PULL_REQUEST_TITLE_BYTES = 200;

/** A head branch name above this UTF-8 byte count is unreadable, never truncated. */
export const MERGED_PULL_REQUEST_HEAD_REF_BYTES = 256;

const MERGED_TRANSPORT: { readonly [Key in GraphqlStdoutKind]: MergedPullRequestUnavailableReason } = {
  'timed-out': 'timed-out',
  failed: 'forge-failed',
  'too-large': 'too-large',
};

/** The pure parse of one page of the merged-PR listing (PV6-1). */
export type MergedPullRequestsPageParse =
  | {
      readonly kind: 'page';
      readonly pullRequests: readonly MergedPullRequestSummary[];
      readonly hasMore: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'fail'; readonly reason: MergedPullRequestUnavailableReason };

const UNREADABLE_PULL_REQUESTS_PAGE: MergedPullRequestsPageParse = {
  kind: 'fail',
  reason: 'unreadable-pull-requests',
};

/** Truncate a string to at most `maxBytes` UTF-8 bytes, never splitting a code point. */
export function capUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const encoded = Buffer.from(text, 'utf8');
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return encoded.subarray(0, end).toString('utf8');
}

/** True when a string matches containsSecretShape or any LANE_DIFF_SECRET_PATTERNS regex. */
function isSecretShapedText(value: string): boolean {
  return (
    containsSecretShape(value) || LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(value))
  );
}

/** A branch ref name: non-empty, bounded, plain text and not secret-shaped. */
function isScreenedRefName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    utf8ByteLength(value) <= MERGED_PULL_REQUEST_HEAD_REF_BYTES &&
    isPlainUtf8Text(value) &&
    !isSecretShapedText(value)
  );
}

/** One merged pull request node's screened summary; null when the node is malformed. */
function parseMergedPullRequestNode(node: unknown): MergedPullRequestSummary | null {
  const record = plainRecordWithoutReservedKeys(node);
  if (record === null) {
    return null;
  }
  for (const required of ['number', 'headRefName', 'title', 'mergedAt']) {
    if (!Object.hasOwn(record, required)) {
      return null;
    }
  }
  const number = parseSafeInteger(record['number']);
  if (number === null || number > MAX_PULL_REQUEST_NUMBER) {
    return null;
  }
  const headRefName = record['headRefName'];
  if (!isScreenedRefName(headRefName)) {
    return null;
  }
  const rawTitle = record['title'];
  if (typeof rawTitle !== 'string' || !isPlainUtf8Text(rawTitle)) {
    return null;
  }
  const mergedAtIso = parseTimestamp(record['mergedAt']);
  if (typeof mergedAtIso !== 'string') {
    return null;
  }
  return {
    number,
    headRef: headRefName,
    title: isSecretShapedText(rawTitle) ? WITHHELD_TITLE : capTitleAtTokenBoundary(rawTitle),
    mergedAtIso,
  };
}

/**
 * Caps a title to the byte bound without leaving a half token at the cut: when
 * the cut falls inside a token (the next character continues it), the partial
 * trailing token is dropped, so end-of-string never looks like a token end.
 */
function capTitleAtTokenBoundary(rawTitle: string): string {
  const capped = capUtf8Bytes(rawTitle, MERGED_PULL_REQUEST_TITLE_BYTES);
  if (capped.length === rawTitle.length) {
    return capped;
  }
  const next = rawTitle.slice(capped.length);
  if (!/^[\p{L}\p{N}._-]/u.test(next)) {
    return capped;
  }
  return capped.replace(/[\p{L}\p{N}._-]+$/u, '');
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Plain bounded text: no control character, no C1, no line/paragraph separator or bidi isolate. */
function isPlainUtf8Text(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f))) {
      return false;
    }
  }
  return true;
}

/**
 * The pure parse of one GraphQL page of the merged-PR listing: every node is
 * a plain record with a positive integer `number`, a bounded non-secret
 * `headRefName`, a control-character-free `title` (secret-shaped titles are
 * withheld and every title is capped) and a parseable `mergedAt`; one bad
 * node makes the whole page unreadable, never a shorter list. The strict
 * `pageInfo` read decides `hasMore`/`endCursor`.
 */
export function parseMergedPullRequestsPage(stdout: unknown): MergedPullRequestsPageParse {
  const connection = mergedPullRequestsConnection(stdout);
  if (connection === null) {
    return UNREADABLE_PULL_REQUESTS_PAGE;
  }
  const pullRequests: MergedPullRequestSummary[] = [];
  for (const node of connection.nodes as readonly unknown[]) {
    const summary = parseMergedPullRequestNode(node);
    if (summary === null) {
      return UNREADABLE_PULL_REQUESTS_PAGE;
    }
    pullRequests.push(summary);
  }
  const cursor = pageCursor(connection.pageInfo);
  if (cursor === null) {
    return UNREADABLE_PULL_REQUESTS_PAGE;
  }
  return { kind: 'page', pullRequests, hasMore: cursor.hasMore, endCursor: cursor.endCursor };
}

/** The `pullRequests` connection (with a plain-array `nodes`) of one graphql page, or null when unreadable. */
function mergedPullRequestsConnection(stdout: unknown): Record<string, unknown> | null {
  const root = jsonRecord(stdout);
  if (root === null) {
    return null;
  }
  if ('errors' in root && (!Array.isArray(root.errors) || root.errors.length > 0)) {
    return null;
  }
  const data = plainRecordWithoutReservedKeys(root.data);
  if (data === null) {
    return null;
  }
  const repository = plainRecordWithoutReservedKeys(data.repository);
  if (repository === null) {
    return null;
  }
  const connection = plainRecordWithoutReservedKeys(repository.pullRequests);
  if (connection === null || !isPlainArray(connection.nodes)) {
    return null;
  }
  return connection;
}

// --- PRL1a: merged pull requests since a cutoff -------------------------------

/**
 * One page of merged pull requests with head commit and base branch. GitHub
 * orders by `CREATED_AT` or `UPDATED_AT` only, never by merge time; a PR merged
 * after the cutoff has `updatedAt >= mergedAt`, so under `UPDATED_AT DESC` the
 * read may stop only once a whole page's `updatedAt` is older than the cutoff
 * by a margin — merge time is not the sort key, so an old merged PR edited
 * recently must never end the read — while the per-PR `mergedAt` filter decides
 * membership.
 */
export const MERGED_PULL_REQUESTS_SINCE_QUERY = `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: MERGED, first: 100, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number headRefName headRefOid baseRefName mergedAt updatedAt }
    }
  }
}`;

/** Pages above this are never read: a since-listing still paginated after them is partial. */
export const MAX_MERGED_PULL_REQUESTS_SINCE_PAGES = 10;

/** The page bound of a since-listing whose `limit` is above `MAX_MERGED_PULL_REQUESTS_SINCE`. */
export const MAX_MERGE_RECORD_BACKFILL_PAGES = 30;

/** A page whose every PR was last updated before `since` minus this margin ends the read. */
const MERGED_SINCE_STOP_MARGIN_MS = 86_400_000;

/** A `sinceIso` further in the future than this is invalid. */
const MERGED_SINCE_FUTURE_SKEW_MS = 60_000;

const STRICT_UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,3}))?Z$/;

/** The instant of a strict UTC ISO-8601 string naming a real calendar instant; null otherwise. */
function parseStrictUtcInstantMs(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = STRICT_UTC_ISO.exec(value);
  if (match === null) {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  const normalized = value.replace(/(?:\.\d{1,3})?Z$/, `.${(match[1] ?? '').padEnd(3, '0')}Z`);
  return new Date(ms).toISOString() === normalized ? ms : null;
}

/** The pure parse of one page of the since-listing: every node, unfiltered. */
export type MergedPullRequestsSincePageParse =
  | {
      readonly kind: 'page';
      readonly pullRequests: readonly MergedPullRequestSinceSummary[];
      /** The oldest `updatedAt` on the page, as parsed; null when the page is empty. */
      readonly minUpdatedAtMs: number | null;
      readonly hasMore: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'fail'; readonly reason: MergedPullRequestUnavailableReason };

function parseMergedPullRequestSinceNode(
  node: unknown,
): { readonly summary: MergedPullRequestSinceSummary; readonly updatedAtMs: number } | null {
  const record = plainRecordWithoutReservedKeys(node);
  if (record === null) {
    return null;
  }
  for (const required of ['number', 'headRefName', 'headRefOid', 'baseRefName', 'mergedAt', 'updatedAt']) {
    if (!Object.hasOwn(record, required)) {
      return null;
    }
  }
  const number = parseSafeInteger(record['number']);
  if (number === null || number > MAX_PULL_REQUEST_NUMBER) {
    return null;
  }
  const headRefName = record['headRefName'];
  const baseRefName = record['baseRefName'];
  const headRefOid = parseHex40(record['headRefOid']);
  const mergedAtIso = parseTimestamp(record['mergedAt']);
  const updatedAtIso = parseTimestamp(record['updatedAt']);
  if (
    !isScreenedRefName(headRefName) ||
    !isScreenedRefName(baseRefName) ||
    headRefOid === null ||
    typeof mergedAtIso !== 'string' ||
    typeof updatedAtIso !== 'string'
  ) {
    return null;
  }
  const updatedAtMs = Date.parse(updatedAtIso);
  if (!Number.isFinite(updatedAtMs)) {
    return null;
  }
  return {
    summary: { number, headRef: headRefName, headRefOid, baseRefName, mergedAtIso },
    updatedAtMs,
  };
}

/**
 * The pure parse of one GraphQL page of the since-listing: every node is a
 * plain record with a positive integer `number`, bounded non-secret ref names,
 * a 40-hex `headRefOid`, a parseable `mergedAt` and a parseable `updatedAt`;
 * one bad node makes the whole page unreadable, never a shorter list.
 */
export function parseMergedPullRequestsSincePage(stdout: unknown): MergedPullRequestsSincePageParse {
  const unreadable: MergedPullRequestsSincePageParse = { kind: 'fail', reason: 'unreadable-pull-requests' };
  const connection = mergedPullRequestsConnection(stdout);
  if (connection === null) {
    return unreadable;
  }
  const pullRequests: MergedPullRequestSinceSummary[] = [];
  let minUpdatedAtMs: number | null = null;
  for (const node of connection.nodes as readonly unknown[]) {
    const parsed = parseMergedPullRequestSinceNode(node);
    if (parsed === null) {
      return unreadable;
    }
    pullRequests.push(parsed.summary);
    if (minUpdatedAtMs === null || parsed.updatedAtMs < minUpdatedAtMs) {
      minUpdatedAtMs = parsed.updatedAtMs;
    }
  }
  const cursor = pageCursor(connection.pageInfo);
  if (cursor === null) {
    return unreadable;
  }
  return { kind: 'page', pullRequests, minUpdatedAtMs, hasMore: cursor.hasMore, endCursor: cursor.endCursor };
}

// --- WB5c1b: open, plus recently merged or closed, pull requests --------------

const LISTED_PULL_REQUEST_FACTS = 'number state headRefOid headRefName baseRefName title mergedAt closedAt updatedAt';

const LISTED_PULL_REQUEST_FIELDS = `${LISTED_PULL_REQUEST_FACTS}
        statusCheckRollup {
          contexts(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes { __typename ... on CheckRun { status conclusion } ... on StatusContext { state } }
          }
        }`;

function listPullRequestsQuery(states: string, orderField: 'CREATED_AT' | 'UPDATED_AT'): string {
  return `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: ${states}, first: 100, after: $after, orderBy: {field: ${orderField}, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${LISTED_PULL_REQUEST_FIELDS}
      }
    }
  }
}`;
}

/** Ordered by creation, which no update moves, so pages do not shift under the read. */
export const LIST_OPEN_PULL_REQUESTS_QUERY = listPullRequestsQuery('OPEN', 'CREATED_AT');

/** Ordered by last update, so the read can stop at the first page wholly older than the cutoff. */
export const LIST_CLOSED_PULL_REQUESTS_QUERY = listPullRequestsQuery('[MERGED, CLOSED]', 'UPDATED_AT');

/**
 * The most recently updated pull requests of every state, read once before and
 * once after the two listing queries. A pull request updated during the listing
 * can move past a cursor or between the two queries, or differ from its listed
 * entry; it is then in the second read.
 */
export const LIST_RECENTLY_UPDATED_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: [OPEN, MERGED, CLOSED], first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${LISTED_PULL_REQUEST_FACTS} }
    }
  }
}`;

/** Pages above this are never read, per listing query: a query still paginated after them is partial. */
export const MAX_LIST_PULL_REQUESTS_PAGES = 5;

const LISTED_PULL_REQUEST_FACT_KEYS: readonly string[] = [
  'number',
  'state',
  'headRefOid',
  'headRefName',
  'baseRefName',
  'title',
  'mergedAt',
  'closedAt',
  'updatedAt',
];

const LISTED_PULL_REQUEST_KEYS: readonly string[] = [...LISTED_PULL_REQUEST_FACT_KEYS, 'statusCheckRollup'];

const PASSED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

type ListedContextState = ListedPullRequestCiState | 'stale';

/** The strongest first: the fold of a context list is the first of these present. */
const LISTED_CONTEXT_PRECEDENCE: readonly ListedContextState[] = ['failed', 'stale', 'pending', 'passed'];

function listedCheckRunState(node: unknown): ListedContextState | null {
  const record = readExactPlainRecord(node, ['__typename', 'status', 'conclusion']);
  if (record === null || typeof record.status !== 'string') {
    return null;
  }
  const conclusion = record.conclusion;
  if (record.status !== 'COMPLETED') {
    return conclusion === null && IN_FLIGHT_CHECK_STATUSES.has(record.status) ? 'pending' : null;
  }
  if (typeof conclusion !== 'string') {
    return null;
  }
  if (PASSED_CHECK_CONCLUSIONS.has(conclusion)) {
    return 'passed';
  }
  if (FAILED_CHECK_CONCLUSIONS.has(conclusion)) {
    return 'failed';
  }
  return conclusion === 'STALE' ? 'stale' : null;
}

function listedStatusContextState(node: unknown): ListedContextState | null {
  const record = readExactPlainRecord(node, ['__typename', 'state']);
  if (record === null || typeof record.state !== 'string') {
    return null;
  }
  const state = mapStatusState(record.state);
  if (state === 'other') {
    return null;
  }
  if (state === 'success') {
    return 'passed';
  }
  return state === 'failure' ? 'failed' : 'pending';
}

function listedContextState(node: unknown): ListedContextState | null {
  const typename = objectAt(node)?.['__typename'];
  if (typename === 'CheckRun') {
    return listedCheckRunState(node);
  }
  return typename === 'StatusContext' ? listedStatusContextState(node) : null;
}

/** Every context is checked before the fold; null when any part of the rollup is unreadable. */
function listedCiState(rollup: unknown): ListedPullRequestCiState | null {
  if (rollup === null) {
    return 'unknown';
  }
  const contexts = readExactPlainRecord(readExactPlainRecord(rollup, ['contexts'])?.contexts, ['pageInfo', 'nodes']);
  if (contexts === null || !isPlainArray(contexts.nodes)) {
    return null;
  }
  const cursor = pageCursor(contexts.pageInfo);
  if (cursor === null) {
    return null;
  }
  const states = new Set<ListedContextState>();
  for (const node of contexts.nodes) {
    const state = listedContextState(node);
    if (state === null) {
      return null;
    }
    states.add(state);
  }
  // Unread contexts could hold anything, so the state is not decided from a part.
  if (cursor.hasMore) {
    return 'unknown';
  }
  const strongest = LISTED_CONTEXT_PRECEDENCE.find((state) => states.has(state));
  return strongest === undefined || strongest === 'stale' ? 'unknown' : strongest;
}

/** `null` stays null; a string must parse; anything else, the empty string included, is unreadable. */
function listedTime(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  return parseTimestamp(value) ?? undefined;
}

/** The merge and close times must agree with the state; null when they do not. */
function listedStateAndTimes(
  record: Record<string, unknown>,
): Pick<ForgeListedPullRequest, 'state' | 'mergedAtIso' | 'closedAtIso'> | null {
  const state = parseState(record.state);
  const mergedAtIso = listedTime(record.mergedAt);
  const closedAtIso = listedTime(record.closedAt);
  if (state === null || mergedAtIso === undefined || closedAtIso === undefined) {
    return null;
  }
  if ((state === 'merged') !== (mergedAtIso !== null)) {
    return null;
  }
  if ((state === 'open' && closedAtIso !== null) || (state === 'closed' && closedAtIso === null)) {
    return null;
  }
  return { state, mergedAtIso, closedAtIso };
}

/** Everything one read answers about a pull request except its CI state. */
interface ListedPullRequestFacts {
  readonly pullRequest: Omit<ForgeListedPullRequest, 'ciState'>;
  readonly updatedAtMs: number;
}

interface ListedPullRequestNode extends ListedPullRequestFacts {
  readonly pullRequest: ForgeListedPullRequest;
}

function parseListedPullRequestFacts(record: Record<string, unknown>): ListedPullRequestFacts | null {
  const number = parseSafeInteger(record.number);
  const headSha = parseHex40(record.headRefOid);
  const headRef = record.headRefName;
  const baseRef = record.baseRefName;
  const title = record.title;
  const updatedAtIso = listedTime(record.updatedAt);
  const times = listedStateAndTimes(record);
  if (number === null || number > MAX_PULL_REQUEST_NUMBER || headSha === null || times === null) {
    return null;
  }
  if (!isScreenedRefName(headRef) || !isScreenedRefName(baseRef) || typeof updatedAtIso !== 'string') {
    return null;
  }
  if (typeof title !== 'string' || !isPlainUtf8Text(title)) {
    return null;
  }
  return {
    pullRequest: {
      number,
      headSha,
      headRef,
      baseRef,
      title: isSecretShapedText(title) ? WITHHELD_TITLE : capTitleAtTokenBoundary(title),
      ...times,
    },
    updatedAtMs: Date.parse(updatedAtIso),
  };
}

function parseListedPullRequestNode(node: unknown): ListedPullRequestNode | null {
  const record = readExactPlainRecord(node, LISTED_PULL_REQUEST_KEYS);
  if (record === null) {
    return null;
  }
  const facts = parseListedPullRequestFacts(record);
  const ciState = listedCiState(record.statusCheckRollup);
  if (facts === null || ciState === null) {
    return null;
  }
  return { pullRequest: { ...facts.pullRequest, ciState }, updatedAtMs: facts.updatedAtMs };
}

/** The pure parse of one page of either pull-request query. */
export type ListPullRequestsPageParse =
  | {
      readonly kind: 'page';
      readonly pullRequests: readonly ListedPullRequestNode[];
      /** The newest `updatedAt` on the page; null when the page is empty. */
      readonly maxUpdatedAtMs: number | null;
      readonly hasMore: boolean;
      readonly endCursor: string | null;
    }
  | { readonly kind: 'fail'; readonly reason: MergedPullRequestUnavailableReason };

/** One bad node makes the whole page unreadable, never a shorter list. */
export function parseListPullRequestsPage(stdout: unknown): ListPullRequestsPageParse {
  const unreadable: ListPullRequestsPageParse = { kind: 'fail', reason: 'unreadable-pull-requests' };
  const connection = mergedPullRequestsConnection(stdout);
  if (connection === null) {
    return unreadable;
  }
  const pullRequests: ListedPullRequestNode[] = [];
  let maxUpdatedAtMs: number | null = null;
  for (const node of connection.nodes as readonly unknown[]) {
    const parsed = parseListedPullRequestNode(node);
    if (parsed === null) {
      return unreadable;
    }
    pullRequests.push(parsed);
    maxUpdatedAtMs = Math.max(maxUpdatedAtMs ?? parsed.updatedAtMs, parsed.updatedAtMs);
  }
  const cursor = pageCursor(connection.pageInfo);
  if (cursor === null) {
    return unreadable;
  }
  return { kind: 'page', pullRequests, maxUpdatedAtMs, hasMore: cursor.hasMore, endCursor: cursor.endCursor };
}

interface RecentlyUpdatedPage {
  readonly pullRequests: readonly ListedPullRequestFacts[];
  readonly hasMore: boolean;
}

/** Null when any part of the page is unreadable. */
function parseRecentlyUpdatedPage(stdout: string): RecentlyUpdatedPage | null {
  const connection = mergedPullRequestsConnection(stdout);
  const cursor = connection === null ? null : pageCursor(connection.pageInfo);
  if (connection === null || cursor === null) {
    return null;
  }
  const pullRequests: ListedPullRequestFacts[] = [];
  for (const node of connection.nodes as readonly unknown[]) {
    const record = readExactPlainRecord(node, LISTED_PULL_REQUEST_FACT_KEYS);
    const parsed = record === null ? null : parseListedPullRequestFacts(record);
    if (parsed === null) {
      return null;
    }
    pullRequests.push(parsed);
  }
  return { pullRequests, hasMore: cursor.hasMore };
}

function sameListedFacts(listed: ListedPullRequestFacts, latest: ListedPullRequestFacts): boolean {
  const left = listed.pullRequest;
  const right = latest.pullRequest;
  return (
    listed.updatedAtMs === latest.updatedAtMs &&
    left.state === right.state &&
    left.headSha === right.headSha &&
    left.headRef === right.headRef &&
    left.baseRef === right.baseRef &&
    left.title === right.title &&
    left.mergedAtIso === right.mergedAtIso &&
    left.closedAtIso === right.closedAtIso
  );
}

/**
 * True when nothing that changed while the listing ran is missing from it or
 * differs from its listed entry. `after` must reach back past the newest update
 * in `before` (strictly, since update times are whole seconds). An entry that is
 * not listed must be one that ended before the cutoff.
 */
function coversChangesDuringRead(
  before: RecentlyUpdatedPage,
  after: RecentlyUpdatedPage,
  sinceMs: number,
  combined: ReadonlyMap<number, ListedPullRequestNode>,
): boolean {
  const newestBeforeMs = Math.max(...before.pullRequests.map((entry) => entry.updatedAtMs));
  if (after.hasMore && !after.pullRequests.some((entry) => entry.updatedAtMs < newestBeforeMs)) {
    return false;
  }
  return after.pullRequests.every((entry) => {
    const listed = combined.get(entry.pullRequest.number);
    return listed === undefined
      ? !isWithinListWindow(entry.pullRequest, sinceMs)
      : sameListedFacts(listed, entry);
  });
}

interface ListPullRequestsPlan {
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly sinceMs: number;
  readonly limit: number;
  readonly timeoutMs: number | undefined;
}

type ListPullRequestsScreen =
  | { readonly ok: true; readonly plan: ListPullRequestsPlan }
  | { readonly ok: false; readonly reason: MergedPullRequestUnavailableReason };

/** `repository` in the answer is still unvalidated data; null when the request is malformed. */
function readListPullRequestsRequest(request: unknown): {
  readonly repository: Record<string, unknown> | null;
  readonly sinceMs: number;
  readonly limit: number;
  readonly timeoutMs: number | undefined;
} | null {
  const snapped = snapshotPlainData(request, types.isProxy);
  if (!snapped.ok) {
    return null;
  }
  const record = readPlainRecordWithOptionalKeys(snapped.value, ['mergedSince'], ['repository', 'limit', 'timeoutMs']);
  if (record === null) {
    return null;
  }
  const sinceMs = parseStrictUtcInstantMs(record.mergedSince);
  const limit = record.limit === undefined ? MAX_MERGED_PULL_REQUESTS : parseSafeInteger(record.limit);
  const timeoutMs = record.timeoutMs;
  if (sinceMs === null || sinceMs > Date.now() + MERGED_SINCE_FUTURE_SKEW_MS) {
    return null;
  }
  if (limit === null || limit > MAX_MERGED_PULL_REQUESTS) {
    return null;
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
    return null;
  }
  let repository: Record<string, unknown> | null = null;
  if (record.repository !== undefined) {
    repository = readExactPlainRecord(record.repository, ['owner', 'repo']);
    if (repository === null) {
      return null;
    }
  }
  return { repository, sinceMs, limit, timeoutMs };
}

/** Listed when open; otherwise only when merged or closed at or after the cutoff. */
function isWithinListWindow(entry: Pick<ForgeListedPullRequest, 'mergedAtIso' | 'closedAtIso'>, sinceMs: number): boolean {
  const endedAtIso = entry.mergedAtIso ?? entry.closedAtIso;
  return endedAtIso === null || Date.parse(endedAtIso) >= sinceMs;
}

/**
 * Adds one page to the combined result. A number repeated within one query, or
 * a state the query did not ask for, is unreadable. A later query's entry
 * replaces an earlier one for the same number.
 */
function collectListedPage(
  pullRequests: readonly ListedPullRequestNode[],
  openQuery: boolean,
  sinceMs: number,
  seen: Set<number>,
  combined: Map<number, ListedPullRequestNode>,
): boolean {
  for (const node of pullRequests) {
    const entry = node.pullRequest;
    if (seen.has(entry.number) || (entry.state === 'open') !== openQuery) {
      return false;
    }
    seen.add(entry.number);
    if (isWithinListWindow(entry, sinceMs)) {
      combined.set(entry.number, node);
    }
  }
  return true;
}

export class ForgeReadAdapter implements ForgeReadPort, ForgeAncestryPort {
  private readonly owner?: string;
  private readonly repo?: string;
  private readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  private readonly timeoutMs: number;

  constructor(options: ForgeReadAdapterOptions = {}) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.runGh = options.runGh;
    this.timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  }

  isConfigured(): boolean {
    return (
      this.runGh !== undefined &&
      isValidRepositorySegment(this.owner) &&
      isValidRepositorySegment(this.repo)
    );
  }

  async readPullRequest(request: ReadPullRequestRequest): Promise<ReadPullRequestResult> {
    const runGh = this.runGh;
    if (runGh === undefined) {
      return { outcome: 'unavailable', reason: 'forge read is not configured' };
    }
    const repository = request.repository ?? { owner: this.owner, repo: this.repo };
    if (!isValidRepository(repository)) {
      return { outcome: 'unavailable', reason: 'forge repository is not configured or not valid' };
    }
    const ref = request.ref;
    if (ref.kind === 'number') {
      if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
        return { outcome: 'unavailable', reason: 'pull request number is not valid' };
      }
    } else if (!isSafeBranchName(ref.branchName) || ALL_DIGITS.test(ref.branchName)) {
      return { outcome: 'unavailable', reason: 'branch name is not valid' };
    }
    const refArg = ref.kind === 'number' ? String(ref.number) : ref.branchName;
    const args = [
      'pr',
      'view',
      refArg,
      '-R',
      `${repository.owner}/${repository.repo}`,
      '--json',
      PULL_REQUEST_VIEW_FIELDS,
    ];
    const raced = await this.runGhWithinDeadline(args, request.timeoutMs);
    if (raced.kind === 'timed-out') {
      return { outcome: 'unavailable', reason: 'gh pr view timed out' };
    }
    if (raced.kind === 'failed') {
      return { outcome: 'unavailable', reason: 'gh pr view could not complete' };
    }
    const gh = raced.gh;
    if (gh.exitCode !== 0) {
      return this.unavailableExit(gh);
    }
    if (Buffer.byteLength(gh.stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
      return {
        outcome: 'unavailable',
        reason: 'gh pr view output too large',
      };
    }
    return parsePullRequestView(gh.stdout, ref);
  }

  /**
   * The read-only pull-request body read (PREREQ-1): one
   * `gh pr view <n> --json body` per call through the injected runner. The
   * answer is bounded and the body is read as plain text; an unreadable,
   * oversized or absent body is unavailable, never an empty body, and the
   * body text is never echoed.
   */
  async readPullRequestBody(request: ReadPullRequestBodyRequest): Promise<ReadPullRequestBodyResult> {
    const screened = screenBodyRequest(request);
    if (!screened.ok) {
      return unavailableBody(screened.reason);
    }
    if (this.runGh === undefined) {
      return unavailableBody('forge-not-configured');
    }
    const repository = this.resolveBodyRepository(screened.repository);
    if (!repository.ok) {
      return unavailableBody(repository.reason);
    }
    const raced = await this.runGhWithinDeadline(
      [
        'pr',
        'view',
        String(screened.pullRequestNumber),
        '-R',
        `${repository.owner}/${repository.repo}`,
        '--json',
        'body',
      ],
      screened.timeoutMs,
    );
    if (raced.kind === 'timed-out') {
      return unavailableBody('body-timed-out');
    }
    if (raced.kind === 'failed' || raced.gh.exitCode !== 0) {
      return unavailableBody('body-failed');
    }
    const stdout: unknown = raced.gh.stdout;
    if (typeof stdout !== 'string') {
      return unavailableBody('unreadable-body');
    }
    if (Buffer.byteLength(stdout, 'utf8') > MAX_PULL_REQUEST_BODY_STDOUT_BYTES) {
      return unavailableBody('body-too-large');
    }
    return parsePullRequestBody(stdout);
  }

  /**
   * The repository one body read names: the request's own, else the
   * adapter's. An unreadable request repository is invalid; an adapter
   * without one is not configured.
   */
  private resolveBodyRepository(requested: unknown):
    | { readonly ok: true; readonly owner: string; readonly repo: string }
    | { readonly ok: false; readonly reason: PullRequestBodyUnavailableReason } {
    if (requested !== undefined) {
      const record = readExactPlainRecord(requested, ['owner', 'repo']);
      if (record === null || !isValidRepository(record)) {
        return { ok: false, reason: 'invalid-repository' };
      }
      return { ok: true, owner: record.owner, repo: record.repo };
    }
    if (this.owner === undefined || this.repo === undefined) {
      return { ok: false, reason: 'forge-not-configured' };
    }
    return { ok: true, owner: this.owner, repo: this.repo };
  }

  async listOpenPullRequestsByBase(request: ListOpenPullRequestsByBaseRequest): Promise<ListOpenPullRequestsByBaseResult> {
    try {
      const base = parseBaseBranch(request.base);
      if (base === undefined) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge read is not configured' };
      }
      const repository = request.repository ?? { owner: this.owner, repo: this.repo };
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'forge repository is not configured or not valid' };
      }
      const args = [
        'api',
        '--paginate',
        `repos/${repository.owner}/${repository.repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`,
        '--jq',
        OPEN_PULL_REQUESTS_JQ,
      ];
      const raced = await this.runGhWithinDeadline(args, request.timeoutMs);
      if (raced.kind === 'timed-out') {
        return { outcome: 'unavailable', reason: READ_TIMED_OUT };
      }
      if (raced.kind === 'failed') {
        return { outcome: 'unavailable', reason: 'gh api pulls could not complete' };
      }
      const gh = raced.gh;
      if (gh.exitCode !== 0) {
        return { outcome: 'unavailable', reason: `gh api pulls failed (exit ${gh.exitCode})` };
      }
      if (typeof gh.stdout !== 'string' || Buffer.byteLength(gh.stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
        return { outcome: 'unavailable', reason: 'gh api pulls output too large' };
      }
      return parseOpenPullRequests(gh.stdout, base);
    } catch {
      return { outcome: 'unavailable', reason: 'gh api pulls could not complete' };
    }
  }

  async listOpenPullRequestHeads(request: ListOpenPullRequestHeadsRequest): Promise<ListOpenPullRequestHeadsResult> {
    try {
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge read is not configured' };
      }
      const repository = request.repository ?? { owner: this.owner, repo: this.repo };
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'forge repository is not configured or not valid' };
      }
      const args = [
        'api',
        '--paginate',
        `repos/${repository.owner}/${repository.repo}/pulls?state=open&per_page=100`,
        '--jq',
        OPEN_PULL_REQUEST_HEADS_JQ,
      ];
      const raced = await this.runGhWithinDeadline(args, request.timeoutMs);
      if (raced.kind === 'timed-out') {
        return { outcome: 'unavailable', reason: READ_TIMED_OUT };
      }
      if (raced.kind === 'failed') {
        return { outcome: 'unavailable', reason: 'gh api pulls could not complete' };
      }
      const gh = raced.gh;
      if (gh.exitCode !== 0) {
        return { outcome: 'unavailable', reason: `gh api pulls failed (exit ${gh.exitCode})` };
      }
      if (typeof gh.stdout !== 'string' || Buffer.byteLength(gh.stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
        return { outcome: 'unavailable', reason: 'gh api pulls output too large' };
      }
      return parseOpenPullRequestHeads(gh.stdout);
    } catch {
      return { outcome: 'unavailable', reason: 'gh api pulls could not complete' };
    }
  }

  /**
   * The read-only open-PR review-facts listing: one bounded `gh pr list`
   * read. The answer is judged here, in this process: the forge's own filter
   * never projects it, because a projection drops the reserved keys of a node
   * before the validation can refuse them. The forge's labels and check
   * contexts are page-limited; a list at either limit, a malformed record or a
   * failed read is unavailable, never a shorter list. Fork heads are
   * deliberately outside this read.
   */
  async listOpenPullRequestReviewFacts(
    request: ListOpenPullRequestReviewFactsRequest,
  ): Promise<ListOpenPullRequestReviewFactsResult> {
    try {
      const raw = readReviewFactRequest(request, [], ['repository', 'timeoutMs']);
      if (raw === null) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const target = readReviewFactTarget(raw, this.owner, this.repo);
      if (target.kind === 'refused') {
        return { outcome: 'unavailable', reason: target.reason };
      }
      const repository = target.repository;
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      const args = [
        'pr',
        'list',
        '--repo',
        `${repository.owner}/${repository.repo}`,
        '--state',
        'open',
        '--limit',
        String(MAX_OPEN_PULL_REQUEST_REVIEW_FACTS),
        '--json',
        OPEN_PULL_REQUEST_REVIEW_FACTS_JSON_FIELDS,
      ];
      const raced = await this.runGhWithinDeadline(args, target.timeoutMs);
      if (raced.kind === 'timed-out') {
        return { outcome: 'unavailable', reason: 'timed-out' };
      }
      if (raced.kind === 'failed' || raced.gh.exitCode !== 0) {
        return { outcome: 'unavailable', reason: 'forge-failed' };
      }
      const stdout = raced.gh.stdout;
      if (typeof stdout !== 'string') {
        return { outcome: 'unavailable', reason: 'unreadable-review-facts' };
      }
      if (Buffer.byteLength(stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
        return { outcome: 'unavailable', reason: 'too-large' };
      }
      return parseOpenPullRequestReviewFacts(stdout);
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  /**
   * The read-only unified-diff read: one bounded GitHub API read with the
   * diff media type. An oversized, failed, unreadable or secret-shaped answer
   * is unavailable; a partial diff is never returned. A cut exactly between
   * two files, two hunks or two metadata lines cannot be seen in the text:
   * there the forge's exit code is the only guard.
   */
  async readPullRequestDiff(request: ReadPullRequestDiffRequest): Promise<ReadPullRequestDiffResult> {
    try {
      const raw = readReviewFactRequest(
        request,
        ['pullRequestNumber'],
        ['repository', 'timeoutMs'],
      );
      if (raw === null) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const pullRequestNumber = raw.pullRequestNumber;
      if (
        typeof pullRequestNumber !== 'number' ||
        !Number.isSafeInteger(pullRequestNumber) ||
        pullRequestNumber < 1 ||
        pullRequestNumber > MAX_PULL_REQUEST_NUMBER
      ) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const target = readReviewFactTarget(raw, this.owner, this.repo);
      if (target.kind === 'refused') {
        return { outcome: 'unavailable', reason: target.reason };
      }
      const repository = target.repository;
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      const args = [
        'api',
        '-H',
        `Accept: ${PULL_REQUEST_DIFF_ACCEPT}`,
        `repos/${repository.owner}/${repository.repo}/pulls/${pullRequestNumber}`,
      ];
      const raced = await this.runGhWithinDeadline(args, target.timeoutMs);
      if (raced.kind === 'timed-out') {
        return { outcome: 'unavailable', reason: 'timed-out' };
      }
      if (raced.kind === 'failed' || raced.gh.exitCode !== 0) {
        return { outcome: 'unavailable', reason: 'forge-failed' };
      }
      return readBoundedPullRequestDiff(raced.gh.stdout);
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  /**
   * The read-only merged-PR listing (PV6-1): one fully paginated read-only
   * GraphQL query per call, `-f` for every variable, never a mutating flag.
   * The whole answer is bounded (`MAX_MERGED_PULL_REQUESTS` pull requests
   * across at most `MAX_MERGED_PULL_REQUESTS_PAGES` pages); a truncated,
   * oversized, malformed or failed answer is unavailable, never a shorter
   * list, and every title is screened before it leaves the adapter.
   */
  async listMergedPullRequests(request: ListMergedPullRequestsRequest): Promise<ListMergedPullRequestsResult> {
    try {
      if (!isPlainDataRequest(request)) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const limit = request.limit ?? MAX_MERGED_PULL_REQUESTS;
      if (
        typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_MERGED_PULL_REQUESTS
      ) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const timeoutMs = request.timeoutMs;
      if (timeoutMs !== undefined) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
          return { outcome: 'unavailable', reason: 'invalid-request' };
        }
        if (timeoutMs <= 0) {
          return { outcome: 'unavailable', reason: 'timed-out' };
        }
      }
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      const repository = request.repository ?? { owner: this.owner, repo: this.repo };
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'invalid-repository' };
      }
      const deadlineMs = this.readDeadlineMs(timeoutMs);
      const pullRequests: MergedPullRequestSummary[] = [];
      const seen = new Set<number>();
      let cursor: string | null = null;
      for (let pageIndex = 0; pageIndex < MAX_MERGED_PULL_REQUESTS_PAGES; pageIndex += 1) {
        const args = graphqlPageArgs(MERGED_PULL_REQUESTS_QUERY, repository.owner, repository.repo, [], cursor);
        const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
        if (fetched.kind !== 'stdout') {
          return { outcome: 'unavailable', reason: MERGED_TRANSPORT[fetched.kind] };
        }
        const page = parseMergedPullRequestsPage(fetched.stdout);
        if (page.kind === 'fail') {
          return { outcome: 'unavailable', reason: page.reason };
        }
        for (const summary of page.pullRequests) {
          if (!seen.has(summary.number)) {
            seen.add(summary.number);
            pullRequests.push(summary);
          }
        }
        if (!page.hasMore) {
          // A complete answer larger than the requested cap is a truncated
          // result: the forge holds more than the cap allows, so a bounded
          // shorter list would be a silent truncation — unavailable, never a
          // slice of the truth.
          if (pullRequests.length > limit) {
            return { outcome: 'unavailable', reason: 'partial-pull-requests' };
          }
          return {
            outcome: 'listed',
            pullRequests: pullRequests.sort((left, right) => left.number - right.number),
          };
        }
        if (pullRequests.length >= limit) {
          return { outcome: 'unavailable', reason: 'partial-pull-requests' };
        }
        if (pageIndex + 1 >= MAX_MERGED_PULL_REQUESTS_PAGES || page.endCursor === null) {
          return { outcome: 'unavailable', reason: 'partial-pull-requests' };
        }
        cursor = page.endCursor;
      }
      return { outcome: 'unavailable', reason: 'partial-pull-requests' };
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  async listMergedPullRequestsSince(
    request: ListMergedPullRequestsSinceRequest,
  ): Promise<ListMergedPullRequestsSinceResult> {
    try {
      const snapped = snapshotPlainData(request, types.isProxy);
      if (!snapped.ok) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const requestRecord = readPlainRecordWithOptionalKeys(
        snapped.value,
        ['sinceIso'],
        ['repository', 'limit', 'timeoutMs'],
      );
      if (requestRecord === null) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const sinceMs = parseStrictUtcInstantMs(requestRecord.sinceIso);
      if (sinceMs === null || sinceMs > Date.now() + MERGED_SINCE_FUTURE_SKEW_MS) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const limit = requestRecord.limit === undefined ? DEFAULT_MERGED_PULL_REQUESTS_SINCE_LIMIT : requestRecord.limit;
      if (
        typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_MERGE_RECORD_BACKFILL
      ) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const timeoutMs = requestRecord.timeoutMs;
      if (timeoutMs !== undefined) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
          return { outcome: 'unavailable', reason: 'invalid-request' };
        }
        if (timeoutMs <= 0) {
          return { outcome: 'unavailable', reason: 'timed-out' };
        }
      }
      let repository: { readonly owner?: unknown; readonly repo?: unknown };
      if (requestRecord.repository !== undefined) {
        const repositoryRecord = readExactPlainRecord(requestRecord.repository, ['owner', 'repo']);
        if (repositoryRecord === null) {
          return { outcome: 'unavailable', reason: 'invalid-request' };
        }
        repository = repositoryRecord;
      } else {
        repository = { owner: this.owner, repo: this.repo };
      }
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'invalid-repository' };
      }
      const deadlineMs = this.readDeadlineMs(timeoutMs);
      const stopBeforeMs = sinceMs - MERGED_SINCE_STOP_MARGIN_MS;
      const maxPages =
        limit > MAX_MERGED_PULL_REQUESTS_SINCE ? MAX_MERGE_RECORD_BACKFILL_PAGES : MAX_MERGED_PULL_REQUESTS_SINCE_PAGES;
      const matches: MergedPullRequestSinceSummary[] = [];
      const seen = new Set<number>();
      let cursor: string | null = null;
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const args = graphqlPageArgs(MERGED_PULL_REQUESTS_SINCE_QUERY, repository.owner, repository.repo, [], cursor);
        const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
        if (fetched.kind !== 'stdout') {
          return { outcome: 'unavailable', reason: MERGED_TRANSPORT[fetched.kind] };
        }
        const page = parseMergedPullRequestsSincePage(fetched.stdout);
        if (page.kind === 'fail') {
          return { outcome: 'unavailable', reason: page.reason };
        }
        // The page order is `updatedAt` desc, not merge time: an old merged PR
        // edited recently sorts ahead of newer merges, so only the page's
        // oldest `updatedAt` may end the read — a PR merged at or after the
        // cutoff always has `updatedAt >= mergedAt >= since`.
        const everyNodeUpdatedBeforeMargin =
          page.pullRequests.length > 0 && page.minUpdatedAtMs !== null && page.minUpdatedAtMs < stopBeforeMs;
        for (const summary of page.pullRequests) {
          if (seen.has(summary.number)) {
            return { outcome: 'unavailable', reason: 'unreadable-pull-requests' };
          }
          seen.add(summary.number);
          const mergedAtMs = Date.parse(summary.mergedAtIso);
          if (mergedAtMs >= sinceMs) {
            matches.push(summary);
          }
        }
        if (matches.length > limit) {
          return { outcome: 'unavailable', reason: 'partial-pull-requests' };
        }
        if (!page.hasMore || everyNodeUpdatedBeforeMargin) {
          return {
            outcome: 'listed',
            pullRequests: matches.sort(
              (left, right) => compareCodeUnits(left.mergedAtIso, right.mergedAtIso) || left.number - right.number,
            ),
          };
        }
        if (page.endCursor === null) {
          return { outcome: 'unavailable', reason: 'unreadable-pull-requests' };
        }
        cursor = page.endCursor;
      }
      return { outcome: 'unavailable', reason: 'partial-pull-requests' };
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  async listPullRequests(request: ListPullRequestsRequest): Promise<ListPullRequestsResult> {
    try {
      const screened = this.screenListPullRequests(request);
      if (!screened.ok) {
        return { outcome: 'unavailable', reason: screened.reason };
      }
      const { plan } = screened;
      const deadlineMs = this.readDeadlineMs(plan.timeoutMs);
      const before = await this.readRecentlyUpdated(plan, deadlineMs);
      if (typeof before === 'string') {
        return { outcome: 'unavailable', reason: before };
      }
      const combined = new Map<number, ListedPullRequestNode>();
      // Open first: a pull request that ends between the two reads is then kept as merged or closed.
      for (const openQuery of [true, false]) {
        const failed = await this.readListedPages(plan, openQuery, deadlineMs, combined);
        if (failed !== null) {
          return { outcome: 'unavailable', reason: failed };
        }
      }
      const after = await this.readRecentlyUpdated(plan, deadlineMs);
      if (typeof after === 'string') {
        return { outcome: 'unavailable', reason: after };
      }
      if (!coversChangesDuringRead(before, after, plan.sinceMs, combined)) {
        return { outcome: 'unavailable', reason: 'partial-pull-requests' };
      }
      return {
        outcome: 'listed',
        pullRequests: [...combined.values()].map((node) => node.pullRequest).sort((left, right) => left.number - right.number),
      };
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  private screenListPullRequests(request: unknown): ListPullRequestsScreen {
    const read = readListPullRequestsRequest(request);
    if (read === null) {
      return { ok: false, reason: 'invalid-request' };
    }
    const { sinceMs, limit, timeoutMs } = read;
    if (this.runGh === undefined) {
      return { ok: false, reason: 'forge-not-configured' };
    }
    const repository = read.repository ?? { owner: this.owner, repo: this.repo };
    if (!isValidRepository(repository)) {
      return { ok: false, reason: 'invalid-repository' };
    }
    return { ok: true, plan: { repository, sinceMs, limit, timeoutMs } };
  }

  /** One page of the most recently updated pull requests, or the failure reason. */
  private async readRecentlyUpdated(
    plan: ListPullRequestsPlan,
    deadlineMs: number,
  ): Promise<RecentlyUpdatedPage | MergedPullRequestUnavailableReason> {
    const args = graphqlPageArgs(LIST_RECENTLY_UPDATED_QUERY, plan.repository.owner, plan.repository.repo, [], null);
    const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
    if (fetched.kind !== 'stdout') {
      return MERGED_TRANSPORT[fetched.kind];
    }
    return parseRecentlyUpdatedPage(fetched.stdout) ?? 'unreadable-pull-requests';
  }

  /** Reads one of the two queries into `combined`; the answer is the failure reason, or null when complete. */
  private async readListedPages(
    plan: ListPullRequestsPlan,
    openQuery: boolean,
    deadlineMs: number,
    combined: Map<number, ListedPullRequestNode>,
  ): Promise<MergedPullRequestUnavailableReason | null> {
    const query = openQuery ? LIST_OPEN_PULL_REQUESTS_QUERY : LIST_CLOSED_PULL_REQUESTS_QUERY;
    const seen = new Set<number>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_LIST_PULL_REQUESTS_PAGES; pageIndex += 1) {
      const args = graphqlPageArgs(query, plan.repository.owner, plan.repository.repo, [], cursor);
      const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
      if (fetched.kind !== 'stdout') {
        return MERGED_TRANSPORT[fetched.kind];
      }
      const page = parseListPullRequestsPage(fetched.stdout);
      if (page.kind === 'fail') {
        return page.reason;
      }
      if (!collectListedPage(page.pullRequests, openQuery, plan.sinceMs, seen, combined)) {
        return 'unreadable-pull-requests';
      }
      if (combined.size > plan.limit) {
        return 'partial-pull-requests';
      }
      // An open pull request is listed whatever its age, so only the other query stops early.
      const pageIsOld = !openQuery && page.maxUpdatedAtMs !== null && page.maxUpdatedAtMs < plan.sinceMs;
      if (!page.hasMore || pageIsOld) {
        return null;
      }
      cursor = page.endCursor;
    }
    return 'partial-pull-requests';
  }

  /**
   * The read-only merged-PR CI-cost read (CO20): one fully paginated GraphQL
   * query per call, `-f` for every string variable and `-F` for the integer
   * number, never a mutating flag. Every page is bounded by the remaining
   * deadline; a malformed, truncated, oversized or unmerged answer is
   * unavailable or absence, never a zero count or an empty list, and no
   * stderr or path is ever echoed.
   */
  async readPullRequestCiCost(request: ReadPullRequestCiCostRequest): Promise<ReadPullRequestCiCostResult> {
    try {
      if (typeof request !== 'object' || request === null || Array.isArray(request)) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const prototype = Object.getPrototypeOf(request);
      if (prototype !== Object.prototype && prototype !== null) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const pullRequestNumber = request.pullRequestNumber;
      if (typeof pullRequestNumber !== 'number' || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      const timeoutMs = request.timeoutMs;
      if (timeoutMs !== undefined) {
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
          return { outcome: 'unavailable', reason: 'invalid-request' };
        }
        if (timeoutMs <= 0) {
          return { outcome: 'unavailable', reason: 'ci-cost-timed-out' };
        }
      }
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      const repository = request.repository ?? { owner: this.owner, repo: this.repo };
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'invalid-repository' };
      }
      const deadlineMs = this.readDeadlineMs(timeoutMs);
      const perPageTotals = new Map<string, { checkRuns: number; billedMinutes: number }>();
      let headSha: string | null = null;
      let cursor: string | null = null;
      for (let pageIndex = 0; pageIndex < MAX_CI_COST_PAGES; pageIndex += 1) {
        const args = graphqlPageArgs(
          PULL_REQUEST_CI_COST_QUERY,
          repository.owner,
          repository.repo,
          [['-F', `number=${String(pullRequestNumber)}`]],
          cursor,
        );
        const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
        if (fetched.kind !== 'stdout') {
          return { outcome: 'unavailable', reason: CI_COST_TRANSPORT[fetched.kind] };
        }
        const page = parsePullRequestCiCostPage(fetched.stdout, pullRequestNumber, pageIndex, headSha);
        if (page.kind === 'not-found') {
          return { outcome: 'not-found' };
        }
        if (page.kind === 'fail') {
          return { outcome: 'unavailable', reason: page.reason };
        }
        headSha = page.headSha;
        for (const suite of page.suites) {
          const workflowName = suite.workflowName;
          if (workflowName === null) {
            continue;
          }
          const known = perPageTotals.get(workflowName);
          const checkRuns = known === undefined ? suite.checkRuns : known.checkRuns + suite.checkRuns;
          const billedMinutes = known === undefined ? suite.billedMinutes : known.billedMinutes + suite.billedMinutes;
          if (!Number.isSafeInteger(checkRuns) || !Number.isSafeInteger(billedMinutes)) {
            return { outcome: 'unavailable', reason: 'ci-cost-too-large' };
          }
          perPageTotals.set(workflowName, { checkRuns, billedMinutes });
          if (perPageTotals.size > MAX_CI_COST_WORKFLOWS) {
            return { outcome: 'unavailable', reason: 'ci-cost-too-large' };
          }
        }
        if (!page.hasMore) {
          const workflows: WorkflowCiCost[] = [...perPageTotals.entries()]
            .map(([workflowName, totals]) => ({ workflowName, checkRuns: totals.checkRuns, billedMinutes: totals.billedMinutes }))
            .sort((a, b) => (a.workflowName < b.workflowName ? -1 : a.workflowName > b.workflowName ? 1 : 0));
          let totalCheckRuns = 0;
          let totalBilledMinutes = 0;
          for (const workflow of workflows) {
            totalCheckRuns += workflow.checkRuns;
            totalBilledMinutes += workflow.billedMinutes;
            if (!Number.isSafeInteger(totalCheckRuns) || !Number.isSafeInteger(totalBilledMinutes)) {
              return { outcome: 'unavailable', reason: 'ci-cost-too-large' };
            }
          }
          const cost: PullRequestCiCost = {
            pullRequestNumber,
            headSha,
            totalCheckRuns,
            totalBilledMinutes,
            workflows,
          };
          return { outcome: 'found', cost };
        }
        if (page.endCursor === null || pageIndex + 1 >= MAX_CI_COST_PAGES) {
          return { outcome: 'unavailable', reason: 'partial-ci-cost' };
        }
        cursor = page.endCursor;
      }
      return { outcome: 'unavailable', reason: 'partial-ci-cost' };
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  /**
   * The state of the context named exactly `contextName` at commit `headSha`,
   * every page read (SH10). One fully paginated read-only GraphQL query, `-f`
   * for every variable, never a mutating flag. An unreadable or partial answer
   * is unavailable, never `missing`, and no stderr, cursor or other context
   * name is ever echoed.
   */
  async readCommitContext(request: ReadCommitContextRequest): Promise<ReadCommitContextResult> {
    try {
      const rejected = screenCommitContextRequest(request);
      if (rejected !== null) {
        return rejected;
      }
      if (this.runGh === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
      const repository = request.repository ?? { owner: this.owner, repo: this.repo };
      if (!isValidRepository(repository)) {
        return { outcome: 'unavailable', reason: 'invalid-repository' };
      }
      return await this.paginateCommitContext(request.headSha, request.contextName, repository, request.timeoutMs);
    } catch {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
  }

  /**
   * The folded CI state of one base branch's head commit (AB-TP6A2): the
   * request is screened through the plain-data snapshot, then up to
   * `MAX_BASE_CI_PAGES` GraphQL pages are read and folded. Only `red` holds
   * dispatch upstream; a partial or unreadable answer is unavailable, never a
   * guessed state. Mutates nothing.
   */
  async readBaseBranchCiState(request: ReadBaseBranchCiStateRequest): Promise<ReadBaseBranchCiStateResult> {
    if (this.runGh === undefined) {
      return { outcome: 'unavailable', reason: 'forge-not-configured' };
    }
    const snappedRequest = snapshotPlainData(request, types.isProxy);
    if (!snappedRequest.ok) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const requestRecord = readPlainRecordWithOptionalKeys(
      snappedRequest.value,
      ['baseBranch', 'requiredChecks'],
      ['repository', 'timeoutMs'],
    );
    if (requestRecord === null) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const baseBranch = parseBaseBranch(requestRecord.baseBranch);
    if (baseBranch === undefined) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const requiredChecks = requestRecord.requiredChecks;
    if (
      !Array.isArray(requiredChecks) ||
      requiredChecks.length < 1 ||
      requiredChecks.length > MAX_REQUIRED_BASE_CHECKS
    ) {
      return { outcome: 'unavailable', reason: 'invalid-request' };
    }
    const requiredSet = new Set<string>();
    for (const required of requiredChecks) {
      if (typeof required !== 'string' || required.length === 0) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      requiredSet.add(required);
    }
    let timeoutMs: number | undefined;
    const requestedTimeoutMs = requestRecord.timeoutMs;
    if (requestedTimeoutMs !== undefined) {
      if (typeof requestedTimeoutMs !== 'number' || !Number.isFinite(requestedTimeoutMs)) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      if (!Number.isInteger(requestedTimeoutMs)) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      if (requestedTimeoutMs <= 0) {
        return { outcome: 'unavailable', reason: 'ci-timed-out' };
      }
      timeoutMs = requestedTimeoutMs;
    }
    let repository: { readonly owner?: unknown; readonly repo?: unknown };
    if (requestRecord.repository !== undefined) {
      const repositoryRecord = readExactPlainRecord(requestRecord.repository, ['owner', 'repo']);
      if (repositoryRecord === null) {
        return { outcome: 'unavailable', reason: 'invalid-request' };
      }
      repository = repositoryRecord;
    } else {
      repository = { owner: this.owner, repo: this.repo };
      if (repository.owner === undefined || repository.repo === undefined) {
        return { outcome: 'unavailable', reason: 'forge-not-configured' };
      }
    }
    if (!isValidRepository(repository)) {
      return { outcome: 'unavailable', reason: 'invalid-repository' };
    }
    const deadlineMs = this.readDeadlineMs(timeoutMs);
    const foldState = emptyBaseBranchCiFoldState();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_BASE_CI_PAGES; pageIndex += 1) {
      const args = graphqlPageArgs(
        BASE_BRANCH_CI_QUERY,
        String(repository.owner),
        String(repository.repo),
        [['-f', `qualifiedName=refs/heads/${baseBranch}`]],
        cursor,
      );
      const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
      if (fetched.kind !== 'stdout') {
        return { outcome: 'unavailable', reason: BRANCH_TRANSPORT[fetched.kind] };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(fetched.stdout);
      } catch {
        return { outcome: 'unavailable', reason: 'unreadable-ci' };
      }
      const page = foldBaseBranchCiPage(parsed, types.isProxy, requiredSet, pageIndex, foldState);
      if (page.kind === 'fail') {
        return { outcome: 'unavailable', reason: page.reason };
      }
      if (page.kind === 'not-found') {
        return { outcome: 'not-found' };
      }
      if (page.kind === 'partial') {
        return { outcome: 'unavailable', reason: 'partial-ci' };
      }
      if (page.kind === 'rollup-null') {
        return { outcome: 'found', baseBranch, headSha: foldState.headSha as string, state: 'pending' };
      }
      if (!page.hasMore) {
        return this.foldedBaseBranchCiState(baseBranch, foldState, requiredSet);
      }
      if (page.endCursor === null) {
        return { outcome: 'unavailable', reason: 'partial-ci' };
      }
      cursor = page.endCursor;
    }
    return { outcome: 'unavailable', reason: 'partial-ci' };
  }

  /** Fold the accumulated pages into one state: red, else pending, else green
   * only when every required check was seen successful. */
  private foldedBaseBranchCiState(
    baseBranch: string,
    foldState: BaseBranchCiFoldState,
    requiredSet: ReadonlySet<string>,
  ): ReadBaseBranchCiStateResult {
    const headSha = foldState.headSha;
    if (headSha === null) {
      return { outcome: 'unavailable', reason: 'unreadable-ci' };
    }
    if (foldState.hasRed) {
      return { outcome: 'found', baseBranch, headSha, state: 'red' };
    }
    if (foldState.hasPending || foldState.greenChecks.size !== requiredSet.size) {
      return { outcome: 'found', baseBranch, headSha, state: 'pending' };
    }
    return { outcome: 'found', baseBranch, headSha, state: 'green' };
  }

  /**
   * The read-only open-PR changed-file read (PT1ca): one `gh pr view <n> --json
   * files` per call through the injected runner, never a git subprocess. The
   * whole answer is bounded (4 MiB of stdout, at most 3000 files) and every
   * path is screened; one unreadable or unscreened entry makes the whole read
   * unknown, never a shorter list, and no path or stderr is ever echoed.
   */
  async readPullRequestChangedFiles(
    request: ReadPullRequestChangedFilesRequest,
  ): Promise<ReadPullRequestChangedFilesResult> {
    try {
      const raw = snapshotPlainDataRecord(request);
      if (raw === null || Object.keys(raw).some((key) => !CHANGED_FILES_REQUEST_KEYS.includes(key))) {
        return unknownChangedFiles('invalid-request');
      }
      const pullRequestNumber = raw.pullRequestNumber;
      if (
        typeof pullRequestNumber !== 'number' ||
        !Number.isSafeInteger(pullRequestNumber) ||
        pullRequestNumber < 1 ||
        pullRequestNumber > MAX_PULL_REQUEST_NUMBER
      ) {
        return unknownChangedFiles('invalid-request');
      }
      const requestedTimeoutMs: unknown = raw.timeoutMs;
      let timeoutMs = this.timeoutMs;
      if (requestedTimeoutMs !== undefined) {
        if (typeof requestedTimeoutMs !== 'number' || !Number.isFinite(requestedTimeoutMs)) {
          return unknownChangedFiles('invalid-request');
        }
        if (requestedTimeoutMs <= 0) {
          return unknownChangedFiles('files-timed-out');
        }
        timeoutMs = requestedTimeoutMs;
      }
      let repository: { readonly owner?: unknown; readonly repo?: unknown };
      if (raw.repository !== undefined) {
        const snapshot = snapshotPlainDataRecord(raw.repository);
        if (snapshot === null) {
          return unknownChangedFiles('invalid-repository');
        }
        repository = snapshot;
      } else {
        repository = { owner: this.owner, repo: this.repo };
        if (repository.owner === undefined || repository.repo === undefined) {
          return unknownChangedFiles('forge-not-configured');
        }
      }
      if (this.runGh === undefined) {
        return unknownChangedFiles('forge-not-configured');
      }
      if (!isValidRepository(repository)) {
        return unknownChangedFiles('invalid-repository');
      }
      const slug = `${String(repository.owner)}/${String(repository.repo)}`;
      const deadlineMs = this.readDeadlineMs(timeoutMs);
      const view = await this.readFilesStdout(
        ['pr', 'view', String(pullRequestNumber), '-R', slug, '--json', 'files,changedFiles'],
        timeoutMs,
      );
      if (typeof view !== 'string') {
        return view;
      }
      const listed = parsePullRequestChangedFiles(view);
      if (listed.outcome !== 'paged') {
        return listed;
      }
      const remainingMs = deadlineMs - Date.now();
      if (!(remainingMs > 0)) {
        return unknownChangedFiles('files-timed-out');
      }
      const pages = await this.readFilesStdout(
        ['api', '--paginate', `repos/${slug}/pulls/${pullRequestNumber}/files?per_page=100`, '--jq', PULL_REQUEST_FILES_JQ],
        remainingMs,
      );
      return typeof pages === 'string' ? parsePullRequestFilePages(pages, listed.changedFiles) : pages;
    } catch {
      return unknownChangedFiles('invalid-request');
    }
  }

  /** The bounded stdout of one changed-files read, or the reason it is unknown. */
  private async readFilesStdout(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<string | ReadPullRequestChangedFilesResult> {
    const raced = await this.runGhWithinDeadline(args, timeoutMs);
    if (raced.kind === 'timed-out') {
      return unknownChangedFiles('files-timed-out');
    }
    if (raced.kind === 'failed' || raced.gh.exitCode !== 0) {
      return unknownChangedFiles('files-failed');
    }
    const stdout: unknown = raced.gh.stdout;
    if (typeof stdout !== 'string') {
      return unknownChangedFiles('unreadable-files');
    }
    if (Buffer.byteLength(stdout, 'utf8') > MAX_PULL_REQUEST_FILES_STDOUT_BYTES) {
      return unknownChangedFiles('files-too-large');
    }
    return stdout;
  }

  /** Absolute deadline for one paginated read: `min(adapter timeout, timeoutMs)` from now. */
  private readDeadlineMs(timeoutMs: number | undefined): number {
    const effectiveTimeoutMs = timeoutMs === undefined ? this.timeoutMs : Math.min(this.timeoutMs, timeoutMs);
    return Date.now() + effectiveTimeoutMs;
  }

  /**
   * One read-only graphql page inside the remaining deadline. A non-positive
   * remainder, a lost race, a non-zero exit or an oversized stdout never
   * reaches the parser.
   */
  private async readGraphqlStdout(args: readonly string[], remainingMs: number): Promise<GraphqlStdoutRead> {
    if (remainingMs <= 0) {
      return { kind: 'timed-out' };
    }
    const raced = await this.runGhWithinDeadline(args, remainingMs);
    if (raced.kind === 'timed-out') {
      return { kind: 'timed-out' };
    }
    if (raced.kind !== 'ok' || raced.gh.exitCode !== 0) {
      return { kind: 'failed' };
    }
    const stdout: unknown = raced.gh.stdout;
    if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
      return { kind: 'too-large' };
    }
    return { kind: 'stdout', stdout };
  }

  private async paginateCommitContext(
    headSha: string,
    contextName: string,
    repository: { readonly owner: string; readonly repo: string },
    timeoutMs: number | undefined,
  ): Promise<ReadCommitContextResult> {
    const deadlineMs = this.readDeadlineMs(timeoutMs);
    const matched: CommitContextNodeState[] = [];
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_COMMIT_CONTEXT_PAGES; pageIndex += 1) {
      const step = await this.oneCommitContextPage(
        headSha,
        contextName,
        repository,
        deadlineMs,
        cursor,
        pageIndex,
        matched,
      );
      if (step.kind === 'done') {
        return step.result;
      }
      cursor = step.cursor;
    }
    return { outcome: 'unavailable', reason: 'partial-contexts' };
  }

  private async oneCommitContextPage(
    headSha: string,
    contextName: string,
    repository: { readonly owner: string; readonly repo: string },
    deadlineMs: number,
    cursor: string | null,
    pageIndex: number,
    matched: CommitContextNodeState[],
  ): Promise<{ readonly kind: 'done'; readonly result: ReadCommitContextResult } | { readonly kind: 'next'; readonly cursor: string }> {
    const args = graphqlPageArgs(COMMIT_CONTEXT_QUERY, repository.owner, repository.repo, [['-f', `oid=${headSha}`]], cursor);
    const fetched = await this.readGraphqlStdout(args, deadlineMs - Date.now());
    if (fetched.kind !== 'stdout') {
      return { kind: 'done', result: { outcome: 'unavailable', reason: CONTEXT_TRANSPORT[fetched.kind] } };
    }
    const page = parseCommitContextPage(fetched.stdout, headSha, contextName, pageIndex);
    const decision = commitContextPageDecision(page, headSha, matched, pageIndex);
    if (decision !== null) {
      return { kind: 'done', result: decision };
    }
    if (page.kind !== 'page' || page.endCursor === null) {
      return { kind: 'done', result: { outcome: 'unavailable', reason: 'unreadable-contexts' } };
    }
    return { kind: 'next', cursor: page.endCursor };
  }

  /**
   * One gh invocation raced against the read deadline: a read that settles
   * after the deadline won must not become an unhandled rejection. An
   * optional per-read cap bounds the call to `min(adapter normal timeout,
   * timeoutMs)` (the daemon merge path passes the remaining budget). The
   * caller maps the three outcomes onto its own reason strings.
   */
  private async runGhWithinDeadline(
    args: readonly string[],
    timeoutMs?: number,
  ): Promise<
    | { kind: 'ok'; gh: GhInvocationResult }
    | { kind: 'timed-out' }
    | { kind: 'failed' }
  > {
    const runGh = this.runGh;
    if (runGh === undefined) {
      return { kind: 'failed' };
    }
    const effectiveTimeoutMs =
      timeoutMs === undefined ? this.timeoutMs : Math.min(this.timeoutMs, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = runGh(args, effectiveTimeoutMs);
      pending.catch(() => undefined);
      const gh = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(READ_TIMED_OUT)), effectiveTimeoutMs);
        }),
      ]);
      return { kind: 'ok', gh };
    } catch (error) {
      if (error instanceof Error && error.message === READ_TIMED_OUT) {
        return { kind: 'timed-out' };
      }
      return { kind: 'failed' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** What changed between two commits: one comparison, read once. */
  async readCommitChanges(request: ReadCommitChangesRequest): Promise<ReadCommitChangesResult> {
    const record = readReviewFactRequest(request, ['fromSha', 'toSha'], ['repository', 'timeoutMs']);
    const fromSha = record?.fromSha;
    const toSha = record?.toSha;
    if (record === null || typeof fromSha !== 'string' || !HEX_40.test(fromSha) || typeof toSha !== 'string' || !HEX_40.test(toSha)) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = readReviewFactTarget(record, this.owner, this.repo);
    if (target.kind === 'refused') {
      return mergeRuleUnavailable(target.reason);
    }
    const { owner, repo } = target.repository;
    // The pages of a comparison are pages of commits. Its files come whole with the first page, whatever the
    // page size is, and a later page has none: so one call with the smallest page. Above 300 files the forge
    // gives the first 300 and no hint, which `listMayBeCut` tells the caller.
    const read = await this.readMergeRuleStdout(
      ['api', `repos/${owner}/${repo}/compare/${fromSha}...${toSha}?per_page=1`, '--jq', COMMIT_CHANGES_JQ],
      target.timeoutMs,
    );
    return read.outcome === 'read' ? parseCommitChanges(read.stdout) : mergeRuleUnavailable(read.reason);
  }

  /** The first line of one file at a commit. */
  async readFileFirstLine(request: ReadFileFirstLineRequest): Promise<ReadFileFirstLineResult> {
    const record = readReviewFactRequest(request, ['path', 'atSha'], ['repository', 'timeoutMs']);
    const path = unchangedRepoPath(record?.path);
    const atSha = record?.atSha;
    if (record === null || path === null || typeof atSha !== 'string' || !HEX_40.test(atSha)) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = readReviewFactTarget(record, this.owner, this.repo);
    if (target.kind === 'refused') {
      return mergeRuleUnavailable(target.reason);
    }
    const { owner, repo } = target.repository;
    const read = await this.readMergeRuleStdout(
      graphqlPageArgs(FILE_AT_COMMIT_QUERY, owner, repo, [['-f', `oid=${atSha}`], ['-f', `path=${path}`]], null),
      target.timeoutMs,
    );
    if (read.outcome === 'read') {
      return parseFileFirstLine(read.stdout);
    }
    return saysFileIsMissing(read.stdout) ? { outcome: 'not-found' } : mergeRuleUnavailable(read.reason);
  }

  /** Whether the repository is public or private. */
  async readRepositoryVisibility(request: ReadRepositoryVisibilityRequest): Promise<ReadRepositoryVisibilityResult> {
    const record = readReviewFactRequest(request, [], ['repository', 'timeoutMs']);
    if (record === null) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = readReviewFactTarget(record, this.owner, this.repo);
    if (target.kind === 'refused') {
      return mergeRuleUnavailable(target.reason);
    }
    const { owner, repo } = target.repository;
    const read = await this.readMergeRuleStdout(
      ['api', `repos/${owner}/${repo}`, '--jq', REPOSITORY_VISIBILITY_JQ],
      target.timeoutMs,
      READ_MAX_STDOUT_BYTES,
      'unreadable-answer',
    );
    return read.outcome === 'read' ? parseRepositoryVisibility(read.stdout) : mergeRuleUnavailable(read.reason);
  }

  /** The packages and apps with documentation at one commit, sorted by code units, each once. */
  async listDocumentedPackages(request: ListDocumentedPackagesRequest): Promise<ListDocumentedPackagesResult> {
    const record = readReviewFactRequest(request, ['atSha'], ['repository', 'timeoutMs']);
    const atSha = record?.atSha;
    if (record === null || typeof atSha !== 'string' || !HEX_40.test(atSha)) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = readReviewFactTarget(record, this.owner, this.repo);
    if (target.kind === 'refused') {
      return mergeRuleUnavailable(target.reason);
    }
    const { owner, repo } = target.repository;
    const deadlineMs = this.readDeadlineMs(target.timeoutMs);
    // The forge's tree read takes the id of a tree, not the id of a commit: the commit names its tree first.
    const commit = await this.readMergeRuleStdout(
      ['api', `repos/${owner}/${repo}/git/commits/${atSha}`, '--jq', COMMIT_TREE_JQ],
      deadlineMs - Date.now(),
      READ_MAX_STDOUT_BYTES,
      'unreadable-answer',
    );
    if (commit.outcome !== 'read') {
      return mergeRuleUnavailable(commit.reason);
    }
    const treeSha = parseCommitTreeSha(commit.stdout);
    if (treeSha === null) {
      return mergeRuleUnavailable('unreadable-answer');
    }
    const tree = await this.readMergeRuleStdout(
      ['api', `repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`, '--jq', DOCUMENTED_PACKAGES_JQ],
      deadlineMs - Date.now(),
      READ_MAX_STDOUT_BYTES,
      'unreadable-answer',
    );
    return tree.outcome === 'read' ? parseDocumentedPackages(tree.stdout) : mergeRuleUnavailable(tree.reason);
  }

  /** The number of changed files and lines of one pull request, and its head. */
  async readPullRequestSize(request: ReadPullRequestSizeRequest): Promise<ReadPullRequestSizeResult> {
    const record = readReviewFactRequest(request, ['pullRequestNumber'], ['repository', 'timeoutMs']);
    const target = this.pullRequestSizeTarget(record);
    return 'reason' in target ? target : this.readSizeOf(target.endpoint, target.timeoutMs);
  }

  /** Every changed file at one head: the size, the list and the size again, all under one deadline. */
  async listPullRequestFileSizes(request: ListPullRequestFileSizesRequest): Promise<ListPullRequestFileSizesResult> {
    const record = readReviewFactRequest(request, ['pullRequestNumber', 'expectedHeadSha'], ['repository', 'timeoutMs']);
    const headSha = record?.expectedHeadSha;
    if (typeof headSha !== 'string' || !HEX_40.test(headSha)) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = this.pullRequestSizeTarget(record);
    if ('reason' in target) {
      return target;
    }
    const deadlineMs = this.readDeadlineMs(target.timeoutMs);
    const before = await this.readSizeOf(target.endpoint, target.timeoutMs);
    if (before.outcome !== 'found') {
      return before;
    }
    if (before.headSha !== headSha) {
      return { outcome: 'unavailable', reason: 'head-moved' };
    }
    if (before.changedFiles >= MAX_PULL_REQUEST_CHANGED_FILES) {
      return { outcome: 'unavailable', reason: 'too-many-files' };
    }
    const listed = await this.readMergeRuleStdout(
      ['api', '--paginate', `${target.endpoint}/files?per_page=100`, '--jq', PULL_REQUEST_FILE_SIZES_JQ],
      deadlineMs - Date.now(),
      MAX_PULL_REQUEST_FILES_STDOUT_BYTES,
    );
    if (listed.outcome !== 'read') {
      return mergeRuleUnavailable(listed.reason);
    }
    // The list names no head, so a push during the list shows only in a second look at the size.
    const after = await this.readSizeOf(target.endpoint, deadlineMs - Date.now());
    if (after.outcome !== 'found') {
      return after;
    }
    if (after.headSha !== headSha || after.changedFiles !== before.changedFiles) {
      return { outcome: 'unavailable', reason: 'head-moved' };
    }
    const files = parsePullRequestFileSizes(listed.stdout, before.changedFiles);
    return files === null ? mergeRuleUnavailable('unreadable-answer') : { outcome: 'found', headSha, files };
  }

  private async readSizeOf(endpoint: string, timeoutMs: number | undefined): Promise<ReadPullRequestSizeResult> {
    const read = await this.readMergeRuleStdout(['api', endpoint, '--jq', PULL_REQUEST_SIZE_JQ], timeoutMs);
    return read.outcome === 'read' ? parsePullRequestSize(read.stdout) : mergeRuleUnavailable(read.reason);
  }

  private pullRequestSizeTarget(record: Record<string, unknown> | null): PullRequestSizeTarget | MergeRuleUnavailable {
    const number = record?.pullRequestNumber;
    if (record === null || !isCount(number) || number < 1 || number > MAX_PULL_REQUEST_NUMBER) {
      return mergeRuleUnavailable('invalid-request');
    }
    const target = readReviewFactTarget(record, this.owner, this.repo);
    if (target.kind === 'refused') {
      return mergeRuleUnavailable(target.reason);
    }
    const { owner, repo } = target.repository;
    return { endpoint: `repos/${owner}/${repo}/pulls/${number}`, timeoutMs: target.timeoutMs };
  }

  /** The bounded stdout of one call, or why there is none. A failed call may have printed an answer that says why. */
  private async readMergeRuleStdout(
    args: readonly string[],
    timeoutMs: number | undefined,
    maxBytes: number = READ_MAX_STDOUT_BYTES,
    /** For the visibility and documented-package reads a cut tree is `too-large`, so oversized text is unreadable. */
    oversizeReason: MergeRuleReadUnavailableReason = 'too-large',
  ): Promise<
    | { readonly outcome: 'read'; readonly stdout: string }
    | { readonly outcome: 'unavailable'; readonly reason: MergeRuleReadUnavailableReason; readonly stdout: string }
  > {
    if (this.runGh === undefined) {
      return { ...mergeRuleUnavailable('forge-not-configured'), stdout: '' };
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return { ...mergeRuleUnavailable('timed-out'), stdout: '' };
    }
    const raced = await this.runGhWithinDeadline(args, timeoutMs);
    if (raced.kind !== 'ok') {
      return { ...mergeRuleUnavailable(raced.kind === 'timed-out' ? 'timed-out' : 'forge-failed'), stdout: '' };
    }
    const { exitCode, stdout } = raced.gh;
    if (typeof stdout !== 'string') {
      return { ...mergeRuleUnavailable(exitCode === 0 ? 'unreadable-answer' : 'forge-failed'), stdout: '' };
    }
    if (Buffer.byteLength(stdout, 'utf8') > maxBytes) {
      return { ...mergeRuleUnavailable(exitCode === 0 ? oversizeReason : 'forge-failed'), stdout: '' };
    }
    if (exitCode !== 0) {
      return { ...mergeRuleUnavailable('forge-failed'), stdout };
    }
    return { outcome: 'read', stdout };
  }

  async containsCommit(request: ContainsCommitRequest): Promise<ContainsCommitResult> {
    const runGh = this.runGh;
    if (runGh === undefined) {
      return { outcome: 'unavailable', reason: 'forge read is not configured' };
    }
    const repository = request.repository ?? { owner: this.owner, repo: this.repo };
    if (!isValidRepository(repository)) {
      return { outcome: 'unavailable', reason: 'forge repository is not configured or not valid' };
    }
    if (!HEX_40.test(request.ancestorSha) || !HEX_40.test(request.descendantSha)) {
      return { outcome: 'unavailable', reason: 'commit sha is not valid' };
    }
    // Equal shas are the same commit: the descendant contains the ancestor.
    if (request.ancestorSha === request.descendantSha) {
      return { outcome: 'answered', contains: true };
    }
    // Only the status is read: the full compare answer carries every file's
    // patch since the merge base, which can exceed the stdout cap on a busy
    // merge train and would leave the run parked for no reason.
    const args = [
      'api',
      `repos/${repository.owner}/${repository.repo}/compare/${request.ancestorSha}...${request.descendantSha}`,
      '--jq',
      '{status: .status}',
    ];
    const raced = await this.runGhWithinDeadline(args);
    if (raced.kind === 'timed-out') {
      return { outcome: 'unavailable', reason: 'gh api compare timed out' };
    }
    if (raced.kind === 'failed') {
      return { outcome: 'unavailable', reason: 'gh api compare could not complete' };
    }
    const gh = raced.gh;
    if (gh.exitCode !== 0) {
      return { outcome: 'unavailable', reason: `gh api compare failed (exit ${gh.exitCode})` };
    }
    if (Buffer.byteLength(gh.stdout, 'utf8') > READ_MAX_STDOUT_BYTES) {
      return { outcome: 'unavailable', reason: 'gh api compare output too large' };
    }
    return parseCompareStatus(gh.stdout);
  }

  private unavailableExit(gh: GhInvocationResult): ReadPullRequestResult {
    const text = `${gh.stderr}\n${gh.stdout}`.toLowerCase();
    if (
      text.includes('no pull requests found for branch') ||
      text.includes('could not resolve to a pullrequest')
    ) {
      return { outcome: 'not-found' };
    }
    return {
      outcome: 'unavailable',
      reason: `gh pr view failed (exit ${gh.exitCode})`,
    };
  }
}
