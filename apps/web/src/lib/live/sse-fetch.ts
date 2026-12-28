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
  hasData: boolean;
  lastEventId: string;
}

interface FrameReader {
  readonly push: (text: string) => boolean;
}

const encoder = new TextEncoder();
const DATA_LINE_PREFIX = "data:";
const MAX_DATA_LINE_BYTES = MAX_SSE_DATA_BYTES + "data: ".length;

function incompleteLineLimit(line: string): number {
  if (line.startsWith(DATA_LINE_PREFIX)) {
    return MAX_DATA_LINE_BYTES;
  }
  if (line.length <= "data".length && "data".startsWith(line)) {
    return MAX_DATA_LINE_BYTES;
  }
  return MAX_SSE_OTHER_BYTES;
}

function emptyFrame(lastEventId: string): Frame {
  return {
    type: "message",
    data: [],
    dataBytes: 0,
    otherBytes: 0,
    hasData: false,
    lastEventId,
  };
}

/**
 * One SSE line decoder with the frame bound: 64 KiB of `data` plus 1 KiB for
 * other lines. Field names are matched against a closed list (`event`, `data`,
 * `id`, `retry`), never used as object keys; every other field line is ignored
 * as the SSE format requires. Returns false when the bound is exceeded, before
 * any event is delivered.
 */
function createFrameReader(
  events: readonly string[],
  onEvent: (event: LiveStreamEvent) => void,
): FrameReader {
  let lastEventId = "";
  let pending = "";
  let pendingBytes = 0;
  let skipLeadingLf = false;
  let frame = emptyFrame(lastEventId);

  const addOther = (line: string): boolean => {
    const bytes = encoder.encode(line).byteLength;
    if (frame.otherBytes + bytes > MAX_SSE_OTHER_BYTES) {
      return false;
    }
    frame.otherBytes += bytes;
    return true;
  };
  const addData = (value: string): boolean => {
    const bytes = encoder.encode(value).byteLength + (frame.data.length > 0 ? 1 : 0);
    if (frame.dataBytes + bytes > MAX_SSE_DATA_BYTES) {
      return false;
    }
    frame.dataBytes += bytes;
    frame.data.push(value);
    frame.hasData = true;
    return true;
  };
  const takeLine = (line: string): boolean => {
    if (line.startsWith(":")) {
      return addOther(line);
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const start = colon < 0 ? line.length : colon + 1;
    const value = line[start] === " " ? line.slice(start + 1) : line.slice(start);
    switch (field) {
      case "data":
        return addData(value);
      case "event":
        frame.type = value.length > 0 ? value : "message";
        return addOther(line);
      case "id":
        if (!value.includes("\0")) {
          frame.lastEventId = value;
        }
        return addOther(line);
      case "retry":
        return addOther(line);
      default:
        // Unknown field lines are ignored, as the SSE format requires.
        return addOther(line);
    }
  };
  const dispatch = (): void => {
    if (frame.hasData && events.includes(frame.type)) {
      onEvent({
        type: frame.type,
        data: frame.data.join("\n"),
        lastEventId: frame.lastEventId,
      });
    }
    lastEventId = frame.lastEventId;
    frame = emptyFrame(lastEventId);
  };

  return {
    push(text: string): boolean {
      if (skipLeadingLf) {
        skipLeadingLf = false;
        if (text.startsWith("\n")) {
          text = text.slice(1);
        }
      }
      pending += text;
      pendingBytes += encoder.encode(text).byteLength;
      let start = 0;
      let consumedBytes = 0;
      for (;;) {
        const lf = pending.indexOf("\n", start);
        const cr = pending.indexOf("\r", start);
        const end = cr !== -1 && (lf === -1 || cr < lf) ? cr : lf;
        if (end === -1) {
          break;
        }
        let next = end + 1;
        if (end === cr && pending[next] === "\n") {
          next += 1;
        } else if (end === cr) {
          skipLeadingLf = true;
        }
        const line = pending.slice(start, end);
        consumedBytes += encoder.encode(pending.slice(start, next)).byteLength;
        start = next;
        if (line.length === 0) {
          dispatch();
        } else if (!takeLine(line)) {
          return false;
        }
      }
      const rest = pending.slice(start);
      const restBytes = pendingBytes - consumedBytes;
      if (restBytes > incompleteLineLimit(rest)) {
        return false;
      }
      pending = rest;
      pendingBytes = restBytes;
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
  const decoder = new TextDecoder();
  const frames = createFrameReader(options.events, onEvent);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        onFailure("dropped");
        return;
      }
      if (!frames.push(decoder.decode(value, { stream: true }))) {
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
    source.close();
    onFailure("dropped");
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
    openWithEventSource(options, setInnerClose, onOpen, onEvent, onFailure);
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
