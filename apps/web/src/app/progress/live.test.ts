import { describe, expect, it } from "vitest";
import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../../lib/api-client";
import { loadProgressData, type ProgressData } from "./live";

type JsonRecord = Record<string, unknown>;

const PROGRESS_SHAPE_REASON =
  "api boundary returned an unexpected progress shape for /v1/progress";
const PROJECT_LIST_SHAPE_REASON =
  "api boundary returned an unexpected project list shape for /v1/projects";

function validProject(projectId: string): JsonRecord {
  return {
    projectId,
    displayName: "Project A",
    repository: "example/repo-a",
    designatedDispatcherHost: "host-a",
    policyRevision: "rev-1",
    maxConcurrentLanes: 1,
    runnerCapabilities: {},
    status: "active",
    defaultBranch: null,
    clones: {},
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
    revision: 1,
    updatedAtIso: "2026-11-01T00:00:00.000Z",
  };
}

function projectListEnvelope(projectIds: readonly string[]): JsonRecord {
  return {
    operationId: "op-projects",
    code: "OK",
    result: {
      outcome: "listed",
      profiles: projectIds.map(validProject),
    },
  };
}

function validSource(): JsonRecord {
  return {
    source: "plans",
    repository: null,
    readAtIso: "2026-11-02T09:00:00.000Z",
    status: "read",
  };
}

/** One `read` reading per source the numbers need, as the API answers. */
function validSources(): JsonRecord[] {
  return [
    "plans",
    "work-orders",
    "attempts",
    "runs",
    "declarations",
    "pr-links",
    "merge-records",
    "owner-items",
    "questions",
    "project-profiles",
  ].map((source) => ({ ...validSource(), source }));
}

function notReadSource(): JsonRecord {
  return {
    source: "work-orders",
    repository: null,
    readAtIso: null,
    status: "not-read",
    reason: "unavailable",
  };
}

function validCounts(): JsonRecord {
  return {
    merged: 1,
    inFlight: 0,
    parked: 0,
    queued: 0,
    excluded: 0,
    rollup: 0,
    totalCounted: 1,
  };
}

function validRow(): JsonRecord {
  return {
    featureSetId: "set-a",
    title: "Alpha",
    status: "ready",
    percentDone: 100,
    counts: validCounts(),
    unlinkedMergedCount: 0,
    planIds: ["proj-a/plan-a"],
    notRead: [],
  };
}

function progressEnvelope(progress?: JsonRecord): JsonRecord {
  return {
    operationId: "op-progress",
    code: "OK",
    result: {
      outcome: "read",
      progress: progress ?? {
        schemaVersion: 1,
        readAtIso: "2026-11-02T09:00:00.000Z",
        sources: validSources(),
        complete: true,
        featureSets: [validRow()],
      },
    },
  };
}

function validProgress(): JsonRecord {
  return {
    schemaVersion: 1,
    readAtIso: "2026-11-02T09:00:00.000Z",
    sources: validSources(),
    complete: true,
    featureSets: [validRow()],
  };
}

function mutatedProgress(mutate: (progress: JsonRecord) => void): JsonRecord {
  const progress = validProgress();
  mutate(progress);
  return progressEnvelope(progress);
}

interface RecordedCall {
  readonly path: string;
  readonly url: URL;
}

function composedClient(
  respond: (call: RecordedCall) => unknown,
  status: (call: RecordedCall) => number = () => 200,
): { readonly client: FleetWebApiClient; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = new URL(String(input));
    const call: RecordedCall = { path: url.pathname, url };
    calls.push(call);
    return new Response(JSON.stringify(respond(call)), {
      status: status(call),
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    client: createFleetWebApiClient({
      baseUrl: "http://api.invalid",
      fetchImpl,
    }),
    calls,
  };
}

function fakeClient(options: {
  readonly projectList:
    | { readonly source: "api"; readonly data: unknown }
    | {
        readonly source: "fixture-fallback";
        readonly fallbackReason: string | null;
        readonly status: number | null;
      };
  readonly progress?:
    | { readonly source: "api"; readonly data: unknown }
    | {
        readonly source: "fixture-fallback";
        readonly fallbackReason: string | null;
        readonly status: number | null;
      };
  readonly omitFetchProgress?: boolean;
}) {
  let progressCalls = 0;
  const client = {
    fetchProjectList: async <T>(
      _query: { readonly status?: "active" | "retired" },
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (options.projectList.source === "api") {
        return {
          source: "api",
          status: 200,
          data: options.projectList.data as T,
          fallbackReason: null,
        };
      }
      return {
        source: "fixture-fallback",
        status: options.projectList.status,
        data: fallback,
        fallbackReason: options.projectList.fallbackReason,
      };
    },
    ...(options.omitFetchProgress === true
      ? {}
      : {
          fetchProgress: async <T>(
            _projectIds: readonly string[],
            fallback: T,
          ): Promise<LiveEndpointResult<T>> => {
            progressCalls += 1;
            const reply = options.progress;
            if (reply === undefined || reply.source === "fixture-fallback") {
              return {
                source: "fixture-fallback",
                status: reply?.status ?? null,
                data: fallback,
                fallbackReason: reply?.fallbackReason ?? null,
              };
            }
            return {
              source: "api",
              status: 200,
              data: reply.data as T,
              fallbackReason: null,
            };
          },
        }),
  };
  return {
    client,
    progressCalls: () => progressCalls,
  };
}

function expectNotRead(data: ProgressData, reason?: string): void {
  expect(data.view).toBe("not-read");
  if (data.view === "not-read") {
    expect(typeof data.reason).toBe("string");
    expect(data.reason.length).toBeGreaterThan(0);
    if (reason !== undefined) {
      expect(data.reason).toBe(reason);
    }
  }
}

describe("loadProgressData", () => {
  it("loads active project ids then decodes GET /v1/progress listed, stale, and empty states", async () => {
    let answer: unknown = progressEnvelope();
    const { client, calls } = composedClient((call) =>
      call.path === "/v1/projects"
        ? projectListEnvelope(["proj-a", "proj-b"])
        : answer,
    );

    const listed = await loadProgressData(client);
    expect(calls).toHaveLength(2);
    expect(calls[0].path).toBe("/v1/projects");
    expect(calls[0].url.searchParams.get("status")).toBe("active");
    expect(calls[1].path).toBe("/v1/progress");
    expect(calls[1].url.searchParams.getAll("projectIds")).toEqual([
      "proj-a",
      "proj-b",
    ]);
    expect(listed.view).toBe("listed");
    if (listed.view === "listed") {
      expect(listed.stale).toBe(false);
      expect(listed.progress).toEqual({
        schemaVersion: 1,
        readAtIso: "2026-11-02T09:00:00.000Z",
        sources: validSources().map((source) => ({ ...source, reason: null })),
        complete: true,
        featureSets: [
          {
            ...validRow(),
            notRead: [],
          },
        ],
      });
    }

    answer = mutatedProgress((progress) => {
      progress.complete = false;
    });
    const incomplete = await loadProgressData(client);
    expect(incomplete.view).toBe("listed");
    if (incomplete.view === "listed") {
      expect(incomplete.stale).toBe(true);
    }

    answer = mutatedProgress((progress) => {
      progress.featureSets = [
        {
          ...validRow(),
          status: "not-read",
          percentDone: null,
          counts: null,
          unlinkedMergedCount: null,
          featureSetId: null,
          notRead: [notReadSource()],
        },
      ];
    });
    const partial = await loadProgressData(client);
    expect(partial.view).toBe("listed");
    if (partial.view === "listed") {
      expect(partial.stale).toBe(true);
      expect(partial.progress.featureSets[0].percentDone).toBeNull();
      expect(partial.progress.featureSets[0].counts).toBeNull();
      expect(partial.progress.featureSets[0].unlinkedMergedCount).toBeNull();
      expect(partial.progress.featureSets[0].featureSetId).toBeNull();
      expect(partial.progress.featureSets[0].notRead).toEqual([
        { ...notReadSource(), reason: "unavailable" },
      ]);
    }

    answer = progressEnvelope({
      ...validProgress(),
      complete: true,
      featureSets: [],
    });
    expect(await loadProgressData(client)).toEqual({
      view: "empty",
      stale: false,
    });

    answer = progressEnvelope({
      ...validProgress(),
      complete: false,
      featureSets: [],
    });
    expect(await loadProgressData(client)).toEqual({
      view: "empty",
      stale: true,
    });

    answer = progressEnvelope({
      ...validProgress(),
      complete: true,
      sources: [notReadSource()],
      featureSets: [],
    });
    expect(await loadProgressData(client)).toEqual({
      view: "empty",
      stale: true,
    });
  });

  it("returns not-read without calling fetchProgress when project list is a fallback, and on rejected or malformed progress envelopes", async () => {
    const fallback = fakeClient({
      projectList: {
        source: "fixture-fallback",
        fallbackReason: "api boundary is not configured",
        status: null,
      },
      progress: { source: "api", data: progressEnvelope() },
    });
    expectNotRead(
      await loadProgressData(fallback.client),
      "api boundary is not configured",
    );
    expect(fallback.progressCalls()).toBe(0);

    const rejected = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      progress: {
        source: "api",
        data: {
          operationId: "op-1",
          code: "OK",
          result: { outcome: "rejected", reason: "invalid-request" },
        },
      },
    });
    expectNotRead(await loadProgressData(rejected.client), "invalid-request");
    expect(rejected.progressCalls()).toBe(1);

    const malformed: unknown[] = [
      null,
      { code: "OK", result: {} },
      { operationId: "op-1", code: "OK", result: { outcome: "unknown" } },
      {
        operationId: "op-1",
        code: "OK",
        result: { outcome: "rejected", reason: 7 },
      },
      progressEnvelope({ ...validProgress(), extra: "unexpected" }),
      progressEnvelope({ ...validProgress(), schemaVersion: 2 }),
      progressEnvelope({ ...validProgress(), complete: "true" }),
      progressEnvelope({ ...validProgress(), sources: "not-array" }),
      progressEnvelope({ ...validProgress(), featureSets: null }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        delete row.notRead;
      }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        row.notRead = null;
      }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        row.status = "unknown";
      }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        row.percentDone = Number.NaN;
      }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        (row.counts as JsonRecord).merged = -1;
      }),
      mutatedProgress((progress) => {
        const row = (progress.featureSets as JsonRecord[])[0];
        row.planIds = [7];
      }),
      mutatedProgress((progress) => {
        progress.featureSets = [
          {
            ...validRow(),
            status: "not-read",
            percentDone: 50,
            counts: null,
            unlinkedMergedCount: null,
            notRead: [notReadSource()],
          },
        ];
      }),
      mutatedProgress((progress) => {
        progress.featureSets = [
          {
            ...validRow(),
            status: "not-read",
            percentDone: null,
            counts: validCounts(),
            unlinkedMergedCount: null,
            notRead: [notReadSource()],
          },
        ];
      }),
    ];
    for (const envelope of malformed) {
      const client = fakeClient({
        projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
        progress: { source: "api", data: envelope },
      });
      expectNotRead(
        await loadProgressData(client.client),
        PROGRESS_SHAPE_REASON,
      );
    }

    const wrongCode = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      progress: {
        source: "api",
        data: { operationId: "op-1", code: "INVALID_REQUEST", result: null },
      },
    });
    expectNotRead(
      await loadProgressData(wrongCode.client),
      "api boundary answered INVALID_REQUEST for /v1/progress",
    );
  });

  it("marks a view stale when a source the numbers need is missing or unread, and only then", async () => {
    const staleFor = async (
      sources: JsonRecord[],
      featureSets: JsonRecord[],
    ): Promise<unknown> => {
      const { client } = fakeClient({
        projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
        progress: {
          source: "api",
          data: progressEnvelope({
            ...validProgress(),
            sources,
            complete: true,
            featureSets,
          }),
        },
      });
      const data = await loadProgressData(client);
      return data.view === "not-read" ? data : [data.view, data.stale];
    };
    const unread = (source: string): JsonRecord => ({
      ...notReadSource(),
      source,
    });

    expect(await staleFor([], [validRow()])).toEqual(["listed", true]);
    expect(await staleFor([], [])).toEqual(["empty", true]);
    for (const required of validSources()) {
      const name = String(required.source);
      const others = validSources().filter((one) => one.source !== name);
      expect(await staleFor(others, [validRow()]), name).toEqual([
        "listed",
        true,
      ]);
      expect(
        await staleFor([...others, unread(name)], [validRow()]),
        name,
      ).toEqual(["listed", true]);
      expect(
        await staleFor([...validSources(), unread(name)], [validRow()]),
        name,
      ).toEqual(["listed", true]);
    }
    expect(
      await staleFor([...validSources(), unread("attention")], [validRow()]),
    ).toEqual(["listed", false]);
  });

  it("returns empty without calling fetchProgress for an empty live active project list", async () => {
    const { client, calls } = composedClient((call) =>
      call.path === "/v1/projects"
        ? projectListEnvelope([])
        : progressEnvelope(),
    );

    expect(await loadProgressData(client)).toEqual({
      view: "empty",
      stale: false,
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [100, false],
    [101, true],
  ])("passes at most 100 of %i active project ids and marks a cut view stale", async (count, stale) => {
    const ids = Array.from(
      { length: count },
      (_unused, index) => `proj-${index}`,
    );
    const { client, calls } = composedClient((call) =>
      call.path === "/v1/projects"
        ? projectListEnvelope(ids)
        : progressEnvelope(),
    );

    const data = await loadProgressData(client);
    expect(data).toMatchObject({ view: "listed", stale });
    expect(calls[1].url.searchParams.getAll("projectIds")).toHaveLength(100);
    expect(calls[1].url.searchParams.getAll("projectIds")[0]).toBe("proj-0");
    expect(calls[1].url.searchParams.getAll("projectIds")[99]).toBe("proj-99");
  });

  it("answers not-read when the client itself rejects", async () => {
    const reason = "reading the progress view failed";
    const rejecting = async (): Promise<never> => {
      throw new Error("client failure");
    };
    expectNotRead(
      await loadProgressData({ fetchProjectList: rejecting }),
      reason,
    );
    const { client } = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
    });
    expectNotRead(
      await loadProgressData({
        fetchProjectList: client.fetchProjectList,
        fetchProgress: rejecting,
      }),
      reason,
    );
  });

  it("returns not-read on a missing reader, a fallback project list shape, or a failed progress read", async () => {
    const missing = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      omitFetchProgress: true,
    });
    expectNotRead(await loadProgressData(missing.client));
    expect(missing.progressCalls()).toBe(0);

    const badProjects = fakeClient({
      projectList: {
        source: "api",
        data: { code: "OK", result: { outcome: "listed", profiles: [{}] } },
      },
      progress: { source: "api", data: progressEnvelope() },
    });
    expectNotRead(
      await loadProgressData(badProjects.client),
      PROJECT_LIST_SHAPE_REASON,
    );
    expect(badProjects.progressCalls()).toBe(0);

    const failed = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      progress: {
        source: "fixture-fallback",
        fallbackReason:
          "api boundary returned 501 NOT_IMPLEMENTED for /v1/progress",
        status: 501,
      },
    });
    expectNotRead(
      await loadProgressData(failed.client),
      "api boundary returned 501 NOT_IMPLEMENTED for /v1/progress",
    );
    expect(failed.progressCalls()).toBe(1);
  });

  it("returns not-read on HTTP and transport failures through the composed client", async () => {
    const refused = composedClient(
      (call) =>
        call.path === "/v1/projects"
          ? projectListEnvelope(["proj-a"])
          : progressEnvelope(),
      (call) => (call.path === "/v1/progress" ? 500 : 200),
    );
    expectNotRead(
      await loadProgressData(refused.client),
      "api boundary returned 500 for /v1/progress?projectIds=proj-a",
    );

    const fetchImpl = (async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/projects") {
        return new Response(JSON.stringify(projectListEnvelope(["proj-a"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("fetch failed");
    }) as typeof fetch;
    const client = createFleetWebApiClient({
      baseUrl: "http://api.invalid",
      fetchImpl,
    });
    expectNotRead(await loadProgressData(client));
    expect(await loadProgressData()).toEqual({
      view: "not-read",
      reason: "api boundary is not configured",
    });
  });

  it("accepts an ungrouped row and optional source reason, and never throws on hostile input", async () => {
    const poison: JsonRecord = {};
    Object.defineProperty(poison, "__proto__", {
      value: "polluted",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const hostile = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      progress: { source: "api", data: poison },
    });
    expectNotRead(
      await loadProgressData(hostile.client),
      PROGRESS_SHAPE_REASON,
    );

    const accessorClient = {
      fetchProjectList: async <T>(
        _query: { readonly status?: "active" | "retired" },
        _fallback: T,
      ): Promise<LiveEndpointResult<T>> =>
        ({
          source: "api",
          status: 200,
          data: projectListEnvelope(["proj-a"]) as T,
          fallbackReason: null,
        }) as LiveEndpointResult<T>,
      fetchProgress: async <T>(): Promise<LiveEndpointResult<T>> => {
        const endpoint = {
          status: 200,
          data: progressEnvelope() as T,
          fallbackReason: null,
        };
        Object.defineProperty(endpoint, "source", {
          enumerable: true,
          get: () => {
            throw new Error("getter must not run");
          },
        });
        return endpoint as unknown as LiveEndpointResult<T>;
      },
    };
    expectNotRead(
      await loadProgressData(accessorClient),
      PROGRESS_SHAPE_REASON,
    );

    const throwingProxy = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("proxy trap");
        },
      },
    );
    const proxyClient = {
      fetchProjectList: async <T>(): Promise<LiveEndpointResult<T>> =>
        throwingProxy as LiveEndpointResult<T>,
      fetchProgress: async <T>(): Promise<LiveEndpointResult<T>> =>
        throwingProxy as LiveEndpointResult<T>,
    };
    expectNotRead(
      await loadProgressData(proxyClient),
      PROJECT_LIST_SHAPE_REASON,
    );

    const ungrouped = fakeClient({
      projectList: { source: "api", data: projectListEnvelope(["proj-a"]) },
      progress: {
        source: "api",
        data: mutatedProgress((progress) => {
          progress.featureSets = [
            {
              ...validRow(),
              featureSetId: null,
              status: "no-units",
              percentDone: null,
              counts: null,
              unlinkedMergedCount: null,
              planIds: [],
              notRead: [],
            },
          ];
        }),
      },
    });
    const data = await loadProgressData(ungrouped.client);
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.progress.featureSets[0].featureSetId).toBeNull();
      expect(data.progress.sources[0]).toEqual({
        ...validSource(),
        reason: null,
      });
      expect(data.stale).toBe(false);
    }
  });
});
