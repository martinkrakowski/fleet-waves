/**
 * The read-only watch panel's poller: a serial cursor poller over the
 * `/conductor/watch` proxy.
 *
 * The panel is a view of one run's output. It never writes, never asks for a
 * mutation and never treats an unknown answer as an empty `ok`: every answer
 * that is not a readable `ok` becomes its own status with a fixed or
 * allowlisted reason, so the view can say what happened instead of showing an
 * empty stream. A missing log (`not-found`) and an `ok` that carries no line
 * yet are separate flags again, because neither is a live stream.
 *
 * The poller is serial: while one read is in flight no second read starts,
 * and an answer that belongs to an earlier run or an earlier poll generation
 * is dropped instead of appended. The generation lives here, never in the
 * component, so the panel only calls `createWatchController` and renders the
 * state it is given.
 *
 * This module is browser code: it imports no `node:*` module, never reads the
 * web client token and reaches the boundary only through the same-origin
 * `/conductor/watch` proxy, which holds the bearer.
 */

import {
  LANE_RUN_ID_PATTERN,
  appendRetainedWatchLines,
  parseWatchEnvelope,
  type WatchPollOutcome,
} from "./map-watch";

/** The default gap between two polls of the watch panel. */
export const DEFAULT_WATCH_POLL_MS = 2_000;

/** The bound on one watch read: a poll must not hold the browser. */
export const WATCH_FETCH_TIMEOUT_MS = 5_000;

/** The same-origin proxy the browser reads: it holds the bearer. */
export const WATCH_PROXY_PATH = "/conductor/watch";

/** The reason an unconfigured boundary reports. */
const NOT_CONFIGURED_REASON = "the api boundary is not configured";

/** The reason a missing run log reports. */
const NO_LOG_REASON = "no run log is recorded for this run yet";

/** The reason an exhausted read budget reports. */
const BUDGET_REASON = "the watch read budget is exhausted";

/** The reason a locally refused run id reports. */
const INVALID_RUN_ID_REASON = "the run id is not a run id";

/** The reason an answer the mapper cannot read reports. */
const UNRECOGNISED_ENVELOPE_REASON =
  "the watch answer was not a recognised envelope";

/** The reason an unparseable answer reports. */
const UNREADABLE_JSON_REASON = "the watch answer was not readable JSON";

/** The reason an unreachable endpoint reports. */
const UNREACHABLE_REASON = "the watch endpoint could not be reached";

/** The reason a cancelled read reports. */
const CANCELLED_REASON = "the watch request was cancelled";

/**
 * What the panel shows about the last read.
 *
 * `streaming` and `eof` are the only statuses that carry output; every other
 * status is a refusal, a gap or a missing answer and never an empty stream.
 */
export type WatchPanelStatus =
  | "idle"
  | "streaming"
  | "eof"
  | "not-configured"
  | "not-found"
  | "unavailable"
  | "budget-exhausted"
  | "refused"
  | "cursor-expired";

/** The state the panel renders. */
export interface WatchPanelState {
  /** The run this view reads. */
  readonly runId: string;
  /** What the last read said. */
  readonly status: WatchPanelStatus;
  /** The retained client buffer; the server log is never touched. */
  readonly lines: readonly string[];
  /** The cursor of the next read; `null` before the first read. */
  readonly cursor: number | null;
  /** Whether the last read reached the end of the retained log. */
  readonly eof: boolean;
  /** How many spans were redacted at ingestion across the reads so far. */
  readonly redactedCount: number;
  /** Whether the last read was an `ok` with no line and cursor `0`. */
  readonly noOutputYet: boolean;
  /** A visible, non-blocking notice, such as a gap after an expired cursor. */
  readonly notice: string | null;
  /** The fixed or allowlisted reason of the last refusal. */
  readonly reason: string | null;
  /** Whether the operator paused the polls of this tab. */
  readonly paused: boolean;
}

/** The state of a panel that has read nothing yet. */
export function initialWatchState(runId: string): WatchPanelState {
  return {
    runId,
    status: "idle",
    lines: [],
    cursor: null,
    eof: false,
    redactedCount: 0,
    noOutputYet: false,
    notice: null,
    reason: null,
    paused: false,
  };
}

/**
 * Applies one read outcome to the state.
 *
 * An `ok` appends its lines to the retained window and advances the cursor.
 * A `cursor-expired` resets the cursor to the earliest cursor the boundary
 * still holds and records a visible gap notice, so dropped lines are never
 * hidden. Every other outcome is a status of its own with a fixed or
 * allowlisted reason; none of them clears the lines the panel already shows.
 */
export function applyWatchPollOutcome(
  state: WatchPanelState,
  outcome: WatchPollOutcome,
): WatchPanelState {
  switch (outcome.outcome) {
    case "ok":
      return {
        ...state,
        status: outcome.eof ? "eof" : "streaming",
        lines: appendRetainedWatchLines(state.lines, outcome.lines),
        cursor: outcome.nextCursor,
        eof: outcome.eof,
        redactedCount: state.redactedCount + outcome.redactedCount,
        noOutputYet: outcome.lines.length === 0 && outcome.nextCursor === 0,
        reason: null,
      };
    case "cursor-expired":
      return {
        ...state,
        status: "cursor-expired",
        cursor: outcome.earliestCursor,
        notice: `earlier output expired; resumed at cursor ${outcome.earliestCursor}`,
        noOutputYet: false,
        reason: null,
      };
    case "not-found":
      return {
        ...state,
        status: "not-found",
        noOutputYet: false,
        reason: NO_LOG_REASON,
      };
    case "unavailable":
      return {
        ...state,
        status: "unavailable",
        noOutputYet: false,
        reason: outcome.reason,
      };
    case "budget-exhausted":
      return {
        ...state,
        status: "budget-exhausted",
        noOutputYet: false,
        reason: BUDGET_REASON,
      };
    case "refused":
      return {
        ...state,
        status: "refused",
        noOutputYet: false,
        reason: outcome.reason,
      };
    case "unconfigured":
      return {
        ...state,
        status: "not-configured",
        noOutputYet: false,
        reason: NOT_CONFIGURED_REASON,
      };
  }
}

/** The read a panel issues: only what the boundary needs to answer it. */
export interface WatchResponse {
  /** The HTTP status of the answer. */
  readonly status: number;
  /** The parsed body; it rejects when the body is not JSON. */
  json(): Promise<unknown>;
}

/** The request a watch read makes. */
export interface WatchRequestInit {
  readonly method: "GET";
  readonly headers: { readonly accept: "application/json" };
  readonly cache: "no-store";
  readonly signal: AbortSignal;
}

/** The transport of one watch read. */
export type WatchFetch = (
  url: string,
  init: WatchRequestInit,
) => Promise<WatchResponse>;

/** The options of one watch read. */
export interface WatchPollOptions {
  /** The transport of the read; the default is the browser's `fetch`. */
  readonly fetchImpl?: WatchFetch;
  /** The bound on the read in milliseconds. */
  readonly timeoutMs?: number;
  /** An external abort: the controller aborts it when the run changes. */
  readonly signal?: AbortSignal;
}

/** The browser's own transport, used when the caller injects none. */
const defaultWatchFetch: WatchFetch = (url, init) => fetch(url, init);

/** The read a panel issues for its state. */
export function watchPollUrl(state: WatchPanelState): string {
  const base = `${WATCH_PROXY_PATH}?runId=${encodeURIComponent(state.runId)}`;
  return state.cursor === null ? base : `${base}&cursor=${state.cursor}`;
}

/** The bound of one read, never above the fixed default. */
function boundedTimeoutMs(timeoutMs: number | undefined): number {
  if (
    timeoutMs === undefined ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > WATCH_FETCH_TIMEOUT_MS
  ) {
    return WATCH_FETCH_TIMEOUT_MS;
  }
  return Math.trunc(timeoutMs);
}

/** One read's deadline: the fixed timeout and the caller's own abort. */
interface WatchDeadline {
  readonly signal: AbortSignal;
  readonly failure: Promise<never>;
  readonly timedOut: () => boolean;
  readonly cancelled: () => boolean;
  readonly dispose: () => void;
}

/**
 * Binds one read to a timeout and to the caller's abort signal. The timeout
 * is armed once and the listener is removed when the read settles, so a read
 * that answers in time never aborts later.
 */
function createDeadline(
  timeoutMs: number,
  external: AbortSignal | undefined,
): WatchDeadline {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  let timedOut = false;
  let cancelled = false;
  let rejectFailure: (reason: unknown) => void = () => undefined;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject;
  });
  void failure.catch(() => undefined);

  const onTimeout = (): void => {
    timedOut = true;
    controller.abort(timeout.reason);
    rejectFailure(new Error("the watch request timed out"));
  };
  const onExternal = (): void => {
    cancelled = true;
    controller.abort(external?.reason);
    rejectFailure(new Error("the watch request was cancelled"));
  };

  timeout.addEventListener("abort", onTimeout, { once: true });
  if (external !== undefined) {
    if (external.aborted) {
      onExternal();
    } else {
      external.addEventListener("abort", onExternal, { once: true });
    }
  }

  return {
    signal: controller.signal,
    failure,
    timedOut: () => timedOut,
    cancelled: () => cancelled,
    dispose: () => {
      timeout.removeEventListener("abort", onTimeout);
      external?.removeEventListener("abort", onExternal);
    },
  };
}

/**
 * The reason a failed transport reports. The failure text of the transport is
 * never echoed: a reason is either the fixed timeout, the fixed cancellation
 * or the fixed unreachable sentence.
 */
function transportReason(
  deadline: WatchDeadline,
  timeoutMs: number,
): string {
  if (deadline.timedOut()) {
    return `the watch request timed out after ${timeoutMs} ms`;
  }
  if (deadline.cancelled()) {
    return CANCELLED_REASON;
  }
  return UNREACHABLE_REASON;
}

/**
 * The status of an answer the mapper cannot read. The proxy's own refusals
 * are named by their status: an unconfigured or unimplemented boundary is
 * `not-configured`, a refused query is `refused` and every other answer is
 * `unavailable` — never an empty `ok`.
 */
function refusalForStatus(status: number): {
  readonly status: WatchPanelStatus;
  readonly reason: string;
} {
  if (status === 501 || status === 503) {
    return { status: "not-configured", reason: NOT_CONFIGURED_REASON };
  }
  if (status === 400 || status === 403) {
    return {
      status: "refused",
      reason: `the watch endpoint refused the read (${status})`,
    };
  }
  if (status >= 200 && status < 300) {
    return { status: "unavailable", reason: UNRECOGNISED_ENVELOPE_REASON };
  }
  return {
    status: "unavailable",
    reason: `the watch endpoint answered ${status}`,
  };
}

/**
 * Reads the watch stream of the state's run once.
 *
 * The run id is checked against the local pattern first: a forged id is
 * refused without a request. The read asks the same-origin proxy for the
 * state's cursor, parses the answer through the watch mapper and applies the
 * outcome. Every failure — a refused transport, a timeout, an unreadable
 * body, an answer the mapper does not know — becomes a status with a fixed
 * reason, and never an empty `ok`.
 */
export async function pollWatchOnce(
  state: WatchPanelState,
  options: WatchPollOptions = {},
): Promise<WatchPanelState> {
  if (!LANE_RUN_ID_PATTERN.test(state.runId)) {
    return {
      ...state,
      status: "refused",
      noOutputYet: false,
      reason: INVALID_RUN_ID_REASON,
    };
  }

  const fetchImpl = options.fetchImpl ?? defaultWatchFetch;
  const timeoutMs = boundedTimeoutMs(options.timeoutMs);
  const deadline = createDeadline(timeoutMs, options.signal);

  try {
    let response: WatchResponse;
    try {
      response = await Promise.race([
        fetchImpl(watchPollUrl(state), {
          method: "GET",
          headers: { accept: "application/json" },
          cache: "no-store",
          signal: deadline.signal,
        }),
        deadline.failure,
      ]);
    } catch {
      return {
        ...state,
        status: "unavailable",
        noOutputYet: false,
        reason: transportReason(deadline, timeoutMs),
      };
    }

    if (deadline.timedOut() || deadline.cancelled()) {
      return {
        ...state,
        status: "unavailable",
        noOutputYet: false,
        reason: transportReason(deadline, timeoutMs),
      };
    }

    let body: unknown;
    try {
      body = await Promise.race([response.json(), deadline.failure]);
    } catch {
      if (deadline.timedOut() || deadline.cancelled()) {
        return {
          ...state,
          status: "unavailable",
          noOutputYet: false,
          reason: transportReason(deadline, timeoutMs),
        };
      }
      return {
        ...state,
        status: "unavailable",
        noOutputYet: false,
        reason: UNREADABLE_JSON_REASON,
      };
    }

    if (deadline.timedOut() || deadline.cancelled()) {
      return {
        ...state,
        status: "unavailable",
        noOutputYet: false,
        reason: transportReason(deadline, timeoutMs),
      };
    }

    const outcome = parseWatchEnvelope(body, response.status);
    if (outcome !== null) {
      if (
        outcome.outcome === "ok" &&
        !(response.status >= 200 && response.status < 300)
      ) {
        // A well-formed `ok` envelope on an error status contradicts the
        // transport: the HTTP status is authoritative, so the answer is a
        // refusal of its own named status, never a successful stream.
        return {
          ...state,
          ...refusalForStatus(response.status),
          noOutputYet: false,
        };
      }
      return applyWatchPollOutcome(state, outcome);
    }
    return { ...state, ...refusalForStatus(response.status), noOutputYet: false };
  } finally {
    deadline.dispose();
  }
}

/** The handle of a scheduled poll. */
export type WatchTimerHandle = number;

/** Schedules the next poll. */
export type WatchSetTimer = (
  callback: () => void,
  delayMs: number,
) => WatchTimerHandle;

/** Cancels a scheduled poll. */
export type WatchClearTimer = (handle: WatchTimerHandle) => void;

/** The options of a watch controller. */
export interface WatchControllerOptions {
  /** The run to read. */
  readonly runId: string;
  /** Whether the boundary is configured at all. */
  readonly configured: boolean;
  /** Receives every state the controller produces. */
  readonly onState: (state: WatchPanelState) => void;
  /** The transport of the reads; the default is the browser's `fetch`. */
  readonly fetchImpl?: WatchFetch;
  /** Schedules the next poll; the default is the browser's timer. */
  readonly setTimer?: WatchSetTimer;
  /** Cancels a scheduled poll; the default is the browser's timer. */
  readonly clearTimer?: WatchClearTimer;
  /** Whether the document is visible; the default reads the document. */
  readonly isVisible?: () => boolean;
  /** The gap between two polls. */
  readonly pollMs?: number;
  /** The bound on one read. */
  readonly timeoutMs?: number;
}

/** The poller the panel drives. */
export interface WatchController {
  /** Starts polling. */
  start(): void;
  /** Stops polling and drops the answer of the read in flight. */
  stop(): void;
  /** Pauses the scheduled polls of this tab. */
  pause(): void;
  /** Resumes the scheduled polls of this tab. */
  resume(): void;
  /** Reads once, now. */
  refresh(): void;
  /** Empties the client view buffer of this tab. */
  clear(): void;
  /** Reads another run and drops the answer of the read in flight. */
  setRunId(runId: string): void;
}

/** The browser's timer, used when the caller injects none. */
const defaultSetTimer: WatchSetTimer = (callback, delayMs) =>
  window.setTimeout(callback, delayMs);

/** The browser's timer, used when the caller injects none. */
const defaultClearTimer: WatchClearTimer = (handle) =>
  window.clearTimeout(handle);

/** The document's visibility, used when the caller injects none. */
const defaultIsVisible = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "visible";

/**
 * Creates the poller of one watch panel.
 *
 * The controller owns the poll loop, the in-flight read and the poll
 * generation. It polls serially: a scheduled poll and a manual refresh that
 * arrive while a read is in flight are skipped, and an answer that belongs to
 * an earlier run or an earlier generation is dropped instead of appended.
 *
 * The controller never reads while the boundary is unconfigured. A scheduled
 * poll is skipped while the operator paused this tab and while the document is
 * hidden; a manual refresh is the operator's own action and is read even then.
 */
export function createWatchController(
  options: WatchControllerOptions,
): WatchController {
  const fetchImpl = options.fetchImpl ?? defaultWatchFetch;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const isVisible = options.isVisible ?? defaultIsVisible;
  const pollMs = options.pollMs ?? DEFAULT_WATCH_POLL_MS;
  const timeoutMs = options.timeoutMs ?? WATCH_FETCH_TIMEOUT_MS;

  let state: WatchPanelState = initialWatchState(options.runId);
  let generation = 0;
  let running = false;
  let paused = false;
  let timer: WatchTimerHandle | null = null;
  let inFlight: AbortController | null = null;

  function publish(next: WatchPanelState): void {
    state = next;
    options.onState(next);
  }

  function clearScheduledPoll(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function abortRead(): void {
    if (inFlight !== null) {
      inFlight.abort();
      inFlight = null;
    }
  }

  function scheduleNextPoll(): void {
    clearScheduledPoll();
    if (!running || paused || !options.configured) {
      return;
    }
    timer = setTimer(() => {
      timer = null;
      void poll(false);
    }, pollMs);
  }

  async function poll(manual: boolean): Promise<void> {
    if (!running || !options.configured) {
      return;
    }
    if (inFlight !== null) {
      // A read is in flight: the poll is serial, so this one is skipped.
      return;
    }
    if (!manual && paused) {
      return;
    }
    if (!manual && !isVisible()) {
      // The tab is hidden: no read is made, but the loop stays alive.
      scheduleNextPoll();
      return;
    }

    const ownGeneration = ++generation;
    const controller = new AbortController();
    inFlight = controller;
    const next = await pollWatchOnce(state, {
      fetchImpl,
      timeoutMs,
      signal: controller.signal,
    });
    if (inFlight === controller) {
      inFlight = null;
    }
    if (!running || ownGeneration !== generation) {
      // The run or the generation moved on: the answer is dropped.
      return;
    }
    if (next.runId !== state.runId) {
      return;
    }
    publish(next);
    scheduleNextPoll();
  }

  function start(): void {
    if (running) {
      return;
    }
    running = true;
    paused = false;
    if (!options.configured) {
      publish({
        ...state,
        status: "not-configured",
        paused: false,
        noOutputYet: false,
        reason: NOT_CONFIGURED_REASON,
      });
      return;
    }
    publish({ ...state, paused: false });
    void poll(false);
  }

  function stop(): void {
    running = false;
    generation += 1;
    clearScheduledPoll();
    abortRead();
  }

  function pause(): void {
    paused = true;
    generation += 1;
    clearScheduledPoll();
    abortRead();
    publish({ ...state, paused: true });
  }

  function resume(): void {
    if (paused) {
      paused = false;
      publish({ ...state, paused: false });
    }
    clearScheduledPoll();
    void poll(true);
  }

  function refresh(): void {
    void poll(true);
  }

  function clear(): void {
    // The client buffer is emptied and the client cursor is reset, so the
    // next read starts at the beginning of the retained log. The server log
    // is never touched. The generation moves on and the read in flight is
    // aborted, so a pending answer cannot republish the lines and cursor
    // that were just cleared.
    generation += 1;
    clearScheduledPoll();
    abortRead();
    publish({ ...initialWatchState(state.runId), paused });
    scheduleNextPoll();
  }

  function setRunId(runId: string): void {
    generation += 1;
    clearScheduledPoll();
    abortRead();
    publish({ ...initialWatchState(runId), paused });
    void poll(false);
  }

  return {
    start,
    stop,
    pause,
    resume,
    refresh,
    clear,
    setRunId,
  };
}
