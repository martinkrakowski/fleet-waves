import { describe, expect, it } from "vitest";
import { loadSeats, type SeatsQuery } from "./live";
import type { LiveEndpointResult } from "../../lib/api-client";

const OK_CATALOG = {
  code: "OK",
  result: {
    outcome: "ok",
    catalog: {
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
      chains: {
        "first-pass": [{ seatId: "fp-a" }],
        fix: [{ seatId: "fp-a" }],
        review: [],
        "high-risk-reviewer": [],
      },
    },
    plan: { version: 1 },
    unhealthySeatIds: [],
    policy: {
      seats: { rotate: ["first-pass"], cooldownMinutes: 30, observationCooldownMinutes: 10 },
    },
  },
};

const SELECTED_NEXT = {
  code: "OK",
  result: {
    asOfIso: "2026-11-01T10:00:00Z",
    input: { projectId: "fleet-v2", role: "fix" },
    outcome: "selected",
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
    fallbackChain: [],
    skipped: [],
    ticket: { read: 41, revision: 41, advisory: true },
    startingSeatLine: null,
  },
};

type CatalogReply =
  | { source: "api"; data: unknown }
  | {
      source: "fixture-fallback";
      fallbackReason: string | null;
      status: number | null;
    };

type NextReply =
  | { source: "api"; data: unknown }
  | {
      source: "fixture-fallback";
      fallbackReason: string | null;
      status: number | null;
    };

function apiReply(data: unknown): CatalogReply {
  return { source: "api", data };
}

function fallbackReply(
  fallbackReason: string,
  status: number | null,
): CatalogReply {
  return { source: "fixture-fallback", fallbackReason, status };
}

interface FakeClient {
  fetchSeatCatalog?: <T>(fallback: T) => Promise<LiveEndpointResult<T>>;
  fetchSeatNext?: <T>(
    query: unknown,
    fallback: T,
  ) => Promise<LiveEndpointResult<T>>;
}

function fakeClient(
  reply: CatalogReply,
  nextReply?: NextReply,
): FakeClient {
  return {
    fetchSeatCatalog: async <T>(fallback: T): Promise<LiveEndpointResult<T>> => {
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
    ...(nextReply === undefined
      ? {}
      : {
          fetchSeatNext: async <T>(
            _query: unknown,
            fallback: T,
          ): Promise<LiveEndpointResult<T>> => {
            if (nextReply.source === "api") {
              return {
                source: "api",
                status: 200,
                data: nextReply.data as T,
                fallbackReason: null,
              };
            }
            return {
              source: "fixture-fallback",
              status: nextReply.status,
              data: fallback,
              fallbackReason: nextReply.fallbackReason,
            };
          },
        }),
  };
}

const NO_QUERY: SeatsQuery = {};

describe("loadSeats", () => {
  const now = () => new Date("2026-11-01T12:00:00Z");

  it("returns not-configured when fetchSeatCatalog is omitted", async () => {
    const data = await loadSeats(NO_QUERY, {}, now);
    expect(data).toEqual({
      view: "not-configured",
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
      observedAtIso: "2026-11-01T12:00:00.000Z",
    });
  });

  it("reports not-configured for empty-base-url fallback", async () => {
    const data = await loadSeats(
      NO_QUERY,
      fakeClient(fallbackReply("api boundary is not configured", null)),
      now,
    );
    expect(data.view).toBe("not-configured");
    expect(data.fallbackReason).toBe("api boundary is not configured");
  });

  it("reports not-configured on 501 NOT_IMPLEMENTED", async () => {
    const data = await loadSeats(
      NO_QUERY,
      fakeClient(
        fallbackReply(
          "api boundary returned 501 NOT_IMPLEMENTED for /v1/seats",
          501,
        ),
      ),
      now,
    );
    expect(data.view).toBe("not-configured");
    expect(data.fallbackReason).toBe("api boundary is not configured");
  });

  it("returns error with fallbackReason when catalog read fails", async () => {
    const data = await loadSeats(
      NO_QUERY,
      fakeClient(fallbackReply("api boundary returned 500 for /v1/seats", 500)),
      now,
    );
    expect(data).toEqual({
      view: "error",
      reason: "api boundary returned 500 for /v1/seats",
      source: "fixture-fallback",
      fallbackReason: "api boundary returned 500 for /v1/seats",
      observedAtIso: "2026-11-01T12:00:00.000Z",
    });
  });

  it("returns error when catalog envelope is malformed", async () => {
    const notOk = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply({ code: "INVALID_REQUEST", result: null })),
      now,
    );
    expect(notOk.view).toBe("error");
    if (notOk.view === "error") {
      expect(notOk.reason).toBe("api boundary answered INVALID_REQUEST for /v1/seats");
    }

    const badShape = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply({ code: "OK", result: { outcome: "nope" } })),
      now,
    );
    expect(badShape.view).toBe("error");
    if (badShape.view === "error") {
      expect(badShape.reason).toBe(
        "api boundary returned an unexpected seat catalog shape for /v1/seats",
      );
    }
  });

  it("returns error without invoking a throwing code accessor", async () => {
    const envelope: Record<string, unknown> = JSON.parse(
      JSON.stringify(OK_CATALOG),
    );
    Object.defineProperty(envelope, "code", {
      get() {
        throw new Error("code getter must never be invoked");
      },
    });
    const data = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply(envelope)),
      now,
    );
    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toBe(
        "api boundary returned an unexpected seat catalog shape for /v1/seats",
      );
    }
  });

  it("returns absent and unknown states from loadSeats", async () => {
    const absent = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply({ code: "OK", result: { outcome: "absent" } })),
      now,
    );
    expect(absent.view).toBe("absent");

    const unknown = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply({ code: "OK", result: { outcome: "unknown" } })),
      now,
    );
    expect(unknown.view).toBe("unknown");
  });

  it("lists the catalog with no preview slot when no project is named", async () => {
    const data = await loadSeats(
      NO_QUERY,
      fakeClient(apiReply(OK_CATALOG)),
      now,
    );
    expect(data.view).toBe("listed");
    expect(data.source).toBe("api");
    expect(data.fallbackReason).toBeNull();
    expect(data.observedAtIso).toBe("2026-11-01T12:00:00.000Z");
    if (data.view === "listed") {
      expect(data.catalog.seats.map((seat) => seat.id)).toEqual(["fp-a"]);
      expect(data.preview).toEqual({ status: "none" });
    }
  });

  it("maps HTTP 400 preview response to refused", async () => {
    const data = await loadSeats(
      { projectId: "fleet-v2", role: "fix" },
      fakeClient(
        apiReply(OK_CATALOG),
        fallbackReply(
          "api boundary returned 400 for /v1/seats/next?projectId=fleet-v2&role=fix",
          400,
        ),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.preview).toEqual({
        status: "refused",
        reason:
          "api boundary returned 400 for /v1/seats/next?projectId=fleet-v2&role=fix",
      });
    }
  });

  it("degrades preview to unavailable when fetchSeatNext fails", async () => {
    const data = await loadSeats(
      { projectId: "fleet-v2", role: "fix" },
      fakeClient(
        apiReply(OK_CATALOG),
        fallbackReply("api boundary returned 500 for /v1/seats/next", 500),
      ),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.preview).toEqual({
        status: "unavailable",
        reason: "api boundary returned 500 for /v1/seats/next",
      });
    }
  });

  it("degrades preview to unavailable when the preview payload is malformed", async () => {
    const data = await loadSeats(
      { projectId: "fleet-v2", role: "fix" },
      fakeClient(apiReply(OK_CATALOG), apiReply({ code: "OK", result: {} })),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.preview).toEqual({
        status: "unavailable",
        reason:
          "api boundary returned an unexpected seat preview shape for /v1/seats/next",
      });
    }
  });

  it("carries the ready preview beside the listed catalog", async () => {
    const data = await loadSeats(
      { projectId: "fleet-v2", role: "fix" },
      fakeClient(apiReply(OK_CATALOG), apiReply(SELECTED_NEXT)),
      now,
    );
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.preview).toEqual({
        status: "ready",
        next: expect.objectContaining({ outcome: "selected" }),
      });
    }
  });
});
