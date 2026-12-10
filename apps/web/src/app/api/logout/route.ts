/**
 * Same-origin logout endpoint: the browser posts its web session header and the
 * web server forgets that session and its cached bearer tokens.
 */

import {
  logoutWebSessionOnServer,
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
  return toResponse(logoutWebSessionOnServer({ request }));
}
