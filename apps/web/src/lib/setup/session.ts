// Setup-mode one-shot session gate (onboarding settings UI plan, U3, first
// part): a pure exchange for the local setup web server. Nothing here is
// wired to a route yet and the API is never called (it has no session
// route). The exchange body is read once: its byte length is bounded, then
// it is parsed with `JSON.parse`, then the parsed value is validated through
// the shared schema codec, and every later read uses the decoded value.
// No `console.*` and no token or id value is ever echoed in a reason.
import { timingSafeEqual } from "node:crypto";
import { types } from "node:util";

import { createCodec } from "@fleet/shared";
import type { CodecEnv } from "@fleet/shared";

/** The exchange body may not exceed 4 KiB. */
export const MAX_SETUP_EXCHANGE_BYTES = 4096;

/** Shortest id the `randomId` source may return. */
export const MIN_SETUP_SESSION_ID_CHARS = 32;

/** Longest id `verify` ever compares, and the longest `randomId` may return. */
export const MAX_SETUP_SESSION_ID_CHARS = 512;

/** The exchange body carries exactly this field. */
export type SetupExchangeBody = { readonly token: string };

/** The typed verdict of one exchange attempt. */
export type SetupExchangeVerdict =
  | { readonly ok: true; readonly sessionId: string }
  | { readonly ok: false; readonly reason: "invalid-input" | "unauthorized" | "already-open" };

/** The gate: one session per gate, minted by the first right token. */
export type SetupSessionGate = {
  exchange(body: string): SetupExchangeVerdict;
  verify(sessionId: unknown): boolean;
};

export type SetupSessionGateOptions = {
  readonly token: string;
  readonly randomId: () => string;
};

/** Why a `randomId` source was refused. Never carries an id value. */
export type SetupSessionIdErrorReason = "not-a-function" | "not-a-string" | "too-short" | "too-long";

/**
 * Thrown when the id source is unusable: a `randomId` that is not a
 * function, or whose result is not a string, is shorter than 32 or longer
 * than 512 characters. Named, so no caller can mistake it for a refusal.
 */
export class SetupSessionIdError extends Error {
  readonly reason: SetupSessionIdErrorReason;

  constructor(reason: SetupSessionIdErrorReason) {
    super(`setup session id source is unusable: ${reason}`);
    this.name = "SetupSessionIdError";
    this.reason = reason;
  }
}

const codecEnv: CodecEnv = { isProxy: types.isProxy };

/** A configured token must be 32 or more characters of `[A-Za-z0-9_-]`. */
const CONFIGURED_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

/**
 * The one read of the parsed exchange body: exactly one `token` string. No
 * array is declared, so a top-level array is `invalid-input`; unknown and
 * reserved keys (`__proto__`, `constructor`, `prototype`), a missing key, a
 * `null` and a wrong type are all `invalid-input` as well.
 */
const bodyCodec = createCodec("web.setup.session-exchange", {
  kind: "object",
  exact: true,
  fields: {
    token: { kind: "string", maxLength: MAX_SETUP_EXCHANGE_BYTES },
  },
}, codecEnv);

/** The id source, checked once per mint. Throws `SetupSessionIdError`. */
function mintId(options: SetupSessionGateOptions): string {
  if (typeof options.randomId !== "function") {
    throw new SetupSessionIdError("not-a-function");
  }
  const id = options.randomId();
  if (typeof id !== "string") {
    throw new SetupSessionIdError("not-a-string");
  }
  if (id.length < MIN_SETUP_SESSION_ID_CHARS) {
    throw new SetupSessionIdError("too-short");
  }
  if (id.length > MAX_SETUP_SESSION_ID_CHARS) {
    throw new SetupSessionIdError("too-long");
  }
  return id;
}

/** Constant-time comparison of equal-length UTF-8 buffers, never a throw. */
function constantTimeEqual(expected: Buffer, candidate: Buffer): boolean {
  if (expected.length !== candidate.length) {
    return false;
  }
  return timingSafeEqual(expected, candidate);
}

/**
 * The one-shot session gate for setup mode. `exchange` compares the body's
 * token in constant time and returns a session id exactly once per gate; a
 * wrong token does not use up the one exchange. The token is checked
 * first: a wrong one is `unauthorized` also after the session is open, and
 * a right one is then `already-open`. A configured token that is not 32 or
 * more characters of `[A-Za-z0-9_-]` makes every well-formed exchange
 * answer `unauthorized`. `verify` answers `false` for a missing,
 * non-string or over-512-character id before it allocates a buffer, and
 * compares in constant time otherwise; it answers `false` before any
 * exchange.
 */
export function createSetupSessionGate(options: SetupSessionGateOptions): SetupSessionGate {
  const configuredOk =
    typeof options.token === "string" && CONFIGURED_TOKEN_PATTERN.test(options.token);
  const expectedToken = configuredOk ? Buffer.from(options.token, "utf8") : null;
  let openId: string | null = null;

  return {
    exchange(body: string): SetupExchangeVerdict {
      if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_SETUP_EXCHANGE_BYTES) {
        return { ok: false, reason: "invalid-input" };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return { ok: false, reason: "invalid-input" };
      }
      const decoded = bodyCodec.decode(parsed);
      if (!decoded.ok) {
        return { ok: false, reason: "invalid-input" };
      }
      if (expectedToken === null) {
        return { ok: false, reason: "unauthorized" };
      }
      const candidate = Buffer.from(decoded.value.token, "utf8");
      if (!constantTimeEqual(expectedToken, candidate)) {
        return { ok: false, reason: "unauthorized" };
      }
      if (openId !== null) {
        return { ok: false, reason: "already-open" };
      }
      const id = mintId(options);
      openId = id;
      return { ok: true, sessionId: id };
    },

    verify(sessionId: unknown): boolean {
      if (typeof sessionId !== "string" || sessionId.length > MAX_SETUP_SESSION_ID_CHARS) {
        return false;
      }
      if (openId === null) {
        return false;
      }
      const candidate = Buffer.from(sessionId, "utf8");
      const issued = Buffer.from(openId, "utf8");
      return constantTimeEqual(issued, candidate);
    },
  };
}
