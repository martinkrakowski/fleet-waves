import Link from "next/link";
import {
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Banner,
  KeyValueList,
  KeyValueRow,
  PageHeader,
  RouteChip,
} from "@fleet/ui";
import type { BriefPageData } from "./live";
import type { WorkOrderBriefEntry } from "./brief-wire";
import { formatBriefDigest } from "./map-brief";
import { md } from "./markdown";
import styles from "./brief.module.css";

function ManifestList({ entry }: { entry: WorkOrderBriefEntry }) {
  const wo = entry.workOrder;
  return (
    <KeyValueList>
      <KeyValueRow term="work order" mono>{wo.id}</KeyValueRow>
      <KeyValueRow term="project" mono>{wo.projectId}</KeyValueRow>
      <KeyValueRow term="task" mono>{wo.taskId}</KeyValueRow>
      <KeyValueRow term="lane" mono>{wo.laneId}</KeyValueRow>
      <KeyValueRow term="state" mono>{wo.state}</KeyValueRow>
      <KeyValueRow term="base commit" mono>{wo.baseCommit}</KeyValueRow>
      <KeyValueRow term="base branch" mono>{wo.baseBranch ?? "main"}</KeyValueRow>
      <KeyValueRow term="risk" mono>{wo.risk ?? "high (default)"}</KeyValueRow>
      <KeyValueRow term="policy revision" mono>{wo.policyRevision}</KeyValueRow>
      <KeyValueRow term="owned paths" mono>
        {wo.ownedPaths.length > 0 ? wo.ownedPaths.join(", ") : "none"}
      </KeyValueRow>
      <KeyValueRow term="prerequisite work orders" mono>
        {wo.prerequisiteWorkOrderIds.length > 0
          ? wo.prerequisiteWorkOrderIds.join(", ")
          : "none"}
      </KeyValueRow>
    </KeyValueList>
  );
}

function AttemptSummary({ entry }: { entry: WorkOrderBriefEntry }) {
  const attempt = entry.latestAttempt;
  if (attempt === null) {
    return <p className={styles.sum}>No attempt has been dispatched for this work order.</p>;
  }
  return (
    <KeyValueList>
      <KeyValueRow term="attempt" mono>{attempt.id}</KeyValueRow>
      <KeyValueRow term="kind" mono>
        {attempt.kind} · fix number {attempt.fixNumber}
      </KeyValueRow>
      <KeyValueRow term="state" mono>{attempt.state}</KeyValueRow>
      <KeyValueRow term="outcome" mono>{attempt.outcome ?? "not recorded"}</KeyValueRow>
      <KeyValueRow term="brief digest" mono>
        {formatBriefDigest(attempt.briefDigest)}
      </KeyValueRow>
      <KeyValueRow term="owner decision references" mono>
        {attempt.ownerDecisionReferences === null
          ? "not recorded"
          : attempt.ownerDecisionReferences.length > 0
            ? attempt.ownerDecisionReferences.join(", ")
            : "none"}
      </KeyValueRow>
    </KeyValueList>
  );
}

function BriefDetail({ entry }: { entry: WorkOrderBriefEntry }) {
  const wo = entry.workOrder;
  return (
    <div
      className={[styles.stack, styles.detail].filter(Boolean).join(" ")}
      tabIndex={0}
      role="region"
      aria-label="Brief detail"
    >
      <Card>
        <CardHeader title="Manifest" subtitle={`Work order ${wo.id}`} />
        <CardBody flush className={styles.detailBody}>
          <ManifestList entry={entry} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Linked attempt" />
        <CardBody flush className={styles.detailBody}>
          <AttemptSummary entry={entry} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Frozen brief" />
        <CardBody flush className={styles.detailBody}>
          {entry.briefMarkdown === null ? (
            <p className={styles.sum}>no frozen brief text recorded</p>
          ) : (
            /* `md()` escapes every character before applying markup; the
               rendered brief is read-only output with no links, no images and
               no controls. */
            <div
              className={styles.md}
              dangerouslySetInnerHTML={{ __html: md(entry.briefMarkdown) }}
            />
          )}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Read it on the command line" />
        <CardBody flush className={styles.detailBody}>
          <pre className={styles.cli}>
            {`fleet-v2 work-order list
fleet-v2 brief prepare --work-order ${wo.id}
fleet-v2 attempt dispatch --work-order ${wo.id}`}
          </pre>
          <p className={styles.sum}>
            These commands only read and print. Nothing on this page freezes,
            dispatches or writes: the work-order API is not wired into this
            view yet.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}

function listed(data: Extract<BriefPageData, { view: "listed" }>) {
  const selected =
    data.entries.find((entry) => entry.workOrder.id === data.selectedId) ??
    data.entries[0];
  return (
    <>
      <PageHeader
        title="Briefs"
        description="Work orders and their frozen briefs, read from GET /v1/work-orders. Read-only: selecting an entry only changes the view, and every write stays a CLI command."
        actions={<RouteChip>read-only · GET /v1/work-orders</RouteChip>}
      />
      <div className={styles.grid}>
        <Card className={styles.woCard}>
          <CardHeader
            title="Work orders"
            subtitle={`${data.entries.length} recorded`}
          />
          <CardBody
            className={styles.woScroll}
            tabIndex={0}
            role="region"
            aria-label="Work orders"
          >
            {data.entries.map((entry) => (
              <Link
                key={entry.workOrder.id}
                href={`/brief?workOrderId=${encodeURIComponent(entry.workOrder.id)}`}
                className={styles.woItem}
                aria-current={entry.workOrder.id === selected?.workOrder.id}
              >
                <span className={styles.woTitle}>{entry.workOrder.id}</span>
                <span className={styles.woMeta}>
                  {entry.workOrder.taskId} · {entry.workOrder.laneId} ·{" "}
                  {entry.workOrder.state}
                </span>
              </Link>
            ))}
          </CardBody>
        </Card>
        {selected === undefined ? null : <BriefDetail entry={selected} />}
      </div>
    </>
  );
}

export function BriefView({ data }: { data: BriefPageData }) {
  return (
    <div
      className={[styles.stack, styles.view].filter(Boolean).join(" ")}
      data-contained-scroll
    >
      {data.view === "not-configured" ? (
        <>
          <PageHeader
            title="Briefs"
            description="Work orders and their frozen briefs. Read-only: nothing on this page freezes, dispatches or writes."
            actions={<RouteChip variant="gap">not configured · not read</RouteChip>}
          />
          <EmptyState
            title="No brief view on this station yet."
            description={
              <>
                {data.reason}, so no work order was read. There is no sample
                work-order list. Read work orders and prepare briefs on the
                command line:
              </>
            }
            actions={
              <pre className={styles.cli}>
                {`fleet-v2 work-order list
fleet-v2 brief prepare --work-order <id>
fleet-v2 attempt dispatch --work-order <id>`}
              </pre>
            }
          />
        </>
      ) : null}
      {data.view === "empty" ? (
        <EmptyState
          title="No work orders recorded on this station."
          actions={<RouteChip>live · GET /v1/work-orders · 0 rows</RouteChip>}
        />
      ) : null}
      {data.view === "error" ? (
        <Banner tone="danger" title="The work-order list was not read.">
          <p className={styles.sum}>{data.reason}</p>
          <RouteChip variant="gap">error · not read</RouteChip>
        </Banner>
      ) : null}
      {data.view === "listed" ? listed(data) : null}
    </div>
  );
}
