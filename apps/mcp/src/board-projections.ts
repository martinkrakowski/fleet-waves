// Pure allow-list projections for the work board and one board lane
// (MX5b-a; MCP plan §3.7). Each function reads the parsed JSON `result` of
// `GET /v1/board` / `GET /v1/board/lane` defensively and returns only the
// fields named in the work order; everything else is dropped, also when a
// newer API sends more. A wrong type is never coerced — it becomes null, or
// the entry is left out of a list. No file path and no host name leaves
// through a tool: the `path` of a `shared-file` or `brief` subject,
// `summary`, `clearedByText`, pull request titles, `scope`, `packages`,
// `seat`, badges, owner items, `policy` and the wait `tree` are never
// projected. These functions never throw and never touch the network, the
// filesystem or the process.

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

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_TEXT_CHARS ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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

/** The text of a lane ref: `<projectId>/<planId>/<laneId>` or `wo:<workOrderId>`; anything else is null. */
function refText(value: unknown): string | null {
  const ref = asRecord(value);
  if (ref === null) {
    return null;
  }
  if (ref.kind === "plan") {
    const projectId = asString(ref.projectId);
    const planId = asString(ref.planId);
    const laneId = asString(ref.laneId);
    if (projectId === null || planId === null || laneId === null) {
      return null;
    }
    const text = `${projectId}/${planId}/${laneId}`;
    return text.length > MAX_TEXT_CHARS ? null : text;
  }
  if (ref.kind === "work-order") {
    const workOrderId = asString(ref.workOrderId);
    if (workOrderId === null) {
      return null;
    }
    const text = `wo:${workOrderId}`;
    return text.length > MAX_TEXT_CHARS ? null : text;
  }
  return null;
}

export interface ProjectedSource {
  readonly source: string | null;
  readonly repository: string | null;
  readonly status: string | null;
  readonly reason: string | null;
}

function projectSource(value: unknown): ProjectedSource {
  const source = asRecord(value);
  return {
    source: asString(source?.source),
    repository: asString(source?.repository),
    status: asString(source?.status),
    reason: asString(source?.reason),
  };
}

/** The `sources` list, read up to `MAX_SOURCES`; `cut` says whether it was longer. */
function readSources(value: unknown): { sources: ProjectedSource[]; cut: boolean } {
  const list = asList(value);
  if (list === null) {
    return { sources: [], cut: false };
  }
  const read = Math.min(list.length, MAX_SOURCES);
  const sources: ProjectedSource[] = [];
  for (let i = 0; i < read; i += 1) {
    const entry = asRecord(list[i]);
    if (entry !== null) {
      sources.push(projectSource(entry));
    }
  }
  return { sources, cut: list.length > MAX_SOURCES };
}

export interface ProjectedSubject {
  readonly kind: string | null;
  readonly lane: string | null;
  readonly id: string | null;
}

function projectSubject(value: unknown): ProjectedSubject {
  const subject = asRecord(value);
  if (subject === null) {
    return { kind: null, lane: null, id: null };
  }
  const kind = asString(subject.kind);
  // The lane the subject names: the glance it waits on, held or held by.
  const glance = asRecord(subject.lane) ?? asRecord(subject.heldBy);
  const lane = glance === null ? null : refText(glance.ref);
  // The identity the subject carries, by its kind; every other kind has none.
  let id: string | null = null;
  if (kind === "package") {
    id = asString(subject.name);
  } else if (kind === "owner-item") {
    id = asString(subject.itemId);
  } else if (kind === "plan-decision") {
    id = asString(subject.decisionId);
  } else if (kind === "plan") {
    id = asString(subject.planId);
  }
  return { kind, lane, id };
}

export interface ProjectedGuard {
  readonly reason: string | null;
  readonly state: string | null;
  readonly clearedBy: string | null;
  readonly subject: ProjectedSubject;
}

/** Project one guard. Dropped: `clearedByText`, `sources`, `unreadBeside`, and the `path` of a `shared-file` or `brief` subject. */
function projectGuard(value: unknown): ProjectedGuard {
  const guard = asRecord(value);
  return {
    reason: asString(guard?.reason),
    state: asString(guard?.state),
    clearedBy: asString(asRecord(guard?.clearedBy)?.kind),
    subject: projectSubject(guard?.subject),
  };
}

export interface ProjectedPullRequest {
  readonly repository: string | null;
  readonly number: number | null;
  readonly state: string | null;
  readonly ciState: string | null;
  readonly stale: boolean | null;
}

export interface ProjectedCard {
  readonly ref: string | null;
  readonly projectId: string | null;
  readonly planId: string | null;
  readonly label: string | null;
  readonly placement: string | null;
  readonly tier: number | null;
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

/** Project one card. Dropped: `key`'s ref object, `planStatus`, `scope`, `packages`, `started`, `done`, `waitingOn`, `notRead`, the step beyond its `kind`, `stepText`, `seat`, `reviewCounts`, `badges`, `waitsOn` and `summary`. */
function readCard(value: unknown): { card: ProjectedCard; cut: boolean } | null {
  const card = asRecord(value);
  if (card === null) {
    return null;
  }
  const workOrderList = asList(card.workOrderIds);
  const readWorkOrders = Math.min(workOrderList?.length ?? 0, MAX_CARD_WORK_ORDER_IDS);
  const workOrderIds: string[] = [];
  for (let i = 0; i < readWorkOrders; i += 1) {
    const id = asString(workOrderList?.[i]);
    if (id !== null) {
      workOrderIds.push(id);
    }
  }
  const pullRequestList = asList(card.pullRequests);
  const readPullRequests = Math.min(pullRequestList?.length ?? 0, MAX_CARD_PULL_REQUESTS);
  const pullRequests: ProjectedPullRequest[] = [];
  for (let i = 0; i < readPullRequests; i += 1) {
    const pullRequest = asRecord(pullRequestList?.[i]);
    if (pullRequest !== null) {
      pullRequests.push({
        repository: asString(pullRequest.repository),
        number: asNumber(pullRequest.number),
        state: asString(pullRequest.state),
        ciState: asString(pullRequest.ciState),
        stale: asBoolean(pullRequest.stale),
      });
    }
  }
  const waitCounts = asRecord(card.waitCounts);
  const firstBlocker = asRecord(card.firstBlocker);
  const step = asRecord(card.step);
  return {
    card: {
      ref: asString(card.key),
      projectId: asString(card.projectId),
      planId: asString(card.planId),
      label: asString(card.label),
      placement: asString(card.placement),
      tier: asNumber(card.tier),
      round: asNumber(card.round),
      step: step === null ? null : asString(step.kind),
      workOrderIds,
      pullRequests,
      waitCounts: waitCounts
        ? {
            blocked: asNumber(waitCounts.blocked),
            unknown: asNumber(waitCounts.unknown),
            clear: asNumber(waitCounts.clear),
          }
        : null,
      firstBlocker: firstBlocker === null ? null : projectGuard(firstBlocker),
    },
    cut:
      (workOrderList?.length ?? 0) > MAX_CARD_WORK_ORDER_IDS ||
      (pullRequestList?.length ?? 0) > MAX_CARD_PULL_REQUESTS,
  };
}

export interface ProjectedChain {
  readonly length: number | null;
  readonly atLeast: boolean | null;
  readonly head: string | null;
  readonly lanes: (string | null)[];
}

/** Project one wait chain: the `kind` of its head and the ref texts of its steps. */
function readChain(value: unknown): { chain: ProjectedChain; cut: boolean } | null {
  const chain = asRecord(value);
  if (chain === null) {
    return null;
  }
  const stepList = asList(chain.lanes);
  const readSteps = Math.min(stepList?.length ?? 0, MAX_CHAIN_STEPS);
  const lanes: (string | null)[] = [];
  for (let i = 0; i < readSteps; i += 1) {
    const step = asRecord(stepList?.[i]);
    if (step !== null) {
      lanes.push(refText(asRecord(step.lane)?.ref));
    }
  }
  return {
    chain: {
      length: asNumber(chain.length),
      atLeast: asBoolean(chain.atLeast),
      head: asString(asRecord(chain.head)?.kind),
      lanes,
    },
    cut: (stepList?.length ?? 0) > MAX_CHAIN_STEPS,
  };
}

export interface ProjectedUnblock {
  readonly ref: string | null;
  readonly label: string | null;
  readonly column: string | null;
}

function readUnblocks(value: unknown): {
  unblocks: ProjectedUnblock[];
  cut: boolean;
} {
  const list = asList(value);
  if (list === null) {
    return { unblocks: [], cut: false };
  }
  const read = Math.min(list.length, MAX_LANE_UNBLOCKS);
  const unblocks: ProjectedUnblock[] = [];
  for (let i = 0; i < read; i += 1) {
    const glance = asRecord(list[i]);
    if (glance === null) {
      continue;
    }
    unblocks.push({
      ref: refText(glance.ref),
      label: asString(glance.label),
      column: asString(glance.column),
    });
  }
  return { unblocks, cut: list.length > MAX_LANE_UNBLOCKS };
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
 * Project the `GET /v1/board` result. The cards hold only the `waiting`,
 * `in-flight` and `queued` placements, in the order of the board;
 * `totalCards` counts those before the limit. Dropped: `policy`,
 * `doneCutoffIso`, the column records behind their counts, `ownerItems`,
 * and every card field not listed above.
 */
export function projectWorkBoard(result: unknown): WorkBoardProjection {
  const record = asRecord(result);
  if (record === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  if (record.outcome === "refused") {
    return {
      outcome: "refused",
      code: asString(record.code),
      reason: asString(record.reason),
    };
  }
  const board = asRecord(record.board);
  if (record.outcome !== "read" || board === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  const sources = readSources(board.sources);
  const columns = asRecord(board.columns);
  const doneColumn = asRecord(columns?.done);
  const waitingColumn = asRecord(columns?.waiting);
  const inFlightColumn = asRecord(columns?.inFlight);
  const queuedColumn = asRecord(columns?.queued);
  const laneList = asList(board.lanes) ?? [];
  // The filtered placements, in the order of the board; done, dropped and
  // deferred lanes never reach the cards.
  const placed: Record<string, unknown>[] = [];
  for (const raw of laneList) {
    const lane = asRecord(raw);
    if (lane !== null && PROJECTED_PLACEMENTS.has(asString(lane.placement) ?? "")) {
      placed.push(lane);
    }
  }
  const totalCards = placed.length;
  const read = Math.min(totalCards, MAX_BOARD_CARDS);
  const cards: ProjectedCard[] = [];
  let truncated = totalCards > MAX_BOARD_CARDS || sources.cut;
  for (let i = 0; i < read; i += 1) {
    const entry = readCard(placed[i]);
    if (entry === null) {
      continue;
    }
    cards.push(entry.card);
    truncated = truncated || entry.cut;
  }
  return {
    outcome: "read",
    schemaVersion: asNumber(board.schemaVersion),
    readAtIso: asString(board.readAtIso),
    complete: asBoolean(board.complete),
    sources: sources.sources,
    columns: {
      done: listLength(doneColumn?.entries),
      doneHidden: asNumber(doneColumn?.hiddenByWindow),
      waiting: listLength(waitingColumn?.entries),
      inFlight: listLength(inFlightColumn?.keys),
      queued: listLength(queuedColumn?.keys),
    },
    cards,
    totalCards,
    truncated,
  };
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

/**
 * Project the `GET /v1/board/lane` result. Verdict, guards and chains are
 * inside `waits`, which is null when the lane waits for nothing. Dropped:
 * `waits.summary`, `waits.counts`, `waits.firstBlocker`, the wait `tree`,
 * every head field beyond its `kind`, and every glance field beyond `ref`,
 * `label` and `column`.
 */
export function projectBoardLane(result: unknown): BoardLaneProjection {
  const record = asRecord(result);
  if (record === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  if (record.outcome === "refused") {
    return {
      outcome: "refused",
      code: asString(record.code),
      reason: asString(record.reason),
    };
  }
  const view = asRecord(record.boardLane);
  if (record.outcome !== "read" || view === null) {
    return { outcome: "unknown", code: null, reason: null };
  }
  const waits = asRecord(view.waits);
  const guardList = waits === null ? null : asList(waits.guards);
  const readGuards = Math.min(guardList?.length ?? 0, MAX_LANE_GUARDS);
  const waitsOn: ProjectedGuard[] = [];
  for (let i = 0; i < readGuards; i += 1) {
    const guard = asRecord(guardList?.[i]);
    if (guard !== null) {
      waitsOn.push(projectGuard(guard));
    }
  }
  const chainList = waits === null ? null : asList(waits.chains);
  const readChains = Math.min(chainList?.length ?? 0, MAX_LANE_CHAINS);
  const chains: ProjectedChain[] = [];
  let chainsCut = (chainList?.length ?? 0) > MAX_LANE_CHAINS;
  for (let i = 0; i < readChains; i += 1) {
    const entry = readChain(chainList?.[i]);
    if (entry !== null) {
      chains.push(entry.chain);
      chainsCut = chainsCut || entry.cut;
    }
  }
  const unblocks = readUnblocks(view.unblocks);
  const sources = readSources(view.sources);
  const cardRead = readCard(view.card);
  const truncated =
    asRecord(waits?.truncated)?.nodeCap === true ||
    (guardList?.length ?? 0) > MAX_LANE_GUARDS ||
    chainsCut ||
    unblocks.cut ||
    sources.cut ||
    (cardRead?.cut ?? false);
  return {
    outcome: "read",
    schemaVersion: asNumber(view.schemaVersion),
    readAtIso: asString(view.readAtIso),
    card: cardRead === null ? null : cardRead.card,
    verdict: waits === null ? null : asString(waits.verdict),
    noWaits: asString(view.noWaits),
    waitsOn,
    chains,
    unblocks: unblocks.unblocks,
    sources: sources.sources,
    truncated,
  };
}
