import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConductor, loadRunDetail } from "./live";
import type { LiveEndpointResult } from "../../lib/api-client";

const FIXTURE_PATH = join(
  import.meta.dirname,
  "../../../../api/server/wiring/__tests__/fixtures/v1-runs.recorded.json",
);
const RECORDED: unknown = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));

const PASSES_FIXTURE_PATH = join(
  import.meta.dirname,
  "../../../../api/test/fixtures/v1-runs-passes.json",
);
const PASSES_RECORDED: unknown = JSON.parse(
  readFileSync(PASSES_FIXTURE_PATH, "utf8"),
);

const EMPTY_PASSES = {
  code: "OK",
  result: {
    outcome: "listed",
    store: "readable",
    passes: [],
    total: 0,
    truncated: false,
  },
};

const EMPTY_FINDINGS = {
  operationId: "op-findings",
  code: "OK",
  result: {
    outcome: "listed",
    store: "readable",
    findings: [],
    total: 0,
    truncated: false,
  },
};

const FINDING = {
  findingId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  kind: "leaked-slot",
  subject: "attempt-1",
  action: "repair",
  state: "open",
  sightings: 2,
  firstSightingIso: "2026-10-13T14:02:10.000Z",
  lastSightingIso: null,
  revision: 1,
};

type Reply =
  | { source: "api"; data: unknown }
  | {
      source: "fixture-fallback";
      fallbackReason: string | null;
      status: number | null;
    };

type PassReply =
  | { source: "api"; data: unknown }
  | {
      source: "fixture-fallback";
      fallbackReason: string | null;
      status: number | null;
    };

function apiReply(data: unknown): Reply {
  return { source: "api", data };
}

function fallbackReply(fallbackReason: string, status: number | null): Reply {
  return { source: "fixture-fallback", fallbackReason, status };
}

function fakeClient(
  reply: Reply,
  passReply?: PassReply,
  findingsReply?: PassReply,
) {
  const passes = passReply ?? apiReply(EMPTY_PASSES);
  const findings = findingsReply ?? apiReply(EMPTY_FINDINGS);
  return {
    fetchRunSchedule: async <T>(fallback: T): Promise<LiveEndpointResult<T>> => {
      if (reply.source === "api") {
        return {
          source: "api",
          status: 200,
          data: reply.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: reply.status,
        data: fallback,
        fallbackReason: reply.fallbackReason,
      };
    },
    fetchConductorPasses: async <T>(
      _query: { readonly limit?: number },
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (passes.source === "api") {
        return {
          source: "api",
          status: 200,
          data: passes.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: passes.status,
        data: fallback,
        fallbackReason: passes.fallbackReason,
      };
    },
    fetchReaperFindings: async <T>(
      _query: { readonly limit?: number },
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (findings.source === "api") {
        return {
          source: "api",
          status: 200,
          data: findings.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: findings.status,
        data: fallback,
        fallbackReason: findings.fallbackReason,
      };
    },
  };
}

type RunDetailReply =
  | { readonly source: "api"; readonly data: unknown }
  | {
      readonly source: "fixture-fallback";
      readonly fallbackReason: string;
      readonly status: number | null;
    };

function apiDetailReply(data: unknown): RunDetailReply {
  return { source: "api", data };
}

function fallbackDetailReply(
  fallbackReason: string,
  status: number | null,
): RunDetailReply {
  return { source: "fixture-fallback", fallbackReason, status };
}

function runDetailClient(reply: RunDetailReply) {
  return {
    fetchRunDetail: async <T>(
      _runId: string,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (reply.source === "api") {
        return {
          source: "api",
          status: 200,
          data: reply.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: reply.status,
        data: fallback,
        fallbackReason: reply.fallbackReason,
      };
    },
  };
}

const RUN_CARD = (
  RECORDED as { result: { runs: Record<string, unknown>[] } }
).result.runs[0];

function detailEnvelope(): unknown {
  return {
    code: "OK",
    result: {
      outcome: "listed",
      halt: "clear",
      driverLeaseLapsed: false,
      run: RUN_CARD,
      journal: [],
      journalTruncated: false,
    },
  };
}

describe("loadConductor", () => {
  const now = () => new Date("2026-10-31T12:00:00Z");

  it("reports not-configured for an empty-base-url fallback", async () => {
    const data = await loadConductor(
      fakeClient(
        fallbackReply("api boundary is not configured", null),
        fallbackReply("api boundary is not configured", null),
      ),
      now,
    );
    expect(data.view).toBe("not-configured");
    expect(data.fallbackReason).toBe("api boundary is not configured");
  });

  it("reports not-configured for a 501 fallback so refresh stops", async () => {
    const data = await loadConductor(
      fakeClient(
        fallbackReply(
          "api boundary returned 501 NOT_IMPLEMENTED for /v1/runs",
          501,
        ),
        fallbackReply(
          "api boundary returned 501 NOT_IMPLEMENTED for /v1/runs/passes",
          501,
        ),
      ),
      now,
    );
    expect(data.view).toBe("not-configured");
    expect(data.fallbackReason).toBe("api boundary is not configured");
  });

  it("reports not-configured when the passes reader is absent", async () => {
    const onlySchedule = {
      fetchRunSchedule: async <T>(
        _fallback: T,
      ): Promise<LiveEndpointResult<T>> => ({
        source: "api",
        status: 200,
        data: RECORDED as T,
        fallbackReason: null,
      }),
    };
    const data = await loadConductor(onlySchedule, now);
    expect(data.view).toBe("not-configured");
  });

  it("reports an error with the reason for a 500 fallback", async () => {
    const data = await loadConductor(
      fakeClient(fallbackReply("api boundary returned 500 for /v1/runs", 500)),
      now,
    );
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe("api boundary returned 500 for /v1/runs");
    }
  });

  it("reports the envelope code for a non-OK api answer", async () => {
    const data = await loadConductor(
      fakeClient(apiReply({ code: "NOT_FOUND" })),
      now,
    );
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe("api boundary answered NOT_FOUND for /v1/runs");
    }
  });

  it("reports an unexpected shape for an unreadable OK answer", async () => {
    const data = await loadConductor(
      fakeClient(apiReply({ code: "OK", result: {} })),
      now,
    );
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe(
        "api boundary returned an unexpected schedule shape for /v1/runs",
      );
    }
  });

  it("lists the recorded fixture envelope", async () => {
    const data = await loadConductor(
      fakeClient(apiReply(RECORDED), apiReply(PASSES_RECORDED)),
      now,
    );
    expect(data.view).toBe("listed");
    expect(data.source).toBe("api");
    expect(data.fallbackReason).toBeNull();
    expect(data.observedAtIso).toBe("2026-10-31T12:00:00.000Z");
    if (data.view === "listed") {
      expect(data.schedule.rows.length).toBe(2);
      expect(data.passes.total).toBe(2);
      expect(data.passes.passes.map((pass) => pass.passId)).toEqual([
        "pass-0002",
        "pass-0001",
      ]);
    }
  });

  it("reports unreadable passes when the passes read is a 500 fallback", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply(RECORDED),
        fallbackReply("api boundary returned 500 for /v1/runs/passes", 500),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.passes).toEqual({
        store: "unreadable",
        passes: [],
        total: 0,
        truncated: false,
      });
    }
  });

  it("reports unreadable passes when the parser refuses the envelope", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply(RECORDED),
        apiReply({ code: "OK", result: { outcome: "listed", store: "nope" } }),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.passes).toEqual({
        store: "unreadable",
        passes: [],
        total: 0,
        truncated: false,
      });
    }
  });

  it("lists the run board cards from the recorded envelope", async () => {
    const data = await loadConductor(
      fakeClient(apiReply(RECORDED)),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.runs).toHaveLength(3);
      expect(data.runs[0]?.runId).toBe("run-01JB0000000000000000000000");
      expect(data.runsTruncated).toBe(false);
    }
  });

  it("surfaces unknown store outcome without falling back to empty", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply({
          code: "OK",
          result: { outcome: "unknown", reason: "store-unreadable" },
        }),
      ),
      now,
    );
    expect(data.view).toBe("unknown");
    if (data.view === "unknown") {
      expect(data.reason).toBe("store-unreadable");
    }
  });

  it("reports an error when the run board is malformed", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply({
          code: "OK",
          result: { outcome: "listed", runs: "nope" },
        }),
      ),
      now,
    );
    expect(data.view).toBe("error");
  });

  it("shows unreadable when the read fails", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply(RECORDED),
        apiReply(EMPTY_PASSES),
        fallbackReply("api boundary returned 500 for /v1/reaper/findings", 500),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.findings).toEqual({
        store: "unreadable",
        findings: [],
        total: 0,
        truncated: false,
        reason: "unreadable",
        summary: null,
      });
    }
  });

  it("shows unreadable when the findings envelope does not parse", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply(RECORDED),
        apiReply(EMPTY_PASSES),
        apiReply({ code: "OK", result: { outcome: "listed", store: "mystery" } }),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.findings.store).toBe("unreadable");
      expect(data.findings.findings).toEqual([]);
    }
  });

  it("lists open findings from the envelope", async () => {
    const data = await loadConductor(
      fakeClient(
        apiReply(RECORDED),
        apiReply(EMPTY_PASSES),
        apiReply({
          operationId: "op-findings",
          code: "OK",
          result: {
            outcome: "listed",
            store: "readable",
            findings: [FINDING],
            total: 1,
            truncated: false,
          },
        }),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.findings).toEqual({
        store: "readable",
        findings: [FINDING],
        total: 1,
        truncated: false,
        summary: null,
      });
    }
  });
});

describe("loadRunDetail", () => {
  const now = () => new Date("2026-10-31T12:00:00Z");

  it("refuses empty run id in loadRunDetail", async () => {
    const data = await loadRunDetail("   ", runDetailClient(apiDetailReply(detailEnvelope())), now);
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe("run id is required");
    }
  });

  it("reports not-configured for an empty-base-url fallback in loadRunDetail", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(
        fallbackDetailReply("api boundary is not configured", null),
      ),
      now,
    );
    expect(data.view).toBe("not-configured");
  });

  it("reports not-configured when fetchRunDetail is absent", async () => {
    const data = await loadRunDetail("run-1", {}, now);
    expect(data.view).toBe("not-configured");
  });

  it("reports not-configured for 501 fallback in loadRunDetail", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(
        fallbackDetailReply("api boundary returned 501 NOT_IMPLEMENTED", 501),
      ),
      now,
    );
    expect(data.view).toBe("not-configured");
  });

  it("reports error with fallbackReason on 500 or offline fallback in loadRunDetail", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(fallbackDetailReply("api boundary returned 500", 500)),
      now,
    );
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe("api boundary returned 500");
    }
  });

  it("reports not-found when GET /v1/runs/:id returns HTTP 404", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(
        fallbackDetailReply("api boundary returned 404 for /v1/runs/run-1", 404),
      ),
      now,
    );
    expect(data.view).toBe("not-found");
  });

  it("lists the run detail with its journal", async () => {
    const data = await loadRunDetail(
      "run-01JB0000000000000000000000",
      runDetailClient(apiDetailReply(detailEnvelope())),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.run.runId).toBe("run-01JB0000000000000000000000");
      expect(data.journal).toEqual([]);
      expect(data.journalTruncated).toBe(false);
    }
  });

  it("surfaces unknown store outcome for the detail", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(
        apiDetailReply({
          code: "OK",
          result: { outcome: "unknown", reason: "store-unreadable" },
        }),
      ),
      now,
    );
    expect(data.view).toBe("unknown");
    if (data.view === "unknown") {
      expect(data.reason).toBe("store-unreadable");
    }
  });

  it("reports an error for a malformed detail envelope", async () => {
    const data = await loadRunDetail(
      "run-1",
      runDetailClient(apiDetailReply({ code: "OK", result: {} })),
      now,
    );
    expect(data.view).toBe("error");
  });
});
