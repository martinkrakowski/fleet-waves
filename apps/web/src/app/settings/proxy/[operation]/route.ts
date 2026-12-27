// Setup-mode seven-operation proxy route (onboarding settings UI plan, U3,
// second part): GET serves only `state` and `draft`, POST only the other five. Every
// refusal happens before any socket call; accepted requests are proxied over
// the local Unix socket with the bearer token added server-side.
import { Buffer } from "node:buffer";

import { lookupSetupOperation, proxySetupRequest } from "../../../../lib/setup/proxy";
import { MAX_SETUP_PROXY_REQUEST_BYTES } from "../../../../lib/setup/proxy";
import { guardSetupRequest, readSetupBody, setupErrorResponse } from "../../../../lib/setup/route-request";
import { getSetupRuntime } from "../../../../lib/setup/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { readonly params: Promise<{ readonly operation: string }> };

const REDACTED_TOKEN = "[redacted]";

/** Replace every literal token occurrence in one header or status value. */
function redactTokenText(token: string, text: string): string {
  if (token.length === 0) {
    return text;
  }
  return text.split(token).join(REDACTED_TOKEN);
}

/** The longest answer suffix that may still begin a token. */
function tokenPrefixSuffix(bytes: Buffer, token: Buffer): number {
  const maximum = Math.min(bytes.length, token.length - 1);
  for (let length = maximum; length > 0; length -= 1) {
    if (bytes.subarray(bytes.length - length).equals(token.subarray(0, length))) {
      return length;
    }
  }
  return 0;
}

/** Redact a token from answer bytes, including one split across stream chunks. */
function createTokenRedactor(token: string): TransformStream<Uint8Array, Uint8Array> {
  const needle = Buffer.from(token, "utf8");
  const replacement = Buffer.from(REDACTED_TOKEN, "utf8");
  if (needle.length === 0) {
    return new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
      },
    });
  }
  let pending = Buffer.alloc(0);
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let bytes = Buffer.concat([pending, Buffer.from(chunk)]);
      const parts: Buffer[] = [];
      for (;;) {
        const index = bytes.indexOf(needle);
        if (index === -1) {
          break;
        }
        parts.push(bytes.subarray(0, index), replacement);
        bytes = bytes.subarray(index + needle.length);
      }
      const suffixLength = tokenPrefixSuffix(bytes, needle);
      const safeEnd = bytes.length - suffixLength;
      parts.push(bytes.subarray(0, safeEnd));
      pending = bytes.subarray(safeEnd);
      const safe = Buffer.concat(parts);
      if (safe.length > 0) {
        controller.enqueue(new Uint8Array(safe));
      }
    },
    flush(controller) {
      if (pending.length > 0) {
        controller.enqueue(new Uint8Array(pending));
      }
    },
  });
}

/** Keep the upstream status and headers while removing the token from both. */
function redactResponse(token: string, response: Response): Response {
  const headers = new Headers();
  response.headers.forEach((value, name) => {
    headers.set(name, redactTokenText(token, value));
  });
  const body = response.body === null ? null : response.body.pipeThrough(createTokenRedactor(token));
  return new Response(body, {
    status: response.status,
    statusText: redactTokenText(token, response.statusText),
    headers,
  });
}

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
  const response = await proxySetupRequest({
    operation: name,
    socketPath: runtime.socketPath,
    token: runtime.token,
    body: read.body,
  });
  return redactResponse(runtime.token, response);
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context, "GET");
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context, "POST");
}
