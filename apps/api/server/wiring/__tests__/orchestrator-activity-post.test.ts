// Nitro auto-imports h3 utilities into the global scope at build time;
// vitest does not, so install the shared shim before any route module evaluates.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import securityMiddleware from "../../middleware/security.js";
import { setActiveApiToken } from "../token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configurePresentedTokenResolver, SHARED_BEARER_TOKEN_ID } from "../presented-token.js";
import { configureOperatorComposition, getOperatorComposition } from "../operator/composition.js";
import {
  list,
  parseActivitySummary,
  record,
  resetActivityRing,
  type ActivitySummary,
} from "../operator/activity-ring.js";

const VALID_TOKEN = "a".repeat(32);
const SESSION_ID = "orch-activity-1";
const OWNER_TOKEN_ID = "token-activity-owner";
const SCOPE_REASON = "the presenting token lacks the orchestrate scope";
const NOT_OWNER_REASON = "this session was registered by another token";
const RETIRED_REASON = "this session is retired";

const REGISTRATION = {
  orchestratorId: SESSION_ID,
  cliKind: "claude-code",
  model: "example-provider/example-model",
  host: "example-host",
  projects: ["example-project"],
  claims: ["dispatch-attempt"],
};

const VALID_SUMMARY: ActivitySummary = {
  toolName: "shell.run",
  durationMs: 1250,
  exitCode: 0,
  atIso: "2026-12-31T10:11:12.345Z",
};

/**
 * Boundary refusal contract:
 * - `readObjectBody` throws an h3 error with statusCode 413 (> 4096 bytes, before parsing)
 *   or 400 (invalid JSON, non-object body); `errorEnvelope` turns either into a typed
 *   BAD_REQUEST envelope with that status.
 * - `routeParam` throws a named h3 400 error on a malformed parameter; `errorEnvelope`
 *   turns it into a typed BAD_REQUEST envelope.
 * - `parseActivitySummary` refuses with a typed `{ ok: false, reason }` result; it never
 *   throws and never echoes the input.
 * Assertions below pin each of these choices, so no refusal is left implied.
 */

describe("POST /v1/orchestrators/:id/activity", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;

  let registerHandler: EventHandler;
  let retireHandler: EventHandler;
  let activityHandler: EventHandler;

  beforeAll(async () => {
    registerHandler = (await import("../../routes/v1/orchestrators/index.post.js")).default;
    retireHandler = (await import("../../routes/v1/orchestrators/[id]/retire.post.js")).default;
    activityHandler = (await import("../../routes/v1/orchestrators/[id]/activity.post.js")).default;
  });

  beforeEach(async () => {
    resetActivityRing();
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-activity-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    presentAs(OWNER_TOKEN_ID, ["orchestrate"]);

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.post("/v1/orchestrators", registerHandler);
    router.post("/v1/orchestrators/:id/retire", retireHandler);
    router.post("/v1/orchestrators/:id/activity", activityHandler);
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
    resetActivityRing();
  });

  function presentAs(tokenId: string, scopes: readonly string[]): void {
    configurePresentedTokenResolver(() => ({ tokenId, scopes: [...scopes] }));
  }

  function authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${VALID_TOKEN}` };
  }

  async function postRaw(
    path: string,
    raw: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json", ...extraHeaders },
      body: raw,
    });
  }

  async function post(path: string, body: unknown): Promise<Response> {
    return postRaw(path, JSON.stringify(body));
  }

  async function registerSession(): Promise<void> {
    const res = await post("/v1/orchestrators", REGISTRATION);
    expect(res.status).toBe(200);
  }

  async function postSummary(summary: ActivitySummary = VALID_SUMMARY): Promise<Response> {
    return post(`/v1/orchestrators/${SESSION_ID}/activity`, summary);
  }

  async function expectBadRequest(res: Response): Promise<void> {
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("BAD_REQUEST");
    expect(body.result).toBeNull();
  }

  it("records a summary for the session of the presenting token", async () => {
    await registerSession();

    const first = await postSummary();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      operationId: expect.any(String),
      code: "OK",
      result: { outcome: "recorded" },
    });
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);

    const secondSummary: ActivitySummary = {
      toolName: "git.diff",
      durationMs: 42,
      exitCode: null,
      atIso: "2026-12-31T10:12:00.000Z",
    };
    const second = await postSummary(secondSummary);
    expect(second.status).toBe(200);
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY, secondSummary]);
  });

  it("records nothing for a session the token does not own", async () => {
    await registerSession();
    presentAs("token-activity-other", ["orchestrate"]);

    const res = await postSummary();
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("FORBIDDEN");
    expect(body.result.reason).toBe(NOT_OWNER_REASON);
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("records nothing for a token without the scope", async () => {
    await registerSession();
    // The shared bearer passes the middleware, so the handler's own scope guard is exercised.
    presentAs(SHARED_BEARER_TOKEN_ID, ["read"]);

    const handlerRefusal = await postSummary();
    expect(handlerRefusal.status).toBe(403);
    const body = await handlerRefusal.json();
    expect(body.code).toBe("FORBIDDEN");
    expect(body.result.reason).toBe(SCOPE_REASON);
    expect(list(SESSION_ID)).toEqual([]);

    presentAs(OWNER_TOKEN_ID, ["read"]);
    const middlewareRefusal = await postSummary();
    expect(middlewareRefusal.status).toBe(403);
    expect(await middlewareRefusal.json()).toEqual({ error: "Forbidden: scope required" });
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("records nothing for an unknown or retired session", async () => {
    await registerSession();

    const unknown = await post(
      "/v1/orchestrators/orch-activity-unknown/activity",
      VALID_SUMMARY,
    );
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).code).toBe("NOT_FOUND");

    const retired = await post(`/v1/orchestrators/${SESSION_ID}/retire`, {});
    expect(retired.status).toBe(200);

    const afterRetire = await postSummary();
    expect(afterRetire.status).toBe(422);
    const body = await afterRetire.json();
    expect(body.code).toBe("REFUSED");
    expect(body.result.reason).toBe(RETIRED_REASON);
    expect(list(SESSION_ID)).toEqual([]);
    expect(list("orch-activity-unknown")).toEqual([]);
  });

  it("records nothing when the session retires while the request is in flight", async () => {
    await registerSession();
    const base = getOperatorComposition();
    const originalList = base.listOrchestratorSessions;
    let listCalls = 0;
    const wrappedList = Object.assign(
      Object.create(Object.getPrototypeOf(originalList)) as typeof originalList,
      originalList,
      {
        listOrchestratorSessions: async (
          input: Parameters<typeof originalList.listOrchestratorSessions>[0],
        ) => {
          listCalls += 1;
          const snapshot = await originalList.listOrchestratorSessions(input);
          if (listCalls === 1) {
            const retired = await post(`/v1/orchestrators/${SESSION_ID}/retire`, {});
            expect(retired.status).toBe(200);
          }
          return snapshot;
        },
      },
    );
    configureOperatorComposition({ ...base, listOrchestratorSessions: wrappedList });

    const res = await postSummary();
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("REFUSED");
    expect(body.result.reason).toBe(RETIRED_REASON);
    expect(list(SESSION_ID)).toEqual([]);
  });

  async function retire(status = 200): Promise<void> {
    expect((await post(`/v1/orchestrators/${SESSION_ID}/retire`, {})).status).toBe(status);
  }

  it("answers another token on a retired session as not its own", async () => {
    await registerSession();
    await retire();
    record(SESSION_ID, VALID_SUMMARY);
    presentAs("token-activity-other", ["orchestrate"]);

    const res = await postSummary();
    expect(res.status).toBe(403);
    expect((await res.json()).result.reason).toBe(NOT_OWNER_REASON);
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);
  });

  it("drops the summaries of a session when it is retired", async () => {
    await registerSession();
    record("orch-activity-2", VALID_SUMMARY);
    // The second round is a repeated retire, which answers the same.
    for (let round = 0; round < 2; round += 1) {
      record(SESSION_ID, VALID_SUMMARY);
      await retire();
      expect(list(SESSION_ID)).toEqual([]);
    }
    expect(list("orch-activity-2")).toEqual([VALID_SUMMARY]);
  });

  it("keeps the summaries when another token asks to retire the session", async () => {
    await registerSession();
    record(SESSION_ID, VALID_SUMMARY);
    presentAs("token-activity-other", ["orchestrate"]);
    await retire(403);
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);

    presentAs(OWNER_TOKEN_ID, ["orchestrate"]);
    await retire();
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("keeps the summaries until a retirement succeeds", async () => {
    await registerSession();
    record(SESSION_ID, VALID_SUMMARY);
    vi.spyOn(getOperatorComposition().retireOrchestratorSession, "retireOrchestratorSession")
      .mockResolvedValueOnce({ outcome: "refused", reason: "refused" })
      .mockRejectedValueOnce(new Error("store unavailable"));
    for (const status of [422, 500]) {
      await retire(status);
      expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);
    }
    await retire();
    expect(list(SESSION_ID)).toEqual([]);
  });

  /** Named promises that a test opens by hand. */
  function gates() {
    const made = new Map<string, { promise: Promise<void>; open: () => void }>();
    const gate = (name: string) => {
      let open = (): void => undefined;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      const found = made.get(name) ?? { promise, open };
      made.set(name, found);
      return found;
    };
    return { open: (name: string) => gate(name).open(), opened: (name: string) => gate(name).promise };
  }

  // "read" is the last read before the record, "reread" the one after it. A commit before "read"
  // refuses there, so nothing is recorded or read again; the other rows are every remaining order.
  // The answer of "reread" is held back until all steps are done.
  it.each([
    ["read record reread commit forget", 200],
    ["read record commit reread forget", 422],
    ["read record commit forget reread", 422],
    ["read commit record reread forget", 422],
    ["read commit record forget reread", 422],
    ["read commit forget record reread", 422],
    ["commit read forget", 422],
    ["commit forget read", 422],
    ["read commit forget record failed-reread", 500],
  ])("leaves no summary of a retired session: %s", async (order, status) => {
    await registerSession();
    record(SESSION_ID, VALID_SUMMARY);
    record("orch-activity-2", VALID_SUMMARY);
    const { open, opened } = gates();
    const { listOrchestratorSessions: sessions, retireOrchestratorSession: retirement } = getOperatorComposition();
    const readNow = sessions.listOrchestratorSessions.bind(sessions);
    const retireNow = retirement.retireOrchestratorSession.bind(retirement);
    const heldRead = (step: string, answer: string) => async () => {
      open(`${step} reached`);
      await opened(step);
      const snapshot = await readNow({});
      open(`${step} done`);
      await opened(answer);
      if (step === "reread" && order.endsWith("failed-reread")) {
        throw new Error("store unavailable");
      }
      return snapshot;
    };
    vi.spyOn(sessions, "listOrchestratorSessions")
      .mockImplementationOnce(() => readNow({}))
      .mockImplementationOnce(heldRead("read", "record"))
      .mockImplementationOnce(heldRead("reread", "end"));
    vi.spyOn(retirement, "retireOrchestratorSession").mockImplementationOnce(async (...args) => {
      const result = await retireNow(...args);
      open("commit done");
      await opened("forget");
      return result;
    });

    const activity = postSummary({ ...VALID_SUMMARY, toolName: "git.diff" });
    await opened("read reached");
    let retired: Promise<void> | undefined;
    const reread = async () => {
      open("reread");
      await opened("reread done");
    };
    const steps: Record<string, () => Promise<void> | undefined> = {
      read: async () => {
        open("read");
        await opened("read done");
      },
      record: async () => {
        open("record");
        await opened("reread reached");
      },
      reread,
      "failed-reread": reread,
      commit: async () => {
        retired = retire();
        await opened("commit done");
      },
      forget: () => {
        open("forget");
        return retired;
      },
    };
    for (const step of order.split(" ")) {
      await steps[step]();
    }
    open("record");
    open("end");
    expect((await activity).status).toBe(status);
    expect(list(SESSION_ID)).toEqual([]);
    expect(list("orch-activity-2")).toEqual([VALID_SUMMARY]);
  });

  it("takes back only the summary of the request whose second read failed", async () => {
    await registerSession();
    const { open, opened } = gates();
    const sessions = getOperatorComposition().listOrchestratorSessions;
    const readNow = sessions.listOrchestratorSessions.bind(sessions);
    vi.spyOn(sessions, "listOrchestratorSessions")
      .mockImplementationOnce(() => readNow({}))
      .mockImplementationOnce(() => readNow({}))
      .mockImplementationOnce(async () => {
        open("first recorded");
        await opened("second answered");
        throw new Error("store unavailable");
      });

    const first = postSummary();
    await opened("first recorded");
    const [earlier] = list(SESSION_ID);
    expect((await postSummary()).status).toBe(200);
    open("second answered");
    expect((await first).status).toBe(500);
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);
    expect(list(SESSION_ID)[0]).not.toBe(earlier);
  });

  it("refuses a missing, mistyped or out-of-range field", async () => {
    await registerSession();
    const invalidBodies: unknown[] = [
      { durationMs: 1, exitCode: 0, atIso: VALID_SUMMARY.atIso },
      { toolName: VALID_SUMMARY.toolName, exitCode: 0, atIso: VALID_SUMMARY.atIso },
      { toolName: VALID_SUMMARY.toolName, durationMs: 1, atIso: VALID_SUMMARY.atIso },
      { toolName: VALID_SUMMARY.toolName, durationMs: 1, exitCode: 0 },
      { ...VALID_SUMMARY, toolName: null },
      { ...VALID_SUMMARY, toolName: 7 },
      { ...VALID_SUMMARY, toolName: "a".repeat(129) },
      { ...VALID_SUMMARY, toolName: "shell.run!" },
      { ...VALID_SUMMARY, durationMs: -1 },
      { ...VALID_SUMMARY, durationMs: 86_400_001 },
      { ...VALID_SUMMARY, durationMs: 1.5 },
      { ...VALID_SUMMARY, durationMs: "1250" },
      { ...VALID_SUMMARY, exitCode: 256 },
      { ...VALID_SUMMARY, exitCode: -256 },
      { ...VALID_SUMMARY, exitCode: 1.5 },
      { ...VALID_SUMMARY, exitCode: "0" },
      { ...VALID_SUMMARY, exitCode: undefined },
      { ...VALID_SUMMARY, atIso: "2026-12-31T10:11:12Z" },
      { ...VALID_SUMMARY, atIso: "2026-02-30T00:00:00.000Z" },
      { ...VALID_SUMMARY, atIso: "2026-12-31T11:11:12.345+01:00" },
      { ...VALID_SUMMARY, atIso: "not-a-time" },
    ];
    for (const body of invalidBodies) {
      await expectBadRequest(await postSummary(body as ActivitySummary));
    }
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("refuses a body over the size limit", async () => {
    await registerSession();
    // Trailing JSON whitespace keeps the decoded value a valid summary, so only the byte cap can refuse it.
    const oversized = `${JSON.stringify(VALID_SUMMARY)}${" ".repeat(4096)}`;
    const res = await postRaw(`/v1/orchestrators/${SESSION_ID}/activity`, oversized);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("BAD_REQUEST");
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("refuses a body carrying arguments or output", async () => {
    await registerSession();
    for (const extra of ["arguments", "toolArguments", "output", "result", "nowIso"]) {
      await expectBadRequest(
        await postSummary({ ...VALID_SUMMARY, [extra]: "ignored" } as ActivitySummary),
      );
    }
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("refuses a secret-shaped tool name", async () => {
    await registerSession();
    const secretShaped = `ghp_${"A".repeat(20)}`;
    expect(parseActivitySummary({ ...VALID_SUMMARY, toolName: secretShaped }).ok).toBe(false);
    await expectBadRequest(
      await postSummary({ ...VALID_SUMMARY, toolName: secretShaped }),
    );

    // A non-secret name of the same length is accepted, so the secret guard is what refused it.
    const control = await postSummary({ ...VALID_SUMMARY, toolName: `ghq_${"B".repeat(20)}` });
    expect(control.status).toBe(200);
    expect(list(SESSION_ID)).toEqual([{ ...VALID_SUMMARY, toolName: `ghq_${"B".repeat(20)}` }]);
  });

  it("keeps the list bounded", async () => {
    await registerSession();
    for (let index = 0; index < 105; index += 1) {
      const res = await postSummary({
        toolName: `tool.step.${index}`,
        durationMs: index,
        exitCode: null,
        atIso: "2026-12-31T10:11:12.345Z",
      });
      expect(res.status).toBe(200);
    }
    const summaries = list(SESSION_ID);
    expect(summaries).toHaveLength(100);
    expect(summaries[0].toolName).toBe("tool.step.5");
    expect(summaries[99].toolName).toBe("tool.step.104");

    resetActivityRing();
    for (let index = 0; index < 65; index += 1) {
      record(`session-${index}`, VALID_SUMMARY);
    }
    expect(list("session-0")).toEqual([]);
    expect(list("session-1")).toEqual([VALID_SUMMARY]);
    expect(list("session-64")).toEqual([VALID_SUMMARY]);
  });

  // Hostile input: the route parameter and the JSON body are decoded once at the
  // boundary (readObjectBody, routeParam, parseActivitySummary). `readObjectBody`
  // and `routeParam` throw h3 errors with statusCode 400/413 which `errorEnvelope`
  // reports as typed BAD_REQUEST envelopes; `parseActivitySummary` returns a typed
  // `{ ok: false, reason }` refusal, as pinned below.
  it("refuses malformed JSON text or a non-object body with a typed 400 envelope", async () => {
    await registerSession();
    const path = `/v1/orchestrators/${SESSION_ID}/activity`;
    for (const raw of ["{not-json", "null", "[]", '"text"', "123"]) {
      await expectBadRequest(await postRaw(path, raw));
    }
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("refuses reserved keys and array-like fields with a typed 400 envelope", async () => {
    await registerSession();
    const extraCases: unknown[] = [
      { ...VALID_SUMMARY, prototype: "x" },
      { ...VALID_SUMMARY, constructor: "x" },
      [VALID_SUMMARY],
      { ...VALID_SUMMARY, toolName: { 0: "a", length: 1 } },
      { ...VALID_SUMMARY, durationMs: [1] },
      { ...VALID_SUMMARY, exitCode: { 0: 0, length: 1 } },
    ];
    for (const body of extraCases) {
      await expectBadRequest(await postSummary(body as ActivitySummary));
    }
    expect(list(SESSION_ID)).toEqual([]);
  });

  it("refuses reserved and array-like keys directly as typed results in parseActivitySummary", () => {
    const protoBody = JSON.parse(
      `{"__proto__":{"polluted":true},"toolName":"shell.run","durationMs":1,"exitCode":0,"atIso":"2026-12-31T10:11:12.345Z"}`,
    ) as Record<string, unknown>;
    const constructorBody = JSON.parse(
      `{"constructor":{"prototype":{}},"toolName":"shell.run","durationMs":1,"exitCode":0,"atIso":"2026-12-31T10:11:12.345Z"}`,
    ) as Record<string, unknown>;
    const arrayLikeBody = {
      length: 4,
      toolName: VALID_SUMMARY.toolName,
      durationMs: VALID_SUMMARY.durationMs,
      exitCode: VALID_SUMMARY.exitCode,
      atIso: VALID_SUMMARY.atIso,
    };
    // A typed refusal carries a non-empty fixed reason and never throws.
    for (const body of [
      protoBody,
      constructorBody,
      { ...VALID_SUMMARY, prototype: "x" },
      { ...VALID_SUMMARY, constructor: "x" },
      arrayLikeBody,
      { ...VALID_SUMMARY, toolName: null },
      { ...VALID_SUMMARY, durationMs: "1" },
    ] as Record<string, unknown>[]) {
      const result = parseActivitySummary(body);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe("string");
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
    expect(parseActivitySummary(protoBody).ok).toBe(false);
    expect(parseActivitySummary(constructorBody).ok).toBe(false);
    expect(parseActivitySummary({ ...VALID_SUMMARY, prototype: "x" }).ok).toBe(false);
    expect(parseActivitySummary({ ...VALID_SUMMARY, constructor: "x" }).ok).toBe(false);
    expect(parseActivitySummary(arrayLikeBody).ok).toBe(false);
    expect(parseActivitySummary({ ...VALID_SUMMARY, toolName: null }).ok).toBe(false);
    expect(parseActivitySummary({ ...VALID_SUMMARY, durationMs: "1" }).ok).toBe(false);
    expect(parseActivitySummary({ ...VALID_SUMMARY })).toEqual({ ok: true, summary: VALID_SUMMARY });
  });

  it("refuses a malformed route parameter with a typed 400 envelope", async () => {
    await registerSession();
    const res = await postSummary();
    expect(res.status).toBe(200);
    const malformed = await post(
      "/v1/orchestrators/%E0%A4%A/activity",
      VALID_SUMMARY,
    );
    await expectBadRequest(malformed);
    expect(list(SESSION_ID)).toEqual([VALID_SUMMARY]);
  });
});
