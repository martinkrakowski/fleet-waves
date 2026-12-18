import { describe, expect, it } from "vitest";
import {
  createApiToken,
  revokeApiToken,
  rotateApiToken,
  type TokenWriteSender,
} from "./token-actions";
import { validateCreateDraft } from "./tokens-view";

const onceShownBody = {
  code: "OK",
  result: {
    id: "tok-1",
    secret: "tstpreab",
    expiresAt: "2027-01-01T00:00:00.000Z",
  },
};

describe("token write actions", () => {
  it("create does not run until confirm and a missing session is refused", async () => {
    const draft = { scopes: ["read"], expiresInDays: 90 } as const;
    expect(validateCreateDraft(draft).ok).toBe(true);
    const calls: unknown[] = [];
    const send: TokenWriteSender = async (request) => {
      calls.push(request);
      return { ok: true, status: 200, body: onceShownBody };
    };

    const result = await createApiToken(draft, send);

    expect(calls).toEqual([
      {
        operationId: "createApiToken",
        params: {},
        payload: { scopes: ["read"], expiresInDays: 90 },
      },
    ]);
    expect(result).toEqual({
      ok: true,
      code: "ok",
      id: "tok-1",
      secret: "tstpreab",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });

    const missingSession = await createApiToken(draft, async () => ({
      ok: false,
      status: null,
      error: "no web session is stored in this tab",
    }));
    expect(missingSession).toEqual({
      ok: false,
      code: "unauthenticated",
      reason: "no web session is stored in this tab",
    });
  });

  it("rotate and revoke refuse a missing or unsafe id and send no request", async () => {
    let sends = 0;
    const send: TokenWriteSender = async () => {
      sends += 1;
      return { ok: true, status: 200, body: onceShownBody };
    };
    const throwingGetter = Object.defineProperty({}, "id", {
      enumerable: true,
      get() {
        throw new Error("hostile id");
      },
    });

    for (const id of ["", null, undefined, "..", "a/b", 7, throwingGetter]) {
      const rotated = await rotateApiToken(id, send);
      const revoked = await revokeApiToken(id, send);
      expect(rotated.ok).toBe(false);
      expect(rotated.code).toBe("refused");
      expect(revoked.ok).toBe(false);
      expect(revoked.code).toBe("refused");
    }
    expect(sends).toBe(0);
  });

  it("a non-OK proxy answer, a 403, a 404, a 501, and an unknown body are refused and never count as created", async () => {
    const forbidden = await createApiToken(
      { scopes: ["read"], expiresInDays: 90 },
      async () => ({
        ok: false,
        status: 403,
        error: "the session lacks the operate scope",
      }),
    );
    expect(forbidden).toEqual({
      ok: false,
      code: "forbidden",
      reason: "the session lacks the operate scope",
    });

    const notFound = await createApiToken(
      { scopes: ["read"], expiresInDays: 90 },
      async () => ({ ok: false, status: 404, error: "not found" }),
    );
    expect(notFound.code).toBe("not-found");

    const notImplemented = await createApiToken(
      { scopes: ["read"], expiresInDays: 90 },
      async () => ({ ok: false, status: 501, error: "not implemented" }),
    );
    expect(notImplemented.code).toBe("not-implemented");

    for (const body of [null, [], { code: "OK", result: {} }]) {
      const unknown = await createApiToken(
        { scopes: ["read"], expiresInDays: 90 },
        async () => ({ ok: true, status: 200, body }),
      );
      expect(unknown.ok).toBe(false);
      expect(unknown.code).toBe("malformed");
    }
  });

  it("a create answer without a bounded secret is refused", async () => {
    const invalidSecrets = [
      undefined,
      "x",
      "x".repeat(129),
      "tstprea\u0000b",
    ];
    for (const secret of invalidSecrets) {
      const result = await createApiToken(
        { scopes: ["read"], expiresInDays: 90 },
        async () => ({
          ok: true,
          status: 200,
          body: {
            code: "OK",
            result: {
              id: "tok-1",
              secret,
              expiresAt: "2027-01-01T00:00:00.000Z",
            },
          },
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe("malformed");
    }
  });
});
