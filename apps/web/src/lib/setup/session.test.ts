import { describe, expect, it } from "vitest";

import {
  MAX_SETUP_EXCHANGE_BYTES,
  MAX_SETUP_SESSION_ID_CHARS,
  MIN_SETUP_SESSION_ID_CHARS,
  SetupSessionIdError,
  createSetupSessionGate,
} from "./session";

// Synthetic test values only; never a real credential.
const CONFIGURED_TOKEN = "u3a-setup-token-0123456789abcdef012345678";
const WRONG_TOKEN = "another-setup-token-0123456789abcdef0123456";
const SESSION_ID = "s3ssion-id-0123456789abcdef0123456789abcdef";

function gate(options?: { token?: string; randomId?: () => string }) {
  return createSetupSessionGate({
    token: options?.token ?? CONFIGURED_TOKEN,
    randomId: options?.randomId ?? (() => SESSION_ID),
  });
}

function bodyOf(token: string): string {
  return JSON.stringify({ token });
}

describe("createSetupSessionGate", () => {
  it("gives one session per gate", () => {
    const g = gate();
    const wrong = g.exchange(bodyOf(WRONG_TOKEN));
    expect(wrong).toEqual({ ok: false, reason: "unauthorized" });
    const first = g.exchange(bodyOf(CONFIGURED_TOKEN));
    expect(first.ok).toBe(true);
    const sessionId = first.ok ? first.sessionId : "";
    expect(sessionId).toBe(SESSION_ID);
    expect(g.exchange(bodyOf(CONFIGURED_TOKEN))).toEqual({ ok: false, reason: "already-open" });
    expect(g.exchange(bodyOf(WRONG_TOKEN))).toEqual({ ok: false, reason: "unauthorized" });
  });

  it("does not spend the one exchange on a wrong token", () => {
    const g = gate();
    expect(g.exchange(bodyOf(WRONG_TOKEN))).toEqual({ ok: false, reason: "unauthorized" });
    const first = g.exchange(bodyOf(CONFIGURED_TOKEN));
    expect(first.ok).toBe(true);
  });

  it("refuses a shorter, a longer and an empty token", () => {
    const g = gate();
    const shorter = g.exchange(bodyOf(CONFIGURED_TOKEN.slice(0, 40)));
    expect(shorter).toEqual({ ok: false, reason: "unauthorized" });
    const longer = g.exchange(bodyOf(`${CONFIGURED_TOKEN}more`));
    expect(longer).toEqual({ ok: false, reason: "unauthorized" });
    const emptyBody = g.exchange(bodyOf(""));
    expect(emptyBody).toEqual({ ok: false, reason: "unauthorized" });
    const emptyConfigured = gate({ token: "" });
    expect(emptyConfigured.exchange(bodyOf(""))).toEqual({ ok: false, reason: "unauthorized" });
    expect(emptyConfigured.exchange(bodyOf(CONFIGURED_TOKEN))).toEqual({ ok: false, reason: "unauthorized" });
  });

  it("refuses every exchange of a mis-shaped configured token", () => {
    const shortConfigured = gate({ token: CONFIGURED_TOKEN.slice(0, 31) });
    expect(shortConfigured.exchange(bodyOf(CONFIGURED_TOKEN.slice(0, 31)))).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    const spaced = gate({ token: `${CONFIGURED_TOKEN} with spaces` });
    expect(spaced.exchange(bodyOf(`${CONFIGURED_TOKEN} with spaces`))).toEqual({
      ok: false,
      reason: "unauthorized",
    });
  });

  it("refuses a body that is not the one expected record", () => {
    const g = gate();
    const padding = " ".repeat(MAX_SETUP_EXCHANGE_BYTES + 1);
    const rows: readonly { readonly label: string; readonly body: string }[] = [
      { label: "unparseable text", body: "not json" },
      { label: "an over-long body", body: `${padding}${bodyOf(CONFIGURED_TOKEN)}` },
      { label: "a top-level array", body: JSON.stringify([CONFIGURED_TOKEN]) },
      { label: "an empty object", body: JSON.stringify({}) },
      { label: "a null token value", body: JSON.stringify({ token: null }) },
      { label: "a wrong-typed token value", body: JSON.stringify({ token: 7 }) },
      { label: "an unknown key", body: JSON.stringify({ token: CONFIGURED_TOKEN, extra: 1 }) },
      { label: "a reserved key", body: '{"token":"x","__proto__":"1"}' },
      { label: "an over-long token value", body: JSON.stringify({ token: "y".repeat(6000) }) },
    ];
    for (const row of rows) {
      const verdict = g.exchange(row.body);
      expect(verdict, row.label).toEqual({ ok: false, reason: "invalid-input" });
    }
    // None of the refused bodies spent the one exchange.
    expect(g.exchange(bodyOf(CONFIGURED_TOKEN)).ok).toBe(true);
  });

  it("verifies only the issued id", () => {
    const g = gate();
    expect(g.verify(SESSION_ID)).toBe(false);
    expect(g.verify(undefined)).toBe(false);
    expect(g.verify(513)).toBe(false);
    expect(g.verify({})).toBe(false);
    expect(g.verify("x".repeat(MAX_SETUP_SESSION_ID_CHARS + 1))).toBe(false);
    const first = g.exchange(bodyOf(CONFIGURED_TOKEN));
    expect(first.ok).toBe(true);
    expect(g.verify(SESSION_ID)).toBe(true);
    const wrongSameLength = `${SESSION_ID.slice(0, -1)}Z`;
    expect(wrongSameLength.length).toBe(SESSION_ID.length);
    expect(g.verify(wrongSameLength)).toBe(false);
    expect(g.verify("short")).toBe(false);
  });

  it("throws the named id error for a short, a long or a non-string random id", () => {
    const short = gate({ randomId: () => "x".repeat(MIN_SETUP_SESSION_ID_CHARS - 1) });
    expect(() => short.exchange(bodyOf(CONFIGURED_TOKEN))).toThrow(SetupSessionIdError);
    const long = gate({ randomId: () => "x".repeat(MAX_SETUP_SESSION_ID_CHARS + 1) });
    expect(() => long.exchange(bodyOf(CONFIGURED_TOKEN))).toThrow(SetupSessionIdError);
    const nonString = gate({ randomId: () => 5 as unknown as string });
    expect(() => nonString.exchange(bodyOf(CONFIGURED_TOKEN))).toThrow(SetupSessionIdError);
  });
});
