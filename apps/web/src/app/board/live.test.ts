import { BOARD_SOURCES } from "@fleet/shared";
import { describe, expect, it } from "vitest";
import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../../lib/api-client";
import { loadBoardData, MAX_BOARD_LANES, type BoardLoadResult } from "./live";

type JsonRecord = Record<string, unknown>;

const BOARD_SHAPE_REASON =
  "api boundary returned an unexpected board shape for /v1/board";

interface RecordedCall {
  readonly path: string;
  readonly url: URL;
}

function composedClient(respond: (call: RecordedCall) => unknown): {
  readonly client: FleetWebApiClient;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = new URL(String(input));
    const call: RecordedCall = { path: url.pathname, url };
    calls.push(call);
    return new Response(JSON.stringify(respond(call)), {
      status: 200,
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

function boardSources(): JsonRecord[] {
  return [
    "plans",
    "work-orders",
    "attempts",
    "runs",
    "declarations",
    "pr-links",
    "link-conflicts",
    "merge-records",
    "forge-observation",
    "owner-items",
    "questions",
    "attention",
    "review-evidence",
    "reservations",
    "project-profiles",
    "brief-reads",
    "installation",
  ].map((source) => ({
    source,
    repository: source === "forge-observation" ? "acme/app" : null,
    readAtIso: "2026-12-20T08:00:00.000Z",
    status: "read",
  }));
}

function laneCard(overrides: JsonRecord = {}): JsonRecord {
  return {
    key: "proj-a/plan-a/L1",
    ref: {
      kind: "plan",
      projectId: "proj-a",
      planId: "plan-a",
      laneId: "L1",
    },
    label: "L1",
    projectId: "proj-a",
    planId: "plan-a",
    planStatus: "planned",
    tier: 1,
    scope: "scope L1",
    packages: ["pkg-a"],
    workOrderIds: [],
    started: false,
    placement: "queued",
    done: null,
    waitingOn: [],
    notRead: [],
    step: null,
    stepText: null,
    seat: null,
    round: null,
    pullRequests: [],
    reviewCounts: null,
    badges: [],
    waitsOn: [],
    waitCounts: { blocked: 0, unknown: 1, clear: 0 },
    firstBlocker: null,
    summary: "Nothing blocks it but unchecked guards: seat not checked.",
    ...overrides,
  };
}

function validBoard(): JsonRecord {
  const queued = laneCard();
  const inFlight = laneCard({
    key: "proj-a/plan-a/L2",
    ref: {
      kind: "plan",
      projectId: "proj-a",
      planId: "plan-a",
      laneId: "L2",
    },
    label: "L2",
    scope: "scope L2",
    packages: ["pkg-b"],
    workOrderIds: ["wo-2"],
    started: true,
    placement: "in-flight",
    step: {
      kind: "attempt-live",
      attemptId: "attempt-1",
      attemptKind: "initial",
      fixNumber: 0,
      state: "running",
    },
    stepText: "first pass running",
    seat: { role: "implementer", model: "model-x", source: "attempt" },
    round: 0,
    pullRequests: [
      {
        repository: "acme/app",
        number: 12,
        state: "open",
        source: "forge-observation",
        asOfIso: "2026-12-20T07:55:00.000Z",
        ciState: "pending",
        title: "Example change",
        stale: false,
      },
    ],
    reviewCounts: {
      headSha: "c".repeat(40),
      result: "pending",
      blocker: 0,
      major: 1,
      minor: 2,
      nit: 0,
      readAtIso: "2026-12-20T07:56:00.000Z",
    },
    badges: [
      {
        kind: "owner-item",
        origin: "owner-item",
        id: "oi-9",
        itemKind: "backup",
        gating: false,
      },
    ],
    waitCounts: { blocked: 0, unknown: 0, clear: 0 },
    summary: "",
  });
  const waiting = laneCard({
    key: "proj-a/plan-a/L3",
    ref: {
      kind: "plan",
      projectId: "proj-a",
      planId: "plan-a",
      laneId: "L3",
    },
    label: "L3",
    scope: "scope L3",
    placement: "waiting",
    waitingOn: [
      {
        origin: "owner-item",
        id: "oi-1",
        kind: "decision",
        subject: "Choose the approach",
        sinceIso: "2026-12-20T06:00:00.000Z",
      },
    ],
    badges: [
      {
        kind: "owner-item",
        origin: "owner-item",
        id: "oi-1",
        itemKind: "decision",
        gating: true,
      },
    ],
    waitsOn: [
      {
        reason: "owner-decision",
        state: "blocked",
        subject: {
          kind: "owner-item",
          itemId: "oi-1",
          itemKind: "decision",
          subject: "Choose the approach",
          sinceIso: "2026-12-20T06:00:00.000Z",
        },
        clearedBy: { kind: "owner", itemId: "oi-1" },
        clearedByText: "owner decides Choose the approach",
        sources: [
          {
            source: "owner-items",
            repository: null,
            readAtIso: "2026-12-20T08:00:00.000Z",
            status: "read",
          },
        ],
        unreadBeside: [],
      },
    ],
    waitCounts: { blocked: 1, unknown: 0, clear: 0 },
    summary:
      "Waiting on you: decision Choose the approach (since 2026-12-20T06:00:00.000Z).",
  });
  const done = laneCard({
    key: "proj-a/plan-a/L4",
    ref: {
      kind: "plan",
      projectId: "proj-a",
      planId: "plan-a",
      laneId: "L4",
    },
    label: "L4",
    scope: "scope L4",
    started: true,
    placement: "done",
    done: {
      via: "merge-record",
      repository: "acme/app",
      number: 7,
      headSha: "b".repeat(40),
      mergedAtIso: "2026-12-20T07:00:00.000Z",
      firstSeenAtIso: "2026-12-20T07:01:00.000Z",
      merger: "fleet",
    },
    waitCounts: { blocked: 0, unknown: 0, clear: 0 },
    summary: "",
  });
  return {
    schemaVersion: 2,
    readAtIso: "2026-12-20T08:00:00.000Z",
    policy: {
      forgeStaleMinutes: 15,
      declarationTtlMinutes: 90,
      doneWindowDays: 14,
    },
    doneCutoffIso: "2026-12-06T08:00:00.000Z",
    sources: boardSources(),
    complete: true,
    lanes: [queued, inFlight, waiting, done],
    columns: {
      done: {
        entries: [
          { kind: "lane", key: "proj-a/plan-a/L4" },
          {
            kind: "unlinked-merge",
            repository: "acme/other",
            number: 99,
            projectId: "proj-a",
            headSha: "d".repeat(40),
            mergedAtIso: "2026-12-20T07:30:00.000Z",
            firstSeenAtIso: "2026-12-20T07:31:00.000Z",
            merger: "unknown",
            badges: [
              {
                kind: "merge-integrity",
                repository: "acme/other",
                number: 99,
                readAtIso: "2026-12-20T07:32:00.000Z",
              },
            ],
          },
        ],
        hiddenByWindow: 2,
        notRead: [],
      },
      waiting: {
        entries: [
          { kind: "lane", key: "proj-a/plan-a/L3" },
          { kind: "owner", origin: "owner-item", id: "oi-2" },
        ],
        notRead: [],
      },
      inFlight: { keys: ["proj-a/plan-a/L2"], notRead: [] },
      queued: { keys: ["proj-a/plan-a/L1"], notRead: [] },
    },
    ownerItems: [
      {
        origin: "owner-item",
        id: "oi-1",
        projectId: "proj-a",
        kind: "decision",
        subject: "Choose the approach",
        sinceIso: "2026-12-20T06:00:00.000Z",
        gating: true,
        gatesLanes: ["proj-a/plan-a/L3"],
        namesLanes: ["proj-a/plan-a/L3"],
        placement: "lane-reason",
        questionIds: [],
      },
    ],
  };
}

function boardEnvelope(board: JsonRecord = validBoard()): JsonRecord {
  return {
    operationId: "op-board",
    code: "OK",
    result: { outcome: "read", board },
  };
}

function fakeClient(
  fetchBoard?: (params: unknown, fallback: unknown) => Promise<unknown>,
): FleetWebApiClient {
  if (fetchBoard === undefined) {
    return {} as FleetWebApiClient;
  }
  return {
    fetchBoard: async <T>(
      params: { readonly projectId?: string; readonly sinceIso?: string },
      fallback: T,
    ): Promise<LiveEndpointResult<T>> =>
      (await fetchBoard(params, fallback)) as LiveEndpointResult<T>,
  } as unknown as FleetWebApiClient;
}

function expectNotRead(result: BoardLoadResult, reason?: string): void {
  expect(result.status).toBe("not-read");
  if (result.status === "not-read") {
    expect(typeof result.reason).toBe("string");
    expect(result.reason.length).toBeGreaterThan(0);
    if (reason !== undefined) {
      expect(result.reason).toBe(reason);
    }
  }
}

describe("loadBoardData", () => {
  it("decodes a real deriveWorkBoard JSON payload with queued, in-flight, waiting, done, unlinked-merge, and owner entries", async () => {
    const { client, calls } = composedClient(() => boardEnvelope());
    const result = await loadBoardData(client, {
      projectId: "proj-a",
      sinceIso: "2026-12-20T00:00:00.000Z",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/v1/board");
    expect(calls[0].url.searchParams.get("projectId")).toBe("proj-a");
    expect(calls[0].url.searchParams.get("sinceIso")).toBe(
      "2026-12-20T00:00:00.000Z",
    );

    expect(result.status).toBe("listed");
    if (result.status !== "listed") return;
    expect(result.stale).toBe(false);
    expect(result.data.readAtIso).toBe("2026-12-20T08:00:00.000Z");
    expect(result.data.doneCutoffIso).toBe("2026-12-06T08:00:00.000Z");
    expect(result.data.complete).toBe(true);
    expect(result.data.sources).toHaveLength(17);
    expect(result.data.sources[0]).toEqual({
      source: "plans",
      repository: null,
      readAtIso: "2026-12-20T08:00:00.000Z",
      status: "read",
      reason: null,
    });

    expect(result.data.lanes.map((lane) => lane.key)).toEqual([
      "proj-a/plan-a/L1",
      "proj-a/plan-a/L2",
      "proj-a/plan-a/L3",
      "proj-a/plan-a/L4",
    ]);
    const inFlight = result.data.lanesByKey["proj-a/plan-a/L2"];
    expect(inFlight).toBeDefined();
    expect(inFlight.placement).toBe("in-flight");
    expect(inFlight.stepText).toBe("first pass running");
    expect(inFlight.badges).toEqual([{ kind: "owner-item" }]);
    expect(Object.keys(inFlight).sort()).toEqual([
      "badges",
      "key",
      "label",
      "placement",
      "projectId",
      "stepText",
      "tier",
    ]);

    const waiting = result.data.lanesByKey["proj-a/plan-a/L3"];
    expect(waiting.placement).toBe("waiting");
    expect(waiting.badges).toEqual([{ kind: "owner-item" }]);

    const done = result.data.lanesByKey["proj-a/plan-a/L4"];
    expect(done.placement).toBe("done");

    expect(result.data.columns.done.hiddenByWindow).toBe(2);
    expect(result.data.columns.done.entries).toEqual([
      { kind: "lane", key: "proj-a/plan-a/L4" },
      {
        kind: "unlinked-merge",
        repository: "acme/other",
        number: 99,
        projectId: "proj-a",
        headSha: "d".repeat(40),
        mergedAtIso: "2026-12-20T07:30:00.000Z",
        firstSeenAtIso: "2026-12-20T07:31:00.000Z",
        merger: "unknown",
        badges: [{ kind: "merge-integrity" }],
      },
    ]);
    expect(result.data.columns.waiting.entries).toEqual([
      { kind: "lane", key: "proj-a/plan-a/L3" },
      { kind: "owner", origin: "owner-item", id: "oi-2" },
    ]);
    expect(result.data.columns.inFlight.keys).toEqual(["proj-a/plan-a/L2"]);
    expect(result.data.columns.queued.keys).toEqual(["proj-a/plan-a/L1"]);
    expect(result.data.ownerItems).toEqual([
      {
        origin: "owner-item",
        id: "oi-1",
        projectId: "proj-a",
        kind: "decision",
        subject: "Choose the approach",
        sinceIso: "2026-12-20T06:00:00.000Z",
      },
    ]);

    const plain = composedClient(() => boardEnvelope());
    const unfiltered = await loadBoardData(plain.client);
    expect(plain.calls).toHaveLength(1);
    expect(plain.calls[0].url.search).toBe("");
    expect(unfiltered.status).toBe("listed");
  });

  it("decodes 2600 lanes using the explicit 10000 array cap and marks stale boards", async () => {
    const lanes = Array.from({ length: 2600 }, (_unused, index) =>
      laneCard({
        key: `proj-a/plan-a/L${index}`,
        label: `L${index}`,
        ref: {
          kind: "plan",
          projectId: "proj-a",
          planId: "plan-a",
          laneId: `L${index}`,
        },
      }),
    );
    const board = {
      ...validBoard(),
      complete: false,
      sources: boardSources().map((source, index) =>
        index === 0
          ? {
              source: source.source,
              repository: null,
              readAtIso: null,
              status: "not-read",
              reason: "unavailable",
            }
          : source,
      ),
      lanes,
      columns: {
        done: { entries: [], hiddenByWindow: 0, notRead: [] },
        waiting: { entries: [], notRead: [] },
        inFlight: { keys: [], notRead: [] },
        queued: {
          keys: lanes.map((lane) => String(lane.key)),
          notRead: [],
        },
      },
    };
    const { client } = composedClient(() => boardEnvelope(board));
    const result = await loadBoardData(client);
    expect(result.status).toBe("listed");
    if (result.status !== "listed") return;
    expect(result.stale).toBe(true);
    expect(result.data.lanes).toHaveLength(2600);
    expect(Object.keys(result.data.lanesByKey)).toHaveLength(2600);
    expect(result.data.columns.queued.keys).toHaveLength(2600);
    expect(result.data.lanesByKey["proj-a/plan-a/L2599"].label).toBe("L2599");

    const staleBySource = composedClient(() =>
      boardEnvelope({
        ...validBoard(),
        complete: true,
        sources: boardSources().map((source, index) =>
          index === 1
            ? {
                source: source.source,
                repository: null,
                readAtIso: null,
                status: "not-read",
                reason: "unavailable",
              }
            : source,
        ),
      }),
    );
    const staleResult = await loadBoardData(staleBySource.client);
    expect(staleResult.status).toBe("listed");
    if (staleResult.status === "listed") {
      expect(staleResult.stale).toBe(true);
    }
  });

  it("names a source that the answer leaves out as unread and calls the board stale", async () => {
    for (const { source } of boardSources()) {
      const sources = boardSources().filter((reading) => reading.source !== source);
      const { client } = composedClient(() =>
        boardEnvelope({ ...validBoard(), complete: true, sources }),
      );
      const result = await loadBoardData(client);
      if (result.status !== "listed") throw new Error(result.reason);
      const unread = result.data.sources.filter(({ status }) => status === "not-read");
      // The forge has no reading when no repository is set up.
      const expected = source === "forge-observation" ? [] : [source];
      expect(unread.map((reading) => reading.source)).toEqual(expected);
      expect(unread.map((reading) => reading.reason)).toEqual(
        expected.map(() => "unavailable"),
      );
      expect(unread.map((reading) => reading.repository)).toEqual(
        expected.map(() => null),
      );
      expect(unread.map((reading) => reading.readAtIso)).toEqual(
        expected.map(() => null),
      );
      expect(result.stale).toBe(expected.length > 0);
      expect(result.data.complete).toBe(expected.length === 0);
    }
    const missing = ["plans", "installation"];
    const sources = boardSources().filter(
      (reading) => !missing.includes(String(reading.source)),
    );
    const { client } = composedClient(() =>
      boardEnvelope({ ...validBoard(), complete: true, sources }),
    );
    const result = await loadBoardData(client);
    if (result.status !== "listed") throw new Error(result.reason);
    const unread = result.data.sources.filter(({ status }) => status === "not-read");
    expect(unread.map((reading) => reading.source)).toEqual(missing);
    expect(result.stale).toBe(true);
    expect(result.data.complete).toBe(false);
  });

  it("counts a reading older than the limit of the board as unread, with its time", async () => {
    const loadAt = async (
      source: string,
      readAtIso: string | null,
      forgeStaleMinutes: unknown = 15,
    ) => {
      const board = validBoard();
      board.policy = {
        forgeStaleMinutes,
        declarationTtlMinutes: 90,
        doneWindowDays: 14,
      };
      board.sources = boardSources().map((entry) =>
        entry.source === source ? { ...entry, readAtIso } : entry,
      );
      const { client } = composedClient(() => boardEnvelope(board));
      const result = await loadBoardData(client);
      if (result.status !== "listed") return result.reason;
      const reading = result.data.sources.find(
        (entry) => entry.source === source,
      );
      return [result.stale, reading?.status, reading?.reason, reading?.readAtIso];
    };
    const atLimit = "2026-12-20T07:45:00.000Z";
    const old = "2026-12-20T07:44:59.999Z";
    for (const source of ["forge-observation", "owner-items"]) {
      expect(await loadAt(source, atLimit)).toEqual([false, "read", null, atLimit]);
      expect(await loadAt(source, old)).toEqual([true, "not-read", "too-old", old]);
      expect(await loadAt(source, old, 16)).toEqual([false, "read", null, old]);
      expect(await loadAt(source, "soon")).toEqual([true, "not-read", "too-old", "soon"]);
      expect(await loadAt(source, null)).toEqual([false, "read", null, null]);
    }
    for (const limit of ["15", -1, 1.5, null]) {
      expect(await loadAt("plans", atLimit, limit)).toBe(BOARD_SHAPE_REASON);
    }
  });

  it("fills in every source of the shared list but the forge, which has one reading for each repository", async () => {
    const board = validBoard();
    board.sources = [];
    const { client } = composedClient(() => boardEnvelope(board));
    const result = await loadBoardData(client);
    if (result.status !== "listed") throw new Error(result.reason);
    expect(result.data.sources.map(({ source }) => source)).toEqual(
      boardSources().flatMap(({ source }) =>
        source === "forge-observation" ? [] : [source],
      ),
    );
    expect(BOARD_SOURCES).toEqual(boardSources().map(({ source }) => source));
  });

  it("does not call a board stale for a source that is not set up", async () => {
    const staleWith = async (reason: string | undefined, complete: boolean) => {
      const sources = boardSources().map((source) =>
        source.source === "attention" && reason !== undefined
          ? { ...source, readAtIso: null, status: "not-read", reason }
          : source,
      );
      const { client } = composedClient(() =>
        boardEnvelope({ ...validBoard(), complete, sources }),
      );
      const result = await loadBoardData(client);
      return result.status === "listed" ? result.stale : result.reason;
    };
    expect(await staleWith("not-configured", false)).toBe(false);
    expect(await staleWith("unavailable", false)).toBe(true);
    expect(await staleWith(undefined, false)).toBe(true);
    expect(await staleWith(undefined, true)).toBe(false);
  });

  it("returns not-read when reader is absent, fallback is returned, payload is malformed, route refuses, or read throws", async () => {
    expectNotRead(
      await loadBoardData(fakeClient()),
      "board-reader-unavailable",
    );

    const fallback = await loadBoardData(
      fakeClient(async (_params, value) => ({
        source: "fixture-fallback",
        status: null,
        data: value,
        fallbackReason: "api boundary is not configured",
      })),
    );
    expectNotRead(fallback, "api-unavailable");

    const nullData = await loadBoardData(
      fakeClient(async () => ({
        source: "api",
        status: 200,
        data: null,
        fallbackReason: null,
      })),
    );
    expectNotRead(nullData, "api-unavailable");

    const malformed: unknown[] = [
      { code: "OK", result: { outcome: "read", board: validBoard() } },
      { operationId: "op-1", code: "OK", result: null },
      {
        operationId: "op-1",
        code: "OK",
        result: { outcome: "read", board: validBoard(), extra: true },
      },
      boardEnvelope({ ...validBoard(), extra: "unexpected" }),
      boardEnvelope({ ...validBoard(), schemaVersion: 1 }),
      boardEnvelope({ ...validBoard(), complete: "true" }),
      boardEnvelope({ ...validBoard(), sources: "not-array" }),
      boardEnvelope({ ...validBoard(), lanes: "not-array" }),
      boardEnvelope({ ...validBoard(), lanes: [{ ...laneCard(), extra: 1 }] }),
      boardEnvelope({
        ...validBoard(),
        lanes: [
          laneCard({
            badges: [{ kind: "pr", unexpectedKey: true }],
          }),
        ],
      }),
      boardEnvelope({
        ...validBoard(),
        columns: {
          ...(validBoard().columns as JsonRecord),
          done: {
            entries: [{ kind: "unknown", key: "one" }],
            hiddenByWindow: 0,
            notRead: [],
          },
        },
      }),
      boardEnvelope({
        ...validBoard(),
        columns: {
          ...(validBoard().columns as JsonRecord),
          waiting: {
            entries: [{ kind: "owner", origin: "owner-item" }],
            notRead: [],
          },
        },
      }),
      boardEnvelope({
        ...validBoard(),
        ownerItems: [{ ...(validBoard().ownerItems as JsonRecord[])[0], extra: 1 }],
      }),
    ];
    for (const envelope of malformed) {
      const client = fakeClient(async () => ({
        source: "api",
        status: 200,
        data: envelope,
        fallbackReason: null,
      }));
      expectNotRead(await loadBoardData(client), BOARD_SHAPE_REASON);
    }

    const refused = fakeClient(async () => ({
      source: "api",
      status: 200,
      data: {
        operationId: "op-board",
        code: "OK",
        result: {
          outcome: "refused",
          code: "invalid-request",
          reason: "unknown query key",
        },
      },
      fallbackReason: null,
    }));
    expectNotRead(await loadBoardData(refused), "invalid-request");

    const throwing = fakeClient(async () => {
      throw new Error("boom");
    });
    expectNotRead(await loadBoardData(throwing), "read-failed");
  });

  it("refuses a board that names one lane key twice", async () => {
    const { client } = composedClient(() =>
      boardEnvelope({
        ...validBoard(),
        lanes: [
          laneCard({ key: "proj-a/plan-a/L1", label: "L1" }),
          laneCard({ key: "proj-a/plan-a/L1", label: "L1 named twice" }),
        ],
      }),
    );

    expectNotRead(await loadBoardData(client), BOARD_SHAPE_REASON);
  });

  it("accepts lanes up to the limit and refuses one more", async () => {
    const lanesAtLimit = Array.from({ length: MAX_BOARD_LANES }, (_unused, index) =>
      laneCard({
        key: `proj-a/plan-a/L${index}`,
        label: `L${index}`,
      }),
    );
    const atLimit = composedClient(() =>
      boardEnvelope({ ...validBoard(), lanes: lanesAtLimit }),
    );

    const listed = await loadBoardData(atLimit.client);
    expect(listed.status).toBe("listed");
    if (listed.status !== "listed") return;
    expect(listed.data.lanes).toHaveLength(MAX_BOARD_LANES);
    expect(Object.keys(listed.data.lanesByKey)).toHaveLength(MAX_BOARD_LANES);
    expect(listed.data.lanesByKey["proj-a/plan-a/L9999"].label).toBe("L9999");

    const overLimit = composedClient(() =>
      boardEnvelope({
        ...validBoard(),
        lanes: [
          ...lanesAtLimit,
          laneCard({ key: "proj-a/plan-a/L10000", label: "L10000" }),
        ],
      }),
    );

    expectNotRead(await loadBoardData(overLimit.client), BOARD_SHAPE_REASON);
  });

  it("refuses a malformed notRead list or hidden count in each column", async () => {
    const columns = validBoard().columns as Record<string, JsonRecord>;

    for (const column of ["done", "waiting", "inFlight", "queued"]) {
      const { client } = composedClient(() =>
        boardEnvelope({
          ...validBoard(),
          columns: {
            ...columns,
            [column]: { ...columns[column], notRead: [{ source: "plans" }] },
          },
        }),
      );

      expectNotRead(await loadBoardData(client), BOARD_SHAPE_REASON);
    }

    for (const hiddenByWindow of [-1, 1.5, "2"]) {
      const { client } = composedClient(() =>
        boardEnvelope({
          ...validBoard(),
          columns: {
            ...columns,
            done: { ...columns["done"], hiddenByWindow },
          },
        }),
      );

      expectNotRead(await loadBoardData(client), BOARD_SHAPE_REASON);
    }
  });

  it("keeps the tiers 0, 1, 2 and null and refuses any other", async () => {
    const tiers = [0, 1, 2, null];
    const { client } = composedClient(() =>
      boardEnvelope({
        ...validBoard(),
        lanes: tiers.map((tier, index) =>
          laneCard({ key: `proj-a/plan-a/T${index}`, label: `T${index}`, tier }),
        ),
      }),
    );

    const listed = await loadBoardData(client);
    expect(listed.status).toBe("listed");
    if (listed.status !== "listed") return;
    expect(listed.data.lanes.map((lane) => lane.tier)).toEqual(tiers);

    for (const tier of [3, "1"]) {
      const refused = composedClient(() =>
        boardEnvelope({
          ...validBoard(),
          lanes: [laneCard({ key: "proj-a/plan-a/T0", label: "T0", tier })],
        }),
      );

      expectNotRead(await loadBoardData(refused.client), BOARD_SHAPE_REASON);
    }
  });

  it("calls a board stale when one of its unread sources is set up", async () => {
    const staleWith = async (
      changes: readonly (JsonRecord | undefined)[],
      complete: boolean,
    ): Promise<boolean | string> => {
      const sources = boardSources().map((source, index) => changes[index] ?? source);
      const { client } = composedClient(() =>
        boardEnvelope({ ...validBoard(), complete, sources }),
      );
      const result = await loadBoardData(client);
      return result.status === "listed" ? result.stale : result.reason;
    };

    const notConfigured = {
      source: "plans",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "not-configured",
    };
    const unavailable = {
      source: "work-orders",
      repository: null,
      readAtIso: null,
      status: "not-read",
      reason: "unavailable",
    };
    const withoutReason = {
      source: "plans",
      repository: null,
      readAtIso: null,
      status: "not-read",
    };

    expect(await staleWith([notConfigured, unavailable], false)).toBe(true);
    expect(await staleWith([withoutReason], true)).toBe(true);
  });
});
