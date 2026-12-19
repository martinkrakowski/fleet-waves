/**
 * Same-origin proxy for the API boundary's watch read.
 *
 * The browser talks only to `/conductor/watch`; the bearer stays on the web
 * server and the browser never learns the API origin. The route is read-only:
 * it forwards one `GET /v1/runs/:id/watch` and passes the answer on. It
 * refuses a request that is not same-origin, a query it does not recognise,
 * and an unconfigured or invalid API origin.
 */

import { readWebClientApiToken } from "../../../lib/api-client";
import { describeFailure } from "../../../lib/api/describe-failure";
import { NOT_IMPLEMENTED_STATUS, parseApiBaseUrl } from "../../../lib/api/transport";
import { verifySameOriginRequest } from "../../../lib/write-proxy";
import { LANE_RUN_ID_PATTERN } from "../map-watch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The upstream read is bounded: a watch poll must not hold the browser. */
const UPSTREAM_TIMEOUT_MS = 5000;

/** A cursor is a plain decimal number, never a float and never padded. */
const CURSOR_PATTERN = /^(?:0|[1-9]\d*)$/;

/** The API origin, server side only. */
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

  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    return jsonRefusal(502, { reason: "api boundary returned unparseable JSON" });
  }

  return new Response(JSON.stringify(body), {
    status: upstream.status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
