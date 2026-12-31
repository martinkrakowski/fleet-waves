/**
 * Server-side loader for the Board page's live data layer.
 *
 * Reads `GET /v1/board` once and decodes the work-board read model through
 * bounded snapshots. Only the fields the page renders are exposed; a fallback,
 * a refused envelope, a malformed payload or a throwing reader is `not-read`
 * and never live board data.
 */

import type { BoardQueryParams } from "../../lib/api/board";
import type { FleetWebApiClient } from "../../lib/api-client";
import {
  MAX_ARRAY_LENGTH,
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
const PLAN_REF_KEYS = ["kind", "projectId", "planId", "laneId"] as const;
const WORK_ORDER_REF_KEYS = [
  "kind",
  "projectId",
  "workOrderId",
] as const;
const DONE_MERGE_KEYS = [
  "via",
  "repository",
  "number",
  "headSha",
  "mergedAtIso",
  "firstSeenAtIso",
  "merger",
] as const;
const DONE_WORK_ORDER_KEYS = [
  "via",
  "workOrderId",
  "recordedAtIso",
] as const;
const OWNER_REASON_KEYS = [
  "origin",
  "id",
  "kind",
  "subject",
  "sinceIso",
] as const;
const SEAT_KEYS = ["role", "model", "source"] as const;
const REVIEW_COUNTS_KEYS = [
  "headSha",
  "result",
  "blocker",
  "major",
  "minor",
  "nit",
  "readAtIso",
] as const;
const PR_STATUS_KEYS = [
  "repository",
  "number",
  "state",
  "source",
  "asOfIso",
  "ciState",
  "title",
  "stale",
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
const WAIT_COUNTS_KEYS = ["blocked", "unknown", "clear"] as const;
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

export type BoardLaneRefView =
  | {
      readonly kind: "plan";
      readonly projectId: string;
      readonly planId: string;
      readonly laneId: string;
    }
  | {
      readonly kind: "work-order";
      readonly projectId: string;
      readonly workOrderId: string;
    };

export type BoardDoneFactView =
  | {
      readonly via: "merge-record";
      readonly repository: string;
      readonly number: number;
      readonly headSha: string;
      readonly mergedAtIso: string;
      readonly firstSeenAtIso: string;
      readonly merger: string;
    }
  | {
      readonly via: "work-order";
      readonly workOrderId: string;
      readonly recordedAtIso: string;
    };

export interface BoardOwnerReasonView {
  readonly origin: string;
  readonly id: string;
  readonly kind: string;
  readonly subject: string | null;
  readonly sinceIso: string;
}

export interface BoardSeatView {
  readonly role: string | null;
  readonly model: string | null;
  readonly source: string;
}

export interface BoardReviewCountsView {
  readonly headSha: string;
  readonly result?: string;
  readonly blocker: number;
  readonly major: number;
  readonly minor: number;
  readonly nit: number;
  readonly readAtIso: string;
}

export interface BoardPrStatusView {
  readonly repository: string;
  readonly number: number;
  readonly state: string;
  readonly source: string;
  readonly asOfIso: string | null;
  readonly ciState: string | null;
  readonly title: string | null;
  readonly stale: boolean;
}

export interface BoardBadgeView {
  readonly kind: string;
}

export interface BoardLaneView {
  readonly key: string;
  readonly ref: BoardLaneRefView;
  readonly label: string;
  readonly projectId: string;
  readonly planId: string | null;
  readonly planStatus: string;
  readonly tier: 0 | 1 | 2 | null;
  readonly scope: string | null;
  readonly packages: readonly string[];
  readonly workOrderIds: readonly string[];
  readonly started: boolean;
  readonly placement: string;
  readonly done: BoardDoneFactView | null;
  readonly waitingOn: readonly BoardOwnerReasonView[];
  readonly notRead: readonly BoardSourceReading[];
  readonly stepText: string | null;
  readonly seat: BoardSeatView | null;
  readonly round: number | null;
  readonly pullRequests: readonly BoardPrStatusView[];
  readonly reviewCounts: BoardReviewCountsView | null;
  readonly badges: readonly BoardBadgeView[];
  readonly waitCounts: {
    readonly blocked: number;
    readonly unknown: number;
    readonly clear: number;
  };
  readonly summary: string;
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

function readStrings(
  raw: unknown,
  maxLength: number = MAX_ARRAY_LENGTH,
): string[] | null {
  const items = snapshotPlainArray(raw, maxLength);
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
  if (source.reason === undefined || source.reason === null) {
    return {
      source: source.source,
      repository: source.repository,
      readAtIso: source.readAtIso,
      status: source.status,
      reason: null,
    };
  }
  if (!isString(source.reason)) return null;
  return {
    source: source.source,
    repository: source.repository,
    readAtIso: source.readAtIso,
    status: source.status,
    reason: source.reason,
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

function readLaneRef(raw: unknown): BoardLaneRefView | null {
  const plan = snapshotPlainRecord(raw, PLAN_REF_KEYS);
  if (
    plan !== null &&
    plan.kind === "plan" &&
    isString(plan.projectId) &&
    isString(plan.planId) &&
    isString(plan.laneId)
  ) {
    return {
      kind: "plan",
      projectId: plan.projectId,
      planId: plan.planId,
      laneId: plan.laneId,
    };
  }
  const workOrder = snapshotPlainRecord(raw, WORK_ORDER_REF_KEYS);
  if (
    workOrder !== null &&
    workOrder.kind === "work-order" &&
    isString(workOrder.projectId) &&
    isString(workOrder.workOrderId)
  ) {
    return {
      kind: "work-order",
      projectId: workOrder.projectId,
      workOrderId: workOrder.workOrderId,
    };
  }
  return null;
}

function readDoneFact(raw: unknown): BoardDoneFactView | null {
  const merge = snapshotPlainRecord(raw, DONE_MERGE_KEYS);
  if (merge !== null && merge.via === "merge-record") {
    if (
      !isString(merge.repository) ||
      !isCount(merge.number) ||
      !isString(merge.headSha) ||
      !isString(merge.mergedAtIso) ||
      !isString(merge.firstSeenAtIso) ||
      !isString(merge.merger)
    ) {
      return null;
    }
    return {
      via: "merge-record",
      repository: merge.repository,
      number: merge.number,
      headSha: merge.headSha,
      mergedAtIso: merge.mergedAtIso,
      firstSeenAtIso: merge.firstSeenAtIso,
      merger: merge.merger,
    };
  }
  const workOrder = snapshotPlainRecord(raw, DONE_WORK_ORDER_KEYS);
  if (
    workOrder !== null &&
    workOrder.via === "work-order" &&
    isString(workOrder.workOrderId) &&
    isString(workOrder.recordedAtIso)
  ) {
    return {
      via: "work-order",
      workOrderId: workOrder.workOrderId,
      recordedAtIso: workOrder.recordedAtIso,
    };
  }
  return null;
}

function readOwnerReason(raw: unknown): BoardOwnerReasonView | null {
  const reason = snapshotPlainRecord(raw, OWNER_REASON_KEYS);
  if (
    reason === null ||
    !isString(reason.origin) ||
    !isString(reason.id) ||
    !isString(reason.kind) ||
    !isNullableString(reason.subject) ||
    !isString(reason.sinceIso)
  ) {
    return null;
  }
  return {
    origin: reason.origin,
    id: reason.id,
    kind: reason.kind,
    subject: reason.subject,
    sinceIso: reason.sinceIso,
  };
}

function readOwnerReasons(raw: unknown): BoardOwnerReasonView[] | null {
  const items = snapshotPlainArray(raw);
  if (items === null) return null;
  const reasons: BoardOwnerReasonView[] = [];
  for (const item of items) {
    const reason = readOwnerReason(item);
    if (reason === null) return null;
    reasons.push(reason);
  }
  return reasons;
}

function readSeat(raw: unknown): BoardSeatView | null {
  const seat = snapshotPlainRecord(raw, SEAT_KEYS);
  if (
    seat === null ||
    !isNullableString(seat.role) ||
    !isNullableString(seat.model) ||
    !isString(seat.source)
  ) {
    return null;
  }
  return { role: seat.role, model: seat.model, source: seat.source };
}

function readReviewCounts(raw: unknown): BoardReviewCountsView | null {
  const counts = snapshotPlainRecord(raw, REVIEW_COUNTS_KEYS);
  if (
    counts === null ||
    !isString(counts.headSha) ||
    !isCount(counts.blocker) ||
    !isCount(counts.major) ||
    !isCount(counts.minor) ||
    !isCount(counts.nit) ||
    !isString(counts.readAtIso)
  ) {
    return null;
  }
  const base = {
    headSha: counts.headSha,
    blocker: counts.blocker,
    major: counts.major,
    minor: counts.minor,
    nit: counts.nit,
    readAtIso: counts.readAtIso,
  };
  if (counts.result === undefined) return base;
  if (!isString(counts.result)) return null;
  return { ...base, result: counts.result };
}

function readPrStatus(raw: unknown): BoardPrStatusView | null {
  const pr = snapshotPlainRecord(raw, PR_STATUS_KEYS);
  if (
    pr === null ||
    !isString(pr.repository) ||
    !isCount(pr.number) ||
    !isString(pr.state) ||
    !isString(pr.source) ||
    !isNullableString(pr.asOfIso) ||
    !isNullableString(pr.ciState) ||
    !isNullableString(pr.title) ||
    typeof pr.stale !== "boolean"
  ) {
    return null;
  }
  return {
    repository: pr.repository,
    number: pr.number,
    state: pr.state,
    source: pr.source,
    asOfIso: pr.asOfIso,
    ciState: pr.ciState,
    title: pr.title,
    stale: pr.stale,
  };
}

function readPrStatuses(raw: unknown): BoardPrStatusView[] | null {
  const items = snapshotPlainArray(raw);
  if (items === null) return null;
  const statuses: BoardPrStatusView[] = [];
  for (const item of items) {
    const status = readPrStatus(item);
    if (status === null) return null;
    statuses.push(status);
  }
  return statuses;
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

function readWaitCounts(raw: unknown): BoardLaneView["waitCounts"] | null {
  const counts = snapshotPlainRecord(raw, WAIT_COUNTS_KEYS);
  if (
    counts === null ||
    !isCount(counts.blocked) ||
    !isCount(counts.unknown) ||
    !isCount(counts.clear)
  ) {
    return null;
  }
  return {
    blocked: counts.blocked,
    unknown: counts.unknown,
    clear: counts.clear,
  };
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
  if (tier === undefined) return null;
  if (
    !isString(card.key) ||
    !isString(card.label) ||
    !isString(card.projectId) ||
    !isNullableString(card.planId) ||
    !isString(card.planStatus) ||
    !isNullableString(card.scope) ||
    typeof card.started !== "boolean" ||
    !isString(card.placement) ||
    !isNullableString(card.stepText) ||
    !isString(card.summary)
  ) {
    return null;
  }
  const ref = readLaneRef(card.ref);
  const packages = readStrings(card.packages);
  const workOrderIds = readStrings(card.workOrderIds);
  const waitingOn = readOwnerReasons(card.waitingOn);
  const notRead = readSourceList(card.notRead);
  const pullRequests = readPrStatuses(card.pullRequests);
  const badges = readBadges(card.badges);
  const waitCounts = readWaitCounts(card.waitCounts);
  if (
    ref === null ||
    packages === null ||
    workOrderIds === null ||
    waitingOn === null ||
    notRead === null ||
    pullRequests === null ||
    badges === null ||
    waitCounts === null
  ) {
    return null;
  }
  let done: BoardDoneFactView | null = null;
  if (card.done !== null) {
    done = readDoneFact(card.done);
    if (done === null) return null;
  }
  let seat: BoardSeatView | null = null;
  if (card.seat !== null) {
    seat = readSeat(card.seat);
    if (seat === null) return null;
  }
  let reviewCounts: BoardReviewCountsView | null = null;
  if (card.reviewCounts !== null) {
    reviewCounts = readReviewCounts(card.reviewCounts);
    if (reviewCounts === null) return null;
  }
  let round: number | null = null;
  if (card.round !== null) {
    if (!isCount(card.round)) return null;
    round = card.round;
  }
  return {
    key: card.key,
    ref,
    label: card.label,
    projectId: card.projectId,
    planId: card.planId,
    planStatus: card.planStatus,
    tier,
    scope: card.scope,
    packages,
    workOrderIds,
    started: card.started,
    placement: card.placement,
    done,
    waitingOn,
    notRead,
    stepText: card.stepText,
    seat,
    round,
    pullRequests,
    reviewCounts,
    badges,
    waitCounts,
    summary: card.summary,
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
  const inFlightKeys = readStrings(inFlight.keys, MAX_BOARD_LANES);
  const queuedKeys = readStrings(queued.keys, MAX_BOARD_LANES);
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

function readPolicy(raw: unknown): boolean {
  const policy = snapshotPlainRecord(raw, POLICY_KEYS);
  return (
    policy !== null &&
    isCount(policy.forgeStaleMinutes) &&
    isCount(policy.declarationTtlMinutes) &&
    isCount(policy.doneWindowDays)
  );
}

function readBoard(raw: unknown): BoardViewData | null {
  const board = snapshotPlainRecord(raw, WORK_BOARD_KEYS);
  if (board === null) return null;
  if (
    board.schemaVersion !== 2 ||
    !isString(board.readAtIso) ||
    !isString(board.doneCutoffIso) ||
    typeof board.complete !== "boolean" ||
    !readPolicy(board.policy)
  ) {
    return null;
  }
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
  return {
    readAtIso: board.readAtIso,
    doneCutoffIso: board.doneCutoffIso,
    complete: board.complete,
    sources,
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
  const stale =
    board.complete === false ||
    board.sources.some((source) => source.status !== "read");
  return { status: "listed", data: board, stale };
}
