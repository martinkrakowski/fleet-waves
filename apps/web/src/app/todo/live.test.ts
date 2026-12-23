import { describe, expect, it } from "vitest";
import {
  createFleetWebApiClient,
  type LiveEndpointResult,
} from "../../lib/api-client";
import {
  DEFAULT_TODO_FILTER,
  readTodoEntry,
  todoUnreadSources,
  todoViewModel,
} from "./todo-model";
import { loadTodoData, type TodoData } from "./live";

type JsonRecord = Record<string, unknown>;

const CONFIGURED_REASON =
  "api boundary is not configured or GET /v1/todo is not served";
const SHAPE_REASON =
  "api boundary returned an unexpected todo shape for /v1/todo";

function validEntry(): JsonRecord {
  return {
    origin: "owner-item",
    id: "item-1",
    projectId: "project-a",
    kind: "merge",
    subject: "merge the example lane",
    sinceIso: "2026-11-01T08:00:00.000Z",
    ageDays: 1,
    gating: false,
    gatesLanes: [],
    namesLanes: [],
    questionIds: [],
    closedBy: "merge-observed",
    commands: [],
  };
}

function validCounts(): JsonRecord {
  return { total: 1, gating: 0, yours: 0, clearsItself: 1 };
}

function validSource(): JsonRecord {
  return {
    source: "owner-items",
    repository: null,
    readAtIso: "2026-11-02T09:00:00.000Z",
    status: "read",
    reason: null,
  };
}

function validEnvelope(): JsonRecord {
  return {
    operationId: "op-1",
    code: "OK",
    result: {
      schemaVersion: 1,
      readAtIso: "2026-11-02T09:00:00.000Z",
      sources: [validSource()],
      complete: true,
      counts: validCounts(),
      parksWithoutItem: 0,
      entries: [validEntry()],
    },
  };
}

function mutatedEnvelope(
  mutate: (
    envelope: JsonRecord,
    result: JsonRecord,
    counts: JsonRecord,
    source: JsonRecord,
  ) => void,
): JsonRecord {
  const envelope = validEnvelope();
  const result = envelope.result as JsonRecord;
  const counts = result.counts as JsonRecord;
  const source = (result.sources as JsonRecord[])[0];
  mutate(envelope, result, counts, source);
  return envelope;
}

type Reply =
  | { readonly source: "api"; readonly data: unknown; readonly status?: number }
  | {
      readonly source: "fixture-fallback";
      readonly fallbackReason: string | null;
      readonly status: number | null;
    };

function fakeClient(reply: Reply) {
  let calls = 0;
  return {
    calls: () => calls,
    fetchTodo: async <T>(fallback: T): Promise<LiveEndpointResult<T>> => {
      calls += 1;
      if (reply.source === "api") {
        return {
          source: "api",
          status: reply.status ?? 200,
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

function expectError(data: TodoData, reason = SHAPE_REASON): void {
  expect(data.view).toBe("error");
  if (data.view === "error") {
    expect(data.reason).toBe(reason);
  }
}

async function loadEnvelope(data: unknown): Promise<TodoData> {
  return loadTodoData(fakeClient({ source: "api", data }));
}

describe("loadTodoData", () => {
  it("lists the parsed to-do list from a valid API envelope", async () => {
    const client = fakeClient({ source: "api", data: validEnvelope() });
    const data = await loadTodoData(client);

    expect(client.calls()).toBe(1);
    expect(data.view).toBe("listed");
    if (data.view !== "listed") return;
    expect(data.list).toEqual({
      schemaVersion: 1,
      readAtIso: "2026-11-02T09:00:00.000Z",
      sources: [validSource()],
      complete: true,
      counts: { total: 1, gating: 0, yours: 0, clearsItself: 1 },
      parksWithoutItem: 0,
      entries: [validEntry()],
    });
  });

  it("turns an absent source reason into null", async () => {
    const envelope = mutatedEnvelope((_envelope, _result, _counts, source) => {
      delete source.reason;
    });
    const data = await loadEnvelope(envelope);

    expect(data.view).toBe("listed");
    if (data.view !== "listed") return;
    expect(data.list.sources[0].source).toBe("owner-items");
    expect(data.list.sources[0].reason).toBeNull();
  });

  it("returns not-configured when the client has no fetchTodo reader", async () => {
    const data = await loadTodoData({});

    expect(data).toEqual({ view: "not-configured", reason: CONFIGURED_REASON });
  });

  it("returns not-configured for an unconfigured boundary", async () => {
    const client = fakeClient({
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
      status: null,
    });
    const data = await loadTodoData(client);

    expect(client.calls()).toBe(1);
    expect(data).toEqual({ view: "not-configured", reason: CONFIGURED_REASON });
  });

  it("returns not-configured on status 501", async () => {
    const data = await loadTodoData(
      fakeClient({
        source: "fixture-fallback",
        fallbackReason:
          "api boundary returned 501 NOT_IMPLEMENTED for /v1/todo",
        status: 501,
      }),
    );

    expect(data).toEqual({ view: "not-configured", reason: CONFIGURED_REASON });
  });

  it("returns error with the fallback reason on status 500", async () => {
    const data = await loadTodoData(
      fakeClient({
        source: "fixture-fallback",
        fallbackReason: "api boundary returned 500 for /v1/todo",
        status: 500,
      }),
    );

    expectError(data, "api boundary returned 500 for /v1/todo");
  });

  it("returns error with the fallback reason for timeout, unreachable and unparseable JSON answers", async () => {
    const cases: Array<{ reason: string; status: number | null }> = [
      {
        reason: "api boundary timed out after 5000 ms for /v1/todo",
        status: null,
      },
      {
        reason: "api boundary is unreachable: fetch failed (ENOTFOUND)",
        status: null,
      },
      {
        reason:
          "api boundary returned unparseable JSON for /v1/todo: request failed",
        status: 200,
      },
    ];
    for (const item of cases) {
      const data = await loadTodoData(
        fakeClient({
          source: "fixture-fallback",
          fallbackReason: item.reason,
          status: item.status,
        }),
      );
      expectError(data, item.reason);
    }
  });

  it("returns error with a fixed reason when the client gives no fallback reason", async () => {
    const data = await loadTodoData(
      fakeClient({
        source: "fixture-fallback",
        fallbackReason: null,
        status: 503,
      }),
    );

    expectError(data, "the api client gave no fallback reason");
  });

  it("returns error when the envelope code is not OK at status 200", async () => {
    const envelope = mutatedEnvelope((raw) => {
      raw.code = "INVALID_REQUEST";
      raw.result = null;
    });
    const data = await loadTodoData(
      fakeClient({ source: "api", data: envelope, status: 200 }),
    );

    expectError(data, "api boundary answered INVALID_REQUEST for /v1/todo");
  });

  it("refuses more than 1024 entries with the error view", async () => {
    const envelope = mutatedEnvelope((_raw, result) => {
      result.entries = Array.from({ length: 1025 }, () => validEntry());
    });
    const data = await loadEnvelope(envelope);

    expectError(data);
    expect(data).not.toHaveProperty("list");
  });

  it("refuses more than 256 sources with the error view", async () => {
    const envelope = mutatedEnvelope((_raw, result) => {
      result.sources = Array.from({ length: 257 }, () => validSource());
    });
    const data = await loadEnvelope(envelope);

    expectError(data);
    expect(data).not.toHaveProperty("list");
  });

  it("accepts a 2048-character source string and refuses an over-long one with the error view", async () => {
    const atLimit = mutatedEnvelope((_raw, _result, _counts, source) => {
      source.reason = "r".repeat(2048);
    });
    const accepted = await loadEnvelope(atLimit);
    expect(accepted.view).toBe("listed");

    for (const field of ["source", "repository", "readAtIso", "reason"]) {
      const overLimit = mutatedEnvelope(
        (_raw, _result, _counts, source) => {
          source[field] = "x".repeat(2049);
        },
      );
      const data = await loadEnvelope(overLimit);
      expectError(data);
    }
  });

  it("rejects a missing envelope, result, counts or source field with the error view", async () => {
    const mutations: Array<
      (
        envelope: JsonRecord,
        result: JsonRecord,
        counts: JsonRecord,
        source: JsonRecord,
      ) => void
    > = [
      (envelope) => {
        delete envelope.operationId;
      },
      (envelope) => {
        delete envelope.result;
      },
      (_envelope, result) => {
        delete result.schemaVersion;
      },
      (_envelope, result) => {
        delete result.readAtIso;
      },
      (_envelope, result) => {
        delete result.complete;
      },
      (_envelope, result) => {
        delete result.counts;
      },
      (_envelope, result) => {
        delete result.sources;
      },
      (_envelope, result) => {
        delete result.entries;
      },
      (_envelope, result) => {
        delete result.parksWithoutItem;
      },
      (_envelope, _result, counts) => {
        delete counts.total;
      },
      (_envelope, _result, _counts, source) => {
        delete source.source;
      },
      (_envelope, _result, _counts, source) => {
        delete source.repository;
      },
      (_envelope, _result, _counts, source) => {
        delete source.readAtIso;
      },
      (_envelope, _result, _counts, source) => {
        delete source.status;
      },
    ];

    for (const mutate of mutations) {
      const data = await loadEnvelope(mutatedEnvelope(mutate));
      expectError(data);
    }
  });

  it("rejects null values where no null is allowed with the error view", async () => {
    const mutations: Array<
      (
        envelope: JsonRecord,
        result: JsonRecord,
        counts: JsonRecord,
        source: JsonRecord,
      ) => void
    > = [
      (envelope) => {
        envelope.operationId = null;
      },
      (envelope) => {
        envelope.code = null;
      },
      (envelope) => {
        envelope.result = null;
      },
      (_envelope, result) => {
        result.schemaVersion = null;
      },
      (_envelope, result) => {
        result.readAtIso = null;
      },
      (_envelope, result) => {
        result.complete = null;
      },
      (_envelope, result) => {
        result.counts = null;
      },
      (_envelope, result) => {
        result.sources = null;
      },
      (_envelope, result) => {
        result.entries = null;
      },
      (_envelope, _result, counts) => {
        counts.total = null;
      },
      (_envelope, _result, _counts, source) => {
        source.source = null;
      },
      (_envelope, _result, _counts, source) => {
        source.status = null;
      },
      (_envelope, result) => {
        result.sources = [null];
      },
    ];

    for (const mutate of mutations) {
      const data = await loadEnvelope(mutatedEnvelope(mutate));
      expectError(data);
    }
  });

  it("rejects wrong envelope and result field types with the error view", async () => {
    const mutations: Array<
      (envelope: JsonRecord, result: JsonRecord) => void
    > = [
      (envelope) => {
        envelope.operationId = 7;
      },
      (envelope) => {
        envelope.code = false;
      },
      (envelope) => {
        envelope.result = "not-an-object";
      },
      (_envelope, result) => {
        result.schemaVersion = "1";
      },
      (_envelope, result) => {
        result.schemaVersion = 2;
      },
      (_envelope, result) => {
        result.readAtIso = 5;
      },
      (_envelope, result) => {
        result.complete = "true";
      },
      (_envelope, result) => {
        result.parksWithoutItem = "0";
      },
      (_envelope, result) => {
        result.parksWithoutItem = Number.POSITIVE_INFINITY;
      },
      (_envelope, result) => {
        result.sources = "not-array";
      },
      (_envelope, result) => {
        result.entries = "not-array";
      },
    ];

    for (const mutate of mutations) {
      const envelope = validEnvelope();
      mutate(envelope, envelope.result as JsonRecord);
      expectError(await loadEnvelope(envelope));
    }
  });

  it("rejects invalid counts values with the error view", async () => {
    const mutations: Array<(counts: JsonRecord) => void> = [
      (counts) => {
        counts.total = -1;
      },
      (counts) => {
        counts.gating = 1.5;
      },
      (counts) => {
        counts.yours = Number.MAX_SAFE_INTEGER + 1;
      },
      (counts) => {
        counts.clearsItself = "0";
      },
      (counts) => {
        counts.total = Number.NaN;
      },
    ];

    for (const mutate of mutations) {
      const envelope = mutatedEnvelope((_raw, _result, counts) => {
        mutate(counts);
      });
      expectError(await loadEnvelope(envelope));
    }
  });

  it("rejects invalid source row values with the error view", async () => {
    const mutations: Array<(source: JsonRecord) => void> = [
      (source) => {
        source.source = 5;
      },
      (source) => {
        source.status = "unknown";
      },
      (source) => {
        source.repository = 5;
      },
      (source) => {
        source.readAtIso = 123;
      },
      (source) => {
        source.reason = 123;
      },
    ];

    for (const mutate of mutations) {
      const envelope = mutatedEnvelope((_raw, _result, _counts, source) => {
        mutate(source);
      });
      expectError(await loadEnvelope(envelope));
    }
  });

  it("rejects an unknown key in the envelope, result, counts or source row with the error view", async () => {
    for (const location of ["envelope", "result", "counts", "source"]) {
      const envelope = mutatedEnvelope(
        (raw, result, counts, source) => {
          const target =
            location === "envelope"
              ? raw
              : location === "result"
                ? result
                : location === "counts"
                  ? counts
                  : source;
          target.extra = "unexpected";
        },
      );
      expectError(await loadEnvelope(envelope));
    }
  });

  it("passes an entry with an unknown key through to readTodoEntry, which counts it as skipped", async () => {
    const badEntry = { ...validEntry(), unexpected: "x" };
    const envelope = mutatedEnvelope((_raw, result) => {
      result.entries = [validEntry(), badEntry];
    });
    const data = await loadEnvelope(envelope);

    expect(data.view).toBe("listed");
    if (data.view !== "listed") return;
    expect(data.list.entries).toHaveLength(2);
    expect(readTodoEntry(badEntry)).toBeNull();
    const view = todoViewModel(data.list.entries, DEFAULT_TODO_FILTER);
    expect(view.skipped).toBe(1);
    expect(view.state).toBe("rows");
  });

  it("rejects reserved keys in the envelope, result, counts and source row with the error view", async () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      for (const location of ["envelope", "result", "counts", "source"]) {
        const envelope = mutatedEnvelope((raw, result, counts, source) => {
          const target =
            location === "envelope"
              ? raw
              : location === "result"
                ? result
                : location === "counts"
                  ? counts
                  : source;
          Object.defineProperty(target, key, {
            value: "reserved",
            enumerable: true,
            configurable: true,
            writable: true,
          });
        });
        expectError(await loadEnvelope(envelope));
      }
    }
  });

  it("refuses array-like objects for entries and sources with the error view, never empty", async () => {
    for (const field of ["entries", "sources"]) {
      const envelope = mutatedEnvelope((_raw, result) => {
        result[field] = { length: 0 };
      });
      const data = await loadEnvelope(envelope);
      expect(data.view).toBe("error");
      expectError(data);
    }
  });

  it("returns empty when entries are empty, complete is true and parksWithoutItem is not above 0", async () => {
    for (const parksWithoutItem of [0, null]) {
      const envelope = mutatedEnvelope((_raw, result) => {
        result.entries = [];
        result.complete = true;
        result.parksWithoutItem = parksWithoutItem;
        result.counts = { total: 0, gating: 0, yours: 0, clearsItself: 0 };
      });
      const data = await loadEnvelope(envelope);
      expect(data).toEqual({ view: "empty" });
    }
  });

  it("rejects negative, fractional or unsafe parksWithoutItem values with the error view", async () => {
    for (const parksWithoutItem of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const envelope = mutatedEnvelope((_raw, result) => {
        result.entries = [];
        result.complete = true;
        result.parksWithoutItem = parksWithoutItem;
        result.counts = { total: 0, gating: 0, yours: 0, clearsItself: 0 };
      });
      expectError(await loadEnvelope(envelope));
    }
  });

  it("returns listed with the unread notice when complete is true but a source is not-read and entries are empty", async () => {
    for (const parksWithoutItem of [0, null]) {
      const envelope = mutatedEnvelope((_raw, result, _counts, source) => {
        result.entries = [];
        result.complete = true;
        result.parksWithoutItem = parksWithoutItem;
        result.counts = { total: 0, gating: 0, yours: 0, clearsItself: 0 };
        source.status = "not-read";
      });
      const data = await loadEnvelope(envelope);

      expect(data.view).toBe("listed");
      if (data.view !== "listed") return;
      expect(data.list.complete).toBe(false);
      expect(todoUnreadSources(data.list)).toEqual(["owner-items"]);
    }
  });

  it("returns listed when entries are empty and parksWithoutItem is 1", async () => {
    const envelope = mutatedEnvelope((_raw, result) => {
      result.entries = [];
      result.complete = true;
      result.parksWithoutItem = 1;
      result.counts = { total: 0, gating: 0, yours: 0, clearsItself: 0 };
    });
    const data = await loadEnvelope(envelope);

    expect(data.view).toBe("listed");
    if (data.view !== "listed") return;
    expect(data.list.entries).toEqual([]);
    expect(data.list.parksWithoutItem).toBe(1);
  });

  it("returns listed with the unread notice for an empty incomplete read, never empty", async () => {
    const envelope = mutatedEnvelope((_raw, result, _counts, source) => {
      result.entries = [];
      result.complete = false;
      result.parksWithoutItem = 0;
      result.counts = { total: 0, gating: 0, yours: 0, clearsItself: 0 };
      source.status = "not-read";
      source.reason = "source unavailable";
    });
    const data = await loadEnvelope(envelope);

    expect(data.view).toBe("listed");
    if (data.view !== "listed") return;
    expect(data.list.complete).toBe(false);
    expect(todoUnreadSources(data.list)).toEqual(["owner-items"]);
  });

  it("reads /v1/todo once through the composed client and maps the body to listed", async () => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> =
      [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify(validEnvelope()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client = createFleetWebApiClient({
      baseUrl: "http://api.invalid",
      fetchImpl,
    });
    const data = await loadTodoData(client);

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin).toBe("http://api.invalid");
    expect(url.pathname).toBe("/v1/todo");
    expect(url.search).toBe("");
    expect(data.view).toBe("listed");
    if (data.view === "listed") {
      expect(data.list.schemaVersion).toBe(1);
      expect(data.list.entries).toHaveLength(1);
      expect(data.list.counts.total).toBe(1);
    }
  });

  it("returns error with a reason when the response body is not parseable JSON", async () => {
    const fetchImpl = (async () =>
      new Response("{", {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const client = createFleetWebApiClient({
      baseUrl: "http://api.invalid",
      fetchImpl,
    });
    const data = await loadTodoData(client);

    expect(data.view).toBe("error");
    if (data.view === "error") {
      expect(data.reason).toContain("unparseable JSON for /v1/todo");
    }
  });

  it("returns error on a non-2xx response through the composed client", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(validEnvelope()), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const client = createFleetWebApiClient({
      baseUrl: "http://api.invalid",
      fetchImpl,
    });
    const data = await loadTodoData(client);

    expectError(data, "api boundary returned 500 for /v1/todo");
  });
});
