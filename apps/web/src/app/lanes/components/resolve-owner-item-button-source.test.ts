import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(import.meta.dirname, "resolve-owner-item-button.tsx"), "utf8");

describe("ResolveOwnerItemButton source wiring", () => {
  it("is a client component gated by canResolveOwnerItem", () => {
    expect(source.startsWith('"use client";')).toBe(true);
    expect(source).toContain("if (!canResolveOwnerItem(item))");
    expect(source).toContain("clear only via forge, plan or Questions");
  });

  it("confirms Mark done in an AlertBox with plain-text copy", () => {
    expect(source).toContain("resolveConfirmBody(kind, item.subject)");
    expect(source).toContain("open={dialog === \"done\"}");
    expect(source).toContain("{doneBody.does}");
    expect(source).toContain("{doneBody.doesNot}");
    expect(source).toContain("{doneBody.route}");
    expect(source).toContain("confirmDisabled={submitting}");
  });

  it("confirms Withdraw in an AlertBox with a reason Select", () => {
    expect(source).toContain("withdrawConfirmBody(kind, item.subject, withdrawReason)");
    expect(source).toContain("open={dialog === \"withdraw\"}");
    expect(source).toContain("{withdrawBody.does}");
    expect(source).toContain("{withdrawBody.doesNot}");
    expect(source).toContain("{withdrawBody.route}");
    expect(source).toContain("<Select");
    expect(source).toContain("OWNER_ITEM_WITHDRAW_REASONS.map");
    expect(source).toContain('<option value="">');
    expect(source).toContain("confirmDisabled={submitting || !isWithdrawReason(withdrawReason)}");
  });

  it("holds both dialogs open while a request is in flight", () => {
    expect(source.match(/busy=\{submitting\}/g)).toHaveLength(2);
  });

  it("never renders markdown or raw html", () => {
    expect(source).not.toContain("dangerouslySetInnerHTML");
    expect(source).not.toMatch(/console\./);
  });

  it("falls back to the proxy and reports the outcome in a Banner", () => {
    expect(source).toContain("onResolve ?? resolveOwnerItemViaProxy");
    expect(source).toContain("<Banner");
    expect(source).toContain("setBanner(resolveOutcomeBanner(result))");
  });

  it("calls onCompleted only on an ok result and cancels without a request", () => {
    expect(source).toContain("if (result.ok === true) {\n      onCompleted?.();");
    expect(source.match(/onCompleted\?\.\(\)/g)).toHaveLength(1);
    expect(source.match(/onCancel=\{close\}/g)).toHaveLength(2);
  });
});
