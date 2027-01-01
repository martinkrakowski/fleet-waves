import "./nitro-globals.js";

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrchestratorRequestRecord } from "@fleet/operator-coordination";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityMiddleware from "../../middleware/security.js";
import { getOperatorComposition, configureOperatorComposition } from "../operator/composition.js";
import { configurePresentedTokenResolver } from "../presented-token.js";
import { configureRunnerFromEnv } from "../runner/runner-operator-config.js";
import { configureFleetApiRuntime } from "../runtime.js";
import {
  configureSessionExchange,
  getInteractiveSession,
  mintSessionToken,
  registerInteractiveSession,
} from "../session-exchange.js";
import { setActiveApiToken } from "../token.js";

const VALID_TOKEN = "a".repeat(32);
const STORE = "orchestrator-requests.json";
const REQUEST_ID = "01JB0000000000000000000000";
const PROJECT = "example-project";
const WORK_ORDER = "work-order-example-1";
const AT = "2026-10-01T08:00:00.000Z";
const NO_SESSION = "orchestrator request create requires a web session";
const EXTRA_FIELDS =
  "orchestrator request create accepts only requestId, kind, projectId and target";

interface ApiResponse {
  status: number;
  text: string;
  body: {
    operationId?: string;
    code?: string;
    result?: Record<string, unknown> | null;
    error?: string;
  };
}

interface Session {
  readonly token: string;
  readonly sessionId: string;
  readonly scopes: readonly string[];
}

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

/** The closed body of a create: an id, a kind, a project and its one target id. */
function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: REQUEST_ID,
    kind: "start-lane-run",
    projectId: PROJECT,
    target: { workOrderId: WORK_ORDER },
    ...overrides,
  };
}

/** One stored request in the store's own file shape. */
function storedRecord(requestId: string, sessionId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    requestId,
    revision: 1,
    kind: "start-lane-run",
    projectId: PROJECT,
    target: { workOrderId: WORK_ORDER },
    requestedBy: { via: "web", sessionId },
    createdAtIso: AT,
    expiresAtIso: "2026-10-01T08:30:00.000Z",
    updatedAtIso: AT,
    state: "queued",
    fence: 0,
    claimCount: 0,
    claim: null,
    deferredUntilIso: null,
    reason: null,
    linked: null,
  };
}

function storedRecords(stateDir: string): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(join(stateDir, STORE), "utf8")) as Array<Record<string, unknown>>;
}

describe("POST /v1/requests", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let createHandler: EventHandler;
  let session: Session;

  beforeAll(async () => {
    createHandler = (await import("../../routes/v1/requests/index.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-request-write-")));
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    configureRunnerFromEnv({});
    setActiveApiToken(null);
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.post("/v1/requests", eventHandler((event) => createHandler(event)));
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
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    configureRunnerFromEnv({});
    setActiveApiToken(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  function configureApi(
    scopes: readonly string[] = ["read", "message"],
    mintedScopes: readonly string[] = ["message"],
  ): Session {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    const established = registerInteractiveSession({ actor: "owner", scopes });
    const session = established === null ? null : getInteractiveSession(established.sessionId);
    const minted = session === null ? null : mintSessionToken(session, mintedScopes);
    if (minted === null) {
      throw new Error("session token minting failed");
    }
    return { token: minted.token, sessionId: minted.sessionId, scopes: minted.scopes };
  }

  function seed(text: string): void {
    writeFileSync(join(tempDir, STORE), text);
  }

  async function post(body: unknown, token: string = session.token): Promise<ApiResponse> {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const res = await fetch(`${baseUrl}/v1/requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: payload,
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as ApiResponse["body"] };
  }

  it("answers 501 unconfigured", async () => {
    const res = await post(createBody(), VALID_TOKEN);
    expect(res.status).toBe(501);
    expect(res.body.code).toBe("NOT_IMPLEMENTED");
  });

  it("creates for the shared bearer and refuses a token without a web session", async () => {
    session = configureApi(["message"]);
    const create = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "create");

    const shared = await post(createBody(), VALID_TOKEN);
    expect(shared.status).toBe(200);
    expect(shared.body.code).toBe("OK");
    expect(shared.body.result?.outcome).toBe("created");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[1]).toEqual({ via: "web", sessionId: "shared-bearer" });
    expect(storedRecords(tempDir)[0]?.requestedBy).toEqual({
      via: "web",
      sessionId: "shared-bearer",
    });

    // A message-scoped token still has no web session: the token id is never a session id.
    configurePresentedTokenResolver(() => ({ tokenId: "token-without-session", scopes: ["message"] }));
    const noSession = await post(createBody(), session.token);
    expect(noSession.status).toBe(422);
    expect(noSession.body.result).toEqual({ reason: NO_SESSION });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("never takes the requester from the body", async () => {
    session = configureApi();
    const create = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "create");
    const spoofedBodies = [
      createBody({ requestedBy: { via: "web", sessionId: "spoofed-session" } }),
      createBody({ sessionId: "spoofed-session" }),
      createBody({ actor: "spoofed-actor" }),
      createBody({ nowIso: AT }),
    ];
    for (const body of spoofedBodies) {
      const res = await post(body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("REFUSED");
      expect(res.body.result).toEqual({ reason: EXTRA_FIELDS });
    }
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(join(tempDir, STORE))).toBe(false);
  });

  it("refuses a bad body", async () => {
    session = configureApi();
    const invalidJson = await post("{ not json");
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.code).toBe("BAD_REQUEST");
    for (const body of ["[]", "42", '"text"']) {
      const res = await post(body);
      expect(res.status, body).toBe(400);
      expect(res.body.code, body).toBe("BAD_REQUEST");
    }
    const oversized = await post(`${" ".repeat(64 * 1024)}${JSON.stringify(createBody())}`);
    expect(oversized.status).toBe(413);
    expect(oversized.body.code).toBe("BAD_REQUEST");
  });

  it("refuses missing, wrong-typed, extra and reserved-key bodies", async () => {
    session = configureApi();
    const create = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "create");
    const refusedBodies: Array<[string, unknown]> = [
      ["null body", "null"],
      ["missing requestId", { kind: "start-lane-run", projectId: PROJECT, target: { workOrderId: WORK_ORDER } }],
      ["missing kind", { requestId: REQUEST_ID, projectId: PROJECT, target: { workOrderId: WORK_ORDER } }],
      ["missing projectId", { requestId: REQUEST_ID, kind: "start-lane-run", target: { workOrderId: WORK_ORDER } }],
      ["missing target", { requestId: REQUEST_ID, kind: "start-lane-run", projectId: PROJECT }],
      ["numeric requestId", createBody({ requestId: 7 })],
      ["null kind", createBody({ kind: null })],
      ["array projectId", createBody({ projectId: [] })],
      ["string target", createBody({ target: WORK_ORDER })],
      ["array target", createBody({ target: [] })],
      ["empty target", createBody({ target: {} })],
    ];
    for (const [label, body] of refusedBodies) {
      const res = await post(body);
      expect(res.status, label).toBe(422);
      expect(res.body.code, label).toBe("REFUSED");
      expect(res.body.result, label).not.toBeNull();
    }
    // The closed-body check stops extra and reserved keys before the use case sees them.
    create.mockClear();
    for (const body of [createBody({ extra: "marker" }), createBody({ prototype: 1 })]) {
      const res = await post(body);
      expect(res.status).toBe(422);
      expect(res.body.result).toEqual({ reason: EXTRA_FIELDS });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("maps each create outcome", async () => {
    session = configureApi();
    const create = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "create");
    create.mockResolvedValueOnce({
      outcome: "refused",
      code: "invalid-input",
      reason: "fixed refusal reason",
    });
    const refused = await post(createBody());
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("REFUSED");
    expect(refused.body.result).toEqual({ reason: "fixed refusal reason" });

    create.mockResolvedValueOnce({
      outcome: "unknown",
      code: "io-error",
      reason: "fixed store fault",
    });
    const unknown = await post(createBody());
    expect(unknown.status).toBe(503);
    expect(unknown.body.code).toBe("STORE_UNAVAILABLE");
    expect(unknown.body.result).toBeNull();
    expect(unknown.text).not.toContain("fixed store fault");

    // A corrupted store is a real unknown outcome, never an empty store or a create.
    const corrupt = "{ not valid json";
    seed(corrupt);
    const unavailable = await post(createBody());
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.code).toBe("STORE_UNAVAILABLE");
    expect(readFileSync(join(tempDir, STORE), "utf8")).toBe(corrupt);
  });

  it("answers a repeated create with the stored request", async () => {
    session = configureApi();
    const first = await post(createBody());
    expect(first.status).toBe(200);
    expect(first.body.code).toBe("OK");
    expect(first.body.result?.outcome).toBe("created");
    const view = first.body.result?.request as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(VIEW_KEYS);
    expect(view.requestId).toBe(REQUEST_ID);
    expect(view.revision).toBe(1);
    expect(view.state).toBe("queued");
    expect(view.requestedBy).toEqual({ via: "web" });
    expect(view.target).toEqual({ workOrderId: WORK_ORDER });
    const records = storedRecords(tempDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      requestId: REQUEST_ID,
      revision: 1,
      requestedBy: { via: "web", sessionId: session.sessionId },
    });

    const before = readFileSync(join(tempDir, STORE), "utf8");
    const repeated = await post(createBody());
    expect(repeated.status).toBe(200);
    expect(repeated.body.result).toEqual({ outcome: "exists", request: view });
    expect(readFileSync(join(tempDir, STORE), "utf8")).toBe(before);

    const changed = await post(createBody({ projectId: "other-project" }));
    expect(changed.status).toBe(422);
    expect(changed.body.code).toBe("REFUSED");

    const other = registerInteractiveSession({ actor: "owner", scopes: ["message"] });
    const otherSession = other === null ? null : getInteractiveSession(other.sessionId);
    const otherMinted = otherSession === null ? null : mintSessionToken(otherSession, ["message"]);
    if (otherMinted === null) {
      throw new Error("session token minting failed");
    }
    const otherResponse = await post(createBody(), otherMinted.token);
    expect(otherResponse.status).toBe(422);
    expect(otherResponse.body.code).toBe("REFUSED");
    expect(storedRecords(tempDir)).toHaveLength(1);
    expect(storedRecords(tempDir)[0].revision).toBe(1);
    expect(readFileSync(join(tempDir, STORE), "utf8")).toBe(before);
  });

  it("requires the message scope", async () => {
    session = configureApi(["read"], ["read"]);
    const readOnly = await post(createBody());
    expect(readOnly.status).toBe(403);
    expect(readOnly.text).not.toContain(REQUEST_ID);
    expect(existsSync(join(tempDir, STORE))).toBe(false);
  });

  it("never sends the session id", async () => {
    session = configureApi();
    const created = await post(createBody());
    expect(created.status).toBe(200);
    expect(created.text).not.toContain(session.sessionId);

    const repeated = await post(createBody());
    expect(repeated.status).toBe(200);
    expect(repeated.body.result?.outcome).toBe("exists");
    expect(repeated.text).not.toContain(session.sessionId);

    seed(
      JSON.stringify([
        { ...(storedRecord(REQUEST_ID, session.sessionId) as Record<string, unknown>), projectId: "other-project" },
      ]),
    );
    const changed = await post(createBody());
    expect(changed.status).toBe(422);
    expect(changed.text).not.toContain(session.sessionId);
  });
});

describe("POST /v1/requests/:id/cancel", () => {
  const CANCEL_EXTRA_FIELDS = "orchestrator request cancel accepts only expectedRevision";

  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let cancelHandler: EventHandler;
  let session: Session;

  beforeAll(async () => {
    cancelHandler = (await import("../../routes/v1/requests/[id]/cancel.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-request-cancel-")));
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    configureRunnerFromEnv({});
    setActiveApiToken(null);
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.post("/v1/requests/:id/cancel", eventHandler((event) => cancelHandler(event)));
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
    configureFleetApiRuntime(null);
    configureOperatorComposition(null);
    configurePresentedTokenResolver(null);
    configureSessionExchange();
    configureRunnerFromEnv({});
    setActiveApiToken(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  function configureApi(
    scopes: readonly string[] = ["read", "message"],
    mintedScopes: readonly string[] = ["message"],
  ): Session {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    const established = registerInteractiveSession({ actor: "owner", scopes });
    const active = established === null ? null : getInteractiveSession(established.sessionId);
    const minted = active === null ? null : mintSessionToken(active, mintedScopes);
    if (minted === null) {
      throw new Error("session token minting failed");
    }
    return { token: minted.token, sessionId: minted.sessionId, scopes: minted.scopes };
  }

  function seed(text: string): void {
    writeFileSync(join(tempDir, STORE), text);
  }

  async function post(
    body: unknown,
    token: string = session.token,
    requestId: string = REQUEST_ID,
  ): Promise<ApiResponse> {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const res = await fetch(`${baseUrl}/v1/requests/${encodeURIComponent(requestId)}/cancel`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        // With a charset parameter the body parser preserves a scalar constructor key for the route to refuse.
        "content-type": "application/json; charset=utf-8",
      },
      body: payload,
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as ApiResponse["body"] };
  }

  it("answers cancel 501 unconfigured", async () => {
    const cancel = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "cancel");
    const res = await post({ expectedRevision: 1 }, VALID_TOKEN);
    expect(res.status).toBe(501);
    expect(res.body.code).toBe("NOT_IMPLEMENTED");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("refuses an extra field on cancel", async () => {
    session = configureApi();
    const cancel = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "cancel");
    const extraBodies: Array<Record<string, unknown>> = [
      { expectedRevision: 1, nowIso: AT },
      { expectedRevision: 1, sessionId: "spoofed-session" },
      { expectedRevision: 1, requestedBy: { via: "web", sessionId: "spoofed-session" } },
      { expectedRevision: 1, actor: "spoofed-actor" },
      { expectedRevision: 1, extra: "marker" },
      { expectedRevision: 1, constructor: "marker" },
      { expectedRevision: 1, prototype: 1 },
    ];
    for (const body of extraBodies) {
      const res = await post(body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("REFUSED");
      expect(res.body.result).toEqual({ reason: CANCEL_EXTRA_FIELDS });
    }
    expect(cancel).not.toHaveBeenCalled();
    expect(existsSync(join(tempDir, STORE))).toBe(false);
  });

  it("refuses a bad cancel body", async () => {
    session = configureApi();
    const cancel = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "cancel");
    const invalidJson = await post("{ not json");
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.code).toBe("BAD_REQUEST");
    for (const body of ["[]", "42", '"text"']) {
      const res = await post(body);
      expect(res.status, body).toBe(400);
      expect(res.body.code, body).toBe("BAD_REQUEST");
    }
    const oversized = await post(`${" ".repeat(64 * 1024)}${JSON.stringify({ expectedRevision: 1 })}`);
    expect(oversized.status).toBe(413);
    expect(oversized.body.code).toBe("BAD_REQUEST");

    const invalidBodies: Array<[string, unknown]> = [
      ["null body", "null"],
      ["missing expectedRevision", {}],
      ["null expectedRevision", { expectedRevision: null }],
      ["string expectedRevision", { expectedRevision: "1" }],
      ["array expectedRevision", { expectedRevision: [] }],
      ["fractional expectedRevision", { expectedRevision: 1.5 }],
      ["zero expectedRevision", { expectedRevision: 0 }],
    ];
    for (const [label, body] of invalidBodies) {
      const res = await post(body);
      expect(res.status, label).toBe(422);
      expect(res.body.code, label).toBe("REFUSED");
      expect(res.body.result, label).not.toBeNull();
    }
    expect(cancel).toHaveBeenCalledTimes(invalidBodies.length);
    cancel.mockClear();
    const badParam = await post({ expectedRevision: 1 }, session.token, "bad\nid");
    expect(badParam.status).toBe(400);
    expect(badParam.body.code).toBe("BAD_REQUEST");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("maps each cancel outcome", async () => {
    session = configureApi();
    const stored = storedRecord(REQUEST_ID, session.sessionId) as unknown as OrchestratorRequestRecord;
    const cancelled = { ...stored, revision: 2, state: "cancelled" as const };
    const cancel = vi.spyOn(getOperatorComposition().orchestratorRequestWrites, "cancel");

    cancel.mockResolvedValueOnce({ outcome: "not-found", requestId: REQUEST_ID });
    const missing = await post({ expectedRevision: 1 });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    expect(missing.body.result).toBeNull();

    cancel.mockResolvedValueOnce({
      outcome: "refused",
      code: "state",
      reason: "fixed refusal reason",
    });
    const refused = await post({ expectedRevision: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("REFUSED");
    expect(refused.body.result).toEqual({ reason: "fixed refusal reason" });

    cancel.mockResolvedValueOnce({
      outcome: "unknown",
      code: "io-error",
      reason: "fixed store fault",
    });
    const unknown = await post({ expectedRevision: 1 });
    expect(unknown.status).toBe(503);
    expect(unknown.body.code).toBe("STORE_UNAVAILABLE");
    expect(unknown.body.result).toBeNull();
    expect(unknown.text).not.toContain("fixed store fault");

    cancel.mockResolvedValueOnce({ outcome: "unchanged", request: stored });
    const unchanged = await post({ expectedRevision: 1 });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.code).toBe("OK");
    expect(Object.keys(unchanged.body.result?.request as Record<string, unknown>).sort()).toEqual(VIEW_KEYS);
    expect(unchanged.body.result).toEqual({
      outcome: "unchanged",
      request: unchanged.body.result?.request,
    });

    cancel.mockResolvedValueOnce({ outcome: "cancelled", request: cancelled });
    const mockedCancelled = await post({ expectedRevision: 1 });
    expect(mockedCancelled.status).toBe(200);
    expect(mockedCancelled.body.result?.outcome).toBe("cancelled");
    expect((mockedCancelled.body.result?.request as Record<string, unknown>).state).toBe("cancelled");

    cancel.mockRestore();
    seed(JSON.stringify([stored]));
    const real = await post({ expectedRevision: 1 });
    expect(real.status).toBe(200);
    expect(real.body.code).toBe("OK");
    expect(real.body.result?.outcome).toBe("cancelled");
    const view = real.body.result?.request as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(VIEW_KEYS);
    expect(view.state).toBe("cancelled");
    expect(view.revision).toBe(2);
    expect(view.requestedBy).toEqual({ via: "web" });
    expect(storedRecords(tempDir)[0]).toMatchObject({
      requestId: REQUEST_ID,
      revision: 2,
      state: "cancelled",
    });

    const afterCancel = storedRecords(tempDir);
    expect(afterCancel).toHaveLength(1);
    const staleRevision = await post({ expectedRevision: 1 });
    expect(staleRevision.status).toBe(422);
    expect(staleRevision.body.code).toBe("REFUSED");
    expect(storedRecords(tempDir)).toEqual(afterCancel);
    const terminal = await post({ expectedRevision: 2 });
    expect(terminal.status).toBe(422);
    expect(terminal.body.code).toBe("REFUSED");
    expect(storedRecords(tempDir)).toEqual(afterCancel);
    const absent = await post({ expectedRevision: 1 }, session.token, "01JB0000000000000000000001");
    expect(absent.status).toBe(404);
    expect(absent.body.code).toBe("NOT_FOUND");

    const corrupt = "{ not valid json";
    seed(corrupt);
    const unavailable = await post({ expectedRevision: 1 });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.code).toBe("STORE_UNAVAILABLE");
    expect(readFileSync(join(tempDir, STORE), "utf8")).toBe(corrupt);
  });

  it("requires the message scope to cancel", async () => {
    session = configureApi(["read"], ["read"]);
    const readOnly = await post({ expectedRevision: 1 });
    expect(readOnly.status).toBe(403);
    expect(readOnly.text).not.toContain(REQUEST_ID);
    expect(existsSync(join(tempDir, STORE))).toBe(false);
  });

  it("never sends the session id on cancel", async () => {
    session = configureApi();
    seed(JSON.stringify([storedRecord(REQUEST_ID, session.sessionId)]));
    const cancelled = await post({ expectedRevision: 1 });
    expect(cancelled.status).toBe(200);
    expect(cancelled.text).not.toContain(session.sessionId);

    const other = configureApi();
    seed(JSON.stringify([storedRecord(REQUEST_ID, session.sessionId)]));
    const byOtherSession = await post({ expectedRevision: 1 }, other.token);
    expect(byOtherSession.status).toBe(200);
    expect(byOtherSession.body.result?.outcome).toBe("cancelled");
    expect(byOtherSession.text).not.toContain(session.sessionId);
    expect(byOtherSession.text).not.toContain(other.sessionId);

    seed(JSON.stringify([storedRecord(REQUEST_ID, session.sessionId)]));
    const absent = await post({ expectedRevision: 1 }, other.token, "01JB0000000000000000000001");
    expect(absent.status).toBe(404);
    expect(absent.text).not.toContain(session.sessionId);
    expect(absent.text).not.toContain(other.sessionId);

    const refused = await post({ expectedRevision: 7 }, other.token);
    expect(refused.status).toBe(422);
    expect(refused.text).not.toContain(session.sessionId);
    expect(refused.text).not.toContain(other.sessionId);

    // A store that does not parse, with the stored session id in its text.
    seed(JSON.stringify([storedRecord(REQUEST_ID, session.sessionId)]).slice(0, -1));
    const unavailable = await post({ expectedRevision: 1 }, other.token);
    expect(unavailable.status).toBe(503);
    expect(unavailable.text).not.toContain(session.sessionId);
    expect(unavailable.text).not.toContain(other.sessionId);
  });
});
