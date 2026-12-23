import { describe, expect, it, vi } from "vitest";
import {
  OWNER_ITEM_WITHDRAW_REASONS,
  canResolveOwnerItem,
  isWithdrawReason,
  resolveConfirmBody,
  resolveOwnerItemViaProxy,
  withdrawConfirmBody,
  type ProxySender,
  resolveOutcomeBanner,
  type BoardActionFailureCode,
} from "./board-actions";

const ok = (body: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: true, status: 200, body });
const failed = (status: number | null, error: string, body?: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: false, status, error, body });
const envelope = (result: object | null, code = "OK") => ({ operationId: "op", code, result });

describe("resolveOwnerItemViaProxy happy paths", () => {
  it("sends done through the resolveOwnerItem operation", async () => {
    const sendProxy = vi.fn<ProxySender>(() =>
      ok(envelope({ outcome: "resolved", revision: 3 })),
    );
    const result = await resolveOwnerItemViaProxy(" item-1 ", { action: "done" }, { sendProxy, timeoutMs: 500 });
    expect(result).toEqual({ ok: true, outcome: "resolved", revision: 3 });
    expect(sendProxy).toHaveBeenCalledWith({
      operationId: "resolveOwnerItem",
      params: { id: "item-1" },
      payload: { action: "done" },
      timeoutMs: 500,
    });
  });

  it("sends withdraw with its reason", async () => {
    const sendProxy = vi.fn<ProxySender>(() =>
      ok(envelope({ outcome: "resolved", revision: 4 })),
    );
    const result = await resolveOwnerItemViaProxy(
      "item-1",
      { action: "withdraw", reason: "duplicate" },
      { sendProxy },
    );
    expect(result).toEqual({ ok: true, outcome: "resolved", revision: 4 });
    expect(sendProxy.mock.calls[0]?.[0].payload).toEqual({ action: "withdraw", reason: "duplicate" });
  });

  it("reports an unchanged repeat", async () => {
    const sendProxy: ProxySender = () => ok(envelope({ outcome: "unchanged", revision: 5 }));
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toEqual({
      ok: true,
      outcome: "unchanged",
      revision: 5,
    });
  });
});

describe("resolveOwnerItemViaProxy refusals", () => {
  it("refuses empty itemId", async () => {
    const sendProxy = vi.fn<ProxySender>();
    for (const id of ["", "   "]) {
      expect(await resolveOwnerItemViaProxy(id, { action: "done" }, { sendProxy })).toEqual({
        ok: false,
        code: "refused",
        reason: "owner item id is required",
      });
    }
    expect(sendProxy).not.toHaveBeenCalled();
  });

  it("refuses invalid withdraw reason", async () => {
    const sendProxy = vi.fn<ProxySender>();
    const payload = { action: "withdraw", reason: "because" } as never;
    expect(await resolveOwnerItemViaProxy("item-1", payload, { sendProxy })).toEqual({
      ok: false,
      code: "refused",
      reason: "withdraw reason is required",
    });
    expect(sendProxy).not.toHaveBeenCalled();
  });

  it("maps missing web session", async () => {
    const sendProxy: ProxySender = () => failed(null, "no web session is stored in this tab");
    const result = await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy });
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("maps network throw", async () => {
    const sendProxy: ProxySender = () => Promise.reject(new Error("socket closed"));
    const result = await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy });
    expect(result).toMatchObject({ ok: false, code: "network" });
  });

  it("maps network failure without status", async () => {
    const sendProxy: ProxySender = () => failed(null, "fetch failed");
    const result = await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy });
    expect(result).toMatchObject({ ok: false, code: "network" });
  });

  it("maps timeout/abort", async () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    const timeout = Object.assign(new Error("x"), { name: "TimeoutError" });
    for (const error of [abort, timeout]) {
      const sendProxy: ProxySender = () => Promise.reject(error);
      expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toMatchObject({
        ok: false,
        code: "timeout",
      });
    }
    const aborted: ProxySender = () => failed(null, "This operation was aborted");
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy: aborted })).toMatchObject({
      ok: false,
      code: "timeout",
    });
  });

  it("maps invalid JSON", async () => {
    for (const body of [null, undefined]) {
      const sendProxy: ProxySender = () => ok(body);
      expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toMatchObject({
        ok: false,
        code: "malformed",
      });
    }
  });

  it("maps malformed envelope", async () => {
    const bodies: unknown[] = [
      "text",
      [],
      { operationId: "op", result: {} },
      envelope(null),
      envelope({ outcome: "resolved" }),
      envelope({ outcome: "resolved", revision: Number.NaN }),
      envelope({ outcome: "refused", revision: 1 }),
      envelope({ outcome: "resolved", revision: 1 }, "REFUSED"),
    ];
    for (const body of bodies) {
      const sendProxy: ProxySender = () => ok(body);
      expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toMatchObject({
        ok: false,
        code: "malformed",
      });
    }
  });

  it("maps a non-object proxy answer", async () => {
    const sendProxy = (() => Promise.resolve(null)) as unknown as ProxySender;
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "malformed",
    });
  });

  it("maps 403 forbidden", async () => {
    const sendProxy: ProxySender = () => failed(403, "forbidden", envelope({ reason: "scope missing" }, "FORBIDDEN"));
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toEqual({
      ok: false,
      code: "forbidden",
      reason: "scope missing",
    });
  });

  it("maps 404 not-found", async () => {
    const sendProxy: ProxySender = () => failed(404, "missing", envelope(null, "NOT_FOUND"));
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toEqual({
      ok: false,
      code: "not-found",
      reason: "missing",
    });
  });

  it("maps 422 refused", async () => {
    const sendProxy: ProxySender = () =>
      failed(422, "refused", envelope({ reason: "item is a merge item" }, "REFUSED"));
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toEqual({
      ok: false,
      code: "refused",
      reason: "item is a merge item",
    });
  });

  it("maps 429/503", async () => {
    const limited: ProxySender = () => failed(429, "slow down");
    const down: ProxySender = () => failed(503, "unavailable");
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy: limited })).toMatchObject({
      ok: false,
      code: "rate-limited",
    });
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy: down })).toMatchObject({
      ok: false,
      code: "unavailable",
    });
  });

  it("maps 501", async () => {
    const sendProxy: ProxySender = () => failed(501, "not implemented", envelope(null, "NOT_IMPLEMENTED"));
    expect(await resolveOwnerItemViaProxy("item-1", { action: "done" }, { sendProxy })).toMatchObject({
      ok: false,
      code: "not-implemented",
    });
  });
});

describe("canResolveOwnerItem", () => {
  it("allows secret, backup and other owner items", () => {
    for (const kind of ["secret", "backup", "other"]) {
      expect(canResolveOwnerItem({ origin: "owner-item", kind })).toBe(true);
    }
  });

  it("never allows merge, decision or question items", () => {
    expect(canResolveOwnerItem({ origin: "owner-item", kind: "merge" })).toBe(false);
    expect(canResolveOwnerItem({ origin: "owner-item", kind: "decision" })).toBe(false);
    expect(canResolveOwnerItem({ origin: "question", kind: "other" })).toBe(false);
    expect(canResolveOwnerItem({ origin: "question", kind: "question" })).toBe(false);
    expect(canResolveOwnerItem({ origin: "owner-item", kind: "unknown" })).toBe(false);
    expect(canResolveOwnerItem({ origin: "owner-item" })).toBe(false);
  });

  it("guards null, undefined and throwing getters", () => {
    expect(canResolveOwnerItem(null)).toBe(false);
    expect(canResolveOwnerItem(undefined)).toBe(false);
    const hostile = {
      get origin(): unknown {
        throw new Error("boom");
      },
      kind: "secret",
    };
    expect(canResolveOwnerItem(hostile)).toBe(false);
  });
});

describe("isWithdrawReason", () => {
  it("accepts only the three reasons", () => {
    for (const reason of OWNER_ITEM_WITHDRAW_REASONS) {
      expect(isWithdrawReason(reason)).toBe(true);
    }
    for (const value of ["", "other", null, undefined, 1, {}]) {
      expect(isWithdrawReason(value)).toBe(false);
    }
  });
});

describe("confirm bodies", () => {
  it("states what mark done does and does not do", () => {
    expect(resolveConfirmBody("secret", "rotate key")).toEqual({
      does: "records that you did secret: rotate key; the item leaves Waiting",
      doesNot: "does not merge, create a secret or take a backup",
      route: "live: POST /v1/owner-items/:id/resolution (operate scope, via web proxy)",
    });
    expect(resolveConfirmBody("other", null).does).toContain("owner item");
  });

  it("states what withdraw does and does not do", () => {
    expect(withdrawConfirmBody("backup", "nightly", "duplicate")).toEqual({
      does: "withdraws backup: nightly (duplicate); the item leaves Waiting",
      doesNot: "does not merge, create a secret, take a backup, or resolve the underlying need",
      route: "live: POST /v1/owner-items/:id/resolution (operate scope, via web proxy)",
    });
    expect(withdrawConfirmBody("other", null, "").does).toBe(
      "withdraws other: owner item; the item leaves Waiting",
    );
  });
});

describe("resolveOutcomeBanner", () => {
  const failure = (code: BoardActionFailureCode) =>
    resolveOutcomeBanner({ ok: false, code, reason: "example reason" });

  it("does not claim that an uncertain write was not recorded", () => {
    for (const code of ["timeout", "network", "unavailable", "malformed"] as const) {
      expect(failure(code)).toEqual({
        tone: "warn",
        text: `This may or may not have been recorded (${code}): example reason. Reload the page and check before you try again.`,
      });
    }
  });

  it("says a refused write was not recorded", () => {
    for (const code of ["refused", "forbidden", "not-found", "not-implemented", "rate-limited"] as const) {
      expect(failure(code)).toEqual({ tone: "danger", text: `Not recorded (${code}): example reason` });
    }
  });

  it("tells a recorded write from an unchanged one", () => {
    expect(resolveOutcomeBanner({ ok: true, outcome: "resolved", revision: 2 })).toEqual({
      tone: "ok",
      text: "Recorded; the item leaves Waiting.",
    });
    expect(resolveOutcomeBanner({ ok: true, outcome: "unchanged", revision: 2 })).toEqual({
      tone: "ok",
      text: "Already resolved; nothing was changed.",
    });
  });
});
