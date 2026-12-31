"use client";

/**
 * The attempt page's tail pane: the last tail events of one attempt, read
 * from the relay's `/live/tail` stream. The pane changes nothing: it shows
 * what the tail says, offers a command as text to copy and links to the
 * console, which shows the same stream in full.
 *
 * The stream is opened once for the attempt and closed when the attempt ends
 * or the pane goes away. Every frame is decoded by the console's own parser;
 * a frame that is refused is counted, never dropped without a word.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button, Card, CardBody, CardHeader, RouteChip, Switch } from "@fleet/ui";

import {
  openLiveStream,
  type LiveStreamEvent,
  type LiveStreamFailure,
  type LiveStreamHandle,
} from "../../../lib/live/sse-fetch";
import { readStoredWebSessionId } from "../../../lib/web-session";
import { createRetrySchedule } from "../../lanes/offline-state";
import {
  appendTailEvent,
  buildTailStreamUrl,
  emptyTailBuffer,
  initialConsoleState,
  isNewSequence,
  parseTailFrame,
  reduceConsoleState,
  type ConsoleAction,
  type ConsoleState,
  type TailBuffer,
  type TailControlFrame,
  type TailEventFrame,
  type TailRow,
} from "../../console/console-view";
import {
  deriveTailPaneState,
  tailAgeText,
  tailPaneCommands,
  tailPaneLines,
  type TailPaneCommand,
  type TailPanePhase,
} from "../tail-state";
import styles from "../attempt.module.css";

/** How often the pane reads the clock again, so the age stays honest. */
const CLOCK_MS = 10_000;

const PHASE_WORDS: Readonly<Record<TailPanePhase, string>> = {
  "not-started": "No tail event yet",
  running: "Running",
  silent: "Silent",
  ended: "Ended",
  unavailable: "Unavailable",
};

/** What the pane holds while the stream runs. */
interface TailSession {
  stream: ConsoleState;
  buffer: TailBuffer;
}

/**
 * The controls of the attempt that a reopened source may only be repeating. A
 * control carries no number, so its place among the rows tells: `here` follows
 * the old row repeated last, `trailing` follows the attempt's last row. Each
 * held control accounts for one repetition; any other one is shown.
 */
interface ControlReplay {
  here: TailControlFrame[];
  trailing: TailControlFrame[];
}

/** Both are controls of the same target. */
function isSameControl(held: TailControlFrame, frame: TailControlFrame): boolean {
  return (
    held.control === frame.control &&
    held.reason === frame.reason &&
    (held.target?.id ?? null) === (frame.target?.id ?? null)
  );
}

function isRowOf(row: TailRow, id: string): row is TailEventFrame {
  return row.type === "tail" && row.attemptId === id;
}

/** The attempt's controls after the row at `index`, up to its next row. */
function controlsAfter(
  rows: readonly TailRow[],
  id: string,
  index: number,
): TailControlFrame[] {
  const controls: TailControlFrame[] = [];
  for (const row of rows.slice(index + 1)) {
    if (isRowOf(row, id)) {
      break;
    }
    if (row.type === "control" && (row.target === null || row.target.id === id)) {
      controls.push(row);
    }
  }
  return controls;
}

/** The replay of a stream that was dropped: what it may only repeat. */
function startControlReplay(
  rows: readonly TailRow[],
  id: string,
): ControlReplay {
  const last = rows.findLastIndex((row) => isRowOf(row, id));
  return { here: [], trailing: controlsAfter(rows, id, last) };
}

/** Moves the replay to the old row just repeated. */
function followControlReplay(
  replay: ControlReplay | null,
  rows: readonly TailRow[],
  frame: TailEventFrame,
): void {
  if (replay === null) {
    return;
  }
  const isRepeated = (row: TailRow): boolean =>
    isRowOf(row, frame.attemptId) &&
    row.source === frame.source &&
    row.seq === frame.seq;
  const index = rows.findLastIndex(isRepeated);
  if (index === -1) {
    // The repeated row is gone from the view, so nothing is held against it.
    replay.here = [];
    replay.trailing = [];
    return;
  }
  // What follows the last row is already counted as trailing.
  const isLast = index === rows.findLastIndex((row) => isRowOf(row, frame.attemptId));
  replay.here = isLast ? [] : controlsAfter(rows, frame.attemptId, index);
}

/** Consumes the first held control equal to the frame; false when none is held. */
function takeSameControl(
  controls: TailControlFrame[],
  frame: TailControlFrame,
): boolean {
  const index = controls.findIndex((held) => isSameControl(held, frame));
  if (index === -1) {
    return false;
  }
  controls.splice(index, 1);
  return true;
}

export interface LiveTailPaneProps {
  /** The attempt the pane follows. */
  readonly attemptId: string;
  /** The attempt's recorded state; null when the record holds none. */
  readonly recordedState: string | null;
  /** Reports a copy to the page's one live region. */
  readonly onCopied: (message: string) => void;
}

export function LiveTailPane({
  attemptId,
  recordedState,
  onCopied,
}: LiveTailPaneProps) {
  const session = useRef<TailSession>({
    stream: reduceConsoleState(initialConsoleState, { type: "connect" }, [
      attemptId,
    ]),
    buffer: emptyTailBuffer,
  });
  const [held, setHeld] = useState<{
    stream: ConsoleState;
    buffer: TailBuffer;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const linesRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const retrySchedule = createRetrySchedule(
      (run, delayMs) => window.setTimeout(run, delayMs),
      (timer) => window.clearTimeout(timer),
    );
    let inner: LiveStreamHandle | null = null;
    const source: LiveStreamHandle = {
      close: () => {
        retrySchedule.cancel();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        closeCurrent();
      },
    };
    let cursor: string | null = null;
    let dropped = false;
    // Without a stored session the browser's own event source runs the stream.
    let native = false;
    // Held only from a drop until the attempt's first new row, so a reopened
    // source's repeated controls are not shown twice. Null on the first
    // connection, where every control is new.
    let replay: ControlReplay | null = null;

    const dispatch = (action: ConsoleAction): void => {
      session.current.stream = reduceConsoleState(
        session.current.stream,
        action,
        [attemptId],
      );
    };
    const publish = (): void => {
      const current = session.current;
      setHeld({ stream: current.stream, buffer: current.buffer });
    };
    const takeControl = (frame: TailControlFrame): void => {
      const repeated =
        replay !== null &&
        (takeSameControl(replay.here, frame) ||
          takeSameControl(replay.trailing, frame));
      if (!repeated) {
        session.current.buffer = appendTailEvent(
          session.current.buffer,
          frame,
          [attemptId],
        );
      }
      dispatch({
        type: "control",
        control: frame.control,
        reason: frame.reason,
        target: frame.target,
      });
      publish();
      // An ended attempt sends nothing more, so the stream is closed here.
      if (session.current.stream.phase === "ended") {
        source.close();
      }
    };
    const takeEvent = (frame: TailEventFrame): void => {
      // The sequence numbers are kept per target, so only own frames count.
      if (frame.attemptId !== attemptId) {
        return;
      }
      if (!isNewSequence(session.current.buffer, frame)) {
        followControlReplay(replay, session.current.buffer.rows, frame);
        return;
      }
      // A new row, not a mere open, shows that the stream works again.
      replay = null;
      session.current.buffer = appendTailEvent(
        session.current.buffer,
        frame,
        [attemptId],
      );
      dispatch({ type: "tail-row", attemptId: frame.attemptId });
      publish();
      retrySchedule.opened();
    };
    const onFrame = (event: LiveStreamEvent): void => {
      if (event.lastEventId !== "") {
        cursor = event.lastEventId;
      }
      const parsed = parseTailFrame(event.type, event.data);
      if (!parsed.ok) {
        dispatch({ type: "malformed-frame" });
        publish();
        return;
      }
      if (parsed.frame.type === "control") {
        takeControl(parsed.frame);
        return;
      }
      takeEvent(parsed.frame);
    };
    const handleOpen = (): void => {
      // A source that comes back after a drop counts only once it is reopened.
      if (dropped) {
        replay = startControlReplay(session.current.buffer.rows, attemptId);
        dispatch({ type: "reopened" });
        dropped = false;
      }
      dispatch({ type: "open" });
      publish();
    };
    const handleFailure = (reason: LiveStreamFailure): void => {
      dropped = true;
      replay = startControlReplay(session.current.buffer.rows, attemptId);
      dispatch({ type: "stream-dropped" });
      publish();
      if (native) {
        return;
      }
      inner = null;
      if (reason === "dropped") {
        retrySchedule.failed(openStream);
      }
    };
    function openStream(): void {
      const sessionId = readStoredWebSessionId();
      const url = buildTailStreamUrl([attemptId], cursor);
      if (
        url === null ||
        (sessionId === null && typeof EventSource === "undefined")
      ) {
        // Nothing can be opened, so nothing may read as connecting.
        dropped = true;
        dispatch({ type: "stream-dropped" });
        publish();
        return;
      }
      native = sessionId === null;
      // Every stream is opened through the shared opener, so a frame that was
      // already queued when the stream was closed is never handled.
      let live: LiveStreamHandle | null = null;
      inner = { close: () => live?.close() };
      live = openLiveStream({
        url,
        // Every reopen and every return to the tab re-reads the stored id.
        sessionId,
        events: ["tail", "control"],
        onEvent: onFrame,
        onOpen: handleOpen,
        onFailure: handleFailure,
        nativeReconnect: true,
      });
    }

    function closeCurrent(): void {
      inner?.close();
      inner = null;
    }
    function onVisibilityChange(): void {
      if (native && readStoredWebSessionId() === null) {
        return;
      }
      if (document.visibilityState !== "visible") {
        retrySchedule.cancel();
        if (inner !== null) {
          closeCurrent();
          dropped = true;
          replay = startControlReplay(session.current.buffer.rows, attemptId);
          dispatch({ type: "stream-dropped" });
          publish();
        }
        return;
      }
      retrySchedule.cancel();
      closeCurrent();
      replay = startControlReplay(session.current.buffer.rows, attemptId);
      openStream();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    openStream();

    return () => {
      source.close();
    };
  }, [attemptId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const stream = held?.stream ?? session.current.stream;
  const rows = held?.buffer.rows ?? [];
  const state = deriveTailPaneState({
    attemptId,
    rows,
    stream,
    recordedState,
    nowMs,
  });
  const lines = tailPaneLines(rows);
  const commands = tailPaneCommands(state, attemptId);
  const ageText = tailAgeText(state.lastEventAtIso, nowMs);
  const following = stream.following;

  useLayoutEffect(() => {
    const node = linesRef.current;
    if (node === null || !following) {
      return;
    }
    node.scrollTop = node.scrollHeight;
  }, [held, following]);

  function setFollowing(next: boolean): void {
    session.current.stream = reduceConsoleState(
      session.current.stream,
      { type: "follow", following: next },
      [attemptId],
    );
    const current = session.current;
    setHeld({ stream: current.stream, buffer: current.buffer });
  }

  async function copyCommand(command: TailPaneCommand): Promise<void> {
    try {
      await navigator.clipboard.writeText(command.command);
      onCopied(`Copied: ${command.command}`);
    } catch {
      onCopied("Copy failed; select the command text instead");
    }
  }

  return (
    <Card>
      <CardHeader
        title="Lane tail"
        subtitle="the attempt's own tail · read-only"
        actions={<RouteChip>live · SSE /live/tail</RouteChip>}
      />
      <CardBody>
        <p className={styles.tailStatus}>
          <span>{PHASE_WORDS[state.phase]}</span>
          {ageText === "" ? null : <span>last event {ageText}</span>}
          {state.phase === "silent" || state.phase === "unavailable" ? (
            <span>recorded state: {state.runnerState}</span>
          ) : null}
          {state.phase === "unavailable" ? (
            <span>the pane cannot observe new events</span>
          ) : null}
        </p>
        <p className={styles.muted}>
          The pane reads the tail and changes nothing. The commands below are
          text to copy; running one is the operator&apos;s own step.
        </p>
        <div className={styles.tailControls}>
          <Switch
            checked={following}
            onChange={setFollowing}
            label="Follow new lines"
          />
          {stream.newLines > 0 ? (
            <span className={styles.muted}>
              {stream.newLines} new lines while paused
            </span>
          ) : null}
          <Link href={`/console?attempt=${encodeURIComponent(attemptId)}`}>
            Open in console
          </Link>
        </div>
        {lines.length === 0 ? (
          <p className={styles.muted}>No tail line yet.</p>
        ) : null}
        <pre
          className={styles.tailLines}
          ref={linesRef}
          tabIndex={0}
          aria-label="Attempt tail lines"
        >
          {lines.join("\n")}
        </pre>
        {stream.malformedFrames > 0 ? (
          <p className={styles.muted}>
            {stream.malformedFrames} malformed frames were refused.
          </p>
        ) : null}
        {commands.map((command) => (
          <div key={command.op} className={styles.cliHint}>
            <b>{command.label}</b>
            <p className={styles.cliCommand}>
              <code>{command.command}</code>
            </p>
            <Button
              variant="outline"
              aria-label={`Copy command: ${command.command}`}
              onClick={() => void copyCommand(command)}
            >
              Copy
            </Button>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}
