import { describe, expect, it } from "vitest";
import { parseScheduleEnvelope } from "./map-schedule";

const VALID = {
  operationId: "op-1",
  code: "OK",
  result: {
    outcome: "listed",
    truncated: false,
    sessionStarts: [
      {
        runId: "run-2",
        step: "brief-check",
        recordedAtIso: "2026-10-20T09:05:00.000Z",
        gapMs: 1000,
        underStagger: false,
      },
      {
        runId: "run-1",
        step: "dispatch",
        recordedAtIso: "2026-10-20T09:00:00.000Z",
        gapMs: null,
        underStagger: null,
      },
    ],
    schedule: {
      observedAtIso: "2026-10-20T09:05:00.000Z",
      halt: "clear",
      driverLeaseLapsed: null,
      rows: [
        {
          runId: "run-1",
          workOrderId: "wo-1",
          tier: 2,
          state: "running",
          round: 0,
          placement: "running",
          pendingStep: { step: "dispatch", reconciliation: "unread" },
          park: null,
          leaseLapsed: false,
          packageKeys: ["packages/a"],
          workOrderUnreadable: false,
          overlapsWith: [],
          slot: { hostName: "sol", slotIndex: 0 },
          admissionWait: null,
          revision: 1,
          stopMode: null,
          stopRequestedAtIso: null,
        },
        {
          runId: "run-2",
          workOrderId: "wo-2",
          tier: 2,
          state: "ready",
          round: 1,
          placement: "parked",
          pendingStep: null,
          park: { reason: "blocked", qualifier: "upstream" },
          leaseLapsed: null,
          packageKeys: null,
          workOrderUnreadable: true,
          overlapsWith: ["run-1"],
          slot: null,
          admissionWait: "cap",
          revision: 1,
          stopMode: null,
          stopRequestedAtIso: null,
        },
      ],
      hosts: [
        {
          hostName: "sol",
          slots: [{ slotIndex: 0, runId: "run-1" }],
        },
      ],
      admission: { active: 1, inFlight: 0, maxActiveRuns: null },
      caps: null,
      trace: "none",
    },
  },
};

interface ScheduleEnvelopeShape {
  result: { schedule: { rows: Record<string, unknown>[] } };
}

describe("parseScheduleEnvelope", () => {
  it("maps a valid envelope into fresh objects keeping array order", () => {
    const parsed = parseScheduleEnvelope(VALID);
    expect(parsed).not.toBeNull();
    expect(parsed?.rows.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(parsed?.sessionStarts.map((s) => s.runId)).toEqual([
      "run-2",
      "run-1",
    ]);
    expect(parsed?.hosts[0].slots[0].runId).toBe("run-1");
    expect(parsed?.truncated).toBe(false);
    expect(parsed?.halt).toBe("clear");
    expect(parsed?.trace).toBe("none");
    expect(parsed?.caps).toBeNull();
    expect(parsed).not.toBe(VALID.result.schedule);
  });

  it("rejects a non-OK code", () => {
    const value = structuredClone(VALID);
    (value as { code: string }).code = "NOT_IMPLEMENTED";
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it("rejects a row with an unknown placement", () => {
    const value = structuredClone(VALID) as {
      result: { schedule: { rows: { placement: string }[] } };
    };
    value.result.schedule.rows[0].placement = "sleeping";
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it("rejects a row missing slot", () => {
    const value = structuredClone(VALID) as {
      result: { schedule: { rows: Record<string, unknown>[] } };
    };
    delete value.result.schedule.rows[0].slot;
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it.each(["graceful", "force"] as const)(
    "maps a %s stop request onto the row",
    (stopMode) => {
      const value = structuredClone(VALID) as ScheduleEnvelopeShape;
      value.result.schedule.rows[0].stopMode = stopMode;
      value.result.schedule.rows[0].stopRequestedAtIso =
        "2026-10-20T09:04:00.000Z";
      value.result.schedule.rows[0].revision = 3;
      const parsed = parseScheduleEnvelope(value);
      expect(parsed?.rows[0].stopMode).toBe(stopMode);
      expect(parsed?.rows[0].stopRequestedAtIso).toBe(
        "2026-10-20T09:04:00.000Z",
      );
      expect(parsed?.rows[0].revision).toBe(3);
      expect(parsed?.rows[1].stopMode).toBeNull();
    },
  );

  it("maps the default revision and absent stop request", () => {
    const parsed = parseScheduleEnvelope(VALID);
    expect(parsed?.rows[0].revision).toBe(1);
    expect(parsed?.rows[0].stopMode).toBeNull();
    expect(parsed?.rows[0].stopRequestedAtIso).toBeNull();
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["non-integer", 1.5],
    ["zero", 0],
    ["negative", -1],
    ["a string", "1"],
  ])("rejects a row whose revision is %s", (_label, revision) => {
    const value = structuredClone(VALID) as ScheduleEnvelopeShape;
    if (revision === undefined) {
      delete value.result.schedule.rows[0].revision;
    } else {
      value.result.schedule.rows[0].revision = revision;
    }
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it.each([
    ["unknown", "immediate"],
    ["numeric", 123],
    ["missing", undefined],
  ])("rejects a row whose stopMode is %s", (_label, stopMode) => {
    const value = structuredClone(VALID) as ScheduleEnvelopeShape;
    if (stopMode === undefined) {
      delete value.result.schedule.rows[0].stopMode;
    } else {
      value.result.schedule.rows[0].stopMode = stopMode;
    }
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it.each([
    ["numeric", 123],
    ["missing", undefined],
  ])("rejects a row whose stopRequestedAtIso is %s", (_label, requestedAt) => {
    const value = structuredClone(VALID) as ScheduleEnvelopeShape;
    if (requestedAt === undefined) {
      delete value.result.schedule.rows[0].stopRequestedAtIso;
    } else {
      value.result.schedule.rows[0].stopRequestedAtIso = requestedAt;
    }
    expect(parseScheduleEnvelope(value)).toBeNull();
  });

  it("ignores unknown extra fields", () => {
    const value = structuredClone(VALID) as Record<string, unknown>;
    value.extra = "ignored";
    (
      value as {
        result: { schedule: { rows: Record<string, unknown>[] } };
      }
    ).result.schedule.rows[0].futureField = true;
    expect(parseScheduleEnvelope(value)).not.toBeNull();
  });
});
