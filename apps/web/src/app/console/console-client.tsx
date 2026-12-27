"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  formatPlainTextCopy,
  isErrorRow,
  type ConsolePhase,
  type ConsoleState,
  type ConsoleTargetsResult,
  type TailControlFrame,
  type TailEventFrame,
  type TailEventKind,
  type TailRow,
} from "./console-view";
import { createRowKeys, findErrorJump } from "./row-identity";
import { describeMissingRows, leavesEnd, visibleRows } from "./stream-view";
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
  offline: "Offline",
  ended: "Ended",
  unavailable: "Unavailable",
};

function rowDomId(key: string): string {
  return `console-row-${key}`;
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
}: Readonly<{
  row: TailEventFrame;
  onCopy: (row: TailRow) => void;
}>): ReactNode {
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

function ControlRowBody({ row }: Readonly<{ row: TailControlFrame }>): ReactNode {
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
}: Readonly<{
  row: TailRow;
  onCopy: (row: TailRow) => void;
}>): ReactNode {
  if (row.type === "tail") {
    return <TailRowBody row={row} onCopy={onCopy} />;
  }
  if (row.type === "control") {
    return <ControlRowBody row={row} />;
  }
  return <p className={styles.withheld}>Some earlier rows were dropped from the view buffer.</p>;
}

function rowClass(row: TailRow, marked: boolean): string {
  if (marked) {
    return `${styles.row} ${styles.activeRow}`;
  }
  return isErrorRow(row) ? `${styles.row} ${styles.errorRow}` : styles.row;
}

function RowList({
  rows,
  marked,
  rowKey,
  onCopy,
}: Readonly<{
  rows: readonly TailRow[];
  marked: TailRow | null;
  rowKey: (row: TailRow) => string;
  onCopy: (row: TailRow) => void;
}>): ReactNode {
  return (
    <ol className={styles.rows}>
      {rows.map((row) => {
        const key = rowKey(row);
        return (
          <li key={key} id={rowDomId(key)} className={rowClass(row, row === marked)}>
            <RowBody row={row} onCopy={onCopy} />
          </li>
        );
      })}
    </ol>
  );
}

/** Only what changes seldom is announced; the row counts change with every row. */
function StreamCounts({
  state,
  held,
  shown,
}: Readonly<{
  state: ConsoleState;
  held: number | null;
  shown: number;
}>): ReactNode {
  return (
    <div className={styles.counts}>
      <p className={styles.announced} aria-live="polite">
        <span>{PHASE_WORDS[state.phase]}</span>
        <span>{state.following ? "Following" : "Paused"}</span>
        {state.malformedFrames !== 0 ? (
          <span>{plural(state.malformedFrames, "malformed frame")}</span>
        ) : null}
      </p>
      {state.newLines > 0 ? <span>{plural(state.newLines, "new line")}</span> : null}
      {held === null ? null : <span>{plural(held, "held row")}</span>}
      {held !== null && shown !== held ? <span>{plural(shown, "shown row")}</span> : null}
    </div>
  );
}

export function ConsoleClient({
  configured,
  targets: targetResult,
}: Readonly<{
  configured: boolean;
  targets: ConsoleTargetsResult;
}>) {
  const targets = targetResult.ok ? targetResult.targets : [];
  const { state, rows, setFollowing } = useConsoleStream({ targets, configured });
  const [attemptFilter, setAttemptFilter] = useState("");
  const [kindFilter, setKindFilter] = useState<TailEventKind | "">("");
  const [copyNote, setCopyNote] = useState("");
  const [errorRow, setErrorRow] = useState<TailRow | null>(null);
  const [rowKey] = useState(createRowKeys);
  const streamRef = useRef<HTMLElement>(null);
  const lastTop = useRef(0);

  // Before the next paint, so no scroll event sees new rows below the view.
  useLayoutEffect(() => {
    if (!state.following || rows.kind === "unknown") {
      return;
    }
    const node = streamRef.current;
    if (node !== null) {
      node.scrollTop = node.scrollHeight;
      lastTop.current = node.scrollTop;
    }
  }, [rows, state.following, attemptFilter, kindFilter]);

  async function copyRow(row: TailRow): Promise<void> {
    const text = formatPlainTextCopy(row);
    if (text === null) {
      setCopyNote("This row has no copyable text.");
      return;
    }
    try {
      if (typeof navigator.clipboard?.writeText !== "function") {
        throw new TypeError("clipboard unavailable");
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

  const filter = { attemptId: attemptFilter, kind: kindFilter };
  const buffer = rows.kind === "unknown" ? null : rows.buffer;
  const visible = buffer === null ? [] : visibleRows(buffer, filter);
  const notice = describeMissingRows(state.phase, buffer, filter);

  function jumpError(forward: boolean): void {
    if (buffer === null) {
      return;
    }
    const found = findErrorJump(buffer.rows, visible, errorRow, forward);
    if (found === null) {
      return;
    }
    setErrorRow(found);
    document.getElementById(rowDomId(rowKey(found)))?.scrollIntoView({ block: "center" });
  }

  function pauseOnScrollUp(): void {
    const node = streamRef.current;
    if (node === null) {
      return;
    }
    const top = node.scrollTop;
    const gap = node.scrollHeight - top - node.clientHeight;
    if (state.following && leavesEnd(lastTop.current, top, gap)) {
      setFollowing(false);
    }
    lastTop.current = top;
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
              onChange={(event) => setKindFilter(event.target.value as TailEventKind | "")}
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
          <StreamCounts state={state} held={buffer?.rows.length ?? null} shown={visible.length} />
          {copyNote === "" ? null : <p className={styles.note}>{copyNote}</p>}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Live tail" />
        <CardBody>
          <section
            ref={streamRef}
            className={styles.stream}
            tabIndex={0}
            aria-label="Live tail rows"
            onScroll={pauseOnScrollUp}
          >
            {notice === null ? null : (
              <EmptyState title={notice.title} description={notice.description} />
            )}
            {visible.length === 0 ? null : (
              <RowList
                rows={visible}
                marked={errorRow}
                rowKey={rowKey}
                onCopy={(row) => void copyRow(row)}
              />
            )}
          </section>
        </CardBody>
      </Card>
    </div>
  );
}
