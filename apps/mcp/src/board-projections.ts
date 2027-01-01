// Pure allow-list projections for the work board and one board lane
// (MX5b-a; MCP plan §3.7). Each function reads the parsed JSON `result` of
// `GET /v1/board` / `GET /v1/board/lane` defensively and returns only the
// fields named in the work order; everything else is dropped, also when a
// newer API sends more. Wrong types become null (never coerced) or leave the
// list; enum fields accept only the domain's tokens. A refusal keeps the code
// of its own route and its reason; a lane ref is read only from ids that
// cannot name a path. Never returned: the `path` of a `shared-file` or `brief`
// subject, `summary`, `clearedByText`, pull request titles, `scope`,
// `packages`, `seat`, badges, owner items, `policy` and the wait `tree`.
// These functions never throw.
import { Buffer } from "node:buffer";
import { MAX_RESULT_BYTES } from "./envelope.js";

export const MAX_BOARD_CARDS = 200;
export const MAX_LANE_GUARDS = 100;
export const MAX_LANE_CHAINS = 20;
export const MAX_CHAIN_STEPS = 50;
export const MAX_LANE_UNBLOCKS = 100;
export const MAX_SOURCES = 100;
export const MAX_CARD_WORK_ORDER_IDS = 20;
export const MAX_CARD_PULL_REQUESTS = 10;
/** A longer string is never returned; it becomes null, never a cut text. */
export const MAX_TEXT_CHARS = 1_024;

const BOARD_SOURCES = [
  "plans", "work-orders", "attempts", "runs", "declarations", "pr-links", "link-conflicts",
  "merge-records", "forge-observation", "owner-items", "questions", "attention", "review-evidence",
  "reservations", "project-profiles", "brief-reads", "installation",
];
const SOURCE_STATUS = ["read", "not-read"];
const SOURCE_REASONS = ["quarantined", "unavailable", "not-configured", "not-on-this-installation", "permission"];
const WAIT_REASONS = [
  "after-not-done", "after-unresolved", "after-dropped", "package-occupied", "shared-file-held",
  "exclusive-order", "owner-decision", "project-lane-cap", "capacity", "seat", "brief", "cycle-in-records",
];
const GUARD_STATES = ["blocked", "unknown", "clear"];
const CLEARED_BY_KINDS = ["done", "holder-ends", "owner", "release", "record", "edit", "read", "integrity"];
const SUBJECT_KINDS = [
  "lane", "package", "shared-file", "project-slots", "capacity", "seat", "brief", "owner-item",
  "plan-decision", "plan", "cycle",
];
const PLACEMENTS = ["done", "waiting", "in-flight", "queued", "dropped", "deferred"];
const STEP_KINDS = [
  "run", "run-stopped", "attempt-live", "pr-closed-without-merge", "between-steps", "pr-open",
  "pr-merged-unrecorded", "pr-merge-not-observed", "declared", "declaration-lapsed", "dropped-after-start",
];
const PR_STATES = ["open", "closed", "merged", "not-observed", "not-read"];
const CI_STATES = ["pending", "passed", "failed", "unknown"];
const LANE_COLUMNS = ["done", "in-flight", "queued", "waiting", "dropped", "deferred", "unresolved", "not-read"];
const VERDICTS = ["blocked", "unchecked-only", "ready"];
const NO_WAITS = ["started", "done", "dropped", "deferred"];
const CHAIN_HEADS = [
  "started", "waiting-on-owner", "blocked-by-resource", "unchecked-only", "dropped", "unresolved", "cycle", "cap",
];
/** The board read's own refusal codes; any other code is not one of this route's. */
const BOARD_REFUSAL_CODES = ["invalid-request", "clock", "invalid-policy", "unreadable-facts"];
/** The lane read's own refusal codes; any other code is not one of this route's. */
const LANE_REFUSAL_CODES = [
  "invalid-request", "malformed-ref", "short-label-ref", "ambiguous-ref", "invalid-board",
];

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_TEXT_CHARS ? value : null;
}

function asEnum(value: unknown, allowed: readonly string[]): string | null {
  return typeof value === "string" && allowed.includes(value) ? value : null;
}

function asInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function asTier(value: unknown): 0 | 1 | 2 | null {
  return value === 0 || value === 1 || value === 2 ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** An array-like object where an array is declared reads as no list at all. */
function asList(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function listLength(value: unknown): number {
  return asList(value)?.length ?? 0;
}

function readList<T>(value: unknown, max: number, map: (entry: unknown) => T | null): { items: T[]; cut: boolean } {
  const list = asList(value);
  if (list === null) return { items: [], cut: false };
  const items: T[] = [];
  const read = Math.min(list.length, max);
  for (let i = 0; i < read; i += 1) {
    const item = map(list[i]);
    if (item !== null) items.push(item);
  }
  return { items, cut: list.length > max };
}

/**
 * One id of a lane reference: plain text that cannot name a path. A reference
 * is built from these ids, so an id with a separator, whitespace or a
 * traversal is never echoed. `forbidTraversal` is the domain's own rule: a
 * plan id and a project id may not carry `..`, a work-order id may.
 */
function asRefId(value: unknown, forbidTraversal: boolean): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TEXT_CHARS) return null;
  if (value.includes("/") || value.includes("\\") || /\s/.test(value)) return null;
  if (forbidTraversal && value.includes("..")) return null;
  return value;
}

/**
 * The text of a lane ref: `<projectId>/<planId>/<laneId>` or `wo:<workOrderId>`;
 * anything else is null. Every id of the ref is checked, the work order's
 * project id included, so a malformed ref never becomes path-shaped text.
 */
function refText(value: unknown): string | null {
  const ref = asRecord(value);
  if (ref === null) return null;
  if (ref.kind === "plan") {
    const projectId = asRefId(ref.projectId, true);
    const planId = asRefId(ref.planId, true);
    const laneId = asRefId(ref.laneId, true);
    if (projectId === null || planId === null || laneId === null) return null;
    const text = `${projectId}/${planId}/${laneId}`;
    return text.length > MAX_TEXT_CHARS ? null : text;
  }
  if (ref.kind === "work-order") {
    const projectId = asRefId(ref.projectId, true);
    const workOrderId = asRefId(ref.workOrderId, false);
    if (projectId === null || workOrderId === null) return null;
    const text = `wo:${workOrderId}`;
    return text.length > MAX_TEXT_CHARS ? null : text;
  }
  return null;
}

export interface ProjectedSource {
  readonly source: string | null; readonly repository: string | null;
  readonly status: string | null; readonly reason: string | null;
}

function projectSource(value: unknown): ProjectedSource | null {
  const source = asRecord(value);
  if (source === null) return null;
  return {
    source: asEnum(source.source, BOARD_SOURCES),
    repository: asString(source.repository),
    status: asEnum(source.status, SOURCE_STATUS),
    reason: asEnum(source.reason, SOURCE_REASONS),
  };
}

function readSources(value: unknown): { sources: ProjectedSource[]; cut: boolean } {
  const read = readList(value, MAX_SOURCES, projectSource);
  return { sources: read.items, cut: read.cut };
}

export interface ProjectedSubject {
  readonly kind: string | null; readonly lane: string | null; readonly id: string | null;
}

function projectSubject(value: unknown): ProjectedSubject {
  const subject = asRecord(value);
  if (subject === null) return { kind: null, lane: null, id: null };
  const kind = asEnum(subject.kind, SUBJECT_KINDS);
  // The lane the subject names, by its kind: `lane` waits on its lane,
  // `package` and `shared-file` are held by theirs, every other kind has none.
  let glance: unknown = null;
  if (kind === "lane") glance = subject.lane;
  else if (kind === "package" || kind === "shared-file") glance = subject.heldBy;
  const lane = refText(asRecord(glance)?.ref);
  let id: string | null = null;
  if (kind === "package") id = asString(subject.name);
  else if (kind === "owner-item") id = asString(subject.itemId);
  else if (kind === "plan-decision") id = asString(subject.decisionId);
  else if (kind === "plan") id = asString(subject.planId);
  return { kind, lane, id };
}

export interface ProjectedGuard {
  readonly reason: string | null; readonly state: string | null;
  readonly clearedBy: string | null; readonly subject: ProjectedSubject;
}

function projectGuard(value: unknown): ProjectedGuard | null {
  const guard = asRecord(value);
  if (guard === null) return null;
  return {
    reason: asEnum(guard.reason, WAIT_REASONS),
    state: asEnum(guard.state, GUARD_STATES),
    clearedBy: asEnum(asRecord(guard.clearedBy)?.kind, CLEARED_BY_KINDS),
    subject: projectSubject(guard.subject),
  };
}

export interface ProjectedPullRequest {
  readonly repository: string | null; readonly number: number | null; readonly state: string | null;
  readonly ciState: string | null; readonly stale: boolean | null;
}

function projectPullRequest(value: unknown): ProjectedPullRequest | null {
  const pr = asRecord(value);
  if (pr === null) return null;
  return {
    repository: asString(pr.repository),
    number: asInt(pr.number, 1),
    state: asEnum(pr.state, PR_STATES),
    ciState: asEnum(pr.ciState, CI_STATES),
    stale: asBoolean(pr.stale),
  };
}

export interface ProjectedCard {
  readonly ref: string | null;
  readonly projectId: string | null;
  readonly planId: string | null;
  readonly label: string | null;
  readonly placement: string | null;
  readonly tier: 0 | 1 | 2 | null;
  readonly round: number | null;
  readonly step: string | null;
  readonly workOrderIds: string[];
  readonly pullRequests: ProjectedPullRequest[];
  readonly waitCounts: {
    readonly blocked: number | null;
    readonly unknown: number | null;
    readonly clear: number | null;
  } | null;
  readonly firstBlocker: ProjectedGuard | null;
}

/** The key of a card is the text of its lane ref: it is returned only when every id in it passes `asRefId`. */
function keyText(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_TEXT_CHARS) return null;
  if (value.startsWith("wo:")) return asRefId(value.slice(3), false) === null ? null : value;
  const ids = value.split("/");
  return ids.length === 3 && ids.every((id) => asRefId(id, true) !== null) ? value : null;
}

/** A work-order id beside its card, checked like the same id in a ref. */
function workOrderId(value: unknown): string | null {
  return asRefId(value, false);
}

function readCard(value: unknown): { card: ProjectedCard; cut: boolean } | null {
  const card = asRecord(value);
  if (card === null) return null;
  const workOrders = readList(card.workOrderIds, MAX_CARD_WORK_ORDER_IDS, workOrderId);
  const pullRequests = readList(card.pullRequests, MAX_CARD_PULL_REQUESTS, projectPullRequest);
  const counts = asRecord(card.waitCounts);
  return {
    card: {
      ref: keyText(card.key),
      projectId: asRefId(card.projectId, true),
      planId: asRefId(card.planId, true),
      label: asString(card.label),
      placement: asEnum(card.placement, PLACEMENTS),
      tier: asTier(card.tier),
      round: asInt(card.round),
      step: asEnum(asRecord(card.step)?.kind, STEP_KINDS),
      workOrderIds: workOrders.items,
      pullRequests: pullRequests.items,
      waitCounts: counts
        ? { blocked: asInt(counts.blocked), unknown: asInt(counts.unknown), clear: asInt(counts.clear) }
        : null,
      firstBlocker: projectGuard(card.firstBlocker),
    },
    cut: workOrders.cut || pullRequests.cut,
  };
}

export interface ProjectedChain {
  readonly length: number | null; readonly atLeast: boolean | null;
  readonly head: string | null; readonly lanes: (string | null)[];
}

function readChain(value: unknown): { chain: ProjectedChain; cut: boolean } | null {
  const chain = asRecord(value);
  if (chain === null) return null;
  const stepList = asList(chain.lanes);
  const read = Math.min(stepList?.length ?? 0, MAX_CHAIN_STEPS);
  const lanes: (string | null)[] = [];
  for (let i = 0; i < read; i += 1) {
    const step = asRecord(stepList?.[i]);
    if (step !== null) lanes.push(refText(asRecord(step.lane)?.ref));
  }
  return {
    chain: {
      length: asInt(chain.length),
      atLeast: asBoolean(chain.atLeast),
      head: asEnum(asRecord(chain.head)?.kind, CHAIN_HEADS),
      lanes,
    },
    cut: (stepList?.length ?? 0) > MAX_CHAIN_STEPS,
  };
}

export interface ProjectedUnblock {
  readonly ref: string | null; readonly label: string | null; readonly column: string | null;
}

function projectUnblock(value: unknown): ProjectedUnblock | null {
  const glance = asRecord(value);
  if (glance === null) return null;
  return {
    ref: refText(glance.ref),
    label: asString(glance.label),
    column: asEnum(glance.column, LANE_COLUMNS),
  };
}

/** Keep a result inside the 256 KiB printed-text cap by dropping trailing list entries. */
function capOutput<T extends { truncated: boolean }>(result: T, lists: unknown[][]): T {
  let truncated = result.truncated;
  const size = () => Buffer.byteLength(JSON.stringify({ ...result, truncated }, null, 2), "utf8");
  while (size() > MAX_RESULT_BYTES) {
    const list = lists.find((item) => item.length > 0);
    if (list === undefined) break;
    list.pop();
    truncated = true;
  }
  return { ...result, truncated };
}

/** The answer of a refusal: its code and reason, and nothing else. */
export interface RefusedProjection {
  readonly outcome: "refused";
  readonly code: string | null;
  readonly reason: string | null;
}

/** The answer for anything that is neither a read nor a refusal. */
export interface UnknownProjection {
  readonly outcome: "unknown";
  readonly code: null;
  readonly reason: null;
}

export type WorkBoardProjection =
  | {
      readonly outcome: "read";
      readonly schemaVersion: number | null;
      readonly readAtIso: string | null;
      readonly complete: boolean | null;
      readonly sources: ProjectedSource[];
      readonly columns: {
        readonly done: number;
        readonly doneHidden: number | null;
        readonly waiting: number;
        readonly inFlight: number;
        readonly queued: number;
      };
      readonly cards: ProjectedCard[];
      readonly totalCards: number;
      readonly truncated: boolean;
    }
  | RefusedProjection
  | UnknownProjection;

const PROJECTED_PLACEMENTS = new Set(["waiting", "in-flight", "queued"]);

/**
 * The answer of a refusal: its code and its reason, and nothing else. The
 * code is one of the route's own codes; any other text (a code of the other
 * route, a newer token, a server path) is not echoed.
 */
function refusal(value: unknown, codes: readonly string[]): RefusedProjection | null {
  const record = asRecord(value);
  if (record?.outcome !== "refused") return null;
  return { outcome: "refused", code: asEnum(record.code, codes), reason: asString(record.reason) };
}

/** Project the `GET /v1/board` result. */
export function projectWorkBoard(result: unknown): WorkBoardProjection {
  const refused = refusal(result, BOARD_REFUSAL_CODES);
  if (refused !== null) return refused;
  const record = asRecord(result);
  const board = asRecord(record?.board);
  if (record?.outcome !== "read" || board === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  const sourceRead = readSources(board.sources);
  const columns = asRecord(board.columns);
  const done = asRecord(columns?.done);
  const waiting = asRecord(columns?.waiting);
  const inFlight = asRecord(columns?.inFlight);
  const queued = asRecord(columns?.queued);
  const placed: Record<string, unknown>[] = [];
  for (const raw of asList(board.lanes) ?? []) {
    const lane = asRecord(raw);
    if (lane !== null && PROJECTED_PLACEMENTS.has(asEnum(lane.placement, PLACEMENTS) ?? "")) {
      placed.push(lane);
    }
  }
  const totalCards = placed.length;
  const cards: ProjectedCard[] = [];
  let truncated = totalCards > MAX_BOARD_CARDS || sourceRead.cut;
  for (let i = 0; i < Math.min(totalCards, MAX_BOARD_CARDS); i += 1) {
    const entry = readCard(placed[i]);
    if (entry === null) continue;
    cards.push(entry.card);
    truncated = truncated || entry.cut;
  }
  return capOutput(
    {
      outcome: "read" as const,
      schemaVersion: asInt(board.schemaVersion, 0),
      readAtIso: asString(board.readAtIso),
      complete: asBoolean(board.complete),
      sources: sourceRead.sources,
      columns: {
        done: listLength(done?.entries),
        doneHidden: asInt(done?.hiddenByWindow),
        waiting: listLength(waiting?.entries),
        inFlight: listLength(inFlight?.keys),
        queued: listLength(queued?.keys),
      },
      cards,
      totalCards,
      truncated,
    },
    [cards, sourceRead.sources],
  );
}

export type BoardLaneProjection =
  | {
      readonly outcome: "read";
      readonly schemaVersion: number | null;
      readonly readAtIso: string | null;
      readonly card: ProjectedCard | null;
      readonly verdict: string | null;
      readonly noWaits: string | null;
      readonly waitsOn: ProjectedGuard[];
      readonly chains: ProjectedChain[];
      readonly unblocks: ProjectedUnblock[];
      readonly sources: ProjectedSource[];
      readonly truncated: boolean;
    }
  | RefusedProjection
  | UnknownProjection;

/** Project the `GET /v1/board/lane` result. */
export function projectBoardLane(result: unknown): BoardLaneProjection {
  const refused = refusal(result, LANE_REFUSAL_CODES);
  if (refused !== null) return refused;
  const record = asRecord(result);
  const view = asRecord(record?.boardLane);
  if (record?.outcome !== "read" || view === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  const waits = asRecord(view.waits);
  const guards = readList(waits?.guards, MAX_LANE_GUARDS, projectGuard);
  const chainRead = readList(waits?.chains, MAX_LANE_CHAINS, readChain);
  const chains: ProjectedChain[] = [];
  let chainsCut = chainRead.cut;
  for (const entry of chainRead.items) {
    chains.push(entry.chain);
    chainsCut = chainsCut || entry.cut;
  }
  const unblocks = readList(view.unblocks, MAX_LANE_UNBLOCKS, projectUnblock);
  const sources = readSources(view.sources);
  const cardRead = readCard(view.card);
  const truncated =
    asRecord(waits?.truncated)?.nodeCap === true ||
    guards.cut ||
    chainsCut ||
    unblocks.cut ||
    sources.cut ||
    (cardRead?.cut ?? false);
  return capOutput(
    {
      outcome: "read" as const,
      schemaVersion: asInt(view.schemaVersion, 0),
      readAtIso: asString(view.readAtIso),
      card: cardRead === null ? null : cardRead.card,
      verdict: waits === null ? null : asEnum(waits.verdict, VERDICTS),
      noWaits: asEnum(view.noWaits, NO_WAITS),
      waitsOn: guards.items,
      chains,
      unblocks: unblocks.items,
      sources: sources.sources,
      truncated,
    },
    [guards.items, chains, unblocks.items, sources.sources],
  );
}
