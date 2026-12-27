"use client";

import { useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  Chip,
  EmptyState,
  KeyValueList,
  KeyValueRow,
  PageHeader,
  RouteChip,
  Select,
} from "@fleet/ui";
import type { OrchestratorsData } from "./live";
import type { OrchestratorSessionView } from "./map-orchestrator";
import {
  SESSION_FILTERS,
  filterSessions,
  formatCliKind,
  parseSessionFilter,
  sessionCounts,
  sortSessions,
  ATTACH_COMMAND,
} from "./orchestrator-view";
import { relativeTime } from "../attempt/live-view";
import { useAutoRefresh } from "../lanes/use-auto-refresh";
import styles from "./orchestrators.module.css";

export function OrchestratorsClient({ data }: { data: OrchestratorsData }) {
  useAutoRefresh(data.source, data.fallbackReason);
  const filterParam = useSearchParams().get("filter");
  const [filter, setFilter] = useState(parseSessionFilter(filterParam));

  const sessions: readonly OrchestratorSessionView[] =
    data.view === "listed" ? data.sessions : [];
  const visible = sortSessions(filterSessions(sessions, filter));
  const counts = sessionCounts(sessions);

  let body: ReactNode;
  if (data.view === "listed") {
    if (sessions.length === 0) {
      body = (
        <EmptyState
          title="No orchestrators registered on this station."
          description={
            <span>
              To attach one, run: <code className={styles.mono}>{ATTACH_COMMAND}</code>
            </span>
          }
        />
      );
    } else if (visible.length === 0) {
      body = (
        <EmptyState
          title={`Nothing matches this filter: ${sessions.length} orchestrators are recorded; the filter hides them.`}
        />
      );
    } else {
      body = (
        <ol className={styles.list} aria-label="Orchestrator sessions, most recently heartbeated first">
          {visible.map((s) => (
            <li key={s.orchestratorId}>
              <OrchestratorCard session={s} observedAtIso={data.observedAtIso} />
            </li>
          ))}
        </ol>
      );
    }
  } else if (data.view === "error") {
    body = <p className={styles.muted}>{data.reason}</p>;
  } else {
    body = (
      <p className={styles.muted}>
        The API is not configured, so no orchestrators were read. There is no
        sample session list.
      </p>
    );
  }

  let actions: ReactNode;
  if (data.view === "listed") {
    actions = (
      <RouteChip>
        live · GET /v1/orchestrators · {sessions.length} recorded
      </RouteChip>
    );
  } else if (data.view === "error") {
    actions = <RouteChip variant="gap">error · not read</RouteChip>;
  } else {
    actions = <RouteChip variant="gap">not configured · not read</RouteChip>;
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Orchestrators"
        description="Orchestrator sessions registered on this station. Read-only: nothing here attaches, retires or grants anything."
        actions={actions}
      />
      <p className={styles.meta}>
        {data.view === "listed" ? (
          <>
            <span aria-live="polite">
              {`${counts.attached} attached · ${counts.active} active · ${counts.retired} retired`}
            </span>
            {` · recorded, read ${data.observedAtIso}`}
          </>
        ) : null}
      </p>
      {data.view === "listed" ? (
        <div className={styles.tools}>
          <Select
            label="Filter"
            inline
            value={filter}
            onChange={(e) => setFilter(e.target.value as typeof filter)}
            aria-label="session filter"
          >
            {SESSION_FILTERS.map((f) => (
              <option key={f} value={f}>
                {f} ({counts[f]})
              </option>
            ))}
          </Select>
        </div>
      ) : null}
      {body}
    </div>
  );
}

function OrchestratorCard({
  session,
  observedAtIso,
}: {
  session: OrchestratorSessionView;
  observedAtIso: string;
}) {
  const statusTone =
    session.status === "active"
      ? ("ok" as const)
      : ("neutral" as const);
  return (
    <Card>
      <CardHeader
        title={session.orchestratorId}
        subtitle={`${formatCliKind(session.cliKind)} on ${session.host}`}
      />
      <CardBody>
        <p>
          <Chip tone={statusTone} title={`Session status: ${session.status}`}>
            {session.status === "active" ? "● active" : "○ retired"}
          </Chip>{" "}
          <Chip tone={session.attached ? "ok" : "neutral"} title="Attached to this station">
            {session.attached ? "● attached" : "○ detached"}
          </Chip>{" "}
          <Chip
            tone={session.attentive ? "ok" : "warn"}
            title="Looking for requests through the mailbox"
          >
            {session.attentive ? "● looking" : "○ not looking"}
          </Chip>
        </p>
        <KeyValueList>
          <KeyValueRow term="cli kind">{formatCliKind(session.cliKind)}</KeyValueRow>
          <KeyValueRow term="model">{session.model ?? "not reported"}</KeyValueRow>
          <KeyValueRow term="host">{session.host}</KeyValueRow>
          <KeyValueRow term="projects">
            {session.projects.length > 0 ? session.projects.join(", ") : "none recorded"}
          </KeyValueRow>
          <KeyValueRow term="claims">
            {session.claims.length > 0 ? session.claims.join(", ") : "none recorded"}
          </KeyValueRow>
          <KeyValueRow term="scopes">
            {session.scopes.length > 0 ? session.scopes.join(", ") : "none recorded"}
          </KeyValueRow>
          <KeyValueRow term="started">
            <time dateTime={session.startedAtIso}>
              {session.startedAtIso} ({relativeTime(session.startedAtIso, observedAtIso)})
            </time>
          </KeyValueRow>
          <KeyValueRow term="last heartbeat">
            <time dateTime={session.lastHeartbeatIso}>
              {session.lastHeartbeatIso} (
              {relativeTime(session.lastHeartbeatIso, observedAtIso)})
            </time>
          </KeyValueRow>
          <KeyValueRow term="lease until">
            <time dateTime={session.leaseUntilIso}>{session.leaseUntilIso}</time>
          </KeyValueRow>
          <KeyValueRow term="last request poll">
            {session.lastPolledRequestsAtIso === null ? (
              "never"
            ) : (
              <time dateTime={session.lastPolledRequestsAtIso}>
                {session.lastPolledRequestsAtIso} (
                {relativeTime(session.lastPolledRequestsAtIso, observedAtIso)})
              </time>
            )}
          </KeyValueRow>
          <KeyValueRow term="revision">{String(session.revision)}</KeyValueRow>
        </KeyValueList>
        <p>
          <Badge variant="candidate">no web write route · the CLI decides</Badge>
        </p>
      </CardBody>
    </Card>
  );
}
