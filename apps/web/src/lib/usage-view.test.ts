import { describe, expect, it } from "vitest";
import {
  billingOf,
  fanOutCostLine,
  modelChipText,
  money,
  seatChipText,
  sumUsage,
  usageChip,
  usageSumText,
  FAN_OUT_MAX_N,
  FAN_OUT_MIN_N,
  MAX_USAGE_ITEMS,
  type FanOutUsageBudget,
  type UsageInput,
} from "./usage-view";
import type { RecordedRunner, RecordedUsage } from "./attempt-wire";

const OPENCODE: RecordedRunner = {
  kind: "opencode",
  agent: "lane-glm",
  model: "model-a",
  variant: "low",
};

const AGY: RecordedRunner = {
  kind: "agy",
  agent: null,
  model: "model-b",
  variant: null,
};

function usage(overrides: Partial<RecordedUsage> = {}): RecordedUsage {
  return {
    source: "opencode-db",
    readAtIso: "2026-10-24T10:05:00Z",
    steps: 40,
    wallSeconds: 1500,
    tokensInput: 1000,
    tokensOutput: 500,
    costUsd: 0.12,
    model: "model-b",
    reason: null,
    ...overrides,
  };
}

const input = (
  runner: RecordedRunner | null,
  u: RecordedUsage | null,
): UsageInput => ({ runner, usage: u });

describe("billingOf", () => {
  it("maps opencode to metered, agy to plan and anything else to unknown", () => {
    expect(billingOf(OPENCODE)).toBe("metered");
    expect(billingOf(AGY)).toBe("plan");
    expect(
      billingOf({ kind: "later-kind", agent: null, model: null, variant: null }),
    ).toBe("unknown");
    expect(billingOf(null)).toBe("unknown");
  });
});

describe("seatChipText", () => {
  it("renders kind, agent and variant when recorded", () => {
    expect(seatChipText(OPENCODE)).toBe("opencode · lane-glm · low");
    expect(seatChipText(AGY)).toBe("agy");
  });

  it("omits the missing agent or variant", () => {
    expect(
      seatChipText({
        kind: "opencode",
        agent: "lane",
        model: null,
        variant: null,
      }),
    ).toBe("opencode · lane");
    expect(
      seatChipText({
        kind: "opencode",
        agent: null,
        model: null,
        variant: "low",
      }),
    ).toBe("opencode · low");
  });

  it("reports a seat that is not recorded", () => {
    expect(seatChipText(null)).toBe("seat not recorded");
  });
});

describe("modelChipText", () => {
  it("takes the runner model first, then the usage model", () => {
    expect(modelChipText(input(OPENCODE, usage()))).toBe("model-a");
    expect(
      modelChipText(
        input(
          { kind: "opencode", agent: null, model: null, variant: null },
          usage(),
        ),
      ),
    ).toBe("model-b");
    expect(modelChipText(input(null, usage()))).toBe("model-b");
  });

  it("falls back to model not recorded", () => {
    expect(modelChipText(input(null, null))).toBe("model not recorded");
    expect(modelChipText(input(null, usage({ model: null })))).toBe(
      "model not recorded",
    );
    expect(
      modelChipText(
        input(
          { kind: "opencode", agent: null, model: null, variant: null },
          null,
        ),
      ),
    ).toBe("model not recorded");
  });
});

describe("usageChip", () => {
  it("says not measured without a usage or when the source is unavailable", () => {
    expect(usageChip(input(OPENCODE, null))).toEqual({
      text: "not measured",
      title: "usage source: not recorded",
      estimate: false,
    });
    expect(
      usageChip(
        input(
          OPENCODE,
          usage({
            source: "unavailable",
            steps: null,
            wallSeconds: null,
            tokensInput: null,
            tokensOutput: null,
            costUsd: null,
          }),
        ),
      ),
    ).toEqual({
      text: "not measured",
      title: "usage source: unavailable",
      estimate: false,
    });
  });

  it("labels an unreadable opencode-db cost", () => {
    expect(usageChip(input(OPENCODE, usage({ costUsd: null })))).toEqual({
      text: "cost unreadable (not 0)",
      title: "usage source: opencode-db",
      estimate: false,
    });
  });

  it("renders a metered dollar figure and keeps $0.00", () => {
    expect(usageChip(input(OPENCODE, usage({ costUsd: 0.12 })))).toEqual({
      text: "$0.12",
      title: "usage source: opencode-db",
      estimate: false,
    });
    expect(usageChip(input(OPENCODE, usage({ costUsd: 0 })))).toEqual({
      text: "$0.00",
      title: "usage source: opencode-db",
      estimate: false,
    });
  });

  it("labels a plan-billed agy figure as an estimate", () => {
    expect(usageChip(input(AGY, usage()))).toEqual({
      text: "est. $0.12 · plan",
      title:
        "usage source: opencode-db · plan-billed seat: an estimate, not spend",
      estimate: true,
    });
  });

  it("labels an unknown billing", () => {
    expect(usageChip(input(null, usage()))).toEqual({
      text: "$0.12 · billing not recorded",
      title: "usage source: opencode-db",
      estimate: false,
    });
  });
});

describe("sumUsage", () => {
  it("keeps metered, estimated and unknown figures apart and never counts unmeasured as zero", () => {
    const sum = sumUsage([
      input(OPENCODE, usage({ costUsd: 0.1 })),
      input(OPENCODE, usage({ costUsd: 0 })),
      input(AGY, usage({ costUsd: 0.3 })),
      input(
        OPENCODE,
        usage({
          source: "unavailable",
          steps: null,
          wallSeconds: null,
          tokensInput: null,
          tokensOutput: null,
          costUsd: null,
        }),
      ),
      input(OPENCODE, null),
    ]);

    expect(sum.attempts).toBe(5);
    expect(sum.measured).toBe(3);
    expect(sum.notMeasured).toBe(2);
    expect(sum.meteredCount).toBe(2);
    expect(sum.estimateCount).toBe(1);
    expect(sum.unknownBillingCount).toBe(0);
    expect(sum.meteredUsd).toBeCloseTo(0.1);
    expect(sum.estimateUsd).toBeCloseTo(0.3);
    expect(sum.unknownBillingUsd).toBe(0);
  });
});

describe("usageSumText", () => {
  const emptySum = {
    attempts: 0,
    measured: 0,
    notMeasured: 0,
    meteredCount: 0,
    estimateCount: 0,
    unknownBillingCount: 0,
    meteredUsd: 0,
    estimateUsd: 0,
    unknownBillingUsd: 0,
  };

  it("handles no recorded attempts", () => {
    expect(usageSumText(emptySum)).toBe("no attempts recorded");
  });

  it("handles all-unmeasured lists with singular and plural", () => {
    expect(usageSumText({ ...emptySum, attempts: 3, notMeasured: 3 })).toBe(
      "not measured on any of 3 attempts",
    );
    expect(usageSumText({ ...emptySum, attempts: 1, notMeasured: 1 })).toBe(
      "not measured on any of 1 attempt",
    );
  });

  it("joins the present parts in order", () => {
    expect(
      usageSumText({
        attempts: 5,
        measured: 3,
        notMeasured: 2,
        meteredCount: 1,
        estimateCount: 1,
        unknownBillingCount: 1,
        meteredUsd: 0.1,
        estimateUsd: 0.3,
        unknownBillingUsd: 0.2,
      }),
    ).toBe(
      "$0.10 metered · est. $0.30 plan, not spend · $0.20 billing not recorded · over 3 of 5 attempts · 2 not measured",
    );
  });

  it("omits the absent dollar parts", () => {
    expect(
      usageSumText({
        attempts: 2,
        measured: 1,
        notMeasured: 1,
        meteredCount: 1,
        estimateCount: 0,
        unknownBillingCount: 0,
        meteredUsd: 0.12,
        estimateUsd: 0,
        unknownBillingUsd: 0,
      }),
    ).toBe("$0.12 metered · over 1 of 2 attempts · 1 not measured");

    expect(
      usageSumText({
        attempts: 1,
        measured: 1,
        notMeasured: 0,
        meteredCount: 0,
        estimateCount: 1,
        unknownBillingCount: 0,
        meteredUsd: 0,
        estimateUsd: 0.3,
        unknownBillingUsd: 0,
      }),
    ).toBe("est. $0.30 plan, not spend · over 1 of 1 attempts");

    expect(
      usageSumText({
        attempts: 1,
        measured: 1,
        notMeasured: 0,
        meteredCount: 0,
        estimateCount: 0,
        unknownBillingCount: 1,
        meteredUsd: 0,
        estimateUsd: 0,
        unknownBillingUsd: 0.2,
      }),
    ).toBe("$0.20 billing not recorded · over 1 of 1 attempts");
  });

  it("names a measured $0.00 metered bucket and a measured $0.00 plan bucket", () => {
    expect(
      usageSumText({
        attempts: 1,
        measured: 1,
        notMeasured: 0,
        meteredCount: 1,
        estimateCount: 0,
        unknownBillingCount: 0,
        meteredUsd: 0,
        estimateUsd: 0,
        unknownBillingUsd: 0,
      }),
    ).toBe("$0.00 metered · over 1 of 1 attempts");

    expect(
      usageSumText({
        attempts: 1,
        measured: 1,
        notMeasured: 0,
        meteredCount: 0,
        estimateCount: 1,
        unknownBillingCount: 0,
        meteredUsd: 0,
        estimateUsd: 0,
        unknownBillingUsd: 0,
      }),
    ).toBe("est. $0.00 plan, not spend · over 1 of 1 attempts");
  });

  it("joins a measured $0.00 metered bucket with a plan estimate", () => {
    expect(
      usageSumText({
        attempts: 2,
        measured: 2,
        notMeasured: 0,
        meteredCount: 1,
        estimateCount: 1,
        unknownBillingCount: 0,
        meteredUsd: 0,
        estimateUsd: 0.3,
        unknownBillingUsd: 0,
      }),
    ).toBe(
      "$0.00 metered · est. $0.30 plan, not spend · over 2 of 2 attempts",
    );
  });

  it("sums a measured $0.00 into the matching bucket with its count", () => {
    const sum = sumUsage([
      input(OPENCODE, usage({ costUsd: 0 })),
      input(OPENCODE, usage({ costUsd: 0.12 })),
      input(AGY, usage({ costUsd: 0 })),
      input(null, usage({ costUsd: 0 })),
    ]);

    expect(sum.attempts).toBe(4);
    expect(sum.measured).toBe(4);
    expect(sum.notMeasured).toBe(0);
    expect(sum.meteredCount).toBe(2);
    expect(sum.estimateCount).toBe(1);
    expect(sum.unknownBillingCount).toBe(1);
    expect(sum.meteredUsd).toBeCloseTo(0.12);
    expect(sum.estimateUsd).toBe(0);
    expect(sum.unknownBillingUsd).toBe(0);
  });
});

describe("money", () => {
  it("formats to two decimals with a dollar sign", () => {
    expect(money(0.12)).toBe("$0.12");
    expect(money(0)).toBe("$0.00");
    expect(money(1.5)).toBe("$1.50");
  });
});

describe("fan-out cost line", () => {
  /** A budget built from arbitrary fields, so a hostile value can be passed. */
  const raw = (fields: Record<string, unknown>): FanOutUsageBudget =>
    fields as unknown as FanOutUsageBudget;

  const zeroed = {
    attempts: 0,
    measured: 0,
    notMeasured: 0,
    meteredCount: 0,
    estimateCount: 0,
    unknownBillingCount: 0,
    meteredUsd: 0,
    estimateUsd: 0,
    unknownBillingUsd: 0,
  };

  it("renders the best-of-n cost line with multiplier, cap and measured sum", () => {
    const sum = sumUsage([
      input(OPENCODE, usage({ costUsd: 0.1 })),
      input(OPENCODE, usage({ costUsd: 0.1 })),
    ]);
    const budget: FanOutUsageBudget = {
      fanOut: "best-of-n",
      fanOutN: FAN_OUT_MAX_N,
      fanOutBudgetUsd: 1.5,
    };

    expect(fanOutCostLine(budget)).toBe("3 first passes, cap $1.50");
    expect(usageSumText(sum, budget)).toBe(
      "3 first passes, cap $1.50 · $0.20 metered · over 2 of 2 attempts",
    );
  });

  it("leaves usageSumText unchanged when fanOut is absent, off, or invalid", () => {
    const sum = sumUsage([input(OPENCODE, usage({ costUsd: 0.12 }))]);
    const base = usageSumText(sum);
    expect(base).toBe("$0.12 metered · over 1 of 1 attempts");

    expect(usageSumText(sum)).toBe(base);
    expect(usageSumText(sum, undefined)).toBe(base);
    expect(usageSumText(sum, null)).toBe(base);
    expect(usageSumText(sum, { fanOut: "off" })).toBe(base);
    expect(
      usageSumText(sum, { fanOut: "off", fanOutN: 2, fanOutBudgetUsd: 1 }),
    ).toBe(base);
    expect(fanOutCostLine(null)).toBeNull();
    expect(fanOutCostLine(undefined)).toBeNull();
    expect(fanOutCostLine({ fanOut: "off" })).toBeNull();
    expect(fanOutCostLine(raw({ fanOut: "best-of-n" }))).toBeNull();
    expect(fanOutCostLine(raw({ fanOut: "something-else" }))).toBeNull();

    for (const n of [
      0,
      1,
      FAN_OUT_MIN_N - 1,
      FAN_OUT_MAX_N + 1,
      2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2",
      null,
      undefined,
    ]) {
      const budget = raw({
        fanOut: "best-of-n",
        fanOutN: n,
        fanOutBudgetUsd: 1,
      });
      expect(fanOutCostLine(budget)).toBeNull();
      expect(usageSumText(sum, budget)).toBe(base);
    }

    for (const budgetUsd of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "1",
      null,
      undefined,
    ]) {
      const budget = raw({
        fanOut: "best-of-n",
        fanOutN: FAN_OUT_MIN_N,
        fanOutBudgetUsd: budgetUsd,
      });
      expect(fanOutCostLine(budget)).toBeNull();
      expect(usageSumText(sum, budget)).toBe(base);
    }
  });

  it("keeps free-seat $0.00 measured and unmeasured attempts as not measured under fan-out", () => {
    const sum = sumUsage([
      input(OPENCODE, usage({ costUsd: 0 })),
      input(OPENCODE, null),
    ]);
    expect(sum.measured).toBe(1);
    expect(sum.notMeasured).toBe(1);
    expect(sum.meteredUsd).toBe(0);

    const budget: FanOutUsageBudget = {
      fanOut: "best-of-n",
      fanOutN: FAN_OUT_MIN_N,
      fanOutBudgetUsd: 0.5,
    };
    expect(usageSumText(sum, budget)).toBe(
      "2 first passes, cap $0.50 · $0.00 metered · over 1 of 2 attempts · 1 not measured",
    );

    const unmeasured = sumUsage([input(OPENCODE, null)]);
    expect(unmeasured.measured).toBe(0);
    expect(unmeasured.notMeasured).toBe(1);
    expect(usageSumText(unmeasured, budget)).toBe(
      "2 first passes, cap $0.50 · not measured on any of 1 attempt",
    );
  });

  it("ignores inherited usage measurements when totaling metered spend", () => {
    const bothInherited = Object.create({
      source: "opencode-db",
      costUsd: 40,
    }) as RecordedUsage;
    const inheritedSource = Object.assign(
      Object.create({ source: "opencode-db" }),
      { costUsd: 40 },
    ) as RecordedUsage;
    const inheritedCost = Object.assign(
      Object.create({ costUsd: 40 }),
      { source: "opencode-db" },
    ) as RecordedUsage;

    const sum = sumUsage([
      input(OPENCODE, bothInherited),
      input(OPENCODE, inheritedSource),
      input(OPENCODE, inheritedCost),
    ]);
    expect(sum.measured).toBe(0);
    expect(sum.notMeasured).toBe(3);
    expect(sum.meteredUsd).toBe(0);
    expect(
      usageSumText(sum, {
        fanOut: "best-of-n",
        fanOutN: FAN_OUT_MIN_N,
        fanOutBudgetUsd: 1,
      }),
    ).toBe(
      "2 first passes, cap $1.00 · not measured on any of 3 attempts",
    );
  });

  it("keeps the total finite: a cost that would overflow it counts as not measured", () => {
    const sum = sumUsage([
      input(OPENCODE, usage({ costUsd: Number.MAX_VALUE })),
      input(OPENCODE, usage({ costUsd: Number.MAX_VALUE })),
    ]);
    expect(sum.attempts).toBe(2);
    expect(sum.measured).toBe(1);
    expect(sum.notMeasured).toBe(1);
    expect(Number.isFinite(sum.meteredUsd + sum.estimateUsd + sum.unknownBillingUsd)).toBe(true);
  });

  it("handles malformed, holey, getter-throwing, and oversized inputs without throwing", () => {
    // A hole is one attempt that was never measured.
    const holey: UsageInput[] = [];
    holey.length = 2;
    const holeySum = sumUsage(holey);
    expect(holeySum.attempts).toBe(2);
    expect(holeySum.measured).toBe(0);
    expect(holeySum.notMeasured).toBe(2);

    // A throwing getter is one attempt that was never measured, never a throw.
    const throwing = {
      runner: null,
      get usage(): RecordedUsage | null {
        throw new Error("unreadable usage");
      },
    } as unknown as UsageInput;
    const thrownSum = sumUsage([throwing]);
    expect(thrownSum.attempts).toBe(1);
    expect(thrownSum.measured).toBe(0);
    expect(thrownSum.notMeasured).toBe(1);

    // A list that is not a list is refused whole.
    expect(sumUsage(null as unknown as UsageInput[])).toEqual(zeroed);
    expect(sumUsage(undefined as unknown as UsageInput[])).toEqual(zeroed);
    expect(sumUsage({ length: 3 } as unknown as UsageInput[])).toEqual(zeroed);
    const oversized = new Array(MAX_USAGE_ITEMS + 1).fill(
      input(OPENCODE, usage()),
    );
    // A list past the bound is never silently dropped: the entries beyond it
    // still count as attempts, and as not measured.
    const oversizedSum = sumUsage(oversized);
    expect(oversizedSum.attempts).toBe(MAX_USAGE_ITEMS + 1);
    expect(oversizedSum.measured).toBe(MAX_USAGE_ITEMS);
    // A partial sum is never shown without its not-measured remainder.
    expect(usageSumText(oversizedSum)).toContain("1 not measured");
    expect(oversizedSum.notMeasured).toBe(1);
    const lying = new Proxy([] as UsageInput[], {
      get: (target, key) =>
        key === "length" ? MAX_USAGE_ITEMS + 1 : Reflect.get(target, key),
    });
    const lyingSum = sumUsage(lying);
    expect(lyingSum.attempts).toBe(MAX_USAGE_ITEMS + 1);
    expect(lyingSum.measured).toBe(0);
    expect(lyingSum.notMeasured).toBe(MAX_USAGE_ITEMS + 1);
    const unreadableLength = new Proxy([] as UsageInput[], {
      get: (target, key) => {
        if (key === "length") {
          throw new Error("unreadable length");
        }
        return Reflect.get(target, key);
      },
    });
    expect(sumUsage(unreadableLength)).toEqual(zeroed);

    // A hostile budget never throws and never yields a line.
    expect(
      fanOutCostLine("best-of-n" as unknown as FanOutUsageBudget),
    ).toBeNull();
    expect(fanOutCostLine([] as unknown as FanOutUsageBudget)).toBeNull();
    expect(fanOutCostLine({} as FanOutUsageBudget)).toBeNull();
    const hostileBudget = new Proxy(
      { fanOut: "best-of-n", fanOutN: 2, fanOutBudgetUsd: 1 },
      {
        getOwnPropertyDescriptor: () => {
          throw new Error("hostile budget");
        },
      },
    );
    expect(
      fanOutCostLine(hostileBudget as unknown as FanOutUsageBudget),
    ).toBeNull();
  });

  it("survives a revoked proxy as the budget and as the attempt list", () => {
    // A revoked Proxy answers no question: `Array.isArray` throws on it, so
    // every read of it has to be guarded.
    const revokedBudget = Proxy.revocable(
      { fanOut: "best-of-n", fanOutN: 2, fanOutBudgetUsd: 1 },
      {},
    );
    revokedBudget.revoke();
    expect(() =>
      fanOutCostLine(revokedBudget.proxy as unknown as FanOutUsageBudget),
    ).not.toThrow();
    expect(
      fanOutCostLine(revokedBudget.proxy as unknown as FanOutUsageBudget),
    ).toBeNull();

    const revokedList = Proxy.revocable([] as UsageInput[], {});
    revokedList.revoke();
    expect(() => sumUsage(revokedList.proxy)).not.toThrow();
    expect(sumUsage(revokedList.proxy)).toEqual(zeroed);
  });
});
