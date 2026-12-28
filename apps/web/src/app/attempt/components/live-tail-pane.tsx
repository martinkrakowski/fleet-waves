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
    let onVisibilityChange: (() => void) | null = null;
    const source: LiveStreamHandle = {
      close: () => {
        retrySchedule.cancel();
        if (onVisibilityChange !== null) {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          onVisibilityChange = null;
        }
        inner?.close();
        inner = null;
      },
    };
    let cursor: string | null = null;
    let dropped = false;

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
      session.current.buffer = appendTailEvent(
        session.current.buffer,
        frame,
        [attemptId],
      );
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
        return;
      }
      session.current.buffer = appendTailEvent(
        session.current.buffer,
        frame,
        [attemptId],
      );
      dispatch({ type: "tail-row" });
      publish();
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
        dispatch({ type: "reopened" });
        dropped = false;
      }
      retrySchedule.opened();
      dispatch({ type: "open" });
      publish();
    };
    const handleFailure = (reason: LiveStreamFailure): void => {
      inner = null;
      dropped = true;
      dispatch({ type: "stream-dropped" });
      publish();
      if (reason === "dropped") {
        retrySchedule.failed(openStream);
      }
    };
    function openStream(): void {
      const sessionId = readStoredWebSessionId();
      const url =
        cursor === null
          ? buildTailStreamUrl([attemptId])
          : buildTailStreamUrl([attemptId], cursor);
      if (url === null) {
        return;
      }
      if (sessionId === null) {
        if (typeof EventSource === "undefined") {
          return;
        }
        const eventSource = new EventSource(url);
        const listener = (event: Event): void => {
          const message = event as MessageEvent<string>;
          onFrame({
            type: event.type,
            data: message.data,
            lastEventId:
              typeof message.lastEventId === "string"
                ? message.lastEventId
                : "",
          });
        };
        eventSource.addEventListener("tail", listener);
        eventSource.addEventListener("control", listener);
        eventSource.onopen = handleOpen;
        eventSource.onerror = () => {
          eventSource.close();
          handleFailure("dropped");
        };
        inner = {
          close: () => {
            eventSource.onopen = null;
            eventSource.onerror = null;
            eventSource.close();
          },
        };
        return;
      }
      let live: LiveStreamHandle | null = null;
      inner = { close: () => live?.close() };
      live = openLiveStream({
        url,
        sessionId,
        events: ["tail", "control"],
        onEvent: onFrame,
        onOpen: handleOpen,
        onFailure: handleFailure,
      });
    }

    const closeCurrent = (): void => {
      inner?.close();
      inner = null;
    };
    onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        retrySchedule.cancel();
        if (inner !== null) {
          closeCurrent();
          dropped = true;
          dispatch({ type: "stream-dropped" });
          publish();
        }
        return;
      }
      if (session.current.stream.phase === "ended") {
        return;
      }
      retrySchedule.cancel();
      closeCurrent();
      openStream();
    };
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
