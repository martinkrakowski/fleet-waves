/**
 * SpendLedgerRow (CL1): the pure row format of the monthly-capped spend
 * ledger — one row per attempt's measured model usage, keyed by provider and
 * UTC month. The ledger is the single source of truth for spend and the only
 * input to a provider cap; the lane usage log stays telemetry and is never an
 * input to a cap. A row is ids, codes, counts and numbers only — never a
 * worktree path, a host, a session id, a token or prompt text. Every string
 * field is scanned against the shared secret-shape registry and refused on
 * control characters; every reader refuses instead of throwing.
 *
 * `plan-estimate` cost is never folded into spend: only `metered` rows count
 * toward `spentUsd`, and only `summariseSpendMonth` decides a cap, never a
 * row.
 */

import { billingOf, containsSecretShape, snapshotPlainData, type IsProxy, type SeatBilling } from '@fleet/shared';

import type { AttemptRecord, AttemptUsageRecord, RunnerKind } from './execution-records.js';
import { LANE_USAGE_LOG_COST_BASES, type LaneUsageLogCostBasis } from './lane-usage-log.js';
import {
  isCalendarDateTime,
  readBoundedDenseArray,
  readExactPlainRecord,
  snapshotPlainDataRecord,
} from './plain-record-reads.js';
import { isTelemetryModelId } from './run-telemetry-attributes.js';
import { SEAT_PLAN_ROLES, type SeatPlanRole } from './value-objects/SeatPlan.vo.js';

/** The store's row budget: 20 000 rows, one month at a time. */
export const SPEND_LEDGER_MAX_ROWS = 20_000;

/** The summary's provider and seat bucket bounds. */
export const SPEND_LEDGER_MAX_PROVIDERS = 64;
export const SPEND_LEDGER_MAX_SEATS = 256;

/** Every row key, in the canonical order the store serializes. */
export const SPEND_LEDGER_ROW_KEYS = [
  'attemptId', 'workOrderId', 'runId', 'seatId', 'seatRole', 'provider', 'model',
  'month', 'tokensInput', 'tokensOutput', 'tokensReasoning', 'tokensCacheRead',
  'tokensCacheWrite', 'costUsd', 'costBasis', 'recordedAtIso',
] as const;

export interface SpendLedgerRow {
  readonly attemptId: string;
  readonly workOrderId: string;
  readonly runId: string | null;
  readonly seatId: string | null;
  readonly seatRole: SeatPlanRole | null;
  readonly provider: string;
  readonly model: string;
  /** The UTC month the spend is booked to: `YYYY-MM`, the month of `recordedAtIso`. */
  readonly month: string;
  readonly tokensInput: number | null;
  readonly tokensOutput: number | null;
  readonly tokensReasoning: number | null;
  readonly tokensCacheRead: number | null;
  readonly tokensCacheWrite: number | null;
  readonly costUsd: number | null;
  readonly costBasis: LaneUsageLogCostBasis;
  readonly recordedAtIso: string;
}

/**
 * True when the value must be refused as a Proxy: the injected detector says so, throws, or is
 * not a function at all (a missing detector fails closed). The detector is a REQUIRED parameter of
 * every reader here, never defaulted: in production it is the runtime's `types.isProxy`, passed in
 * by infrastructure so this module imports no runtime-specific specifier. It runs BEFORE any
 * reflection, so no Proxy trap runs on a detected value.
 */
function refusedAsProxy(value: unknown, isProxy: IsProxy): boolean {
  try {
    return typeof isProxy !== 'function' || isProxy(value) !== false;
  } catch {
    return true;
  }
}

/** The canonical instant shape every timestamp field must carry. */
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A UTC month key: `YYYY-MM`, month `01`..`12`. */
const MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/**
 * Identifier fields (attempt, work order and run ids, the seat id, the
 * provider of a budget) are strict identifiers, never free text: no
 * whitespace, a closed character set, anchored, at most 128 characters.
 */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER_PATTERN.test(value) && !containsSecretShape(value);
}

function isOptionalIdentifier(value: unknown): value is string | null {
  return value === null || isIdentifier(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalNonNegativeNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeNumber(value);
}

function isCanonicalIso(value: unknown): value is string {
  return typeof value === 'string' && ISO_PATTERN.test(value) && isCalendarDateTime(value);
}

function isEnum<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** True when the value is a `YYYY-MM` string with month `01`..`12`. */
function isValidMonth(value: unknown): value is string {
  return typeof value === 'string' && MONTH_PATTERN.test(value);
}

/**
 * The UTC `YYYY-MM` month of a canonical UTC ISO instant, or `null` for
 * anything else — a non-string, a non-canonical shape, an impossible calendar
 * date. Never throws. `2026-11-30T23:59:59.999Z` is `"2026-11"` and
 * `2026-12-01T00:00:00.000Z` is `"2026-12"`: the month splits at the UTC
 * boundary, never at the host's local zone.
 */
export function monthKeyOf(iso: unknown): string | null {
  try {
    if (!isCanonicalIso(iso)) {
      return null;
    }
    return (iso as string).slice(0, 7);
  } catch {
    return null;
  }
}

/**
 * The provider of a valid model id: the segment before the first `/`
 * (`"openrouter/z-ai/glm-5.3-flash"` -> `"openrouter"`). `"unknown"` for any
 * model with no `/`, an empty leading segment, a non-string, an over-long
 * string, control characters or a secret shape — a model id that fails
 * `isTelemetryModelId`. Never throws.
 */
export function providerOfModel(model: unknown): string {
  try {
    if (!isTelemetryModelId(model)) {
      return 'unknown';
    }
    const text = model as string;
    const slash = text.indexOf('/');
    if (slash <= 0) {
      return 'unknown';
    }
    return text.slice(0, slash);
  } catch {
    return 'unknown';
  }
}

/** The cost basis a billing and a cost imply (the lane usage log's rule). */
function costBasisOf(billing: SeatBilling, costUsd: number | null): LaneUsageLogCostBasis {
  if (costUsd === null) {
    return 'unknown';
  }
  if (billing === 'metered') {
    return 'metered';
  }
  return billing === 'plan' ? 'plan-estimate' : 'unknown';
}

/**
 * The row a stored line holds: a detected Proxy is refused first, then the row is read through
 * `readExactPlainRecord`, so no getter ever runs and a missing or extra key refuses. `{ ok: false,
 * reason: 'invalid-row' }` on anything that is not exactly a row — a
 * non-object, an array, a hostile object, a secret-shaped or
 * control-character string, an over-long identifier, a negative or
 * non-finite measurement, a month of `00` or `13`, or a `month` that is not
 * the month of `recordedAtIso`. Never throws.
 */
export type SpendLedgerRowResult =
  | { readonly ok: true; readonly row: SpendLedgerRow }
  | { readonly ok: false; readonly reason: 'invalid-row' };

export function readSpendLedgerRow(value: unknown, isProxy: IsProxy): SpendLedgerRowResult {
  try {
    if (refusedAsProxy(value, isProxy)) {
      return { ok: false, reason: 'invalid-row' };
    }
    const record = readExactPlainRecord(value, SPEND_LEDGER_ROW_KEYS);
    if (record === null) {
      return { ok: false, reason: 'invalid-row' };
    }
    const {
      attemptId, workOrderId, runId, seatId, seatRole, provider, model,
      month, tokensInput, tokensOutput, tokensReasoning, tokensCacheRead,
      tokensCacheWrite, costUsd, costBasis, recordedAtIso,
    } = record;
    if (!isIdentifier(attemptId) || !isIdentifier(workOrderId) || !isOptionalIdentifier(runId)) {
      return { ok: false, reason: 'invalid-row' };
    }
    if (!isOptionalIdentifier(seatId) || !isIdentifier(provider) || !isTelemetryModelId(model)) {
      return { ok: false, reason: 'invalid-row' };
    }
    // A row books to the provider its model names: a mismatch would attribute the spend to
    // another provider's budget, so it is refused rather than trusted.
    if (provider !== providerOfModel(model)) {
      return { ok: false, reason: 'invalid-row' };
    }
    if (!isValidMonth(month) || !isCanonicalIso(recordedAtIso) || monthKeyOf(recordedAtIso) !== month) {
      return { ok: false, reason: 'invalid-row' };
    }
    if (seatRole !== null && !isEnum(seatRole, SEAT_PLAN_ROLES)) {
      return { ok: false, reason: 'invalid-row' };
    }
    if (!isEnum(costBasis, LANE_USAGE_LOG_COST_BASES)) {
      return { ok: false, reason: 'invalid-row' };
    }
    for (const numberValue of [
      tokensInput, tokensOutput, tokensReasoning, tokensCacheRead, tokensCacheWrite, costUsd,
    ]) {
      if (!isOptionalNonNegativeNumber(numberValue)) {
        return { ok: false, reason: 'invalid-row' };
      }
    }
    return {
      ok: true,
      row: {
        attemptId,
        workOrderId,
        runId,
        seatId,
        seatRole: seatRole as SeatPlanRole | null,
        provider,
        model: model as string,
        month: month as string,
        tokensInput: tokensInput as number | null,
        tokensOutput: tokensOutput as number | null,
        tokensReasoning: tokensReasoning as number | null,
        tokensCacheRead: tokensCacheRead as number | null,
        tokensCacheWrite: tokensCacheWrite as number | null,
        costUsd: costUsd as number | null,
        costBasis: costBasis as LaneUsageLogCostBasis,
        recordedAtIso,
      },
    };
  } catch {
    return { ok: false, reason: 'invalid-row' };
  }
}

/** A nested optional record: `null` when absent, its plain-data snapshot, or `'hostile'`. */
function optionalSnapshot(value: unknown, isProxy: IsProxy): Record<string, unknown> | null | 'hostile' {
  if (value === undefined || value === null) {
    return null;
  }
  return proxyFreeSnapshot(value, isProxy) ?? 'hostile';
}

/** The plain-data snapshot of a value the detector does not flag as a Proxy; null otherwise. */
function proxyFreeSnapshot(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  return refusedAsProxy(value, isProxy) ? null : snapshotPlainDataRecord(value);
}

/**
 * The spend row for a collected attempt: built from the same attempt facts
 * `buildLaneUsageLogRow` reads — the attempt and work-order ids, the run id,
 * the seat selection's seat id and role, the billing of the runner kind (else
 * the seat's tool), and the usage record's measurements. `null` when the
 * attempt is invalid or hostile, `nowIso` is not a canonical instant, or the
 * usage record is missing or carries no valid model. Hostile measurements
 * inside `usage` are redacted to `null` rather than carried. Pure: never
 * throws.
 */
export function buildSpendLedgerRow(input: {
  attempt: AttemptRecord;
  runId?: string | null;
  nowIso: string;
  isProxy: IsProxy;
}): SpendLedgerRow | null {
  try {
    if (typeof input !== 'object' || input === null || !isCanonicalIso(input.nowIso)) {
      return null;
    }
    const isProxy = input.isProxy;
    // Every record read here goes through `snapshotPlainDataRecord`: a getter, a Proxy that
    // throws or a non-plain object is refused without running an accessor.
    const attempt = proxyFreeSnapshot(input.attempt, isProxy);
    if (attempt === null) {
      return null;
    }
    const { id, workOrderId } = attempt;
    if (!isIdentifier(id) || !isIdentifier(workOrderId)) {
      return null;
    }
    const runIdField = input.runId === undefined ? null : input.runId;
    if (runIdField !== null && !isIdentifier(runIdField)) {
      return null;
    }
    const seatSelectionRecord = optionalSnapshot(attempt.seatSelection, isProxy);
    if (seatSelectionRecord === 'hostile') {
      return null;
    }
    const seatId = isOptionalIdentifier(seatSelectionRecord?.seatId)
      ? (seatSelectionRecord?.seatId as string | null)
      : null;
    const seatRole = isEnum(seatSelectionRecord?.role, SEAT_PLAN_ROLES)
      ? (seatSelectionRecord?.role as SeatPlanRole)
      : null;
    const runnerRecord = optionalSnapshot(attempt.runner, isProxy);
    if (runnerRecord === 'hostile') {
      return null;
    }
    const runnerKind = isEnum(runnerRecord?.kind, ['opencode', 'agy'] as const)
      ? (runnerRecord?.kind as RunnerKind)
      : null;
    const billing = billingOf(runnerKind ?? seatSelectionRecord?.tool);

    const usage = proxyFreeSnapshot(attempt.usage, isProxy) as Partial<AttemptUsageRecord> | null;
    if (usage === null) {
      return null;
    }
    const model = typeof usage.model === 'string' && isTelemetryModelId(usage.model) ? usage.model : null;
    if (model === null) {
      return null;
    }
    const costUsd = isOptionalNonNegativeNumber(usage.costUsd) ? usage.costUsd : null;
    const month = monthKeyOf(input.nowIso);
    if (month === null) {
      return null;
    }
    return {
      attemptId: id,
      workOrderId,
      runId: runIdField,
      seatId,
      seatRole,
      provider: providerOfModel(model),
      model,
      month,
      tokensInput: isOptionalNonNegativeNumber(usage.tokensInput) ? usage.tokensInput : null,
      tokensOutput: isOptionalNonNegativeNumber(usage.tokensOutput) ? usage.tokensOutput : null,
      tokensReasoning: isOptionalNonNegativeNumber(usage.tokensReasoning) ? usage.tokensReasoning : null,
      tokensCacheRead: isOptionalNonNegativeNumber(usage.tokensCacheRead) ? usage.tokensCacheRead : null,
      tokensCacheWrite: isOptionalNonNegativeNumber(usage.tokensCacheWrite) ? usage.tokensCacheWrite : null,
      costUsd,
      costBasis: costBasisOf(billing, costUsd),
      recordedAtIso: input.nowIso,
    };
  } catch {
    return null;
  }
}

/**
 * The spend row for one `api` review call: the review's own attempt and
 * work-order ids, the seat and model it ran on, and the provider's token usage.
 * The input is snapshotted ONCE through `snapshotPlainData`; no raw property is
 * read afterwards. `seatRole` is `review`. The token counts are `null` when the
 * provider did not report them, never `0`; a non-number count is `null`, while a
 * negative count refuses the row. Cost is recorded only for `metered` billing
 * (the runner kind rule of `billingOf`, so `api` is `unknown` and never priced).
 * `null` for any invalid, hostile or refused input. Pure: never throws.
 */
export function buildReviewSpendLedgerRow(input: unknown, isProxy: IsProxy): SpendLedgerRow | null {
  try {
    const snapshot = snapshotPlainData(input, isProxy);
    if (!snapshot.ok) {
      return null;
    }
    const record = snapshot.value;
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      return null;
    }
    const fields = record as Record<string, unknown>;
    const attemptId = fields.attemptId;
    const workOrderId = fields.workOrderId;
    const runId = fields.runId === undefined ? null : fields.runId;
    const seatId = fields.seatId === undefined ? null : fields.seatId;
    const model = fields.model;
    const nowIso = fields.nowIso;
    if (!isIdentifier(attemptId) || !isIdentifier(workOrderId) || !isOptionalIdentifier(runId)) {
      return null;
    }
    if (!isOptionalIdentifier(seatId) || typeof model !== 'string' || !isTelemetryModelId(model)) {
      return null;
    }
    if (!isCanonicalIso(nowIso)) {
      return null;
    }
    const month = monthKeyOf(nowIso);
    if (month === null) {
      return null;
    }
    const tokensInput = reviewTokenCount(fields.tokensInput);
    const tokensOutput = reviewTokenCount(fields.tokensOutput);
    if (tokensInput === 'invalid' || tokensOutput === 'invalid') {
      return null;
    }
    const billing = billingOf(fields.tool);
    const costUsd = billing === 'metered' && isNonNegativeNumber(fields.costUsd) ? fields.costUsd : null;
    return {
      attemptId,
      workOrderId,
      runId,
      seatId,
      seatRole: 'review',
      provider: providerOfModel(model),
      model,
      month,
      tokensInput,
      tokensOutput,
      tokensReasoning: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd,
      costBasis: costBasisOf(billing, costUsd),
      recordedAtIso: nowIso,
    };
  } catch {
    return null;
  }
}

/** A review token count: a number kept, a non-number `null`, a negative or non-finite number `'invalid'`. */
function reviewTokenCount(value: unknown): number | null | 'invalid' {
  if (typeof value !== 'number') {
    return null;
  }
  return isNonNegativeNumber(value) ? value : 'invalid';
}

/** The attempt id bound a review-scoped ledger row never exceeds: the ledger identifier's own bound. */
export const REVIEW_SPEND_ATTEMPT_ID_MAX_LENGTH = 128;

/** The nonce's and the per-call token's character budget inside the review attempt id. */
const REVIEW_NONCE_MAX_LENGTH = 32;
const REVIEW_CALL_TOKEN_MAX_LENGTH = 32;

/** The base used when an attempt id cannot start a ledger identifier at all. */
const REVIEW_ATTEMPT_ID_FALLBACK_BASE = 'review';

/** Only these characters may survive into a ledger identifier; everything else is dropped. */
const NON_IDENTIFIER_CHARACTERS = /[^A-Za-z0-9._:-]/g;

/**
 * The review-scoped ledger attempt id for one `api` review call. The ledger
 * deduplicates rows by `attemptId`, so the id carries two guarantees:
 *
 * - It always keeps a `:review:` suffix, so it is never equal to the
 *   implementer's attempt id: an attempt id at the 128-character identifier
 *   bound is truncated from the HEAD to make room for the suffix, so
 *   truncation can never erase the review scope and make the review's row
 *   deduplicate into the implementer's row.
 * - It is unique per call. The api transport's default nonce is derived from
 *   the candidate head, so repeated reviews of the same attempt and head
 *   repeat the nonce and would deduplicate; the caller passes a fresh
 *   per-call token (new entropy per transport invocation) and every call's
 *   id differs.
 *
 * The nonce and the token are reduced to the ledger identifier's character
 * set and to their character budgets, so the result always passes the
 * ledger's identifier rule. `null` when no usable call token remains — the
 * token is the per-call guarantee, and an id without one must not be
 * recorded. Pure: never throws.
 */
export function buildReviewSpendAttemptId(
  attemptId: unknown,
  nonce: unknown,
  callToken: unknown,
): string | null {
  try {
    if (typeof attemptId !== 'string' || typeof nonce !== 'string' || typeof callToken !== 'string') {
      return null;
    }
    const safeNonce = nonce.replace(NON_IDENTIFIER_CHARACTERS, '').slice(0, REVIEW_NONCE_MAX_LENGTH);
    const safeToken = callToken
      .replace(NON_IDENTIFIER_CHARACTERS, '')
      .slice(0, REVIEW_CALL_TOKEN_MAX_LENGTH);
    if (safeToken === '') {
      return null;
    }
    const tail = `:review:${safeNonce}:${safeToken}`;
    const head = attemptId.slice(0, REVIEW_SPEND_ATTEMPT_ID_MAX_LENGTH - tail.length);
    // A ledger identifier must start alphanumeric; an attempt id that is
    // empty or begins otherwise cannot start one, so the row keeps a fixed
    // review base and stays recordable and review-scoped.
    const base = /^[A-Za-z0-9]/.test(head) ? head : REVIEW_ATTEMPT_ID_FALLBACK_BASE;
    return `${base}${tail}`;
  } catch {
    return null;
  }
}

/** Per-provider token totals; `null` when no month row carries the field. */
export interface SpendMonthTokens {
  readonly input: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

/** One provider's aggregated month spend. */
export interface ProviderSpendEntry {
  readonly provider: string;
  readonly rowCount: number;
  readonly tokens: SpendMonthTokens;
  /**
   * Sum of `costUsd` over the provider's `metered` rows only; `null` when no
   * metered row is in the month. `plan-estimate` rows never contribute.
   */
  readonly spentUsd: number | null;
  /** Sum of `costUsd` over the provider's `plan-estimate` rows; never spend. */
  readonly planEstimateUsd: number | null;
}

/** One `(provider, seatId)` pair's aggregated month spend. */
export interface SeatSpendEntry {
  readonly provider: string;
  readonly seatId: string;
  readonly rowCount: number;
  readonly tokens: SpendMonthTokens;
  readonly spentUsd: number | null;
}

/** One month's aggregated spend across providers and seats. */
export interface SpendMonthSummary {
  readonly month: string;
  readonly rowCount: number;
  readonly providers: readonly ProviderSpendEntry[];
  readonly seats: readonly SeatSpendEntry[];
  /** True when more than `SPEND_LEDGER_MAX_PROVIDERS` providers were folded into `"other"`. */
  readonly providersTruncated: boolean;
  /** True when more than `SPEND_LEDGER_MAX_SEATS` seats were folded into `"other"`. */
  readonly seatsTruncated: boolean;
  /** Rows with `costUsd === null` or `costBasis === 'unknown'`; never spend. */
  readonly unknownCostRows: number;
}

export type SpendMonthSummaryFailureReason = 'invalid-month' | 'invalid-rows-array' | 'invalid-row';

export type SpendMonthSummaryResult =
  | { readonly ok: true; readonly summary: SpendMonthSummary }
  | { readonly ok: false; readonly reason: SpendMonthSummaryFailureReason };

/** One summable field's accumulator for a provider or seat group. */
interface SumAccumulator {
  seen: boolean;
  value: number;
  overflow: boolean;
}

function newAccumulator(): SumAccumulator {
  return { seen: false, value: 0, overflow: false };
}

/**
 * Checked accumulation: the sum is refused, not rounded, when the midpoint
 * leaves the finite range. `null` means "refuse", never a partial sum.
 */
function accumulate(acc: SumAccumulator, value: number | null): void {
  if (value === null) {
    return;
  }
  if (!isNonNegativeNumber(value)) {
    acc.overflow = true;
    return;
  }
  const next = acc.value + value;
  if (!Number.isFinite(next)) {
    acc.overflow = true;
    return;
  }
  acc.seen = true;
  acc.value = next;
}

function finish(acc: SumAccumulator): number | null {
  return acc.seen ? acc.value : null;
}

/** A provider's (or seat's) mutable working state, keyed in a `Map`. */
interface SpendGroup {
  provider: string;
  seatId: string | null;
  rowCount: number;
  tokensInput: SumAccumulator;
  tokensOutput: SumAccumulator;
  tokensReasoning: SumAccumulator;
  tokensCacheRead: SumAccumulator;
  tokensCacheWrite: SumAccumulator;
  spentUsd: SumAccumulator;
  planEstimateUsd: SumAccumulator;
}

function newSpendGroup(provider: string, seatId: string | null): SpendGroup {
  return {
    provider,
    seatId,
    rowCount: 0,
    tokensInput: newAccumulator(),
    tokensOutput: newAccumulator(),
    tokensReasoning: newAccumulator(),
    tokensCacheRead: newAccumulator(),
    tokensCacheWrite: newAccumulator(),
    spentUsd: newAccumulator(),
    planEstimateUsd: newAccumulator(),
  };
}

function finishGroup(group: SpendGroup): ProviderSpendEntry {
  return {
    provider: group.provider,
    rowCount: group.rowCount,
    tokens: {
      input: finish(group.tokensInput),
      output: finish(group.tokensOutput),
      reasoning: finish(group.tokensReasoning),
      cacheRead: finish(group.tokensCacheRead),
      cacheWrite: finish(group.tokensCacheWrite),
    },
    spentUsd: finish(group.spentUsd),
    planEstimateUsd: finish(group.planEstimateUsd),
  };
}

function finishSeatGroup(group: SpendGroup): SeatSpendEntry {
  return {
    provider: group.provider,
    seatId: group.seatId as string,
    rowCount: group.rowCount,
    tokens: {
      input: finish(group.tokensInput),
      output: finish(group.tokensOutput),
      reasoning: finish(group.tokensReasoning),
      cacheRead: finish(group.tokensCacheRead),
      cacheWrite: finish(group.tokensCacheWrite),
    },
    spentUsd: finish(group.spentUsd),
  };
}

/** Adds `from`'s total into `into` (overflow carries over). */
function mergeAccumulator(into: SumAccumulator, from: SumAccumulator): void {
  if (from.overflow) {
    into.overflow = true;
  }
  if (from.seen) {
    accumulate(into, from.value);
  }
}

/**
 * Folds the groups beyond `max` entries into a single `other` group, in place; returns whether
 * anything was folded. The kept groups are the first `max - 1` by key order.
 */
function foldGroups(
  groups: Map<string, SpendGroup>,
  max: number,
  otherProvider: string,
  otherSeatId: string | null,
): boolean {
  if (groups.size <= max) {
    return false;
  }
  const keys = [...groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const other = newSpendGroup(otherProvider, otherSeatId);
  for (const key of keys.slice(max - 1)) {
    const group = groups.get(key) as SpendGroup;
    groups.delete(key);
    other.rowCount += group.rowCount;
    mergeAccumulator(other.tokensInput, group.tokensInput);
    mergeAccumulator(other.tokensOutput, group.tokensOutput);
    mergeAccumulator(other.tokensReasoning, group.tokensReasoning);
    mergeAccumulator(other.tokensCacheRead, group.tokensCacheRead);
    mergeAccumulator(other.tokensCacheWrite, group.tokensCacheWrite);
    mergeAccumulator(other.spentUsd, group.spentUsd);
    mergeAccumulator(other.planEstimateUsd, group.planEstimateUsd);
  }
  groups.set('\u0000other', other);
  return true;
}

/**
 * Group one month's `SpendLedgerRow` values into per-provider and
 * per-`(provider, seatId)` totals. Pure: no wall clock, no randomness, no
 * I/O, no `console.*`; the input array and its rows are neither mutated nor
 * retained.
 *
 * Cost bound: one `O(n)` pass over `rows` validates and accumulates (`n` is
 * bounded by `SPEND_LEDGER_MAX_ROWS = 20_000`, enforced in `O(1)` by
 * `readBoundedDenseArray` before any element is read), `O(providers + seats)`
 * memory for the groups. Every failure returns a typed result; the function
 * never throws and never returns a partial sum.
 */
export function summariseSpendMonth(
  rows: readonly unknown[],
  month: string,
  isProxy: IsProxy,
): SpendMonthSummaryResult {
  try {
    if (!isValidMonth(month)) {
      return { ok: false, reason: 'invalid-month' };
    }
    if (refusedAsProxy(rows, isProxy)) {
      return { ok: false, reason: 'invalid-rows-array' };
    }
    const dense = readBoundedDenseArray(rows, SPEND_LEDGER_MAX_ROWS);
    if (dense === null) {
      return { ok: false, reason: 'invalid-rows-array' };
    }
    const providers = new Map<string, SpendGroup>();
    const seats = new Map<string, SpendGroup>();
    let rowCount = 0;
    let unknownCostRows = 0;
    for (const item of dense.array) {
      const read = readSpendLedgerRow(item, isProxy);
      if (!read.ok) {
        return { ok: false, reason: 'invalid-row' };
      }
      const row = read.row;
      if (row.month !== month) {
        continue;
      }
      rowCount += 1;
      let group = providers.get(row.provider);
      if (group === undefined) {
        group = newSpendGroup(row.provider, null);
        providers.set(row.provider, group);
      }
      group.rowCount += 1;
      accumulate(group.tokensInput, row.tokensInput);
      accumulate(group.tokensOutput, row.tokensOutput);
      accumulate(group.tokensReasoning, row.tokensReasoning);
      accumulate(group.tokensCacheRead, row.tokensCacheRead);
      accumulate(group.tokensCacheWrite, row.tokensCacheWrite);
      if (row.costBasis === 'metered') {
        accumulate(group.spentUsd, row.costUsd);
      } else if (row.costBasis === 'plan-estimate') {
        accumulate(group.planEstimateUsd, row.costUsd);
      }
      if (row.costUsd === null || row.costBasis === 'unknown') {
        unknownCostRows += 1;
      }

      if (row.seatId !== null) {
        const seatKey = `${row.provider}\u0000${row.seatId}`;
        let seatGroup = seats.get(seatKey);
        if (seatGroup === undefined) {
          seatGroup = newSpendGroup(row.provider, row.seatId);
          seats.set(seatKey, seatGroup);
        }
        seatGroup.rowCount += 1;
        accumulate(seatGroup.tokensInput, row.tokensInput);
        accumulate(seatGroup.tokensOutput, row.tokensOutput);
        accumulate(seatGroup.tokensReasoning, row.tokensReasoning);
        accumulate(seatGroup.tokensCacheRead, row.tokensCacheRead);
        accumulate(seatGroup.tokensCacheWrite, row.tokensCacheWrite);
        if (row.costBasis === 'metered') {
          accumulate(seatGroup.spentUsd, row.costUsd);
        }
      }
    }
    // Bound the summary: past the cap, the groups that sort last by name fold into one `"other"`
    // bucket, which itself counts toward the cap (so at most MAX entries, never MAX + 1). Folding
    // after the pass, in name order, keeps the result independent of row order.
    const providersTruncated = foldGroups(providers, SPEND_LEDGER_MAX_PROVIDERS, 'other', null);
    const seatsTruncated = foldGroups(seats, SPEND_LEDGER_MAX_SEATS, 'other', 'other');
    for (const group of [...providers.values(), ...seats.values()]) {
      if (
        group.tokensInput.overflow || group.tokensOutput.overflow ||
        group.tokensReasoning.overflow || group.tokensCacheRead.overflow ||
        group.tokensCacheWrite.overflow || group.spentUsd.overflow ||
        group.planEstimateUsd.overflow
      ) {
        return { ok: false, reason: 'invalid-row' };
      }
    }
    const providerEntries = [...providers.values()]
      .map(finishGroup)
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));
    const seatEntries = [...seats.values()]
      .map(finishSeatGroup)
      .sort((a, b) => {
        if (a.provider !== b.provider) {
          return a.provider < b.provider ? -1 : 1;
        }
        return a.seatId < b.seatId ? -1 : a.seatId > b.seatId ? 1 : 0;
      });
    return {
      ok: true,
      summary: {
        month,
        rowCount,
        providers: providerEntries,
        seats: seatEntries,
        providersTruncated,
        seatsTruncated,
        unknownCostRows,
      },
    };
  } catch {
    return { ok: false, reason: 'invalid-rows-array' };
  }
}

/** A provider's monthly cap, read from an operator-declared budget record. */
export interface ProviderBudget {
  readonly provider: string;
  readonly monthlyUsd: number;
}

export type ProviderBudgetResult =
  | { readonly ok: true; readonly budget: ProviderBudget }
  | { readonly ok: false; readonly reason: 'invalid-budget' };

/**
 * The budget a stored record holds: read through `readExactPlainRecord`, so
 * no getter ever runs and a missing or extra key refuses. `{ ok: false,
 * reason: 'invalid-budget' }` on anything that is not exactly a budget — a
 * non-object, an array, a hostile object, an invalid or secret-shaped
 * `provider`, or a `monthlyUsd` that is not a finite positive number. Never
 * throws.
 */
export function readProviderBudget(value: unknown, isProxy: IsProxy): ProviderBudgetResult {
  try {
    if (refusedAsProxy(value, isProxy)) {
      return { ok: false, reason: 'invalid-budget' };
    }
    const record = readExactPlainRecord(value, ['provider', 'monthlyUsd']);
    if (record === null) {
      return { ok: false, reason: 'invalid-budget' };
    }
    const { provider, monthlyUsd } = record;
    if (!isIdentifier(provider)) {
      return { ok: false, reason: 'invalid-budget' };
    }
    if (typeof monthlyUsd !== 'number' || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
      return { ok: false, reason: 'invalid-budget' };
    }
    return { ok: true, budget: { provider, monthlyUsd } };
  } catch {
    return { ok: false, reason: 'invalid-budget' };
  }
}

export type ProviderBudgetDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'budget-exhausted' | 'budget-unknown' };

const SPEND_TOKENS_KEYS = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const;
const SPEND_PROVIDER_ENTRY_KEYS = ['provider', 'rowCount', 'tokens', 'spentUsd', 'planEstimateUsd'] as const;
const SPEND_SEAT_ENTRY_KEYS = ['provider', 'seatId', 'rowCount', 'tokens', 'spentUsd'] as const;
const SPEND_SUMMARY_KEYS = [
  'month', 'rowCount', 'providers', 'seats', 'providersTruncated', 'seatsTruncated', 'unknownCostRows',
] as const;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readSpendTokens(value: unknown, isProxy: IsProxy): boolean {
  if (refusedAsProxy(value, isProxy)) {
    return false;
  }
  const tokens = readExactPlainRecord(value, SPEND_TOKENS_KEYS);
  return tokens !== null && SPEND_TOKENS_KEYS.every((key) => isOptionalNonNegativeNumber(tokens[key]));
}

/**
 * A summary this module did not just build is re-read in full before a budget trusts it: a
 * Proxy anywhere, a getter, a missing or extra key, a non-array list, a count that is not a
 * non-negative integer or a spend that is negative, non-finite or not a number refuses the whole
 * summary. Returns the provider entries' `(provider, spentUsd)` and the truncation flag, or null.
 */
function readSpendSummaryForBudget(
  value: unknown,
  isProxy: IsProxy,
): { providers: readonly { provider: string; spentUsd: number | null }[]; providersTruncated: boolean } | null {
  if (refusedAsProxy(value, isProxy)) {
    return null;
  }
  const summary = readExactPlainRecord(value, SPEND_SUMMARY_KEYS);
  if (summary === null) {
    return null;
  }
  if (
    !isValidMonth(summary.month) || !isCount(summary.rowCount) || !isCount(summary.unknownCostRows) ||
    typeof summary.providersTruncated !== 'boolean' || typeof summary.seatsTruncated !== 'boolean'
  ) {
    return null;
  }
  if (refusedAsProxy(summary.providers, isProxy) || refusedAsProxy(summary.seats, isProxy)) {
    return null;
  }
  const providers = readBoundedDenseArray(summary.providers, SPEND_LEDGER_MAX_PROVIDERS);
  const seats = readBoundedDenseArray(summary.seats, SPEND_LEDGER_MAX_SEATS);
  if (providers === null || seats === null) {
    return null;
  }
  const entries: { provider: string; spentUsd: number | null }[] = [];
  for (const item of providers.array) {
    if (refusedAsProxy(item, isProxy)) {
      return null;
    }
    const entry = readExactPlainRecord(item, SPEND_PROVIDER_ENTRY_KEYS);
    if (
      entry === null || !isIdentifier(entry.provider) || !isCount(entry.rowCount) ||
      !readSpendTokens(entry.tokens, isProxy) || !isOptionalNonNegativeNumber(entry.spentUsd) ||
      !isOptionalNonNegativeNumber(entry.planEstimateUsd)
    ) {
      return null;
    }
    entries.push({ provider: entry.provider, spentUsd: entry.spentUsd });
  }
  for (const item of seats.array) {
    if (refusedAsProxy(item, isProxy)) {
      return null;
    }
    const seat = readExactPlainRecord(item, SPEND_SEAT_ENTRY_KEYS);
    if (
      seat === null || !isIdentifier(seat.provider) || !isIdentifier(seat.seatId) || !isCount(seat.rowCount) ||
      !readSpendTokens(seat.tokens, isProxy) || !isOptionalNonNegativeNumber(seat.spentUsd)
    ) {
      return null;
    }
  }
  return { providers: entries, providersTruncated: summary.providersTruncated };
}

/**
 * The pure spend-cap verdict for one provider against one month's summary.
 *
 * This decision NEVER kills running work: it is a pure verdict for NEW first
 * passes only. Nothing here stops, cancels, or reaps a running attempt; a
 * caller that wants a cap enforced applies this verdict at its own dispatch
 * boundary, before a first pass starts.
 *
 * Allowed only while `spentUsd < monthlyUsd` (strictly below): a spend that
 * equals the cap is `budget-exhausted`. A summary that is not an `ok` result
 * or fails the full re-read above, a budget that fails `readProviderBudget`,
 * or a summary whose provider list was truncated without naming the budget's
 * provider (its spend may sit inside the folded `other` bucket) is
 * `budget-unknown`: the decision never guesses on unreadable input. A
 * provider with no rows in an untruncated month has spent `0` and is
 * allowed (a budget is a positive number). Every entry naming the provider
 * counts, so a real provider called `other` adds the folded bucket's spend.
 * Never throws; the detector is required and never defaulted.
 */
export function decideProviderBudget(input: {
  budget: unknown;
  summary: SpendMonthSummaryResult;
  isProxy: IsProxy;
}): ProviderBudgetDecision {
  const unknown: ProviderBudgetDecision = { allowed: false, reason: 'budget-unknown' };
  try {
    if (typeof input !== 'object' || input === null) {
      return unknown;
    }
    const isProxy = input.isProxy;
    const budget = readProviderBudget(input.budget, isProxy);
    if (!budget.ok) {
      return unknown;
    }
    if (refusedAsProxy(input.summary, isProxy)) {
      return unknown;
    }
    const result = readExactPlainRecord(input.summary, ['ok', 'summary']);
    if (result === null || result.ok !== true) {
      return unknown;
    }
    const summary = readSpendSummaryForBudget(result.summary, isProxy);
    if (summary === null) {
      return unknown;
    }
    const matching = summary.providers.filter((entry) => entry.provider === budget.budget.provider);
    if (matching.length === 0 && summary.providersTruncated) {
      return unknown;
    }
    let spent = 0;
    for (const entry of matching) {
      spent += entry.spentUsd === null ? 0 : entry.spentUsd;
    }
    if (!Number.isFinite(spent)) {
      return unknown;
    }
    // Compare in whole nano-dollars so binary float rounding (0.1 + 0.7) cannot undercount a sum.
    // Compare in whole nano-dollars so binary float rounding (0.1 + 0.7) cannot undercount a sum.
    return Math.round(spent * 1e9) >= Math.round(budget.budget.monthlyUsd * 1e9)
      ? { allowed: false, reason: 'budget-exhausted' }
      : { allowed: true };
  } catch {
    return unknown;
  }
}
