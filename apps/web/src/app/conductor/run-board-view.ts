/**
 * Pure view helpers for the six-column run board. No wire access and no
 * React: every function is deterministic so the board renders the same list
 * of runs the server read, only grouped and labelled.
 */

import type { RunCardView, RunWouldActView, RunJournalEntryView } from "./map-runs";

/** The six board columns, in display order. */
export const BOARD_COLUMNS = [
  "implement",
  "gate and review",
  "fix",
  "accept and merge",
  "parked",
  "ended",
] as const;

export type BoardColumn = (typeof BOARD_COLUMNS)[number];

const COLUMN_OF_STATE: Record<string, BoardColumn> = {
  ready: "implement",
  dispatching: "implement",
  running: "implement",
  collecting: "implement",
  gating: "gate and review",
  "brief-check": "gate and review",
  "code-review": "gate and review",
  "seat-failed": "fix",
  fixing: "fix",
  accepting: "accept and merge",
  "awaiting-premerge": "accept and merge",
  "opening-pr": "accept and merge",
  pushing: "accept and merge",
  "watching-ci": "accept and merge",
  merging: "accept and merge",
  parked: "parked",
  merged: "ended",
  stopped: "ended",
};

/** The board column a run state belongs to (every declared state is mapped). */
export function columnOfState(state: string): BoardColumn {
  return COLUMN_OF_STATE[state] ?? "implement";
}

function titleize(column: string): string {
  return column.charAt(0).toUpperCase() + column.slice(1);
}

/** The column's display title: each word capitalised. */
export function columnTitle(column: BoardColumn): string {
  return titleize(column);
}

/** Group the runs once, into the six columns in display order. */
export function groupRunsByColumn(
  runs: readonly RunCardView[],
): Readonly<Record<BoardColumn, readonly RunCardView[]>> {
  const grouped: Record<BoardColumn, RunCardView[]> = {
    implement: [],
    "gate and review": [],
    fix: [],
    "accept and merge": [],
    parked: [],
    ended: [],
  };
  for (const run of runs) {
    grouped[columnOfState(run.state)].push(run);
  }
  return grouped;
}

/** How a run's state chip is styled: the column family the state belongs to. */
export type StateBadgeKind =
  | "progress"
  | "gate"
  | "fix"
  | "accept"
  | "parked"
  | "ended";

const BADGE_KIND_OF_COLUMN: Record<BoardColumn, StateBadgeKind> = {
  implement: "progress",
  "gate and review": "gate",
  fix: "fix",
  "accept and merge": "accept",
  parked: "parked",
  ended: "ended",
};

export function stateBadgeKind(state: string): StateBadgeKind {
  return BADGE_KIND_OF_COLUMN[columnOfState(state)];
}

function seatLabel(role: string, seat: RunCardView["seatsByRole"]["fix"]): string {
  return seat === null ? `${role} none` : `${role} ${seat.model}`;
}

/** The three roles' latest seats on one line, `none` where empty. */
export function formatSeatsByRole(
  seatsByRole: RunCardView["seatsByRole"],
): string {
  return [
    seatLabel("first-pass", seatsByRole["first-pass"]),
    seatLabel("fix", seatsByRole.fix),
    seatLabel("review", seatsByRole.review),
  ].join(" · ");
}

/** Why the run is parked and where it returns to. */
export function formatParkSummary(run: RunCardView): string | null {
  if (run.parked === null) {
    return null;
  }
  const qualifier =
    run.parked.qualifier === null ? "" : ` (${run.parked.qualifier})`;
  const detail = run.parkDetail === null ? "" : ` · ${run.parkDetail}`;
  return `parked ${run.parked.reason}${qualifier} from ${run.parked.parkedFrom}${detail}`;
}

/** Who holds the run's lease and whether it has lapsed. */
export function formatLeaseSummary(run: RunCardView): string | null {
  if (run.lease === null) {
    return null;
  }
  const holder = run.lease.holderId ?? "unheld";
  if (run.lease.lapsed) {
    return `lease ${holder} · lapsed`;
  }
  return `lease ${holder} · until ${run.lease.leaseUntilIso}`;
}

/** A dry-run summary's distinct label: `would <action>`, never an executed verb. */
export function formatWouldActLabel(entry: RunWouldActView): string {
  const action = entry.step ?? entry.keyKind;
  const round = entry.round === null ? "" : ` (r${entry.round})`;
  return `would ${action}${round}`;
}

/** One journal entry's one-line label, marking dry-run entries distinctly. */
export function formatJournalEntryLabel(entry: RunJournalEntryView): string {
  const action = entry.step ?? entry.keyKind ?? "unknown";
  const outcome = entry.outcome ?? "open";
  const would = entry.isWouldAct ? " (would)" : "";
  return `${entry.kind} ${action} · ${outcome}${would}`;
}

/**
 * The board's empty-state message: distinct between "nothing recorded" and
 * "everything is filtered out", and `null` when there are visible runs.
 */
export function formatEmptyBoardMessage(
  totalRuns: number,
  visibleRuns: number,
): string | null {
  if (totalRuns === 0) {
    return "No runs recorded.";
  }
  if (visibleRuns === 0) {
    return `Nothing matches this filter: ${totalRuns} runs are recorded; the filter hides them.`;
  }
  return null;
}
