/**
 * AW4 route tests for GET /v1/runs/:id/watch: the 501 unconfigured answer,
 * the security scope behaviour, the redacted cursor-polling flow against the
 * real composition, the outcome -> status mapping, and the query whitelist
 * that never echoes a rejected value.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { redactWatchLine } from "@fleet/work-execution";
import securityMiddleware from "../server/middleware/security.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";
import {
  configureWorkComposition,
  createConfiguredWorkComposition,
  type WorkComposition,
} from "../server/wiring/work/composition.js";
import type { WatchLaneRunResult } from "@fleet/work-execution";

const VALID_TOKEN = "a".repeat(32);
const RUN_ID = "run-01JB0000000000000000000000";
const RUN_ID_MISSING = "run-01JB0000000000000000000002";

/** A secret-shaped fixture string the canonical registry actually matches. */
const SECRET_CANDIDATES: readonly string[] = [
  `sk-or-v1-${"a".repeat(64)}`,
  `sk-${"a".repeat(51)}`,
  `ghp_${"A".repeat(36)}`,
  `AKIA${"A".repeat(16)}`,
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
];

function fixtureSecret(): string {
  const match = SECRET_CANDIDATES.find((candidate) => {
    const redacted = redactWatchLine(candidate);
    return redacted.ok && redacted.redacted;
  });
  if (match === undefined) {
    throw new Error("test fixture: no candidate matched a registry pattern");
  }
  return match;
}

describe("GET /v1/runs/:id/watch (AW4)", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let watchGet: EventHandler;

  beforeAll(async () => {
    watchGet = (await import("../server/routes/v1/runs/[id]/watch.get.js")).default;
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-runs-watch-test-"));
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
    delete process.env.FLEET_STATE_DIR;

    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/runs/:id/watch", eventHandler((event) => watchGet(event)));
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    configurePresentedTokenResolver(null);
    configureWorkComposition(null);
  });

  function configureApi(scope: "read" | "operate" = "read"): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({
      tokenId: "test-session",
      scopes: [scope],
    }));
  }

  async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${VALID_TOKEN}`, ...headers },
    });
  }

  async function getNoAuth(path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`);
  }

  interface Envelope {
    code: string;
    result: Record<string, unknown> | null;
    operationId: string;
  }

  async function envelopeOf(response: Response): Promise<Envelope> {
    return (await response.json()) as Envelope;
  }

  it("answers 501 NOT_IMPLEMENTED when work composition is unconfigured", async () => {
    const response = await getNoAuth("/v1/runs/run-01JB0000000000000000000000/watch");
    expect(response.status).toBe(501);
    expect((await envelopeOf(response)).code).toBe("NOT_IMPLEMENTED");
  });

  it("refuses unauthenticated requests with 401 and non-read scopes with 403", async () => {
    configureApi("read");
    const unauthenticated = await getNoAuth(`/v1/runs/${RUN_ID}/watch`);
    expect(unauthenticated.status).toBe(401);

    configureApi("operate");
    const forbidden = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: string }).error).toBe(
      "Forbidden: scope required",
    );
  });

  it("GET /v1/runs/:id/watch returns redacted lines and advances cursor across polls", async () => {
    configureApi("read");
    const secret = fixtureSecret();
    const body = `first plain line\nsecond ${secret} line\nthird plain line\n`;
    const watchDir = join(tempDir, "watch-logs");
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, `${RUN_ID}.log`), body, "utf8");

    const first = await get(`/v1/runs/${RUN_ID}/watch?cursor=0`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstEnvelope = await envelopeOf(first);
    expect(firstEnvelope.code).toBe("OK");
    const firstResult = firstEnvelope.result as {
      outcome: string;
      exitCode: number;
      lines: string[];
      nextCursor: number;
      eof: boolean;
      redactedCount: number;
    };
    expect(firstResult.outcome).toBe("ok");
    expect(firstResult.exitCode).toBe(0);
    expect(firstResult.lines).toHaveLength(3);
    expect(JSON.stringify(firstResult)).not.toContain(secret);
    expect(firstResult.lines[1]).toMatch(/\[REDACTED:[A-Za-z0-9-]+\]/);
    expect(firstResult.redactedCount).toBe(1);
    expect(firstResult.eof).toBe(true);
    expect(firstResult.nextCursor).toBe(Buffer.byteLength(body, "utf8"));

    const second = await get(`/v1/runs/${RUN_ID}/watch?cursor=${firstResult.nextCursor}`);
    expect(second.status).toBe(200);
    const secondResult = (await envelopeOf(second)).result as typeof firstResult;
    expect(secondResult.outcome).toBe("ok");
    expect(secondResult.lines).toEqual([]);
    expect(secondResult.eof).toBe(true);
    expect(secondResult.nextCursor).toBe(firstResult.nextCursor);
  });

  it("GET /v1/runs/:id/watch maps not-found, cursor-expired, unavailable, and budget-exhausted outcomes", async () => {
    configureApi("read");

    // 404: a run with no retained stream.
    const missing = await get(`/v1/runs/${RUN_ID_MISSING}/watch`);
    expect(missing.status).toBe(404);
    expect((await envelopeOf(missing)).code).toBe("NOT_FOUND");

    // 410: a cursor beyond the file's size is expired.
    const watchDir = join(tempDir, "watch-logs");
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, `${RUN_ID}.log`), "one line\n", "utf8");
    const expired = await get(`/v1/runs/${RUN_ID}/watch?cursor=4096`);
    expect(expired.status).toBe(410);
    const expiredEnvelope = await envelopeOf(expired);
    expect(expiredEnvelope.code).toBe("CURSOR_EXPIRED");
    expect((expiredEnvelope.result as { earliestCursor: number }).earliestCursor).toBe(0);

    // 503 and 429: mapped from the use case answers through a scripted watch.
    const base = createConfiguredWorkComposition({ stateDir: tempDir });
    const scripted: WatchLaneRunResult = {
      outcome: "unavailable",
      exitCode: 1,
      reason: "timeout",
    };
    const scriptedComposition: WorkComposition = {
      ...base,
      watchLaneRun: {
        watchLaneRun: async () => scripted,
        execute: async () => scripted,
      },
    };
    configureWorkComposition(scriptedComposition);
    const unavailable = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(unavailable.status).toBe(503);
    expect((await envelopeOf(unavailable)).code).toBe("STREAM_UNAVAILABLE");

    const budgeted: WatchLaneRunResult = { outcome: "budget-exhausted", exitCode: 1 };
    configureWorkComposition({
      ...base,
      watchLaneRun: {
        watchLaneRun: async () => budgeted,
        execute: async () => budgeted,
      },
    });
    const limited = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(limited.status).toBe(429);
    expect((await envelopeOf(limited)).code).toBe("RATE_LIMITED");

    // 400: the use case's own refusal mapping.
    const refused: WatchLaneRunResult = {
      outcome: "refused",
      exitCode: 1,
      reasonCode: "invalid-run-id",
    };
    configureWorkComposition({
      ...base,
      watchLaneRun: {
        watchLaneRun: async () => refused,
        execute: async () => refused,
      },
    });
    const refusedResponse = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(refusedResponse.status).toBe(400);
    expect((await envelopeOf(refusedResponse)).code).toBe("INVALID_REQUEST");
  });

  it("GET /v1/runs/:id/watch refuses malformed runId, invalid cursor, repeated cursor, and path or host query fields without echoing", async () => {
    configureApi("read");
    const watchDir = join(tempDir, "watch-logs");
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, `${RUN_ID}.log`), "one line\n", "utf8");

    const malformedRunId = await get(`/v1/runs/not%20a%20run%20id/watch`);
    expect(malformedRunId.status).toBe(400);
    const malformedEnvelope = await envelopeOf(malformedRunId);
    expect(malformedEnvelope.code).toBe("INVALID_REQUEST");
    expect((malformedEnvelope.result as { reasonCode: string }).reasonCode).toBe("invalid-run-id");
    expect(JSON.stringify(malformedEnvelope)).not.toContain("not a run id");

    const refusalKeys = ["outcome", "exitCode", "reasonCode"];

    const badCursors: readonly string[] = [
      "-1",
      "",
      "012",
      "1.5",
      "abc",
      "999999999999999999999",
    ];
    for (const cursor of badCursors) {
      const response = await get(`/v1/runs/${RUN_ID}/watch?cursor=${encodeURIComponent(cursor)}`);
      expect(response.status, `cursor=${cursor}`).toBe(400);
      const body = await envelopeOf(response);
      expect(body.code, `cursor=${cursor}`).toBe("INVALID_REQUEST");
      expect(
        (body.result as { reasonCode: string }).reasonCode,
        `cursor=${cursor}`,
      ).toBe("invalid-cursor");
      expect(Object.keys(body.result ?? {}), `cursor=${cursor}`).toEqual(refusalKeys);
    }

    // A repeated cursor parameter is an array, never a value.
    const repeated = await get(`/v1/runs/${RUN_ID}/watch?cursor=1&cursor=2`);
    expect(repeated.status).toBe(400);
    const repeatedBody = await envelopeOf(repeated);
    expect(repeatedBody.code).toBe("INVALID_REQUEST");
    expect((repeatedBody.result as { reasonCode: string }).reasonCode).toBe("invalid-cursor");

    const extraKeys: readonly [string, string][] = [
      ["path", "/etc/passwd"],
      ["host", "evil.example"],
      ["rootDir", "/var/tmp"],
      ["nowIso", "2026-12-14T00:00:00Z"],
      ["cursorX", "7"],
    ];
    for (const [key, value] of extraKeys) {
      const response = await get(
        `/v1/runs/${RUN_ID}/watch?${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
      );
      expect(response.status, `${key}=${value}`).toBe(400);
      const body = await envelopeOf(response);
      expect(body.code, `${key}=${value}`).toBe("INVALID_REQUEST");
      expect((body.result as { reasonCode: string }).reasonCode).toBe("invalid-request");
      expect(Object.keys(body.result ?? {}), `${key}=${value}`).toEqual(refusalKeys);
      if (value.length > 8) {
        expect(JSON.stringify(body), `${key}=${value}`).not.toContain(value);
      }
    }
  });
});
