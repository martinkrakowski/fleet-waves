import { describe, expect, it } from "vitest";
import {
  MAX_CHAINS,
  MAX_SEATS,
  parseSeatCatalogEnvelope,
  parseSeatNextEnvelope,
} from "./map-seats";

const SEAT = {
  id: "fp-a",
  tool: "opencode",
  model: "model-a",
  variant: null,
  agent: null,
  costClass: "plan-quota",
  billing: "plan",
  health: "healthy",
};

const OK_CATALOG = {
  code: "OK",
  result: {
    outcome: "ok",
    catalog: {
      seats: [SEAT],
      chains: {
        "first-pass": [{ seatId: "fp-a" }],
        fix: [{ seatId: "fp-a" }],
        review: [{ seatId: "rv-a" }],
        "high-risk-reviewer": [{ seatId: "rv-a" }],
      },
    },
    plan: { version: 1 },
    unhealthySeatIds: ["fx-bad"],
    policy: {
      seats: {
        rotate: ["first-pass", "fix"],
        cooldownMinutes: 30,
        observationCooldownMinutes: 10,
      },
    },
  },
};

const SELECTED = {
  code: "OK",
  result: {
    asOfIso: "2026-11-01T10:00:00Z",
    input: { projectId: "p", role: "fix" },
    outcome: "selected",
    seat: SEAT,
    fallbackChain: [
      { id: "fp-b", on: null, costClass: "paid", billing: "metered" },
    ],
    skipped: [
      { id: "fp-c", reason: "cooling", until: "2026-11-01T11:00:00Z" },
      { id: "fp-d", reason: "cooling-observed", observationId: "obs-1" },
    ],
    ticket: { read: 41, revision: 41, advisory: true },
    startingSeatLine: null,
  },
};

describe("parseSeatCatalogEnvelope", () => {
  it("parses the ok catalog outcome", () => {
    const view = parseSeatCatalogEnvelope(OK_CATALOG);
    expect(view).toEqual({
      outcome: "ok",
      seats: [
        {
          id: "fp-a",
          tool: "opencode",
          model: "model-a",
          variant: null,
          agent: null,
          costClass: "plan-quota",
          billing: "plan",
          health: "healthy",
        },
      ],
      chains: [
        { role: "first-pass", seatIds: ["fp-a"] },
        { role: "fix", seatIds: ["fp-a"] },
        { role: "review", seatIds: ["rv-a"] },
        { role: "high-risk-reviewer", seatIds: ["rv-a"] },
      ],
      unhealthySeatIds: ["fx-bad"],
      policy: {
        rotate: ["first-pass", "fix"],
        cooldownMinutes: 30,
        observationCooldownMinutes: 10,
      },
    });
  });

  it("parses absent and unknown catalog outcomes", () => {
    expect(parseSeatCatalogEnvelope({
      code: "OK",
      result: { outcome: "absent" },
    })).toEqual({ outcome: "absent" });
    expect(parseSeatCatalogEnvelope({
      code: "OK",
      result: { outcome: "unknown" },
    })).toEqual({ outcome: "unknown" });
  });

  it("rejects non-OK code", () => {
    expect(parseSeatCatalogEnvelope({ code: "INVALID_REQUEST", result: null })).toBeNull();
    expect(parseSeatCatalogEnvelope({ result: OK_CATALOG.result })).toBeNull();
  });

  it("rejects non-array seats, unhealthySeatIds, or skipped lists", () => {
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: {
          ...OK_CATALOG.result,
          catalog: { ...OK_CATALOG.result.catalog, seats: "nope" },
        },
      }),
    ).toBeNull();
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: { ...OK_CATALOG.result, unhealthySeatIds: "fx-bad" },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({ ...SELECTED, result: { ...SELECTED.result, skipped: "nope" } }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, fallbackChain: "nope" },
      }),
    ).toBeNull();
  });

  it("rejects null, undefined, missing pinReason, and unknown enum values", () => {
    const nullId = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: {
          ...OK_CATALOG.result.catalog,
          seats: [{ ...SEAT, id: null }],
        },
      },
    };
    expect(parseSeatCatalogEnvelope(nullId)).toBeNull();

    const missingModel = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: {
          ...OK_CATALOG.result.catalog,
          seats: [{ id: "s", tool: "t", costClass: "paid", billing: "plan", health: "healthy" }],
        },
      },
    };
    expect(parseSeatCatalogEnvelope(missingModel)).toBeNull();

    const unknownBilling = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: {
          ...OK_CATALOG.result.catalog,
          seats: [{ ...SEAT, billing: "barter" }],
        },
      },
    };
    expect(parseSeatCatalogEnvelope(unknownBilling)).toBeNull();

    const unknownHealth = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: {
          ...OK_CATALOG.result.catalog,
          seats: [{ ...SEAT, health: "degraded" }],
        },
      },
    };
    expect(parseSeatCatalogEnvelope(unknownHealth)).toBeNull();

    const unknownCostClass = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: {
          ...OK_CATALOG.result.catalog,
          seats: [{ ...SEAT, costClass: "barter" }],
        },
      },
    };
    expect(parseSeatCatalogEnvelope(unknownCostClass)).toBeNull();

    const unknownFallbackCostClass = {
      ...SELECTED,
      result: {
        ...SELECTED.result,
        fallbackChain: [
          { id: "fp-b", on: null, costClass: "barter", billing: "metered" },
        ],
      },
    };
    expect(parseSeatNextEnvelope(unknownFallbackCostClass)).toBeNull();

    const pinnedWithoutReason = {
      code: "OK",
      result: { ...SELECTED.result, outcome: "pinned" },
    };
    expect(parseSeatNextEnvelope(pinnedWithoutReason)).toBeNull();

    const unknownOutcome = { code: "OK", result: { outcome: "maybe" } };
    expect(parseSeatCatalogEnvelope(unknownOutcome)).toBeNull();
    expect(parseSeatNextEnvelope(unknownOutcome)).toBeNull();
  });

  it("refuses throwing getters and prototype-polluting keys", () => {
    const throwingGetter: Record<string, unknown> = JSON.parse(
      JSON.stringify(OK_CATALOG),
    );
    const seats = (
      (throwingGetter.result as Record<string, unknown>).catalog as Record<
        string,
        unknown
      >
    ).seats as unknown as unknown[];
    Object.defineProperty(seats[0], "model", {
      get() {
        throw new Error("getter must never be invoked");
      },
    });
    expect(parseSeatCatalogEnvelope(throwingGetter)).toBeNull();

    const polluting = JSON.parse(
      JSON.stringify(OK_CATALOG)
        .replace('"id":"fp-a"', '"constructor":1,"id":"fp-a"'),
    );
    expect(parseSeatCatalogEnvelope(polluting)).toBeNull();

    const protoKey = JSON.parse('{"__proto__":{"boom":true},"code":"OK"}');
    expect(parseSeatCatalogEnvelope(protoKey)).toBeNull();
  });

  it("refuses oversized seat lists", () => {
    const seats = Array.from({ length: MAX_SEATS + 1 }, (_unused, index) => ({
      ...SEAT,
      id: `seat-${index}`,
    }));
    const oversized = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        catalog: { ...OK_CATALOG.result.catalog, seats },
      },
    };
    expect(parseSeatCatalogEnvelope(oversized)).toBeNull();
  });

  it("refuses array index getters and holes in list positions", () => {
    const getterSeats = [...OK_CATALOG.result.catalog.seats];
    Object.defineProperty(getterSeats, 0, {
      get() {
        throw new Error("index getter must never be invoked");
      },
    });
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: {
          ...OK_CATALOG.result,
          catalog: { ...OK_CATALOG.result.catalog, seats: getterSeats },
        },
      }),
    ).toBeNull();

    const getterRotate = [...OK_CATALOG.result.policy.seats.rotate];
    Object.defineProperty(getterRotate, 0, {
      get() {
        throw new Error("index getter must never be invoked");
      },
    });
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: {
          ...OK_CATALOG.result,
          policy: {
            ...OK_CATALOG.result.policy,
            seats: { ...OK_CATALOG.result.policy.seats, rotate: getterRotate },
          },
        },
      }),
    ).toBeNull();

    const holed = [...OK_CATALOG.result.catalog.seats];
    holed.length = 2;
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: {
          ...OK_CATALOG.result,
          catalog: { ...OK_CATALOG.result.catalog, seats: holed },
        },
      }),
    ).toBeNull();
  });

  it("refuses oversized chains and non-plain objects", () => {
    const steps = Array.from({ length: MAX_CHAINS + 1 }, (_unused, index) => ({
      seatId: `seat-${index}`,
    }));
    expect(
      parseSeatCatalogEnvelope({
        code: "OK",
        result: {
          ...OK_CATALOG.result,
          catalog: {
            ...OK_CATALOG.result.catalog,
            chains: { ...OK_CATALOG.result.catalog.chains, fix: steps },
          },
        },
      }),
    ).toBeNull();
    expect(parseSeatCatalogEnvelope([OK_CATALOG])).toBeNull();
    expect(parseSeatCatalogEnvelope(null)).toBeNull();
    expect(parseSeatCatalogEnvelope("OK")).toBeNull();
  });
  it("refuses an oversized rotate list and a malformed input field", () => {
    const oversizedRotate = {
      code: "OK",
      result: {
        ...OK_CATALOG.result,
        policy: {
          ...OK_CATALOG.result.policy,
          seats: {
            ...OK_CATALOG.result.policy.seats,
            rotate: Array.from(
              { length: 257 },
              (_unused, index) => `role-${index}`,
            ),
          },
        },
      },
    };
    expect(parseSeatCatalogEnvelope(oversizedRotate)).toBeNull();
  });
});

describe("parseSeatNextEnvelope", () => {
  it("parses the selected outcome", () => {
    const view = parseSeatNextEnvelope(SELECTED);
    expect(view).toEqual({
      outcome: "selected",
      asOfIso: "2026-11-01T10:00:00Z",
      pinReason: null,
      seat: {
        id: "fp-a",
        tool: "opencode",
        model: "model-a",
        variant: null,
        agent: null,
        costClass: "plan-quota",
        billing: "plan",
        health: "healthy",
      },
      fallbackChain: [
        { id: "fp-b", on: null, costClass: "paid", billing: "metered" },
      ],
      skipped: [
        {
          id: "fp-c",
          reason: "cooling",
          untilIso: "2026-11-01T11:00:00Z",
          observationId: null,
        },
        {
          id: "fp-d",
          reason: "cooling-observed",
          untilIso: null,
          observationId: "obs-1",
        },
      ],
      ticket: { read: 41, revision: 41, advisory: true },
      busyUnknown: null,
      startingSeatLine: null,
    });
  });

  it("parses pinned with its pin reason", () => {
    const view = parseSeatNextEnvelope({
      ...SELECTED,
      result: { ...SELECTED.result, outcome: "pinned", pinReason: "recorded-fail" },
    });
    expect(view?.outcome).toBe("pinned");
    expect(view?.pinReason).toBe("recorded-fail");
  });

  it("parses exhausted with null seat/ticket, optional busyUnknown, and billing mismatch", () => {
    const view = parseSeatNextEnvelope({
      ...SELECTED,
      result: {
        ...SELECTED.result,
        outcome: "exhausted",
        seat: null,
        ticket: null,
        busyUnknown: true,
        fallbackChain: [
          { id: "fp-b", on: null, costClass: "plan-quota", billing: "mismatch" },
        ],
      },
    });
    expect(view).toEqual({
      outcome: "exhausted",
      asOfIso: "2026-11-01T10:00:00Z",
      pinReason: null,
      seat: null,
      fallbackChain: [
        { id: "fp-b", on: null, costClass: "plan-quota", billing: "mismatch" },
      ],
      skipped: [
        {
          id: "fp-c",
          reason: "cooling",
          untilIso: "2026-11-01T11:00:00Z",
          observationId: null,
        },
        {
          id: "fp-d",
          reason: "cooling-observed",
          untilIso: null,
          observationId: "obs-1",
        },
      ],
      ticket: null,
      busyUnknown: true,
      startingSeatLine: null,
    });
  });

  it("parses selected with a null seat and null ticket", () => {
    const view = parseSeatNextEnvelope({
      ...SELECTED,
      result: { ...SELECTED.result, seat: null, ticket: null },
    });
    expect(view?.seat).toBeNull();
    expect(view?.ticket).toBeNull();
  });

  it("refuses a missing or malformed input field", () => {
    const noInput = {
      code: "OK",
      result: { ...SELECTED.result, input: undefined },
    };
    delete (noInput.result as Record<string, unknown>).input;
    expect(parseSeatNextEnvelope(noInput)).toBeNull();

    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, input: "p" },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, input: { projectId: "p" } },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, input: { projectId: "p", role: "nope" } },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: {
          ...SELECTED.result,
          input: { projectId: "p", role: "fix", workOrderId: 7 },
        },
      }),
    ).toBeNull();
  });

  it("refuses a non-OK code and malformed fields", () => {
    expect(parseSeatNextEnvelope({ code: "INVALID_REQUEST", result: null })).toBeNull();
    expect(parseSeatNextEnvelope({ code: "OK", result: { outcome: "selected" } })).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, ticket: { read: 1, revision: 1, advisory: false } },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, busyUnknown: "yes" },
      }),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope({
        ...SELECTED,
        result: { ...SELECTED.result, skipped: [{ id: "fp-c", reason: 7 }] },
      }),
    ).toBeNull();
  });
  it("refuses an unknown rotate role, a missing chain role, a missing plan, a missing seat and a non-numeric round", () => {
    const cat = OK_CATALOG.result;
    const withResult = (patch: Record<string, unknown>) => ({
      code: "OK",
      result: { ...cat, ...patch },
    });
    expect(
      parseSeatCatalogEnvelope(
        withResult({
          policy: {
            seats: { ...cat.policy.seats, rotate: ["first-pass", "barter"] },
          },
        }),
      ),
    ).toBeNull();
    const chainsWithoutFix: Record<string, unknown> = { ...cat.catalog.chains };
    delete chainsWithoutFix.fix;
    expect(
      parseSeatCatalogEnvelope(
        withResult({ catalog: { ...cat.catalog, chains: chainsWithoutFix } }),
      ),
    ).toBeNull();
    const noPlan: Record<string, unknown> = { ...cat };
    delete noPlan.plan;
    expect(parseSeatCatalogEnvelope({ code: "OK", result: noPlan })).toBeNull();
    expect(parseSeatCatalogEnvelope(withResult({ plan: "x" }))).toBeNull();
    expect(parseSeatCatalogEnvelope(withResult({ plan: [] }))).toBeNull();

    const noSeat: Record<string, unknown> = { ...SELECTED.result };
    delete noSeat.seat;
    expect(parseSeatNextEnvelope({ code: "OK", result: noSeat })).toBeNull();
    const withInput = (input: Record<string, unknown>) => ({
      code: "OK",
      result: { ...SELECTED.result, input },
    });
    expect(
      parseSeatNextEnvelope(withInput({ projectId: "p", role: "fix", round: 2 })),
    ).not.toBeNull();
    expect(
      parseSeatNextEnvelope(withInput({ projectId: "p", role: "fix", round: null })),
    ).not.toBeNull();
    expect(
      parseSeatNextEnvelope(withInput({ projectId: "p", role: "fix", round: "2" })),
    ).toBeNull();
    expect(
      parseSeatNextEnvelope(withInput({ projectId: "p", role: "fix", round: 1.5 })),
    ).toBeNull();
  });
});
