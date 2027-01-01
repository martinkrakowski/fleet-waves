import type { CSSProperties, ReactNode } from "react";
import { Badge, Banner, EmptyState, PageHeader, RouteChip } from "@fleet/ui";
import type {
  BoardBadgeView,
  BoardDoneEntryView,
  BoardLaneView,
  BoardLoadResult,
  BoardOwnerEntryView,
  BoardSourceReading,
  BoardViewData,
  BoardWaitingEntryView,
} from "./live";

export const MAX_CARDS_PER_COLUMN = 200;

const STALE_NOTICE =
  "This board view is incomplete: one or more sources could not be read, so the columns below are partial.";

const PAGE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-4)",
  minWidth: 0,
};
const COLUMNS: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: "var(--space-4)",
  alignItems: "start",
  minWidth: 0,
};
const COLUMN: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
  border: "1px solid var(--border-color)",
  borderRadius: "var(--radius-card)",
  padding: "var(--space-3)",
  minWidth: 0,
  overflowWrap: "anywhere",
};
const COLUMN_TITLE: CSSProperties = {
  margin: 0,
  fontSize: "0.95rem",
  fontWeight: 500,
};
const LIST: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
};
const CARD: CSSProperties = {
  border: "1px solid var(--border-color)",
  borderRadius: "var(--radius-card)",
  padding: "var(--space-2)",
  minWidth: 0,
  overflowWrap: "anywhere",
};
const CARD_BODY: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};
const HEADING: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "var(--space-2)",
};
const BADGES: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-1)",
};
const SOURCES: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  border: "1px solid var(--border-color)",
  borderRadius: "var(--radius-card)",
  padding: "var(--space-3)",
  minWidth: 0,
};
const SECTION_TITLE: CSSProperties = { margin: 0, fontSize: "0.95rem" };
const MUTED: CSSProperties = {
  color: "var(--text-faint)",
  fontSize: "0.8rem",
  margin: 0,
};
const NOTICES: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};

/** The API reports one reading per repository for some sources. */
function sourceName(source: BoardSourceReading): string {
  return source.repository === null
    ? source.source
    : `${source.source} (${source.repository})`;
}

function sourceState(source: BoardSourceReading): string {
  if (source.reason === "not-configured") return "not set up";
  if (source.status !== "read") return source.reason ?? "not read";
  return "read";
}

function sourceText(source: BoardSourceReading): string {
  const text = `${sourceName(source)}: ${sourceState(source)}`;
  return source.readAtIso === null ? text : `${text}, as of ${source.readAtIso}`;
}

function staleSources(sources: readonly BoardSourceReading[]): string[] {
  return sources
    .filter((source) => source.status !== "read" && source.reason !== "not-configured")
    .map((source) => `${sourceName(source)}: ${sourceState(source)}`);
}

function isEmpty(data: BoardViewData): boolean {
  return (
    data.columns.queued.keys.length === 0 &&
    data.columns.inFlight.keys.length === 0 &&
    data.columns.waiting.entries.length === 0 &&
    data.columns.done.entries.length === 0
  );
}

function Badges({ badges }: { badges: readonly BoardBadgeView[] }) {
  if (badges.length === 0) return null;
  return (
    <span style={BADGES}>
      {badges.map((badge, index) => (
        <Badge key={`${badge.kind}-${index}`}>{badge.kind}</Badge>
      ))}
    </span>
  );
}

function LaneCard({
  laneKey,
  lane,
}: {
  laneKey: string;
  lane: BoardLaneView | undefined;
}) {
  if (lane === undefined) {
    return <span className="mono">{laneKey}</span>;
  }
  return (
    <div style={CARD_BODY}>
      <div style={HEADING}>
        <strong>{lane.label}</strong>
        {lane.tier !== null ? (
          <span className="mono">tier {lane.tier}</span>
        ) : null}
      </div>
      <p style={MUTED}>{lane.projectId}</p>
      {lane.stepText !== null ? <p style={MUTED}>{lane.stepText}</p> : null}
      <Badges badges={lane.badges} />
    </div>
  );
}

function OwnerLine({
  entry,
  items,
}: {
  entry: Extract<BoardWaitingEntryView, { kind: "owner" }>;
  items: readonly BoardOwnerEntryView[];
}) {
  const match = items.find(
    (item) => item.origin === entry.origin && item.id === entry.id,
  );
  return (
    <div style={CARD_BODY}>
      <strong>
        owner {entry.origin} {entry.id}
      </strong>
      {match !== undefined ? (
        <p style={MUTED}>
          {match.kind}
          {match.subject !== null ? `: ${match.subject}` : ""}
        </p>
      ) : null}
    </div>
  );
}

function MergeLine({
  entry,
}: {
  entry: Extract<BoardDoneEntryView, { kind: "unlinked-merge" }>;
}) {
  return (
    <div style={CARD_BODY}>
      <div style={HEADING}>
        <strong>
          {entry.repository} #{entry.number}
        </strong>
      </div>
      <p style={MUTED}>
        merged {entry.mergedAtIso} · {entry.merger}
      </p>
      <Badges badges={entry.badges} />
    </div>
  );
}

function Column({
  title,
  items,
  trailing,
}: {
  title: string;
  items: readonly ReactNode[];
  trailing?: ReactNode;
}) {
  const shown = items.slice(0, MAX_CARDS_PER_COLUMN);
  const hidden = items.length - shown.length;
  return (
    <section style={COLUMN} aria-label={title}>
      <h2 style={COLUMN_TITLE}>
        {title} <span className="mono">({items.length})</span>
      </h2>
      {shown.length === 0 ? (
        <p style={MUTED}>Nothing here.</p>
      ) : (
        <ul style={LIST}>
          {shown.map((item, index) => (
            <li key={index} style={CARD}>
              {item}
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? <p style={MUTED}>and {hidden} more</p> : null}
      {trailing}
    </section>
  );
}

function SourcesHeader({ data }: { data: BoardViewData }) {
  return (
    <section style={SOURCES} aria-label="Sources">
      <h2 style={SECTION_TITLE}>Sources</h2>
      <p style={MUTED}>board as of {data.readAtIso}</p>
      <ul style={NOTICES}>
        {data.sources.map((reading, index) => (
          <li key={`${sourceName(reading)}-${index}`}>{sourceText(reading)}</li>
        ))}
      </ul>
    </section>
  );
}

function BoardColumns({ data }: { data: BoardViewData }) {
  const lanes = new Map(data.lanes.map((lane) => [lane.key, lane]));
  const queued = data.columns.queued.keys.map((key, index) => (
    <LaneCard key={`queued-${index}`} laneKey={key} lane={lanes.get(key)} />
  ));
  const inFlight = data.columns.inFlight.keys.map((key, index) => (
    <LaneCard key={`inflight-${index}`} laneKey={key} lane={lanes.get(key)} />
  ));
  const waiting = data.columns.waiting.entries.map((entry, index) =>
    entry.kind === "lane" ? (
      <LaneCard
        key={`waiting-${index}`}
        laneKey={entry.key}
        lane={lanes.get(entry.key)}
      />
    ) : (
      <OwnerLine key={`waiting-${index}`} entry={entry} items={data.ownerItems} />
    ),
  );
  const done = data.columns.done.entries.map((entry, index) =>
    entry.kind === "lane" ? (
      <LaneCard
        key={`done-${index}`}
        laneKey={entry.key}
        lane={lanes.get(entry.key)}
      />
    ) : (
      <MergeLine key={`done-${index}`} entry={entry} />
    ),
  );
  return (
    <div style={COLUMNS}>
      <Column title="Queued" items={queued} />
      <Column title="In flight" items={inFlight} />
      <Column title="Waiting" items={waiting} />
      <Column
        title="Done"
        items={done}
        trailing={
          data.columns.done.hiddenByWindow > 0 ? (
            <p style={MUTED}>
              hidden by window: {data.columns.done.hiddenByWindow}
            </p>
          ) : null
        }
      />
    </div>
  );
}

/** Strictly read-only view of the work board read by `loadBoardData`. */
export function BoardView({ result }: { result: BoardLoadResult }) {
  if (result.status === "not-read") {
    return (
      <div style={PAGE}>
        <PageHeader
          title="Board"
          description="Read-only work board from GET /v1/board."
          actions={<RouteChip variant="gap">not read · GET /v1/board</RouteChip>}
        />
        <Banner tone="warn" title="Board could not be read">
          <p style={MUTED}>{result.reason}</p>
        </Banner>
      </div>
    );
  }
  const data = result.data;
  const unread = staleSources(data.sources);
  return (
    <div style={PAGE}>
      <PageHeader
        title="Board"
        description="Read-only work board from GET /v1/board. No mutations, approvals or merges are available here."
        actions={<RouteChip>live · GET /v1/board</RouteChip>}
      />
      {result.stale ? (
        <Banner tone="warn" title="Incomplete board view">
          <p style={MUTED}>{STALE_NOTICE}</p>
          {unread.length > 0 ? (
            <ul style={NOTICES}>
              {unread.map((name, index) => (
                <li key={`${name}-${index}`}>{name}</li>
              ))}
            </ul>
          ) : null}
        </Banner>
      ) : null}
      <SourcesHeader data={data} />
      {isEmpty(data) ? (
        <EmptyState
          title="No board entries"
          description="Nothing is queued, in flight, waiting or done in the current window."
        />
      ) : null}
      <BoardColumns data={data} />
    </div>
  );
}
