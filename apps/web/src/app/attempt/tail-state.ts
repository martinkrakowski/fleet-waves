/**
 * Pure view model for the attempt page's tail pane: the pane's own reading of
 * the tail, the commands it offers and the lines it shows.
 *
 * The pane reads the tail events and the record, never the connection: an open
 * or a dropped stream says nothing about what the runner is doing. The
 * connection does say what the pane can see: a stream that cannot answer
 * leaves the pane unable to observe, and the pane says that instead of reading
 * the age of a last event it can no longer follow. Only an `ended` control
 * ends the pane, and only the record says what the runner is recorded as
 * doing. Nothing here throws on input and nothing logs.
 */

import type { ConsoleState, TailEventFrame, TailRow } from "../console/console-view";
import { cliCommand, relativeTime } from "./live-view";

/** What the pane reads of the tail. */
export type TailPanePhase =
  | "not-started"
  | "running"
  | "silent"
  | "ended"
  | "unavailable";

/** An event older than this reads as silence rather than as running. */
export const SILENT_AFTER_MS = 120_000;

/** The most tail events the pane shows; the older ones are dropped. */
export const MAX_TAIL_EVENTS = 200;

/** What the pane says when the record holds no state of the runner. */
export const UNKNOWN_RUNNER_STATE = "unknown";

export interface TailPaneState {
  readonly phase: TailPanePhase;
  /** What the record holds of the runner; `unknown` when it holds nothing. */
  readonly runnerState: string;
  /** How old the newest event is, in ms; null when there is none or its time cannot be read. */
  readonly ageMs: number | null;
  /** The newest event's recorded time; null when there is no event. */
  readonly lastEventAtIso: string | null;
}

export interface TailPaneInput {
  /** The attempt the pane follows. */
  readonly attemptId: string;
  /** The rows the pane holds, in the order they arrived. */
  readonly rows: readonly TailRow[];
  /** The stream's own state, as the console reducer keeps it. */
  readonly stream: ConsoleState;
  /** The attempt's recorded state; null when the record holds none. */
  readonly recordedState: string | null;
  /** The clock, in ms since the epoch. */
  readonly nowMs: number;
}

/** The recorded state of the runner, or `unknown` when the record holds none. */
function recordedRunnerState(recordedState: string | null): string {
  const trimmed = recordedState === null ? "" : recordedState.trim();
  return trimmed === "" ? UNKNOWN_RUNNER_STATE : trimmed;
}

/** The last event of the attempt in arrival order, or null when there is none. */
function lastEvent(
  rows: readonly TailRow[],
  attemptId: string,
): TailEventFrame | null {
  let found: TailEventFrame | null = null;
  for (const row of rows) {
    if (row.type === "tail" && row.attemptId === attemptId) {
      found = row;
    }
  }
  return found;
}

/**
 * How old the event is, in ms. A time that cannot be read has no age; a time
 * in the future is no age old, because the clock of the runner may differ.
 */
function eventAgeMs(at: string, nowMs: number): number | null {
  const then = Date.parse(at);
  if (!Number.isFinite(then) || !Number.isFinite(nowMs)) {
    return null;
  }
  return Math.max(0, nowMs - then);
}

/** Whether the stream cannot answer: it failed, or it was never configured. */
function streamIsUnavailable(stream: ConsoleState): boolean {
  return (
    stream.phase === "unavailable" ||
    stream.phase === "offline" ||
    stream.phase === "not-configured"
  );
}

/**
 * The pane's reading of the tail. An `ended` control ends the pane and nothing
 * else does. A stream that cannot answer leaves the pane unable to observe
 * new events, so the pane reads that and not the age of a last event it can
 * no longer follow: the rows it holds are older news, not a quiet tail.
 * Without an event there is nothing to read: the pane is not started. With an
 * event the pane reads the age of the newest one: under two minutes old it
 * runs, older it is silent and the record says what the runner is doing.
 */
function panePhase(
  stream: ConsoleState,
  hasEvent: boolean,
  ageMs: number | null,
): TailPanePhase {
  if (stream.phase === "ended") {
    return "ended";
  }
  if (streamIsUnavailable(stream)) {
    return "unavailable";
  }
  if (!hasEvent) {
    return "not-started";
  }
  if (ageMs !== null && ageMs < SILENT_AFTER_MS) {
    return "running";
  }
  return "silent";
}

/**
 * The pane's own state. The connection never decides what the runner is
 * doing: only the events and the record do. It decides what the pane can
 * observe, and the pane says so when it cannot.
 */
export function deriveTailPaneState(input: TailPaneInput): TailPaneState {
  const event = lastEvent(input.rows, input.attemptId);
  const ageMs = event === null ? null : eventAgeMs(event.at, input.nowMs);
  return {
    phase: panePhase(input.stream, event !== null, ageMs),
    runnerState: recordedRunnerState(input.recordedState),
    ageMs,
    lastEventAtIso: event === null ? null : event.at,
  };
}

/** One command the pane offers as text. It runs nothing by itself. */
export interface TailPaneCommand {
  readonly op: "collect" | "reconcile";
  readonly label: string;
  readonly command: string;
}

/** The recorded states in which the artifacts are collected already. */
function isAlreadyCollected(runnerState: string): boolean {
  return runnerState === "collected" || runnerState === "cancelled";
}

/**
 * The commands the pane offers. Collect is offered for an ended attempt whose
 * artifacts are not collected yet, reconcile for a silent tail the pane can
 * still observe. Both are text to copy; the pane runs neither.
 */
export function tailPaneCommands(
  state: TailPaneState,
  attemptId: string,
): readonly TailPaneCommand[] {
  const commands: TailPaneCommand[] = [];
  if (state.phase === "ended" && !isAlreadyCollected(state.runnerState)) {
    commands.push({
      op: "collect",
      label: "Collect artifacts",
      command: cliCommand("collect", attemptId),
    });
  }
  if (state.phase === "silent") {
    commands.push({
      op: "reconcile",
      label: "Reconcile",
      command: cliCommand("reconcile", attemptId),
    });
  }
  return commands;
}

/** The summary of one event, as the pane shows it. */
function summaryText(
  summary: Readonly<Record<string, string | number>>,
): string {
  return Object.entries(summary)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
}

/** The lines one row contributes. A withheld text is never shown. */
function rowLines(row: TailRow): readonly string[] {
  switch (row.type) {
    case "tail": {
      if (row.redaction !== "none") {
        return [`#${row.seq} ${row.kind} · text withheld`];
      }
      if (row.text === null) {
        const summary = summaryText(row.summary);
        return [`#${row.seq} ${row.kind}${summary === "" ? "" : ` ${summary}`}`];
      }
      return row.text.split("\n");
    }
    case "control":
      return [
        `— control ${row.control}${row.target === null ? "" : ` ${row.target.id}`}`,
      ];
    case "dropped":
      return ["— earlier rows were dropped from the view"];
  }
}

/**
 * The lines the pane shows: every line of the newest `MAX_TAIL_EVENTS` rows,
 * capped again after the expansion so a multi-line row cannot push the older
 * lines past the same bound.
 */
export function tailPaneLines(rows: readonly TailRow[]): readonly string[] {
  return rows
    .slice(-MAX_TAIL_EVENTS)
    .flatMap((row) => rowLines(row))
    .slice(-MAX_TAIL_EVENTS);
}

/** The clock as an ISO time, or null when it cannot be one. */
function isoNow(nowMs: number): string | null {
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  try {
    return new Date(nowMs).toISOString();
  } catch {
    return null;
  }
}

/**
 * How old the last event is, as text. An event whose time cannot be read has
 * no age, and none is shown; a time in the future has none to show either.
 */
export function tailAgeText(atIso: string | null, nowMs: number): string {
  if (atIso === null) {
    return "";
  }
  const now = isoNow(nowMs);
  if (now === null) {
    return "";
  }
  return relativeTime(atIso, now);
}
