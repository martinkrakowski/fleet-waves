import "./nitro-globals.js";

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  KnowledgeEntryRepositoryAdapter,
  type KnowledgeEntryRecord,
} from "@fleet/brief-knowledge";
import type { ListCandidateClaimsUseCase } from "@fleet/brief-knowledge/use-cases";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  configureKnowledgeComposition,
  createConfiguredKnowledgeComposition,
} from "../knowledge/composition.js";
import candidatesGet from "../../routes/v1/knowledge/candidates.get.js";

const SECRET_SHAPED_TEXT = ["sk", "-", "a".repeat(24)].join("");

interface ApiEnvelope {
  readonly operationId: string;
  readonly code: string;
  readonly result: Record<string, unknown> | null;
}

class StubKnowledgeEntryRepository extends KnowledgeEntryRepositoryAdapter {
  entries: readonly KnowledgeEntryRecord[] = [];
  readonly calls: string[] = [];

  override async listEntriesBySourceAttempt(
    attemptId: string,
  ): Promise<readonly KnowledgeEntryRecord[]> {
    this.calls.push(attemptId);
    return this.entries.filter((entry) => entry.sourceAttemptId === attemptId);
  }
}

function candidate(
  id = "candidate-id",
  overrides: Partial<KnowledgeEntryRecord> = {},
): KnowledgeEntryRecord {
  return {
    id,
    version: "1",
    projectId: "project-a",
    sourceAttemptId: "attempt-1",
    sourceCommitSha: "source-commit",
    claimText: "A candidate claim",
    pathPrefixes: ["src/"],
    sharedAcrossProjects: false,
    disposition: "candidate",
    verification: "unverified",
    checkerId: null,
    dispositionReason: null,
    supersededById: null,
    checks: [],
    reuses: [],
    revision: 1,
    createdAtIso: "2026-12-23T10:00:00.000Z",
    updatedAtIso: "2026-12-23T10:00:00.000Z",
    ...overrides,
  };
}

function configureRepository(repository: KnowledgeEntryRepositoryAdapter): void {
  configureKnowledgeComposition(
    createConfiguredKnowledgeComposition({ knowledgeEntryRepository: repository }),
  );
}

function configureListExecute(execute: (input: unknown) => Promise<unknown>): void {
  const configured = createConfiguredKnowledgeComposition();
  configureKnowledgeComposition({
    ...configured,
    listCandidateClaims: { execute } as unknown as ListCandidateClaimsUseCase,
  });
}

describe("GET /v1/knowledge/candidates", () => {
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    const app = createApp();
    const router = createRouter();
    router.get("/v1/knowledge/candidates", candidatesGet);
    app.use(router.handler);
    const activeServer = createServer(toNodeListener(app));
    server = activeServer;
    await new Promise<void>((resolve) => {
      activeServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = activeServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    const activeServer = server;
    if (activeServer === undefined) {
      return;
    }
    activeServer.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      activeServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  });

  afterEach(() => {
    configureKnowledgeComposition(null);
    vi.restoreAllMocks();
  });

  async function get(path: string): Promise<{ status: number; body: ApiEnvelope }> {
    const response = await fetch(`${baseUrl}${path}`);
    return {
      status: response.status,
      body: (await response.json()) as ApiEnvelope,
    };
  }

  it("lists one attempt's undecided candidates as a projection", async () => {
    const repository = new StubKnowledgeEntryRepository();
    repository.entries = [
      candidate("candidate-b", {
        claimText: "The second candidate",
        claimKind: "observed",
        verification: "supported",
        triageFlag: "instruction-like",
      }),
      candidate("candidate-a"),
      candidate("candidate-decided", { disposition: "accepted" }),
      candidate("candidate-other-attempt", { sourceAttemptId: "attempt-2" }),
    ];
    configureRepository(repository);

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(200);
    expect(response.body.code).toBe("OK");
    expect(response.body.result).toEqual({
      candidates: [
        {
          id: "candidate-a",
          projectId: "project-a",
          claimText: "A candidate claim",
          claimKind: "fact",
          verification: "unverified",
          triageFlag: null,
          revision: 1,
          createdAtIso: "2026-12-23T10:00:00.000Z",
          withheld: false,
        },
        {
          id: "candidate-b",
          projectId: "project-a",
          claimText: "The second candidate",
          claimKind: "observed",
          verification: "supported",
          triageFlag: "instruction-like",
          revision: 1,
          createdAtIso: "2026-12-23T10:00:00.000Z",
          withheld: false,
        },
      ],
      total: 2,
      truncated: false,
    });
    expect(repository.calls).toEqual(["attempt-1"]);
  });

  it("returns at most one hundred candidates and says so", async () => {
    const repository = new StubKnowledgeEntryRepository();
    const entries = Array.from({ length: 101 }, (_, index) =>
      candidate(`candidate-${String(index).padStart(3, "0")}`),
    );
    repository.entries = entries;
    configureRepository(repository);

    const overLimit = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(overLimit.status).toBe(200);
    expect(overLimit.body.result?.total).toBe(101);
    expect(overLimit.body.result?.truncated).toBe(true);
    const overLimitCandidates = overLimit.body.result?.candidates as Array<{ id: string }>;
    expect(overLimitCandidates).toHaveLength(100);
    expect(overLimitCandidates[0]?.id).toBe("candidate-000");
    expect(overLimitCandidates[99]?.id).toBe("candidate-099");

    repository.entries = entries.slice(0, 100);
    const atLimit = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(atLimit.status).toBe(200);
    expect(atLimit.body.result?.total).toBe(100);
    expect(atLimit.body.result?.truncated).toBe(false);
    expect(atLimit.body.result?.candidates).toHaveLength(100);
  });

  it("withholds a claim text that fails screening", async () => {
    const repository = new StubKnowledgeEntryRepository();
    const secretText = SECRET_SHAPED_TEXT;
    const longText = "x".repeat(4_001);
    repository.entries = [
      candidate("candidate-secret", { claimText: secretText }),
      candidate("candidate-long", { claimText: longText }),
    ];
    configureRepository(repository);

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(200);
    expect(response.body.result?.candidates).toEqual([
      {
        id: "candidate-long",
        projectId: "project-a",
        claimText: null,
        claimKind: "fact",
        verification: "unverified",
        triageFlag: null,
        revision: 1,
        createdAtIso: "2026-12-23T10:00:00.000Z",
        withheld: true,
      },
      {
        id: "candidate-secret",
        projectId: "project-a",
        claimText: null,
        claimKind: "fact",
        verification: "unverified",
        triageFlag: null,
        revision: 1,
        createdAtIso: "2026-12-23T10:00:00.000Z",
        withheld: true,
      },
    ]);
    expect(JSON.stringify(response.body)).not.toContain(secretText);
    expect(JSON.stringify(response.body)).not.toContain(longText);
  });

  it("answers 500 for a malformed candidate", async () => {
    const repository = new StubKnowledgeEntryRepository();
    configureRepository(repository);
    const base = candidate();
    const missingId: Record<string, unknown> = { ...base };
    delete missingId.id;

    const reservedCases = (["__proto__", "constructor", "prototype"] as const).map(
      (key): readonly [string, unknown] => {
        const record: Record<string, unknown> = { ...base };
        Object.defineProperty(record, key, {
          value: "reserved",
          enumerable: true,
          configurable: true,
          writable: true,
        });
        return [`an own ${key} key`, record];
      },
    );

    const malformedCases: ReadonlyArray<readonly [string, unknown]> = [
      ["a missing id", missingId],
      ["a non-string id", { ...base, id: 7 }],
      ["a non-string project id", { ...base, projectId: 7 }],
      ["a non-string claim text", { ...base, claimText: 7 }],
      ["a non-string claim kind", { ...base, claimKind: 7 }],
      ["an unknown claim kind", { ...base, claimKind: "unknown-kind" }],
      ["a non-string verification", { ...base, verification: 7 }],
      ["an unknown verification", { ...base, verification: "unknown-verification" }],
      ["a non-string triage flag", { ...base, triageFlag: 7 }],
      ["an unknown triage flag", { ...base, triageFlag: "unknown-flag" }],
      ["a non-integer revision", { ...base, revision: "1" }],
      ["a fractional revision", { ...base, revision: 1.5 }],
      ["a non-string creation time", { ...base, createdAtIso: 7 }],
      ["a secret-shaped creation time", { ...base, createdAtIso: SECRET_SHAPED_TEXT }],
      ["a secret-shaped id", { ...base, id: SECRET_SHAPED_TEXT }],
      ["a secret-shaped project id", { ...base, projectId: SECRET_SHAPED_TEXT }],
      ...reservedCases,
    ];

    for (const [name, malformed] of malformedCases) {
      repository.entries = [malformed as KnowledgeEntryRecord];
      const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");
      expect(response.status, name).toBe(500);
      expect(response.body.code, name).toBe("INTERNAL_ERROR");
      expect(response.body.result, name).toBeNull();
      expect(JSON.stringify(response.body), name).not.toContain("candidate-id");
      expect(JSON.stringify(response.body), name).not.toContain(SECRET_SHAPED_TEXT);
    }
  });

  it("answers 500 for an array-like candidate list", async () => {
    const arrayLike = {
      0: candidate(),
      length: 1,
      slice: () => [candidate()],
    };
    configureListExecute(async () => ({
      outcome: "listed",
      candidates: arrayLike,
    }));

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(500);
    expect(response.body.code).toBe("INTERNAL_ERROR");
    expect(response.body.result).toBeNull();
  });

  it("answers 400 for a rejected use-case result", async () => {
    configureListExecute(async () => ({
      outcome: "rejected",
      reason: "fixture rejection",
    }));

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(400);
    expect(response.body.code).toBe("INVALID_REQUEST");
    expect(response.body.result).toBeNull();
    expect(JSON.stringify(response.body)).not.toContain("fixture rejection");
  });

  it("answers 500 for an unexpected use-case outcome", async () => {
    configureListExecute(async () => ({
      outcome: "unknown",
      candidates: [],
    }));

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(500);
    expect(response.body.code).toBe("INTERNAL_ERROR");
    expect(response.body.result).toBeNull();
  });

  it("ignores the reserved keys the parser drops", async () => {
    const repository = new StubKnowledgeEntryRepository();
    repository.entries = [candidate()];
    configureRepository(repository);

    const plain = await get("/v1/knowledge/candidates?attemptId=attempt-1");
    const reserved = await get(
      "/v1/knowledge/candidates?attemptId=attempt-1&__proto__=ignored&constructor=ignored",
    );

    expect(plain.status).toBe(200);
    expect(reserved.status).toBe(200);
    expect(reserved.body.code).toBe(plain.body.code);
    expect(reserved.body.result).toEqual(plain.body.result);
  });

  it("answers 501 unconfigured", async () => {
    configureKnowledgeComposition(null);

    const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

    expect(response.status).toBe(501);
    expect(response.body.code).toBe("NOT_IMPLEMENTED");
    expect(response.body.result).toBeNull();
  });

  it("refuses a bad query", async () => {
    const execute = vi.fn(async () => ({ outcome: "listed" as const, candidates: [] }));
    configureListExecute(execute);

    const invalidQueries = [
      "",
      "?attemptId=",
      "?attemptId=%20%20",
      "?attemptId=attempt-1&attemptId=attempt-2",
      `?attemptId=${encodeURIComponent("bad\u0007bell")}`,
      `?attemptId=${"a".repeat(129)}`,
      "?attemptId=attempt-1&scores=1",
      "?attemptId=attempt-1&limit=1",
      "?attemptId=attempt-1&nowIso=2026-12-23T10%3A00%3A00.000Z",
      "?attemptId=attempt-1&prototype=1",
    ];
    for (const query of invalidQueries) {
      const response = await get(`/v1/knowledge/candidates${query}`);
      expect(response.status, query).toBe(400);
      expect(response.body.code, query).toBe("INVALID_REQUEST");
      expect(response.body.result, query).toBeNull();
    }
    expect(execute).not.toHaveBeenCalled();

    const attemptId = "a".repeat(128);
    const accepted = await get(
      `/v1/knowledge/candidates?attemptId=${encodeURIComponent(attemptId)}`,
    );
    expect(accepted.status).toBe(200);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ attemptId });
  });

  it("leaks no detail for an unreadable store", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fleet-knowledge-candidates-"));
    mkdirSync(join(stateDir, "knowledge-entries.json"));
    configureKnowledgeComposition({ stateDir });

    try {
      const response = await get("/v1/knowledge/candidates?attemptId=attempt-1");

      expect(response.status).toBe(500);
      expect(response.body.code).toBe("INTERNAL_ERROR");
      expect(response.body.result).toBeNull();
      expect(JSON.stringify(response.body)).not.toContain(stateDir);
      expect(JSON.stringify(response.body)).not.toContain("knowledge-entries.json");
      expect(JSON.stringify(response.body)).not.toContain("EISDIR");
    } finally {
      configureKnowledgeComposition(null);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
