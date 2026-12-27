"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  PageHeader,
  RouteChip,
  Select,
  Switch,
} from "@fleet/ui";
import {
  filterTailEvents,
  formatPlainTextCopy,
  isErrorRow,
  type ConsolePhase,
  type ConsoleTargetsResult,
  type TailBuffer,
  type TailControlFrame,
  type TailEventFrame,
  type TailEventKind,
  type TailRow,
} from "./console-view";
import { useConsoleStream } from "./use-console-stream";
import styles from "./console.module.css";

const KINDS: readonly TailEventKind[] = [
  "status",
  "tool-call",
  "tool-result",
  "message",
  "error",
  "gap",
];

const PHASE_WORDS: Readonly<Record<ConsolePhase, string>> = {
  "not-configured": "Not configured",
  idle: "Idle",
  connecting: "Connecting",
  open: "Streaming",
  offline: "Offline, retrying",
  ended: "Ended",
  unavailable: "Unavailable",
};

interface VisibleRow {
  readonly row: TailRow;
  readonly index: number;
}

function rowDomId(index: number): string {
  return `console-row-${index}`;
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function attemptLink(id: string): ReactNode {
  return (
    <Link className={styles.attemptLink} href={`/attempt?id=${encodeURIComponent(id)}`}>
      {id}
    </Link>
  );
}

function emptyContent(
  configured: boolean,
  targetResult: ConsoleTargetsResult,
): ReactNode {
  if (!configured) {
    return (
      <EmptyState
        title="API boundary is not configured"
        description="No live tail stream is opened because no API origin is configured on this station."
      />
    );
  }
  if (!targetResult.ok) {
    return (
      <EmptyState
        title="Attempt query refused"
        description={`The attempt query value was refused (${targetResult.reason}); no live tail stream is opened.`}
      />
    );
  }
  return (
    <EmptyState
      title="No attempt selected"
      description="Add one or more attempt query values to follow their live tail. No stream is opened without a target."
    />
  );
}

function visibleRows(
  buffer: TailBuffer,
  attemptFilter: string,
  kindFilter: string,
): readonly VisibleRow[] {
  const active = attemptFilter !== "" || kindFilter !== "";
  const matched = active
    ? new Set<TailRow>(
        filterTailEvents(buffer, {
          attemptId: attemptFilter === "" ? undefined : attemptFilter,
          kind: kindFilter === "" ? undefined : (kindFilter as TailEventKind),
        }),
      )
    : null;
  return buffer.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => matched === null || matched.has(row));
}

function summaryLine(row: TailEventFrame): ReactNode {
  const entries = Object.entries(row.summary);
  if (entries.length === 0) {
    return null;
  }
  return (
    <p className={styles.summaryLine}>
      {entries.map(([key, value]) => (
        <span key={key}>{`${key}=${String(value)}`}</span>
      ))}
    </p>
  );
}

function eventText(row: TailEventFrame): ReactNode {
  if (row.redaction !== "none") {
    return <p className={styles.withheld}>Text withheld by the relay.</p>;
  }
  if (row.text === null) {
    return <p className={styles.withheld}>No text in this event.</p>;
  }
  return <pre className={styles.rowText}>{row.text}</pre>;
}

function TailRowBody({
  row,
  onCopy,
}: {
  row: TailEventFrame;
  onCopy: (row: TailRow) => void;
}): ReactNode {
  const copyable = formatPlainTextCopy(row) !== null;
  return (
    <>
      <div className={styles.rowMeta}>
        <time dateTime={row.at}>{row.at}</time>
        <span>{row.source}</span>
        <span>#{row.seq}</span>
        <span>{row.kind}</span>
        {attemptLink(row.attemptId)}
        {row.redaction === "redacted" ? <span>redacted</span> : null}
        {copyable ? (
          <Button size="sm" variant="ghost" onClick={() => onCopy(row)}>
            Copy
          </Button>
        ) : null}
      </div>
      {summaryLine(row)}
      {eventText(row)}
    </>
  );
}

function ControlRowBody({ row }: { row: TailControlFrame }): ReactNode {
  return (
    <div className={styles.rowMeta}>
      <span>control</span>
      <span>{row.control}</span>
      <span>{row.reason}</span>
      {row.target === null ? null : attemptLink(row.target.id)}
    </div>
  );
}

function RowBody({
  row,
  onCopy,
}: {
  row: TailRow;
  onCopy: (row: TailRow) => void;
}): ReactNode {
  if (row.type === "tail") {
    return <TailRowBody row={row} onCopy={onCopy} />;
  }
  if (row.type === "control") {
    return <ControlRowBody row={row} />;
  }
  return <p className={styles.withheld}>Some earlier rows were dropped from the view buffer.</p>;
}

export function ConsoleClient({
  configured,
  targets: targetResult,
}: {
  configured: boolean;
  targets: ConsoleTargetsResult;
}) {
  const targets = targetResult.ok ? targetResult.targets : [];
  const { state, rows, setFollowing } = useConsoleStream({ targets, configured });
  const [attemptFilter, setAttemptFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const [copyNote, setCopyNote] = useState("");
  const [errorIndex, setErrorIndex] = useState<number | null>(null);
  const streamRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state.following || rows.kind === "unknown") {
      return;
    }
    const node = streamRef.current;
    if (node !== null) {
      node.scrollTop = node.scrollHeight;
    }
  }, [rows, state.following]);

  async function copyRow(row: TailRow): Promise<void> {
    const text = formatPlainTextCopy(row);
    if (text === null) {
      setCopyNote("This row has no copyable text.");
      return;
    }
    try {
      if (typeof navigator.clipboard?.writeText !== "function") {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      setCopyNote("Copied row text.");
    } catch {
      setCopyNote("Copy refused by the browser. Select the text and copy it manually.");
    }
  }

  if (!configured || !targetResult.ok || targets.length === 0) {
    return (
      <div className={styles.page}>
        <PageHeader
          title="Console"
          description="Read-only live tail of attempt streams. Filters, follow, jump and copy are view controls of this tab and change no record."
        />
        {emptyContent(configured, targetResult)}
      </div>
    );
  }

  const buffer = rows.kind === "unknown" ? null : rows.buffer;
  const visible = buffer === null ? [] : visibleRows(buffer, attemptFilter, kindFilter);

  function jumpError(forward: boolean): void {
    if (buffer === null) {
      return;
    }
    const errorRows = visible.filter(({ row }) => isErrorRow(row));
    const found = forward
      ? errorRows.find(({ index }) => errorIndex === null || index > errorIndex)
      : [...errorRows].reverse().find(({ index }) => errorIndex === null || index < errorIndex);
    if (found === undefined) {
      return;
    }
    setErrorIndex(found.index);
    document.getElementById(rowDomId(found.index))?.scrollIntoView({ block: "center" });
  }

  function pauseOnScrollUp(): void {
    const node = streamRef.current;
    if (node === null || !state.following) {
      return;
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight > 24) {
      setFollowing(false);
    }
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Console"
        description="Read-only live tail of attempt streams. Filters, follow, jump and copy are view controls of this tab and change no record."
        actions={<RouteChip>live · SSE /live/tail</RouteChip>}
      />

      <Card>
        <CardHeader title="Stream controls" />
        <CardBody>
          <div className={styles.controls}>
            <Select
              label="Attempt"
              inline
              value={attemptFilter}
              onChange={(event) => setAttemptFilter(event.target.value)}
            >
              <option value="">All attempts</option>
              {targets.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </Select>
            <Select
              label="Kind"
              inline
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value)}
            >
              <option value="">All kinds</option>
              {KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </Select>
            <Switch
              checked={state.following}
              onChange={setFollowing}
              label="Follow new lines"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={buffer === null}
              onClick={() => jumpError(false)}
            >
              Previous error
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={buffer === null}
              onClick={() => jumpError(true)}
            >
              Next error
            </Button>
          </div>
          <p className={styles.counts} aria-live="polite">
            <span>{PHASE_WORDS[state.phase]}</span>
            <span>{state.following ? "Following" : "Paused"}</span>
            {state.newLines > 0 ? <span>{plural(state.newLines, "new line")}</span> : null}
            {buffer === null ? null : <span>{plural(buffer.rows.length, "held row")}</span>}
            {buffer !== null && visible.length !== buffer.rows.length ? (
              <span>{plural(visible.length, "shown row")}</span>
            ) : null}
            {state.malformedFrames !== 0 ? (
              <span>{plural(state.malformedFrames, "malformed frame")}</span>
            ) : null}
          </p>
          {copyNote === "" ? null : <p className={styles.note}>{copyNote}</p>}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Live tail" />
        <CardBody>
          <div
            ref={streamRef}
            className={styles.stream}
            tabIndex={0}
            role="region"
            aria-label="Live tail rows"
            onScroll={pauseOnScrollUp}
          >
            {buffer === null ? (
              <EmptyState
                title="No rows held"
                description="The stream has not reported rows yet."
              />
            ) : visible.length === 0 ? (
              <EmptyState
                title={buffer.rows.length === 0 ? "No rows yet." : "No rows match these filters."}
                description="Rows appear here as the stream delivers them."
              />
            ) : (
              <ol className={styles.rows}>
                {visible.map(({ row, index }) => {
                  const classes =
                    errorIndex === index
                      ? `${styles.row} ${styles.activeRow}`
                      : isErrorRow(row)
                        ? `${styles.row} ${styles.errorRow}`
                        : styles.row;
                  return (
                    <li key={`${row.type}-${index}`} id={rowDomId(index)} className={classes}>
                      <RowBody row={row} onCopy={(picked) => void copyRow(picked)} />
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
