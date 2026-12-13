import { afterEach, describe, expect, it, vi } from "vitest";

import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import runtimePlugin from "../server/plugins/runtime.js";
import { configureTrustedTlsProxies, getTrustedTlsProxies } from "../server/wiring/runner/runner-limits.js";

// The plugin default export, as Nitro runs it at startup: the listen-host guard
// must fire before the runtime bootstrap, so deleting it fails this file.
describe("runtime plugin listen-host guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    configureFleetApiRuntime(null);
  });

  function stubListenEnv(host: string): void {
    vi.stubEnv("NITRO_HOST", "");
    vi.stubEnv("HOST", host);
    vi.stubEnv("FLEET_API_ALLOW_REMOTE", "");
    vi.stubEnv("FLEET_STATE_DIR", "");
  }

  it("exits 1 with one stderr line on a non-loopback host", () => {
    stubListenEnv("0.0.0.0");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(() => (runtimePlugin as unknown as () => void)()).toThrow("exit 1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain("fleet-api: refusing to start:");
  });

  it("starts without exiting on a loopback host", () => {
    stubListenEnv("127.0.0.1");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);

    expect(() => (runtimePlugin as unknown as () => void)()).not.toThrow();
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits 1 naming only the setting on a malformed runner proxy list in normal mode", () => {
    stubListenEnv("127.0.0.1");
    vi.stubEnv("FLEET_RUNNER_TRUSTED_PROXIES", "not-an-address");
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(() => (runtimePlugin as unknown as () => void)()).toThrow("exit 1");
    expect(String(write.mock.calls[0]?.[0])).toContain("invalid FLEET_RUNNER_TRUSTED_PROXIES");
    expect(String(write.mock.calls[0]?.[0])).not.toContain("not-an-address");
  });

  it("setup mode skips runner configuration entirely", () => {
    stubListenEnv("127.0.0.1");
    vi.stubEnv("FLEET_SETUP_MODE", "1");
    vi.stubEnv("FLEET_RUNNER_TRUSTED_PROXIES", "not-an-address");
    configureTrustedTlsProxies(["10.0.0.9"]);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      (runtimePlugin as unknown as () => void)();
    } catch {
      // a setup-mode refusal for its own reasons is allowed; it must not be about the runner
    }
    for (const call of write.mock.calls) {
      expect(String(call[0])).not.toContain("FLEET_RUNNER");
    }
    expect(getTrustedTlsProxies()).toEqual(["10.0.0.9"]);
    configureTrustedTlsProxies(null);
  });
});
