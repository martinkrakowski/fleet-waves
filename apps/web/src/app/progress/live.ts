/**
 * Server-side loader for the Progress page's live data layer.
 *
 * Reads active project ids from `GET /v1/projects?status=active`, then reads
 * `GET /v1/progress` once with one `projectIds` parameter per active id. A
 * fixture project-list fallback is never turned into fabricated ids: the view
 * is `not-read` with a reason. A valid read with no rows is `empty`, and a
 * partial read is `listed` with `stale` set when the view is incomplete, any
 * row carries a `notRead` entry, active projects were left out past the id
 * limit, or a source the numbers need is missing or unread. An unread source the numbers do not need leaves the view fresh.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
} from "../../lib/api-client";
import { PROGRESS_PATH } from "../../lib/api/progress";
import {
  MAX_ARRAY_LENGTH,
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../../lib/plain-snapshot";
import { parseProjectListEnvelope } from "../projects/map-project";

export interface ProgressSourceReading {
  readonly source: string;
  readonly repository: string | null;
  readonly readAtIso: string | null;
  readonly status: "read" | "not-read";
  readonly reason: string | null;
}

export interface ProgressCounts {
  readonly merged: number;
  readonly inFlight: number;
  readonly parked: number;
  readonly queued: number;
  readonly excluded: number;
  readonly rollup: number;
  readonly totalCounted: number;
}

export type ProgressRowStatus = "ready" | "no-units" | "not-read";

export interface ProgressRow {
  readonly featureSetId: string | null;
  readonly title: string;
  readonly status: ProgressRowStatus;
  readonly percentDone: number | null;
  readonly counts: ProgressCounts | null;
  readonly unlinkedMergedCount: number | null;
  readonly planIds: readonly string[];
  readonly notRead: readonly ProgressSourceReading[];
}

export interface ProgressViewData {
  readonly schemaVersion: 1;
  readonly readAtIso: string;
  readonly sources: readonly ProgressSourceReading[];
  readonly complete: boolean;
  readonly featureSets: readonly ProgressRow[];
}

export type ProgressData =
  | {
      readonly view: "listed";
      readonly progress: ProgressViewData;
      readonly stale: boolean;
    }
  | { readonly view: "empty"; readonly stale: boolean }
  | { readonly view: "not-read"; readonly reason: string };

/**
 * The sources the numbers need: `FEATURE_PROGRESS_REQUIRED_SOURCES` of the
 * work-execution domain, which `apps/web` may not import. The API answers one
 * reading for each of them, read or not.
 */
const REQUIRED_PROGRESS_SOURCES: readonly string[] = [
  "plans",
  "work-orders",
  "attempts",
  "runs",
  "declarations",
  "pr-links",
  "merge-records",
  "owner-items",
  "questions",
  "project-profiles",
];

const MAX_PROJECT_IDS = 100;
const MAX_SOURCES = 256;
const MAX_STRING_LENGTH = 2048;

const NO_FALLBACK_REASON = "the api client gave no fallback reason";
const PROGRESS_NOT_CONFIGURED_REASON =
  "api boundary is not configured or GET /v1/progress is not served";
const READ_FAILED_REASON = "reading the progress view failed";
const PROGRESS_SHAPE_REASON =
  "api boundary returned an unexpected progress shape for /v1/progress";
const PROJECT_LIST_SHAPE_REASON =
  "api boundary returned an unexpected project list shape for /v1/projects";

const ENDPOINT_KEYS = ["source", "status", "data", "fallbackReason"] as const;
const ENVELOPE_KEYS = ["operationId", "code", "result"] as const;
const RESULT_KEYS = ["outcome", "progress", "reason"] as const;
const PROGRESS_KEYS = [
  "schemaVersion",
  "readAtIso",
  "sources",
  "complete",
  "featureSets",
] as const;
const ROW_KEYS = [
  "featureSetId",
  "title",
  "status",
  "percentDone",
  "counts",
  "unlinkedMergedCount",
  "planIds",
  "notRead",
] as const;
const COUNT_KEYS = [
  "merged",
  "inFlight",
  "parked",
  "queued",
  "excluded",
  "rollup",
  "totalCounted",
] as const;
const SOURCE_KEYS = [
  "source",
  "repository",
  "readAtIso",
  "status",
  "reason",
] as const;
const ROW_STATUSES: ReadonlySet<string> = new Set([
  "ready",
  "no-units",
  "not-read",
]);

type EnvelopeRead =
  | { readonly kind: "read"; readonly progress: ProgressViewData }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "malformed"; readonly reason: string };

type EndpointReadResult =
  | { readonly kind: "api"; readonly data: unknown }
  | { readonly kind: "fallback"; readonly reason: string }
  | { readonly kind: "malformed"; readonly reason: string };

function malformed(): EnvelopeRead {
  return { kind: "malformed", reason: PROGRESS_SHAPE_REASON };
}

function readEndpointResult(
  raw: unknown,
  shapeReason: string,
): EndpointReadResult {
  const endpoint = snapshotPlainRecord(raw, ENDPOINT_KEYS);
  if (endpoint === null) {
    return { kind: "malformed", reason: shapeReason };
  }
  if (endpoint.source !== "api" && endpoint.source !== "fixture-fallback") {
    return { kind: "malformed", reason: shapeReason };
  }
  if (
    endpoint.status !== null &&
    (typeof endpoint.status !== "number" || !Number.isFinite(endpoint.status))
  ) {
    return { kind: "malformed", reason: shapeReason };
  }
  if (!isBoundedNullableString(endpoint.fallbackReason)) {
    return { kind: "malformed", reason: shapeReason };
  }
  if (endpoint.source === "fixture-fallback") {
    return {
      kind: "fallback",
      reason: endpoint.fallbackReason ?? NO_FALLBACK_REASON,
    };
  }
  return { kind: "api", data: endpoint.data };
}

function isBoundedString(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_STRING_LENGTH;
}

function isBoundedNullableString(value: unknown): value is string | null {
  return value === null || isBoundedString(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableCount(value: unknown): value is number | null {
  return value === null || isNonNegativeSafeInteger(value);
}

function isPercentDone(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

function readSourceRow(raw: unknown): ProgressSourceReading | null {
  const row = snapshotPlainRecord(raw, SOURCE_KEYS);
  if (row === null) return null;
  if (!isBoundedString(row.source)) return null;
  if (row.status !== "read" && row.status !== "not-read") return null;
  if (!isBoundedNullableString(row.repository)) return null;
  if (!isBoundedNullableString(row.readAtIso)) return null;
  if (row.reason === undefined || row.reason === null) {
    return {
      source: row.source,
      repository: row.repository,
      readAtIso: row.readAtIso,
      status: row.status,
      reason: null,
    };
  }
  if (!isBoundedString(row.reason)) return null;
  return {
    source: row.source,
    repository: row.repository,
    readAtIso: row.readAtIso,
    status: row.status,
    reason: row.reason,
  };
}

function readSources(raw: unknown): ProgressSourceReading[] | null {
  const items = snapshotPlainArray(raw, MAX_SOURCES);
  if (items === null) return null;
  const sources: ProgressSourceReading[] = [];
  for (const item of items) {
    const row = readSourceRow(item);
    if (row === null) return null;
    sources.push(row);
  }
  return sources;
}

function readCounts(raw: unknown): ProgressCounts | null {
  const counts = snapshotPlainRecord(raw, COUNT_KEYS);
  if (counts === null) return null;
  if (
    !isNonNegativeSafeInteger(counts.merged) ||
    !isNonNegativeSafeInteger(counts.inFlight) ||
    !isNonNegativeSafeInteger(counts.parked) ||
    !isNonNegativeSafeInteger(counts.queued) ||
    !isNonNegativeSafeInteger(counts.excluded) ||
    !isNonNegativeSafeInteger(counts.rollup) ||
    !isNonNegativeSafeInteger(counts.totalCounted)
  ) {
    return null;
  }
  return {
    merged: counts.merged,
    inFlight: counts.inFlight,
    parked: counts.parked,
    queued: counts.queued,
    excluded: counts.excluded,
    rollup: counts.rollup,
    totalCounted: counts.totalCounted,
  };
}

function readStringArray(raw: unknown): string[] | null {
  const items = snapshotPlainArray(raw, MAX_ARRAY_LENGTH);
  if (items === null) return null;
  const strings: string[] = [];
  for (const item of items) {
    if (!isBoundedString(item)) return null;
    strings.push(item);
  }
  return strings;
}

function readFeatureSetRow(raw: unknown): ProgressRow | null {
  const row = snapshotPlainRecord(raw, ROW_KEYS);
  if (row === null) return null;
  if (!isBoundedNullableString(row.featureSetId)) return null;
  if (!isBoundedString(row.title)) return null;
  if (typeof row.status !== "string" || !ROW_STATUSES.has(row.status)) {
    return null;
  }
  if (!isPercentDone(row.percentDone)) return null;
  if (!isNullableCount(row.unlinkedMergedCount)) return null;
  let counts: ProgressCounts | null = null;
  if (row.counts !== null) {
    counts = readCounts(row.counts);
    if (counts === null) return null;
  }
  if (
    row.status === "not-read" &&
    (row.percentDone !== null || counts !== null)
  ) {
    return null;
  }
  const planIds = readStringArray(row.planIds);
  if (planIds === null) return null;
  const notRead = readSources(row.notRead);
  if (notRead === null) return null;
  return {
    featureSetId: row.featureSetId,
    title: row.title,
    status: row.status as ProgressRowStatus,
    percentDone: row.percentDone,
    counts,
    unlinkedMergedCount: row.unlinkedMergedCount,
    planIds,
    notRead,
  };
}

function readProgress(raw: unknown): ProgressViewData | null {
  const progress = snapshotPlainRecord(raw, PROGRESS_KEYS);
  if (progress === null) return null;
  if (progress.schemaVersion !== 1 || !isBoundedString(progress.readAtIso)) {
    return null;
  }
  if (typeof progress.complete !== "boolean") return null;
  const sources = readSources(progress.sources);
  if (sources === null) return null;
  const rows = snapshotPlainArray(progress.featureSets, MAX_ARRAY_LENGTH);
  if (rows === null) return null;
  const featureSets: ProgressRow[] = [];
  for (const item of rows) {
    const row = readFeatureSetRow(item);
    if (row === null) return null;
    featureSets.push(row);
  }
  return {
    schemaVersion: 1,
    readAtIso: progress.readAtIso,
    sources,
    complete: progress.complete,
    featureSets,
  };
}

/** Every reading of every required source is present and `read`. */
function requiredSourcesRead(
  sources: readonly ProgressSourceReading[],
): boolean {
  return REQUIRED_PROGRESS_SOURCES.every((required) => {
    const readings = sources.filter((reading) => reading.source === required);
    return (
      readings.length > 0 &&
      readings.every((reading) => reading.status === "read")
    );
  });
}

function readEnvelope(raw: unknown): EnvelopeRead {
  const envelope = snapshotPlainRecord(raw, ENVELOPE_KEYS);
  if (envelope === null) return malformed();
  if (typeof envelope.code === "string" && envelope.code !== "OK") {
    return {
      kind: "malformed",
      reason: `api boundary answered ${envelope.code} for ${PROGRESS_PATH}`,
    };
  }
  if (
    typeof envelope.operationId !== "string" ||
    envelope.code !== "OK" ||
    envelope.result === undefined
  ) {
    return malformed();
  }
  const result = snapshotPlainRecord(envelope.result, RESULT_KEYS);
  if (result === null) return malformed();
  if (result.outcome === "rejected") {
    if (isBoundedString(result.reason)) {
      return { kind: "rejected", reason: result.reason };
    }
    return malformed();
  }
  if (result.outcome !== "read") return malformed();
  const progress = readProgress(result.progress);
  if (progress === null) return malformed();
  return { kind: "read", progress };
}

type ProgressClient = Pick<
  FleetWebApiClient,
  "fetchProjectList" | "fetchProgress"
>;

/** Never throws: a failing client or an unreadable answer is `not-read`. */
export async function loadProgressData(
  client?: ProgressClient,
): Promise<ProgressData> {
  try {
    return await readProgressData(client ?? createFleetWebApiClient());
  } catch {
    return { view: "not-read", reason: READ_FAILED_REASON };
  }
}

async function readProgressData(client: ProgressClient): Promise<ProgressData> {
  const projectList = await client.fetchProjectList({ status: "active" }, null);
  const projectEndpoint = readEndpointResult(
    projectList,
    PROJECT_LIST_SHAPE_REASON,
  );
  if (projectEndpoint.kind === "fallback") {
    return { view: "not-read", reason: projectEndpoint.reason };
  }
  if (projectEndpoint.kind === "malformed") {
    return { view: "not-read", reason: projectEndpoint.reason };
  }
  const projects = parseProjectListEnvelope(projectEndpoint.data);
  if (projects === null) {
    return { view: "not-read", reason: PROJECT_LIST_SHAPE_REASON };
  }
  const projectIds = projects
    .map((project) => project.projectId)
    .slice(0, MAX_PROJECT_IDS);
  // Projects past the limit are not asked for, so the view is partial.
  const truncated = projects.length > MAX_PROJECT_IDS;
  if (projectIds.length === 0) {
    return { view: "empty", stale: false };
  }
  const fetchProgress = client.fetchProgress;
  if (fetchProgress === undefined) {
    return { view: "not-read", reason: PROGRESS_NOT_CONFIGURED_REASON };
  }
  const endpoint = await fetchProgress(projectIds, null);
  const progressEndpoint = readEndpointResult(endpoint, PROGRESS_SHAPE_REASON);
  if (progressEndpoint.kind === "fallback") {
    return { view: "not-read", reason: progressEndpoint.reason };
  }
  if (progressEndpoint.kind === "malformed") {
    return { view: "not-read", reason: progressEndpoint.reason };
  }
  const parsed = readEnvelope(progressEndpoint.data);
  if (parsed.kind === "malformed") {
    return { view: "not-read", reason: parsed.reason };
  }
  if (parsed.kind === "rejected") {
    return { view: "not-read", reason: parsed.reason };
  }
  const progress = parsed.progress;
  const stale =
    truncated ||
    !progress.complete ||
    !requiredSourcesRead(progress.sources) ||
    progress.featureSets.some((row) => row.notRead.length > 0);
  if (progress.featureSets.length === 0) {
    return { view: "empty", stale };
  }
  return { view: "listed", progress, stale };
}
