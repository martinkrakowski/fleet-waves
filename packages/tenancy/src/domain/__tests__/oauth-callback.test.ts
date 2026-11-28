import { readFileSync } from "node:fs";
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  OAUTH_PENDING_STATE_MAX_TTL_MS,
  OAUTH_STATE_DIGEST_LENGTH,
  OAUTH_STATE_DIGEST_PATTERN,
  decideOAuthCallback,
  parseOAuthPendingState,
  type OAuthPendingStateRecord,
} from "../oauth-callback.js";

const SOURCE = readFileSync(new URL("../oauth-callback.ts", import.meta.url), "utf8");

const DIGEST = "a".repeat(64);
const WRONG_DIGEST = "0".repeat(63) + "1";
const ISSUED = "2026-11-26T12:00:00.000Z";
const EXPIRES = "2026-11-26T12:10:00.000Z";
const NOW = "2026-11-26T12:01:00.000Z";

function pendingRecord(overrides: Record<string, unknown> = {}): OAuthPendingStateRecord {
  return {
    stateDigest: DIGEST,
    organizationId: "org-1",
    issuedAtIso: ISSUED,
    expiresAtIso: EXPIRES,
    consumed: false,
    ...overrides,
  } as OAuthPendingStateRecord;
}

function callbackInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pending: pendingRecord(),
    callbackStateDigest: DIGEST,
    providerError: null,
    hasCode: true,
    nowIso: NOW,
    ...overrides,
  };
}

/** A Proxy whose every trap throws: the reader must never invoke it. */
function throwingProxy(): object {
  return new Proxy(
    {},
    {
      get() {
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
      getPrototypeOf() {
        throw new Error("trap");
      },
      ownKeys() {
        throw new Error("trap");
      },
      has() {
        throw new Error("trap");
      },
    },
  );
}

/** Own enumerable `key` whose value getter throws when read. */
function withThrowingGetter(base: object, key: string): object {
  return Object.defineProperty({ ...base }, key, {
    get() {
      throw new Error("getter must never run");
    },
    enumerable: true,
  });
}

/** An own enumerable prototype-polluting key, set without prototype walks. */
function withPollutingKey(base: object, key: string): object {
  return Object.defineProperty({ ...base }, key, { value: 1, enumerable: true });
}

/** A sparse array: the snapshot must refuse the hole, not read it. */
function sparseArray(): unknown[] {
  const hole: unknown[] = [];
  hole[2] = 1;
  return hole;
}

describe("oauth-callback module purity", () => {
  it("contains no clock, randomness, crypto or process access anywhere in the source", () => {
    expect(SOURCE).not.toMatch(/Date\.now/);
    expect(SOURCE).not.toMatch(/new Date\(\s*\)/);
    expect(SOURCE).not.toMatch(/Math\.random/);
    expect(SOURCE).not.toMatch(/\bcrypto\b/);
    expect(SOURCE).not.toMatch(/\bprocess\b/);
  });

  it("reads every untrusted object through snapshotPlainData and checkSnapshotKeys with the fixed limits", () => {
    expect(SOURCE).toMatch(/snapshotPlainData\(/);
    expect(SOURCE).toMatch(/checkSnapshotKeys\(/);
    expect(SOURCE).toMatch(/maxDepth: 1/);
    expect(SOURCE).toMatch(/maxDepth: 2/);
    expect(SOURCE).toMatch(/maxArrayLength: 0/);
    expect(SOURCE).toMatch(/maxNodes: 8/);
    expect(SOURCE).toMatch(/maxNodes: 16/);
    // The detector must never default to one that detects nothing: an
    // absent detector must refuse.
    expect(SOURCE).not.toMatch(/NO_DETECTOR/);
    expect(SOURCE).not.toMatch(/\(\) => false/);
  });

  it("keeps the digest comparison at a fixed 64-iteration constant-time shape", () => {
    expect(SOURCE).toMatch(/for \(let i = 0; i < OAUTH_STATE_DIGEST_LENGTH; i \+= 1\)/);
    expect(SOURCE).not.toMatch(/callbackStateDigest ===/);
    expect(SOURCE).not.toMatch(/callbackStateDigest !==/);
    expect(OAUTH_STATE_DIGEST_LENGTH).toBe(64);
  });
});

describe("OAUTH_STATE_DIGEST_PATTERN", () => {
  it("matches exactly 64 lowercase hex characters", () => {
    expect(OAUTH_STATE_DIGEST_PATTERN.source).toBe("^[0-9a-f]{64}$");
    expect(OAUTH_STATE_DIGEST_PATTERN.test(DIGEST)).toBe(true);
    expect(OAUTH_STATE_DIGEST_PATTERN.test("A".repeat(64))).toBe(false);
    expect(OAUTH_STATE_DIGEST_PATTERN.test("a".repeat(63))).toBe(false);
    expect(OAUTH_STATE_DIGEST_PATTERN.test("g".repeat(64))).toBe(false);
  });
});

describe("parseOAuthPendingState", () => {
  it("parses a valid record with every field carried through unchanged", () => {
    const record = pendingRecord();
    const result = parseOAuthPendingState(record, types.isProxy);
    expect(result).toEqual({ ok: true, value: record });
  });

  it("refuses an absent detector and a non-function detector — a transparent Proxy must never be accepted for lack of detection", () => {
    // An absent detector must refuse, never default to a detector that
    // detects nothing: a Proxy around a valid record would otherwise run
    // its reflection traps and be accepted.
    expect(parseOAuthPendingState(pendingRecord(), undefined as never)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    for (const detector of [42, "no", null, true]) {
      expect(parseOAuthPendingState(pendingRecord(), detector as never)).toEqual({
        ok: false,
        reason: "invalid-pending",
      });
    }
  });

  it("refuses a missing key and an extra unknown key", () => {
    const { consumed, ...missing } = pendingRecord();
    expect(consumed).toBe(false);
    expect(parseOAuthPendingState(missing, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    expect(
      parseOAuthPendingState({ ...pendingRecord(), extra: "x" }, types.isProxy),
    ).toEqual({ ok: false, reason: "invalid-pending" });
  });

  it("refuses prototype-polluting own keys", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(
        parseOAuthPendingState(withPollutingKey({ ...pendingRecord() }, key), types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
    }
  });

  it("refuses an array, an array hole and an array-like shape", () => {
    expect(parseOAuthPendingState([pendingRecord()], types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    expect(parseOAuthPendingState(sparseArray(), types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    expect(parseOAuthPendingState({ length: 5 }, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
  });

  it("refuses an enormous string without running its validation", () => {
    expect(
      parseOAuthPendingState(
        { ...pendingRecord(), stateDigest: "a".repeat(10000) },
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: "invalid-pending" });
  });

  it("refuses a getter without ever running it, and a Proxy detected by the injected detector", () => {
    const getter = withThrowingGetter({ ...pendingRecord() }, "stateDigest");
    expect(parseOAuthPendingState(getter, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    expect(parseOAuthPendingState(throwingProxy(), types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    const detected = new Proxy({ ...pendingRecord() }, {});
    expect(parseOAuthPendingState(detected, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
  });

  it("refuses an invalid stateDigest (wrong length, wrong shape, wrong type)", () => {
    for (const stateDigest of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), 42, null]) {
      expect(
        parseOAuthPendingState({ ...pendingRecord(), stateDigest }, types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
    }
  });

  it("refuses an invalid organizationId (too long, wrong shape, wrong type)", () => {
    for (const organizationId of ["", "a".repeat(64), "ORG", "org_1", "org/1", 42, null]) {
      expect(
        parseOAuthPendingState({ ...pendingRecord(), organizationId }, types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
    }
  });

  it("refuses invalid or unparseable timestamps and a bad timezone offset", () => {
    for (const iso of ["", "not-a-date", "2026-02-31T12:00:00.000Z", "2026-11-26T25:00:00.000Z", 42, null]) {
      expect(
        parseOAuthPendingState({ ...pendingRecord(), issuedAtIso: iso }, types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
      expect(
        parseOAuthPendingState({ ...pendingRecord(), expiresAtIso: iso }, types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
    }
  });

  it("refuses a lifetime of zero, negative, or over the 10-minute maximum", () => {
    const zero = { ...pendingRecord(), expiresAtIso: ISSUED };
    expect(parseOAuthPendingState(zero, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    const backwards = { ...pendingRecord(), expiresAtIso: "2026-11-26T11:59:00.000Z" };
    expect(parseOAuthPendingState(backwards, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    const tooLong = {
      ...pendingRecord(),
      expiresAtIso: new Date(Date.parse(ISSUED) + OAUTH_PENDING_STATE_MAX_TTL_MS + 1).toISOString(),
    };
    expect(parseOAuthPendingState(tooLong, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-pending",
    });
    // A lifetime of exactly the 10-minute maximum is still accepted.
    const exact = parseOAuthPendingState(pendingRecord(), types.isProxy);
    expect(exact).toEqual({ ok: true, value: pendingRecord() });
  });

  it("refuses a non-boolean consumed flag", () => {
    for (const consumed of [0, 1, "false", null, undefined]) {
      expect(
        parseOAuthPendingState({ ...pendingRecord(), consumed }, types.isProxy),
      ).toEqual({ ok: false, reason: "invalid-pending" });
    }
  });
});

describe("decideOAuthCallback", () => {
  it("accepts a callback at issuedAtIso, inside the window, returning the organizationId", () => {
    for (const nowIso of [ISSUED, NOW, "2026-11-26T12:09:59.999Z"]) {
      const result = decideOAuthCallback(callbackInput({ nowIso }), types.isProxy);
      expect(result).toEqual({ outcome: "accepted", organizationId: "org-1" });
    }
  });

  it("refuses the boundary instant at expiresAtIso and any instant before issuedAtIso as expired", () => {
    for (const nowIso of [EXPIRES, "2026-11-26T13:00:00.000Z", "2026-11-26T11:59:59.999Z"]) {
      expect(decideOAuthCallback(callbackInput({ nowIso }), types.isProxy)).toEqual({
        outcome: "refused",
        reason: "expired",
      });
    }
  });

  it("compares full instants: a now below issuedAtIso in the same millisecond is expired, and a now inside the same millisecond after issuedAtIso is accepted", () => {
    // nowIso parses to the same millisecond as issuedAtIso but is earlier on
    // the full nine fractional digits: it must be refused, not accepted.
    expect(
      decideOAuthCallback(
        callbackInput({
          nowIso: "2026-11-26T12:00:00.001001Z",
          pending: {
            ...pendingRecord({ issuedAtIso: "2026-11-26T12:00:00.001999Z" }),
          },
        }),
        types.isProxy,
      ),
    ).toEqual({ outcome: "refused", reason: "expired" });
    // The mirror case: now is later than issuedAtIso within the same
    // millisecond and before expiresAtIso, so it is accepted.
    expect(
      decideOAuthCallback(
        callbackInput({
          nowIso: "2026-11-26T12:00:00.001999Z",
          pending: {
            ...pendingRecord({ issuedAtIso: "2026-11-26T12:00:00.001001Z" }),
          },
        }),
        types.isProxy,
      ),
    ).toEqual({ outcome: "accepted", organizationId: "org-1" });
  });

  it("compares full instants at the expiresAtIso boundary: a now just below expiresAtIso in the same millisecond is accepted, and one just past it is expired", () => {
    // The pending record sits exactly at the cap (issued and expiring in the
    // same fractional millisecond). now parses to the same millisecond as
    // expiresAtIso while being earlier on the fractional digits: Date.parse
    // alone would refuse it as expired, so this pins the full-instant
    // ordering at the upper boundary.
    const beforeExpires = callbackInput({
      nowIso: "2026-11-26T12:10:00.001001Z",
      pending: {
        ...pendingRecord({
          issuedAtIso: "2026-11-26T12:00:00.001999Z",
          expiresAtIso: "2026-11-26T12:10:00.001999Z",
        }),
      },
    });
    expect(decideOAuthCallback(beforeExpires, types.isProxy)).toEqual({
      outcome: "accepted",
      organizationId: "org-1",
    });
    // The mirror case: now is later than expiresAtIso within the same
    // millisecond, so it is outside the window and refused as expired.
    const afterExpires = callbackInput({
      nowIso: "2026-11-26T12:10:00.001999Z",
      pending: {
        ...pendingRecord({
          issuedAtIso: "2026-11-26T12:00:00.001999Z",
          expiresAtIso: "2026-11-26T12:10:00.001001Z",
        }),
      },
    });
    expect(decideOAuthCallback(afterExpires, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "expired",
    });
  });

  it("compares full instants for the lifetime cap: a lifetime over the TTL only below one millisecond is refused, and one that fits inside the cap is accepted", () => {
    // Date.parse sees exactly 10 minutes of lifetime, but the full instants
    // put expiresAtIso 0.998 ms past the cap, so this must be refused.
    expect(
      parseOAuthPendingState(
        pendingRecord({
          issuedAtIso: "2026-11-26T12:00:00.001001Z",
          expiresAtIso: "2026-11-26T12:10:00.001999Z",
        }),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: "invalid-pending" });
    // The truncated delta is exactly 10 minutes and expiresAtIso is after
    // issuedAtIso on the full instants, so this is inside the cap and valid.
    expect(
      parseOAuthPendingState(
        pendingRecord({
          issuedAtIso: "2026-11-26T12:00:00.001999Z",
          expiresAtIso: "2026-11-26T12:10:00.001001Z",
        }),
        types.isProxy,
      ),
    ).toEqual({
      ok: true,
      value: {
        stateDigest: DIGEST,
        organizationId: "org-1",
        issuedAtIso: "2026-11-26T12:00:00.001999Z",
        expiresAtIso: "2026-11-26T12:10:00.001001Z",
        consumed: false,
      },
    });
    // Millisecond truncation understates this lifetime; the full instants
    // still fit inside the cap, so it is accepted.
    expect(
      parseOAuthPendingState(
        pendingRecord({
          issuedAtIso: "2026-11-26T12:00:00.001001Z",
          expiresAtIso: "2026-11-26T12:10:00.000500Z",
        }),
        types.isProxy,
      ),
    ).toEqual({
      ok: true,
      value: {
        stateDigest: DIGEST,
        organizationId: "org-1",
        issuedAtIso: "2026-11-26T12:00:00.001001Z",
        expiresAtIso: "2026-11-26T12:10:00.000500Z",
        consumed: false,
      },
    });
  });

  it("refuses an absent detector and a non-function detector as invalid-input", () => {
    expect(decideOAuthCallback(callbackInput(), undefined as never)).toEqual({
      outcome: "refused",
      reason: "invalid-input",
    });
    for (const detector of [42, "no", null, true]) {
      expect(decideOAuthCallback(callbackInput(), detector as never)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
  });

  it("refuses an invalid nowIso, callbackStateDigest, providerError or non-boolean hasCode as invalid-input", () => {
    for (const nowIso of ["", "not-a-date", "2026-02-31T12:00:00.000Z", 42, null]) {
      expect(decideOAuthCallback(callbackInput({ nowIso }), types.isProxy)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
    for (const callbackStateDigest of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), 42, null]) {
      expect(decideOAuthCallback(callbackInput({ callbackStateDigest }), types.isProxy)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
    for (const providerError of [42, {}, [], undefined]) {
      expect(decideOAuthCallback(callbackInput({ providerError }), types.isProxy)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
    for (const hasCode of [0, 1, "true", null]) {
      expect(decideOAuthCallback(callbackInput({ hasCode }), types.isProxy)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
  });

  it("accepts providerError of empty string, false or null with hasCode true, and refuses undefined as invalid-input", () => {
    for (const providerError of ["", false, null]) {
      expect(decideOAuthCallback(callbackInput({ providerError }), types.isProxy)).toEqual({
        outcome: "accepted",
        organizationId: "org-1",
      });
    }
    // An own `providerError: undefined` key is refused, not treated as absent.
    const withUndefined = { ...callbackInput(), providerError: undefined };
    expect(Object.hasOwn(withUndefined, "providerError")).toBe(true);
    expect(decideOAuthCallback(withUndefined, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "invalid-input",
    });
  });

  it("refuses a replayed callback (consumed true) as already-consumed even with a matching digest", () => {
    const consumed = { ...callbackInput(), pending: pendingRecord({ consumed: true }) };
    expect(decideOAuthCallback(consumed, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "already-consumed",
    });
  });

  it("refuses a mismatched digest as state-mismatch without echoing either digest", () => {
    const result = decideOAuthCallback(
      callbackInput({ callbackStateDigest: WRONG_DIGEST }),
      types.isProxy,
    );
    expect(result).toEqual({ outcome: "refused", reason: "state-mismatch" });
    expect(JSON.stringify(result)).not.toContain(WRONG_DIGEST);
    expect(JSON.stringify(result)).not.toContain(DIGEST);
  });

  it("refuses a provider error, string or true, as provider-denied without echoing the text", () => {
    for (const providerError of ["backend exploded", true]) {
      const result = decideOAuthCallback(callbackInput({ providerError }), types.isProxy);
      expect(result).toEqual({ outcome: "refused", reason: "provider-denied" });
      if (typeof providerError === "string") {
        expect(JSON.stringify(result)).not.toContain(providerError);
      }
    }
  });

  it("refuses a missing authorization code (hasCode false) as missing-code", () => {
    expect(decideOAuthCallback(callbackInput({ hasCode: false }), types.isProxy)).toEqual({
      outcome: "refused",
      reason: "missing-code",
    });
  });

  it("applies the fixed order: invalid-pending beats already-consumed and expired", () => {
    const badPending = pendingRecord({ stateDigest: "b".repeat(63) });
    expect(
      decideOAuthCallback(
        callbackInput({ pending: badPending, nowIso: EXPIRES }),
        types.isProxy,
      ),
    ).toEqual({ outcome: "refused", reason: "invalid-pending" });
    expect(
      decideOAuthCallback(
        callbackInput({
          pending: pendingRecord({ consumed: true, stateDigest: "b".repeat(63) }),
        }),
        types.isProxy,
      ),
    ).toEqual({ outcome: "refused", reason: "invalid-pending" });
  });

  it("applies the fixed order: already-consumed beats expired and state-mismatch", () => {
    const consumed = callbackInput({
      pending: pendingRecord({ consumed: true }),
      callbackStateDigest: WRONG_DIGEST,
      nowIso: EXPIRES,
    });
    expect(decideOAuthCallback(consumed, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "already-consumed",
    });
  });

  it("applies the fixed order: expired beats state-mismatch", () => {
    const expired = callbackInput({ callbackStateDigest: WRONG_DIGEST, nowIso: EXPIRES });
    expect(decideOAuthCallback(expired, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "expired",
    });
  });

  it("applies the fixed order: state-mismatch beats provider-denied, which beats missing-code", () => {
    expect(
      decideOAuthCallback(
        callbackInput({ callbackStateDigest: WRONG_DIGEST, providerError: "boom" }),
        types.isProxy,
      ),
    ).toEqual({ outcome: "refused", reason: "state-mismatch" });
    expect(
      decideOAuthCallback(callbackInput({ providerError: "boom", hasCode: false }), types.isProxy),
    ).toEqual({ outcome: "refused", reason: "provider-denied" });
  });

  it("never echoes stateDigest, callbackStateDigest or providerError text in any refusal", () => {
    const results = [
      decideOAuthCallback(null, types.isProxy),
      decideOAuthCallback(callbackInput({ callbackStateDigest: WRONG_DIGEST }), types.isProxy),
      decideOAuthCallback(callbackInput({ providerError: "secret-provider-text" }), types.isProxy),
      decideOAuthCallback(callbackInput({ hasCode: false }), types.isProxy),
      decideOAuthCallback(callbackInput({ nowIso: EXPIRES }), types.isProxy),
      decideOAuthCallback(
        callbackInput({ pending: pendingRecord({ consumed: true }) }),
        types.isProxy,
      ),
    ];
    for (const result of results) {
      expect(result.outcome).toBe("refused");
      expect(JSON.stringify(result)).not.toContain(DIGEST);
      expect(JSON.stringify(result)).not.toContain(WRONG_DIGEST);
      expect(JSON.stringify(result)).not.toContain("secret-provider-text");
    }
  });

  it("refuses every hostile outer input shape as invalid-input", () => {
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      "input",
      [callbackInput()],
      sparseArray(),
      { ...callbackInput(), length: 5 },
      withThrowingGetter({ ...callbackInput() }, "nowIso"),
      throwingProxy(),
      withPollutingKey({ ...callbackInput() }, "__proto__"),
      withPollutingKey({ ...callbackInput() }, "constructor"),
      withPollutingKey({ ...callbackInput() }, "prototype"),
      { ...callbackInput(), extra: 1 },
      { pending: pendingRecord(), callbackStateDigest: DIGEST, providerError: null, hasCode: true },
      { ...callbackInput(), providerError: undefined },
    ];
    for (const input of hostile) {
      expect(decideOAuthCallback(input as never, types.isProxy)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
    // A missing outer `pending` key is invalid-pending, not invalid-input.
    const { pending, ...missingPending } = callbackInput();
    expect(pending).toBeDefined();
    expect(decideOAuthCallback(missingPending, types.isProxy)).toEqual({
      outcome: "refused",
      reason: "invalid-pending",
    });
  });

  it("refuses every hostile nested pending shape as invalid-pending", () => {
    const hostilePending: unknown[] = [
      null,
      undefined,
      42,
      "pending",
      [pendingRecord()],
      sparseArray(),
      { length: 5 },
      withThrowingGetter({ ...pendingRecord() }, "stateDigest"),
      throwingProxy(),
      withPollutingKey({ ...pendingRecord() }, "__proto__"),
      withPollutingKey({ ...pendingRecord() }, "constructor"),
      withPollutingKey({ ...pendingRecord() }, "prototype"),
      { ...pendingRecord(), extra: 1 },
      { ...pendingRecord(), consumed: undefined },
      { ...pendingRecord(), stateDigest: WRONG_DIGEST, consumed: undefined },
    ];
    for (const pending of hostilePending) {
      expect(
        decideOAuthCallback(callbackInput({ pending, nowIso: EXPIRES }) as never, types.isProxy),
      ).toEqual({ outcome: "refused", reason: "invalid-pending" });
    }
  });
});
