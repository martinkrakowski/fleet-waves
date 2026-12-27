/**
 * What the console page decides from a snapshot: which rows the filters leave,
 * what stands in place of missing rows, and when a scroll ends following.
 */

import {
  filterTailEvents,
  type ConsolePhase,
  type TailBuffer,
  type TailEventKind,
  type TailRow,
} from "./console-view";

/** The page's filters; an empty value leaves everything. */
export interface RowFilter {
  readonly attemptId: string;
  readonly kind: TailEventKind | "";
}

/** The end counts as reached while the view is at most this far above it. */
const END_TOLERANCE_PX = 24;

/**
 * Whether a scroll means that the reader left the end. Rows that arrive make
 * the gap below the view grow without moving it, so only a move upwards counts.
 */
export function leavesEnd(previousTop: number, top: number, gap: number): boolean {
  return top < previousTop && gap > END_TOLERANCE_PX;
}

function isFiltering(filter: RowFilter): boolean {
  return filter.attemptId !== "" || filter.kind !== "";
}

/** A marker says that rows are missing or that a stream stopped; a filter must not hide that. */
function isMarkerFor(row: TailRow, attemptId: string): boolean {
  if (row.type === "control") {
    return attemptId === "" || row.target === null || row.target.id === attemptId;
  }
  return row.type === "dropped";
}

/**
 * The rows to show, in their order: the tail rows that match, the marker of
 * dropped rows, and the controls of the chosen attempt or of all of them.
 */
export function visibleRows(buffer: TailBuffer, filter: RowFilter): readonly TailRow[] {
  if (!isFiltering(filter)) {
    return buffer.rows;
  }
  const matched = new Set<TailRow>(
    filterTailEvents(buffer, {
      attemptId: filter.attemptId === "" ? undefined : filter.attemptId,
      kind: filter.kind === "" ? undefined : filter.kind,
    }),
  );
  return buffer.rows.filter((row) => matched.has(row) || isMarkerFor(row, filter.attemptId));
}

export interface RowsNotice {
  readonly title: string;
  readonly description: string;
}

/** What to say when there is no row to read, or null when there is one. */
export function describeMissingRows(
  phase: ConsolePhase,
  buffer: TailBuffer | null,
  filter: RowFilter,
): RowsNotice | null {
  const ended = phase === "ended" ? "Every attempt has ended; no further row will come." : null;
  if (buffer === null) {
    return {
      title: "No rows held",
      description: ended ?? "The stream has not reported a readable row yet.",
    };
  }
  if (buffer.rows.length === 0) {
    return {
      title: "No rows",
      description: ended ?? "Rows appear here as the stream delivers them.",
    };
  }
  if (!isFiltering(filter) || visibleRows(buffer, filter).some((row) => row.type === "tail")) {
    return null;
  }
  return {
    title: "No rows match these filters",
    description: ended ?? "Matching rows appear here as the stream delivers them.",
  };
}
