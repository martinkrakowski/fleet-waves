import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  evaluateInvariants,
  type InvariantSnapshot,
} from "../invariant-checks.js";

const NOW = "2026-12-02T12:00:00.000Z";

function inv12(seatChains: unknown) {
  const snap = { seatChains } as unknown as InvariantSnapshot;
  return evaluateInvariants(snap, undefined, NOW, types.isProxy).find(
    (r) => r.id === "INV12",
  )!;
}

describe("INV12 seat chains with inactive seats", () => {
  it("reports ok for INV12 when a chain has an inactive seat alongside a usable seat", () => {
    const r = inv12([{ role: "fix", steps: 2, usable: 1, unavailable: [], inactive: 1 }]);
    expect(r.verdict).toBe("ok");
    expect(r.evidence).toEqual(["chains=1"]);
  });

  it("fails INV12 when every seat in a chain is inactive or agent-unsupported", () => {
    const inactive = inv12([
      {
        role: "fix",
        steps: 2,
        usable: 0,
        unavailable: [
          { seatId: "a", reason: "inactive" },
          { seatId: "b", reason: "inactive" },
        ],
        inactive: 0,
      },
    ]);
    expect(inactive.verdict).toBe("fail");
    expect(inactive.evidence).toEqual(["fix usable=0/2 error a:inactive,b:inactive"]);

    const unsupported = inv12([
      {
        role: "implementer",
        steps: 1,
        usable: 0,
        unavailable: [{ seatId: "c", reason: "agent-unsupported" }],
        inactive: 0,
      },
    ]);
    expect(unsupported.verdict).toBe("fail");
    expect(unsupported.evidence[0]).toContain("implementer usable=0/1 error");
    expect(unsupported.evidence[0]).toContain("c:agent-unsupported");
  });

  it("refuses missing or inconsistent inactive counts as malformed-field", () => {
    const chains = [
      { role: "fix", steps: 2, usable: 1, unavailable: [] },
      { role: "fix", steps: 2, usable: 1, unavailable: [], inactive: -1 },
      { role: "fix", steps: 2, usable: 1, unavailable: [], inactive: 1.5 },
      { role: "fix", steps: 2, usable: 1, unavailable: [], inactive: "1" },
      { role: "fix", steps: 2, usable: 1, unavailable: [], inactive: null },
      { role: "fix", steps: 2, usable: 1, unavailable: [], inactive: 0 },
      { role: "fix", steps: 3, usable: 1, unavailable: [], inactive: 1 },
      { role: "fix", steps: 2, usable: 1, inactive: true, unavailable: [] },
    ];
    for (const chain of chains) {
      const r = inv12([chain]);
      expect(r.verdict).toBe("unknown");
      expect(r.evidence).toEqual(["refusal:malformed-field"]);
    }
  });

  it("INV12 refuses boolean inactive in seatChains as malformed", () => {
    const r = inv12([{ role: "fix", steps: 2, usable: 1, inactive: true, unavailable: [] }]);
    expect(r.verdict).toBe("unknown");
    expect(r.evidence).toEqual(["refusal:malformed-field"]);
  });
});
