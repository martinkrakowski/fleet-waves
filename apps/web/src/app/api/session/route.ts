/**
 * UI-T6b: same-origin session exchange endpoint.
 *
 * The browser posts the single-use login code (read from the URL fragment) to
 * `POST /api/session`; this handler runs the server-side `/sessions/login`
 * call against the API boundary and returns a web session id. Same-origin
 * enforced; every response is no-store and the login code is never echoed.
 */

import {
  exchangeLoginCode,
  hasJsonContentType,
  readBoundedJsonBody,
  verifySameOriginRequest,
  type ProxyResult,
} from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function apiBaseUrl(): string {
  const raw = process.env.FLEET_API_URL ?? process.env.NEXT_PUBLIC_FLEET_API_URL;
  return (raw ?? "").trim();
}

function toResponse(result: ProxyResult): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function POST(request: Request): Promise<Response> {
  const originCheck = verifySameOriginRequest(request);
  if (!originCheck.ok) {
    return toResponse({ status: 403, body: { error: originCheck.error } });
  }

  const baseUrl = apiBaseUrl();
  if (baseUrl.length === 0) {
    return toResponse({ status: 503, body: { error: "api boundary is not configured" } });
  }

  if (!hasJsonContentType(request)) {
    return toResponse({
      status: 415,
      body: { error: "Unsupported Media Type: Content-Type must be application/json" },
    });
  }

  const body = await readBoundedJsonBody(request);
  if (!body.ok) {
    return toResponse({ status: body.status, body: { error: body.error } });
  }

  const result = await exchangeLoginCode({ body: body.body, apiBaseUrl: baseUrl });
  return toResponse(result);
}
