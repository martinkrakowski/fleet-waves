import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { middleware } from "./middleware";

function call(pathname: string): { passes: boolean; status: number } {
  const response = middleware(new NextRequest(new URL(pathname, "http://127.0.0.1:4173")));
  return { passes: response.headers.get("x-middleware-next") === "1", status: response.status };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("setup-mode path gate", () => {
  it("serves only settings in setup mode", () => {
    vi.stubEnv("FLEET_SETUP_MODE", "1");
    const allowed = [
      "/settings",
      "/settings/",
      "/settings/session",
      "/settings/a/b",
      "/_next/static/chunks/app.js",
    ];
    for (const pathname of allowed) {
      expect(call(pathname), pathname).toEqual({ passes: true, status: 200 });
    }
    const refused = [
      "/settingsx",
      "/",
      "/lanes",
      "/api/write",
      "/_next/image",
      "/_next/static",
      "/_next/staticx/a.js",
      "/Settings",
      "/settings%2F..%2Flanes",
      "/settings/../lanes",
      "/%2e%2e/lanes",
    ];
    for (const pathname of refused) {
      expect(call(pathname), pathname).toEqual({ passes: false, status: 404 });
    }
  });

  it("does nothing outside setup mode", () => {
    for (const value of [undefined, "0", "", " 1", "true"]) {
      vi.stubEnv("FLEET_SETUP_MODE", value as string);
      if (value === undefined) {
        vi.unstubAllEnvs();
        delete process.env.FLEET_SETUP_MODE;
      }
      for (const pathname of ["/lanes", "/", "/api/write", "/settings", "/_next/image"]) {
        expect(call(pathname), `${String(value)} ${pathname}`).toEqual({ passes: true, status: 200 });
      }
    }
  });

  it("reads the switch on every request", () => {
    vi.stubEnv("FLEET_SETUP_MODE", "1");
    expect(call("/lanes").status).toBe(404);
    vi.stubEnv("FLEET_SETUP_MODE", "0");
    expect(call("/lanes").status).toBe(200);
  });
});
