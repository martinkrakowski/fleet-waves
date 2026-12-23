// Setup-mode request guard (onboarding settings UI plan, U3, first part):
// a pure validator for the headers of the local setup web server. Nothing
// here is wired to a route yet. The header record is read once, through the
// shared schema codec, so every later read uses a decoded value; no
// `console.*` and no secret value is ever echoed in a reason.
import { types } from "node:util";

import { createCodec } from "@fleet/shared";
import type { CodecEnv } from "@fleet/shared";

/** One header value may not exceed this many characters. */
export const MAX_SETUP_HEADER_CHARS = 512;

/** The loopback hostnames the setup web server may be addressed by. */
const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "localhost"];

/**
 * The typed verdict of a setup-mode request: `{ ok: true }` when every
 * header rule passes, else the first violated rule as a fixed reason.
 */
export type SetupRequestVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-input"
        | "bad-host"
        | "cross-site"
        | "missing-origin"
        | "bad-origin";
    };

/** The header record a caller hands to `checkSetupRequest`. */
export type SetupRequestInput = {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly webPort: number;
  readonly origin?: string;
  readonly secFetchSite?: string;
};

const codecEnv: CodecEnv = { isProxy: types.isProxy };

/**
 * The one read of the header record: exact keys, a string per header bounded
 * to `MAX_SETUP_HEADER_CHARS`, an integer `webPort` in 1..65535, and `origin`
 * and `secFetchSite` optional. An absent header is an omitted key; a `null`
 * value is `wrong-type`, so it is `invalid-input`, never a typed rule refusal.
 * No array is declared, so a top-level array is `invalid-input`, and unknown
 * and reserved keys (`__proto__`, `constructor`, `prototype`) are too.
 */
const inputCodec = createCodec("web.setup.request", {
  kind: "object",
  exact: true,
  fields: {
    method: { kind: "string", maxLength: MAX_SETUP_HEADER_CHARS },
    host: { kind: "string", maxLength: MAX_SETUP_HEADER_CHARS },
    path: { kind: "string", maxLength: MAX_SETUP_HEADER_CHARS },
    webPort: { kind: "integer", min: 1, max: 65535 },
    origin: { optional: { kind: "string", maxLength: MAX_SETUP_HEADER_CHARS } },
    secFetchSite: { optional: { kind: "string", maxLength: MAX_SETUP_HEADER_CHARS } },
  },
}, codecEnv);

/** The two exact `Host` spellings for a given web port. */
function hostCandidates(webPort: number): readonly string[] {
  return LOOPBACK_HOSTNAMES.map((name) => `${name}:${webPort}`);
}

/** The two exact `Origin` spellings for a given web port. */
function originCandidates(webPort: number): readonly string[] {
  return LOOPBACK_HOSTNAMES.map((name) => `http://${name}:${webPort}`);
}

/**
 * The DNS-rebinding and same-origin rules of setup mode:
 *
 * - `Host` must be exactly `127.0.0.1:<webPort>` or `localhost:<webPort>`.
 * - `Sec-Fetch-Site` must be `same-origin`, or `none` on the top-level
 *   document GET of `/settings` only; an absent header counts as
 *   `cross-site`.
 * - Every non-GET also requires an `Origin` exactly equal to
 *   `http://127.0.0.1:<webPort>` or `http://localhost:<webPort>`.
 *
 * Every refusal is typed; nothing throws and no header value is echoed.
 */
export function checkSetupRequest(input: unknown): SetupRequestVerdict {
  const decoded = inputCodec.decode(input);
  if (!decoded.ok) {
    return { ok: false, reason: "invalid-input" };
  }
  const request = decoded.value;

  if (!hostCandidates(request.webPort).includes(request.host)) {
    return { ok: false, reason: "bad-host" };
  }

  const site = request.secFetchSite ?? "cross-site";
  const noneAccepted = request.method === "GET" && request.path === "/settings";
  const siteOk = site === "same-origin" || (noneAccepted && site === "none");
  if (!siteOk) {
    return { ok: false, reason: "cross-site" };
  }

  if (request.method === "GET") {
    return { ok: true };
  }

  const origin = request.origin;
  if (origin === undefined) {
    return { ok: false, reason: "missing-origin" };
  }
  if (!originCandidates(request.webPort).includes(origin)) {
    return { ok: false, reason: "bad-origin" };
  }
  return { ok: true };
}
