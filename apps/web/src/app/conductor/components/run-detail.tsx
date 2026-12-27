"use client";

import Link from "next/link";
import { Banner, EmptyState } from "@fleet/ui";
import { useAutoRefresh } from "../../lanes/use-auto-refresh";
import type { RunDetailData } from "../live";
import {
  formatJournalEntryLabel,
  formatParkSummary,
  formatSeatsByRole,
} from "../run-board-view";
import { RunCard } from "./run-card";
import { WatchPanel } from "./watch-panel";
import styles from "../conductor.module.css";

/**
 * The single-run detail at `/conductor?id=<runId>`. Read-only: the run card,
 * the halt and driver-lease banners, and the bounded run journal. Dry-run
 * (`isWouldAct`) journal entries render with a distinct badge so they never
 * read as executed actions.
 */

function haltedTitle(halt: string): string {
  if (halt === "unreadable") {
    return "Halt marker unreadable — treated as halted";
  }
  return "Conductor halted";
}

function detailBanners(data: RunDetailData & { view: "listed" }) {
  return (
    <>
      {data.halt !== "clear" ? (
        <Banner tone="warn" title={haltedTitle(data.halt)}>
          <p>The run is still shown, read-only.</p>
        </Banner>
      ) : null}
      {data.driverLeaseLapsed === true ? (
        <Banner
          tone="warn"
          title="Driver lease lapsed"
        >
          <p>
            The driver lease has lapsed: nothing below was refreshed by the
            driver, read-only.
          </p>
        </Banner>
      ) : null}
    </>
  );
}

function journalList(data: RunDetailData & { view: "listed" }) {
  if (data.journal.length === 0) {
    return <EmptyState title="No journal entries recorded." />;
  }
  return (
    <>
      <ol className={styles.journalList}>
        {data.journal.map((entry) => (
          <li
            key={entry.entryId}
            className={
              entry.isWouldAct
                ? styles.journalEntryWould
                : styles.journalEntry
            }
          >
            {entry.isWouldAct ? (
              <span className={styles.badge}>dry run</span>
            ) : null}
            <span className={styles.journalLabel}>
              {formatJournalEntryLabel(entry)}
            </span>
            {entry.detail !== null ? (
              <span className={styles.journalDetail}>{entry.detail}</span>
            ) : null}
          </li>
        ))}
      </ol>
      {data.journalTruncated ? (
        <p className={styles.unreadable}>
          the journal list is truncated; not every recorded entry is shown
        </p>
      ) : null}
    </>
  );
}

function listedView(data: RunDetailData & { view: "listed" }) {
  const park = formatParkSummary(data.run);
  return (
    <>
      {detailBanners(data)}
      <RunCard run={data.run} />
      {park !== null ? (
        <p className={styles.detailRow}>{park}</p>
      ) : null}
      <p className={styles.detailRow}>
        {formatSeatsByRole(data.run.seatsByRole)}
      </p>
      <section aria-label="Run journal">
        <h2 className={styles.hostHeading}>Run journal</h2>
        {journalList(data)}
      </section>
      <WatchPanel runId={data.run.runId} configured={data.source === "api"} />
    </>
  );
}

function readFailureBanner(
  tone: "warn" | "danger",
  title: string,
  reason: string,
) {
  return (
    <Banner tone={tone} title={title}>
      <p aria-live="polite">{reason}</p>
    </Banner>
  );
}

function detailBody(data: RunDetailData) {
  switch (data.view) {
    case "listed":
      return listedView(data);
    case "not-found":
      return <EmptyState title="No run is recorded under that id." />;
    case "unknown":
      return readFailureBanner("warn", "Run store unreadable", data.reason);
    case "error":
      return readFailureBanner("danger", "Read failed", data.reason);
    case "not-configured":
      return (
        <Banner tone="neutral" title="api boundary is not configured">
          <p>
            The run was not read: the API boundary is not configured on this
            station, so there is no sample run detail.
          </p>
        </Banner>
      );
  }
}

export function RunDetail({ data }: { data: RunDetailData }) {
  useAutoRefresh(data.source, data.fallbackReason);
  return (
    <div className={styles.page}>
      <p className={styles.meta}>{`read ${data.observedAtIso}`}</p>
      {detailBody(data)}
      <p className={styles.runCardLinks}>
        <Link href="/conductor">back to the run board</Link>
      </p>
    </div>
  );
}
