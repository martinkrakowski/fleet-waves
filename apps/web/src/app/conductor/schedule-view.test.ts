import { describe, expect, it } from "vitest";
import type { ScheduleRowView, ScheduleView } from "./map-schedule";
import {
  canRequestForceStop,
  canRequestGracefulStop,
  capNote,
  filterRows,
  gaugeFraction,
  gaugeText,
  gaugeValue,
  placementText,
  stopStatusText,
} from "./schedule-view";

function row(overrides: Partial<ScheduleRowView> = {}): ScheduleRowView {
  return {
    runId: "run-1",
    workOrderId: "wo-1",
    tier: 2,
    state: "running",
    round: 0,
    placement: "running",
    pendingStep: null,
    park: null,
    leaseLapsed: false,
    packageKeys: ["packages/a"],
    workOrderUnreadable: false,
    overlapsWith: [],
    slot: null,
    admissionWait: null,
    revision: 1,
    stopMode: null,
    stopRequestedAtIso: null,
    ...overrides,
  };
}

function schedule(overrides: Partial<ScheduleView> = {}): ScheduleView {
  return {
    observedAtIso: "2026-10-20T09:00:00.000Z",
    halt: "clear",
    driverLeaseLapsed: null,
    rows: [],
    hosts: [],
    admission: { active: 1, inFlight: 0, maxActiveRuns: null },
    caps: null,
    trace: "none",
    sessionStarts: [],
    truncated: false,
    ...overrides,
  };
}

describe("placementText", () => {
  it("spells both admission waits", () => {
    expect(placementText(row({ admissionWait: "cap" }))).toBe(
      "admission wait (cap)",
    );
    expect(placementText(row({ admissionWait: "package-overlap" }))).toBe(
      "admission wait (package overlap)",
    );
  });

  it("covers running, halted, parked and the neutral waiting line", () => {
    expect(placementText(row({ placement: "running" }))).toBe("running");
    expect(placementText(row({ placement: "halted" }))).toBe("halted");
    expect(placementText(row({ placement: "parked", park: null }))).toBe(
      "parked",
    );
    expect(
      placementText(
        row({ placement: "parked", park: { reason: "blocked", qualifier: "q" } }),
      ),
    ).toBe("parked · blocked");
    expect(placementText(row({ placement: "waiting" }))).toBe(
      "waiting (reason recorded per pass once traces exist)",
    );
  });
});

describe("stop control helpers", () => {
  it("allows both stops on a non-terminal row with no stop requested", () => {
    const r = row({ stopMode: null });
    expect(canRequestGracefulStop(r)).toBe(true);
    expect(canRequestForceStop(r)).toBe(true);
    expect(stopStatusText(r)).toBeNull();
  });

  it("keeps force eligible while a graceful stop is pending", () => {
    const r = row({
      stopMode: "graceful",
      stopRequestedAtIso: "2026-10-20T09:00:00.000Z",
    });
    expect(canRequestGracefulStop(r)).toBe(false);
    expect(canRequestForceStop(r)).toBe(true);
    expect(stopStatusText(r)).toBe("stopping");
  });

  it("allows no further stop once a force stop is requested", () => {
    const r = row({
      stopMode: "force",
      stopRequestedAtIso: "2026-10-20T09:00:00.000Z",
    });
    expect(canRequestGracefulStop(r)).toBe(false);
    expect(canRequestForceStop(r)).toBe(false);
    expect(stopStatusText(r)).toBeNull();
  });

  it.each(["merged", "stopped"])(
    "allows no stop and no status on a terminal %s row",
    (state) => {
      for (const stopMode of [null, "graceful", "force"] as const) {
        const r = row({ state, stopMode });
        expect(canRequestGracefulStop(r)).toBe(false);
        expect(canRequestForceStop(r)).toBe(false);
        expect(stopStatusText(r)).toBeNull();
      }
    },
  );
});

describe("gauge helpers", () => {
  it("reports a missing cap in words", () => {
    expect(gaugeText({ active: 2, inFlight: 1, maxActiveRuns: null })).toContain(
      "cap not recorded",
    );
    expect(gaugeFraction({ active: 2, inFlight: 1, maxActiveRuns: null })).toBe(
      null,
    );
  });

  it("reports held vs cap and clamps the fraction", () => {
    expect(
      gaugeText({ active: 2, inFlight: 1, maxActiveRuns: 4 }),
    ).toBe("3 of 4 held (2 active, 1 in flight)");
    expect(gaugeFraction({ active: 3, inFlight: 0, maxActiveRuns: 2 })).toBe(1);
  });

  it("clamps the meter value and treats a zero cap", () => {
    expect(gaugeValue({ active: 3, inFlight: 0, maxActiveRuns: 2 })).toBe(2);
    expect(gaugeValue({ active: 2, inFlight: 1, maxActiveRuns: null })).toBe(3);
    expect(gaugeValue({ active: 1, inFlight: 1, maxActiveRuns: 0 })).toBe(0);
    expect(gaugeFraction({ active: 1, inFlight: 0, maxActiveRuns: 0 })).toBe(0);
  });
});

describe("capNote", () => {
  it("marks a missing cap and an unreadable trace", () => {
    expect(capNote(schedule())).toBe("cap not recorded");
    expect(
      capNote(schedule({ trace: "unreadable" })),
    ).toContain("pass trace unreadable");
  });

  it("reports the recording time when caps exist", () => {
    expect(
      capNote(
        schedule({
          caps: {
            maxActiveRuns: 4,
            passConcurrency: 2,
            dispatchStaggerMs: 500,
            recordedAtIso: "2026-10-20T08:00:00.000Z",
          },
        }),
      ),
    ).toBe("cap recorded 2026-10-20T08:00:00.000Z");
  });
});

describe("filterRows", () => {
  it("keeps only parked rows for the parked filter", () => {
    const rows = [
      row({ runId: "r1" }),
      row({ runId: "r2", placement: "parked" }),
      row({ runId: "r3", placement: "parked", admissionWait: "cap" }),
      row({ runId: "r4", placement: "waiting" }),
    ];
    expect(filterRows(rows, "parked").map((r) => r.runId)).toEqual([
      "r2",
      "r3",
    ]);
    expect(filterRows(rows, "all").length).toBe(4);
  });
});
