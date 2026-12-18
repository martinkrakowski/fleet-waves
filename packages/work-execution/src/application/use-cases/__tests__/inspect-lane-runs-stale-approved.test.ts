// CB52: the status view reports approved work orders with no run past the grace.
import { describe, expect, it } from "vitest";

import type { WorkOrderRecord } from "../../../domain/execution-records.js";
import { LaneRun } from "../../../domain/entities/LaneRun.js";
import { InspectLaneRunsUseCase } from "../InspectLaneRunsUseCase.use-case.js";

const NOW = "2026-12-17T12:00:00.000Z";
const ago = (hours: number): string =>
  new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();

function order(
  id: string,
  updatedAtIso: string,
  state: WorkOrderRecord["state"] = "approved",
): WorkOrderRecord {
  return { id, state, updatedAtIso } as unknown as WorkOrderRecord;
}

function runFor(workOrderId: string) {
  const created = LaneRun.create({
    version: 1,
    runId: "run-01JB0000000000000000000000",
    workOrderId,
    tier: 2,
    seatPlanRef: "a".repeat(64),
    cursors: { "first-pass": 0, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: "policy-1",
  });
  if (!created.success) throw new Error("fixture");
  return created.value.toRecord();
}

function useCase(
  orders: readonly WorkOrderRecord[],
  runIds: readonly string[] = [],
  failSecondList = false,
) {
  let calls = 0;
  return new InspectLaneRunsUseCase({
    runRepo: {
      get: async () => runFor("wo-x"),
      list: async () => {
        calls += 1;
        if (failSecondList && calls > 1) throw new Error("boom");
        return runIds.map(runFor);
      },
    },
    runJournal: { listForRun: async () => [] },
    halt: { read: async () => ({ state: "clear", record: null }) as never },
    driverLease: { read: async () => null },
    workOrderRepo: { listWorkOrdersByProject: async () => orders },
  });
}

describe("InspectLaneRunsUseCase stale approved work orders (CB52)", () => {
  it("lists only run-less approved orders older than the grace, by id and age", async () => {
    const result = await useCase(
      [
        order("stale-1", ago(7)),
        order("fresh-1", ago(1)),
        order("has-run", ago(9)),
        order("done", ago(9), "merged"),
      ],
      ["has-run"],
    ).inspectLaneRuns({ nowIso: NOW });
    expect(result).toMatchObject({
      outcome: "listed",
      staleApprovedWorkOrders: [{ workOrderId: "stale-1", ageMinutes: 420 }],
    });
  });

  it("omits the field when nothing is stale", async () => {
    const result = await useCase([order("fresh-1", ago(1))]).inspectLaneRuns({
      nowIso: NOW,
    });
    expect(result).not.toHaveProperty("staleApprovedWorkOrders");
  });

  it("degrades the stale list, not the status, when the run store throws on the extra read", async () => {
    const result = await useCase(
      [order("stale-1", ago(7))],
      [],
      true,
    ).inspectLaneRuns({ nowIso: NOW, runId: "run-01JB0000000000000000000000" });
    // The second list() call (the stale read) throws; the status is still produced, with no stale list.
    expect(result.outcome).toBe("listed");
    expect(result).not.toHaveProperty("staleApprovedWorkOrders");
  });
});
