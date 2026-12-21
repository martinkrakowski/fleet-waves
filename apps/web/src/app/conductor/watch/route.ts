/**
 * Same-origin proxy for the API boundary's watch read.
 *
 * The browser talks only to `/conductor/watch`; the bearer stays on the web
 * server. The API origin is `FLEET_API_URL` first and
 * `NEXT_PUBLIC_FLEET_API_URL` second. The public value is inlined into the
 * client bundle, so its value is visible to the browser; only the bearer stays
 * on the server. The route is read-only: it forwards one
 * `GET /v1/runs/:id/watch` and passes the answer on. It refuses a request that
 * is not same-origin, a query it does not recognise, and an unconfigured or
 * invalid API origin.
 */

import { readWebClientApiToken } from "../../../lib/api-client";
import { describeFailure } from "../../../lib/api/describe-failure";
import { NOT_IMPLEMENTED_STATUS, parseApiBaseUrl } from "../../../lib/api/transport";
import { snapshotPlainRecord } from "../../../lib/plain-snapshot";
import { verifySameOriginRequest } from "../../../lib/write-proxy";
import { LANE_RUN_ID_PATTERN, parseWatchEnvelope } from "../map-watch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The upstream read is bounded: a watch poll must not hold the browser. */
const UPSTREAM_TIMEOUT_MS = 5000;

/** The largest upstream watch answer the route will read. */
const UPSTREAM_BODY_MAX_BYTES = 1_048_576;

/** The most chunks the route accepts, including empty chunks. */
const UPSTREAM_BODY_MAX_CHUNKS = 1024;

/** The fixed refusal for an upstream answer over the byte bound. */
const TOO_LARGE_REASON = "api boundary answer too large";

/** The fixed refusal for an upstream answer the web mapper cannot read. */
const UNRECOGNISED_REASON =
  "api boundary returned an unrecognised watch answer";

/** A cursor is a plain decimal number, never a float and never padded. */
const CURSOR_PATTERN = /^(?:0|[1-9]\d*)$/;

/** The configured API origin; the public fallback's value is browser-visible. */
function apiOrigin(): string {
  const raw =
    typeof process !== "undefined"
      ? (process.env.FLEET_API_URL ?? process.env.NEXT_PUBLIC_FLEET_API_URL)
      : undefined;
  return (raw ?? "").trim();
}

/** A JSON answer that is never cached. */
function jsonRefusal(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** The result of one bounded upstream read. */
type BoundedBody =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too-large" }
  | { readonly kind: "invalid" };

/** One snapshot of a reader's next result. */
type ReaderChunk =
  | { readonly kind: "chunk"; readonly value: Uint8Array }
  | { readonly kind: "done" }
  | { readonly kind: "invalid" };

/** The result of parsing one bounded JSON text. */
type ParsedBody =
  | { readonly kind: "ok"; readonly value: unknown }
  | { readonly kind: "invalid" };

/** Cancel an upstream body without reading it. */
async function cancelBody(upstream: Response): Promise<void> {
  try {
    const body = upstream.body;
    if (body !== null) {
      await body.cancel();
    }
  } catch {
    return;
  }
}

/** Cancel a reader whose answer is no longer needed. */
async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    return;
  }
}

/** Release a reader after its answer was read or cancelled. */
function releaseReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
  try {
    reader.releaseLock();
  } catch {
    return;
  }
}

/** Join the accepted chunks in one allocation. */
function joinBytes(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** Read and snapshot one chunk from the upstream reader. */
async function readReaderChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReaderChunk> {
  try {
    const raw = await reader.read();
    const result = snapshotPlainRecord(raw, ["done", "value"]);
    if (result === null || typeof result.done !== "boolean") {
      return { kind: "invalid" };
    }
    if (result.done) {
      return { kind: "done" };
    }
    const chunk = result.value;
    return chunk instanceof Uint8Array
      ? { kind: "chunk", value: chunk }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Read at most one MiB from the upstream body. An announced length over the
 * bound is refused before the body is touched. Otherwise every byte is
 * counted, and the reader is cancelled as soon as the byte or chunk count passes
 * its bound.
 */
async function readBoundedBody(upstream: Response): Promise<BoundedBody> {
  try {
    const announced = upstream.headers.get("content-length");
    if (announced !== null && Number(announced) > UPSTREAM_BODY_MAX_BYTES) {
      await cancelBody(upstream);
      return { kind: "too-large" };
    }
  } catch {
    return { kind: "invalid" };
  }

  let body: ReadableStream<Uint8Array> | null;
  try {
    body = upstream.body;
  } catch {
    return { kind: "invalid" };
  }
  if (body === null) {
    return { kind: "invalid" };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return { kind: "invalid" };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const next = await readReaderChunk(reader);
      if (next.kind === "invalid") {
        await cancelReader(reader);
        return { kind: "invalid" };
      }
      if (next.kind === "done") {
        break;
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > UPSTREAM_BODY_MAX_BYTES) {
        await cancelReader(reader);
        return { kind: "too-large" };
      }
      chunks.push(next.value);
      if (chunks.length > UPSTREAM_BODY_MAX_CHUNKS) {
        await cancelReader(reader);
        return { kind: "too-large" };
      }
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return { kind: "ok", text: decoder.decode(joinBytes(chunks, totalBytes)) };
  } catch {
    await cancelReader(reader);
    return { kind: "invalid" };
  } finally {
    releaseReader(reader);
  }
}

/** Parse the bounded text once. */
function parseWatchText(text: string): ParsedBody {
  try {
    const value: unknown = JSON.parse(text);
    return { kind: "ok", value };
  } catch {
    return { kind: "invalid" };
  }
}

/** Whether the status-less watch mapper recognises the parsed answer. */
function isRecognizedWatchAnswer(value: unknown): boolean {
  try {
    return parseWatchEnvelope(value) !== null;
  } catch {
    return false;
  }
}

/** Forward a validated answer without changing its body. */
function forwardWatchAnswer(status: number, text: string): Response {
  try {
    return new Response(text, {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return jsonRefusal(502, { reason: UNRECOGNISED_REASON });
  }
}

/** The one query this route understands. */
interface WatchQuery {
  readonly runId: string;
  readonly cursor: string | null;
}

function isValidCursor(cursor: string): boolean {
  return CURSOR_PATTERN.test(cursor) && Number.isSafeInteger(Number(cursor));
}

/**
 * Reads the query strictly: `runId` is required and must be a run id,
 * `cursor` is optional and must be a plain non-negative integer, and no
 * other key is accepted. A repeated key is refused as well: the route never
 * guesses which value was meant. Nothing supplied is echoed back.
 */
function readWatchQuery(request: Request): WatchQuery | null {
  let params: URLSearchParams;
  try {
    params = new URL(request.url).searchParams;
  } catch {
    return null;
  }
  let runId: string | null = null;
  let cursor: string | null = null;
  let refused = false;
  params.forEach((value, key) => {
    if (refused) {
      return;
    }
    if (key === "runId") {
      if (runId !== null) {
        refused = true;
        return;
      }
      runId = value;
      return;
    }
    if (key === "cursor") {
      if (cursor !== null) {
        refused = true;
        return;
      }
      cursor = value;
      return;
    }
    refused = true;
  });
  if (refused || runId === null || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  if (cursor !== null && !isValidCursor(cursor)) {
    return null;
  }
  return { runId, cursor };
}

export async function GET(request: Request): Promise<Response> {
  const originCheck = verifySameOriginRequest(request);
  if (!originCheck.ok) {
    return jsonRefusal(403, { error: originCheck.error });
  }

  const origin = apiOrigin();
  if (origin.length === 0) {
    return jsonRefusal(503, { reason: "api boundary is not configured" });
  }
  const parsed = parseApiBaseUrl(origin);
  if (parsed.status !== "valid") {
    return jsonRefusal(503, { reason: "api boundary URL is invalid" });
  }

  const query = readWatchQuery(request);
  if (query === null) {
    return jsonRefusal(400, { error: "Bad Request" });
  }

  const target =
    `${parsed.origin}/v1/runs/${encodeURIComponent(query.runId)}/watch` +
    (query.cursor === null ? "" : `?cursor=${query.cursor}`);

  const headers: Record<string, string> = { accept: "application/json" };
  const token = readWebClientApiToken();
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers,
      // A watch answer is live state: it is never cached and never redirected.
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    return jsonRefusal(502, { reason: describeFailure(error) });
  }

  if (upstream.status === NOT_IMPLEMENTED_STATUS) {
    return jsonRefusal(501, { reason: "api boundary is not configured" });
  }

  const bounded = await readBoundedBody(upstream);
  if (bounded.kind === "too-large") {
    return jsonRefusal(502, { reason: TOO_LARGE_REASON });
  }
  if (bounded.kind === "invalid") {
    return jsonRefusal(502, { reason: UNRECOGNISED_REASON });
  }

  const bodyParsed = parseWatchText(bounded.text);
  if (bodyParsed.kind === "invalid") {
    return jsonRefusal(502, { reason: UNRECOGNISED_REASON });
  }
  if (!isRecognizedWatchAnswer(bodyParsed.value)) {
    if (upstream.status === 404) {
      return jsonRefusal(404, {});
    }
    return jsonRefusal(502, { reason: UNRECOGNISED_REASON });
  }

  return forwardWatchAnswer(upstream.status, bounded.text);
}
