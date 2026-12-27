import { describe, expect, it } from "vitest";
import {
  buildCreatePayload,
  createConfirmCopy,
  parseOnceShown,
  parseRevoked,
  parseTokenListEnvelope,
  refuseTokenQuery,
  revokeConfirmCopy,
  rotateConfirmCopy,
  tokenTargetCopy,
  validateCreateDraft,
  type TokenListItem,
} from "./tokens-view";

const validListItem = {
  id: "tok-1",
  orgId: "org-1",
  createdBy: "owner-1",
  expiresAt: "2027-01-01T00:00:00.000Z",
  scopes: ["read", "operate"],
  lastUsedAt: null,
  revokedAt: null,
};

const activeToken: TokenListItem = {
  ...validListItem,
  scopes: ["read", "operate"],
};

const revokedToken: TokenListItem = {
  ...activeToken,
  revokedAt: "2027-01-01T00:00:00.000Z",
};

describe("token view boundary", () => {
  it("a well-formed token list keeps ids, scopes and timestamps and drops nothing secret", () => {
    const parsed = parseTokenListEnvelope({
      operationId: "op-1",
      code: "OK",
      result: {
        tokens: [
          {
            ...validListItem,
            unknownExtraKey: "ignored",
          },
        ],
      },
    });

    expect(parsed).toEqual({
      outcome: "ok",
      tokens: [
        {
          id: "tok-1",
          orgId: "org-1",
          createdBy: "owner-1",
          expiresAt: "2027-01-01T00:00:00.000Z",
          scopes: ["read", "operate"],
          lastUsedAt: null,
          revokedAt: null,
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain("secret");
    expect(JSON.stringify(parsed)).not.toContain("hash");
  });

  it("null, undefined, a wrong primitive, array holes, a hostile getter, a Proxy, a lying length, a prototype-polluting key, and an oversized list are refused", () => {
    const throwingGetter = Object.defineProperty({}, "code", {
      enumerable: true,
      get() {
        throw new Error("hostile getter");
      },
    });
    const hostileProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("hostile proxy");
        },
      },
    );
    const hole = new Array<unknown>(1);
    const lyingLength = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor(target, key) {
        if (key === "length") {
          return {
            value: 65,
            enumerable: false,
            configurable: false,
            writable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const polluted = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(polluted, "__proto__", {
      value: true,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const oversized = {
      code: "OK",
      result: {
        tokens: Array.from({ length: 65 }, () => validListItem),
      },
    };

    const hostileInputs: readonly unknown[] = [
      null,
      undefined,
      7,
      "wrong",
      true,
      hole,
      throwingGetter,
      hostileProxy,
      lyingLength,
      polluted,
      oversized,
    ];

    for (const input of hostileInputs) {
      expect(parseTokenListEnvelope(input).outcome).toBe("refused");
      expect(refuseTokenQuery(input)).toBe(true);
    }
    expect(refuseTokenQuery({})).toBe(false);
  });

  it("a list item that carries a secret or a hash is refused", () => {
    for (const ownKey of ["secret", "hash"]) {
      const item = { ...validListItem, [ownKey]: "tstpreab" };
      const parsed = parseTokenListEnvelope({
        code: "OK",
        result: { tokens: [item] },
      });
      expect(parsed).toEqual({ outcome: "refused", reason: "secret-in-list" });
    }
  });

  it("orchestrate is not a selectable scope and an empty scope set is refused", () => {
    expect(validateCreateDraft({ scopes: ["read", "orchestrate"], expiresInDays: 90 })).toEqual({
      ok: false,
      reason: "orchestrate is not a selectable scope",
    });
    expect(
      buildCreatePayload({ scopes: ["read", "orchestrate"], expiresInDays: 90 }),
    ).toBeNull();
    expect(validateCreateDraft({ scopes: [], expiresInDays: 90 })).toEqual({
      ok: false,
      reason: "at least one scope is required",
    });
    expect(buildCreatePayload({ scopes: [], expiresInDays: 90 })).toBeNull();

    const listed = parseTokenListEnvelope({
      code: "OK",
      result: {
        tokens: [{ ...validListItem, scopes: ["orchestrate"] }],
      },
    });
    expect(listed).toEqual({
      outcome: "ok",
      tokens: [{ ...validListItem, scopes: ["orchestrate"] }],
    });
  });

  it("expiry defaults to 90 days and a value outside 1..90 is refused", () => {
    expect(validateCreateDraft({ scopes: ["read"] })).toEqual({
      ok: true,
      scopes: ["read"],
      expiresInDays: 90,
    });
    expect(buildCreatePayload({ scopes: ["read"] })).toEqual({
      scopes: ["read"],
      expiresInDays: 90,
    });

    for (const expiresInDays of [0, 91, 1.5, Number.NaN, "90"]) {
      expect(validateCreateDraft({ scopes: ["read"], expiresInDays }).ok).toBe(false);
    }
    const throwingExpiry = Object.defineProperty({ scopes: ["read"] }, "expiresInDays", {
      enumerable: true,
      get() {
        throw new Error("hostile expiry");
      },
    });
    expect(validateCreateDraft(throwingExpiry).ok).toBe(false);
  });

  it("create, rotate and revoke confirm copy states what the action does, what it does not do, and the live route", () => {
    const copies = [createConfirmCopy(), rotateConfirmCopy(), revokeConfirmCopy()];
    for (const copy of copies) {
      expect(copy.does.length).toBeGreaterThan(0);
      expect(copy.doesNot.length).toBeGreaterThan(0);
      expect(copy.route.length).toBeGreaterThan(0);
      expect(copy.route).toContain("operate");
      expect(copy.route).toContain("web write proxy");
      expect(copy.route).toContain("missing route performs nothing");
      expect(`${copy.does} ${copy.doesNot}`).not.toBe("Are you sure?");
    }
    expect(copies[0]?.route).toContain("POST /v1/tokens");
    expect(copies[1]?.route).toContain("POST /v1/tokens/:id/rotate");
    expect(copies[2]?.route).toContain("POST /v1/tokens/:id/revoke");
  });

  it("once-shown and revoked answers are decoded only from an OK envelope", () => {
    expect(
      parseOnceShown({
        code: "OK",
        result: {
          id: "tok-1",
          secret: "tstpreab",
          expiresAt: "2027-01-01T00:00:00.000Z",
        },
      }),
    ).toEqual({
      outcome: "ok",
      id: "tok-1",
      secret: "tstpreab",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect(
      parseRevoked({
        code: "OK",
        result: { id: "tok-1", revokedAt: "2027-01-01T00:00:00.000Z" },
      }),
    ).toEqual({
      outcome: "ok",
      id: "tok-1",
      revokedAt: "2027-01-01T00:00:00.000Z",
    });
  });
});

describe("token target copy", () => {
  it("describes no target for a missing or unknown id", () => {
    expect(tokenTargetCopy([], null)).toEqual({
      found: false,
      line: "no active token is selected",
    });
    expect(tokenTargetCopy([activeToken], null)).toEqual({
      found: false,
      line: "no active token is selected",
    });
    expect(tokenTargetCopy([activeToken], "tok-unknown")).toEqual({
      found: false,
      line: "no active token is selected",
    });
  });

  it("describes no target for a revoked token", () => {
    expect(tokenTargetCopy([revokedToken], "tok-1")).toEqual({
      found: false,
      line: "no active token is selected",
    });
    expect(tokenTargetCopy([activeToken, revokedToken], "tok-1")).toEqual({
      found: true,
      line: "token tok-1 · scopes read, operate · expires 2027-01-01T00:00:00.000Z",
    });
  });

  it("describes the selected token by id, scopes and expiry", () => {
    expect(tokenTargetCopy([activeToken], "tok-1")).toEqual({
      found: true,
      line: "token tok-1 · scopes read, operate · expires 2027-01-01T00:00:00.000Z",
    });
  });
});
