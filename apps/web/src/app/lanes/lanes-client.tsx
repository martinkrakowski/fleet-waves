"use client";

import { useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  PageHeader,
  RouteChip,
  Switch
} from "@fleet/ui";
import type { LanesData } from "./live";
import type { QuestionSummary } from "../questions/summary";
import { STATE_ORDER, kpiScopeNote, summary, woOf } from "./derive";
import {
  NOT_CONFIGURED_REASON,
  shouldSubscribe,
  useAutoRefresh,
} from "./use-auto-refresh";
import { useChangeSignals } from "./use-change-signals";
import { offlineNotice, rememberLive, resolveLastKnown } from "./offline-state";
import { LanesKpiRow } from "./components/lanes-kpi-row";
import { LanesToolbar } from "./components/lanes-toolbar";
import { LaneRow } from "./components/lane-row";
import { CapacityCard } from "./components/capacity-card";
import { AttentionCard } from "./components/attention-card";
import { OptimizerView } from "./components/optimizer-view";
import type { OptimizerPlanView } from "./map-optimizer";
import styles from "./lanes.module.css";

export function LanesClient({
  data,
  questions,
  plan,
}: {
  data: LanesData;
  questions: QuestionSummary;
  /**
   * The optimizer plan, when a source serves one: the repository's own plan
   * shape, so a plan that exists is shown as the optimizer computed it and
   * not rejected as malformed. An absent plan is not an empty plan: the
   * panel says that no plan is available.
   */
  plan?: OptimizerPlanView | null;
}) {
  useAutoRefresh(data.source, data.fallbackReason);
  useChangeSignals({ enabled: shouldSubscribe(data.source, data.fallbackReason) });
  const [lastKnown, setLastKnown] = useState<LanesData | null>(() =>
    rememberLive(data, null),
  );
  const remembered = rememberLive(data, lastKnown);
  if (remembered !== lastKnown) {
    setLastKnown(remembered);
  }
  const { shown, stale, reason } = resolveLastKnown(data, remembered);
  const [showEnded, setShowEnded] = useState(true);
  const [stateFilter, setStateFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const project = useSearchParams().get("project") ?? "";

  const rows = shown.attempts
    .filter((a) => !project || woOf(a, shown.workOrders).project === project)
    .filter((a) => showEnded || a.capacity !== "released")
    .filter((a) => !stateFilter || summary(a)[0] === stateFilter)
    .sort((x, y) => {
      const s = STATE_ORDER[summary(x)[0]] - STATE_ORDER[summary(y)[0]];
      if (s) return s;
      return (y.startedAt ?? y.queuedAt ?? "").localeCompare(
        x.startedAt ?? x.queuedAt ?? ""
      );
    });
  const scopedCount = shown.attempts.filter(
    (a) => !project || woOf(a, shown.workOrders).project === project
  ).length;

  const queued = shown.attempts.filter((a) => a.capacity === "pending").length;
  const unknown = shown.attempts.filter((a) => summary(a)[0] === "unknown").length;
  const blocked = shown.attempts.filter((a) => summary(a)[0] === "blocked").length;
  const heldAttempts = shown.attempts
    .filter((a) => a.capacity === "held")
    .sort((x, y) => (x.slot ?? 0) - (y.slot ?? 0));
  const pendingAttempts = shown.attempts
    .filter((a) => a.capacity === "pending")
    .sort((x, y) => (x.queuedAt ?? "").localeCompare(y.queuedAt ?? ""));

  let chip: ReactNode;
  if (stale) {
    chip = (
      <RouteChip variant="gap">
        offline · last known · {shown.total} recorded
        {shown.truncated ? ` · showing ${shown.attempts.length}` : ""}
      </RouteChip>
    );
  } else if (shown.source === "api") {
    chip = (
      <RouteChip>
        live · GET /v1/attempts · {shown.total} recorded
        {shown.truncated ? ` · showing ${shown.attempts.length}` : ""}
      </RouteChip>
    );
  } else {
    chip = <RouteChip variant="gap">fixture · {data.fallbackReason}</RouteChip>;
  }

  let meta: string;
  if (stale) {
    meta = `${offlineNotice(shown.observedAtIso, Date.parse(data.observedAtIso))} · ${reason ?? "the API did not answer"}`;
  } else if (shown.source === "api") {
    meta = `Recorded state, not runner observations · read ${shown.observedAtIso} · refreshes on change signals · 30 s poll as fallback`;
  } else {
    meta = `Sample data, not this station · read ${shown.observedAtIso}${
      shown.fallbackReason !== NOT_CONFIGURED_REASON
        ? " · the API did not answer; retrying every 30 s"
        : ""
    }`;
  }

  return (
    <div className={styles.page} data-contained-scroll>
      <PageHeader
        title="Lanes"
        description={
          <>
            Attempts for <b>every project</b>, five runner facts kept apart. A
            branch is not an attempt; a fix is a fresh attempt on the same work
            order. <b>Unknown</b> holds its slot until the runner answers — it
            is never read as idle, never as a pass. The state word is derived,
            and labelled as derived.
          </>
        }
        actions={chip}
      />
      <p className={styles.meta}>{meta}</p>
      <LanesKpiRow
        queued={queued}
        unknown={unknown}
        blocked={blocked}
        held={heldAttempts.length}
        slots={shown.capacity?.slots ?? null}
        host={shown.capacity?.host ?? null}
        port={shown.capacity?.port ?? null}
        queuedAll={pendingAttempts.length}
        scopeNote={kpiScopeNote(
          shown.total,
          shown.attempts.length,
          shown.truncated
        )}
      />
      <LanesToolbar
        stateFilter={stateFilter}
        onStateFilterChange={setStateFilter}
        shown={rows.length}
        scopedCount={scopedCount}
      />
      <div className={`row col-8-4 ${styles.board}`}>
        <Card className={styles.lanewrap}>
          <CardHeader
            title={project || "All projects"}
            actions={
              <div className={styles.headerActions}>
                <Switch
                  checked={showEnded}
                  onChange={setShowEnded}
                  label="Show ended"
                />
                <span className={styles.meta}>
                  {rows.length} lane{rows.length === 1 ? "" : "s"}
                </span>
              </div>
            }
          />
          <CardBody
            className={styles.laneScroll}
            tabIndex={0}
            role="region"
            aria-label="Lanes"
          >
            <div role="status" aria-live="polite">
              {stale && (
                <p className={styles.staleNote}>
                  Offline, showing the last known lanes. Links are disabled while offline.
                </p>
              )}
            </div>
            {rows.length > 0 ? (
              <ul
                className={stale ? `${styles.lanes} ${styles.stale}` : styles.lanes}
              >
                {rows.map((a) => (
                  <LaneRow
                    key={a.id}
                    attempt={a}
                    workOrders={shown.workOrders}
                    attempts={shown.attempts}
                    selected={selectedId === a.id}
                    onSelect={() =>
                      setSelectedId((cur) => (cur === a.id ? null : a.id))
                    }
                    offline={stale}
                  />
                ))}
              </ul>
            ) : (
              <EmptyState
                title="Nothing matches this filter — that is not “nothing running”."
                description={
                  <>
                    {scopedCount} lane{scopedCount === 1 ? "" : "s"} in scope
                    for {project || "every project"}; the state filter or the
                    show-ended toggle hides the rest. A capped or offline
                    station is a note like this one, never an empty list.
                  </>
                }
              />
            )}
          </CardBody>
        </Card>
        <div
          className={styles.rail}
          tabIndex={0}
          role="region"
          aria-label="Attention"
        >
          <div className={stale ? styles.stale : undefined}>
            <CapacityCard
              heldAttempts={heldAttempts}
              pendingAttempts={pendingAttempts}
              capacity={shown.capacity}
              offline={stale}
            />
          </div>
          <OptimizerView plan={plan} />
          <AttentionCard attempts={shown.attempts} questions={questions} />
        </div>
      </div>
    </div>
  );
}
