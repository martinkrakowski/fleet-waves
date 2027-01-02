/**
 * Server-side loader for the Board page's live data layer.
 *
 * Reads `GET /v1/board` once and decodes the work-board read model through
 * bounded snapshots. Only the fields the page renders are exposed; a fallback,
 * a refused envelope, a malformed payload or a throwing reader is `not-read`
 * and never live board data.
 */

import { BOARD_SOURCES, isOldReading } from "@fleet/shared";
import type { BoardQueryParams } from "../../lib/api/board";
import type { FleetWebApiClient } from "../../lib/api-client";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../../lib/plain-snapshot";

export const MAX_BOARD_LANES = 10_000;

const BOARD_SHAPE_REASON =
  "api boundary returned an unexpected board shape for /v1/board";

const ENVELOPE_KEYS = ["operationId", "code", "result"] as const;
const RESULT_READ_KEYS = ["outcome", "board"] as const;
const RESULT_REFUSED_KEYS = ["outcome", "code", "reason"] as const;
const WORK_BOARD_KEYS = [
  "schemaVersion",
  "readAtIso",
  "policy",
  "doneCutoffIso",
  "sources",
  "complete",
  "lanes",
  "columns",
  "ownerItems",
] as const;
/** The sources that the API answers with one reading each, also when it did not read them; the forge has one for each repository. */
const ALWAYS_ANSWERED = BOARD_SOURCES.filter(
  (source) => source !== "forge-observation",
);
const POLICY_KEYS = [
  "forgeStaleMinutes",
  "declarationTtlMinutes",
  "doneWindowDays",
] as const;
const SOURCE_KEYS = [
  "source",
  "repository",
  "readAtIso",
  "status",
  "reason",
] as const;
const LANE_KEYS = [
  "key",
  "ref",
  "label",
  "projectId",
  "planId",
  "planStatus",
  "tier",
  "scope",
  "packages",
  "workOrderIds",
  "started",
  "placement",
  "done",
  "waitingOn",
  "notRead",
  "step",
  "stepText",
  "seat",
  "round",
  "pullRequests",
  "reviewCounts",
  "badges",
  "waitsOn",
  "waitCounts",
  "firstBlocker",
  "summary",
] as const;
const BADGE_KEYS = [
  "kind",
  "attemptId",
  "seatRole",
  "model",
  "state",
  "runId",
  "round",
  "parkReason",
  "baseBranch",
  "pr",
  "origin",
  "id",
  "itemKind",
  "gating",
  "repository",
  "number",
  "linkedLane",
  "refusedLane",
  "recordedAtIso",
  "readAtIso",
  "step",
  "outcome",
  "declaredAtIso",
  "lapsed",
] as const;
const COLUMNS_KEYS = [
  "done",
  "waiting",
  "inFlight",
  "queued",
] as const;
const DONE_COLUMN_KEYS = [
  "entries",
  "hiddenByWindow",
  "notRead",
] as const;
const WAITING_COLUMN_KEYS = ["entries", "notRead"] as const;
const KEY_COLUMN_KEYS = ["keys", "notRead"] as const;
const DONE_LANE_ENTRY_KEYS = ["kind", "key"] as const;
const DONE_MERGE_ENTRY_KEYS = [
  "kind",
  "repository",
  "number",
  "projectId",
  "headSha",
  "mergedAtIso",
  "firstSeenAtIso",
  "merger",
  "badges",
] as const;
const WAITING_LANE_ENTRY_KEYS = ["kind", "key"] as const;
const WAITING_OWNER_ENTRY_KEYS = ["kind", "origin", "id"] as const;
const OWNER_ENTRY_KEYS = [
  "origin",
  "id",
  "projectId",
  "kind",
  "subject",
  "sinceIso",
  "gating",
  "gatesLanes",
  "namesLanes",
  "placement",
  "questionIds",
] as const;

export interface BoardSourceReading {
  readonly source: string;
  readonly repository: string | null;
  readonly readAtIso: string | null;
  readonly status: "read" | "not-read";
  readonly reason: string | null;
}

export interface BoardBadgeView {
  readonly kind: string;
}

/** The fields of a lane the page shows; the rest of a card is not decoded. */
export interface BoardLaneView {
  readonly key: string;
  readonly label: string;
  readonly projectId: string;
  readonly tier: 0 | 1 | 2 | null;
  readonly placement: string;
  readonly stepText: string | null;
  readonly badges: readonly BoardBadgeView[];
}

export type BoardDoneEntryView =
  | { readonly kind: "lane"; readonly key: string }
  | {
      readonly kind: "unlinked-merge";
      readonly repository: string;
      readonly number: number;
      readonly projectId: string | null;
      readonly headSha: string;
      readonly mergedAtIso: string;
      readonly firstSeenAtIso: string;
      readonly merger: string;
      readonly badges: readonly BoardBadgeView[];
    };

export type BoardWaitingEntryView =
  | { readonly kind: "lane"; readonly key: string }
  | { readonly kind: "owner"; readonly origin: string; readonly id: string };

export interface BoardOwnerEntryView {
  readonly origin: string;
  readonly id: string;
  readonly projectId: string | null;
  readonly kind: string;
  readonly subject: string | null;
  readonly sinceIso: string;
}

export interface BoardViewData {
  readonly readAtIso: string;
  readonly doneCutoffIso: string;
  readonly complete: boolean;
  readonly sources: readonly BoardSourceReading[];
  readonly lanes: readonly BoardLaneView[];
  readonly lanesByKey: Readonly<Record<string, BoardLaneView>>;
  readonly columns: {
    readonly done: {
      readonly entries: readonly BoardDoneEntryView[];
      readonly hiddenByWindow: number;
    };
    readonly waiting: {
      readonly entries: readonly BoardWaitingEntryView[];
    };
    readonly inFlight: { readonly keys: readonly string[] };
    readonly queued: { readonly keys: readonly string[] };
  };
  readonly ownerItems: readonly BoardOwnerEntryView[];
}

export type BoardLoadResult =
  | {
      readonly status: "listed";
      readonly data: BoardViewData;
      readonly stale: boolean;
    }
  | { readonly status: "not-read"; readonly reason: string };

type ParsedEnvelope =
  | { readonly kind: "listed"; readonly board: BoardViewData }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "malformed" };

function malformed(): ParsedEnvelope {
  return { kind: "malformed" };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readStrings(raw: unknown): string[] | null {
  const items = snapshotPlainArray(raw, MAX_BOARD_LANES);
  if (items === null) return null;
  const strings: string[] = [];
  for (const item of items) {
    if (!isString(item)) return null;
    strings.push(item);
  }
  return strings;
}

function readSource(raw: unknown): BoardSourceReading | null {
  const source = snapshotPlainRecord(raw, SOURCE_KEYS);
  if (source === null) return null;
  if (!isString(source.source)) return null;
  if (!isNullableString(source.repository)) return null;
  if (!isNullableString(source.readAtIso)) return null;
  if (source.status !== "read" && source.status !== "not-read") return null;
  const reason = source.reason ?? null;
  if (!isNullableString(reason)) return null;
  return {
    source: source.source,
    repository: source.repository,
    readAtIso: source.readAtIso,
    status: source.status,
    reason,
  };
}

function readSourceList(raw: unknown): BoardSourceReading[] | null {
  const items = snapshotPlainArray(raw);
  if (items === null) return null;
  const sources: BoardSourceReading[] = [];
  for (const item of items) {
    const source = readSource(item);
    if (source === null) return null;
    sources.push(source);
  }
  return sources;
}

function readBadge(raw: unknown): BoardBadgeView | null {
  const badge = snapshotPlainRecord(raw, BADGE_KEYS);
  if (badge === null || !isString(badge.kind)) return null;
  return { kind: badge.kind };
}

function readBadges(raw: unknown): BoardBadgeView[] | null {
  const items = snapshotPlainArray(raw);
  if (items === null) return null;
  const badges: BoardBadgeView[] = [];
  for (const item of items) {
    const badge = readBadge(item);
    if (badge === null) return null;
    badges.push(badge);
  }
  return badges;
}

function readTier(value: unknown): 0 | 1 | 2 | null | undefined {
  if (value === null || value === 0 || value === 1 || value === 2) {
    return value;
  }
  return undefined;
}

function readLaneCard(raw: unknown): BoardLaneView | null {
  const card = snapshotPlainRecord(raw, LANE_KEYS);
  if (card === null) return null;
  const tier = readTier(card.tier);
  const badges = readBadges(card.badges);
  if (
    tier === undefined ||
    badges === null ||
    !isString(card.key) ||
    !isString(card.label) ||
    !isString(card.projectId) ||
    !isString(card.placement) ||
    !isNullableString(card.stepText)
  ) {
    return null;
  }
  return {
    key: card.key,
    label: card.label,
    projectId: card.projectId,
    tier,
    placement: card.placement,
    stepText: card.stepText,
    badges,
  };
}

function readLaneCards(raw: unknown): BoardLaneView[] | null {
  const items = snapshotPlainArray(raw, MAX_BOARD_LANES);
  if (items === null) return null;
  const lanes: BoardLaneView[] = [];
  for (const item of items) {
    const lane = readLaneCard(item);
    if (lane === null) return null;
    lanes.push(lane);
  }
  return lanes;
}

function readDoneEntry(raw: unknown): BoardDoneEntryView | null {
  const lane = snapshotPlainRecord(raw, DONE_LANE_ENTRY_KEYS);
  if (lane !== null && lane.kind === "lane" && isString(lane.key)) {
    return { kind: "lane", key: lane.key };
  }
  const merge = snapshotPlainRecord(raw, DONE_MERGE_ENTRY_KEYS);
  if (
    merge === null ||
    merge.kind !== "unlinked-merge" ||
    !isString(merge.repository) ||
    !isCount(merge.number) ||
    !isNullableString(merge.projectId) ||
    !isString(merge.headSha) ||
    !isString(merge.mergedAtIso) ||
    !isString(merge.firstSeenAtIso) ||
    !isString(merge.merger)
  ) {
    return null;
  }
  const badges = readBadges(merge.badges);
  if (badges === null) return null;
  return {
    kind: "unlinked-merge",
    repository: merge.repository,
    number: merge.number,
    projectId: merge.projectId,
    headSha: merge.headSha,
    mergedAtIso: merge.mergedAtIso,
    firstSeenAtIso: merge.firstSeenAtIso,
    merger: merge.merger,
    badges,
  };
}

function readDoneEntries(raw: unknown): BoardDoneEntryView[] | null {
  const items = snapshotPlainArray(raw, MAX_BOARD_LANES);
  if (items === null) return null;
  const entries: BoardDoneEntryView[] = [];
  for (const item of items) {
    const entry = readDoneEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

function readWaitingEntry(raw: unknown): BoardWaitingEntryView | null {
  const lane = snapshotPlainRecord(raw, WAITING_LANE_ENTRY_KEYS);
  if (lane !== null && lane.kind === "lane" && isString(lane.key)) {
    return { kind: "lane", key: lane.key };
  }
  const owner = snapshotPlainRecord(raw, WAITING_OWNER_ENTRY_KEYS);
  if (
    owner === null ||
    owner.kind !== "owner" ||
    !isString(owner.origin) ||
    !isString(owner.id)
  ) {
    return null;
  }
  return { kind: "owner", origin: owner.origin, id: owner.id };
}

function readWaitingEntries(raw: unknown): BoardWaitingEntryView[] | null {
  const items = snapshotPlainArray(raw, MAX_BOARD_LANES);
  if (items === null) return null;
  const entries: BoardWaitingEntryView[] = [];
  for (const item of items) {
    const entry = readWaitingEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

function readColumns(raw: unknown): BoardViewData["columns"] | null {
  const columns = snapshotPlainRecord(raw, COLUMNS_KEYS);
  if (columns === null) return null;
  const done = snapshotPlainRecord(columns.done, DONE_COLUMN_KEYS);
  const waiting = snapshotPlainRecord(columns.waiting, WAITING_COLUMN_KEYS);
  const inFlight = snapshotPlainRecord(columns.inFlight, KEY_COLUMN_KEYS);
  const queued = snapshotPlainRecord(columns.queued, KEY_COLUMN_KEYS);
  if (
    done === null ||
    waiting === null ||
    inFlight === null ||
    queued === null ||
    !isCount(done.hiddenByWindow)
  ) {
    return null;
  }
  const doneEntries = readDoneEntries(done.entries);
  const waitingEntries = readWaitingEntries(waiting.entries);
  const inFlightKeys = readStrings(inFlight.keys);
  const queuedKeys = readStrings(queued.keys);
  if (
    doneEntries === null ||
    waitingEntries === null ||
    inFlightKeys === null ||
    queuedKeys === null ||
    readSourceList(done.notRead) === null ||
    readSourceList(waiting.notRead) === null ||
    readSourceList(inFlight.notRead) === null ||
    readSourceList(queued.notRead) === null
  ) {
    return null;
  }
  return {
    done: { entries: doneEntries, hiddenByWindow: done.hiddenByWindow },
    waiting: { entries: waitingEntries },
    inFlight: { keys: inFlightKeys },
    queued: { keys: queuedKeys },
  };
}

function readOwnerEntry(raw: unknown): BoardOwnerEntryView | null {
  const entry = snapshotPlainRecord(raw, OWNER_ENTRY_KEYS);
  if (
    entry === null ||
    !isString(entry.origin) ||
    !isString(entry.id) ||
    !isNullableString(entry.projectId) ||
    !isString(entry.kind) ||
    !isNullableString(entry.subject) ||
    !isString(entry.sinceIso)
  ) {
    return null;
  }
  return {
    origin: entry.origin,
    id: entry.id,
    projectId: entry.projectId,
    kind: entry.kind,
    subject: entry.subject,
    sinceIso: entry.sinceIso,
  };
}

function readOwnerItems(raw: unknown): BoardOwnerEntryView[] | null {
  const items = snapshotPlainArray(raw, MAX_BOARD_LANES);
  if (items === null) return null;
  const entries: BoardOwnerEntryView[] = [];
  for (const item of items) {
    const entry = readOwnerEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

/**
 * A reading that is older than the board's own limit says nothing about now: it counts as unread, and keeps its
 * time so that the page can name it.
 */
function withoutOldReadings(
  sources: readonly BoardSourceReading[],
  boardReadAtIso: string,
  staleMinutes: number,
): BoardSourceReading[] {
  return sources.map((source) =>
    source.status === "read" &&
    source.readAtIso !== null &&
    isOldReading(source.readAtIso, boardReadAtIso, staleMinutes)
      ? { ...source, status: "not-read", reason: "too-old" }
      : source,
  );
}

/** One unread reading for each source that the answer leaves out. */
function missingSources(
  sources: readonly BoardSourceReading[],
): BoardSourceReading[] {
  const answered = new Set(sources.map(({ source }) => source));
  return ALWAYS_ANSWERED.filter((source) => !answered.has(source)).map(
    (source) => ({
      source,
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    }),
  );
}

function readBoard(raw: unknown): BoardViewData | null {
  const board = snapshotPlainRecord(raw, WORK_BOARD_KEYS);
  if (board === null) return null;
  if (
    board.schemaVersion !== 2 ||
    !isString(board.readAtIso) ||
    !isString(board.doneCutoffIso) ||
    typeof board.complete !== "boolean"
  ) {
    return null;
  }
  const staleMinutes = snapshotPlainRecord(
    board.policy,
    POLICY_KEYS,
  )?.forgeStaleMinutes;
  if (!isCount(staleMinutes)) return null;
  const sources = readSourceList(board.sources);
  const lanes = readLaneCards(board.lanes);
  const columns = readColumns(board.columns);
  const ownerItems = readOwnerItems(board.ownerItems);
  if (
    sources === null ||
    lanes === null ||
    columns === null ||
    ownerItems === null
  ) {
    return null;
  }
  const lanesByKey: Record<string, BoardLaneView> = Object.create(
    null,
  ) as Record<string, BoardLaneView>;
  for (const lane of lanes) {
    if (Object.hasOwn(lanesByKey, lane.key)) return null;
    lanesByKey[lane.key] = lane;
  }
  const missing = missingSources(sources);
  const readings = withoutOldReadings(sources, board.readAtIso, staleMinutes);
  return {
    readAtIso: board.readAtIso,
    doneCutoffIso: board.doneCutoffIso,
    complete: board.complete && missing.length === 0,
    sources: [...readings, ...missing],
    lanes,
    lanesByKey,
    columns,
    ownerItems,
  };
}

function readResult(raw: unknown): ParsedEnvelope {
  const read = snapshotPlainRecord(raw, RESULT_READ_KEYS);
  if (read !== null) {
    if (read.outcome !== "read") return malformed();
    const board = readBoard(read.board);
    if (board === null) return malformed();
    return { kind: "listed", board };
  }
  const refused = snapshotPlainRecord(raw, RESULT_REFUSED_KEYS);
  if (refused === null || refused.outcome !== "refused") return malformed();
  if (!isString(refused.code) || !isString(refused.reason)) return malformed();
  return { kind: "refused", reason: refused.code };
}

function readEnvelope(raw: unknown): ParsedEnvelope {
  const envelope = snapshotPlainRecord(raw, ENVELOPE_KEYS);
  if (
    envelope === null ||
    !isString(envelope.operationId) ||
    envelope.code !== "OK" ||
    envelope.result === undefined
  ) {
    return malformed();
  }
  return readResult(envelope.result);
}

/**
 * A source that could not be read makes the board stale. One that is not set up does not: it would do so
 * for ever. The page names it from `sources` all the same.
 */
function isStale(board: BoardViewData): boolean {
  const unread = board.sources.filter((source) => source.status !== "read");
  if (unread.length === 0) return !board.complete;
  return unread.some((source) => source.reason !== "not-configured");
}

/** Never throws: a failing client or an unreadable answer is `not-read`. */
export async function loadBoardData(
  client: FleetWebApiClient,
  params: BoardQueryParams = {},
): Promise<BoardLoadResult> {
  const fetchBoard = client.fetchBoard;
  if (fetchBoard === undefined) {
    return { status: "not-read", reason: "board-reader-unavailable" };
  }
  let response;
  try {
    response = await fetchBoard<unknown>(params, null);
  } catch {
    return { status: "not-read", reason: "read-failed" };
  }
  if (
    response === null ||
    response === undefined ||
    response.source !== "api" ||
    response.data === null
  ) {
    return { status: "not-read", reason: "api-unavailable" };
  }
  const parsed = readEnvelope(response.data);
  if (parsed.kind === "malformed") {
    return { status: "not-read", reason: BOARD_SHAPE_REASON };
  }
  if (parsed.kind === "refused") {
    return { status: "not-read", reason: parsed.reason };
  }
  const board = parsed.board;
  return { status: "listed", data: board, stale: isStale(board) };
}
