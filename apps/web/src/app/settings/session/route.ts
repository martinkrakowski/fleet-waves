// Setup-mode session exchange route (onboarding settings UI plan, U3, second
// part): the single-use token exchange for the local setup web server. The
// body is bounded as bytes, decoded once as text and handed unparsed to the
// one runtime gate; no cookie is set and no token value is ever echoed.
import { getSetupRuntime } from "../../../lib/setup/runtime";
import { guardSetupRequest, readSetupBody, setupErrorResponse } from "../../../lib/setup/route-request";
import { MAX_SETUP_EXCHANGE_BYTES } from "../../../lib/setup/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EXCHANGE_ERROR_STATUS = {
  "invalid-input": 400,
  unauthorized: 401,
  "already-open": 409,
} as const;

export async function POST(request: Request): Promise<Response> {
  const runtime = getSetupRuntime();
  if (runtime === null) {
    return setupErrorResponse(404, "not-found");
  }
  const guard = guardSetupRequest(request, runtime.webPort);
  if (!guard.ok) {
    return setupErrorResponse(403, guard.reason);
  }
  const read = await readSetupBody(request, MAX_SETUP_EXCHANGE_BYTES);
  if (!read.ok) {
    return setupErrorResponse(read.status, read.error);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.body);
  } catch {
    return setupErrorResponse(400, "invalid-input");
  }
  const verdict = runtime.gate.exchange(text);
  if (!verdict.ok) {
    return setupErrorResponse(EXCHANGE_ERROR_STATUS[verdict.reason], verdict.reason);
  }
  return new Response(JSON.stringify({ sessionId: verdict.sessionId }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
