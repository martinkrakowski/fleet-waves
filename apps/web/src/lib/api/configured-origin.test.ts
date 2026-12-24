import { afterEach, describe, expect, it, vi } from "vitest";

import { configuredApiOrigin } from "./configured-origin";

function configure(server: string | undefined, shared: string | undefined): void {
  vi.stubEnv("FLEET_API_URL", server);
  vi.stubEnv("NEXT_PUBLIC_FLEET_API_URL", shared);
}

describe("configuredApiOrigin", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("reports unconfigured when neither variable is set", () => {
    configure(undefined, undefined);
    expect(configuredApiOrigin()).toEqual({ status: "unconfigured" });
  });

  it("prefers the server variable over the public one", () => {
    configure(" http://127.0.0.1:8090/ ", "http://127.0.0.1:9999");
    expect(configuredApiOrigin()).toEqual({ status: "valid", origin: "http://127.0.0.1:8090" });
    configure(undefined, "http://127.0.0.1:9999");
    expect(configuredApiOrigin()).toEqual({ status: "valid", origin: "http://127.0.0.1:9999" });
  });

  it("reports an address that is not a bare origin with a fixed reason", () => {
    configure("http://127.0.0.1:8090/base", "http://127.0.0.1:9999");
    expect(configuredApiOrigin()).toEqual({ status: "invalid", reason: "api boundary URL is invalid" });
  });
});
