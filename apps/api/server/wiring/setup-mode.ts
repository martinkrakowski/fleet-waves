// Setup-mode helpers (onboarding settings UI plan, U1): the local setup
// transport is a one-shot, Unix-socket-only API that reads its bearer token
// once and never persists it. Everything here is a pure helper or in-memory
// state; no `console.*` and no secret value is ever echoed in a reason.
import { timingSafeEqual } from "node:crypto";

import { readApiTokenFromFile } from "./token";

/** The largest body any `/setup` request may carry, in bytes. */
export const MAX_SETUP_BODY_BYTES = 256 * 1024;

let setupModeEnabled = false;
let activeSetupToken: string | null = null;

export function isSetupModeEnabled(): boolean {
  return setupModeEnabled;
}

export function setSetupModeEnabled(enabled: boolean): void {
  setupModeEnabled = enabled;
}

export function getActiveSetupToken(): string | null {
  return activeSetupToken;
}

export function setActiveSetupToken(token: string | null): void {
  activeSetupToken = token;
}

/**
 * The one-line startup refusal for a setup-mode request, or `null` when the
 * environment may start in setup mode. A reason never echoes a secret or a
 * token value: it names the variable, never its content.
 */
export function setupModeStartupRefusal(env: NodeJS.ProcessEnv): string | null {
  if (env.FLEET_SETUP_MODE?.trim() !== "1") {
    return null;
  }
  const verdict = evaluateSetupModeStartup(env);
  return verdict.ok ? null : verdict.reason;
}

/**
 * The single place the setup token file is read: the environment is checked
 * and the token read exactly once, so validation and use cannot disagree.
 * A reason never echoes a secret or a token value: it names the variable,
 * never its content.
 */
function evaluateSetupModeStartup(
  env: NodeJS.ProcessEnv,
): { ok: true; token: string } | { ok: false; reason: string } {
  if (env.FLEET_SETUP_MODE?.trim() !== "1") {
    return { ok: false, reason: "not in setup mode" };
  }
  if (env.FLEET_DEPLOYMENT?.trim()) {
    return { ok: false, reason: "FLEET_DEPLOYMENT must not be set in setup mode" };
  }
  if (env.FLEET_API_TOKEN_FILE?.trim()) {
    return { ok: false, reason: "FLEET_API_TOKEN_FILE must not be present in setup mode" };
  }
  if (env.FLEET_API_SERVICE_TOKEN_FILE?.trim()) {
    return { ok: false, reason: "FLEET_API_SERVICE_TOKEN_FILE must not be present in setup mode" };
  }
  if (
    env.NITRO_HOST?.trim() ||
    env.HOST?.trim() ||
    env.NITRO_PORT?.trim() ||
    env.PORT?.trim()
  ) {
    return {
      ok: false,
      reason:
        "a TCP listener is forbidden in setup mode; NITRO_HOST, HOST, NITRO_PORT and PORT must all be unset",
    };
  }
  if (!env.NITRO_UNIX_SOCKET?.trim()) {
    return {
      ok: false,
      reason: "NITRO_UNIX_SOCKET is required in setup mode: setup mode listens on a Unix socket only",
    };
  }
  if (!env.FLEET_SETUP_TOKEN_FILE?.trim()) {
    return {
      ok: false,
      reason:
        "FLEET_SETUP_TOKEN_FILE is required in setup mode and must name a readable, non-symlink, mode-600 token file",
    };
  }
  const token = readApiTokenFromFile(env.FLEET_SETUP_TOKEN_FILE.trim());
  if (token === null) {
    return { ok: false, reason: "FLEET_SETUP_TOKEN_FILE does not hold a readable setup token" };
  }
  return { ok: true, token };
}

/**
 * Bootstrap setup mode from the environment. When `FLEET_SETUP_MODE` is not
 * `1` the setup state is cleared and the normal runtime bootstrap continues.
 * In setup mode the token is read exactly once, the file variable is deleted
 * from the environment (on refusal as well as on success), and the token is
 * held only in memory.
 */
export function bootstrapSetupModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; reason: string } {
  if (env.FLEET_SETUP_MODE?.trim() !== "1") {
    setSetupModeEnabled(false);
    setActiveSetupToken(null);
    return { ok: true };
  }
  const verdict = evaluateSetupModeStartup(env);
  if (!verdict.ok) {
    delete env.FLEET_SETUP_TOKEN_FILE;
    setSetupModeEnabled(false);
    setActiveSetupToken(null);
    return { ok: false, reason: verdict.reason };
  }
  delete env.FLEET_SETUP_TOKEN_FILE;
  setActiveSetupToken(verdict.token);
  setSetupModeEnabled(true);
  return { ok: true };
}

/**
 * The request path, normalised for the setup guard, or a refusal. Query
 * strings are stripped; traversal, double slashes, backslashes, NUL bytes and
 * encoded slashes are refused both before and after decoding, and a malformed
 * percent-encoding is refused rather than guessed at.
 */
export function validateSetupPath(
  rawUrlOrPath: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  const qIndex = rawUrlOrPath.indexOf("?");
  const raw = qIndex === -1 ? rawUrlOrPath : rawUrlOrPath.slice(0, qIndex);

  if (/%2f/i.test(raw)) {
    return { ok: false, reason: "encoded slash" };
  }
  const hasRawTraversalOrSeparator =
    raw.includes("..") || raw.includes("//") || raw.includes("\\") || raw.includes("\0");
  if (hasRawTraversalOrSeparator) {
    return { ok: false, reason: "invalid path" };
  }
  let decoded: string;
  try {
    decoded = raw.split("/").map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return { ok: false, reason: "malformed path encoding" };
  }
  if (
    decoded.includes("..") ||
    decoded.includes("//") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return { ok: false, reason: "invalid path" };
  }
  if (decoded.length > 1 && decoded.endsWith("/")) {
    decoded = decoded.slice(0, -1);
  }
  return { ok: true, path: decoded };
}

/** True only for `/setup` itself and anything below it. */
export function isSetupPath(normalizedPath: string): boolean {
  return normalizedPath === "/setup" || normalizedPath.startsWith("/setup/");
}

/**
 * Constant-time comparison of the presented `Authorization: Bearer <token>`
 * header against the active setup token. Equal-length UTF-8 buffers are
 * compared with `crypto.timingSafeEqual`; anything else is a refusal.
 */
export function verifySetupBearerToken(authHeader: string | undefined | null): boolean {
  if (typeof authHeader !== "string") {
    return false;
  }
  if (!authHeader.startsWith("Bearer ")) {
    return false;
  }
  const candidate = authHeader.slice("Bearer ".length).trim();
  const activeToken = getActiveSetupToken();
  if (!activeToken) {
    return false;
  }
  const activeBuf = Buffer.from(activeToken, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (activeBuf.length !== candidateBuf.length) {
    return false;
  }
  return timingSafeEqual(activeBuf, candidateBuf);
}
