/**
 * Pure per-tenant fixed-window rate decider (FC-6.6). Pure domain code: no
 * Node, filesystem, subprocess, network or vendor imports; no clock and no
 * randomness. The caller supplies `nowIso` and the current window and count,
 * and journals the `auditRow` of a `rate-limited` refusal itself.
 *
 * Hostile-input rule: the whole input is read once through `snapshotPlainData`
 * (descriptor reads only, no getter or Proxy trap runs). Every failure is a
 * typed refusal; a refusal never carries a rejected input value.
 *
 * Cost bounds: the snapshot is bounded by fixed limits (depth 2, at most 8
 * keys, 16 nodes, strings of at most 4096 characters), so it is O(1); the key
 * checks run over at most 9 snapshot keys: O(1); timestamp checks and parsing
 * are over bounded strings: O(1); the window arithmetic is a fixed number of
 * operations: O(1).
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";

import { MAX_STRING_LENGTH, ORGANIZATION_ID_PATTERN, checkSnapshotKeys, compareZonedIsoInstants, isZonedIsoDateTime } from "./entities/record-guards.js";
import { FORBIDDEN_KEY_SET } from "./value-objects/Role.vo.js";

export const RATE_LIMIT_BUCKETS = ["api", "webhook"] as const;
export type RateLimitBucket = (typeof RATE_LIMIT_BUCKETS)[number];

export const MAX_RATE_LIMIT = 1_000_000;

export type RateLimitWindow = { readonly startIso: string; readonly lengthMs: number };

export type RateLimitAuditRow = {
  readonly organizationId: string;
  readonly bucket: RateLimitBucket;
  readonly atIso: string;
  readonly limit: number;
};

export type RateLimitRefusalReason =
  | "rate-limited"
  | "invalid-window"
  | "clock-before-window"
  | "invalid-input";

export type RateLimitDecision =
  | { readonly outcome: "allowed"; readonly count: number; readonly window: RateLimitWindow }
  | {
      readonly outcome: "refused";
      readonly reason: "rate-limited";
      readonly retryAfterMs: number;
      readonly auditRow: RateLimitAuditRow;
    }
  | { readonly outcome: "refused"; readonly reason: Exclude<RateLimitRefusalReason, "rate-limited"> };

const INPUT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "organizationId",
  "bucket",
  "window",
  "limit",
  "count",
  "nowIso",
]);
const WINDOW_ALLOWED_KEYS: ReadonlySet<string> = new Set(["startIso", "lengthMs"]);

/** The latest instant a four-digit-year ISO-8601 string can name. */
const MAX_ISO_INSTANT_MS = 253402300799999;

const INVALID_INPUT: RateLimitDecision = { outcome: "refused", reason: "invalid-input" };
const INVALID_WINDOW: RateLimitDecision = { outcome: "refused", reason: "invalid-window" };
const CLOCK_BEFORE: RateLimitDecision = { outcome: "refused", reason: "clock-before-window" };
const NO_DETECTOR: IsProxy = () => false;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inWindowPath(path: string | null): boolean {
  return path !== null && (path === "window" || path.startsWith("window."));
}

/** Validate the snapshotted window. Returns it, or null. O(1). */
function readWindow(raw: unknown): RateLimitWindow | null {
  if (!isPlainRecord(raw) || checkSnapshotKeys(raw, WINDOW_ALLOWED_KEYS) !== null) {
    return null;
  }
  if (!Object.hasOwn(raw, "startIso") || !Object.hasOwn(raw, "lengthMs")) {
    return null;
  }
  const { startIso, lengthMs } = raw;
  if (!isZonedIsoDateTime(startIso) || !Number.isFinite(Date.parse(startIso))) {
    return null;
  }
  if (typeof lengthMs !== "number" || !Number.isSafeInteger(lengthMs) || lengthMs <= 0) {
    return null;
  }
  return { startIso, lengthMs };
}

type ScalarFields = {
  readonly organizationId: string;
  readonly bucket: RateLimitBucket;
  readonly limit: number;
  readonly count: number;
  readonly nowIso: string;
};

/** Validate the five scalar root fields. Returns them, or null. O(1). */
function readScalars(root: Record<string, unknown>): ScalarFields | null {
  const { organizationId, bucket, limit, count, nowIso } = root;
  if (
    typeof organizationId !== "string" ||
    !ORGANIZATION_ID_PATTERN.test(organizationId) ||
    FORBIDDEN_KEY_SET.has(organizationId)
  ) {
    return null;
  }
  if (typeof bucket !== "string" || !(RATE_LIMIT_BUCKETS as readonly string[]).includes(bucket)) {
    return null;
  }
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0 || limit > MAX_RATE_LIMIT) {
    return null;
  }
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    return null;
  }
  if (!isZonedIsoDateTime(nowIso) || !Number.isFinite(Date.parse(nowIso))) {
    return null;
  }
  return { organizationId, bucket: bucket as RateLimitBucket, limit, count, nowIso };
}

/**
 * Decide one request against a fixed window. The window rolls over aligned to
 * `window.startIso` in whole `lengthMs` steps; a rolled-over window starts at
 * count 0. A request is allowed while the effective count is below `limit`,
 * otherwise refused with `rate-limited`, the milliseconds until the active
 * window ends, and an audit row the caller may journal. Never throws.
 * Cost bound: O(1), see the module header.
 */
export function decideRateLimit(input: unknown, isProxy?: IsProxy): RateLimitDecision {
  if (isProxy !== undefined && typeof isProxy !== "function") {
    return INVALID_INPUT;
  }
  const snapshot = snapshotPlainData(input, isProxy ?? NO_DETECTOR, {
    maxDepth: 2,
    maxKeys: 8,
    maxArrayLength: 8,
    maxNodes: 16,
    maxStringLength: MAX_STRING_LENGTH,
  });
  if (!snapshot.ok) {
    return inWindowPath(snapshot.path) ? INVALID_WINDOW : INVALID_INPUT;
  }
  const root = snapshot.value;
  if (!isPlainRecord(root) || checkSnapshotKeys(root, INPUT_ALLOWED_KEYS) !== null) {
    return INVALID_INPUT;
  }
  if (!Object.hasOwn(root, "window")) {
    return INVALID_WINDOW;
  }
  for (const key of ["organizationId", "bucket", "limit", "count", "nowIso"]) {
    if (!Object.hasOwn(root, key)) {
      return INVALID_INPUT;
    }
  }
  const window = readWindow(root.window);
  if (window === null) {
    return INVALID_WINDOW;
  }
  const fields = readScalars(root);
  if (fields === null) {
    return INVALID_INPUT;
  }
  const nowMs = Date.parse(fields.nowIso);
  const startMs = Date.parse(window.startIso);
  if (nowMs < startMs || compareZonedIsoInstants(fields.nowIso, window.startIso) < 0) {
    return CLOCK_BEFORE;
  }
  const elapsedWindows = Math.floor((nowMs - startMs) / window.lengthMs);
  const effectiveStartMs = startMs + elapsedWindows * window.lengthMs;
  if (!Number.isSafeInteger(effectiveStartMs) || effectiveStartMs > MAX_ISO_INSTANT_MS) {
    return INVALID_WINDOW;
  }
  const effectiveCount = elapsedWindows > 0 ? 0 : fields.count;
  if (effectiveCount >= fields.limit) {
    const retryAfterMs = Math.max(0, effectiveStartMs + window.lengthMs - nowMs);
    return {
      outcome: "refused",
      reason: "rate-limited",
      retryAfterMs,
      auditRow: {
        organizationId: fields.organizationId,
        bucket: fields.bucket,
        atIso: fields.nowIso,
        limit: fields.limit,
      },
    };
  }
  return {
    outcome: "allowed",
    count: effectiveCount + 1,
    window: { startIso: new Date(effectiveStartMs).toISOString(), lengthMs: window.lengthMs },
  };
}
