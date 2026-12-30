import { describe, expect, it } from "vitest";
import type { ScheduleRowView, ScheduleView } from "./map-schedule";
import { parseScheduleEnvelope } from "./map-schedule";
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

/** A runtime-assembled credential-shaped sample (a `jwt` shape), never a literal in source. */
const SECRET_SHAPED_HOST = [
  "eyJ",
  "AAAAAAAAAA",
  ".",
  "BBBBBBBBBB",
  ".",
  "CCCCCCCCCC",
].join("");

describe("waitingHost on the conductor view", () => {
  it("shows waiting for a place on the host for a waiting fix round and keeps neutral fallback otherwise", () => {
    expect(
      placementText(
        row({
          placement: "waiting",
          state: "fixing",
          waitingHost: "box-one",
        }),
      ),
    ).toBe("waiting for a place on box-one");
    expect(
      placementText(
        row({ placement: "waiting", state: "fixing", waitingHost: null }),
      ),
    ).toBe("waiting (reason recorded per pass once traces exist)");
    expect(placementText(row({ placement: "waiting", state: "fixing" }))).toBe(
      "waiting (reason recorded per pass once traces exist)",
    );
    expect(
      placementText(row({ placement: "waiting", state: "fixing", waitingHost: "" })),
    ).toBe("waiting (reason recorded per pass once traces exist)");
    expect(
      placementText(
        row({ placement: "running", state: "fixing", waitingHost: "box-one" }),
      ),
    ).toBe("running");
    expect(
      placementText(
        row({
          placement: "waiting",
          state: "running",
          waitingHost: "box-one",
        }),
      ),
    ).toBe("waiting (reason recorded per pass once traces exist)");
    expect(
      placementText(
        row({
          placement: "waiting",
          state: "fixing",
          waitingHost: "box-one",
          admissionWait: "cap",
        }),
      ),
    ).toBe("admission wait (cap)");
  });

  it("parses optional waitingHost on schedule rows and refuses malformed, dot-dot, or secret-shaped values", () => {
    const envelope = validEnvelope();
    const withHost = (waitingHost: unknown): unknown => {
      const value = structuredClone(envelope) as ScheduleEnvelopeShape;
      value.result.schedule.rows[0].waitingHost = waitingHost;
      return value;
    };
    expect(parseScheduleEnvelope(withHost("box-one"))?.rows[0].waitingHost).toBe(
      "box-one",
    );
    expect(parseScheduleEnvelope(withHost(null))?.rows[0].waitingHost).toBeNull();
    expect(parseScheduleEnvelope(envelope)?.rows[0].waitingHost).toBeNull();
    for (const waitingHost of [
      "",
      " box-one",
      "box-one ",
      "box/one",
      "box..one",
      "constructor",
      "prototype",
      "__proto__",
      "a\u0000b",
      "x".repeat(129),
      SECRET_SHAPED_HOST,
      7,
      true,
      ["box-one"],
      { host: "box-one" },
      { 0: "box-one", length: 1 },
      JSON.parse('{"__proto__": {"x": 1}}'),
    ]) {
      expect(parseScheduleEnvelope(withHost(waitingHost))).toBeNull();
    }
  });

  it("keeps old API responses valid when no waitingHost field exists", () => {
    const value = validEnvelope() as ScheduleEnvelopeShape;
    delete value.result.schedule.rows[0].waitingHost;
    const parsed = parseScheduleEnvelope(value);
    expect(parsed).not.toBeNull();
    expect(parsed?.rows[0].waitingHost).toBeNull();
  });

  it("projects rows onto fresh objects and strips extra or reserved keys", () => {
    const value = validEnvelope() as ScheduleEnvelopeShape;
    const inputRow = value.result.schedule.rows[0];
    inputRow.waitingHost = "box-one";
    inputRow.futureField = true;
    const parsed = parseScheduleEnvelope(value);
    expect(parsed).not.toBeNull();
    const parsedRow = parsed!.rows[0]!;
    expect(parsedRow).not.toBe(inputRow);
    expect(parsedRow.waitingHost).toBe("box-one");
    expect(placementText(parsedRow)).toBe("waiting for a place on box-one");
    const parsedRecord = parsedRow as unknown as Record<string, unknown>;
    expect(Object.hasOwn(parsedRecord, "futureField")).toBe(false);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(Object.hasOwn(parsedRecord, key)).toBe(false);
    }
    expect(
      (Object.prototype as unknown as Record<string, unknown>).polluted,
    ).toBeUndefined();
  });

  it.each([
    ["unparsed text", "{", undefined],
    ["null root", null, undefined],
    ["non-OK code", "NOT_OK", undefined],
    ["missing required row field", "ok", "runId"],
    ["missing required envelope field", "ok", "truncated"],
    ["null row", "ok", "nullRow"],
    ["wrong row type", "ok", "rowsNotArray"],
    ["array-like rows", "ok", "rowsArrayLike"],
    ["oversized waitingHost", "ok", "oversizedHost"],
    ["reserved-key root", "ok", "reservedRootKey"],
  ] as const)(
    "enforces typed refusal and exact-key projection on hostile schedule envelope input (%s)",
    (_label, variant, mutation) => {
      const envelope = validEnvelope() as {
        result: { schedule: { rows: Record<string, unknown>[] } };
      };
      let value: unknown = envelope;
      if (variant === "NOT_OK") {
        value = { ...envelope, code: "NOT_OK" };
      } else if (variant === "{") {
        value = "{";
      } else if (variant === null) {
        value = null;
      }
      if (mutation !== undefined) {
        const shape = structuredClone(value) as Record<string, unknown>;
        const result = shape.result as Record<string, unknown>;
        const schedule = result.schedule as Record<string, unknown>;
        if (mutation === "runId") {
          delete (schedule.rows as Record<string, unknown>[])[0].runId;
        } else if (mutation === "truncated") {
          delete result.truncated;
        } else if (mutation === "nullRow") {
          (schedule.rows as unknown[])[0] = null;
        } else if (mutation === "rowsNotArray") {
          schedule.rows = "not-an-array";
        } else if (mutation === "rowsArrayLike") {
          schedule.rows = { 0: envelope.result.schedule.rows[0], length: 1 };
        } else if (mutation === "oversizedHost") {
          (schedule.rows as Record<string, unknown>[])[0].waitingHost = "x".repeat(200);
        }
        value = shape;
      }
      if (mutation === "reservedRootKey") {
        const shape = value as Record<string, unknown>;
        Object.defineProperty(shape, "__proto__", {
          enumerable: true,
          value: { polluted: true },
        });
        const parsed = parseScheduleEnvelope(shape);
        expect(parsed).not.toBeNull();
        expect(Object.hasOwn(parsed as object, "__proto__")).toBe(false);
        expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
        return;
      }
      expect(parseScheduleEnvelope(value)).toBeNull();
    },
  );
});

interface ScheduleEnvelopeShape {
  result: {
    schedule: { rows: Record<string, unknown>[] };
  };
}

function validEnvelope(): unknown {
  return {
    code: "OK",
    result: {
      outcome: "listed",
      truncated: false,
      sessionStarts: [],
      schedule: {
        observedAtIso: "2026-10-20T09:05:00.000Z",
        halt: "clear",
        driverLeaseLapsed: null,
        trace: "none",
        rows: [
          {
            runId: "run-1",
            workOrderId: "wo-1",
            tier: 2,
            state: "fixing",
            round: 1,
            placement: "waiting",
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
          },
        ],
        hosts: [],
        admission: { active: 0, inFlight: 0, maxActiveRuns: null },
        caps: null,
      },
    },
  };
}
