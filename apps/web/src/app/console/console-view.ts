/**
 * Pure view model for the console page's attempt tails: reading the URL's
 * targets, decoding one relay frame, keeping the bounded row buffer,
 * filtering and error lookup, the stream state, and the plain-text copy.
 *
 * Every input is decoded once, here, through one schema, and every later read
 * uses the decoded value. Every refusal is a typed result; nothing here throws
 * on input and nothing logs. No React, no `node:*` imports.
 */

import { createCodec } from "@fleet/shared";
import type { CodecEnv } from "@fleet/shared";

/** One frame may not exceed this many bytes, as the relay bounds its lines. */
export const MAX_FRAME_BYTES = 64 * 1024;
/** One attempt id may not exceed this many characters, as the route bounds it. */
export const MAX_TARGET_LENGTH = 128;
export const MAX_TARGETS = 16;
/** The codec's own string ceiling; `text` is longer and is checked by hand. */
export const MAX_CODEC_TEXT_CHARS = 16_384;
/** One attempt id matches the route's pattern; `.` and `..` would move the path. */
const TARGET_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** A control reason, including the ones the relay adds itself. */
const REASON_PATTERN = "[a-z][a-z-]{0,63}";
/** The plain text of one summary field, as the relay bounds it. */
const MAX_SUMMARY_TEXT_CHARS = 512;
const MAX_ROWS = 2000;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_CURSOR_CHARS = 200;

// eslint-disable-next-line no-control-regex -- refusing control characters is the job here
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** Every control character except the line feed and the tab. */
const COPY_CONTROL_CHARS = /[^\P{Cc}\n\t]/gu;

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

export type ConsoleTargetsResult =
  | { readonly ok: true; readonly targets: readonly string[] }
  | {
      readonly ok: false;
      readonly reason:
        | "not-a-list"
        | "invalid-target"
        | "repeated-target"
        | "too-many-targets";
    };

function validTargetId(value: unknown): value is string {
  // `.` and `..` would change the request path, as the relay refuses them too.
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    TARGET_PATTERN.test(value)
  );
}

/**
 * The page's attempt ids, read once from the query value: one string is one
 * id, an array is its ids, and `undefined` is none. Everything else,
 * an array-like object included, is refused.
 */
export function readConsoleTargets(values: unknown): ConsoleTargetsResult {
  if (values === undefined) {
    return { ok: true, targets: [] };
  }
  if (typeof values === "string") {
    return validTargetId(values)
      ? { ok: true, targets: [values] }
      : { ok: false, reason: "invalid-target" };
  }
  if (!Array.isArray(values)) {
    return { ok: false, reason: "not-a-list" };
  }
  if (values.length > MAX_TARGETS) {
    return { ok: false, reason: "too-many-targets" };
  }
  if (values.length < 1) {
    return { ok: false, reason: "not-a-list" };
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (!validTargetId(value)) {
      return { ok: false, reason: "invalid-target" };
    }
    if (seen.has(value)) {
      return { ok: false, reason: "repeated-target" };
    }
    seen.add(value);
  }
  return { ok: true, targets: [...seen] };
}

// ---------------------------------------------------------------------------
// Frame decoding
// ---------------------------------------------------------------------------

export type TailSource = "runner" | "conductor";
export type TailEventKind =
  | "status"
  | "tool-call"
  | "tool-result"
  | "message"
  | "error"
  | "gap";
export type TailControlName = "gap" | "ended" | "unavailable";

export interface TailEventFrame {
  readonly type: "tail";
  readonly attemptId: string;
  readonly source: TailSource;
  readonly seq: number;
  readonly at: string;
  readonly kind: TailEventKind;
  readonly summary: Readonly<Record<string, string | number>>;
  readonly redaction: "none" | "redacted";
  readonly text: string | null;
}

export interface TailControlFrame {
  readonly type: "control";
  readonly control: TailControlName;
  readonly reason: string;
  readonly target:
    | { readonly type: "attempt"; readonly id: string }
    | null;
}

export type TailFrame = TailEventFrame | TailControlFrame;

/** Every refusal of a frame is the one typed `malformed` result. */
export type TailFrameResult =
  | { readonly ok: true; readonly frame: TailFrame }
  | { readonly ok: false; readonly reason: "malformed" };

const malformed: TailFrameResult = { ok: false, reason: "malformed" };

/** All input here is parsed text, which can hold no accessor and no trap. */
const codecEnv: CodecEnv = { isProxy: () => false };

const attemptIdField = {
  kind: "string",
  maxLength: MAX_TARGET_LENGTH,
  pattern: "[A-Za-z0-9._-]+",
} as const;

const summaryTextField = {
  kind: "string",
  maxLength: MAX_SUMMARY_TEXT_CHARS,
} as const;

const tailCodec = createCodec(
  "web.console.tail-frame",
  {
    kind: "object",
    exact: true,
    fields: {
      schemaVersion: { kind: "literal", value: 1 },
      source: {
        kind: "object",
        exact: true,
        fields: {
          attemptId: attemptIdField,
          kind: { kind: "enum", values: ["runner", "conductor"] },
        },
      },
      seq: { kind: "integer", min: 0 },
      at: { kind: "string", maxLength: 32 },
      kind: {
        kind: "enum",
        values: [
          "status",
          "tool-call",
          "tool-result",
          "message",
          "error",
          "gap",
        ],
      },
      summary: {
        kind: "object",
        exact: true,
        fields: {
          tool: { optional: summaryTextField },
          path: { optional: summaryTextField },
          model: { optional: summaryTextField },
          bytes: { optional: { kind: "number", min: 0 } },
          elapsedMs: { optional: { kind: "number", min: 0 } },
          exit: { optional: { kind: "integer" } },
          missing: { optional: { kind: "integer", min: 1 } },
        },
      },
      redaction: { kind: "enum", values: ["none", "redacted"] },
    },
  },
  codecEnv,
);

const controlCodec = createCodec(
  "web.console.control-frame",
  {
    kind: "object",
    exact: true,
    fields: {
      control: { kind: "enum", values: ["gap", "ended", "unavailable"] },
      reason: { kind: "string", maxLength: 64, pattern: REASON_PATTERN },
      target: {
        kind: "nullable",
        of: {
          kind: "object",
          exact: true,
          fields: { type: { kind: "literal", value: "attempt" }, id: attemptIdField },
        },
      },
    },
  },
  codecEnv,
);

const encoder = new TextEncoder();

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 32) {
    return false;
  }
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function plainSummaryText(value: unknown): value is string {
  return typeof value === "string" && !CONTROL_CHARS.test(value);
}

function validSummary(summary: Readonly<Record<string, unknown>>): boolean {
  for (const key of ["tool", "path", "model"]) {
    const field = summary[key];
    if (field !== undefined && !plainSummaryText(field)) {
      return false;
    }
  }
  return true;
}

/** The `text` field is decoded by hand: the codec's ceiling is lower than the frame's. */
function handCheckedText(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\u0000");
}

/**
 * One SSE frame of the relay stream, decoded once. `event` names the frame
 * (`tail` or `control`) and `data` is its JSON text. A frame past its byte
 * bound, text that does not parse, an id past its length bound, a missing
 * field, a `null`, a wrong type, an unknown key or a reserved key is the
 * typed `malformed` result and is never shown.
 */
export function parseTailFrame(event: string, data: string): TailFrameResult {
  if ((event !== "tail" && event !== "control") || typeof data !== "string") {
    return malformed;
  }
  if (encoder.encode(data).byteLength > MAX_FRAME_BYTES) {
    return malformed;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return malformed;
  }
  if (event === "control") {
    return parseControlFrame(parsed);
  }
  return parseEventFrame(parsed);
}

function parseControlFrame(parsed: unknown): TailFrameResult {
  const decoded = controlCodec.decode(parsed);
  if (!decoded.ok) {
    return malformed;
  }
  const { control, reason, target } = decoded.value;
  return {
    ok: true,
    frame: { type: "control", control, reason, target },
  };
}

function parseEventFrame(parsed: unknown): TailFrameResult {
  if (!isRecord(parsed)) {
    return malformed;
  }
  const text = parsed["text"];
  if (text !== undefined && !handCheckedText(text)) {
    return malformed;
  }
  const rest: JsonRecord = { ...parsed };
  delete rest["text"];
  const decoded = tailCodec.decode(rest);
  if (!decoded.ok) {
    return malformed;
  }
  const value = decoded.value;
  if (!isTimestamp(value.at) || !validSummary(value.summary)) {
    return malformed;
  }
  return {
    ok: true,
    frame: {
      type: "tail",
      attemptId: value.source.attemptId,
      source: value.source.kind,
      seq: value.seq,
      at: value.at,
      kind: value.kind,
      summary: value.summary,
      redaction: value.redaction,
      text: typeof text === "string" ? text : null,
    },
  };
}

// ---------------------------------------------------------------------------
// The row buffer
// ---------------------------------------------------------------------------

/** One shown row: a tail frame, a control frame, or the marker of dropped rows. */
export type TailRow =
  | TailEventFrame
  | TailControlFrame
  | { readonly type: "dropped" };

const DROPPED_ROW: TailRow = { type: "dropped" };

export interface TailBuffer {
  readonly rows: readonly TailRow[];
  readonly textBytes: number;
  /** The sequence number of the last row taken, per attempt id and source. */
  readonly lastSeq: Readonly<Record<string, number>>;
  /** The last gap taken, as `gapKey` names it, per attempt id and source. */
  readonly lastGap: Readonly<Record<string, string>>;
}

export const emptyTailBuffer: TailBuffer = { rows: [], textBytes: 0, lastSeq: {}, lastGap: {} };

function rowTextBytes(row: TailRow): number {
  return row.type === "tail" && row.text !== null
    ? encoder.encode(row.text).byteLength
    : 0;
}

/** The attempt a row names, or null when it names none. */
function rowAttemptId(row: TailRow): string | null {
  switch (row.type) {
    case "tail":
      return row.attemptId;
    case "control":
      return row.target?.id ?? null;
    case "dropped":
      return null;
  }
}

function seqKey(attemptId: string, source: TailSource): string {
  // An attempt id never carries `:`, so the pair is one key.
  return `${attemptId}:${source}`;
}

/**
 * Adds one decoded frame to the buffer. The buffer holds at most 2,000 rows
 * and 256 KiB of text; when a row no longer fits, the oldest rows are dropped
 * and one gap row stands in for them. A tail row whose sequence number is not
 * above the last one of its attempt and source is ignored, because a resumed
 * stream sends the other source and the other attempts again from the start;
 * only a gap at the resume position is still taken, once. A row of an attempt that is not one of `targets` is ignored too,
 * so the sequence numbers kept are bounded by the targets.
 */
export function appendTailEvent(
  buffer: TailBuffer,
  row: TailRow,
  targets: readonly string[],
): TailBuffer {
  const attemptId = rowAttemptId(row);
  if (attemptId !== null && !targets.includes(attemptId)) {
    return buffer;
  }
  const add = rowTextBytes(row);
  if (add > MAX_TEXT_BYTES) {
    return buffer;
  }
  if (row.type === "tail" && !isNewSequence(buffer, row)) {
    return buffer;
  }
  let rows = buffer.rows;
  let textBytes = buffer.textBytes;
  let dropped = false;
  // One slot is kept for the gap row the drop leaves behind.
  while (rows.length + 1 >= MAX_ROWS || textBytes + add > MAX_TEXT_BYTES) {
    const oldest = rows[0];
    if (oldest === undefined) {
      break;
    }
    rows = rows.slice(1);
    textBytes -= rowTextBytes(oldest);
    dropped = true;
  }
  if (dropped) {
    rows = [DROPPED_ROW, ...rows];
  }
  const taken = { rows: [...rows, row], textBytes: textBytes + add };
  if (row.type !== "tail") {
    return { ...buffer, ...taken };
  }
  const key = seqKey(row.attemptId, row.source);
  return {
    ...taken,
    lastSeq: { ...buffer.lastSeq, [key]: row.seq },
    lastGap: row.kind === "gap" ? { ...buffer.lastGap, [key]: gapKey(row) } : buffer.lastGap,
  };
}

/** Names one gap of a source: where it stands and how much is missing. */
function gapKey(gap: TailEventFrame): string {
  return `${gap.seq}:${gap.summary["missing"]}`;
}

/**
 * Whether a gap stands at the position a stream was resumed from: rows were
 * lost there although its sequence number is not a new one. The runner's gap
 * carries the position itself. The conductor's carries the length of a journal
 * that ends before the position, and counts the entries missing up to it.
 * The gap taken last is not taken again when a reopened stream repeats it.
 */
function isGapAtPosition(buffer: TailBuffer, frame: TailEventFrame, position: number): boolean {
  if (
    frame.kind !== "gap" ||
    buffer.lastGap[seqKey(frame.attemptId, frame.source)] === gapKey(frame)
  ) {
    return false;
  }
  const missing = frame.source === "conductor" ? Number(frame.summary["missing"]) : 0;
  return frame.seq + missing === position;
}

/**
 * Whether the buffer has not shown the frame yet. The targets are not checked
 * here: a caller passes only frames of its own targets.
 */
export function isNewSequence(buffer: TailBuffer, frame: TailEventFrame): boolean {
  const seen = buffer.lastSeq[seqKey(frame.attemptId, frame.source)];
  return seen === undefined || frame.seq > seen || isGapAtPosition(buffer, frame, seen);
}

export interface TailFilter {
  readonly attemptId?: string;
  readonly kind?: TailEventKind;
}

/** The tail rows that match both filters; control and gap-marker rows never match. */
export function filterTailEvents(
  buffer: TailBuffer,
  filter: TailFilter,
): readonly TailEventFrame[] {
  return buffer.rows.filter(
    (row): row is TailEventFrame =>
      row.type === "tail" &&
      (filter.attemptId === undefined || row.attemptId === filter.attemptId) &&
      (filter.kind === undefined || row.kind === filter.kind),
  );
}

/**
 * A row worth jumping to: an error event, an event whose summary carries a
 * non-zero exit code, or an `unavailable` control.
 */
export function isErrorRow(row: TailRow): boolean {
  if (row.type === "control") {
    return row.control === "unavailable";
  }
  if (row.type !== "tail") {
    return false;
  }
  if (row.kind === "error") {
    return true;
  }
  const exit = row.summary["exit"];
  return typeof exit === "number" && exit !== 0;
}

/** The index of the next error row at or after `from`, or null. */
export function findNextError(
  buffer: TailBuffer,
  from: number,
): number | null {
  for (let i = Math.max(0, from); i < buffer.rows.length; i += 1) {
    if (isErrorRow(buffer.rows[i] as TailRow)) {
      return i;
    }
  }
  return null;
}

/** The index of the previous error row strictly before `from`, or null. */
export function findPreviousError(
  buffer: TailBuffer,
  from: number,
): number | null {
  for (let i = Math.min(from, buffer.rows.length) - 1; i >= 0; i -= 1) {
    if (isErrorRow(buffer.rows[i] as TailRow)) {
      return i;
    }
  }
  return null;
}

/**
 * The text a copy of the row may carry: its own text only when the row is not
 * withheld. Withheld text is never printed. Line breaks are copied as line
 * feeds and tabs are kept; every other control character is left out.
 */
export function formatPlainTextCopy(row: TailRow): string | null {
  if (row.type !== "tail" || row.redaction !== "none" || row.text === null) {
    return null;
  }
  return row.text.replaceAll(/\r\n?/g, "\n").replaceAll(COPY_CONTROL_CHARS, "");
}

// ---------------------------------------------------------------------------
// The stream state
// ---------------------------------------------------------------------------

export type ConsolePhase =
  | "not-configured"
  | "idle"
  | "connecting"
  | "open"
  | "offline"
  | "ended"
  | "unavailable";

/** What the connection itself is doing, whatever the targets have reported. */
export type ConsoleConnection = Exclude<ConsolePhase, "ended" | "unavailable">;

export type TargetRunState = "running" | "ended" | "unavailable";

export interface ConsoleState {
  /** Always derived from `connection`, `runs` and the targets. */
  readonly phase: ConsolePhase;
  readonly connection: ConsoleConnection;
  /** A target without an entry here is running. */
  readonly runs: Readonly<Record<string, TargetRunState>>;
  /** New lines seen while not following, cleared when following resumes. */
  readonly newLines: number;
  readonly following: boolean;
  /** Frames refused as malformed since the page connected; none is shown. */
  readonly malformedFrames: number;
}

export const initialConsoleState: ConsoleState = {
  phase: "idle",
  connection: "idle",
  runs: {},
  newLines: 0,
  following: true,
  malformedFrames: 0,
};

export type ConsoleAction =
  | { readonly type: "configure"; readonly configured: boolean }
  /**
   * Opens a new stream for new targets, so it starts from the initial state even
   * after `ended`; `reopened` is the one that keeps a finished phase.
   */
  | { readonly type: "connect" }
  | { readonly type: "open" }
  | { readonly type: "stream-dropped" }
  | {
      readonly type: "control";
      readonly control: TailControlName;
      readonly reason: string;
      readonly target: { readonly type: "attempt"; readonly id: string } | null;
    }
  | { readonly type: "reopened" }
  | { readonly type: "tail-row"; readonly attemptId?: string }
  | { readonly type: "malformed-frame" }
  | { readonly type: "follow"; readonly following: boolean };

/** A target's own recorded state; a target with no entry of its own is running. */
function recordedRunState(
  runs: Readonly<Record<string, TargetRunState>>,
  id: string,
): TargetRunState {
  return Object.hasOwn(runs, id) ? runs[id] : "running";
}

/**
 * The one place the phase comes from. While a target is running the
 * connection decides; once none is, the targets do, in whatever order they
 * finished. Without a target there is nothing to connect to.
 */
function derivePhase(
  connection: ConsoleConnection,
  runs: Readonly<Record<string, TargetRunState>>,
  targets: readonly string[],
): ConsolePhase {
  if (connection === "not-configured") {
    return connection;
  }
  if (targets.length === 0) {
    return "idle";
  }
  const states = new Set(targets.map((id) => recordedRunState(runs, id)));
  if (states.has("running")) {
    return connection;
  }
  return states.has("unavailable") ? "unavailable" : "ended";
}

function reduceControl(
  state: ConsoleState,
  action: Extract<ConsoleAction, { type: "control" }>,
  targets: readonly string[],
): ConsoleState {
  if (action.control === "gap") {
    return state;
  }
  // A session outage is reported as unavailable while the stream goes on.
  if (
    action.control === "unavailable" &&
    action.reason === "session-events-unavailable"
  ) {
    return state;
  }
  const id = action.target?.id;
  if (id === undefined || !targets.includes(id)) {
    return state;
  }
  // A target that has ended stays ended until a reopened stream starts it afresh.
  if (recordedRunState(state.runs, id) === "ended") {
    return state;
  }
  const runState: TargetRunState =
    action.control === "ended" ? "ended" : "unavailable";
  return { ...state, runs: { ...state.runs, [id]: runState } };
}

/**
 * The `runs` record without one unavailable target, or `runs` itself when
 * nothing may be cleared: an id left out, an id the page does not follow, or a
 * target that already reads `ended` or still `running`. An own entry is taken
 * out through `Object.fromEntries`, so inherited keys stay untouched.
 */
function clearUnavailableRun(
  runs: Readonly<Record<string, TargetRunState>>,
  id: string | undefined,
  targets: readonly string[],
): Readonly<Record<string, TargetRunState>> {
  if (
    id === undefined ||
    !targets.includes(id) ||
    recordedRunState(runs, id) !== "unavailable"
  ) {
    return runs;
  }
  return Object.fromEntries(
    Object.entries(runs).filter(([key]) => key !== id),
  );
}

/** What a connection reports; without a configured API there is none. */
const CONNECTION_ACTIONS: ReadonlySet<ConsoleAction["type"]> = new Set([
  "connect",
  "open",
  "stream-dropped",
  "reopened",
] as const);

/** Applies the action to everything but the phase. */
function applyAction(
  state: ConsoleState,
  action: ConsoleAction,
  targets: readonly string[],
): ConsoleState {
  if (state.connection === "not-configured" && CONNECTION_ACTIONS.has(action.type)) {
    return state;
  }
  switch (action.type) {
    case "configure":
      return {
        ...state,
        connection: action.configured ? "idle" : "not-configured",
        runs: {},
      };
    case "connect":
      return {
        ...initialConsoleState,
        connection: "connecting",
        following: state.following,
      };
    case "open":
      return state.connection === "connecting"
        ? { ...state, connection: "open" }
        : state;
    case "stream-dropped":
      return { ...state, connection: "offline" };
    case "reopened":
      // Every target starts afresh as running; the counts stay.
      return state.phase === "ended"
        ? state
        : { ...state, connection: "connecting", runs: {} };
    case "follow":
      return {
        ...state,
        following: action.following,
        newLines: action.following ? 0 : state.newLines,
      };
    case "tail-row":
      return {
        ...state,
        runs: clearUnavailableRun(state.runs, action.attemptId, targets),
        newLines: state.following ? state.newLines : state.newLines + 1,
      };
    case "malformed-frame":
      return { ...state, malformedFrames: state.malformedFrames + 1 };
    case "control":
      return reduceControl(state, action, targets);
  }
}

/**
 * The stream state after one frame or connection event. `targets` is the list
 * of attempt ids the page follows: `ended` is read only when every one of them
 * has sent an `ended` control, and `unavailable` only when no target is left
 * running and at least one was unavailable. Either stays when the connection
 * then drops, since nothing was left to follow.
 */
export function reduceConsoleState(
  state: ConsoleState,
  action: ConsoleAction,
  targets: readonly string[],
): ConsoleState {
  const next = applyAction(state, action, targets);
  return { ...next, phase: derivePhase(next.connection, next.runs, targets) };
}

// ---------------------------------------------------------------------------
// The stream URL
// ---------------------------------------------------------------------------

/**
 * The relay stream's address for the page's targets, with the resume cursor
 * when one is held. Nothing is built without a valid target.
 */
export function buildTailStreamUrl(
  targets: readonly string[],
  after?: string | null,
): string | null {
  if (targets.length < 1 || !targets.every((id) => validTargetId(id))) {
    return null;
  }
  const params = targets.map((id) => `attemptId=${encodeURIComponent(id)}`);
  if (
    typeof after === "string" &&
    after.length > 0 &&
    after.length <= MAX_CURSOR_CHARS
  ) {
    params.push(`after=${encodeURIComponent(after)}`);
  }
  return `/live/tail?${params.join("&")}`;
}
