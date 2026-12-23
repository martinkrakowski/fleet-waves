import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { types } from "node:util";
import {
  createApp,
  createRouter,
  eventHandler,
  toNodeListener,
  type EventHandler,
} from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type LaneStreamTailPort,
  type LaneStreamTailRequest,
  type WatchLaneRunResult,
} from "@fleet/work-execution";
import { WatchLaneRunUseCase } from "@fleet/work-execution/use-cases";
import securityMiddleware from "../server/middleware/security.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { setActiveApiToken } from "../server/wiring/token.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";
import {
  configureWorkComposition,
  workComposition,
} from "../server/wiring/work/composition.js";

const VALID_TOKEN = "w".repeat(32);
const RUN_ID = "run-01JB0000000000000000000000";
const UNKNOWN_RUN_ID = "run-01JB0000000000000000000009";
const AWS_ACCESS_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

interface Envelope {
  readonly operationId: string;
  readonly code: string;
  readonly result: unknown;
}

describe("GET /v1/runs/:id/watch", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let watchGet: EventHandler;

  beforeAll(async () => {
    watchGet = (await import("../server/routes/v1/runs/[id]/watch.get.js"))
      .default;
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
    router.get(
      "/v1/runs/:id/watch",
      eventHandler((event) => watchGet(event)),
    );
    app.use(router.handler);

    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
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

  function configureApi(
    scope: "read" | "operate" = "read",
    tokenId = "watch-test-caller",
  ): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver(() => ({ tokenId, scopes: [scope] }));
    configureWorkComposition(null);
  }

  function configureWatchTail(streamTail: LaneStreamTailPort): void {
    const composition = workComposition();
    composition.watchLaneRun = new WatchLaneRunUseCase({
      streamTail,
      isProxy: types.isProxy,
    });
    configureWorkComposition(composition);
  }

  function configureWatchCall(
    watchLaneRun: (request: unknown) => Promise<WatchLaneRunResult>,
  ): void {
    const composition = workComposition();
    composition.watchLaneRun = {
      watchLaneRun,
      execute: async () => {
        throw new Error("not used");
      },
    };
    configureWorkComposition(composition);
  }

  async function get(path: string, authenticated = true): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      headers: authenticated ? { authorization: `Bearer ${VALID_TOKEN}` } : {},
    });
  }

  async function envelopeOf(response: Response): Promise<Envelope> {
    return (await response.json()) as Envelope;
  }

  it("answers 501 NOT_IMPLEMENTED when work composition is unconfigured", async () => {
    configureApi("read", "watch-unconfigured");

    const response = await get(`/v1/runs/${RUN_ID}/watch`);

    expect(response.status).toBe(501);
    const body = await envelopeOf(response);
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });

  it("refuses unauthenticated requests with 401 and non-read scopes with 403", async () => {
    configureApi("read", "watch-authentication");

    const unauthenticated = await get(`/v1/runs/${RUN_ID}/watch`, false);
    expect(unauthenticated.status).toBe(401);

    configureApi("operate", "watch-forbidden");
    const forbidden = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: "Forbidden: scope required",
    });
  });

  it("GET /v1/runs/:id/watch returns redacted lines and advances cursor across polls", async () => {
    configureApi("read", "watch-redaction");
    const requests: LaneStreamTailRequest[] = [];
    configureWatchTail({
      tailLaneStream: async (request) => {
        requests.push(request);
        if (request.cursor === undefined) {
          return {
            outcome: "ok",
            lines: [`first ${AWS_ACCESS_KEY}`],
            nextCursor: 17,
            eof: false,
          };
        }
        return {
          outcome: "ok",
          lines: ["second"],
          nextCursor: 23,
          eof: true,
        };
      },
    });

    const first = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(first.status).toBe(200);
    const firstBody = await envelopeOf(first);
    expect(firstBody.code).toBe("OK");
    const firstResult = firstBody.result as {
      outcome: string;
      lines: string[];
      nextCursor: number;
      redactedCount: number;
    };
    expect(firstResult.outcome).toBe("ok");
    expect(firstResult.lines).toHaveLength(1);
    expect(firstResult.lines[0]).toContain("[REDACTED:aws-access-key]");
    expect(firstResult.lines[0]).not.toContain(AWS_ACCESS_KEY);
    expect(firstResult.nextCursor).toBe(17);
    expect(firstResult.redactedCount).toBe(1);

    const second = await get(`/v1/runs/${RUN_ID}/watch?cursor=17`);
    expect(second.status).toBe(200);
    const secondBody = await envelopeOf(second);
    expect(secondBody.code).toBe("OK");
    expect((secondBody.result as { lines: string[] }).lines).toEqual([
      "second",
    ]);
    expect(requests.map((request) => request.cursor)).toEqual([undefined, 17]);
  });

  it("GET /v1/runs/:id/watch maps not-found, cursor-expired, unavailable, and budget-exhausted outcomes", async () => {
    configureApi("read", "watch-outcomes");

    configureWatchTail({
      tailLaneStream: async () => ({ outcome: "not-found" }),
    });
    const notFound = await get(`/v1/runs/${UNKNOWN_RUN_ID}/watch`);
    expect(notFound.status).toBe(404);
    expect((await envelopeOf(notFound)).code).toBe("NOT_FOUND");

    configureWatchTail({
      tailLaneStream: async () => ({
        outcome: "cursor-expired",
        earliestCursor: 9,
      }),
    });
    const expired = await get(`/v1/runs/${RUN_ID}/watch?cursor=1`);
    expect(expired.status).toBe(410);
    expect((await envelopeOf(expired)).code).toBe("CURSOR_EXPIRED");

    configureWatchTail({
      tailLaneStream: async () => ({
        outcome: "unavailable",
        reason: "unreadable",
      }),
    });
    const unavailable = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(unavailable.status).toBe(503);
    expect((await envelopeOf(unavailable)).code).toBe("UNAVAILABLE");

    configureWatchCall(async () => ({
      outcome: "budget-exhausted",
      exitCode: 1,
    }));
    const exhausted = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(exhausted.status).toBe(429);
    expect((await envelopeOf(exhausted)).code).toBe("RATE_LIMITED");

    configureWatchCall(async () =>
      ({
        outcome: "ok",
        exitCode: 0,
        lines: Array(1),
        nextCursor: 0,
        eof: true,
        redactedCount: 0,
      }) as unknown as WatchLaneRunResult,
    );
    const malformed = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(malformed.status).toBe(503);
    expect((await envelopeOf(malformed)).code).toBe("UNAVAILABLE");
  });

  it("GET /v1/runs/:id/watch refuses malformed runId, invalid cursor, repeated cursor, and path or host query fields without echoing", async () => {
    configureApi("read", "watch-invalid-input");
    let tailCalls = 0;
    configureWatchTail({
      tailLaneStream: async () => {
        tailCalls += 1;
        return { outcome: "not-found" };
      },
    });

    for (const runId of [
      "not-a-run",
      "%252E%252E",
      "s%6B-ABCDEFGHIJKLMNOPQRSTUVWX",
    ]) {
      const response = await get(`/v1/runs/${runId}/watch`);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await envelopeOf(response);
      expect(body.code).toBe("INVALID_REQUEST");
      expect(body.result).toEqual({
        outcome: "refused",
        exitCode: 1,
        reasonCode: "invalid-run-id",
      });
    }

    for (const cursor of [
      "-1",
      "-0",
      "1.5",
      "01",
      "",
      "abc",
      "NaN",
      "Infinity",
      "9007199254740992",
    ]) {
      const response = await get(
        `/v1/runs/${RUN_ID}/watch?cursor=${encodeURIComponent(cursor)}`,
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await envelopeOf(response);
      expect(body.code).toBe("INVALID_REQUEST");
      expect(body.result).toEqual({
        outcome: "refused",
        exitCode: 1,
        reasonCode: "invalid-cursor",
      });
    }

    const repeated = await get(`/v1/runs/${RUN_ID}/watch?cursor=1&cursor=2`);
    expect(repeated.status).toBe(400);
    expect((await envelopeOf(repeated)).result).toEqual({
      outcome: "refused",
      exitCode: 1,
      reasonCode: "invalid-cursor",
    });

    for (const query of [
      "path=%2Fetc%2Fpasswd",
      "host=example.com",
      "rootDir=%2Ftmp%2Flogs",
      "nowIso=2026-12-19T00%3A00%3A00.000Z",
    ]) {
      const response = await get(`/v1/runs/${RUN_ID}/watch?${query}`);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await envelopeOf(response);
      expect(body.code).toBe("INVALID_REQUEST");
      expect(body.result).toEqual({
        outcome: "refused",
        exitCode: 1,
        reasonCode: "invalid-request",
      });
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("/etc/passwd");
      expect(serialized).not.toContain("example.com");
      expect(serialized).not.toContain("/tmp/logs");
      expect(serialized).not.toContain("2026-12-19");
    }

    expect(tailCalls).toBe(0);
  });

  it("charges unknown run ids to the caller's budget and answers 429", async () => {
    configureApi("read", "watch-budget-unknown-runs");
    let calls = 0;
    configureWatchCall(async () => {
      calls += 1;
      return { outcome: "not-found", exitCode: 1 };
    });

    for (let index = 0; index < 60; index += 1) {
      const response = await get(`/v1/runs/${UNKNOWN_RUN_ID}/watch`);
      expect(response.status).toBe(404);
    }
    expect(calls).toBe(60);

    const refused = await get(`/v1/runs/${UNKNOWN_RUN_ID}/watch`);
    expect(refused.status).toBe(429);
    const body = await envelopeOf(refused);
    expect(body.code).toBe("RATE_LIMITED");
    expect(body.result).toEqual({ outcome: "budget-exhausted", exitCode: 1 });
    expect(calls).toBe(60);
  });

  it("a port that throws answers 503 with a typed envelope", async () => {
    configureApi("read", "watch-throws");
    configureWatchCall(() => {
      throw new Error("internal detail at /srv/private/host.example");
    });

    const response = await get(`/v1/runs/${RUN_ID}/watch`);

    expect(response.status).toBe(503);
    const body = await envelopeOf(response);
    expect(body.code).toBe("UNAVAILABLE");
    expect(body.result).toEqual({
      outcome: "unavailable",
      exitCode: 1,
      reason: "transport-error",
    });
    expect(JSON.stringify(body)).not.toContain("/srv/private");
    expect(JSON.stringify(body)).not.toContain("host.example");

    configureWatchCall(async () => {
      throw new Error("another private failure");
    });
    const rejected = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(rejected.status).toBe(503);
    expect((await envelopeOf(rejected)).code).toBe("UNAVAILABLE");
  });

  it("a port that never answers is cut off at the deadline with reason timeout and later calls still drain", async () => {
    configureApi("read", "watch-timeout");
    let rejectLate: ((reason: unknown) => void) | undefined;
    const pending = new Promise<WatchLaneRunResult>((_resolve, reject) => {
      rejectLate = reject;
    });
    configureWatchCall(async () => pending);

    const startedAt = Date.now();
    const timedOut = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_500);
    expect(timedOut.status).toBe(503);
    const timedOutBody = await envelopeOf(timedOut);
    expect(timedOutBody.code).toBe("UNAVAILABLE");
    expect(timedOutBody.result).toEqual({
      outcome: "unavailable",
      exitCode: 1,
      reason: "timeout",
    });

    rejectLate?.(new Error("late rejection"));
    await new Promise<void>((resolve) => setImmediate(resolve));

    configureWatchCall(async () => ({
      outcome: "ok",
      exitCode: 0,
      lines: [],
      nextCursor: 0,
      eof: true,
      redactedCount: 0,
    }));
    const later = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(later.status).toBe(200);
    expect((await envelopeOf(later)).code).toBe("OK");
  }, 15_000);
  it("answers only the known keys of each outcome and drops any extra field", async () => {
    configureApi("read", "watch-known-keys");
    const extra = { extra: "x", path: "/srv/private/host.example" };
    const cases: readonly {
      readonly given: Record<string, unknown>;
      readonly status: number;
      readonly code: string;
      readonly expected: Record<string, unknown>;
    }[] = [
      {
        given: { outcome: "ok", exitCode: 0, lines: ["a"], nextCursor: 1, eof: true, redactedCount: 0, ...extra },
        status: 200,
        code: "OK",
        expected: { outcome: "ok", exitCode: 0, lines: ["a"], nextCursor: 1, eof: true, redactedCount: 0 },
      },
      {
        given: { outcome: "refused", exitCode: 1, reasonCode: "invalid-cursor", ...extra },
        status: 400,
        code: "INVALID_REQUEST",
        expected: { outcome: "refused", exitCode: 1, reasonCode: "invalid-cursor" },
      },
      {
        given: { outcome: "not-found", exitCode: 1, ...extra },
        status: 404,
        code: "NOT_FOUND",
        expected: { outcome: "not-found", exitCode: 1 },
      },
      {
        given: { outcome: "cursor-expired", exitCode: 1, earliestCursor: 4, ...extra },
        status: 410,
        code: "CURSOR_EXPIRED",
        expected: { outcome: "cursor-expired", exitCode: 1, earliestCursor: 4 },
      },
      {
        given: { outcome: "unavailable", exitCode: 1, reason: "unreadable", ...extra },
        status: 503,
        code: "UNAVAILABLE",
        expected: { outcome: "unavailable", exitCode: 1, reason: "unreadable" },
      },
      {
        given: { outcome: "budget-exhausted", exitCode: 1, ...extra },
        status: 429,
        code: "RATE_LIMITED",
        expected: { outcome: "budget-exhausted", exitCode: 1 },
      },
    ];
    for (const { given, status, code, expected } of cases) {
      configureWatchCall(async () => given as unknown as WatchLaneRunResult);
      const response = await get(`/v1/runs/${RUN_ID}/watch`);
      expect(response.status, String(given.outcome)).toBe(status);
      const body = await envelopeOf(response);
      expect(body.code, String(given.outcome)).toBe(code);
      expect(body.result, String(given.outcome)).toStrictEqual(expected);
      expect(JSON.stringify(body)).not.toContain("host.example");
    }
  });

  it("ages an unsettled read: after six deadlines a new read may start, and a late settle frees only its own mark", async () => {
    configureApi("read", "watch-aged-mark");
    const settlers: ((result: WatchLaneRunResult) => void)[] = [];
    let calls = 0;
    configureWatchCall(async () => {
      calls += 1;
      return new Promise<WatchLaneRunResult>((resolve) => {
        settlers.push(resolve);
      });
    });
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    const done = { outcome: "ok", exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 } as const;
    try {
      // Read 1 never answers and is cut off at the deadline; its mark stays.
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(503);
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(429);
      expect(calls).toBe(1);

      // Six deadlines later the mark counts as abandoned and is removed: read 2 starts.
      offsetMs = 31_000;
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(503);
      expect(calls).toBe(2);

      // Read 1 settles late. It frees nothing: read 2's mark still counts, so a third read is refused.
      settlers[0]?.(done);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(429);
      expect(calls).toBe(2);

      // Read 2 ages out; read 3 starts; read 2's late settle again frees nothing of read 3.
      offsetMs = 100_000;
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(503);
      expect(calls).toBe(3);
      settlers[1]?.(done);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(429);
      expect(calls).toBe(3);

      // Read 3 settles: its own mark is freed, and the run can be read again.
      settlers[2]?.(done);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await get(`/v1/runs/${RUN_ID}/watch`)).status).toBe(503);
      expect(calls).toBe(4);
    } finally {
      clock.mockRestore();
      for (const settle of settlers) {
        settle(done);
      }
    }
  }, 40_000);

  it("keeps at most 256 marks in all: a full map refuses a new read with 429 and never evicts a live mark", async () => {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver((event) => ({
      tokenId: String(event.node.req.headers["x-test-caller"] ?? "none"),
      scopes: ["read"],
    }));
    configureWorkComposition(null);
    const settlers: ((result: WatchLaneRunResult) => void)[] = [];
    let calls = 0;
    configureWatchCall(async () => {
      calls += 1;
      return new Promise<WatchLaneRunResult>((resolve) => {
        settlers.push(resolve);
      });
    });
    const done = { outcome: "ok", exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 } as const;
    try {
      const requests: Promise<Response>[] = [];
      for (let index = 0; index < 300; index += 1) {
        const runId = `run-01JB${String(index).padStart(22, "0")}`;
        requests.push(
          fetch(`${baseUrl}/v1/runs/${runId}/watch`, {
            headers: {
              authorization: `Bearer ${VALID_TOKEN}`,
              "x-test-caller": `bound-caller-${Math.floor(index / 50)}`,
            },
          }),
        );
      }
      const statuses = (await Promise.all(requests)).map((response) => response.status);
      expect(statuses.filter((status) => status === 503)).toHaveLength(256);
      expect(statuses.filter((status) => status === 429)).toHaveLength(44);
      expect(calls).toBe(256);
    } finally {
      for (const settle of settlers) {
        settle(done);
      }
    }
  }, 40_000);

  it("gives the callers that a service names half of the places, so that a local caller still gets one", async () => {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir });
    configurePresentedTokenResolver((event) => ({
      tokenId: String(event.node.req.headers["x-test-caller"]),
      scopes: ["read"],
    }));
    configureWorkComposition(null);
    let answer: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const done = { outcome: "ok", exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 } as const;
    const ask = async (caller: string, run = 0): Promise<number> => {
      const runId = `run-01JB${String(run).padStart(22, "0")}`;
      const headers = { authorization: `Bearer ${VALID_TOKEN}`, "x-test-caller": caller };
      return (await fetch(`${baseUrl}/v1/runs/${runId}/watch`, { headers })).status;
    };
    // Later than every earlier test, so that their callers and reads no longer count.
    const later = Date.now() + 600_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      // Three callers with 45 reads each: 128 of these reads may be in flight at a time.
      configureWatchCall(async () => {
        await held;
        return done;
      });
      const reads: Promise<number>[] = [];
      for (let index = 0; index < 135; index += 1) {
        reads.push(ask(`service:reader-${index % 3}`, index));
      }
      reads.push(ask("local-reader"));
      const statuses = await Promise.all(reads);
      expect(statuses.filter((status) => status === 429)).toHaveLength(7);
      expect(statuses.at(-1)).toBe(503);
      answer?.();
      await new Promise<void>((resolve) => setImmediate(resolve));

      configureWatchCall(async () => done);
      for (let index = 3; index < 128; index += 1) {
        expect(await ask(`service:reader-${index}`)).toBe(200);
      }
      expect(await ask("service:reader-128")).toBe(429);
      expect(await ask("service:reader-127")).toBe(200);
      expect(await ask("another-local-reader")).toBe(200);
    } finally {
      clock.mockRestore();
      answer?.();
    }
  }, 40_000);

  it("allows one read in flight per caller and run: a second read of the same run is refused while the first has not settled", async () => {
    configureApi("read", "watch-in-flight");
    let calls = 0;
    let settleFirst: ((result: WatchLaneRunResult) => void) | undefined;
    const first = new Promise<WatchLaneRunResult>((resolve) => {
      settleFirst = resolve;
    });
    configureWatchCall(async (request) => {
      calls += 1;
      if (calls === 1) {
        return first;
      }
      void request;
      return { outcome: "ok", exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 };
    });

    // The first read is abandoned at the deadline but its port call stays open.
    const timedOut = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(timedOut.status).toBe(503);
    expect((await envelopeOf(timedOut)).result).toEqual({ outcome: "unavailable", exitCode: 1, reason: "timeout" });

    const refused = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(refused.status).toBe(429);
    expect((await envelopeOf(refused)).result).toEqual({ outcome: "budget-exhausted", exitCode: 1 });
    expect(calls).toBe(1);

    // Another run of the same caller is not held by it.
    const other = await get(`/v1/runs/${UNKNOWN_RUN_ID}/watch`);
    expect(other.status).toBe(200);
    expect(calls).toBe(2);

    // Once the first read settles, the same run can be read again.
    settleFirst?.({ outcome: "ok", exitCode: 0, lines: [], nextCursor: 0, eof: true, redactedCount: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const again = await get(`/v1/runs/${RUN_ID}/watch`);
    expect(again.status).toBe(200);
    expect(calls).toBe(3);
  }, 15_000);
});
