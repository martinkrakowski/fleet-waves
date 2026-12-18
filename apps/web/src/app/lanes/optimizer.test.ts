/**
 * Tests for the read-only optimizer panel of the Lanes view.
 *
 * The mapper is pure and is asserted on its exact values; the panel is
 * asserted on its rendered HTML, through `renderToStaticMarkup`, never on
 * the text of its source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { mapOptimizerPlan, type OptimizerPlanView } from "./map-optimizer";
import { OptimizerView } from "./components/optimizer-view";

/** A plan with every section filled, so each mapping is asserted at once. */
const PLAN: OptimizerPlanView = {
  waves: [
    { index: 1, unitIds: ["unit-a", "unit-b"], prerequisites: ["unit-root"] },
    { index: 2, unitIds: ["unit-c"], prerequisites: ["unit-a"] },
  ],
  held: ["unit-held"],
  blocked: [
    { unitId: "unit-blocked", reason: "held-unit", blockedBy: "unit-held" },
  ],
  assumedFreeSlots: 2,
  conflicts: [
    { unitA: "unit-a", unitB: "unit-c", reason: "owned-path-overlap" },
  ],
  unlockAmendments: [
    {
      unitId: "unit-c",
      field: "reviewSeat",
      oldValue: "seat-a",
      newValue: "seat-b",
      reason: "reviewer-conflict",
      status: "pending",
    },
    {
      unitId: "unit-d",
      field: "ownedPaths",
      oldValue: ["apps/web/src/app/lanes/a.ts"],
      newValue: ["apps/web/src/app/lanes/b.ts"],
      reason: "barrel-remove-owned",
      status: "applied",
    },
  ],
  staleFindings: [
    { unitId: "unit-e", code: "already-merged", severity: "close" },
  ],
  capacityNotices: [{ hostId: "host-a", message: "host is near capacity" }],
  hosts: [{ hostId: "host-a", maxSlots: 4, usedSlots: 2 }],
};

/**
 * The wave plan of `packages/work-execution/src/domain/wave-planner.ts`, in
 * the shape that planner produces: a numeric wave index, held unit ids as
 * strings, a blocked unit with a `reason`, and the assumed free slots as a
 * number.
 */
const WAVE_PLAN = {
  waves: [{ index: 1, unitIds: ["unit-a"], prerequisites: [] }],
  held: ["unit-held"],
  blocked: [{ unitId: "unit-blocked", reason: "dependency-cycle" }],
  assumedFreeSlots: 3,
};

function renderOptimizer(plan: unknown): string {
  return renderToStaticMarkup(
    createElement(OptimizerView, { plan: plan as OptimizerPlanView }),
  );
}

describe("optimizer panel", () => {
  it("maps waves, conflicts and free slots per host from a plan", () => {
    expect(mapOptimizerPlan(PLAN)).toEqual({
      kind: "available",
      waves: [
        {
          index: 1,
          unitIds: ["unit-a", "unit-b"],
          prerequisites: ["unit-root"],
        },
        { index: 2, unitIds: ["unit-c"], prerequisites: ["unit-a"] },
      ],
      held: ["unit-held"],
      blocked: [
        {
          unitId: "unit-blocked",
          reason: "held-unit",
          blockedBy: "unit-held",
        },
      ],
      conflicts: [
        { unitA: "unit-a", unitB: "unit-c", reason: "owned-path-overlap" },
      ],
      unlocks: [
        {
          unitId: "unit-c",
          field: "reviewSeat",
          oldValue: "seat-a",
          newValue: "seat-b",
          reason: "reviewer-conflict",
          status: "pending",
        },
        {
          unitId: "unit-d",
          field: "ownedPaths",
          oldValue: ["apps/web/src/app/lanes/a.ts"],
          newValue: ["apps/web/src/app/lanes/b.ts"],
          reason: "barrel-remove-owned",
          status: "applied",
        },
      ],
      staleFindings: [
        { unitId: "unit-e", code: "already-merged", severity: "close" },
      ],
      capacityNotices: [{ hostId: "host-a", message: "host is near capacity" }],
      freeSlots: [{ hostId: "host-a", slots: 2 }],
      assumedFreeSlots: 2,
    });
  });

  it("maps the repository wave plan shape to a panel, not to unavailable", () => {
    expect(mapOptimizerPlan(WAVE_PLAN)).toEqual({
      kind: "available",
      waves: [{ index: 1, unitIds: ["unit-a"], prerequisites: [] }],
      held: ["unit-held"],
      blocked: [
        { unitId: "unit-blocked", reason: "dependency-cycle", blockedBy: null },
      ],
      conflicts: [],
      unlocks: [],
      staleFindings: [],
      capacityNotices: [],
      freeSlots: [],
      assumedFreeSlots: 3,
    });

    const html = renderOptimizer(WAVE_PLAN);

    expect(html).toContain("wave 1");
    expect(html).toContain("units: unit-a");
    expect(html).toContain("unit-held");
    expect(html).toContain("unit-blocked · dependency-cycle");
    expect(html).toContain("assumed free slots: 3");
    expect(html).not.toContain("no plan available");
  });

  it("shows each unlock amendment as unit, field, old to new and reason code", () => {
    const html = renderOptimizer(PLAN);

    expect(html).toContain(
      "pending · unit-c · reviewSeat · seat-a to seat-b · reviewer-conflict",
    );
    expect(html).toContain(
      "applied · unit-d · ownedPaths · apps/web/src/app/lanes/a.ts to apps/web/src/app/lanes/b.ts · barrel-remove-owned",
    );
  });

  it("renders no plan available for an absent or malformed plan", () => {
    const malformed = {
      ...PLAN,
      waves: [{ index: 1, unitIds: "unit-a", prerequisites: [] }],
    };

    for (const plan of [null, undefined, "not a plan", malformed]) {
      expect(mapOptimizerPlan(plan)).toEqual({ kind: "unavailable" });
      expect(renderOptimizer(plan)).toContain("no plan available");
    }
  });

  it("maps oversized or mistyped plans to unavailable", () => {
    const oversizedWaves = {
      ...PLAN,
      waves: Array.from({ length: 513 }, (_, index) => ({
        index: index + 1,
        unitIds: [`unit-${index}`],
        prerequisites: [],
      })),
    };
    const oversizedPrerequisites = {
      ...PLAN,
      waves: [
        {
          index: 1,
          unitIds: ["unit-a"],
          prerequisites: Array.from(
            { length: 513 },
            (_, index) => `unit-${index}`,
          ),
        },
      ],
    };
    const mistyped = {
      ...PLAN,
      unlockAmendments: [
        {
          unitId: "unit-a",
          field: 7,
          oldValue: "old",
          newValue: "new",
          reason: "reason",
          status: "pending",
        },
      ],
    };
    const mistypedSlots = { ...PLAN, assumedFreeSlots: "2" };
    const mistypedHeld = { ...PLAN, held: [{ unitId: "unit-held" }] };
    const mistypedReason = {
      ...PLAN,
      blocked: [{ unitId: "unit-blocked", reasonCode: "held-unit" }],
    };

    expect(mapOptimizerPlan(oversizedWaves)).toEqual({ kind: "unavailable" });
    expect(mapOptimizerPlan(oversizedPrerequisites)).toEqual({
      kind: "unavailable",
    });
    expect(mapOptimizerPlan(mistyped)).toEqual({ kind: "unavailable" });
    expect(mapOptimizerPlan(mistypedSlots)).toEqual({ kind: "unavailable" });
    expect(mapOptimizerPlan(mistypedHeld)).toEqual({ kind: "unavailable" });
    expect(mapOptimizerPlan(mistypedReason)).toEqual({ kind: "unavailable" });
  });

  it("renders no button, form or mutating control", () => {
    const html = renderOptimizer(PLAN);

    expect(html).not.toMatch(
      /<(?:button|form|input|select|textarea|option)\b|<a\b[^>]*href=/i,
    );
  });
});

describe("optimizer panel on the lanes page", () => {
  // The Lanes client is TSX and this package's tsconfig keeps `jsx:
  // preserve` for Next.js, so vitest cannot transform the client's JSX (the
  // same limit `lanes-client.test.tsx` documents for this workspace). The
  // mount is therefore pinned against the client source, and the panel's own
  // output is rendered here.
  const client = readFileSync(
    join(import.meta.dirname, "lanes-client.tsx"),
    "utf8",
  );

  it("mounts the optimizer panel in the lanes client rail and shows no plan available without a plan", () => {
    expect(client).toContain(
      'import { OptimizerView } from "./components/optimizer-view"',
    );
    expect(client).toContain("plan?: OptimizerPlanView | null;");
    expect(client).toContain("<OptimizerView plan={plan} />");

    // The panel sits in the right rail, between the capacity card and the
    // attention card.
    const capacity = client.indexOf("<CapacityCard");
    const optimizer = client.indexOf("<OptimizerView plan={plan} />");
    const attention = client.indexOf("<AttentionCard");
    expect(capacity).toBeGreaterThan(-1);
    expect(optimizer).toBeGreaterThan(capacity);
    expect(attention).toBeGreaterThan(optimizer);

    // Without a plan the panel says so on screen: it is never an
    // empty-looking healthy panel.
    const html = renderOptimizer(null);

    expect(html).toContain("no plan available");
    expect(html).toContain("Suggestions only. This panel applies nothing.");
    expect(html).not.toContain("<button");
  });
});
