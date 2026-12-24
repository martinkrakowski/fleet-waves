import "./nitro-globals.js";

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../../middleware/security.js";
import { getOperatorComposition, configureOperatorComposition } from "../operator/composition.js";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV } from "../runner/runner-operator-config.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { setActiveApiToken } from "../token.js";

const VALID_TOKEN = "a".repeat(32);
const STORE = "orchestrator-requests.json";
const CLAIMED = "01J0000000000000000000000A";
const DISPATCHED = "01J0000000000000000000000B";
const UNKNOWN = "01J0000000000000000000000C";
const AT = "2026-10-01T08:00:00.000Z";
const SESSION_MARKER = "session-marker";
const ORCHESTRATOR_MARKER = "orchestrator-marker";
const REASON_MARKER = "reason text marker";
const EXTRA_MARKER = "added-field-marker";

function stored(requestId: string, extra: object): object {
  return {
    schemaVersion: 1,
    requestId,
    revision: 2,
    kind: "start-lane-run",
    projectId: "example-project",
    target: { workOrderId: "work-order-1" },
    requestedBy: { via: "web", sessionId: SESSION_MARKER },
    createdAtIso: AT,
    expiresAtIso: "2026-10-01T08:30:00.000Z",
    updatedAtIso: AT,
    fence: 1,
    claimCount: 0,
    claim: { orchestratorId: ORCHESTRATOR_MARKER, fence: 1, leaseUntilIso: "2026-10-01T08:05:00.000Z" },
    deferredUntilIso: null,
    reason: null,
    linked: null,
    ...extra,
  };
}

const RECORDS = [
  stored(CLAIMED, { state: "claimed" }),
  stored(DISPATCHED, {
    state: "dispatched",
    revision: 3,
    linked: { runId: "run-1", journalKey: `request/${DISPATCHED}` },
  }),
];

const VIEW_KEYS = [
  "claimCount",
  "createdAtIso",
  "deferredUntilIso",
  "expiresAtIso",
  "kind",
  "linked",
  "projectId",
  "reason",
  "requestId",
  "requestedBy",
  "revision",
  "state",
  "target",
  "updatedAtIso",
];

describe("GET /v1/requests and GET /v1/requests/:id", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let listHandler: EventHandler;
  let getHandler: EventHandler;

  beforeAll(async () => {
    listHandler = (await import("../../routes/v1/requests/index.get.js")).default;
    getHandler = (await import("../../routes/v1/requests/[id].get.js")).default;
  });

  beforeEach(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-requests-")));
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    setActiveApiToken(null);
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/requests", eventHandler((event) => listHandler(event)));
    router.get("/v1/requests/:id", eventHandler((event) => getHandler(event)));
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
    configureRunnerFromEnv({});
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    setActiveApiToken(null);
  });

  function configureApi(): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
  }

  function seed(text: string = JSON.stringify(RECORDS)): void {
    writeFileSync(join(tempDir, STORE), text);
  }

  async function get(path: string, token = VALID_TOKEN): Promise<{ status: number; text: string; body: ReturnType<typeof JSON.parse> }> {
    const res = await fetch(`${baseUrl}/v1/requests${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  }

  it("answers 501 unconfigured", async () => {
    for (const path of ["", `/${CLAIMED}`]) {
      const res = await get(path);
      expect(res.status, path).toBe(501);
      expect(res.body.code, path).toBe("NOT_IMPLEMENTED");
    }
  });

  it("drops private request fields from list and get", async () => {
    configureApi();
    seed();
    const list = await get("");
    expect(list.status).toBe(200);
    expect(Object.keys(list.body.result).sort()).toEqual(["outcome", "requests", "truncated"]);
    expect(list.body.result.truncated).toBe(false);
    const [claimed, dispatched] = list.body.result.requests;
    for (const view of [claimed, dispatched]) {
      expect(Object.keys(view).sort()).toEqual(VIEW_KEYS);
      expect(view.requestedBy).toEqual({ via: "web" });
      expect(view.target).toEqual({ workOrderId: "work-order-1" });
    }
    expect(claimed.requestId).toBe(CLAIMED);
    expect(claimed.linked).toBeNull();
    expect(dispatched.linked).toEqual({ runId: "run-1" });

    const one = await get(`/${DISPATCHED}`);
    expect(one.status).toBe(200);
    expect(one.body.result).toEqual({ outcome: "found", request: dispatched });

    for (const text of [list.text, one.text]) {
      expect(text).not.toContain(SESSION_MARKER);
      expect(text).not.toContain(ORCHESTRATOR_MARKER);
      expect(text).not.toContain("journalKey");
      expect(text).not.toContain("request/");
      expect(text).not.toContain("fence");
    }
  });

  it("sends only the reason kind and no added field of a record", async () => {
    configureApi();
    const record = {
      ...(stored(CLAIMED, {}) as Record<string, unknown>),
      state: "refused",
      target: { attemptId: "attempt-1", added: EXTRA_MARKER },
      reason: { reasonKind: "capacity", detail: REASON_MARKER },
      linked: { attemptId: "attempt-2", journalKey: "request/x", added: EXTRA_MARKER },
      added: EXTRA_MARKER,
    } as never;
    const requests = getOperatorComposition().orchestratorRequests;
    vi.spyOn(requests, "list").mockResolvedValue({ outcome: "ok", requests: [record], truncated: true });
    vi.spyOn(requests, "get").mockResolvedValue({ outcome: "found", request: record });
    for (const path of ["", `/${CLAIMED}`]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.text, path).not.toContain(REASON_MARKER);
      expect(res.text, path).not.toContain(EXTRA_MARKER);
      const view = res.body.result.request ?? res.body.result.requests[0];
      expect(view.reason, path).toEqual({ reasonKind: "capacity" });
      expect(view.target, path).toEqual({ attemptId: "attempt-1" });
      expect(view.linked, path).toEqual({ attemptId: "attempt-2" });
    }
    expect((await get("")).body.result.truncated).toBe(true);
  });

  it("refuses a bad list query", async () => {
    configureApi();
    seed();
    for (const query of [
      "?limit=0",
      "?limit=abc",
      "?limit=1&limit=2",
      "?state=nope-marker",
      "?unknown=1",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
    ]) {
      const res = await get(query);
      expect(res.status, query).toBe(422);
      expect(res.body.code, query).toBe("REFUSED");
      expect(res.body.result, query).toEqual({ reason: "invalid orchestrator request list query" });
    }
  });

  it("never lists nothing for an unreadable store", async () => {
    configureApi();
    const corrupt = "{ not valid json";
    seed(corrupt);
    const before = readdirSync(tempDir).sort();
    // Twice: the first read must leave the store where the second one finds it.
    for (const path of ["", "", `/${CLAIMED}`, `/${CLAIMED}`]) {
      const res = await get(path);
      expect(res.status, path).toBe(503);
      expect(res.body.code, path).toBe("STORE_UNAVAILABLE");
      expect(res.body.result, path).toBeNull();
    }
    expect(readdirSync(tempDir).sort()).toEqual(before);
    expect(readFileSync(join(tempDir, STORE), "utf8")).toBe(corrupt);
  });

  it("answers 404 for an unknown request", async () => {
    configureApi();
    seed();
    const res = await get(`/${UNKNOWN}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("refuses a bad id with 400", async () => {
    configureApi();
    seed();
    for (const id of ["%E0%A4%A", "a%00b", "not-an-id"]) {
      const res = await get(`/${id}`);
      expect(res.status, id).toBe(400);
      expect(res.body.code, id).toBe("BAD_REQUEST");
    }
  });

  it("answers 422 for any other refusal of a read", async () => {
    configureApi();
    vi.spyOn(getOperatorComposition().orchestratorRequests, "get").mockResolvedValue({
      outcome: "refused",
      code: "invalid-store-config",
      reason: "fixed reason",
    });
    const res = await get(`/${CLAIMED}`);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("REFUSED");
  });

  it("refuses both kinds of runner client token", async () => {
    configureApi();
    seed();
    const operate = randomBytes(32).toString("base64url");
    const read = randomBytes(32).toString("base64url");
    const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
    const file = join(tempDir, "clients");
    writeFileSync(file, `jobs operate ${digest(operate)}\nstatus read ${digest(read)}\n`);
    chmodSync(file, 0o600);
    expect(configureRunnerFromEnv({ [RUNNER_CLIENT_DIGEST_FILE_ENV]: file })).toEqual({ ok: true });
    for (const token of [operate, read]) {
      for (const path of ["", `/${CLAIMED}`]) {
        const res = await get(path, token);
        // 403, not 401: the token authenticates and the route refuses it.
        expect(res.status, path).toBe(403);
        expect(res.text, path).not.toContain(CLAIMED);
      }
    }
  });
});
