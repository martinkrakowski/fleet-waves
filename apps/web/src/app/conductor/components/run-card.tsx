"use client";

import Link from "next/link";
import { Chip } from "@fleet/ui";
import type { RunCardView, RunWouldActView } from "../map-runs";
import {
  formatLeaseSummary,
  formatParkSummary,
  formatSeatsByRole,
  formatWouldActLabel,
  stateBadgeKind,
  type StateBadgeKind,
} from "../run-board-view";
import styles from "../conductor.module.css";

/**
 * One read-only run card. Every state is shown as its word plus an explicit
 * icon (never colour alone), and dry-run `wouldAct` entries carry a distinct
 * `would <action>` label so they never read as executed actions.
 */

function stateIcon(kind: StateBadgeKind): string {
  switch (kind) {
    case "progress":
      return "M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z";
    case "gate":
      return "M8 2l6 3v4c0 3-2.5 5-6 5s-6-2-6-5V5l6-3Z";
    case "fix":
      return "M3 10l4-4m0 0 2-2 3 3-2 2-3-3ZM3 13h4";
    case "accept":
      return "M2 8l4 4 8-8";
    case "parked":
      return "M5 3h6v6l-3 3-3-3V3Z";
    case "ended":
      return "M4 3h8v10H4V3Zm2 3h4m-4 3h4";
  }
}

function stateClass(kind: StateBadgeKind): string {
  return styles[`state_${kind.replace(/ /g, "_")}`] ?? styles.stateChip;
}

function wouldActItem(entry: RunWouldActView) {
  return (
    <li key={entry.entryId} className={styles.wouldActItem}>
      <Chip tone="warn">dry run</Chip>
      <span className={styles.wouldActLabel}>
        {formatWouldActLabel(entry)}
      </span>
      {entry.reasonCode !== null ? (
        <span className={styles.wouldActReason}>{entry.reasonCode}</span>
      ) : null}
    </li>
  );
}

function attemptLink(run: RunCardView) {
  if (run.latestAttemptId === null) {
    return null;
  }
  return (
    <Link href={`/attempt?id=${run.latestAttemptId}`}>
      latest attempt {run.latestAttemptId}
    </Link>
  );
}

export function RunCard({ run }: { run: RunCardView }) {
  const badgeKind = stateBadgeKind(run.state);
  const park = formatParkSummary(run);
  const lease = formatLeaseSummary(run);
  return (
    <article className={styles.runCard}>
      <p className={styles.runCardState}>
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          className={styles.stateIcon}
        >
          <path d={stateIcon(badgeKind)} />
        </svg>
        <span className={stateClass(badgeKind)}>{run.state}</span>
        <span className={styles.runCardRound}>round {run.round}</span>
      </p>
      <p className={styles.runCardMeta}>
        <span className={styles.runCardId}>{run.runId}</span>
        <span>work order {run.workOrderId}</span>
        <span>base {run.baseBranch}</span>
        <span>tier {run.tier}</span>
        {run.prNumber !== null ? <span>pr {run.prNumber}</span> : null}
      </p>
      <p className={styles.runCardMeta}>
        {formatSeatsByRole(run.seatsByRole)}
      </p>
      {park !== null ? <p className={styles.runCardMeta}>{park}</p> : null}
      {run.stopMode !== null ? (
        <p className={styles.runCardMeta}>stop mode {run.stopMode}</p>
      ) : null}
      {run.pendingIntent !== null ? (
        <p className={styles.runCardMeta}>
          pending {run.pendingIntent.step} ({run.pendingIntent.reconciliation})
        </p>
      ) : null}
      {lease !== null ? <p className={styles.runCardMeta}>{lease}</p> : null}
      {run.wouldAct.length > 0 ? (
        <ul className={styles.wouldActList}>
          {run.wouldAct.map(wouldActItem)}
          {run.wouldActTruncated ? (
            <li className={styles.wouldActItem}>
              <span className={styles.wouldActLabel}>
                more dry-run summaries are recorded and not shown
              </span>
            </li>
          ) : null}
        </ul>
      ) : null}
      <p className={styles.runCardLinks}>
        <Link href={`/conductor?id=${run.runId}`}>detail</Link>
        {attemptLink(run)}
      </p>
    </article>
  );
}
