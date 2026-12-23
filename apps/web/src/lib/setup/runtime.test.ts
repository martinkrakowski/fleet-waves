import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureSetupRuntime, getSetupRuntime, resetSetupRuntime } from "./runtime";
import type { ConfigureSetupRuntimeOptions } from "./runtime";

/** Synthetic fixtures assembled at run time, never credentials. */
const FIXTURE_PREFIX = ["TEST", "FIXTURE", "TOKEN"].join("_");
const FIXTURE_HEX = ["0123", "4567", "89ab", "cdef"].join("");
const OTHER_PREFIX = ["TEST", "FIXTURE", "TOKEN", "OTHER"].join("_");
const OTHER_HEX = ["fedc", "ba98", "7654", "3210"].join("");
const SYNTHETIC_TOKEN = [FIXTURE_PREFIX, FIXTURE_HEX].join("_");
const OTHER_TOKEN = [OTHER_PREFIX, OTHER_HEX].join("_");
const SYNTHETIC_SESSION_ID = ["TEST_FIXTURE_SESSION_ID", FIXTURE_HEX].join("_");
const SOCKET_PATH = "/tmp/fleet-setup-runtime-fixture.sock";
const OTHER_SOCKET_PATH = "/tmp/fleet-setup-runtime-other.sock";
const WEB_PORT = 4173;
const OTHER_WEB_PORT = 4174;

function options(overrides: Partial<ConfigureSetupRuntimeOptions> = {}): ConfigureSetupRuntimeOptions {
  return { token: SYNTHETIC_TOKEN, socketPath: SOCKET_PATH, webPort: WEB_PORT, randomId: () => SYNTHETIC_SESSION_ID, ...overrides };
}

function exchangeToken(gate: { exchange(body: string): unknown }, token: string): unknown {
  return gate.exchange(JSON.stringify({ token }));
}

describe("setup runtime", () => {
  beforeEach(() => resetSetupRuntime());
  afterEach(() => { resetSetupRuntime(); vi.restoreAllMocks(); });

  it("has no runtime until one is configured", () => {
    expect(getSetupRuntime()).toBeNull();
    const runtime = configureSetupRuntime(options());
    expect(getSetupRuntime()).toBe(runtime);
    expect(runtime.socketPath).toBe(SOCKET_PATH);
    expect(runtime.webPort).toBe(WEB_PORT);
    expect(runtime.token).toBe(SYNTHETIC_TOKEN);
  });

  it("creates one frozen runtime with its gate and activity callback", () => {
    const onActivity = vi.fn(() => undefined);
    const runtime = configureSetupRuntime(options({ onActivity }));
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(runtime.onActivity).toBe(onActivity);
    expect(exchangeToken(runtime.gate, SYNTHETIC_TOKEN)).toEqual({ ok: true, sessionId: SYNTHETIC_SESSION_ID });
    expect(runtime.gate.verify(SYNTHETIC_SESSION_ID)).toBe(true);
  });

  it("keeps the first runtime when configured again", () => {
    const runtime = configureSetupRuntime(options());
    expect(exchangeToken(runtime.gate, SYNTHETIC_TOKEN)).toEqual({ ok: true, sessionId: SYNTHETIC_SESSION_ID });
    const again = configureSetupRuntime(options({ token: OTHER_TOKEN, socketPath: OTHER_SOCKET_PATH, webPort: OTHER_WEB_PORT }));
    expect(again).toBe(runtime);
    expect(getSetupRuntime()).toBe(runtime);
    expect(runtime.token).toBe(SYNTHETIC_TOKEN);
    expect(runtime.socketPath).toBe(SOCKET_PATH);
    expect(runtime.webPort).toBe(WEB_PORT);
    expect(runtime.gate.verify(SYNTHETIC_SESSION_ID)).toBe(true);
    expect(exchangeToken(runtime.gate, OTHER_TOKEN)).toEqual({ ok: false, reason: "unauthorized" });
    expect(exchangeToken(runtime.gate, SYNTHETIC_TOKEN)).toEqual({ ok: false, reason: "already-open" });
  });

  it("shares one gate across module copies", async () => {
    vi.resetModules();
    const firstRuntime = (await import("./runtime")).configureSetupRuntime(options());
    const opened = firstRuntime.gate.exchange(JSON.stringify({ token: SYNTHETIC_TOKEN }));
    expect(opened).toEqual({ ok: true, sessionId: SYNTHETIC_SESSION_ID });
    if (!opened.ok) throw new Error("expected the first copy to open the session");

    vi.resetModules();
    const second = await import("./runtime");
    expect(second.getSetupRuntime()).toBe(firstRuntime);
    expect(second.getSetupRuntime()?.gate.verify(opened.sessionId)).toBe(true);
    expect(second.configureSetupRuntime(options({ token: OTHER_TOKEN }))).toBe(firstRuntime);
    expect(second.getSetupRuntime()?.gate.exchange(JSON.stringify({ token: OTHER_TOKEN }))).toEqual({ ok: false, reason: "unauthorized" });
  });

  it("allows a new runtime only after a reset", () => {
    const first = configureSetupRuntime(options());
    resetSetupRuntime();
    expect(getSetupRuntime()).toBeNull();
    const second = configureSetupRuntime(options({ token: OTHER_TOKEN, socketPath: OTHER_SOCKET_PATH, webPort: OTHER_WEB_PORT }));
    expect(second).not.toBe(first);
    expect(second.token).toBe(OTHER_TOKEN);
    expect(second.socketPath).toBe(OTHER_SOCKET_PATH);
    expect(second.webPort).toBe(OTHER_WEB_PORT);
    expect(second.gate.verify(SYNTHETIC_SESSION_ID)).toBe(false);
    expect(exchangeToken(second.gate, SYNTHETIC_TOKEN)).toEqual({ ok: false, reason: "unauthorized" });
    expect(exchangeToken(second.gate, OTHER_TOKEN)).toEqual({ ok: true, sessionId: SYNTHETIC_SESSION_ID });
  });
});
