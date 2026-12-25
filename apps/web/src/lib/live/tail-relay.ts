/**
 * Server-side relay for the API boundary's attempt tail JSON-lines streams.
 *
 * One upstream stream is opened per target and all of them are republished as a
 * single same-origin SSE stream. Every upstream line is rebuilt field by field
 * from a closed shape and its text is screened again, so nothing the relay does
 * not know reaches the browser. A `tail` frame carries the id
 * `<type>:<targetId>:<source>:<seq>`, which is the resume cursor; a `control`
 * frame carries `{control, reason, target}`.
 *
 * This module imports no `node:*` module; the token is passed in, never read here.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, normaliseForScreen } from "@fleet/shared";

export interface TailTarget {
  readonly type: "attempt";
  readonly id: string;
}

export interface TailRelayOptions {
  /** The API origin. */
  readonly url: string;
  /** The bearer, or null when the web has none. */
  readonly token: string | null;
  /** 1 to 16 distinct targets. */
  readonly targets: readonly TailTarget[];
  /** A frame id the browser saw last, or null. It resumes only the target it names. */
  readonly after: string | null;
  readonly fetchImpl?: typeof fetch;
  /** When it aborts, an open in progress is abandoned and an open relay is closed. */
  readonly signal?: AbortSignal;
}

export type TailRelay =
  | { readonly status: "streaming"; readonly body: ReadableStream<Uint8Array> }
  | { readonly status: "refused"; readonly reason: "bad-targets" }
  | { readonly status: "unavailable"; readonly reason: string };

const MAX_TARGETS = 16;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_QUEUE_FRAMES = 256;
const MAX_QUEUE_BYTES = 256 * 1024;
const OPEN_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 300_000;
const HEARTBEAT_MS = 15_000;
const MAX_CURSOR_LENGTH = 200;
const SUMMARY_TEXT_LIMIT = 512;
const NEWLINE = 10;

const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SEQ_PATTERN = /^(0|[1-9][0-9]{0,15})$/;
// eslint-disable-next-line no-control-regex -- refusing control characters is the job here
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SOURCES: readonly unknown[] = ["runner", "conductor"];
const KINDS: readonly unknown[] = ["status", "tool-call", "tool-result", "message", "error", "gap"];
const CONTROLS: readonly unknown[] = ["gap", "ended", "unavailable"];
const UPSTREAM_REASONS: readonly unknown[] = [
  "invalid-after",
  "invalid-events",
  "invalid-item",
  "source-not-allowed",
  "queue-overflow",
  "reader-failed",
  "unavailable",
  "ended",
  "other-source-restarted",
  "session-events-unavailable",
];
const EVENT_KEYS = ["schemaVersion", "source", "seq", "at", "kind", "summary", "redaction"];
const SUMMARY_KEYS = ["tool", "path", "bytes", "exit", "elapsedMs", "model", "missing"];

type Fields = Readonly<Record<string, unknown>>;

/** A plain JSON object holding every required key and nothing outside the optional ones. */
function closedRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Fields | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  const known = keys.every((key) => required.includes(key) || optional.includes(key));
  return known && required.every((key) => keys.includes(key)) ? (value as Fields) : null;
}

function holdsSecret(text: string): boolean {
  return [text, normaliseForScreen(text)].some(
    (form) => containsSecretShape(form) || LANE_DIFF_SECRET_PATTERNS.some((p) => p.regex.test(form)),
  );
}

const isCount = (value: unknown, min: number): boolean => Number.isSafeInteger(value) && (value as number) >= min;

const isAmount = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;

const isPlainText = (value: unknown): boolean =>
  typeof value === "string" && value.length <= SUMMARY_TEXT_LIMIT && !CONTROL_CHARS.test(value) && !holdsSecret(value);

const SUMMARY_CHECKS: Readonly<Record<string, (value: unknown) => boolean>> = {
  tool: isPlainText,
  path: isPlainText,
  model: isPlainText,
  bytes: isAmount,
  elapsedMs: isAmount,
  exit: (value) => Number.isSafeInteger(value),
  missing: (value) => isCount(value, 1),
};

function readSummary(value: unknown, isGap: boolean): Fields | null {
  const record = closedRecord(value, [], SUMMARY_KEYS);
  if (record === null || Object.hasOwn(record, "missing") !== isGap) {
    return null;
  }
  const valid = Object.entries(record).every(([key, field]) => SUMMARY_CHECKS[key]?.(field) === true);
  return valid ? record : null;
}

function isTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 32) {
    return false;
  }
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function hasValidScalars(record: Fields): boolean {
  return (
    record.schemaVersion === 1 &&
    isCount(record.seq, 0) &&
    isTimestamp(record.at) &&
    KINDS.includes(record.kind) &&
    (record.redaction === "none" || record.redaction === "redacted")
  );
}

/** A gap carries no text and is never marked redacted; elsewhere text is optional. */
function hasValidText(record: Fields): boolean {
  if (record.kind === "gap") {
    return record.redaction === "none" && !Object.hasOwn(record, "text");
  }
  return !Object.hasOwn(record, "text") || (typeof record.text === "string" && !record.text.includes("\u0000"));
}

interface TailEvent {
  readonly cursor: string;
  readonly data: Fields;
}

function readEvent(value: unknown, attemptId: string): TailEvent | null {
  const record = closedRecord(value, EVENT_KEYS, ["text"]);
  if (record === null || !hasValidScalars(record) || !hasValidText(record)) {
    return null;
  }
  const source = closedRecord(record.source, ["attemptId", "kind"]);
  const summary = readSummary(record.summary, record.kind === "gap");
  if (source === null || summary === null || source.attemptId !== attemptId || !SOURCES.includes(source.kind)) {
    return null;
  }
  const { seq, at, kind, text } = record;
  const withheld = typeof text === "string" && holdsSecret(text);
  return {
    cursor: `${String(source.kind)}:${String(seq)}`,
    data: {
      schemaVersion: 1,
      source: { attemptId, kind: source.kind },
      seq,
      at,
      kind,
      summary,
      redaction: withheld ? "redacted" : record.redaction,
      ...(typeof text === "string" && !withheld ? { text } : {}),
    },
  };
}

function controlFrame(control: unknown, reason: unknown, target: TailTarget | null): string {
  return `event: control\ndata: ${JSON.stringify({ control, reason, target })}\n\n`;
}

interface RelayedLine {
  readonly frame: string;
  readonly ends: boolean;
}

/** The frame for one upstream line, or null when the line is not a known shape. */
function relayLine(text: string, target: TailTarget): RelayedLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const control = closedRecord(parsed, ["control", "reason"]);
  if (control !== null) {
    if (!CONTROLS.includes(control.control) || !UPSTREAM_REASONS.includes(control.reason)) {
      return null;
    }
    // A session outage is reported as unavailable while the stream goes on.
    const ends = control.control !== "gap" && control.reason !== "session-events-unavailable";
    return { frame: controlFrame(control.control, control.reason, target), ends };
  }
  const event = readEvent(parsed, target.id);
  if (event === null) {
    return null;
  }
  const id = `${target.type}:${target.id}:${event.cursor}`;
  return { frame: `event: tail\nid: ${id}\ndata: ${JSON.stringify(event.data)}\n\n`, ends: false };
}

interface Splitter {
  /** Complete lines in the chunk; null stands for one line dropped for its length. */
  push(chunk: Uint8Array): (Uint8Array | null)[];
  /** The unterminated remainder. */
  rest(): Uint8Array;
}

function createSplitter(): Splitter {
  const buffer = new Uint8Array(MAX_LINE_BYTES);
  let length = 0;
  let dropping = false;
  const append = (part: Uint8Array, out: (Uint8Array | null)[]): void => {
    if (dropping) {
      return;
    }
    if (length + part.length > MAX_LINE_BYTES) {
      dropping = true;
      length = 0;
      out.push(null);
      return;
    }
    buffer.set(part, length);
    length += part.length;
  };
  return {
    push(chunk) {
      const out: (Uint8Array | null)[] = [];
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
        append(chunk.subarray(start, end), out);
        if (!dropping) {
          out.push(buffer.slice(0, length));
        }
        dropping = false;
        length = 0;
        start = end + 1;
      }
      append(chunk.subarray(start), out);
      return out;
    },
    rest: () => buffer.slice(0, length),
  };
}

const encoder = new TextEncoder();

/**
 * A bounded queue. A producer waits while it is full, so upstream reads follow
 * the consumer and no frame is dropped.
 */
function createQueue() {
  let items: Uint8Array[] = [];
  let size = 0;
  let waiter: ((bytes: Uint8Array | null) => void) | null = null;
  let blocked: (() => void)[] = [];
  let closed = false;
  // An empty queue takes any frame, so one frame can never block for good.
  const hasRoom = (extra: number): boolean =>
    items.length === 0 || (items.length < MAX_QUEUE_FRAMES && size + extra <= MAX_QUEUE_BYTES);
  const wake = (): void => {
    const resume = blocked;
    blocked = [];
    resume.forEach((resolve) => resolve());
  };
  const hand = (bytes: Uint8Array | null): boolean => {
    const resolve = waiter;
    waiter = null;
    resolve?.(bytes);
    return resolve !== null;
  };
  return {
    /** Resolves once the frame is taken in, or at once when the queue is closed. */
    async push(frame: string): Promise<void> {
      const bytes = encoder.encode(frame);
      while (!closed && !hasRoom(bytes.length)) {
        await new Promise<void>((resolve) => blocked.push(resolve));
      }
      if (closed || hand(bytes)) {
        return;
      }
      items.push(bytes);
      size += bytes.length;
    },
    /** Hands bytes to a waiting reader only; never queues them. */
    offer(frame: string): void {
      if (waiter !== null) {
        hand(encoder.encode(frame));
      }
    },
    /** The next frame, or null once closed and drained. */
    next(): Promise<Uint8Array | null> {
      const item = items.shift();
      if (item !== undefined) {
        size -= item.length;
        wake();
        return Promise.resolve(item);
      }
      if (closed) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    /** No more frames are taken in; `discard` also drops the ones waiting. */
    close(discard: boolean): void {
      closed = true;
      if (discard) {
        items = [];
        size = 0;
      }
      wake();
      if (items.length === 0) {
        hand(null);
      }
    },
  };
}

type Queue = ReturnType<typeof createQueue>;

interface Upstream {
  readonly target: TailTarget;
  readonly abort: AbortController;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
}

function stopUpstream(upstream: Upstream): void {
  upstream.abort.abort();
  void upstream.reader?.cancel().catch(() => {
    // The upstream is going away either way; nothing to report.
  });
}

async function openUpstream(upstream: Upstream, url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<void> {
  const timer = setTimeout(() => upstream.abort.abort(), OPEN_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { ...init, signal: upstream.abort.signal });
    if (upstream.abort.signal.aborted || response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      upstream.abort.abort();
      return;
    }
    upstream.reader = response.body.getReader();
  } catch {
    upstream.abort.abort();
  } finally {
    clearTimeout(timer);
  }
}

/** Reads one upstream to its end, pushing a frame for every line and pausing while the queue is full. */
async function pump(upstream: Upstream, reader: ReadableStreamDefaultReader<Uint8Array>, queue: Queue): Promise<void> {
  const { target } = upstream;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const splitter = createSplitter();
  let ended = false;
  let idle = false;
  const take = async (bytes: Uint8Array | null): Promise<void> => {
    if (bytes === null) {
      await queue.push(controlFrame("gap", "line-too-long", target));
      return;
    }
    if (bytes.length === 0) {
      return;
    }
    let relayed: RelayedLine | null = null;
    try {
      relayed = relayLine(decoder.decode(bytes), target);
    } catch {
      // Not UTF-8: handled as any other unreadable line.
    }
    ended ||= relayed?.ends === true;
    await queue.push(relayed?.frame ?? controlFrame("gap", "malformed-line", target));
  };
  let failure = "stream-closed";
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idle = true;
        stopUpstream(upstream);
      }, IDLE_TIMEOUT_MS);
      const { done, value } = await reader.read();
      // Silence is measured while reading only, never while waiting for the consumer.
      clearTimeout(idleTimer);
      if (done) {
        break;
      }
      for (const line of splitter.push(value)) {
        await take(line);
      }
    }
    await take(splitter.rest());
  } catch {
    failure = "stream-failed";
  }
  clearTimeout(idleTimer);
  if (!ended) {
    await queue.push(controlFrame("unavailable", idle ? "idle" : failure, target));
  }
  stopUpstream(upstream);
}

function areTargets(targets: unknown): targets is readonly TailTarget[] {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > MAX_TARGETS) {
    return false;
  }
  const ids = new Set<string>();
  for (const value of targets as readonly unknown[]) {
    const target = closedRecord(value, ["type", "id"]);
    const id = target?.id;
    if (target?.type !== "attempt" || typeof id !== "string" || !ID_PATTERN.test(id)) {
      return false;
    }
    // "." and ".." would change the request path.
    if (id === "." || id === ".." || ids.has(id)) {
      return false;
    }
    ids.add(id);
  }
  return true;
}

/** The `<source>:<seq>` part of a frame id that names this target, or null. */
function cursorFor(after: unknown, target: TailTarget): string | null {
  if (typeof after !== "string" || after.length > MAX_CURSOR_LENGTH) {
    return null;
  }
  const [type, id, source, seq, ...rest] = after.split(":");
  if (type !== target.type || id !== target.id || rest.length > 0 || !SOURCES.includes(source)) {
    return null;
  }
  if (seq === undefined || !SEQ_PATTERN.test(seq) || !Number.isSafeInteger(Number(seq))) {
    return null;
  }
  return `${source}:${seq}`;
}

function tailUrl(base: string, target: TailTarget, after: unknown): string {
  const cursor = cursorFor(after, target);
  const query = cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`;
  return `${base.replace(/\/+$/, "")}/v1/attempts/${encodeURIComponent(target.id)}/tail${query}`;
}

function relayBody(upstreams: readonly Upstream[], signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  const queue = createQueue();
  const heartbeat = setInterval(() => queue.offer(": keep-alive\n\n"), HEARTBEAT_MS);
  const finish = (discard: boolean): void => {
    clearInterval(heartbeat);
    signal?.removeEventListener("abort", stop);
    queue.close(discard);
  };
  const stop = (): void => {
    finish(true);
    upstreams.forEach(stopUpstream);
  };
  signal?.addEventListener("abort", stop, { once: true });
  const pumps = upstreams.map((upstream) => {
    if (upstream.reader === null) {
      return queue.push(controlFrame("unavailable", "open-failed", upstream.target));
    }
    return pump(upstream, upstream.reader, queue);
  });
  void Promise.all(pumps).then(() => finish(false));
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const bytes = await queue.next();
        if (bytes === null) {
          controller.close();
          return;
        }
        controller.enqueue(bytes);
      },
      cancel: stop,
    },
    { highWaterMark: 1 },
  );
}

export async function createTailRelay(options: TailRelayOptions): Promise<TailRelay> {
  const { url, token, targets, after, fetchImpl = fetch, signal } = options;
  if (!areTargets(targets)) {
    return { status: "refused", reason: "bad-targets" };
  }
  const abandoned: TailRelay = { status: "unavailable", reason: "the request was abandoned" };
  // Read through a call: the signal can abort while the upstreams are opening.
  const isAbandoned = (): boolean => signal?.aborted === true;
  if (isAbandoned()) {
    return abandoned;
  }
  const headers: Record<string, string> = { accept: "application/x-ndjson" };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  const upstreams: Upstream[] = targets.map(({ type, id }) => ({
    target: { type, id },
    abort: new AbortController(),
    reader: null,
  }));
  const stopAll = (): void => upstreams.forEach(stopUpstream);
  signal?.addEventListener("abort", stopAll, { once: true });
  await Promise.all(
    upstreams.map((upstream) =>
      openUpstream(
        upstream,
        tailUrl(url, upstream.target, after),
        { headers, cache: "no-store", redirect: "error" },
        fetchImpl,
      ),
    ),
  );
  signal?.removeEventListener("abort", stopAll);
  if (isAbandoned()) {
    stopAll();
    return abandoned;
  }
  if (upstreams.every((upstream) => upstream.reader === null)) {
    stopAll();
    return { status: "unavailable", reason: "no tail stream could be opened" };
  }
  return { status: "streaming", body: relayBody(upstreams, signal) };
}
