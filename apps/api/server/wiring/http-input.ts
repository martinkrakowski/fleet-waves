// Shared HTTP request-input helpers for the /v1 route handlers. Every route
// forwards the parsed request to exactly one bound use case; nothing here
// invents parameters, aliases them or orchestrates across use cases.
import {
  createError,
  getMethod,
  getQuery,
  getRequestHeader,
  getRouterParam,
  readBody,
  readRawBody,
  type H3Event,
} from "h3";

/** A JSON request body or query payload is a plain object, never an array. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The largest JSON request body a route reads unless it passes its own `maxBytes`, in bytes. */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

const PAYLOAD_METHODS: ReadonlySet<string> = new Set(["PATCH", "POST", "PUT", "DELETE"]);
/** h3's own raw-body cache key (h3 1.15.11 dist/index.mjs 363, 368): readBody reuses what is stored here. */
const H3_RAW_BODY = Symbol.for("h3RawBody");

function bodyTooLarge(): Error {
  return createError({ statusCode: 413, statusMessage: "Request body too large" });
}

function declaredLengthExceeds(event: H3Event, limit: number): boolean {
  const value = getRequestHeader(event, "content-length");
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return false;
  }
  return Number(value) > limit;
}

function announcesBody(event: H3Event): boolean {
  const contentLength = getRequestHeader(event, "content-length");
  if (Number.parseInt(contentLength ?? "", 10) > 0) {
    return true;
  }
  const transferEncoding = getRequestHeader(event, "transfer-encoding");
  return transferEncoding !== undefined && /\bchunked\b/i.test(transferEncoding);
}

function hasAttachedBody(event: H3Event): boolean {
  const req = event.node.req as unknown as Record<string | symbol, unknown>;
  return Boolean(
    event._requestBody ||
      event.web?.request?.body ||
      req[H3_RAW_BODY] ||
      req.rawBody ||
      req.body,
  );
}

function bodyIncomplete(): Error {
  return createError({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
}

/** The declared content-length as a non-negative integer, or undefined when absent or not one. */
function declaredLength(event: H3Event): number | undefined {
  const value = getRequestHeader(event, "content-length");
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Close the connection once the refusal is written: set `Connection: close` and destroy the request after `finish`. */
function closeAfterResponse(event: H3Event): void {
  const res = event.node.res as unknown as {
    headersSent?: unknown;
    setHeader?: unknown;
    once?: unknown;
  };
  const req = event.node.req as unknown as { destroy?: unknown };
  if (res.headersSent !== true && typeof res.setHeader === "function") {
    res.setHeader("Connection", "close");
  }
  if (typeof res.once === "function") {
    res.once("finish", () => {
      if (typeof req.destroy === "function") {
        req.destroy();
      }
    });
  }
}

function collectAtMost(
  event: H3Event,
  stream: NodeJS.ReadableStream,
  limit: number,
  declared: number | undefined,
): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks: Buffer[] = [];
    const detach = () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onStop);
      stream.removeListener("close", onStop);
    };
    function onData(chunk: unknown) {
      if (settled) {
        return;
      }
      total += Buffer.byteLength(chunk as Buffer);
      if (total > limit) {
        settled = true;
        if (typeof (stream as { pause?: unknown }).pause === "function") {
          stream.pause();
        }
        detach();
        chunks.length = 0;
        closeAfterResponse(event);
        reject(bodyTooLarge());
        return;
      }
      chunks.push(Buffer.from(chunk as Buffer));
    }
    function onEnd() {
      if (settled) {
        return;
      }
      settled = true;
      if (declared !== undefined && total < declared) {
        reject(bodyIncomplete());
        return;
      }
      resolve(Buffer.concat(chunks));
    }
    function onStop() {
      if (!settled) {
        settled = true;
        reject(bodyIncomplete());
      }
    }
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onStop);
    stream.on("close", onStop);
  });
}

/**
 * The request body's bytes, refused with 413 past `limit`: a declared content-length over the limit is
 * refused before any byte is read, and the bytes actually received are counted, so a chunked or
 * understated body is refused as soon as it passes the limit. A non-payload method or no announced body is
 * undefined. The bytes are stored in h3's raw-body cache so readBody parses exactly these bytes.
 */
export async function readBoundedRawBody(event: H3Event, limit: number): Promise<Buffer | undefined> {
  // The limit is enforced for every request that carries a body, whatever the
  // method: a payload method is always counted, and a non-payload method
  // (OPTIONS, GET, ...) that still announces a body via content-length or
  // chunked transfer-encoding is counted too, so no method bypasses the limit.
  const method = getMethod(event);
  if (!PAYLOAD_METHODS.has(method) && !announcesBody(event)) {
    return undefined;
  }
  if (declaredLengthExceeds(event, limit)) {
    closeAfterResponse(event);
    throw bodyTooLarge();
  }
  if (hasAttachedBody(event)) {
    const attached = await readRawBody(event, false).catch(() => undefined);
    if (attached !== undefined && attached.byteLength > limit) {
      throw bodyTooLarge();
    }
    return attached;
  }
  if (!announcesBody(event)) {
    return undefined;
  }
  const bytes = await collectAtMost(event, event.node.req, limit, declaredLength(event));
  if (bytes instanceof Buffer) {
    (event.node.req as unknown as Record<symbol, unknown>)[H3_RAW_BODY] = Promise.resolve(bytes);
  }
  return bytes;
}

/**
 * Read the request body as a JSON object. An absent body resolves to `{}` so a
 * configured runtime answers the use case's own validation; a non-object body
 * (primitive or array) or a body that is not valid JSON is a client error (400),
 * never a silent empty request. A body
 * over `options.maxBytes` (default `MAX_JSON_BODY_BYTES`) is refused with 413 before it is parsed. `nowIso` is stripped unless
 * `options.keepNowIso` is set.
 */
export async function readObjectBody(
  event: H3Event,
  options: { readonly keepNowIso?: boolean; readonly maxBytes?: number } = {},
): Promise<Record<string, unknown>> {
  const raw = await readBoundedRawBody(event, options.maxBytes ?? MAX_JSON_BODY_BYTES);
  if (raw === undefined || raw.byteLength === 0) {
    return {};
  }
  // Owner decision 2026-10-27: a body that is present but is not valid JSON is a
  // client error (400), never a silent empty request. The body is never echoed.
  let body: unknown;
  try {
    body = await readBody(event);
  } catch {
    throw createError({ statusCode: 400, statusMessage: "Invalid JSON body" });
  }
  if (body === undefined || body === null || body === "") {
    return {};
  }
  if (isPlainObject(body)) {
    const rest = { ...body };
    // A route with a closed body contract (`keepNowIso`) must see `nowIso` to refuse it as an extra field.
    if (options.keepNowIso !== true) {
      delete rest.nowIso;
    }
    return rest;
  }
  throw createError({ statusCode: 400, statusMessage: "Invalid JSON object body" });
}

/** The parsed query as a plain record with wire timestamps stripped. */
export function readQueryRecord(event: H3Event): Record<string, unknown> {
  const rest = { ...(getQuery(event) as Record<string, unknown>) };
  delete rest.nowIso;
  return rest;
}

const INVALID_ROUTE_PARAM = "Invalid route parameter";

function invalidRouteParam(): Error {
  return createError({ statusCode: 400, statusMessage: INVALID_ROUTE_PARAM });
}

/** True when `value` holds a C0 control character or DEL (checked by code point, not a regular expression). */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      return true;
    }
  }
  return false;
}

/**
 * The named route parameter, fully percent-decoded. h3 decodes the request path before routing except
 * `%2F` and `%25` (h3 1.15.11), so one decodeURIComponent here completes it: `team%2Falpha` is
 * `team/alpha`. Refused with 400 and a fixed message, never echoing the value: absent or empty, malformed
 * percent-encoding, a control character, `.` or `..`.
 */
export function routeParam(event: H3Event, name: string): string {
  const raw = getRouterParam(event, name);
  if (typeof raw !== "string" || raw === "") {
    throw invalidRouteParam();
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw invalidRouteParam();
  }
  if (decoded === "" || decoded === "." || decoded === ".." || hasControlCharacter(decoded)) {
    throw invalidRouteParam();
  }
  return decoded;
}
