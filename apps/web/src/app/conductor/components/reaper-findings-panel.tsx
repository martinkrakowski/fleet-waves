"use client";

import { useState } from "react";
import {
  EmptyState,
  Select,
  Table,
  TableContainer,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
} from "@fleet/ui";
import type {
  ReaperFindingRecord,
  ReaperFindingsView,
  ReaperSummaryView,
} from "../map-reaper-findings";
import styles from "../conductor.module.css";

const ACTION_FILTERS = ["all", "report", "repair", "wait"] as const;

type ActionFilter = (typeof ACTION_FILTERS)[number];

function filterFindings(
  findings: readonly ReaperFindingRecord[],
  filter: ActionFilter,
): readonly ReaperFindingRecord[] {
  if (filter === "all") {
    return findings;
  }
  return findings.filter((finding) => finding.action === filter);
}

/** The unresolved removals, named only when there are any. */
function unresolvedText(summary: ReaperSummaryView): string {
  const { unresolvedCount } = summary.removed24h;
  return unresolvedCount > 0 ? ` (${unresolvedCount} unresolved)` : "";
}

/**
 * The summary counts, read-only: the open merged-worktree findings, the open
 * disk-pressure findings and the removals of the last 24 hours. A summary that
 * was not read is said so, and no count is guessed for it.
 */
function SummaryBadges({ summary }: { summary: ReaperSummaryView | null }) {
  return (
    <div
      className={styles.passAttention}
      role="group"
      aria-label="Reaper summary"
    >
      {summary === null ? (
        <p className={styles.findingsNote}>summary not read</p>
      ) : (
        <>
          <span className={styles.badge}>
            open merged-worktree: {summary.openMergedWorktreeCount}
          </span>
          <span className={styles.badge}>
            open disk-pressure: {summary.openDiskPressureCount}
          </span>
          <span className={styles.badge}>
            removed in 24h: {summary.removed24h.count}
            {unresolvedText(summary)}
          </span>
        </>
      )}
    </div>
  );
}

function FindingsTable({
  findings,
}: {
  findings: readonly ReaperFindingRecord[];
}) {
  return (
    <TableContainer className={styles.boardWrap}>
      <Table aria-label="Open reaper findings">
        <Thead>
          <Tr>
            <Th>Kind</Th>
            <Th>Subject</Th>
            <Th>Sightings</Th>
            <Th>Action</Th>
          </Tr>
        </Thead>
        <Tbody>
          {findings.map((finding) => (
            <Tr key={finding.findingId}>
              <Td mono data-label="Kind">
                {finding.kind}
              </Td>
              <Td mono data-label="Subject">
                {finding.subject}
              </Td>
              <Td mono data-label="Sightings">
                {finding.sightings}
              </Td>
              <Td mono data-label="Action">
                {finding.action}
              </Td>
            </Tr>
          ))}
        </Tbody>
      </Table>
    </TableContainer>
  );
}

/**
 * Read-only table of the open reaper findings. The action filter changes only
 * what this view shows; repairs stay in the CLI (`conductor reap`).
 */
export function ReaperFindingsPanel({
  findings,
}: {
  findings: ReaperFindingsView;
}) {
  const [actionFilter, setActionFilter] = useState<ActionFilter>("all");

  if (findings.store === "unreadable") {
    return (
      <section className={styles.findingsSection} aria-label="Reaper findings">
        <h2 className={styles.hostHeading}>Reaper findings</h2>
        <p className={styles.findingsNote}>
          This panel is read-only: repairs stay in the CLI (conductor reap).
        </p>
        <SummaryBadges summary={findings.summary} />
        <p className={styles.unreadable}>
          The reaper findings store is unreadable ({findings.reason}) — no
          findings are shown.
        </p>
      </section>
    );
  }

  const visible = filterFindings(findings.findings, actionFilter);

  return (
    <section className={styles.findingsSection} aria-label="Reaper findings">
      <h2 className={styles.hostHeading}>Reaper findings</h2>
      <p className={styles.findingsNote}>
        This panel is read-only: repairs stay in the CLI (conductor reap).
      </p>
      <SummaryBadges summary={findings.summary} />
      {findings.findings.length === 0 ? (
        <EmptyState title="No open reaper findings." />
      ) : (
        <>
          <div className={styles.tools}>
            <Select
              label="Action"
              inline
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value as ActionFilter)}
              aria-label="reaper findings action filter"
            >
              {ACTION_FILTERS.map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </Select>
          </div>
          {findings.truncated ? (
            <p className={styles.findingsNote}>
              Older findings were cut: only {findings.findings.length} of{" "}
              {findings.total} are shown.
            </p>
          ) : null}
          {visible.length === 0 ? (
            <p className={styles.findingsNote}>
              Nothing matches this filter: {findings.findings.length} findings
              are listed; the filter hides them.
            </p>
          ) : (
            <FindingsTable findings={visible} />
          )}
        </>
      )}
    </section>
  );
}
