/**
 * The browser's live SSE entry point. With a stored web session id the relay is
 * read through `fetch` and the id travels only in `WEB_SESSION_HEADER`; with no
 * id `EventSource` is used. Every frame is bounded while its bytes arrive, and
 * every stream failure is a typed reason rather than a thrown error.
 * Browser-safe: no `node:*` imports.
 */

import { WEB_SESSION_HEADER } from "../web-session";

export const MAX_LIVE_SESSION_ID_LENGTH = 256;
export const MAX_SSE_DATA_BYTES = 64 * 1024;
export const MAX_SSE_OTHER_BYTES = 1024;

const VALID_SESSION_HEADER = /^[\x21-\x7e]+$/;
const EVENT_STREAM_TYPE = "text/event-stream";

export type LiveStreamFailure = "unauthenticated" | "dropped";

export interface LiveStreamEvent {
  readonly type: string;
  readonly data: string;
  readonly lastEventId: string;
}

export interface OpenLiveStreamOptions {
  readonly url: string;
  /** The tab's stored web session id, or null when none is stored. */
  readonly sessionId?: string | null;
  /** The closed list of SSE event names the caller accepts. */
  readonly events: readonly string[];
  readonly onEvent: (event: LiveStreamEvent) => void;
  readonly onOpen: () => void;
  readonly onFailure: (reason: LiveStreamFailure) => void;
  /**
   * Leaves an `EventSource` open after an error, so the browser reconnects it
   * by its own rules; `onFailure` and `onOpen` may then be called repeatedly.
   */
  readonly nativeReconnect?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface LiveStreamHandle {
  readonly close: () => void;
}

/** Thrown when `events` is not an array of names; stream failures stay typed. */
export class InvalidEventNamesError extends TypeError {
  constructor() {
    super("events must be an array of event names");
    this.name = "InvalidEventNamesError";
  }
}

interface Frame {
  type: string;
  data: string[];
  dataBytes: number;
  otherBytes: number;
  lastEventId: string;
}

interface FrameReader {
  /** Takes the next bytes; false when a frame passes its bound. */
  readonly push: (bytes: Uint8Array) => boolean;
}

const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const DATA_FIELD = [0x64, 0x61, 0x74, 0x61, 0x3a]; // "data:"
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];
/** The first bytes of a line, enough for a byte order mark and "data: ". */
const LINE_HEAD_BYTES = BYTE_ORDER_MARK.length + DATA_FIELD.length + 1;

function emptyFrame(lastEventId: string): Frame {
  return { type: "message", data: [], dataBytes: 0, otherBytes: 0, lastEventId };
}

/** The most bytes the current line may hold in this frame, by the line's head. */
function lineLimit(line: Uint8Array, length: number, frame: Frame): number {
  const head = Math.min(length, DATA_FIELD.length);
  if (!DATA_FIELD.slice(0, head).every((byte, index) => line[index] === byte)) {
    return MAX_SSE_OTHER_BYTES - frame.otherBytes;
  }
  const space = length > DATA_FIELD.length && line[DATA_FIELD.length] === SPACE ? 1 : 0;
  const separator = frame.data.length > 0 ? 1 : 0;
  return DATA_FIELD.length + space + MAX_SSE_DATA_BYTES - frame.dataBytes - separator;
}

function lineEnd(bytes: Uint8Array, from: number): number {
  let at = from;
  while (at < bytes.length && bytes[at] !== LF && bytes[at] !== CR) {
    at += 1;
  }
  return at;
}

/**
 * One SSE decoder with the frame bound: 64 KiB of `data` plus 1 KiB for other
 * lines. The only copy of an unfinished line is a buffer of fixed size, and a
 * line's bytes are counted against what its frame has left before they are
 * copied or decoded, so a fetched chunk of any size adds nothing past the
 * bound. Field names are matched against a closed list (`event`, `data`, `id`),
 * never used as object keys; every other field line, `retry` included, is
 * ignored but counted.
 */
function createFrameReader(
  events: readonly string[],
  onEvent: (event: LiveStreamEvent) => void,
): FrameReader {
  // A byte order mark is removed at the start of the stream only, not per line.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const line = new Uint8Array(LINE_HEAD_BYTES + MAX_SSE_DATA_BYTES);
  let length = 0;
  let firstLine = true;
  let afterCr = false;
  let frame = emptyFrame("");

  const copy = (bytes: Uint8Array): void => {
    line.set(bytes, length);
    length += bytes.length;
  };
  const dropByteOrderMark = (): void => {
    if (!firstLine || length < BYTE_ORDER_MARK.length) {
      return;
    }
    firstLine = false;
    if (BYTE_ORDER_MARK.every((byte, index) => line[index] === byte)) {
      line.copyWithin(0, BYTE_ORDER_MARK.length, length);
      length -= BYTE_ORDER_MARK.length;
    }
  };
  const append = (bytes: Uint8Array): boolean => {
    const head = bytes.subarray(0, Math.max(0, LINE_HEAD_BYTES - length));
    copy(head);
    dropByteOrderMark();
    const rest = bytes.subarray(head.length);
    if (length + rest.length > lineLimit(line, length, frame)) {
      return false;
    }
    copy(rest);
    return true;
  };
  const dispatch = (): void => {
    const { type, data, lastEventId } = frame;
    frame = emptyFrame(lastEventId);
    if (data.length > 0 && events.includes(type)) {
      onEvent({ type, data: data.join("\n"), lastEventId });
    }
  };
  const addData = (value: string, valueBytes: number): boolean => {
    frame.dataBytes += valueBytes + (frame.data.length > 0 ? 1 : 0);
    frame.data.push(value);
    // Only a `data` line without a colon can still pass the bound here.
    return frame.dataBytes <= MAX_SSE_DATA_BYTES;
  };
  const endLine = (): boolean => {
    const lineBytes = length;
    const text = decoder.decode(line.subarray(0, lineBytes));
    length = 0;
    firstLine = false;
    if (lineBytes === 0) {
      dispatch();
      return true;
    }
    const [field = ""] = text.split(":", 1);
    const start = field.length + (text.startsWith(": ", field.length) ? 2 : 1);
    const value = text.slice(start);
    if (field === "data") {
      return addData(value, Math.max(0, lineBytes - start));
    }
    frame.otherBytes += lineBytes;
    if (field === "event") {
      frame.type = value === "" ? "message" : value;
    } else if (field === "id" && !value.includes("\0")) {
      frame.lastEventId = value;
    }
    // Up to four bytes may still become a `data` line, so they are checked here.
    return frame.otherBytes <= MAX_SSE_OTHER_BYTES;
  };

  return {
    push(bytes) {
      let at = 0;
      while (at < bytes.length) {
        // The LF of a CRLF pair, which may arrive in a later chunk than its CR.
        if (afterCr && bytes[at] === LF) {
          at += 1;
        }
        afterCr = false;
        const end = lineEnd(bytes, at);
        if (!append(bytes.subarray(at, end))) {
          return false;
        }
        if (end === bytes.length) {
          return true;
        }
        afterCr = bytes[end] === CR;
        at = end + 1;
        if (!endLine()) {
          return false;
        }
      }
      return true;
    },
  };
}

function isEventStream(response: Response): boolean {
  const type = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  return type === EVENT_STREAM_TYPE;
}

async function readFetchStream(
  options: OpenLiveStreamOptions,
  controller: AbortController,
  setInnerClose: (close: () => void) => void,
  onOpen: () => void,
  onEvent: (event: LiveStreamEvent) => void,
  onFailure: (reason: LiveStreamFailure) => void,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(options.url, {
      method: "GET",
      headers: { accept: EVENT_STREAM_TYPE, [WEB_SESSION_HEADER]: options.sessionId as string },
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    onFailure("dropped");
    return;
  }
  if (response.status === 401) {
    onFailure("unauthenticated");
    return;
  }
  if (!response.ok || response.body === null || !isEventStream(response)) {
    onFailure("dropped");
    return;
  }
  onOpen();
  const reader = response.body.getReader();
  setInnerClose(() => {
    void reader.cancel().catch(() => {});
  });
  const frames = createFrameReader(options.events, onEvent);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        onFailure("dropped");
        return;
      }
      if (!frames.push(value)) {
        onFailure("dropped");
        return;
      }
    }
  } catch {
    onFailure("dropped");
  }
}

function openWithEventSource(
  options: OpenLiveStreamOptions,
  setInnerClose: (close: () => void) => void,
  onOpen: () => void,
  onEvent: (event: LiveStreamEvent) => void,
  onFailure: (reason: LiveStreamFailure) => void,
  onError: () => void,
): void {
  if (typeof EventSource === "undefined") {
    onFailure("dropped");
    return;
  }
  const source = new EventSource(options.url);
  setInnerClose(() => source.close());
  const listener = (incoming: Event): void => {
    const event = incoming as Partial<MessageEvent<string>>;
    if (typeof event.data !== "string" || typeof event.type !== "string") {
      return;
    }
    onEvent({
      type: event.type,
      data: event.data,
      lastEventId: typeof event.lastEventId === "string" ? event.lastEventId : "",
    });
  };
  for (const name of options.events) {
    source.addEventListener(name, listener);
  }
  source.onopen = onOpen;
  source.onerror = () => {
    if (options.nativeReconnect === true) {
      onError();
    } else {
      onFailure("dropped");
    }
  };
}

/**
 * Opens one live relay and returns its close handle. `onFailure` reports only
 * `unauthenticated` (401, or an unusable stored id without any fetch) or
 * `dropped` (any other status, wrong content type, network error, oversized
 * frame or normal end). No callback fires after `close`.
 */
export function openLiveStream(options: OpenLiveStreamOptions): LiveStreamHandle {
  if (
    !Array.isArray(options.events) ||
    !options.events.every((name) => typeof name === "string")
  ) {
    throw new InvalidEventNamesError();
  }
  const controller = new AbortController();
  let finished = false;
  let innerClose: (() => void) | null = null;
  const setInnerClose = (close: () => void): void => {
    if (finished) {
      close();
    } else {
      innerClose = close;
    }
  };
  const finish = (): boolean => {
    if (finished) {
      return false;
    }
    finished = true;
    innerClose?.();
    controller.abort();
    return true;
  };
  const onOpen = (): void => {
    if (!finished) {
      options.onOpen();
    }
  };
  const onEvent = (event: LiveStreamEvent): void => {
    if (!finished) {
      options.onEvent(event);
    }
  };
  const onFailure = (reason: LiveStreamFailure): void => {
    if (finish()) {
      options.onFailure(reason);
    }
  };
  const handle: LiveStreamHandle = { close: () => { finish(); } };
  const { sessionId } = options;
  if (sessionId === null || sessionId === undefined) {
    openWithEventSource(options, setInnerClose, onOpen, onEvent, onFailure, () => {
      if (!finished) {
        options.onFailure("dropped");
      }
    });
    return handle;
  }
  if (
    sessionId.length === 0 ||
    sessionId.length > MAX_LIVE_SESSION_ID_LENGTH ||
    !VALID_SESSION_HEADER.test(sessionId)
  ) {
    onFailure("unauthenticated");
  } else {
    void readFetchStream(
      options,
      controller,
      setInnerClose,
      onOpen,
      onEvent,
      onFailure,
    );
  }
  return handle;
}
