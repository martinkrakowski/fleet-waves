import { describe, expect, it } from "vitest";
import { loadOrchestratorPresence, loadOrchestrators } from "./live";
import type { LiveEndpointResult } from "../../lib/api-client";

const SESSION = {
  orchestratorId: "orch-1",
  cliKind: "opencode",
  model: "GLM-5.3-Flash",
  host: "host-1",
  projects: ["fleet-v2"],
  claims: ["dispatch-attempt"],
  scopes: ["read"],
  startedAtIso: "2026-11-29T10:00:00.000Z",
  lastHeartbeatIso: "2026-11-29T10:05:00.000Z",
  leaseUntilIso: "2026-11-29T10:10:00.000Z",
  lastPolledRequestsAtIso: "2026-11-29T10:04:00.000Z",
  status: "active",
};

const OK_ENVELOPE = {
  operationId: "op-o1",
  code: "OK",
  result: {
    sessions: [{ session: SESSION, revision: 1, attached: true, attentive: true }],
  },
};

const REFUSED_ENVELOPE = {
  operationId: "op-o2",
  code: "REFUSED",
  result: { sessions: [] },
};

type Reply =
  | { source: "api"; data: unknown }
  | { source: "fixture-fallback"; fallbackReason: string | null };

type OrchestratorQuery = {
  readonly status?: "active" | "retired";
};

function fakeClient(reply: Reply) {
  const queries: OrchestratorQuery[] = [];
  const client = {
    queries,
    fetchOrchestratorList: async <T>(
      query: OrchestratorQuery,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      queries.push(query);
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
        status: 501,
        data: fallback,
        fallbackReason: reply.fallbackReason,
      };
    },
  };
  return client;
}

const now = () => new Date("2026-11-29T12:00:00Z");

describe("loadOrchestrators", () => {
  it("queries {} and lists the parsed sessions", async () => {
    const client = fakeClient({ source: "api", data: OK_ENVELOPE });
    const data = await loadOrchestrators(client, now);

    expect(client.queries).toEqual([{}]);
    expect(data.view).toBe("listed");
    expect(data.source).toBe("api");
    expect(data.fallbackReason).toBeNull();
    expect(data.observedAtIso).toBe("2026-11-29T12:00:00.000Z");
    if (data.view === "listed") {
      expect(data.sessions).toHaveLength(1);
      expect(data.sessions[0]?.orchestratorId).toBe("orch-1");
    }
  });

  it("reports not-configured when the boundary is unconfigured", async () => {
    const data = await loadOrchestrators(
      fakeClient({ source: "fixture-fallback", fallbackReason: "api boundary is not configured" }),
      now,
    );
    expect(data).toEqual({
      view: "not-configured",
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
      observedAtIso: "2026-11-29T12:00:00.000Z",
    });
  });

  it("reports an error with the fallback reason verbatim on failure", async () => {
    const data = await loadOrchestrators(
      fakeClient({ source: "fixture-fallback", fallbackReason: "the api answered 501" }),
      now,
    );
    expect(data).toMatchObject({ view: "error", reason: "the api answered 501" });
  });

  it("reports an error with the answered code for a non-OK envelope", async () => {
    const data = await loadOrchestrators(
      fakeClient({ source: "api", data: REFUSED_ENVELOPE }),
      now,
    );
    expect(data).toMatchObject({
      view: "error",
      reason: "api boundary answered REFUSED for /v1/orchestrators",
    });
  });

  it("reports an error on an unexpected shape", async () => {
    const data = await loadOrchestrators(
      fakeClient({ source: "api", data: { code: "OK", result: {} } }),
      now,
    );
    expect(data).toMatchObject({
      view: "error",
      reason: "api boundary returned an unexpected orchestrators shape for /v1/orchestrators",
    });
  });

  it("reports not-configured when the client lacks the optional reader", async () => {
    const data = await loadOrchestrators({}, now);
    expect(data.view).toBe("not-configured");
  });
});

describe("loadOrchestratorPresence", () => {
  it("queries active sessions and keeps only attached active ones", async () => {
    const envelope = {
      operationId: "op-o3",
      code: "OK",
      result: {
        sessions: [
          { session: SESSION, revision: 1, attached: true, attentive: true },
          { session: SESSION, revision: 2, attached: false, attentive: false },
        ],
      },
    };
    const client = fakeClient({ source: "api", data: envelope });
    const presence = await loadOrchestratorPresence(client, now);

    expect(client.queries).toEqual([{ status: "active" }]);
    expect(presence.status).toBe("read");
    if (presence.status === "read") {
      expect(presence.sessions).toHaveLength(1);
      expect(presence.observedAtIso).toBe("2026-11-29T12:00:00.000Z");
    }
  });

  it("returns not-read when the boundary is unconfigured", async () => {
    const presence = await loadOrchestratorPresence(
      fakeClient({ source: "fixture-fallback", fallbackReason: "api boundary is not configured" }),
      now,
    );
    expect(presence).toEqual({ status: "not-read" });
  });

  it("returns not-read when the client lacks the optional reader", async () => {
    const presence = await loadOrchestratorPresence({});
    expect(presence).toEqual({ status: "not-read" });
  });

  it("returns an error with the reason verbatim on failure", async () => {
    const presence = await loadOrchestratorPresence(
      fakeClient({ source: "fixture-fallback", fallbackReason: "the api answered 501" }),
      now,
    );
    expect(presence).toEqual({ status: "error", reason: "the api answered 501" });
  });

  it("returns an error for a non-OK envelope", async () => {
    const presence = await loadOrchestratorPresence(
      fakeClient({ source: "api", data: REFUSED_ENVELOPE }),
      now,
    );
    expect(presence).toEqual({
      status: "error",
      reason: "api boundary answered REFUSED for /v1/orchestrators",
    });
  });

  it("catches an unexpected throw and never throws", async () => {
    const presence = await loadOrchestratorPresence({
      fetchOrchestratorList: () => {
        throw new Error("client factory");
      },
    });
    expect(presence).toEqual({
      status: "error",
      reason: "the orchestrator presence could not be loaded",
    });
  });
});
