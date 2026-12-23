import { describe, expect, it } from "vitest";

import { MAX_SETUP_HEADER_CHARS } from "./guard";
import { checkSetupRequest } from "./guard";

const WEB_PORT = 4173;

/** A passing top-level document load of the settings page. */
const PASSING_GET = {
  method: "GET",
  host: "localhost:4173",
  path: "/settings",
  webPort: WEB_PORT,
  secFetchSite: "none",
} as const;

/** A passing same-origin POST to the session route. */
const PASSING_POST = {
  method: "POST",
  host: "127.0.0.1:4173",
  path: "/settings/session",
  webPort: WEB_PORT,
  origin: "http://127.0.0.1:4173",
  secFetchSite: "same-origin",
} as const;

describe("checkSetupRequest", () => {
  it("accepts the top-level GET and the same-origin requests", () => {
    expect(checkSetupRequest(PASSING_GET)).toEqual({ ok: true });
    expect(checkSetupRequest({ ...PASSING_GET, secFetchSite: "same-origin" })).toEqual({ ok: true });
    expect(checkSetupRequest({ ...PASSING_GET, host: "127.0.0.1:4173" })).toEqual({ ok: true });
    expect(checkSetupRequest(PASSING_POST)).toEqual({ ok: true });
    expect(checkSetupRequest({ ...PASSING_POST, host: "localhost:4173", origin: "http://localhost:4173" })).toEqual(
      { ok: true },
    );
  });

  it("refuses each wrong header with its own reason", () => {
    const rows: readonly { readonly label: string; readonly input: unknown; readonly reason: string }[] = [
      {
        label: "a web port outside 1..65535",
        input: { ...PASSING_GET, webPort: 0 },
        reason: "invalid-input",
      },
      {
        label: "a host with another port",
        input: { ...PASSING_GET, host: "localhost:4174" },
        reason: "bad-host",
      },
      {
        label: "a cross-site fetch header",
        input: { ...PASSING_GET, secFetchSite: "cross-site" },
        reason: "cross-site",
      },
      {
        label: "a non-GET without an origin header",
        input: {
          method: "POST",
          host: "127.0.0.1:4173",
          path: "/settings/session",
          webPort: WEB_PORT,
          secFetchSite: "same-origin",
        },
        reason: "missing-origin",
      },
      {
        label: "an origin with another port",
        input: { ...PASSING_POST, origin: "http://localhost:4174" },
        reason: "bad-origin",
      },
    ];
    for (const row of rows) {
      const verdict = checkSetupRequest(row.input);
      expect(verdict, row.label).toEqual({ ok: false, reason: row.reason });
    }
  });

  it("refuses none on GET /settings/session and on POST /settings", () => {
    const getSubpage = { ...PASSING_GET, path: "/settings/session" };
    expect(checkSetupRequest(getSubpage)).toEqual({ ok: false, reason: "cross-site" });
    const postTopLevel = {
      ...PASSING_POST,
      path: "/settings",
      secFetchSite: "none",
    };
    expect(checkSetupRequest(postTopLevel)).toEqual({ ok: false, reason: "cross-site" });
  });

  it("refuses same-site", () => {
    const sameSite = { ...PASSING_GET, secFetchSite: "same-site" };
    expect(checkSetupRequest(sameSite)).toEqual({ ok: false, reason: "cross-site" });
  });

  it("refuses a host or origin with the right name and another port", () => {
    const hostRow = { ...PASSING_GET, host: "127.0.0.1:9999" };
    expect(checkSetupRequest(hostRow)).toEqual({ ok: false, reason: "bad-host" });
    const originRow = { ...PASSING_POST, origin: "http://127.0.0.1:9999" };
    expect(checkSetupRequest(originRow)).toEqual({ ok: false, reason: "bad-origin" });
  });

  it("refuses a GET whose sec-fetch-site header is absent", () => {
    const absentSite = {
      method: "GET",
      host: "localhost:4173",
      path: "/settings",
      webPort: WEB_PORT,
    };
    expect(checkSetupRequest(absentSite)).toEqual({ ok: false, reason: "cross-site" });
  });

  it("refuses a malformed header record with invalid-input before any rule", () => {
    const longValue = "x".repeat(MAX_SETUP_HEADER_CHARS + 1);
    const rows: readonly { readonly label: string; readonly input: unknown }[] = [
      { label: "an unknown key", input: { ...PASSING_GET, extra: "1" } },
      {
        label: "a reserved key",
        input: JSON.parse(
          '{"method":"GET","host":"localhost:4173","path":"/settings","webPort":4173,"secFetchSite":"none","__proto__":"1"}',
        ),
      },
      { label: "a top-level array", input: [PASSING_GET] },
      { label: "a header over 512 characters", input: { ...PASSING_GET, host: longValue } },
      { label: "a null header value", input: { ...PASSING_GET, secFetchSite: null } },
      { label: "a non-integer web port", input: { ...PASSING_GET, webPort: "4173" } },
      {
        label: "a missing method",
        input: { host: "localhost:4173", path: "/settings", webPort: WEB_PORT, secFetchSite: "none" },
      },
    ];
    for (const row of rows) {
      const verdict = checkSetupRequest(row.input);
      expect(verdict, row.label).toEqual({ ok: false, reason: "invalid-input" });
    }
  });
});
