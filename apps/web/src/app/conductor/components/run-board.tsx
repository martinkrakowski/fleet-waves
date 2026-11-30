"use client";

import { useState } from "react";
import { EmptyState, Select } from "@fleet/ui";
import type { RunCardView } from "../map-runs";
import {
  BOARD_COLUMNS,
  columnTitle,
  formatEmptyBoardMessage,
  groupRunsByColumn,
  type BoardColumn,
} from "../run-board-view";
import { RunCard } from "./run-card";
import styles from "../conductor.module.css";

/**
 * The read-only six-column run board. The column filter and its Select are
 * view controls: they change what this view shows and nothing else, and no
 * control here mutates a run.
 */

type ColumnFilter = BoardColumn | "all";

function columnRuns(
  grouped: Readonly<Record<BoardColumn, readonly RunCardView[]>>,
  filter: ColumnFilter,
): readonly RunCardView[] {
  if (filter === "all") {
    return BOARD_COLUMNS.flatMap((column) => grouped[column]);
  }
  return grouped[filter];
}

export function RunBoard({
  runs,
  runsTruncated,
}: {
  runs: readonly RunCardView[];
  runsTruncated: boolean;
}) {
  const [columnFilter, setColumnFilter] = useState<ColumnFilter>("all");
  const grouped = groupRunsByColumn(runs);
  const shown = columnRuns(grouped, columnFilter);
  const emptyMessage = formatEmptyBoardMessage(runs.length, shown.length);
  const visibleColumns: readonly BoardColumn[] =
    columnFilter === "all" ? BOARD_COLUMNS : [columnFilter];

  return (
    <section className={styles.runBoardSection} aria-label="Run board">
      <h2 className={styles.hostHeading}>Run board</h2>
      <div className={styles.tools}>
        <Select
          label="Board column"
          inline
          value={columnFilter}
          onChange={(e) => setColumnFilter(e.target.value as ColumnFilter)}
          aria-label="run board column filter"
        >
          <option value="all">all</option>
          {BOARD_COLUMNS.map((column) => (
            <option key={column} value={column}>
              {columnTitle(column)}
            </option>
          ))}
        </Select>
        {runsTruncated ? (
          <p className={styles.unreadable}>
            the board list is truncated; not every recorded run is shown
          </p>
        ) : null}
      </div>
      {emptyMessage !== null ? (
        <EmptyState title={emptyMessage} />
      ) : (
        <div className={styles.runBoard}>
          {visibleColumns.map((column) => (
            <div key={column} className={styles.runBoardColumn}>
              <h3 className={styles.runBoardColumnTitle}>
                {columnTitle(column)}
                <span className={styles.runBoardCount}>
                  {grouped[column].length}
                </span>
              </h3>
              <div className={styles.runBoardColumnBody}>
                {grouped[column].map((run) => (
                  <RunCard key={run.runId} run={run} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
