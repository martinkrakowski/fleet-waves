/**
 * Hostile-input and lifecycle tests for `parseSubscription`,
 * `applySubscriptionEvent` and `newRunsAllowed` (FC14B). Structure only: no
 * amounts, no payment method, no provider customer id. Every test title
 * states what it asserts and its body proves it; every refusal is the typed
 * `invalid-input` (or `illegal-transition` for a table miss), never a throw
 * and never an echoed input value.
 */
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  applySubscriptionEvent,
  newRunsAllowed,
  parseSubscription,
  SUBSCRIPTION_EVENTS,
  SUBSCRIPTION_STATES,
  SUBSCRIPTION_TRANSITIONS,
  type Subscription,
  type SubscriptionState,
} from "../subscription.js";

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    organizationId: "org-a",
    planId: "plan-b",
    priceVersionId: "pv-1",
    state: "trialing",
    ...overrides,
  };
}

/**
 * The literal expected transition grid, written out independently inside
 * this test file — deliberately NOT derived from `SUBSCRIPTION_TRANSITIONS`,
 * so the grid test pins the table rather than echoing it.
 */
const EXPECTED_GRID: Record<string, Record<string, string | undefined>> = {
  trialing: {
    start: undefined,
    activate: "active",
    "mark-past-due": "past-due",
    suspend: "suspended",
    resume: undefined,
    cancel: "cancelled",
  },
  active: {
    start: undefined,
    activate: undefined,
    "mark-past-due": "past-due",
    suspend: "suspended",
    resume: undefined,
    cancel: "cancelled",
  },
  "past-due": {
    start: undefined,
    activate: undefined,
    "mark-past-due": undefined,
    suspend: "suspended",
    resume: "active",
    cancel: "cancelled",
  },
  suspended: {
    start: undefined,
    activate: undefined,
    "mark-past-due": undefined,
    suspend: undefined,
    resume: "active",
    cancel: "cancelled",
  },
  cancelled: {
    start: undefined,
    activate: undefined,
    "mark-past-due": undefined,
    suspend: undefined,
    resume: undefined,
    cancel: undefined,
  },
};

const ALL_EVENTS = ["start", "activate", "mark-past-due", "suspend", "resume", "cancel"] as const;

describe("parseSubscription", () => {
  it("parses a valid subscription and freezes the result", () => {
    const parsed = parseSubscription(subscription());
    expect(parsed).toEqual({
      ok: true,
      subscription: subscription(),
    });
    if (parsed.ok) {
      expect(Object.isFrozen(parsed.subscription)).toBe(true);
    }
  });

  it("refuses null and undefined without throwing", () => {
    expect(parseSubscription(null)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parseSubscription(undefined)).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("refuses wrong primitives and unknown state strings", () => {
    for (const hostile of [42, true, 10n, Symbol("s"), () => 1, "not-a-subscription"]) {
      expect(parseSubscription(hostile)).toEqual({ ok: false, reason: "invalid-input" });
    }
    expect(
      parseSubscription(subscription({ state: "paused" as never })),
    ).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("refuses arrays, sparse arrays with holes, and array-like objects", () => {
    const holed: unknown[] = new Array(4);
    holed[0] = "org-a";
    const arrayLike: Record<string, unknown> & { length: number } = {
      0: "org-a",
      1: "plan-b",
      2: "pv-1",
      3: "trialing",
      length: 4,
    };
    for (const hostile of [[], [1, 2, 3, 4], holed, arrayLike]) {
      expect(parseSubscription(hostile)).toEqual({ ok: false, reason: "invalid-input" });
    }
  });

  it("refuses getters without invoking them", () => {
    let invoked = false;
    const watched: Record<string, unknown> = {
      organizationId: "org-a",
      planId: "plan-b",
      priceVersionId: "pv-1",
      state: "trialing",
    };
    Object.defineProperty(watched, "state", {
      enumerable: true,
      get() {
        invoked = true;
        return "trialing";
      },
    });
    expect(parseSubscription(watched)).toEqual({ ok: false, reason: "invalid-input" });
    expect(invoked).toBe(false);
  });

  it("refuses Proxy inputs via types.isProxy and trapping Proxies", () => {
    expect(parseSubscription(new Proxy(subscription(), {}), types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    // A plain object stays valid even with the detector supplied.
    expect(parseSubscription(subscription(), types.isProxy).ok).toBe(true);
    let descriptorCalls = 0;
    const trapping = new Proxy(subscription(), {
      getOwnPropertyDescriptor() {
        descriptorCalls += 1;
        throw new Error("trap");
      },
    });
    expect(parseSubscription(trapping)).toEqual({ ok: false, reason: "invalid-input" });
    expect(descriptorCalls).toBeGreaterThanOrEqual(1);
  });

  it("refuses oversized ids and excess enumerable keys without reading excess values", () => {
    const longId = `${"a".repeat(63)}x`; // 64 characters, one over the bound
    for (const key of ["organizationId", "planId", "priceVersionId"] as const) {
      expect(parseSubscription(subscription({ [key]: longId }))).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
    let excessReads = 0;
    const withExcess: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(withExcess, "amountDue", {
      enumerable: true,
      get() {
        excessReads += 1;
        return 1;
      },
    });
    expect(parseSubscription(withExcess)).toEqual({ ok: false, reason: "invalid-input" });
    expect(excessReads).toBe(0);
  });

  it("refuses prototype-polluting keys, missing keys, and extra keys", () => {
    const polluted: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(polluted, "__proto__", { value: {}, enumerable: true });
    expect(parseSubscription(polluted)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parseSubscription({ ...subscription(), constructor: 1 })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription({ ...subscription(), prototype: 1 })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    // missing key
    const missing = { ...subscription() };
    delete (missing as { state?: unknown }).state;
    expect(parseSubscription(missing)).toEqual({ ok: false, reason: "invalid-input" });
    // extra domain keys that must never exist here
    expect(parseSubscription({ ...subscription(), amountDue: 100 })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription({ ...subscription(), paymentMethod: "card" })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription({ ...subscription(), providerCustomerId: "cus-1" })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses own symbol keys and non-enumerable keys", () => {
    const symbolKey = Symbol("hidden");
    const withSymbol: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(withSymbol, symbolKey, {
      value: 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(parseSubscription(withSymbol)).toEqual({ ok: false, reason: "invalid-input" });

    const hidden: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(hidden, "amountDue", {
      value: 100,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    expect(parseSubscription(hidden)).toEqual({ ok: false, reason: "invalid-input" });

    // Both also refuse through applySubscriptionEvent and newRunsAllowed.
    expect(applySubscriptionEvent(withSymbol, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(newRunsAllowed(hidden)).toBe(false);
  });

  it("refuses malformed organizationId, planId, or priceVersionId", () => {
    expect(parseSubscription(subscription({ organizationId: "Org_A" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription(subscription({ planId: "" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription(subscription({ priceVersionId: "-leading-dash" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parseSubscription(subscription({ organizationId: 7 as never }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });
});

describe("applySubscriptionEvent", () => {
  it("matches the literal 5x6 transition grid for every allowed and illegal state-event pair", () => {
    for (const state of SUBSCRIPTION_STATES) {
      for (const event of ALL_EVENTS) {
        const expected = EXPECTED_GRID[state][event];
        const result = applySubscriptionEvent(subscription({ state }), event);
        if (expected === undefined) {
          expect(result).toEqual({ ok: false, reason: "illegal-transition" });
        } else {
          expect(result.ok).toBe(true);
          if (result.ok) {
            expect(result.subscription.state).toBe(expected);
            expect(result.subscription).toEqual(subscription({ state: expected as SubscriptionState }));
          }
        }
      }
    }
  });

  it("deep-freezes SUBSCRIPTION_TRANSITIONS and every inner state row", () => {
    expect(Object.isFrozen(SUBSCRIPTION_TRANSITIONS)).toBe(true);
    for (const state of SUBSCRIPTION_STATES) {
      expect(Object.isFrozen(SUBSCRIPTION_TRANSITIONS[state])).toBe(true);
    }
  });

  it("freezes the state and event lists and ignores inherited transition keys", () => {
    expect(Object.isFrozen(SUBSCRIPTION_STATES)).toBe(true);
    expect(Object.isFrozen(SUBSCRIPTION_EVENTS)).toBe(true);
    expect(applySubscriptionEvent(subscription({ state: "active" }), "toString")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    Object.defineProperty(Object.prototype, "resume", {
      value: "active",
      configurable: true,
      enumerable: false,
      writable: true,
    });
    try {
      expect(applySubscriptionEvent(subscription({ state: "active" }), "resume")).toEqual({
        ok: false,
        reason: "illegal-transition",
      });
    } finally {
      delete (Object.prototype as Record<string, unknown>).resume;
    }
  });

  it("treats cancelled as terminal for every event", () => {
    for (const event of ALL_EVENTS) {
      expect(applySubscriptionEvent(subscription({ state: "cancelled" }), event)).toEqual({
        ok: false,
        reason: "illegal-transition",
      });
    }
  });

  it("never mutates the input subscription on allowed or refused transitions", () => {
    const input = subscription({ state: "trialing" });
    const before = { ...input };
    const allowed = applySubscriptionEvent(input, "activate");
    expect(allowed.ok).toBe(true);
    expect(input).toEqual(before);
    const refused = applySubscriptionEvent(input, "resume");
    expect(refused).toEqual({ ok: false, reason: "illegal-transition" });
    expect(input).toEqual(before);
    if (allowed.ok) {
      expect(Object.isFrozen(allowed.subscription)).toBe(true);
      expect(allowed.subscription).not.toBe(input);
    }
  });

  it("refuses null and undefined without throwing", () => {
    expect(applySubscriptionEvent(null, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(applySubscriptionEvent(undefined, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(applySubscriptionEvent(subscription(), null)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(applySubscriptionEvent(subscription(), undefined)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses wrong primitives and unknown state or event strings", () => {
    for (const event of [42, true, 10n, Symbol("e"), () => 1, "restart", "START", ""]) {
      expect(applySubscriptionEvent(subscription(), event)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
    for (const hostile of [42, "trialing-as-text", true]) {
      expect(applySubscriptionEvent(hostile, "activate")).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses arrays, sparse arrays with holes, and array-like objects", () => {
    const holed: unknown[] = new Array(4);
    holed[0] = "org-a";
    const arrayLike = { 0: "org-a", 1: "plan-b", 2: "pv-1", 3: "trialing", length: 4 };
    for (const hostile of [[], holed, arrayLike]) {
      expect(applySubscriptionEvent(hostile, "activate")).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses getters without invoking them", () => {
    let invoked = false;
    const watched: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(watched, "state", {
      enumerable: true,
      get() {
        invoked = true;
        return "active";
      },
    });
    expect(applySubscriptionEvent(watched, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(invoked).toBe(false);
  });

  it("refuses Proxy inputs via types.isProxy and trapping Proxies", () => {
    expect(
      applySubscriptionEvent(new Proxy(subscription(), {}), "activate", types.isProxy),
    ).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    const trapping = new Proxy(subscription(), {
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
    });
    expect(applySubscriptionEvent(trapping, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses oversized ids and excess enumerable keys without reading excess values", () => {
    const longId = `${"a".repeat(63)}x`;
    expect(
      applySubscriptionEvent(subscription({ organizationId: longId }), "activate"),
    ).toEqual({ ok: false, reason: "invalid-input" });
    let excessReads = 0;
    const withExcess: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(withExcess, "paymentMethod", {
      enumerable: true,
      get() {
        excessReads += 1;
        return "card";
      },
    });
    expect(applySubscriptionEvent(withExcess, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(excessReads).toBe(0);
  });

  it("refuses prototype-polluting keys, missing keys, and extra keys", () => {
    const polluted: Record<string, unknown> = { ...subscription() };
    Object.defineProperty(polluted, "__proto__", { value: {}, enumerable: true });
    expect(applySubscriptionEvent(polluted, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    const missing = { ...subscription() };
    delete (missing as { state?: unknown }).state;
    expect(applySubscriptionEvent(missing, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(applySubscriptionEvent({ ...subscription(), amountDue: 5 }, "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses malformed organizationId, planId, or priceVersionId", () => {
    expect(applySubscriptionEvent(subscription({ planId: "PLAN B" }), "activate")).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });
});

describe("newRunsAllowed", () => {
  it("reports newRunsAllowed true only for trialing and active and false for all other or hostile inputs", () => {
    expect(newRunsAllowed("trialing")).toBe(true);
    expect(newRunsAllowed("active")).toBe(true);
    expect(newRunsAllowed("past-due")).toBe(false);
    expect(newRunsAllowed("suspended")).toBe(false);
    expect(newRunsAllowed("cancelled")).toBe(false);
    expect(newRunsAllowed("paused")).toBe(false);
    expect(newRunsAllowed("")).toBe(false);
    for (const hostile of [
      null,
      undefined,
      42,
      true,
      10n,
      Symbol("s"),
      () => 1,
      [],
      [1],
      { state: "active" }, // missing keys
      subscription({ state: "cancelled" }),
      subscription({ state: "past-due" }),
      new Proxy(subscription(), {}),
    ]) {
      expect(newRunsAllowed(hostile, types.isProxy)).toBe(false);
    }
    expect(newRunsAllowed(subscription({ state: "trialing" }))).toBe(true);
    expect(newRunsAllowed(subscription({ state: "active" }))).toBe(true);
  });
});
