import { types } from "node:util";
import { describe, expect, it } from "vitest";

import {
  evaluateInvariants,
  type InvariantSnapshot,
} from "../invariant-checks.js";

const NOW = "2026-12-02T12:00:00.000Z";
const FUTURE = "2026-12-02T13:00:00.000Z";
const PAST = "2026-12-02T09:00:00.000Z";

function inv22(rows: readonly Record<string, unknown>[]) {
  const snap = { advisoryAge: rows } as unknown as InvariantSnapshot;
  return evaluateInvariants(snap, undefined, NOW, types.isProxy).find(
    (r) => r.id === "INV22",
  )!;
}

function row(state: string, openedAtIso: string, actingAtIso: string | null = null) {
  return { state, openedAtIso, actingAtIso };
}

describe("INV22 advisory age future timestamps", () => {
  it("returns unknown for future timestamps on acknowledged, recovered, and stale advisory rows", () => {
    for (const state of ["acknowledged", "recovered", "stale"]) {
      expect(inv22([row(state, FUTURE)]), `${state} openedAtIso`).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:future-run-timestamp"],
      });
      expect(inv22([row(state, PAST, FUTURE)]), `${state} actingAtIso`).toMatchObject({
        verdict: "unknown",
        evidence: ["refusal:future-run-timestamp"],
      });
    }
  });
});
