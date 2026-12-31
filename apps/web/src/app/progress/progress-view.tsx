import type { CSSProperties } from "react";
import { Badge, Banner, EmptyState, PageHeader, RouteChip } from "@fleet/ui";
import type {
  ProgressCounts,
  ProgressData,
  ProgressRow,
  ProgressRowStatus,
  ProgressSourceReading,
} from "./live";

const STALE_NOTICE =
  "This progress view is incomplete: one or more sources or active projects could not be read, so the figures below are partial.";

const PAGE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-4)",
  minWidth: 0,
};
const LIST: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-3)",
};
const ROW: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
  border: "1px solid var(--border-color)",
  borderRadius: "var(--radius-card)",
  padding: "var(--space-3)",
  minWidth: 0,
  overflowWrap: "anywhere",
};
const HEADING: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "var(--space-2)",
};
const TITLE: CSSProperties = { fontWeight: 500 };
const PERCENT: CSSProperties = { fontFamily: "var(--font-mono)" };
const MUTED: CSSProperties = {
  color: "var(--text-faint)",
  fontSize: "0.8rem",
  margin: 0,
};
const COUNTS: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-3)",
  margin: 0,
  fontSize: "0.8rem",
};
const COUNT_ITEM: CSSProperties = { display: "flex", gap: "4px" };
const PLANS: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-2)",
  listStyle: "none",
  margin: 0,
  padding: 0,
};
const NOTICES: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};

const COUNT_LABELS: readonly (readonly [keyof ProgressCounts, string])[] = [
  ["merged", "merged"],
  ["inFlight", "in flight"],
  ["parked", "parked"],
  ["queued", "queued"],
  ["excluded", "excluded"],
  ["rollup", "rollup"],
  ["totalCounted", "total counted"],
];

function badgeKind(status: ProgressRowStatus): "accepted" | "blocked" | "unknown" {
  if (status === "ready") return "accepted";
  if (status === "no-units") return "blocked";
  return "unknown";
}

function readingText(reading: ProgressSourceReading): string {
  if (reading.reason === null) return `${reading.source}: not read`;
  return `${reading.source}: ${reading.reason}`;
}

function CountList({ counts }: { counts: ProgressCounts }) {
  return (
    <dl style={COUNTS}>
      {COUNT_LABELS.map(([key, label]) => (
        <div key={key} style={COUNT_ITEM}>
          <dt>{label}</dt>
          <dd className="mono">{counts[key]}</dd>
        </div>
      ))}
    </dl>
  );
}

function ProgressRowItem({ row }: { row: ProgressRow }) {
  const percent =
    row.percentDone !== null && row.status !== "not-read"
      ? `${row.percentDone}%`
      : null;
  return (
    <li style={ROW}>
      <div style={HEADING}>
        <strong style={TITLE}>{row.title}</strong>
        <Badge kind={badgeKind(row.status)}>{row.status}</Badge>
        {percent !== null ? <span style={PERCENT}>{percent}</span> : null}
      </div>
      <p style={MUTED}>
        {row.featureSetId === null
          ? "no feature set · plans without a feature set"
          : `feature set ${row.featureSetId}`}
      </p>
      {row.counts !== null ? <CountList counts={row.counts} /> : null}
      {row.unlinkedMergedCount !== null ? (
        <p style={MUTED}>unlinked merged: {row.unlinkedMergedCount}</p>
      ) : null}
      {row.planIds.length > 0 ? (
        <ul style={PLANS} aria-label="Plans">
          {row.planIds.map((planId, index) => (
            <li key={`${planId}-${index}`}>
              <code className="mono">{planId}</code>
            </li>
          ))}
        </ul>
      ) : null}
      {row.notRead.length > 0 ? (
        <Banner tone="warn" title="Sources not read for this row">
          <ul style={NOTICES}>
            {row.notRead.map((reading, index) => (
              <li key={`${reading.source}-${index}`}>{readingText(reading)}</li>
            ))}
          </ul>
        </Banner>
      ) : null}
    </li>
  );
}

/** Strictly read-only view of the feature progress read by `loadProgressData`. */
export function ProgressView({ data }: { data: ProgressData }) {
  if (data.view === "not-read") {
    return (
      <div style={PAGE}>
        <PageHeader
          title="Progress"
          description="Read-only feature progress from GET /v1/progress."
          actions={
            <RouteChip variant="gap">not read · GET /v1/progress</RouteChip>
          }
        />
        <p style={MUTED}>{data.reason}</p>
      </div>
    );
  }
  return (
    <div style={PAGE}>
      <PageHeader
        title="Progress"
        description="Read-only feature progress from GET /v1/progress. No mutations, approvals or merges are available here."
        actions={<RouteChip>live · GET /v1/progress</RouteChip>}
      />
      {data.stale ? (
        <Banner tone="warn" title="Incomplete progress view">
          {STALE_NOTICE}
        </Banner>
      ) : null}
      {data.view === "empty" ? (
        <EmptyState
          title="No feature progress is recorded on this station."
          actions={<RouteChip>live · GET /v1/progress · 0 rows</RouteChip>}
        />
      ) : (
        <ol style={LIST}>
          {data.progress.featureSets.map((item, index) => (
            <ProgressRowItem
              key={`${item.featureSetId ?? "no-feature-set"}-${index}`}
              row={item}
            />
          ))}
        </ol>
      )}
    </div>
  );
}
