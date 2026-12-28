"use client";

/**
 * The live stream connection of the console page: the one place that opens the
 * relay's `/live/tail` stream for the page's targets. It decodes every frame,
 * keeps the rows, retries a refused or unavailable stream with a growing
 * delay, closes the stream once every target has ended, and follows the tab's
 * visibility. The browser's own reconnect is not relied on: it gives up for
 * good on a refused answer and otherwise reconnects without a growing delay.
 *
 * At any time the connection is in exactly one of these places:
 *
 * | place       | source | retry timer | phase                    |
 * | ----------- | ------ | ----------- | ------------------------ |
 * | following   | one    | none        | `connecting` or `open`   |
 * | waiting     | none   | one         | `offline`, `unavailable` |
 * | hidden      | none   | none        | `offline`, `unavailable` |
 * | ended       | none   | none        | `ended`                  |
 * | stopped     | none   | none        | nothing is reported      |
 *
 * Every way back to `following` sends `reopened`, so an earlier `open` or
 * `unavailable` never describes the new source, and an event counts only while
 * its own source is the current one.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  openLiveStream,
  type LiveStreamEvent,
  type LiveStreamHandle,
} from "../../lib/live/sse-fetch";
import { readStoredWebSessionId } from "../../lib/web-session";
import { createRetrySchedule, type RetrySchedule } from "../lanes/offline-state";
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
} from "./console-view";

/**
 * The rows and how far they can be trusted. `unknown` carries no buffer, so
 * nothing can be shown as an empty stream before a stream has answered; an
 * empty buffer appears only as `live` or `final`, and then no frame was refused.
 */
export type ConsoleRows =
  /** No row is held and nothing says there is none; the phase says why. */
  | { readonly kind: "unknown" }
  /** Rows of an earlier connection; the stream is not open now. */
  | { readonly kind: "last-known"; readonly buffer: TailBuffer }
  /** The stream is open; `state.runs` names a target that is not running. */
  | { readonly kind: "live"; readonly buffer: TailBuffer }
  /** Every target has ended; no row will follow. */
  | { readonly kind: "final"; readonly buffer: TailBuffer };

export interface ConsoleStreamSnapshot {
  readonly state: ConsoleState;
  readonly rows: ConsoleRows;
}

export interface ConsoleStreamOptions {
  /** The attempt ids the page follows, as `readConsoleTargets` accepted them. */
  readonly targets: readonly string[];
  /** Whether the relay API is configured; without it nothing is opened. */
  readonly configured: boolean;
  /** Receives the state together with the rows, first at once and then after every change. */
  readonly onSnapshot: (snapshot: ConsoleStreamSnapshot) => void;
}

export interface ConsoleStreamConnection {
  /** While not following, new rows are counted in `state.newLines`. */
  readonly setFollowing: (following: boolean) => void;
  /** Closes the connection for good; nothing is reported afterwards. */
  readonly stop: () => void;
}

/**
 * The controls of one target that a reopened source may only be repeating. A
 * control carries no number, so its place among the rows tells: `here` follows
 * the old row repeated last, `trailing` follows the target's last row. Each
 * held control accounts for one repetition; any other one is shown.
 */
interface ControlReplay {
  here: TailControlFrame[];
  readonly trailing: TailControlFrame[];
}

interface StreamSession {
  readonly targets: readonly string[];
  readonly onSnapshot: (snapshot: ConsoleStreamSnapshot) => void;
  readonly schedule: RetrySchedule;
  state: ConsoleState;
  /** The state last reported; every change goes through a new state. */
  published: ConsoleState | null;
  buffer: TailBuffer;
  /** Per target, from a reopen until the target's first new row on that source. */
  replays: Map<string, ControlReplay>;
  /** The current source; an event of any other source is ignored. */
  source: LiveStreamHandle | null;
  /** The id of the last frame received, from which a new source resumes. */
  cursor: string | null;
  visible: boolean;
  stopped: boolean;
}

function describeRows(state: ConsoleState, buffer: TailBuffer): ConsoleRows {
  const empty = buffer.rows.length === 0;
  if (empty && state.malformedFrames > 0) {
    return { kind: "unknown" };
  }
  if (state.phase === "open") {
    return { kind: "live", buffer };
  }
  if (state.phase === "ended") {
    return { kind: "final", buffer };
  }
  return empty ? { kind: "unknown" } : { kind: "last-known", buffer };
}

function startingState(targets: readonly string[], configured: boolean): ConsoleState {
  const state = reduceConsoleState(initialConsoleState, { type: "configure", configured }, targets);
  return reduceConsoleState(state, { type: "connect" }, targets);
}

function apply(session: StreamSession, action: ConsoleAction): void {
  session.state = reduceConsoleState(session.state, action, session.targets);
}

/**
 * Reports a changed state. Always the last step of an event, after the source
 * and the timer are settled, so the receiver may stop the connection from here.
 */
function publish(session: StreamSession): void {
  if (session.stopped || session.published === session.state) {
    return;
  }
  session.published = session.state;
  session.onSnapshot({ state: session.state, rows: describeRows(session.state, session.buffer) });
}

function closeSource(session: StreamSession): void {
  session.source?.close();
  session.source = null;
  apply(session, { type: "stream-dropped" });
}

function retryLater(session: StreamSession): void {
  closeSource(session);
  session.schedule.failed(() => {
    reopen(session);
    publish(session);
  });
}

/** Both are controls of the same target. */
function isSameControl(held: TailControlFrame, frame: TailControlFrame): boolean {
  return held.control === frame.control && held.reason === frame.reason;
}

function isRowOf(row: TailRow, id: string): row is TailEventFrame {
  return row.type === "tail" && row.attemptId === id;
}

/** The target's controls after the row at `index`, up to its next row. */
function controlsAfter(rows: readonly TailRow[], id: string, index: number): TailControlFrame[] {
  const controls: TailControlFrame[] = [];
  for (const row of rows.slice(index + 1)) {
    if (isRowOf(row, id)) {
      break;
    }
    if (row.type === "control" && row.target?.id === id) {
      controls.push(row);
    }
  }
  return controls;
}

function startReplay(rows: readonly TailRow[], id: string): ControlReplay {
  const last = rows.findLastIndex((row) => isRowOf(row, id));
  return { here: [], trailing: controlsAfter(rows, id, last) };
}

/** Moves the target's replay to the old row just repeated. */
function followReplay(session: StreamSession, frame: TailEventFrame): void {
  const id = frame.attemptId;
  const replay = session.replays.get(id);
  if (replay === undefined) {
    return;
  }
  const { rows } = session.buffer;
  const isRepeated = (row: TailRow): boolean =>
    isRowOf(row, id) && row.source === frame.source && row.seq === frame.seq;
  const index = rows.findLastIndex(isRepeated);
  const isLast = index === rows.findLastIndex((row) => isRowOf(row, id));
  // What follows the last row is already counted as trailing; a dropped row has no place.
  replay.here = index === -1 || isLast ? [] : controlsAfter(rows, id, index);
}

function takeSame(controls: TailControlFrame[], frame: TailControlFrame): boolean {
  const index = controls.findIndex((held) => isSameControl(held, frame));
  if (index === -1) {
    return false;
  }
  controls.splice(index, 1);
  return true;
}

/** Shows every control but a repeated one; in doubt it is shown twice, never hidden. */
function keepControl(session: StreamSession, frame: TailControlFrame): void {
  const replay = session.replays.get(frame.target?.id ?? "");
  if (replay !== undefined && (takeSame(replay.here, frame) || takeSame(replay.trailing, frame))) {
    return;
  }
  session.buffer = appendTailEvent(session.buffer, frame, session.targets);
}

function takeControl(session: StreamSession, frame: TailControlFrame): void {
  keepControl(session, frame);
  apply(session, frame);
  if (session.state.phase === "ended") {
    closeSource(session);
  } else if (session.state.phase === "unavailable") {
    retryLater(session);
  }
}

function takeTail(session: StreamSession, frame: TailEventFrame): void {
  if (!session.targets.includes(frame.attemptId)) {
    return;
  }
  if (!isNewSequence(session.buffer, frame)) {
    followReplay(session, frame);
    return;
  }
  session.replays.delete(frame.attemptId);
  session.buffer = appendTailEvent(session.buffer, frame, session.targets);
  apply(session, { type: "tail-row" });
  // Only a new row proves the stream works: a failing one also opens and repeats old rows.
  session.schedule.opened();
}

function takeFrame(session: StreamSession, event: LiveStreamEvent): void {
  if (event.lastEventId !== "") {
    session.cursor = event.lastEventId;
  }
  const parsed = parseTailFrame(event.type, event.data);
  if (!parsed.ok) {
    apply(session, { type: "malformed-frame" });
  } else if (parsed.frame.type === "control") {
    takeControl(session, parsed.frame);
  } else {
    takeTail(session, parsed.frame);
  }
}

function openSource(session: StreamSession): void {
  const url = buildTailStreamUrl(session.targets, session.cursor);
  const sessionId = readStoredWebSessionId();
  if (url === null || (sessionId === null && typeof EventSource === "undefined")) {
    // Nothing can be opened, so nothing may read as connecting.
    apply(session, { type: "stream-dropped" });
    return;
  }
  let inner: LiveStreamHandle | null = null;
  const handle: LiveStreamHandle = { close: () => inner?.close() };
  session.source = handle;
  const whileCurrent = (change: () => void): void => {
    if (session.source === handle) {
      change();
      publish(session);
    }
  };
  inner = openLiveStream({
    url,
    // Every reopen and visibility return re-reads the stored id.
    sessionId,
    events: ["tail", "control"],
    onEvent: (event) => whileCurrent(() => takeFrame(session, event)),
    onOpen: () => whileCurrent(() => apply(session, { type: "open" })),
    onFailure: (reason) =>
      whileCurrent(() => {
        if (reason === "dropped") {
          retryLater(session);
        } else {
          closeSource(session);
        }
      }),
  });
}

/** The only way to a second source: every target reports afresh and the rows stay. */
function reopen(session: StreamSession): void {
  apply(session, { type: "reopened" });
  session.replays = new Map(
    session.targets.map((id) => [id, startReplay(session.buffer.rows, id)]),
  );
  openSource(session);
}

function suspend(session: StreamSession): void {
  session.schedule.cancel();
  closeSource(session);
}

function followVisibility(session: StreamSession): void {
  const visible = document.visibilityState === "visible";
  if (visible === session.visible || session.state.phase === "ended") {
    return;
  }
  session.visible = visible;
  if (visible) {
    reopen(session);
  } else {
    suspend(session);
  }
  publish(session);
}

/**
 * Connects to the relay's tail stream. Without a configured API or without a
 * target nothing is opened, now or later, and no timer is set; in a hidden tab
 * the stream is opened once the tab is shown.
 */
export function connectConsoleStream(options: ConsoleStreamOptions): ConsoleStreamConnection {
  const session: StreamSession = {
    targets: options.targets,
    onSnapshot: options.onSnapshot,
    schedule: createRetrySchedule(
      (run, delayMs) => window.setTimeout(run, delayMs),
      (timer) => window.clearTimeout(timer),
    ),
    state: startingState(options.targets, options.configured),
    published: null,
    buffer: emptyTailBuffer,
    replays: new Map(),
    source: null,
    cursor: null,
    visible: document.visibilityState === "visible",
    stopped: false,
  };
  const onVisibility = (): void => followVisibility(session);

  if (session.state.phase === "connecting") {
    document.addEventListener("visibilitychange", onVisibility);
    if (session.visible) {
      openSource(session);
    } else {
      suspend(session);
    }
  }
  publish(session);

  return {
    setFollowing: (following) => {
      apply(session, { type: "follow", following });
      publish(session);
    },
    stop: () => {
      session.stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      session.schedule.cancel();
      closeSource(session);
    },
  };
}

export interface UseConsoleStreamOptions {
  readonly targets: readonly string[];
  readonly configured: boolean;
}

export interface ConsoleStream extends ConsoleStreamSnapshot {
  readonly setFollowing: (following: boolean) => void;
}

/**
 * The connection as a hook. It restarts only when the targets or the
 * configuration change, and never shows the rows of the previous targets.
 */
export function useConsoleStream(options: UseConsoleStreamOptions): ConsoleStream {
  const { targets, configured } = options;
  const key = JSON.stringify({ targets, configured });
  const [held, setHeld] = useState<{ key: string; snapshot: ConsoleStreamSnapshot } | null>(null);
  const connection = useRef<ConsoleStreamConnection | null>(null);

  useEffect(() => {
    const followed = JSON.parse(key) as UseConsoleStreamOptions;
    const opened = connectConsoleStream({
      ...followed,
      onSnapshot: (snapshot) => setHeld({ key, snapshot }),
    });
    connection.current = opened;
    return () => {
      connection.current = null;
      opened.stop();
    };
  }, [key]);

  const setFollowing = useCallback((following: boolean): void => {
    connection.current?.setFollowing(following);
  }, []);

  if (held?.key === key) {
    return { ...held.snapshot, setFollowing };
  }
  return { state: startingState(targets, configured), rows: { kind: "unknown" }, setFollowing };
}
