/**
 * The live stream connection of the console page: one place opens the relay's
 * `/live/tail` stream for the page's targets, feeds every frame to the
 * console reducer, retries a refused or unavailable stream with a growing
 * delay, closes the stream only when every target has ended, and follows the
 * tab's visibility. The browser's own reconnect is not relied on: it gives up
 * for good on a refused answer and otherwise reconnects without a delay.
 */

import { useEffect, useRef } from "react";

import {
  createRetrySchedule,
  type RetrySchedule,
} from "../lanes/offline-state";
import {
  appendTailEvent,
  buildTailStreamUrl,
  initialConsoleState,
  isNewSequence,
  parseTailFrame,
  reduceConsoleState,
  emptyTailBuffer,
  type ConsoleAction,
  type ConsoleState,
  type TailBuffer,
  type TailControlFrame,
  type TailEventFrame,
} from "./console-view";

export interface ConsoleStreamOptions {
  /** The attempt ids the page follows, as `readConsoleTargets` accepted them. */
  readonly targets: readonly string[];
  /** Whether the relay API is configured; without it nothing is opened. */
  readonly configured: boolean;
  /** Receives the reducer's state after every frame and connection event. */
  readonly onState: (state: ConsoleState) => void;
}

interface StreamSession {
  readonly targets: readonly string[];
  readonly onState: (state: ConsoleState) => void;
  readonly schedule: RetrySchedule;
  state: ConsoleState;
  buffer: TailBuffer;
  source: EventSource | null;
  lastEventId: string;
  stopped: boolean;
}

const isEnded = (state: ConsoleState): boolean => state.phase === "ended";

function emit(session: StreamSession, action: ConsoleAction): void {
  session.state = reduceConsoleState(session.state, action, session.targets);
  session.onState(session.state);
}

function closeSource(session: StreamSession): void {
  if (session.source === null) {
    return;
  }
  session.source.close();
  session.source = null;
}

function handleControl(
  session: StreamSession,
  frame: TailControlFrame,
): void {
  emit(session, {
    type: "control",
    control: frame.control,
    reason: frame.reason,
    target: frame.target,
  });
  if (isEnded(session.state)) {
    session.schedule.cancel();
    closeSource(session);
    return;
  }
  if (session.state.phase === "unavailable") {
    closeSource(session);
    session.schedule.failed(() => retry(session));
  }
}

function handleTail(session: StreamSession, frame: TailEventFrame): void {
  if (
    !session.targets.includes(frame.attemptId) ||
    !isNewSequence(session.buffer, frame)
  ) {
    return;
  }
  session.buffer = appendTailEvent(session.buffer, frame, session.targets);
  emit(session, { type: "tail-row" });
  session.schedule.opened();
}

function handleFrameEvent(session: StreamSession, event: Event): void {
  const id = (event as { lastEventId?: unknown }).lastEventId;
  if (typeof id === "string" && id !== "") {
    session.lastEventId = id;
  }
  const data = (event as { data?: unknown }).data;
  if (typeof data !== "string") {
    return;
  }
  const parsed = parseTailFrame(event.type, data);
  if (!parsed.ok) {
    emit(session, { type: "malformed-frame" });
    return;
  }
  if (parsed.frame.type === "control") {
    handleControl(session, parsed.frame);
    return;
  }
  handleTail(session, parsed.frame);
}

function openSource(session: StreamSession): void {
  if (
    session.stopped ||
    session.source !== null ||
    isEnded(session.state)
  ) {
    return;
  }
  const url = buildTailStreamUrl(
    session.targets,
    session.lastEventId === "" ? null : session.lastEventId,
  );
  if (url === null) {
    return;
  }
  const next = new EventSource(url);
  next.onopen = () => {
    emit(session, { type: "open" });
  };
  next.addEventListener("tail", (event) => handleFrameEvent(session, event));
  next.addEventListener("control", (event) =>
    handleFrameEvent(session, event),
  );
  next.onerror = () => {
    emit(session, { type: "stream-dropped" });
    closeSource(session);
    session.schedule.failed(() => retry(session));
  };
  session.source = next;
}

function retry(session: StreamSession): void {
  if (session.stopped || isEnded(session.state)) {
    return;
  }
  emit(session, { type: "reopened" });
  openSource(session);
}

function handleVisibilityChange(session: StreamSession): void {
  if (document.visibilityState !== "visible") {
    closeSource(session);
    session.schedule.cancel();
    return;
  }
  if (session.stopped || isEnded(session.state)) {
    return;
  }
  if (session.state.connection === "offline") {
    emit(session, { type: "reopened" });
  }
  openSource(session);
}

/**
 * Connects the page to the relay's tail stream and returns the function that
 * closes it for good. Without a configured API, without a target, or without
 * an `EventSource` in this environment, nothing is opened and no timer is set.
 */
export function connectConsoleStream(
  options: ConsoleStreamOptions,
): () => void {
  const { targets, configured, onState } = options;
  const initialState = reduceConsoleState(
    initialConsoleState,
    { type: "configure", configured },
    targets,
  );
  if (
    typeof EventSource === "undefined" ||
    !configured ||
    targets.length === 0
  ) {
    onState(initialState);
    return () => {};
  }

  const session: StreamSession = {
    targets,
    onState,
    schedule: createRetrySchedule(
      (run, delayMs) => window.setTimeout(run, delayMs),
      (timer) => window.clearTimeout(timer),
    ),
    state: initialState,
    buffer: emptyTailBuffer,
    source: null,
    lastEventId: "",
    stopped: false,
  };
  const onVisibility = (): void => handleVisibilityChange(session);

  openSource(session);
  emit(session, { type: "connect" });
  openSource(session);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    session.stopped = true;
    document.removeEventListener("visibilitychange", onVisibility);
    session.schedule.cancel();
    closeSource(session);
  };
}

export interface UseConsoleStreamOptions {
  readonly targets: readonly string[];
  readonly configured: boolean;
  readonly onState: (state: ConsoleState) => void;
}

/**
 * The console page's connection as a hook: the wrapper keeps the callback in
 * a ref so the connection itself does not restart on every render, and
 * restarts only when the targets or the configuration change.
 */
export function useConsoleStream(options: UseConsoleStreamOptions): void {
  const { targets, configured, onState } = options;
  const targetsKey = targets.join(",");
  const onStateRef = useRef(onState);
  useEffect(() => {
    onStateRef.current = onState;
  });
  useEffect(() => {
    const parsed = targetsKey === "" ? [] : targetsKey.split(",");
    return connectConsoleStream({
      targets: parsed,
      configured,
      onState: (state) => onStateRef.current(state),
    });
  }, [targetsKey, configured]);
}
