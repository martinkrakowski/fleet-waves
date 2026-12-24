// Nitro auto-imports h3 utilities into the global scope at build time;
// vitest does not, so install the shared shim before any route module evaluates.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createEvent, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  OwnerItem,
  OwnerItemRepositoryAdapter,
  OwnerQuestion,
  OwnerQuestionRepositoryAdapter,
} from "@fleet/operator-coordination";
import { OwnerItemsReadAdapter } from "@fleet/work-execution";
import { ReadOwnerTodoUseCase } from "@fleet/work-execution/use-cases";

import securityMiddleware from "../../middleware/security.js";
import { setActiveApiToken } from "../token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { configureWorkComposition, type WorkComposition } from "../work/composition.js";

const VALID_TOKEN = "c".repeat(32);

interface TodoEntry {
  id: string;
  projectId: string | null;
  kind: string;
  gating: boolean;
  closedBy: string;
}

interface TodoBody {
  code: string;
  result: {
    schemaVersion: number;
    complete: boolean;
    counts: { total: number; gating: number; yours: number; clearsItself: number };
    sources: ReadonlyArray<{ source: string; status: string; reason?: string }>;
    entries: TodoEntry[];
  } | null;
}

describe("GET /v1/todo route", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let getHandler: EventHandler;

  beforeAll(async () => {
    getHandler = (await import("../../routes/v1/todo.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-todo-route-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId: "tok-owner", scopes: ["read"] }));

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/todo", getHandler);
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
  });

  function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${VALID_TOKEN}`, ...extra };
  }

  async function get(path: string, headers: Record<string, string> = authHeaders()): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers });
  }

  async function seedItem(
    id: string,
    body: {
      projectId?: string;
      kind: string;
      subject: string | null;
      refs?: ReadonlyArray<{ kind: string; id: string }>;
    },
  ): Promise<void> {
    const opened = OwnerItem.open(
      {
        itemId: id,
        createdBy: "fixture-owner",
        projectId: body.projectId ?? "fixture-project",
        kind: body.kind,
        subject: body.subject,
        refs: body.refs ?? [],
        blocks: [],
      },
      new Date(Date.now() - 60_000).toISOString(),
    );
    expect(opened.success).toBe(true);
    if (!opened.success) {
      return;
    }
    const adapter = new OwnerItemRepositoryAdapter({ stateDir: tempDir });
    await adapter.save(opened.value.toRecord(), 0);
  }

  async function seedDefaultPair(): Promise<void> {
    // A personal 'other' item (yours, not gating) and a 'decision' item
    // (gating, clears itself) on another project.
    await seedItem("oi-personal-other", { projectId: "fixture-project", kind: "other", subject: "fixture personal todo" });
    await seedItem(
      "oi-cross-decision",
      { projectId: "other-project", kind: "decision", subject: null, refs: [{ kind: "question", id: "q-fixture-1" }] },
    );
  }

  it("returns the derived todo with counts and both sources read", async () => {
    await seedDefaultPair();
    const res = await get("/v1/todo");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.code).toBe("OK");
    expect(body.result).not.toBeNull();
    expect(body.result?.schemaVersion).toBe(1);
    expect(body.result?.complete).toBe(true);
    expect(body.result?.counts).toEqual({ total: 2, gating: 1, yours: 1, clearsItself: 1 });
    expect(body.result?.sources.map((source) => source.status)).toEqual(["read", "read", "not-read", "not-read", "not-read"]);
    expect(body.result?.entries.map((entry) => entry.id).sort()).toEqual(["oi-cross-decision", "oi-personal-other"]);
  });

  it("filters entries by project and recomputes counts", async () => {
    await seedDefaultPair();
    const res = await get("/v1/todo?project=fixture-project");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.result?.entries.map((entry) => entry.id)).toEqual(["oi-personal-other"]);
    expect(body.result?.counts).toEqual({ total: 1, gating: 0, yours: 1, clearsItself: 0 });
  });

  it("filters entries by kind", async () => {
    await seedDefaultPair();
    const res = await get("/v1/todo?kind=decision");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.result?.entries.map((entry) => entry.id)).toEqual(["oi-cross-decision"]);
    expect(body.result?.counts.total).toBe(1);
  });

  it("filters entries by group gating, yours, and clears-itself", async () => {
    await seedDefaultPair();
    const gating = (await (await get("/v1/todo?group=gating")).json()) as TodoBody;
    expect(gating.result?.entries.map((entry) => entry.id)).toEqual(["oi-cross-decision"]);
    expect(gating.result?.counts.gating).toBe(1);

    const yours = (await (await get("/v1/todo?group=yours")).json()) as TodoBody;
    expect(yours.result?.entries.map((entry) => entry.id)).toEqual(["oi-personal-other"]);
    expect(yours.result?.counts.yours).toBe(1);

    const clears = (await (await get("/v1/todo?group=clears-itself")).json()) as TodoBody;
    expect(clears.result?.entries.map((entry) => entry.id)).toEqual(["oi-cross-decision"]);
    expect(clears.result?.counts.clearsItself).toBe(1);
  });

  it("reads the questions when one among several has a title with a line break", async () => {
    const question = (questionId: string, title: string) =>
      OwnerQuestion.fromRecord({
        questionId,
        revision: 1,
        askedBy: "fixture-lane",
        title,
        body: "Pick the base branch.",
        options: [
          { id: "approve", label: "Approve", consequence: "The lane proceeds." },
          { id: "decline", label: "Decline", consequence: "The lane stops." },
        ],
        recommendation: { optionId: "approve", because: "Default recommendation." },
        doorKind: "two-way",
        linkedRequestId: null,
        blocks: [],
        state: "open",
        askedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: null,
        answer: null,
        acknowledgement: null,
      }).toRecord();
    const repository = new OwnerQuestionRepositoryAdapter({ stateDir: tempDir });
    await repository.save(question("q-plain", "Which base?"), 0);
    await repository.save(question("q-broken", "Which\nbase?"), 0);

    const res = await get("/v1/todo");
    const body = (await res.json()) as TodoBody;
    expect(body.result?.sources.find((source) => source.source === "questions")?.status).toBe("read");
    expect(body.result?.entries.map((entry) => entry.id).sort()).toEqual(["q-broken", "q-plain"]);
    expect(JSON.stringify(body)).not.toContain("Which\\nbase?");
  });

  it("lists the open questions of a store that holds many answered ones", async () => {
    const askedAt = new Date(Date.now() - 60_000).toISOString();
    const accepted = {
      shape: "accept",
      optionId: "approve",
      text: null,
      reason: null,
      questionRevision: 1,
      answeredVia: "cli",
      answeredAt: askedAt,
      sessionId: null,
    };
    const question = (questionId: string, state: string, answer: unknown) => ({
      questionId,
      revision: 1,
      askedBy: "fixture-lane",
      title: "Which base?",
      body: "Pick the base branch.",
      options: [
        { id: "approve", label: "Approve", consequence: "The lane proceeds." },
        { id: "decline", label: "Decline", consequence: "The lane stops." },
      ],
      recommendation: { optionId: "approve", because: "Default recommendation." },
      doorKind: "two-way",
      linkedRequestId: null,
      blocks: [],
      state,
      askedAt,
      expiresAt: null,
      answer,
      acknowledgement: null,
    });
    const openIds = ["q-open-1", "q-open-2", "q-open-3"];
    writeFileSync(
      join(tempDir, "owner-questions.json"),
      JSON.stringify([
        ...Array.from({ length: 250 }, (_, index) => question(`q-answered-${index}`, "answered", accepted)),
        ...openIds.map((id) => question(id, "open", null)),
      ]),
    );
    const res = await get("/v1/todo");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.result?.entries.map((entry) => entry.id).sort()).toEqual(openIds);
    expect(body.result?.sources.find((source) => source.source === "questions")?.status).toBe("read");
  });

  it("returns 401 when Authorization header is absent or invalid", async () => {
    const absent = await get("/v1/todo", {});
    expect(absent.status).toBe(401);
    const invalid = await get("/v1/todo", { authorization: "Bearer nope" });
    expect(invalid.status).toBe(401);
  });

  it("returns 403 when presented token lacks read scope", async () => {
    configurePresentedTokenResolver(() => ({ tokenId: "tok-operate", scopes: ["operate"] }));
    const res = await get("/v1/todo");
    expect(res.status).toBe(403);
  });

  it("returns 403 for disallowed Origin header", async () => {
    const res = await get("/v1/todo", authHeaders({ origin: "http://untrusted.example" }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("Forbidden origin");
  });

  it("returns 501 NOT_IMPLEMENTED when runtime is unconfigured", async () => {
    configureFleetApiRuntime(null);
    const res = await get("/v1/todo");
    expect(res.status).toBe(501);
    const body = (await res.json()) as TodoBody;
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });

  it("returns 400 for array, invalid kind/group, or unknown query parameters", async () => {
    const bad = await get("/v1/todo?kind=secret&kind=backup");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as TodoBody).code).toBe("INVALID_REQUEST");

    for (const path of [
      "/v1/todo?kind=nope",
      "/v1/todo?group=nope",
      "/v1/todo?unknown=1",
      `/v1/todo?project=${encodeURIComponent("bad\u0007bell")}`,
    ]) {
      const res = await get(path);
      expect(res.status).toBe(400);
      expect(((await res.json()) as TodoBody).code).toBe("INVALID_REQUEST");
    }
  });

  it("returns 400 when readOwnerTodo returns refused invalid-request", async () => {
    const refused = {
      registerWorkOrder: {},
      readOwnerTodo: {
        execute: async () => ({ outcome: "refused", reason: "invalid-request" }),
      },
    } as unknown as WorkComposition;
    configureWorkComposition(refused);
    const res = await get("/v1/todo");
    expect(res.status).toBe(400);
    const body = (await res.json()) as TodoBody;
    expect(body.code).toBe("INVALID_REQUEST");
    expect(body.result).toBeNull();
    expect(JSON.stringify(body)).not.toContain("invalid-request");
  });

  it("reports complete: false when ownerItemsRead delegate is missing", async () => {
    const delegating = {
      registerWorkOrder: {},
      readOwnerTodo: new ReadOwnerTodoUseCase({
        ownerItemsRead: new OwnerItemsReadAdapter(undefined),
      }),
    } as unknown as WorkComposition;
    configureWorkComposition(delegating);
    await seedDefaultPair();
    const res = await get("/v1/todo");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.result?.complete).toBe(false);
    expect(body.result?.entries).toHaveLength(0);
    const itemsSource = body.result?.sources.find((source) => source.source === "owner-items");
    expect(itemsSource?.status).toBe("not-read");
  });

  it("preserves complete: false and unread source when a store is unreadable", async () => {
    mkdirSync(join(tempDir, "owner-items.json"));
    const res = await get("/v1/todo");
    expect(res.status).toBe(200);
    const body = (await res.json()) as TodoBody;
    expect(body.result?.complete).toBe(false);
    expect(body.result?.entries).toHaveLength(0);
    const itemsSource = body.result?.sources.find((source) => source.source === "owner-items");
    expect(itemsSource?.status).toBe("not-read");
  });

  it("returns 500 INTERNAL_ERROR without leaking details on unexpected throw or throwing getter", async () => {
    const throwing = {
      registerWorkOrder: {},
      readOwnerTodo: {
        execute: async () => {
          throw new Error("fixture unexpected failure with /tmp/secret-path");
        },
      },
    } as unknown as WorkComposition;
    configureWorkComposition(throwing);
    const res = await get("/v1/todo");
    expect(res.status).toBe(500);
    const body = (await res.json()) as TodoBody;
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.result).toBeNull();
    expect(JSON.stringify(body)).not.toContain("fixture unexpected failure");

    // A throwing getter on the query record is an unexpected fault too.
    const hostileQuery: Record<string, unknown> = {};
    Object.defineProperty(hostileQuery, "kind", {
      get() {
        throw new Error("hostile query getter fired");
      },
      enumerable: true,
    });
    const req = Object.assign(new (await import("node:http")).IncomingMessage({} as never), {
      method: "GET",
      url: "/v1/todo",
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
      aborted: false,
    }) as IncomingMessage;
    const res2 = { statusCode: 200, setHeader: () => {}, getHeader: () => {} };
    const event = createEvent(req, res2 as unknown as ServerResponse);
    (event as unknown as Record<string, unknown>).context = { query: hostileQuery };
    const outcome = (await (getHandler as (e: unknown) => Promise<unknown>)(event)) as TodoBody;
    expect(res2.statusCode).toBe(500);
    expect(outcome.code).toBe("INTERNAL_ERROR");
    expect(outcome.result).toBeNull();
  });
});
