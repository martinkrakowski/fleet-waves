// Nitro auto-imports h3 utilities into the global scope at build time;
// vitest does not, so install the shared shim before any route module evaluates.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import securityMiddleware from "../../middleware/security.js";
import {
  configurePresentedTokenResolver,
  type PresentedTokenResolver,
} from "../presented-token.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { setActiveApiToken } from "../token.js";

const VALID_TOKEN = "c".repeat(32);

interface Envelope {
  readonly operationId: string;
  readonly code: string;
  readonly result: Record<string, unknown> | null;
}

interface ListedToken {
  readonly id: string;
  readonly orgId: string;
  readonly createdBy: string;
  readonly expiresAt: string;
  readonly scopes: readonly string[];
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

describe("organisation token routes", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let listHandler: EventHandler;
  let createHandler: EventHandler;
  let rotateHandler: EventHandler;
  let revokeHandler: EventHandler;

  beforeAll(async () => {
    listHandler = (await import("../../routes/v1/tokens/index.get.js")).default;
    createHandler = (await import("../../routes/v1/tokens/index.post.js")).default;
    rotateHandler = (await import("../../routes/v1/tokens/[id]/rotate.post.js")).default;
    revokeHandler = (await import("../../routes/v1/tokens/[id]/revoke.post.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-tokens-"));
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(null);

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/tokens", listHandler);
    router.post("/v1/tokens", createHandler);
    router.post("/v1/tokens/:id/rotate", rotateHandler);
    router.post("/v1/tokens/:id/revoke", revokeHandler);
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
  });

  function authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${VALID_TOKEN}`, "content-type": "application/json" };
  }

  async function list(): Promise<Response> {
    return fetch(`${baseUrl}/v1/tokens`, { headers: authHeaders() });
  }

  async function create(body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/v1/tokens`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
  }

  async function post(path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
  }

  async function listTokens(): Promise<readonly ListedToken[]> {
    const response = await list();
    const body = (await response.json()) as Envelope;
    const result = body.result as { tokens: ListedToken[] };
    return result.tokens;
  }

  it("lists no token before one is created", async () => {
    const response = await list();
    expect(response.status).toBe(200);
    const body = (await response.json()) as Envelope;
    expect(body.code).toBe("OK");
    expect(body.result).toEqual({ tokens: [] });
  });

  it("creates a token, shows the secret once and stores only its digest", async () => {
    const response = await create({ scopes: ["read", "operate"], expiresInDays: 30 });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Envelope;
    expect(body.code).toBe("OK");
    const result = body.result as { id: string; secret: string; expiresAt: string };
    expect(result.id).toMatch(/^tok_[0-9a-f]{24}$/);
    expect(result.secret.length).toBeGreaterThanOrEqual(8);
    expect(result.secret.length).toBeLessThanOrEqual(128);
    expect(result.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const listed = await listTokens();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(result.id);
    expect(listed[0]?.scopes).toEqual(["read", "operate"]);
    expect(listed[0]?.revokedAt).toBeNull();
    expect(listed[0]?.lastUsedAt).toBeNull();
    expect(Object.keys(listed[0] ?? {})).not.toContain("secret");

    const stored = readFileSync(join(tempDir, "api-tokens.json"), "utf8");
    expect(stored).not.toContain(result.secret);
    expect(stored).toContain(result.id);
  });

  it("refuses a body that asks for the orchestrate scope", async () => {
    const response = await create({ scopes: ["read", "orchestrate"] });
    expect(response.status).toBe(422);
    const body = (await response.json()) as Envelope;
    expect(body.code).toBe("REFUSED");
    expect(await listTokens()).toEqual([]);
  });

  it("refuses a body with an expiry outside one through ninety days", async () => {
    expect((await create({ scopes: ["read"], expiresInDays: 0 })).status).toBe(422);
    expect((await create({ scopes: ["read"], expiresInDays: 91 })).status).toBe(422);
    expect((await create({ scopes: ["read"], expiresInDays: 1.5 })).status).toBe(422);
    expect((await create({ scopes: ["read"], expiresInDays: "30" })).status).toBe(422);
    expect(await listTokens()).toEqual([]);
  });

  it("refuses a body that carries a field the route does not own", async () => {
    const response = await create({ scopes: ["read"], secret: "smuggled" });
    expect(response.status).toBe(422);
    expect(await listTokens()).toEqual([]);
  });

  it("rotates a token: the old token is revoked and the successor keeps its scopes and expiry", async () => {
    const created = (await (await create({ scopes: ["read", "tail"] })).json()) as Envelope;
    const createdResult = created.result as { id: string; secret: string; expiresAt: string };

    const response = await post(`/v1/tokens/${createdResult.id}/rotate`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Envelope;
    const rotated = body.result as { id: string; secret: string; expiresAt: string };
    expect(rotated.id).not.toBe(createdResult.id);
    expect(rotated.secret).not.toBe(createdResult.secret);
    expect(rotated.expiresAt).toBe(createdResult.expiresAt);

    const listed = await listTokens();
    expect(listed).toHaveLength(2);
    const old = listed.find((token) => token.id === createdResult.id);
    const successor = listed.find((token) => token.id === rotated.id);
    expect(old?.revokedAt).not.toBeNull();
    expect(old?.scopes).toEqual(["read", "tail"]);
    expect(successor?.revokedAt).toBeNull();
    expect(successor?.scopes).toEqual(["read", "tail"]);
  });

  it("revokes a token and answers with the moment of the revocation", async () => {
    const created = (await (await create({ scopes: ["read"] })).json()) as Envelope;
    const id = (created.result as { id: string }).id;

    const response = await post(`/v1/tokens/${id}/revoke`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Envelope;
    const revoked = body.result as { id: string; revokedAt: string };
    expect(revoked.id).toBe(id);
    expect(revoked.revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Object.keys(revoked)).not.toContain("secret");

    const listed = await listTokens();
    expect(listed[0]?.revokedAt).toBe(revoked.revokedAt);
  });

  it("answers not found for a token id the organisation does not hold", async () => {
    const response = await post("/v1/tokens/tok_000000000000000000000000/revoke");
    expect(response.status).toBe(404);
    const body = (await response.json()) as Envelope;
    expect(body.code).toBe("NOT_FOUND");
  });

  it("records one authority event for every change and never a secret", async () => {
    const created = (await (await create({ scopes: ["read"] })).json()) as Envelope;
    const id = (created.result as { id: string }).id;
    const rotated = (await (
      await post(`/v1/tokens/${id}/rotate`)
    ).json()) as Envelope;
    const successorId = (rotated.result as { id: string }).id;
    await post(`/v1/tokens/${successorId}/revoke`);

    const trail = readFileSync(join(tempDir, "token-authority-events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    expect(trail).toHaveLength(3);
    const actions = trail.map((line) => (JSON.parse(line) as { action: string }).action);
    expect(actions).toEqual(["create", "rotate", "revoke"]);
    expect(trail.join("\n")).not.toContain((created.result as { secret: string }).secret);
  });

  it("keeps every token when two creates arrive at once", async () => {
    const answers = await Promise.all([
      create({ scopes: ["read"] }),
      create({ scopes: ["tail"] }),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    const listed = await listTokens();
    expect(listed).toHaveLength(2);
    expect(listed.map((token) => token.id).sort()).toEqual(
      listed.map((token) => token.id).slice().sort(),
    );
    expect(new Set(listed.map((token) => token.id)).size).toBe(2);
  });

  it("refuses an unauthenticated read", async () => {
    const response = await fetch(`${baseUrl}/v1/tokens`);
    expect(response.status).toBe(401);
  });

  it("refuses a session token that lacks the operate scope", async () => {
    const resolver: PresentedTokenResolver = () => ({
      tokenId: "tok-session",
      scopes: ["read"],
      actor: "owner-session",
    });
    configurePresentedTokenResolver(resolver);
    expect((await create({ scopes: ["read"] })).status).toBe(403);
    // The list needs the read scope, which the same token holds.
    expect((await list()).status).toBe(200);
  });

  it("answers not implemented when the runtime has no state directory", async () => {
    configureFleetApiRuntime(null);
    const response = await list();
    expect(response.status).toBe(501);
    const body = (await response.json()) as Envelope;
    expect(body.code).toBe("NOT_IMPLEMENTED");
  });
});
