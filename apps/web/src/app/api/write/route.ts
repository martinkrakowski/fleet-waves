/**
 * UI-T6b: same-origin write proxy endpoint.
 *
 * The browser posts `{ operationId, params, payload }` with its web session
 * header; this handler forwards only operations named in the fixed
 * `WRITE_OPERATIONS` map — never a caller-supplied registry, and never a raw
 * path. The bearer token minting happens here and stays here.
 */

import { configuredApiOrigin } from "../../../lib/api/configured-origin";
import {
  hasJsonContentType,
  proxyWriteOperation,
  readBoundedJsonBody,
  verifySameOriginRequest,
  type ProxyResult,
} from "../../../lib/write-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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

  const api = configuredApiOrigin();
  if (api.status === "unconfigured") {
    return toResponse({ status: 503, body: { error: "api boundary is not configured", sent: false } });
  }
  if (api.status === "invalid") {
    return toResponse({ status: 503, body: { error: api.reason, sent: false } });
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

  // The registry is never taken from the request: the proxy always uses the
  // fixed production map.
  const result = await proxyWriteOperation({ request, body: body.body, apiBaseUrl: api.origin });
  return toResponse(result);
}
