/**
 * Request-scoped sharing of the attempt-list and open-question reads.
 *
 * A counting fake client and an injected memo stand in for one server render:
 * the sidebar, layout and lanes page share one read of each resource, and
 * every labelled fallback stays intact when a shared read fails.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createServerReads } from "./server-reads";
import { loadProjectNav } from "./project-nav-data";
import { loadLanesData } from "../app/lanes/live";
import { loadQuestionSummary } from "../app/questions/summary";
import { attempts as fixtureAttempts } from "../app/lanes/fixture";
import {
  getProjectAttemptCounts,
  totalAttemptsCount,
} from "../fixtures/station-fixture";
import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../lib/api-client";

const NOW = "2026-10-25T09:00:00Z";

function testMemo<T>(fn: () => T): () => T {
  let cached: { readonly value: T } | undefined;
  return () => {
    if (cached === undefined) {
      cached = { value: fn() };
    }
    return cached.value;
  };
}

function ok(data: unknown): Promise<LiveEndpointResult<unknown>> {
  return Promise.resolve({ source: "api", status: 200, data, fallbackReason: null });
}

function fail(reason: string): Promise<LiveEndpointResult<unknown>> {
  return Promise.resolve({
    source: "fixture-fallback",
    status: 501,
    data: null,
    fallbackReason: reason,
  });
}

function profile(projectId: string, displayName: string): Record<string, unknown> {
  return {
    projectId,
    displayName,
    repository: `https://example.com/${projectId}.git`,
    designatedDispatcherHost: "host-a",
    policyRevision: "pol-2026-10-11.3",
    maxConcurrentLanes: 2,
    runnerCapabilities: {},
    status: "active",
    defaultBranch: "main",
    clones: {},
    gateProcedures: [],
    defaultAllowedPathPrefixes: [],
    lastProbe: null,
    revision: 1,
    updatedAtIso: NOW,
  };
}

function attemptRow(
  attemptId: string,
  workOrderId: string,
  projectId: string,
): Record<string, unknown> {
  return {
    attempt: {
      id: attemptId,
      workOrderId,
      kind: "initial",
      fixNumber: 1,
      priorAttemptId: null,
      state: "collected",
      outcome: "ok",
      sessionId: null,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    },
    workOrder: { id: workOrderId, projectId, taskId: "Task", laneId: "lane-a" },
    reservation: null,
  };
}

function baseQuestion(): Record<string, unknown> {
  return {
    questionId: "q_live_1",
    revision: 1,
    askedBy: "orchestrator-1",
    title: "Title",
    body: "Body",
    options: [{ id: "a", label: "A", consequence: "Consequence" }],
    recommendation: { optionId: "a", because: "Because" },
    doorKind: "two-way",
    linkedRequestId: null,
    blocks: [],
    state: "open",
    askedAt: NOW,
    expiresAt: null,
    answer: null,
    acknowledgement: null,
  };
}

function projectsEnvelope(profiles: unknown[]): unknown {
  return { code: "OK", result: { outcome: "listed", profiles } };
}

function attemptsEnvelope(rows: unknown[]): unknown {
  return {
    code: "OK",
    result: { outcome: "listed", total: rows.length, truncated: false, attempts: rows },
  };
}

function questionsEnvelope(questions: unknown[]): unknown {
  return { code: "OK", result: { questions } };
}

type ProjectQuery = { readonly status?: "active" | "retired" };
type AttemptQuery = { readonly limit?: number; readonly projectId?: string };
type QuestionQuery = {
  readonly state?: "open" | "answered" | "rejected" | "expired" | "acknowledged";
  readonly limit?: number;
  readonly before?: string;
};

interface CallLog {
  readonly order: string[];
  readonly projectList: ProjectQuery[];
  readonly attemptList: AttemptQuery[];
  readonly questionList: QuestionQuery[];
}

type Reply = () => Promise<LiveEndpointResult<unknown>>;

function asResult<T>(
  reply: Promise<LiveEndpointResult<unknown>>,
  fallback: T,
): Promise<LiveEndpointResult<T>> {
  return reply.then((result) =>
    result.source === "api"
      ? { ...result, data: result.data as T }
      : { ...result, data: fallback },
  );
}

function countingClient(replies: {
  readonly projects: Reply;
  readonly attempts: Reply;
  readonly questions: Reply;
}): FleetWebApiClient & { readonly calls: CallLog } {
  const calls: CallLog = {
    order: [],
    projectList: [],
    attemptList: [],
    questionList: [],
  };
  const unused = async () => {
    throw new Error("unused");
  };
  return {
    calls,
    fetchWorkOrderView: unused,
    fetchAttemptView: unused,
    fetchAttemptJournal: unused,
    fetchHeadEvidenceView: unused,
    fetchCoordinationView: unused,
    fetchAttentionView: unused,
    fetchProjectView: unused,
    fetchProjectList: async <T>(query: ProjectQuery, fallback: T) => {
      calls.order.push("projectList");
      calls.projectList.push(query);
      return asResult(replies.projects(), fallback);
    },
    fetchAttemptList: async <T>(query: AttemptQuery, fallback: T) => {
      calls.order.push("attemptList");
      calls.attemptList.push(query);
      return asResult(replies.attempts(), fallback);
    },
    fetchQuestionList: async <T>(query: QuestionQuery, fallback: T) => {
      calls.order.push("questionList");
      calls.questionList.push(query);
      return asResult(replies.questions(), fallback);
    },
  };
}

describe("server reads shared by one render", () => {
  it("reads attempts and questions once for one render", async () => {
    let releaseAttempts!: () => void;
    const attemptsGate = new Promise<void>((resolve) => {
      releaseAttempts = resolve;
    });
    let projectCalled!: () => void;
    const projectStarted = new Promise<void>((resolve) => {
      projectCalled = resolve;
    });
    const client = countingClient({
      projects: () => {
        projectCalled();
        return ok(projectsEnvelope([profile("alpha", "Alpha Name")]));
      },
      attempts: () =>
        attemptsGate.then(() =>
          ok(attemptsEnvelope([attemptRow("att-1", "wo-1", "alpha")])),
        ),
      questions: () => ok(questionsEnvelope([baseQuestion()])),
    });
    const reads: FleetWebApiClient = createServerReads(
      testMemo,
      () => client,
    );
    const render = Promise.all([
      loadProjectNav(reads),
      loadLanesData(reads),
      loadQuestionSummary(reads),
    ]);

    await projectStarted;
    expect(client.calls.order.slice(0, 2)).toEqual([
      "attemptList",
      "projectList",
    ]);
    releaseAttempts();
    const [nav, lanes, questions] = await render;

    expect(client.calls.attemptList).toEqual([{ limit: 200 }]);
    expect(client.calls.questionList).toEqual([{ state: "open" }]);
    expect(client.calls.projectList).toEqual([{ status: "active" }]);
    expect(nav.source).toBe("api");
    expect(nav.totalAttempts).toBe(1);
    expect(nav.projects).toEqual([
      { projectId: "alpha", label: "Alpha Name", attempts: 1 },
    ]);
    expect(lanes.source).toBe("api");
    expect(lanes.total).toBe(1);
    expect(questions).toMatchObject({ status: "read", open: 1 });
  });

  it("uses the current request's client after credentials rotate", async () => {
    const tokenDirectory = mkdtempSync(
      join(tmpdir(), "fleet-server-reads-"),
    );
    const tokenFile = join(tokenDirectory, "api-token");
    const previousTokenFile = process.env.FLEET_API_TOKEN_FILE;
    const firstToken = "A".repeat(48);
    const secondToken = "B".repeat(48);
    const authorizationHeaders: Array<string | null> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      authorizationHeaders.push(
        new Headers(init?.headers).get("authorization"),
      );
      return new Response(
        JSON.stringify({
          code: "OK",
          result: { outcome: "listed", profiles: [] },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    try {
      writeFileSync(tokenFile, firstToken, { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      process.env.FLEET_API_TOKEN_FILE = tokenFile;

      let requestId = 0;
      const requestMemo = <T>(fn: () => T): (() => T) => {
        const values = new Map<number, { readonly value: T }>();
        return () => {
          const cached = values.get(requestId);
          if (cached !== undefined) {
            return cached.value;
          }
          const value = fn();
          values.set(requestId, { value });
          return value;
        };
      };
      const reads = createServerReads(requestMemo, () =>
        createFleetWebApiClient({
          baseUrl: "https://api.example.test",
          fetchImpl,
        }),
      );

      const first = await reads.fetchProjectList({ status: "active" }, null);
      expect(first.source).toBe("api");

      writeFileSync(tokenFile, secondToken, { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      requestId = 1;

      const second = await reads.fetchProjectList({ status: "active" }, null);
      expect(second.source).toBe("api");
      expect(authorizationHeaders).toHaveLength(2);
      expect(
        authorizationHeaders.map((header) => header?.slice(-1)),
      ).toEqual(["A", "B"]);
    } finally {
      if (previousTokenFile === undefined) {
        delete process.env.FLEET_API_TOKEN_FILE;
      } else {
        process.env.FLEET_API_TOKEN_FILE = previousTokenFile;
      }
      rmSync(tokenDirectory, { recursive: true, force: true });
    }
  });

  it("keeps the fallback behaviour when the shared read fails", async () => {
    const client = countingClient({
      projects: () => ok(projectsEnvelope([profile("alpha", "Alpha Name")])),
      attempts: () => Promise.reject(new Error("api unreachable")),
      questions: () =>
        fail("api boundary returned 500 INTERNAL_SERVER_ERROR for /v1/questions"),
    });
    const reads: FleetWebApiClient = createServerReads(
      testMemo,
      () => client,
    );
    const [nav, lanes, questions] = await Promise.all([
      loadProjectNav(reads),
      loadLanesData(reads),
      loadQuestionSummary(reads),
    ]);

    expect(client.calls.attemptList).toEqual([{ limit: 200 }]);
    expect(client.calls.questionList).toEqual([{ state: "open" }]);
    expect(nav.source).toBe("api");
    expect(nav.countsReason).toBe("the attempts list could not be loaded");
    expect(nav.projects).toEqual([
      { projectId: "alpha", label: "Alpha Name", attempts: null },
    ]);
    expect(nav.totalAttempts).toBeNull();
    expect(lanes.source).toBe("fixture-fallback");
    expect(lanes.fallbackReason).toBe("the attempts list could not be loaded");
    expect(lanes.attempts).toBe(fixtureAttempts);
    expect(questions).toEqual({
      status: "error",
      reason: "api boundary returned 500 INTERNAL_SERVER_ERROR for /v1/questions",
    });
  });

  it("rejects a client missing a required method", () => {
    expect(() =>
      createServerReads(testMemo, () => ({}) as FleetWebApiClient),
    ).toThrow(TypeError);
  });

  it("rejects a client whose method is not callable", () => {
    const client = countingClient({
      projects: () => ok(projectsEnvelope([])),
      attempts: () => ok(attemptsEnvelope([])),
      questions: () => ok(questionsEnvelope([])),
    });
    const broken = {
      ...client,
      fetchQuestionList: "not a function",
    } as unknown as FleetWebApiClient;
    expect(() => createServerReads(testMemo, () => broken)).toThrow(TypeError);
  });

  it("falls back when the project read fails", async () => {
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const client = countingClient({
        projects: () =>
          fail("api boundary returned 501 NOT_IMPLEMENTED for /v1/projects"),
        attempts: () => Promise.reject(new Error("api unreachable")),
        questions: () => ok(questionsEnvelope([])),
      });
      const reads: FleetWebApiClient = createServerReads(
        testMemo,
        () => client,
      );
      const nav = await loadProjectNav(reads);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toBeNull();
      expect(client.calls.projectList).toEqual([{ status: "active" }]);
      expect(client.calls.attemptList).toEqual([{ limit: 200 }]);
      expect(nav.source).toBe("fixture-fallback");
      expect(nav.fallbackReason).toBe(
        "api boundary returned 501 NOT_IMPLEMENTED for /v1/projects",
      );
      expect(nav.countsReason).toBeNull();
      expect(nav.projects).toEqual(
        getProjectAttemptCounts().map(([name, attempts]) => ({
          projectId: name,
          label: name,
          attempts,
        })),
      );
      expect(nav.totalAttempts).toBe(totalAttemptsCount);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
