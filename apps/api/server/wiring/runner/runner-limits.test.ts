import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_COMPLETED_OUTCOMES,
  MAX_OUTCOME_BYTES,
  RUNNER_AUTH_MAX_FAILURES,
  RUNNER_AUTH_WINDOW_MS,
  RUNNER_RATE_LIMIT_MAX_KEYS,
  checkRunnerAuthRateLimit,
  configureTrustedTlsProxies,
  declaredBodyTooLarge,
  getTrustedTlsProxies,
  isRunnerTransportAllowed,
  recordRunnerAuthFailure,
  resetRunnerAuthRateLimiter,
  runnerKeyDigest,
  runnerSourceKey,
} from "./runner-limits.js";

const fakeEvent = (
  socket: Record<string, unknown> | undefined,
  headers: Record<string, unknown> = {},
): unknown => ({ node: { req: { socket, headers } } });
const REMOTE = { FLEET_API_ALLOW_REMOTE: "1" };
const PROXY = "10.0.0.7";
const id = (): string => randomBytes(12).toString("hex");

beforeEach(() => {
  resetRunnerAuthRateLimiter();
  configureTrustedTlsProxies(null);
});
afterEach(() => {
  resetRunnerAuthRateLimiter();
  configureTrustedTlsProxies(null);
});

describe("failed-auth limiter clock", () => {
  it("keeps a blocked key blocked when the clock steps backwards, with a bounded retry-after", () => {
    const source = id();
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      recordRunnerAuthFailure({ source, nowMs: 100_000 });
    }
    for (const back of [99_999, 50_000, 0, -5_000]) {
      expect(checkRunnerAuthRateLimit({ source, nowMs: back })).toEqual({
        allowed: false,
        retryAfterSeconds: RUNNER_AUTH_WINDOW_MS / 1000,
      });
    }
    expect(checkRunnerAuthRateLimit({ source, nowMs: 100_000 + RUNNER_AUTH_WINDOW_MS })).toEqual({ allowed: true });
  });
});

describe("failed-auth limiter", () => {
  it("allows failures 1-10 to be recorded and blocks from the next check", () => {
    const source = id();
    for (let i = 1; i <= RUNNER_AUTH_MAX_FAILURES; i += 1) {
      expect(checkRunnerAuthRateLimit({ source, nowMs: 1000 })).toEqual({ allowed: true });
      recordRunnerAuthFailure({ source, nowMs: 1000 });
    }
    const blocked = checkRunnerAuthRateLimit({ source, nowMs: 1000 });
    expect(blocked.allowed).toBe(false);
    expect(checkRunnerAuthRateLimit({ source: id(), nowMs: 1000 })).toEqual({ allowed: true });
  });

  it("blocks a credential id independently of the source and returns the same shape", () => {
    const credentialId = id();
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      recordRunnerAuthFailure({ source: id(), credentialId, nowMs: 5000 });
    }
    const byCredential = checkRunnerAuthRateLimit({ source: id(), credentialId, nowMs: 5000 });
    const source = id();
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      recordRunnerAuthFailure({ source, nowMs: 5000 });
    }
    const bySource = checkRunnerAuthRateLimit({ source, nowMs: 5000 });
    expect(byCredential).toEqual(bySource);
    expect(Object.keys(byCredential).sort()).toEqual(["allowed", "retryAfterSeconds"]);
  });

  it("reports Retry-After of at least one second and resets after the window (injected clock)", () => {
    const source = id();
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      recordRunnerAuthFailure({ source, nowMs: 0 });
    }
    expect(checkRunnerAuthRateLimit({ source, nowMs: RUNNER_AUTH_WINDOW_MS - 1 })).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    expect(checkRunnerAuthRateLimit({ source, nowMs: 1 })).toEqual({
      allowed: false,
      retryAfterSeconds: Math.ceil((RUNNER_AUTH_WINDOW_MS - 1) / 1000),
    });
    expect(checkRunnerAuthRateLimit({ source, nowMs: RUNNER_AUTH_WINDOW_MS })).toEqual({ allowed: true });
    recordRunnerAuthFailure({ source, nowMs: RUNNER_AUTH_WINDOW_MS });
    expect(checkRunnerAuthRateLimit({ source, nowMs: RUNNER_AUTH_WINDOW_MS })).toEqual({ allowed: true });
  });

  it("keeps memory bounded and never evicts a blocked key when the map is full", () => {
    const blocked = id();
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      recordRunnerAuthFailure({ source: blocked, nowMs: 10 });
    }
    for (let i = 0; i < RUNNER_RATE_LIMIT_MAX_KEYS + 50; i += 1) {
      recordRunnerAuthFailure({ source: `k-${i}`, nowMs: 10 });
    }
    expect(checkRunnerAuthRateLimit({ source: blocked, nowMs: 10 }).allowed).toBe(false);
    // The oldest unblocked keys were evicted; the newest are still counted.
    expect(checkRunnerAuthRateLimit({ source: "k-0", nowMs: 10 }).allowed).toBe(true);
  });

  it("when every tracked key is blocked, a new key stays untracked but the other map is still enforced", () => {
    for (let i = 0; i < RUNNER_RATE_LIMIT_MAX_KEYS; i += 1) {
      for (let n = 0; n < RUNNER_AUTH_MAX_FAILURES; n += 1) {
        recordRunnerAuthFailure({ source: `s-${i}`, nowMs: 7 });
      }
    }
    const fresh = id();
    for (let n = 0; n < RUNNER_AUTH_MAX_FAILURES + 3; n += 1) {
      recordRunnerAuthFailure({ source: fresh, nowMs: 7 });
    }
    expect(checkRunnerAuthRateLimit({ source: fresh, nowMs: 7 })).toEqual({ allowed: true });
    const credentialId = id();
    for (let n = 0; n < RUNNER_AUTH_MAX_FAILURES; n += 1) {
      recordRunnerAuthFailure({ source: fresh, credentialId, nowMs: 7 });
    }
    expect(checkRunnerAuthRateLimit({ source: fresh, credentialId, nowMs: 7 }).allowed).toBe(false);
  });

  it("ignores non-string, empty, oversize and hostile inputs without throwing", () => {
    const hostile: unknown[] = [
      null,
      undefined,
      5,
      "x",
      [],
      { source: 5, credentialId: {} },
      { source: "", credentialId: "x".repeat(300) },
      { get source() { throw new Error("boom"); } },
      new Proxy({ source: "p" }, {}),
      { source: "__proto__", credentialId: "constructor" },
    ];
    for (const input of hostile) {
      expect(() => recordRunnerAuthFailure(input as never)).not.toThrow();
      expect(checkRunnerAuthRateLimit(input as never)).toEqual({ allowed: true });
    }
  });

  it("holds only digests: the credential digest differs from and does not contain the token", () => {
    const token = randomBytes(24).toString("base64url");
    const digest = runnerKeyDigest("pull", "a", token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(token);
    expect(runnerKeyDigest("job", "a", "j1")).not.toBe(runnerKeyDigest("job", "b", "j1"));
  });
});

describe("transport rule", () => {
  it.each([undefined, "0", "true", "1 ", " 1"])("allows any transport when the remote flag is %s", (flag) => {
    expect(isRunnerTransportAllowed(fakeEvent({}), { FLEET_API_ALLOW_REMOTE: flag })).toEqual({ ok: true });
  });

  it("refuses plain HTTP on a remote listener", () => {
    expect(isRunnerTransportAllowed(fakeEvent({ remoteAddress: "192.0.2.1" }), REMOTE)).toEqual({
      ok: false,
      reason: "plain-http-refused",
    });
  });

  it("allows a direct TLS socket", () => {
    expect(isRunnerTransportAllowed(fakeEvent({ encrypted: true }), REMOTE)).toEqual({ ok: true });
  });

  it("refuses a forwarded https claim from an untrusted peer", () => {
    expect(
      isRunnerTransportAllowed(fakeEvent({ remoteAddress: PROXY }, { "x-forwarded-proto": "https" }), REMOTE).ok,
    ).toBe(false);
  });

  it("accepts a single-valued https claim from a configured proxy only", () => {
    expect(configureTrustedTlsProxies([PROXY])).toEqual({ ok: true });
    const ev = (proto: unknown, peer = PROXY) => fakeEvent({ remoteAddress: peer }, { "x-forwarded-proto": proto });
    expect(isRunnerTransportAllowed(ev("https"), REMOTE).ok).toBe(true);
    expect(isRunnerTransportAllowed(ev(" HTTPS "), REMOTE).ok).toBe(true);
    for (const bad of ["http", "https, http", "http, https", "https,https", "", ["https"], 5, undefined]) {
      expect(isRunnerTransportAllowed(ev(bad), REMOTE).ok, String(bad)).toBe(false);
    }
    expect(isRunnerTransportAllowed(ev("https", "10.0.0.8"), REMOTE).ok).toBe(false);
  });

  it("matches proxy addresses exactly: the ::ffff: form of a listed address is refused", () => {
    configureTrustedTlsProxies([PROXY]);
    const event = fakeEvent({ remoteAddress: `::ffff:${PROXY}` }, { "x-forwarded-proto": "https" });
    expect(isRunnerTransportAllowed(event, REMOTE).ok).toBe(false);
  });

  it("refuses when socket or header state is missing or throws", () => {
    configureTrustedTlsProxies([PROXY]);
    const throwing = {
      node: { req: { get socket(): never { throw new Error("boom"); }, headers: {} } },
    };
    const throwingHeaders = {
      node: { req: { socket: { remoteAddress: PROXY }, get headers(): never { throw new Error("boom"); } } },
    };
    for (const event of [null, undefined, {}, { node: {} }, fakeEvent(undefined), throwing, throwingHeaders]) {
      expect(isRunnerTransportAllowed(event, REMOTE)).toEqual({ ok: false, reason: "plain-http-refused" });
    }
  });
});

describe("trusted proxy configuration", () => {
  it("clears on null and replaces on a valid list", () => {
    expect(configureTrustedTlsProxies([PROXY, "10.0.0.9"])).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual([PROXY, "10.0.0.9"]);
    expect(configureTrustedTlsProxies(null)).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual([]);
  });

  it("refuses every hostile shape with a typed result and keeps the active set", () => {
    configureTrustedTlsProxies([PROXY]);
    const sparse = [PROXY, PROXY];
    delete sparse[1];
    const lying = { length: 2 ** 31, 0: PROXY };
    const hostile: unknown[] = [
      undefined,
      "10.0.0.7",
      5,
      {},
      new Set([PROXY]),
      sparse,
      lying,
      [5],
      [PROXY, null],
      [""],
      [" 10.0.0.7"],
      ["x".repeat(100)],
      new Array(1000).fill(PROXY),
      new Proxy([PROXY], {}),
      Object.defineProperty([PROXY], "0", { get: () => PROXY }),
      Object.assign([PROXY], { extra: 1 }),
    ];
    for (const input of hostile) {
      expect(configureTrustedTlsProxies(input), String(input)).toEqual({ ok: false, reason: "invalid-proxies" });
    }
    expect(getTrustedTlsProxies()).toEqual([PROXY]);
  });

  it("stores prototype-named strings as plain set members", () => {
    expect(configureTrustedTlsProxies(["__proto__", "constructor"])).toEqual({ ok: true });
    expect(getTrustedTlsProxies()).toEqual(["__proto__", "constructor"]);
    expect(Object.prototype).not.toHaveProperty("polluted");
  });
});

describe("source key", () => {
  const ev = (peer: string | undefined, xff?: unknown) =>
    fakeEvent(peer === undefined ? {} : { remoteAddress: peer }, xff === undefined ? {} : { "x-forwarded-for": xff });

  it("uses the peer address and ignores X-Forwarded-For from an untrusted peer", () => {
    expect(runnerSourceKey(ev("192.0.2.5", "198.51.100.1"))).toBe("192.0.2.5");
  });

  it("uses a fixed key when the peer address is unknown", () => {
    expect(runnerSourceKey(ev(undefined, "198.51.100.1"))).toBe("unknown");
    expect(runnerSourceKey(null)).toBe("unknown");
  });

  it("takes the rightmost entry from a trusted peer, not the leftmost", () => {
    configureTrustedTlsProxies([PROXY]);
    expect(runnerSourceKey(ev(PROXY, "203.0.113.9, 198.51.100.1"))).toBe("198.51.100.1");
  });

  it("falls back to the peer address when the rightmost entry is missing, empty or oversize", () => {
    configureTrustedTlsProxies([PROXY]);
    for (const xff of [undefined, "", "203.0.113.9,", "   ", "a".repeat(100), ["1.1.1.1"], 5]) {
      expect(runnerSourceKey(ev(PROXY, xff)), String(xff)).toBe(PROXY);
    }
  });
});

describe("declared body size", () => {
  const withLength = (value: unknown) => fakeEvent({}, value === undefined ? {} : { "content-length": value });
  it("flags a declared length over the cap and an unparseable one, not an absent or in-cap one", () => {
    expect(declaredBodyTooLarge(withLength("65537"))).toBe(true);
    expect(declaredBodyTooLarge(withLength("99999999999999999999"))).toBe(true);
    expect(declaredBodyTooLarge(withLength("12abc"))).toBe(true);
    expect(declaredBodyTooLarge(withLength("65536"))).toBe(false);
    expect(declaredBodyTooLarge(withLength("0"))).toBe(false);
    expect(declaredBodyTooLarge(withLength(undefined))).toBe(false);
  });
});

describe("completed-outcome capture bounds", () => {
  it("pins the entry and byte caps", () => {
    expect(MAX_COMPLETED_OUTCOMES).toBe(64);
    expect(MAX_OUTCOME_BYTES).toBe(16_384);
  });
});
