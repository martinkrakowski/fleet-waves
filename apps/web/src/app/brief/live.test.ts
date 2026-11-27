import { describe, expect, it } from "vitest";
import { briefDataFromEnvelope, loadBriefData } from "./live";
import { WORK_ORDER_BRIEF_LIST_FIXTURE } from "./fixture";

describe("loadBriefData", () => {
  it("loadBriefData returns not-configured until A-WO is wired", async () => {
    const data = await loadBriefData();
    expect(data.view).toBe("not-configured");
    expect(data).toEqual({
      view: "not-configured",
      reason: "GET /v1/work-orders is not served yet",
    });
  });

  it("loadBriefData ignores the requested selection and reads nothing", async () => {
    const data = await loadBriefData("wo-0144");
    expect(data.view).toBe("not-configured");
  });
});

describe("briefDataFromEnvelope", () => {
  const envelope = {
    code: "OK",
    result: { entries: WORK_ORDER_BRIEF_LIST_FIXTURE.entries },
  };

  it("maps a valid envelope to the listed view with the requested selection", () => {
    const data = briefDataFromEnvelope(envelope, "wo-0145");
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.entries).toHaveLength(2);
      expect(data.selectedId).toBe("wo-0145");
    }
  });

  it("falls back to the first entry when no selection is requested", () => {
    const data = briefDataFromEnvelope(envelope);
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.selectedId).toBe("wo-0144");
    }
  });

  it("briefDataFromEnvelope returns empty for an empty entries list", () => {
    const empty = { code: "OK", result: { entries: [] } };
    expect(briefDataFromEnvelope(empty)).toEqual({ view: "empty" });
  });

  it("briefDataFromEnvelope returns error with code on non-OK envelope", () => {
    expect(briefDataFromEnvelope({ code: "INTERNAL_ERROR", result: {} })).toEqual({
      view: "error",
      reason: "api boundary answered INTERNAL_ERROR for /v1/work-orders",
    });
  });

  it("briefDataFromEnvelope returns error on malformed envelope", () => {
    const reason = "api boundary returned an unexpected work-orders shape";
    for (const value of [
      null,
      undefined,
      42,
      "envelope",
      [],
      { code: "OK" },
      { code: 7, result: envelope.result },
      { code: "OK", result: { entries: "many" } },
      { code: "OK", result: { entries: [{ workOrder: {} }] } },
    ]) {
      const data = briefDataFromEnvelope(value);
      expect(data.view).toBe("error");
      if (data.view === "error") {
        expect(data.reason).toBe(reason);
      }
    }
  });
});
