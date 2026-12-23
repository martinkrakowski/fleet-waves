// Setup-mode six-operation proxy route (onboarding settings UI plan, U3,
// second part): GET serves only `state` and POST only the other five. Every
// refusal happens before any socket call; accepted requests are proxied over
// the local Unix socket with the bearer token added server-side.
import { lookupSetupOperation, proxySetupRequest } from "../../../../lib/setup/proxy";
import { MAX_SETUP_PROXY_REQUEST_BYTES } from "../../../../lib/setup/proxy";
import { guardSetupRequest, readSetupBody, setupErrorResponse } from "../../../../lib/setup/route-request";
import { getSetupRuntime } from "../../../../lib/setup/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { readonly params: Promise<{ readonly operation: string }> };

async function handle(request: Request, context: RouteContext, method: "GET" | "POST"): Promise<Response> {
  const runtime = getSetupRuntime();
  if (runtime === null) {
    return setupErrorResponse(404, "not-found");
  }
  const { operation: name } = await context.params;
  const operation = lookupSetupOperation(name);
  if (operation === null || operation.method !== method) {
    return setupErrorResponse(404, "not-found");
  }
  const guard = guardSetupRequest(request, runtime.webPort);
  if (!guard.ok) {
    return setupErrorResponse(403, guard.reason);
  }
  const sessionId = request.headers.get("x-fleet-setup-session");
  if (!runtime.gate.verify(sessionId)) {
    return setupErrorResponse(401, "unauthorized");
  }
  const read = await readSetupBody(request, MAX_SETUP_PROXY_REQUEST_BYTES);
  if (!read.ok) {
    return setupErrorResponse(read.status, read.error);
  }
  runtime.onActivity?.();
  return proxySetupRequest({
    operation: name,
    socketPath: runtime.socketPath,
    token: runtime.token,
    body: read.body,
  });
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context, "GET");
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context, "POST");
}
