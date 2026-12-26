import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * T6a: the server half of the web session — the interactive-session login.
 *
 * The API's on-disk bearer is never proof of an interactive session; a login
 * happens only with a single-use login code issued by this module at API
 * startup (`issueWebLoginCode`). The operator reads the code file from the
 * state directory; the browser posts the code to `POST /sessions/login`
 * (server-side only), which consumes it, removes the code file from the state
 * directory (the spent credential must never remain on disk), and establishes
 * an interactive session scoped to `read`, `message`, `operate`, `tail`, and `halt`.
 * A code expires; a new one is issued on expiry, logout and session expiry.
 */

export const WEB_LOGIN_PATH = "/sessions/login";
export const WEB_LOGIN_HEADER = "x-fleet-session-login";
export const WEB_LOGIN_CODE_FILE = "web-login-code.json"; // inside the state directory
export const WEB_LOGIN_ACTOR = "owner"; // the fixed actor; owner identity is a later decision (brief §8)
export const WEB_LOGIN_SCOPES = ["read", "message", "operate", "tail", "halt"] as const;
export const WEB_LOGIN_CODE_MAX_LENGTH = 128;
/** A code older than this is refused and replaced. */
export const WEB_LOGIN_CODE_TTL_MS = 15 * 60 * 1000;
/** Consecutive mismatched codes before the login is throttled. */
export const WEB_LOGIN_MAX_FAILURES = 5;
export const WEB_LOGIN_LOCKOUT_MS = 5 * 60 * 1000;

export type WebLoginCheck =
  | { ok: true }
  | { ok: false; reason: string; throttled?: never; retryAfterSeconds?: never }
  | { ok: false; reason: string; throttled: true; retryAfterSeconds: number };

let storedCode: string | null = null;
let consumed = false;
let codeFilePath: string | null = null;
let codeStateDir: string | null = null;
let issuedAtMs: number | null = null;
let consecutiveFailures = 0;
let lockedUntilMs = 0;

export function isWebLoginPath(path: string): boolean {
  return path === WEB_LOGIN_PATH;
}

/** Remove the login code file from a state directory. Never throws. */
export function removeWebLoginCodeFile(stateDir: string): void {
  try {
    rmSync(join(stateDir, WEB_LOGIN_CODE_FILE), { force: true });
  } catch {
    // ignore removal failure
  }
}

/**
 * Issue a fresh single-use web login code and persist it to
 * `<stateDir>/web-login-code.json` as `{"code":...,"issuedAtIso":...}`. The
 * file is written through a temp file in the same directory (unpredictable
 * name, created exclusively with `wx` and mode `0o600`) and renamed into
 * place; no later operation touches the final path. On any filesystem error
 * (an existing temp path included) the login stays closed: no code is stored, any earlier code file
 * is removed and `null` is returned; this function never throws.
 */
export function issueWebLoginCode(stateDir: string): string | null {
  const filePath = join(stateDir, WEB_LOGIN_CODE_FILE);
  codeFilePath = filePath;
  codeStateDir = stateDir;
  issuedAtMs = null;
  consecutiveFailures = 0;
  lockedUntilMs = 0;
  let tempPath: string | null = null;
  let code: string;
  try {
    code = randomBytes(32).toString("base64url");
    tempPath = `${filePath}.${randomBytes(16).toString("hex")}.tmp`;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      tempPath,
      `${JSON.stringify({ code, issuedAtIso: new Date().toISOString() })}\n`,
      { flag: "wx", mode: 0o600, encoding: "utf8" },
    );
    renameSync(tempPath, filePath);
  } catch {
    if (tempPath !== null) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    try {
      rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    storedCode = null;
    consumed = false;
    codeFilePath = null;
    return null;
  }
  storedCode = code;
  consumed = false;
  issuedAtMs = Date.now();
  return code;
}

function isCodeExpired(nowMs: number): boolean {
  return storedCode !== null && issuedAtMs !== null && nowMs - issuedAtMs > WEB_LOGIN_CODE_TTL_MS;
}

/**
 * Issue a new code into the state directory last used by `issueWebLoginCode`.
 * A no-op when no state directory is known, or while an unexpired code is still
 * outstanding (so a login in progress keeps the code it presented).
 */
export function reissueWebLoginCode(): void {
  if (codeStateDir === null || (storedCode !== null && !isCodeExpired(Date.now()))) {
    return;
  }
  issueWebLoginCode(codeStateDir);
}

/**
 * Verify the presented code without spending it. Non-mutating: the issued code
 * stays usable until the caller commits to a login by calling
 * `consumeWebLoginCode`. Every refusal reason is a fixed, short, host-free
 * string; the presented value is never included.
 *
 * Two things do change state: an expired code is discarded and replaced, and
 * mismatched codes count towards a temporary throttle.
 */
export function verifyWebLoginCode(presented: unknown): WebLoginCheck {
  const nowMs = Date.now();
  if (lockedUntilMs !== 0 && nowMs >= lockedUntilMs) {
    // The lockout has elapsed: start counting failures afresh.
    consecutiveFailures = 0;
    lockedUntilMs = 0;
  }
  if (nowMs < lockedUntilMs) {
    return {
      ok: false,
      reason: "web login throttled",
      throttled: true,
      retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
    };
  }
  if (isCodeExpired(nowMs)) {
    storedCode = null;
    issuedAtMs = null;
    if (codeFilePath !== null) {
      try {
        rmSync(codeFilePath, { force: true });
      } catch {
        // ignore removal failure; the code is already discarded in memory
      }
      codeFilePath = null;
    }
    reissueWebLoginCode();
    return { ok: false, reason: "web login code expired" };
  }
  if (typeof presented !== "string") {
    return { ok: false, reason: "web login code missing" };
  }
  if (presented.length > WEB_LOGIN_CODE_MAX_LENGTH) {
    return { ok: false, reason: "web login code invalid" };
  }
  if (consumed) {
    return { ok: false, reason: "web login code already used" };
  }
  if (storedCode === null) {
    return { ok: false, reason: "no web login code issued" };
  }
  const presentedBuf = Buffer.from(presented, "utf8");
  const storedBuf = Buffer.from(storedCode, "utf8");
  if (presentedBuf.length !== storedBuf.length || !timingSafeEqual(presentedBuf, storedBuf)) {
    consecutiveFailures += 1;
    if (consecutiveFailures >= WEB_LOGIN_MAX_FAILURES) {
      lockedUntilMs = nowMs + WEB_LOGIN_LOCKOUT_MS;
    }
    return { ok: false, reason: "web login code refused" };
  }
  consecutiveFailures = 0;
  lockedUntilMs = 0;
  return { ok: true };
}

/**
 * Consume the issued login code: verify (see `verifyWebLoginCode`), then spend
 * it. The login route calls this only after the interactive session is
 * registered, so a refused registration never spends the code. Every refusal
 * reason is a fixed, short, host-free string; the presented value is never
 * included.
 */
export function consumeWebLoginCode(presented: unknown): WebLoginCheck {
  const check = verifyWebLoginCode(presented);
  if (!check.ok) {
    return check;
  }
  storedCode = null;
  issuedAtMs = null;
  consumed = true;
  if (codeFilePath !== null) {
    try {
      rmSync(codeFilePath, { force: true });
    } catch {
      // ignore removal failure; the code is still consumed in memory
    }
    codeFilePath = null;
  }
  return { ok: true };
}

/** Tests only: clear all login state, the remembered state directory included. */
export function resetWebLogin(): void {
  storedCode = null;
  consumed = false;
  codeFilePath = null;
  codeStateDir = null;
  issuedAtMs = null;
  consecutiveFailures = 0;
  lockedUntilMs = 0;
}
