// The setup guard runs before `security.ts` (lexicographic Nitro middleware
// order). It validates the request path on every request, serves 404 for
// `/setup/*` in normal mode, and in setup mode refuses every non-`/setup`
// path and authenticates the setup bearer token before any handler runs.
import type { H3Event } from "h3";
import {
  defineEventHandler,
  getMethod,
  getRequestHeader,
  setResponseHeader,
  setResponseStatus,
} from "h3";

import { readBoundedRawBody } from "../wiring/http-input";
import {
  MAX_SETUP_BODY_BYTES,
  isSetupModeEnabled,
  isSetupPath,
  validateSetupPath,
  verifySetupBearerToken,
} from "../wiring/setup-mode";

function jsonError(event: H3Event, status: number, body: Record<string, unknown>): Record<string, unknown> {
  setResponseStatus(event, status);
  setResponseHeader(event, "content-type", "application/json");
  return body;
}

/** True when the raw path (before any query, case-insensitive) is `/setup`, below it, or its encoded-slash form. */
function targetsSetup(rawPath: string): boolean {
  const queryAt = rawPath.indexOf("?");
  const path = (queryAt === -1 ? rawPath : rawPath.slice(0, queryAt)).toLowerCase();
  return path === "/setup" || path.startsWith("/setup/") || path.startsWith("/setup%2f");
}

export default defineEventHandler(async (event) => {
  const rawPath = event.path || "/";
  if (!isSetupModeEnabled() && !targetsSetup(rawPath)) {
    // Normal traffic: routes keep their own parameter validation and the security middleware decides.
    return undefined;
  }
  const validation = validateSetupPath(rawPath);
  if (!validation.ok) {
    return jsonError(event, 400, { error: "Bad Request: invalid path" });
  }
  const path = validation.path;

  if (!isSetupModeEnabled()) {
    if (isSetupPath(path)) {
      return jsonError(event, 404, { error: "Not Found" });
    }
    // Normal traffic: the security middleware decides.
    return undefined;
  }

  if (!isSetupPath(path)) {
    return jsonError(event, 404, { error: "Not Found" });
  }
  if (!verifySetupBearerToken(getRequestHeader(event, "authorization"))) {
    return jsonError(event, 401, { error: "Unauthorized" });
  }

  const method = getMethod(event).toUpperCase();
  if (method !== "GET") {
    const contentType = getRequestHeader(event, "content-type");
    const isJson =
      typeof contentType === "string" &&
      (contentType.trim().toLowerCase() === "application/json" ||
        contentType.trim().toLowerCase().startsWith("application/json;"));
    if (!isJson) {
      return jsonError(event, 415, {
        error: "Unsupported Media Type: Content-Type must be application/json",
      });
    }
  }
  // The body limit applies to every method: a GET that announces a body is counted too.
  try {
    await readBoundedRawBody(event, MAX_SETUP_BODY_BYTES);
  } catch (error) {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    if (status === 413) {
      return jsonError(event, 413, { error: "Payload Too Large" });
    }
    throw error;
  }
  return undefined;
});
