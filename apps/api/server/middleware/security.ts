import { timingSafeEqual } from "node:crypto";
import type { H3Event } from "h3";
import {
  defineEventHandler,
  getMethod,
  getRequestHeader,
  setResponseHeader,
  setResponseStatus,
} from "h3";
import { isFleetApiRuntimeConfigured } from "../wiring/runtime";
import { getActiveApiToken } from "../wiring/token";
import {
  holdsScope,
  presentedToken,
  SHARED_BEARER_TOKEN_ID,
} from "../wiring/presented-token.js";
import {
  isRunnerClientRoute,
  isServiceCallerWriteRoute,
  normalizePath,
  requiredScope,
} from "../wiring/route-scopes.js";
import {
  authenticateRunnerClient,
  requestRunnerClient,
  setRequestRunnerClient,
} from "../wiring/runner/runner-client-tokens.js";
import { classifyRunnerPath } from "../wiring/runner/runner-credentials.js";
import {
  authenticateSessionExchange,
  isSessionExchangePath,
  isSessionLogoutPath,
  resolveSessionToken,
} from "../wiring/session-exchange.js";
import {
  acceptServiceCaller,
  claimsServiceCaller,
  isServiceTokenId,
} from "../wiring/service-caller.js";
import { isWebLoginPath } from "../wiring/web-login.js";

const ALLOWED_UNAUTHENTICATED_PATHS = new Set(["/", "/health"]);

function isV1Path(path: string): boolean {
  return path === "/v1" || path.startsWith("/v1/");
}

function requestPathOf(event: H3Event): string {
  return normalizePath(event.path || "/");
}

function isAllowedOrigin(origin: string): boolean {
  const allowedOriginsEnv = process.env.FLEET_API_ALLOWED_ORIGINS ?? "";
  const allowedOrigins = allowedOriginsEnv
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return allowedOrigins.includes(origin);
}

function forbid(event: H3Event, message: string): { error: string } {
  setResponseStatus(event, 403);
  setResponseHeader(event, "content-type", "application/json");
  return { error: message };
}

function unauthorized(event: H3Event, message: string): { error: string } {
  setResponseStatus(event, 401);
  setResponseHeader(event, "content-type", "application/json");
  return { error: message };
}

function authenticationFailure(
  event: H3Event,
  authHeader: string | undefined | null,
  requestPath: string,
): { error: string } | undefined {
  // Decided before the other credentials, so that a named caller never acts as one of them, even if
  // the shared bearer's file came to hold the same value after the start had compared the two.
  if (isV1Path(requestPath) && claimsServiceCaller(event)) {
    return acceptServiceCaller(event)
      ? undefined
      : unauthorized(event, "Unauthorized: invalid service caller");
  }
  if (!authHeader || typeof authHeader !== "string") {
    return unauthorized(event, "Unauthorized: missing Authorization header");
  }
  if (!authHeader.startsWith("Bearer ")) {
    return unauthorized(event, "Unauthorized: invalid Authorization format");
  }
  const candidate = authHeader.slice("Bearer ".length).trim();
  const activeToken = getActiveApiToken();
  if (!activeToken) {
    return unauthorized(event, "Unauthorized: api token not configured");
  }
  const activeBuf = Buffer.from(activeToken, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (
    activeBuf.length !== candidateBuf.length ||
    !timingSafeEqual(activeBuf, candidateBuf)
  ) {
    // T3b: a session-minted token authenticates through the in-memory registry
    // (memory only); the fallback applies only to /v1 paths, so a scoped token
    // never reaches an unscoped route. It is scope-checked afterwards like any non-shared token.
    if (isV1Path(requestPath)) {
      if (resolveSessionToken(event) !== null) {
        return undefined;
      }
      const client = authenticateRunnerClient(candidate);
      if (client !== null) {
        setRequestRunnerClient(event, client);
        return undefined;
      }
    }
    return unauthorized(event, "Unauthorized: invalid bearer token");
  }
  return undefined;
}

function scopeFailure(
  event: H3Event,
  method: string,
  requestPath: string,
): { error: string } | undefined {
  const token = presentedToken(event);
  const sharedBearer = token.tokenId === SHARED_BEARER_TOKEN_ID;
  // The router serves HEAD with the GET handler, while requiredScope knows no HEAD rule.
  // Only a shared-bearer request reads HEAD as GET; every other token keeps the
  // unmapped-route refusal for HEAD.
  const scopeMethod = sharedBearer && method === "HEAD" ? "GET" : method;
  const scope = requiredScope(scopeMethod, requestPath);
  if (
    sharedBearer &&
    (process.env.FLEET_API_LIVE_SCOPED_ONLY !== "1" ||
      (scope !== "tail" && requestPath !== "/v1/changes"))
  ) {
    return undefined;
  }
  if (scope === null) {
    return forbid(event, "Forbidden: unmapped route");
  }
  const allowed =
    (requestRunnerClient(event) === null || isRunnerClientRoute(method, requestPath)) &&
    // A caller named by a service goes beyond reading on one route only.
    (!isServiceTokenId(token.tokenId) || scope === "read" || isServiceCallerWriteRoute(method, requestPath));
  if (!allowed || !holdsScope(token, scope)) {
    return forbid(event, "Forbidden: scope required");
  }
  return undefined;
}

function hasJsonContentType(event: H3Event): boolean {
  const contentType = getRequestHeader(event, "content-type");
  return (
    typeof contentType === "string" &&
    (contentType.trim().toLowerCase() === "application/json" ||
      contentType.trim().toLowerCase().startsWith("application/json;"))
  );
}

export default defineEventHandler((event) => {
  const requestPath = requestPathOf(event);

  // Runner paths are owned by 01.runner-guard.ts, which marks an authenticated request.
  // An unmarked one (raw or decoded form) is refused here, even when the runtime is unconfigured.
  if (
    classifyRunnerPath(event.path || "/") !== "not-runner" ||
    classifyRunnerPath(requestPath) !== "not-runner"
  ) {
    if (event.context.runnerRoute) {
      return;
    }
    setResponseHeader(event, "cache-control", "no-store");
    return unauthorized(event, "Unauthorized");
  }

  // Set before any answer below, refusals included; a route that sets its own value replaces these.
  if (isV1Path(requestPath)) {
    setResponseHeader(event, "cache-control", "no-store");
    setResponseHeader(event, "x-content-type-options", "nosniff");
  }

  // When the runtime is unconfigured, keep today's 501 behaviour (middleware does not need the token then).
  if (!isFleetApiRuntimeConfigured()) {
    return;
  }

  // Second line of the setup-mode 404: the setup guard (00.setup-guard.ts)
  // runs first, but the runtime-configured path must also refuse /setup/*.
  if (requestPath === "/setup" || requestPath.startsWith("/setup/")) {
    setResponseStatus(event, 404);
    setResponseHeader(event, "content-type", "application/json");
    return { error: "Not Found" };
  }

  if (ALLOWED_UNAUTHENTICATED_PATHS.has(requestPath)) {
    return;
  }

  // Refuse any request carrying an Origin header unless it is in FLEET_API_ALLOWED_ORIGINS.
  // /sessions/login is skipped here: it refuses every Origin itself, with its own body and no-store.
  const originHeader = getRequestHeader(event, "origin");
  if (
    !isWebLoginPath(requestPath) &&
    originHeader !== undefined &&
    originHeader !== null &&
    originHeader.trim().length > 0
  ) {
    if (!isAllowedOrigin(originHeader.trim())) {
      if (isSessionExchangePath(requestPath) || isSessionLogoutPath(requestPath)) {
        setResponseHeader(event, "cache-control", "no-store");
      }
      return forbid(event, "Forbidden origin");
    }
  }

  const method = getMethod(event).toUpperCase();

  // T3b: /sessions/exchange and /sessions/logout are gated by the interactive
  // session credential (in-memory), not by the bearer token or the /v1 scope mapping.
  if (isSessionExchangePath(requestPath) || isSessionLogoutPath(requestPath)) {
    const exchangeFailure = authenticateSessionExchange(event);
    if (exchangeFailure) {
      return exchangeFailure;
    }
    if (method !== "GET" && !hasJsonContentType(event)) {
      setResponseStatus(event, 415);
      setResponseHeader(event, "content-type", "application/json");
      setResponseHeader(event, "cache-control", "no-store");
      return { error: "Unsupported Media Type: Content-Type must be application/json" };
    }
    return;
  }

  // T6a: /sessions/login is a server-side call only. The login code is the
  // credential; no bearer is required and the /v1 scope map is not consulted.
  if (isWebLoginPath(requestPath)) {
    const loginOrigin = getRequestHeader(event, "origin");
    if (loginOrigin !== undefined && loginOrigin !== null && loginOrigin.trim().length > 0) {
      setResponseStatus(event, 403);
      setResponseHeader(event, "content-type", "application/json");
      setResponseHeader(event, "cache-control", "no-store");
      return { error: "Forbidden: the web login is a server-side call" };
    }
    if (method !== "POST") {
      setResponseStatus(event, 403);
      setResponseHeader(event, "content-type", "application/json");
      setResponseHeader(event, "cache-control", "no-store");
      return { error: "Forbidden: the web login is a POST" };
    }
    if (!hasJsonContentType(event)) {
      setResponseStatus(event, 415);
      setResponseHeader(event, "content-type", "application/json");
      setResponseHeader(event, "cache-control", "no-store");
      return { error: "Unsupported Media Type: Content-Type must be application/json" };
    }
    return;
  }

  // Require Authorization: Bearer <token> (constant-time compare via crypto.timingSafeEqual on equal-length buffers)
  const authFailure = authenticationFailure(
    event,
    getRequestHeader(event, "authorization"),
    requestPath,
  );
  if (authFailure) {
    return authFailure;
  }

  // T3a: enforce the route scope for non-shared tokens (the shared bearer keeps today's behaviour).
  if (isV1Path(requestPath)) {
    const scopeBody = scopeFailure(event, method, requestPath);
    if (scopeBody) {
      return scopeBody;
    }
  }

  // Require Content-Type: application/json on every non-GET request
  if (method !== "GET" && !hasJsonContentType(event)) {
    setResponseStatus(event, 415);
    setResponseHeader(event, "content-type", "application/json");
    return { error: "Unsupported Media Type: Content-Type must be application/json" };
  }
});
