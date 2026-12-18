import { describe, expect, it } from "vitest";

import {
  DEFAULT_EXPIRY_DAYS,
  isSafeTokenId,
  parseCreateTokenBody,
  parseStoredTokenRecords,
  toListedToken,
  type ApiTokenRecord,
} from "./token-records.js";

const DIGEST = "a".repeat(64);

function record(overrides: Partial<ApiTokenRecord> = {}): ApiTokenRecord {
  return {
    tokenId: "tok_0123456789abcdef01234567",
    organizationId: "default",
    createdBy: "owner",
    scopes: ["read"],
    secretDigest: DIGEST,
    issuedAtIso: "2026-01-01T00:00:00.000Z",
    expiresAtIso: "2026-02-01T00:00:00.000Z",
    lastUsedAtIso: null,
    revokedAtIso: null,
    ...overrides,
  };
}

describe("parseCreateTokenBody", () => {
  it("accepts a body with selectable scopes and a bounded expiry", () => {
    const decision = parseCreateTokenBody({ scopes: ["read", "operate"], expiresInDays: 30 });
    expect(decision).toEqual({ ok: true, scopes: ["read", "operate"], expiresInDays: 30 });
  });

  it("defaults the expiry to ninety days when the field is absent", () => {
    const decision = parseCreateTokenBody({ scopes: ["read"] });
    expect(decision).toEqual({ ok: true, scopes: ["read"], expiresInDays: DEFAULT_EXPIRY_DAYS });
  });

  it("refuses the orchestrate scope, an empty scope set and a duplicate scope", () => {
    expect(parseCreateTokenBody({ scopes: ["read", "orchestrate"] })).toEqual({
      ok: false,
      reason: "orchestrate is not a selectable scope for this route",
    });
    expect(parseCreateTokenBody({ scopes: [] }).ok).toBe(false);
    expect(parseCreateTokenBody({ scopes: ["read", "read"] }).ok).toBe(false);
    expect(parseCreateTokenBody({ scopes: ["unknown"] }).ok).toBe(false);
    expect(parseCreateTokenBody({ scopes: ["read", "read", "tail", "hook", "verdict", "message", "operate"] }).ok).toBe(false);
  });

  it("refuses an expiry outside one through ninety days", () => {
    for (const expiresInDays of [0, 91, 1.5, Number.NaN, "30", null]) {
      expect(parseCreateTokenBody({ scopes: ["read"], expiresInDays }).ok, String(expiresInDays)).toBe(false);
    }
  });

  it("refuses a body that is not an object or that carries a field the route does not own", () => {
    expect(parseCreateTokenBody(null).ok).toBe(false);
    expect(parseCreateTokenBody(undefined).ok).toBe(false);
    expect(parseCreateTokenBody(["read"]).ok).toBe(false);
    expect(parseCreateTokenBody("read").ok).toBe(false);
    expect(parseCreateTokenBody({ scopes: ["read"], secret: "smuggled" }).ok).toBe(false);
  });
});

describe("parseStoredTokenRecords", () => {
  it("reads a stored set and keeps every field", () => {
    const decision = parseStoredTokenRecords({ schemaVersion: 1, tokens: [record()] });
    expect(decision.ok).toBe(true);
    expect(decision.ok ? decision.records : []).toHaveLength(1);
  });

  it("reads an absent schema version as one", () => {
    const decision = parseStoredTokenRecords({ tokens: [] });
    expect(decision).toEqual({ ok: true, records: [] });
  });

  it("refuses an unknown schema version, a malformed record and an oversized set", () => {
    expect(parseStoredTokenRecords({ schemaVersion: 2, tokens: [] }).ok).toBe(false);
    expect(parseStoredTokenRecords({ schemaVersion: 1, tokens: [record({ tokenId: "not safe" })] }).ok).toBe(false);
    expect(parseStoredTokenRecords({ schemaVersion: 1, tokens: [record({ secretDigest: "short" })] }).ok).toBe(false);
    expect(parseStoredTokenRecords({ schemaVersion: 1, tokens: [record({ scopes: [] })] }).ok).toBe(false);
    expect(parseStoredTokenRecords({ schemaVersion: 1, tokens: [record({ scopes: ["read", "read"] })] }).ok).toBe(false);
    const many = Array.from({ length: 65 }, () => record());
    expect(parseStoredTokenRecords({ schemaVersion: 1, tokens: many }).ok).toBe(false);
  });

  it("refuses a set that is not an object or holds no token list", () => {
    expect(parseStoredTokenRecords(null).ok).toBe(false);
    expect(parseStoredTokenRecords([]).ok).toBe(false);
    expect(parseStoredTokenRecords({ schemaVersion: 1 }).ok).toBe(false);
  });
});

describe("toListedToken", () => {
  it("never carries a secret or a digest", () => {
    const listed = toListedToken(record());
    expect(Object.keys(listed).sort()).toEqual([
      "createdBy",
      "expiresAt",
      "id",
      "lastUsedAt",
      "orgId",
      "revokedAt",
      "scopes",
    ]);
    expect(JSON.stringify(listed)).not.toContain(DIGEST);
  });
});

describe("isSafeTokenId", () => {
  it("accepts a token id and refuses a path segment it cannot carry", () => {
    expect(isSafeTokenId("tok_0123456789abcdef01234567")).toBe(true);
    expect(isSafeTokenId("")).toBe(false);
    expect(isSafeTokenId("..")).toBe(false);
    expect(isSafeTokenId("a/b")).toBe(false);
    expect(isSafeTokenId(null)).toBe(false);
    expect(isSafeTokenId(17)).toBe(false);
  });
});
