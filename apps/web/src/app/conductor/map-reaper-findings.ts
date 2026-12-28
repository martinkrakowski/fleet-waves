/**
 * Pure mapping from the `GET /v1/reaper/findings` wire envelope to the web
 * view's finding records. The envelope is untrusted and its shape is closed:
 * every object must carry exactly the expected keys with the right types and
 * values, and one bad finding refuses the whole envelope. The list is bounded
 * before any item is read, and every string is bounded by length or pattern.
 *
 * The summary travels in the same envelope and is read the same way: it has a
 * closed shape of counts, and an absent or malformed summary is `null` — it
 * never refuses the envelope and never becomes a zero count.
 */

const KINDS = [
  "orphan-session",
  "dead-attempt",
  "driverless-run",
  "leaked-slot",
  "stale-stop",
  "orphan-worktree",
  "stale-attention",
  "merged-worktree",
  "disk-pressure",
] as const;

const ACTIONS = ["report", "repair", "wait"] as const;

const STORE_REASONS = [
  "unreadable",
  "unknown-version",
  "malformed",
  "oversized",
  "unsafe-subject",
] as const;

export type ReaperFindingKindView = (typeof KINDS)[number];
export type ReaperFindingActionView = (typeof ACTIONS)[number];
export type ReaperStoreReason = (typeof STORE_REASONS)[number];

export interface ReaperFindingRecord {
  readonly findingId: string;
  readonly kind: ReaperFindingKindView;
  readonly subject: string;
  readonly action: ReaperFindingActionView;
  readonly state: "open";
  readonly sightings: number;
  readonly firstSightingIso: string | null;
  readonly lastSightingIso: string | null;
  readonly revision: number;
}

/** The counts of the open findings and of the removals of the last 24 hours. */
export interface ReaperSummaryView {
  readonly openMergedWorktreeCount: number;
  readonly openDiskPressureCount: number;
  readonly removed24h: {
    readonly count: number;
    readonly unresolvedCount: number;
  };
}

export type ReaperFindingsView =
  | {
      readonly store: "readable";
      readonly findings: readonly ReaperFindingRecord[];
      readonly total: number;
      readonly truncated: boolean;
      readonly summary: ReaperSummaryView | null;
    }
  | {
      readonly store: "unreadable";
      readonly findings: readonly [];
      readonly total: 0;
      readonly truncated: false;
      readonly reason: ReaperStoreReason;
      readonly summary: null;
    };

const MAX_FINDINGS = 200;
const MAX_ISO_LENGTH = 40;
const MAX_OPERATION_ID_LENGTH = 128;
const FINDING_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SUBJECT_PATTERN = /^[!-.0-?A-~]{1,128}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const ENVELOPE_KEYS = ["operationId", "code", "result"];
const RESULT_KEYS = ["outcome", "store", "findings", "total", "truncated"];
const UNREADABLE_KEYS = [...RESULT_KEYS, "reason"];
const SUMMARY_KEY = "summary";
const SUMMARY_COUNT_KEYS = [
  "openMergedWorktreeCount",
  "openDiskPressureCount",
  "removed24h",
];
const REMOVED_COUNT_KEYS = ["count", "unresolvedCount"];
const FINDING_KEYS = [
  "findingId",
  "kind",
  "subject",
  "action",
  "state",
  "sightings",
  "firstSightingIso",
  "lastSightingIso",
  "revision",
];

/** A non-array object whose own keys are exactly `keys`. */
function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** A result record with exactly `keys`, plus the one optional summary key. */
function resultRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  return exactRecord(value, keys) ?? exactRecord(value, [...keys, SUMMARY_KEY]);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return (allowed as readonly unknown[]).includes(value);
}

function isMatch(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOperationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_OPERATION_ID_LENGTH
  );
}

function isSighting(value: unknown): value is string | null {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "string" &&
    value.length <= MAX_ISO_LENGTH &&
    ISO_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function parseFinding(value: unknown): ReaperFindingRecord | null {
  const record = exactRecord(value, FINDING_KEYS);
  if (record === null) {
    return null;
  }
  const { findingId, kind, subject, action, state } = record;
  const { sightings, firstSightingIso, lastSightingIso, revision } = record;
  if (!isMatch(findingId, FINDING_ID_PATTERN) || !isMatch(subject, SUBJECT_PATTERN)) {
    return null;
  }
  if (!isOneOf(kind, KINDS) || !isOneOf(action, ACTIONS) || state !== "open") {
    return null;
  }
  if (!isCount(sightings) || !isCount(revision)) {
    return null;
  }
  if (!isSighting(firstSightingIso) || !isSighting(lastSightingIso)) {
    return null;
  }
  return {
    findingId,
    kind,
    subject,
    action,
    state,
    sightings,
    firstSightingIso,
    lastSightingIso,
    revision,
  };
}

function parseFindings(value: unknown): ReaperFindingRecord[] | null {
  if (!Array.isArray(value) || value.length > MAX_FINDINGS) {
    return null;
  }
  const findings: ReaperFindingRecord[] = [];
  for (const item of value) {
    const finding = parseFinding(item);
    if (finding === null) {
      return null;
    }
    findings.push(finding);
  }
  return findings;
}

/**
 * The summary of the open findings and of the removals of the last 24 hours.
 * Its shape is closed and every count is a non-negative safe integer; an
 * absent or malformed summary is `null`, never a zero count.
 */
function parseSummary(value: unknown): ReaperSummaryView | null {
  const record = exactRecord(value, SUMMARY_COUNT_KEYS);
  if (record === null) {
    return null;
  }
  const { openMergedWorktreeCount, openDiskPressureCount, removed24h } = record;
  if (!isCount(openMergedWorktreeCount) || !isCount(openDiskPressureCount)) {
    return null;
  }
  const removed = exactRecord(removed24h, REMOVED_COUNT_KEYS);
  if (
    removed === null ||
    !isCount(removed.count) ||
    !isCount(removed.unresolvedCount)
  ) {
    return null;
  }
  return {
    openMergedWorktreeCount,
    openDiskPressureCount,
    removed24h: { count: removed.count, unresolvedCount: removed.unresolvedCount },
  };
}

/** An unreadable store lists nothing and says why; it is never an empty list. */
function parseUnreadable(value: unknown): ReaperFindingsView | null {
  const result = resultRecord(value, UNREADABLE_KEYS);
  if (result === null || result.outcome !== "listed" || result.store !== "unreadable") {
    return null;
  }
  const { findings, total, truncated, reason } = result;
  if (!Array.isArray(findings) || findings.length !== 0) {
    return null;
  }
  if (total !== 0 || truncated !== false || !isOneOf(reason, STORE_REASONS)) {
    return null;
  }
  return { store: "unreadable", findings: [], total, truncated, reason, summary: null };
}

function parseReadable(value: unknown): ReaperFindingsView | null {
  const result = resultRecord(value, RESULT_KEYS);
  if (result === null || result.outcome !== "listed" || result.store !== "readable") {
    return null;
  }
  const findings = parseFindings(result.findings);
  const { total, truncated } = result;
  if (findings === null || !isCount(total) || total < findings.length) {
    return null;
  }
  if (truncated !== total > findings.length) {
    return null;
  }
  return {
    store: "readable",
    findings,
    total,
    truncated: total > findings.length,
    summary: parseSummary(result.summary),
  };
}

export function parseReaperFindingsEnvelope(value: unknown): ReaperFindingsView | null {
  const envelope = exactRecord(value, ENVELOPE_KEYS);
  if (envelope === null || envelope.code !== "OK" || !isOperationId(envelope.operationId)) {
    return null;
  }
  return parseReadable(envelope.result) ?? parseUnreadable(envelope.result);
}
