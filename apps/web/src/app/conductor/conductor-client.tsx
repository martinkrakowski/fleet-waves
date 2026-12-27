"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Banner, EmptyState, PageHeader, RouteChip, Select } from "@fleet/ui";
import type { ConductorData } from "./live";
import type { ScheduleRowView, ScheduleView } from "./map-schedule";
import {
  PLACEMENT_FILTERS,
  capNote,
  filterRows,
  type PlacementFilter,
} from "./schedule-view";
import { useAutoRefresh } from "../lanes/use-auto-refresh";
import { CapGauge } from "./components/cap-gauge";
import { ConcurrencyStrip } from "./components/concurrency-strip";
import { HaltControl } from "./components/halt-control";
import { PassList } from "./components/pass-list";
import { ReaperFindingsPanel } from "./components/reaper-findings-panel";
import { RunBoard } from "./components/run-board";
import { ScheduleBoard } from "./components/schedule-board";
import { SessionStrip } from "./components/session-strip";
import { WatchPanel } from "./components/watch-panel";
import styles from "./conductor.module.css";

function haltedBannerTitle(halt: string): string {
  if (halt === "unreadable") {
    return "Halt marker unreadable — treated as halted";
  }
  return "Conductor halted";
}

function actions(data: ConductorData, liveCount: number): ReactNode {
  if (data.view === "listed") {
    return (
      <RouteChip>
        live · GET /v1/runs · GET /v1/runs/passes · {liveCount} live
      </RouteChip>
    );
  }
  if (data.view === "error") {
    return <RouteChip variant="gap">error · not read</RouteChip>;
  }
  if (data.view === "unknown") {
    return <RouteChip variant="gap">unknown · not read</RouteChip>;
  }
  return <RouteChip variant="gap">not configured · not read</RouteChip>;
}

function unreadBanner(data: ConductorData): ReactNode {
  if (data.view === "error") {
    return (
      <Banner tone="danger" title="Read failed">
        <p>{data.reason}</p>
      </Banner>
    );
  }
  if (data.view === "unknown") {
    return (
      <Banner tone="warn" title="Run store unreadable">
        <p>{data.reason}</p>
      </Banner>
    );
  }
  return (
    <Banner tone="neutral" title="api boundary is not configured">
      <p>
        No rows were read: the API boundary is not configured on this station,
        so there is no sample list of live runs.
      </p>
    </Banner>
  );
}

function scheduleList(
  schedule: ScheduleView,
  rows: readonly ScheduleRowView[],
  onCompleted: () => void,
): ReactNode {
  if (schedule.rows.length === 0) {
    return <EmptyState title="No live runs." />;
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title={`Nothing matches this filter: ${schedule.rows.length} runs are live; the filter hides them.`}
      />
    );
  }
  return (
    <ScheduleBoard
      visibleRows={rows}
      hosts={schedule.hosts}
      onCompleted={onCompleted}
    />
  );
}

/**
 * The read-only run watch selector of the board. Selecting a run, clearing
 * the selection and closing the panel are view controls of this browser
 * tab: no confirmation is asked, no server state changes, and no polling
 * runs until an operator picks a run. The panel is a separate component so
 * this stays the only new top-level view function of the board.
 */
function watchSection(
  runs: readonly { readonly runId: string }[],
  configured: boolean,
  watchedRunId: string | null,
  setWatchedRunId: (value: string | null) => void,
): ReactNode {
  return (
    <section aria-label="Run watch" className={styles.runBoardSection}>
      <h2 className={styles.hostHeading}>Run watch</h2>
      <div className={styles.tools}>
        <Select
          label="Watch run"
          inline
          value={watchedRunId ?? ""}
          onChange={(e) => setWatchedRunId(e.target.value || null)}
          aria-label="watch run selector"
        >
          <option value="">no run selected</option>
          {runs.map((run) => (
            <option key={run.runId} value={run.runId}>
              {run.runId}
            </option>
          ))}
        </Select>
      </div>
      <p className={styles.watchMeta}>
        Selecting a run only starts this browser tab's read-only poll of it;
        the server log is untouched, and this view is not a server record.
      </p>
      {watchedRunId === null ? null : (
        <WatchPanel
          runId={watchedRunId}
          configured={configured}
          onClose={() => setWatchedRunId(null)}
        />
      )}
    </section>
  );
}

export function ConductorClient({ data }: { data: ConductorData }) {
  const router = useRouter();
  const refresh = () => router.refresh();
  useAutoRefresh(data.source, data.fallbackReason);
  const [placementFilter, setPlacementFilter] = useState<PlacementFilter>("all");
  const [watchedRunId, setWatchedRunId] = useState<string | null>(null);

  const schedule = data.view === "listed" ? data.schedule : null;
  const rows = schedule === null ? [] : filterRows(schedule.rows, placementFilter);

  let body: ReactNode;
  if (data.view !== "listed" || schedule === null) {
    body = unreadBanner(data);
  } else {
    body = (
      <>
        {schedule.halt !== "clear" ? (
          <Banner tone="warn" title={haltedBannerTitle(schedule.halt)}>
            <p>The run list below is still shown, read-only.</p>
          </Banner>
        ) : null}
        {schedule.driverLeaseLapsed === true ? (
          <Banner tone="warn" title="Driver lease lapsed">
            <p>
              The driver lease has lapsed: the lists below were not refreshed
              by the driver, read-only.
            </p>
          </Banner>
        ) : null}
        <CapGauge admission={schedule.admission} />
        <div className={styles.tools}>
          <Select
            label="Placement"
            inline
            value={placementFilter}
            onChange={(e) =>
              setPlacementFilter(e.target.value as PlacementFilter)
            }
            aria-label="placement filter"
          >
            {PLACEMENT_FILTERS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </Select>
          <HaltControl halt={schedule.halt} onCompleted={refresh} />
        </div>
        {scheduleList(schedule, rows, refresh)}
        <RunBoard runs={data.runs} runsTruncated={data.runsTruncated} />
        <SessionStrip
          marks={schedule.sessionStarts}
          truncated={schedule.truncated}
          dispatchStaggerMs={schedule.caps?.dispatchStaggerMs ?? null}
        />
        <ConcurrencyStrip
          reservations={[
            {
              atIso: data.observedAtIso,
              held:
                schedule.admission.active + schedule.admission.inFlight,
            },
          ]}
          passes={data.passes.passes}
          sessionMarks={schedule.sessionStarts}
          truncated={data.passes.truncated}
          dispatchStaggerMs={schedule.caps?.dispatchStaggerMs ?? null}
        />
        <PassList passes={data.passes} />
        <ReaperFindingsPanel findings={data.findings} />
      </>
    );
  }

  const liveCount =
    schedule === null ? 0 : filterRows(schedule.rows, "all").length;

  return (
    <div className={styles.page}>
      <PageHeader
        title="Conductor"
        description="Live picture of the conductor's runs: who holds a host slot, which package keys they own and how full admission is. Halting the conductor and stopping a run are offered here and each requires an explicit confirmation before it writes anything."
        actions={actions(data, liveCount)}
      />
      <p className={styles.meta}>
        {schedule === null ? null : (
          <>
            {`read ${data.observedAtIso} · `}
            <span aria-live="polite">{capNote(schedule)}</span>
          </>
        )}
      </p>
      {body}
      {data.view === "listed"
        ? watchSection(
            data.runs,
            data.source === "api",
            watchedRunId,
            setWatchedRunId,
          )
        : null}
    </div>
  );
}
