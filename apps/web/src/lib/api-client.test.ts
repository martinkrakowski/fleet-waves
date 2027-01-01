import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NOT_IMPLEMENTED_STATUS,
  createFleetWebApiClient,
  type FleetWebApiClientOptions,
  type LiveEndpointResult,
} from "./api-client.js";

const BASE_URL = "http://localhost:3001";

/** The deterministic local fixture a view passes in as its fallback. */
const WORK_ORDER_FIXTURE = {
  wo: "wo-0142",
  lane: "api-routes-a",
  loadedAt: "2026-10-13T14:02:10Z",
};

type WorkOrderView = typeof WORK_ORDER_FIXTURE;

/** Every URL the stub transport was asked for, in call order. */
let requestedUrls: string[] = [];

/** A stub transport: the test supplies the reply, the stub records the call. */
function stubFetch(reply: () => Promise<Response>): typeof fetch {
  return async (input) => {
    requestedUrls.push(String(input));
    return reply();
  };
}

function clientWith(reply: () => Promise<Response>) {
  const options: FleetWebApiClientOptions = {
    baseUrl: BASE_URL,
    fetchImpl: stubFetch(reply),
  };
  return createFleetWebApiClient(options);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createFleetWebApiClient", () => {
  // The environment-backed baseUrl resolution must never leak ambient
  // variables into the deterministic tests below.
  beforeEach(() => {
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_TOKEN_FILE;
  });

  afterEach(() => {
    delete process.env.FLEET_API_URL;
    delete process.env.NEXT_PUBLIC_FLEET_API_URL;
    delete process.env.FLEET_API_TOKEN_FILE;
  });

  describe("200 OK", () => {
    it("returns the live payload with source 'api'", async () => {
      const live = {
        wo: "wo-9999",
        lane: "live-lane",
        loadedAt: "2026-10-15T09:00:00Z",
      };
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, live)),
      );

      const result: LiveEndpointResult<WorkOrderView> =
        await client.fetchWorkOrderView("wo-9999", WORK_ORDER_FIXTURE);

      expect(result).toEqual({
        source: "api",
        status: 200,
        data: live,
        fallbackReason: null,
      });
    });

    it("addresses the documented /v1 path for each view", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchWorkOrderView("wo 0142/../x", {});
      await client.fetchAttemptView("att_01J9ZM8R2C", {});
      await client.fetchHeadEvidenceView("7b2d0aa", {});
      await client.fetchCoordinationView({});
      await client.fetchAttentionView({});

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/work-orders/wo%200142%2F..%2Fx`,
        `${BASE_URL}/v1/attempts/att_01J9ZM8R2C`,
        `${BASE_URL}/v1/heads/7b2d0aa/evidence`,
        `${BASE_URL}/v1/coordination`,
        `${BASE_URL}/v1/attention`,
      ]);
    });

    it("falls back when a 200 body is not parseable JSON", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const result = await client.fetchAttentionView(WORK_ORDER_FIXTURE);

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBe(200);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toContain("unparseable JSON");
    });
  });

  describe("501 Not Implemented", () => {
    it("returns the deterministic fixture with source 'fixture-fallback'", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );

      const result = await client.fetchAttemptView(
        "att_01J9ZM8R2C",
        WORK_ORDER_FIXTURE,
      );

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBe(NOT_IMPLEMENTED_STATUS);
      expect(result.status).toBe(501);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toContain("NOT_IMPLEMENTED");
      expect(result.fallbackReason).toContain("/v1/attempts/");
    });

    it("returns the same fixture for every 501 endpoint", async () => {
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(501, null)),
      );

      const results = await Promise.all([
        client.fetchWorkOrderView("wo-0142", WORK_ORDER_FIXTURE),
        client.fetchAttemptView("att_01J9ZM8R2C", WORK_ORDER_FIXTURE),
        client.fetchHeadEvidenceView("7b2d0aa", WORK_ORDER_FIXTURE),
        client.fetchCoordinationView(WORK_ORDER_FIXTURE),
        client.fetchAttentionView(WORK_ORDER_FIXTURE),
      ]);

      for (const result of results) {
        expect(result.source).toBe("fixture-fallback");
        expect(result.status).toBe(501);
        expect(result.data).toBe(WORK_ORDER_FIXTURE);
      }
    });
  });

  describe("network rejection", () => {
    it("returns the fixture with status null and never throws", async () => {
      const client = clientWith(() =>
        Promise.reject(new TypeError("fetch failed")),
      );

      const result = await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason: "api boundary is unreachable: fetch failed",
      });
    });

    it("falls back for a non-Error rejection without leaking it", async () => {
      const client = clientWith(() =>
        Promise.reject("connection refused"),
      );

      const result = await client.fetchHeadEvidenceView(
        "7b2d0aa",
        WORK_ORDER_FIXTURE,
      );

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBeNull();
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toBe(
        "api boundary is unreachable: unknown error",
      );
    });
  });

  describe("request timeout", () => {
    it("passes an AbortSignal in the request init", async () => {
      let capturedSignal: AbortSignal | null | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedSignal = init?.signal;
          return jsonResponse(200, WORK_ORDER_FIXTURE);
        },
      });

      await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });

    it("falls back with the timeout reason when fetch never resolves until aborted", async () => {
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        timeoutMs: 20,
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              return;
            }
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      });

      const result = await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason:
          "api boundary timed out after 20 ms for /v1/coordination",
      });
    });

    it("covers response.json() with the same timeout signal and returns status null", async () => {
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        timeoutMs: 20,
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            json: () => new Promise<unknown>(() => {}),
          }) as Response,
      });

      const result = await client.fetchAttentionView(WORK_ORDER_FIXTURE);

      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason: "api boundary timed out after 20 ms for /v1/attention",
      });
    });

    it("treats an AbortError rejection as a timeout with status null", async () => {
      const abortError = Object.assign(new Error("aborted"), {
        name: "AbortError",
      });
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        timeoutMs: 20,
        fetchImpl: () => Promise.reject(abortError),
      });

      const result = await client.fetchProjectList(
        { status: "active" },
        WORK_ORDER_FIXTURE,
      );

      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason:
          "api boundary timed out after 20 ms for /v1/projects?status=active",
      });
    });
  });

  describe("other unsuccessful statuses", () => {
    it("falls back on a 404 and keeps the status", async () => {
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(404, { code: "NOT_FOUND" })),
      );

      const result = await client.fetchWorkOrderView(
        "wo-nope",
        WORK_ORDER_FIXTURE,
      );

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBe(404);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toBe(
        "api boundary returned 404 for /v1/work-orders/wo-nope",
      );
    });

    it("falls back on a 500 error envelope", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(500, { code: "INTERNAL_ERROR", result: null }),
        ),
      );

      const result = await client.fetchAttentionView(WORK_ORDER_FIXTURE);

      expect(result.status).toBe(500);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toBe(
        "api boundary returned 500 for /v1/attention",
      );
    });
  });

  describe("unconfigured boundary", () => {
    it("uses the fixture without attempting a request", async () => {
      requestedUrls = [];
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() =>
          Promise.resolve(jsonResponse(200, { wo: "must-not-be-read" })),
        ),
      });

      const result = await client.fetchAttemptView(
        "att_01J9ZM8R2C",
        WORK_ORDER_FIXTURE,
      );

      expect(requestedUrls).toEqual([]);
      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason: "api boundary is not configured",
      });
    });

    it("treats a blank baseUrl as unconfigured", async () => {
      const client = createFleetWebApiClient({ baseUrl: "   " });

      const result = await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBeNull();
    });
  });

  describe("baseUrl normalisation", () => {
    it("does not double the slash when the baseUrl has a trailing one", async () => {
      requestedUrls = [];
      const client = createFleetWebApiClient({
        baseUrl: `${BASE_URL}/`,
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      await client.fetchAttentionView({});

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/attention`]);
    });
  });

  describe("environment baseUrl resolution", () => {
    it("uses FLEET_API_URL when baseUrl is omitted", async () => {
      requestedUrls = [];
      process.env.FLEET_API_URL = "http://env-api-1";
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, { ok: true }))),
      });

      const result = await client.fetchAttentionView(WORK_ORDER_FIXTURE);

      expect(result.source).toBe("api");
      expect(result.status).toBe(200);
      expect(result.fallbackReason).toBeNull();
      expect(requestedUrls).toEqual(["http://env-api-1/v1/attention"]);
    });

    it("prefers FLEET_API_URL over NEXT_PUBLIC_FLEET_API_URL", async () => {
      requestedUrls = [];
      process.env.FLEET_API_URL = "http://env-api-1";
      process.env.NEXT_PUBLIC_FLEET_API_URL = "http://env-api-2";
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      await client.fetchCoordinationView({});

      expect(requestedUrls).toEqual(["http://env-api-1/v1/coordination"]);
    });

    it("uses NEXT_PUBLIC_FLEET_API_URL when FLEET_API_URL is unset", async () => {
      requestedUrls = [];
      process.env.NEXT_PUBLIC_FLEET_API_URL = "http://env-api-2/";
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      await client.fetchHeadEvidenceView("7b2d0aa", {});

      expect(requestedUrls).toEqual(["http://env-api-2/v1/heads/7b2d0aa/evidence"]);
    });

    it("trims whitespace-padded environment origins", async () => {
      requestedUrls = [];
      process.env.FLEET_API_URL = "  http://env-api-1  ";
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      await client.fetchWorkOrderView("wo-0142", {});

      expect(requestedUrls).toEqual(["http://env-api-1/v1/work-orders/wo-0142"]);
    });

    it("still forces the fixture fallback for an explicit empty baseUrl", async () => {
      requestedUrls = [];
      process.env.FLEET_API_URL = "http://env-api-1";
      const client = createFleetWebApiClient({
        baseUrl: "",
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      const result = await client.fetchAttemptView("att_01J9ZM8R2C", WORK_ORDER_FIXTURE);

      expect(requestedUrls).toEqual([]);
      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason: "api boundary is not configured",
      });
    });

    it("treats a blank environment origin as unconfigured", async () => {
      requestedUrls = [];
      process.env.FLEET_API_URL = "   ";
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      const result = await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(requestedUrls).toEqual([]);
      expect(result.source).toBe("fixture-fallback");
      expect(result.fallbackReason).toBe("api boundary is not configured");
    });

    it("falls back to unconfigured when neither variable is set", async () => {
      requestedUrls = [];
      const client = createFleetWebApiClient({
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      const result = await client.fetchWorkOrderView("wo-0142", WORK_ORDER_FIXTURE);

      expect(requestedUrls).toEqual([]);
      expect(result.source).toBe("fixture-fallback");
      expect(result.fallbackReason).toBe("api boundary is not configured");
    });
  });

  describe("invalid baseUrl", () => {
    async function expectInvalid(baseUrl?: string) {
      requestedUrls = [];
      const client = createFleetWebApiClient({
        ...(baseUrl === undefined ? {} : { baseUrl }),
        fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, {}))),
      });

      const result = await client.fetchCoordinationView(WORK_ORDER_FIXTURE);

      expect(requestedUrls).toEqual([]);
      expect(result).toEqual({
        source: "fixture-fallback",
        status: null,
        data: WORK_ORDER_FIXTURE,
        fallbackReason: "api boundary URL is invalid",
      });
    }

    it("falls back without requesting when baseUrl is malformed", async () => {
      await expectInvalid("not-a-url");
    });

    it("falls back without requesting when baseUrl uses a non-http scheme", async () => {
      await expectInvalid("ftp://localhost:3001");
    });

    it("falls back without requesting when baseUrl contains credentials", async () => {
      const url = new URL(BASE_URL);
      url.username = "user";
      url.password = "pass";

      await expectInvalid(url.href);
    });

    it("falls back without requesting when baseUrl contains a query, fragment, or path", async () => {
      await expectInvalid(`${BASE_URL}?x=1`);
      await expectInvalid(`${BASE_URL}#frag`);
      await expectInvalid(`${BASE_URL}/prefix`);
    });

    it("falls back without requesting when FLEET_API_URL is invalid", async () => {
      process.env.FLEET_API_URL = "not-a-url";

      await expectInvalid();
    });

    it("does not fall back to NEXT_PUBLIC_FLEET_API_URL when FLEET_API_URL is invalid", async () => {
      process.env.FLEET_API_URL = "not-a-url";
      process.env.NEXT_PUBLIC_FLEET_API_URL = BASE_URL;

      await expectInvalid();
    });

    it("falls back without requesting when NEXT_PUBLIC_FLEET_API_URL is invalid", async () => {
      process.env.NEXT_PUBLIC_FLEET_API_URL = "ftp://localhost:3001";

      await expectInvalid();
    });
  });

  describe("bearer token authentication", () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), "fleet-web-test-"));
    });

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    it("attaches Authorization header when FLEET_API_TOKEN_FILE is valid mode 0600", async () => {
      const tokenPath = join(tempDir, "token");
      const validToken = "A".repeat(32);
      writeFileSync(tokenPath, validToken + "\n", { mode: 0o600 });
      chmodSync(tokenPath, 0o600);
      process.env.FLEET_API_TOKEN_FILE = tokenPath;

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBe(`Bearer ${validToken}`);
    });

    it("attaches Authorization header when tokenFile option is provided", async () => {
      const tokenPath = join(tempDir, "token-opt");
      const validToken = "B".repeat(40);
      writeFileSync(tokenPath, validToken, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        tokenFile: tokenPath,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBe(`Bearer ${validToken}`);
    });

    it("omits Authorization header when token file has group/other permissions (mode 0644)", async () => {
      const tokenPath = join(tempDir, "token-insecure");
      writeFileSync(tokenPath, "C".repeat(32), { mode: 0o644 });
      chmodSync(tokenPath, 0o644);
      process.env.FLEET_API_TOKEN_FILE = tokenPath;

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBeUndefined();
    });

    it("omits Authorization header when token file is a symlink", async () => {
      const realPath = join(tempDir, "token-real");
      const linkPath = join(tempDir, "token-link");
      writeFileSync(realPath, "D".repeat(32), { mode: 0o600 });
      chmodSync(realPath, 0o600);
      symlinkSync(realPath, linkPath);
      process.env.FLEET_API_TOKEN_FILE = linkPath;

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBeUndefined();
    });

    it("omits Authorization header when token is shorter than 32 characters", async () => {
      const tokenPath = join(tempDir, "token-short");
      writeFileSync(tokenPath, "short-token", { mode: 0o600 });
      chmodSync(tokenPath, 0o600);
      process.env.FLEET_API_TOKEN_FILE = tokenPath;

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBeUndefined();
    });

    it("never reads NEXT_PUBLIC_* variables for token", async () => {
      (process.env as Record<string, string>).NEXT_PUBLIC_FLEET_API_TOKEN = "E".repeat(32);
      (process.env as Record<string, string>).NEXT_PUBLIC_TOKEN_FILE = join(tempDir, "token-public");

      let capturedHeaders: HeadersInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttentionView({});

      expect((capturedHeaders as Record<string, string>)?.authorization).toBeUndefined();

      delete (process.env as Record<string, string>).NEXT_PUBLIC_FLEET_API_TOKEN;
      delete (process.env as Record<string, string>).NEXT_PUBLIC_TOKEN_FILE;
    });
  });

  describe("fetchAttemptList", () => {
    it("uses /v1/attempts with no query when none is given", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchAttemptList({}, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/attempts`]);
    });

    it("encodes limit and projectId into the query string", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchAttemptList(
        { limit: 200, projectId: "fleet-v2" },
        null,
      );

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/attempts?limit=200&projectId=fleet-v2`,
      ]);
    });

    it("requests no-store so a server render never serves a cached list", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchAttemptList({ limit: 200 }, null);

      expect(capturedInit?.cache).toBe("no-store");
    });

    it("falls back to the fixture on a 501", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );

      const result = await client.fetchAttemptList({}, WORK_ORDER_FIXTURE);

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBe(501);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toContain("NOT_IMPLEMENTED");
      expect(result.fallbackReason).toContain("/v1/attempts");
    });
  });

  describe("fetchProjectList and fetchProjectView", () => {
    it("uses /v1/projects with no query when none is given", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchProjectList({}, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/projects`]);
    });

    it("encodes status into the query string", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchProjectList({ status: "retired" }, null);

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/projects?status=retired`,
      ]);
    });

    it("addresses /v1/projects/:id with an encoded id", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await client.fetchProjectView("fleet v2/x", null);

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/projects/fleet%20v2%2Fx`,
      ]);
    });

    it("requests no-store so a server render never serves a cached list", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return jsonResponse(200, { ok: true });
        },
      });

      await client.fetchProjectList({}, null);

      expect(capturedInit?.cache).toBe("no-store");
    });

    it("falls back to the fixture on a 501 for both reads", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );

      const list = await client.fetchProjectList({}, WORK_ORDER_FIXTURE);
      expect(list.source).toBe("fixture-fallback");
      expect(list.status).toBe(501);
      expect(list.data).toBe(WORK_ORDER_FIXTURE);
      expect(list.fallbackReason).toContain("NOT_IMPLEMENTED");
      expect(list.fallbackReason).toContain("/v1/projects");

      const view = await client.fetchProjectView("proj-nope", WORK_ORDER_FIXTURE);
      expect(view.source).toBe("fixture-fallback");
      expect(view.status).toBe(501);
      expect(view.data).toBe(WORK_ORDER_FIXTURE);
      expect(view.fallbackReason).toContain("/v1/projects/");
    });
  });

  describe("fetchConductorPasses", () => {
    // The composed client always provides the optional reader; the factory
    // result is narrowed here so the optionality stays for other fakes.
    const passesReader = (client: ReturnType<typeof createFleetWebApiClient>) =>
      client.fetchConductorPasses!;

    it("uses /v1/runs/passes with no query when none is given", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await passesReader(client)({}, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/runs/passes`]);
    });

    it("encodes limit into the query string", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await passesReader(client)({ limit: 32 }, null);

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/runs/passes?limit=32`,
      ]);
    });

    it("requests no-store so a server render never serves a cached list", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return jsonResponse(200, { ok: true });
        },
      });

      await passesReader(client)({ limit: 32 }, null);

      expect(capturedInit?.cache).toBe("no-store");
    });

    it("falls back to the fixture on a 501", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );

      const result = await passesReader(client)({}, WORK_ORDER_FIXTURE);

      expect(result.source).toBe("fixture-fallback");
      expect(result.status).toBe(501);
      expect(result.data).toBe(WORK_ORDER_FIXTURE);
      expect(result.fallbackReason).toContain("NOT_IMPLEMENTED");
      expect(result.fallbackReason).toContain("/v1/runs/passes");
    });
  });
  describe("fetchSeatCatalog, fetchSeatNext and fetchWorkOrderSeats", () => {
    // The composed client always provides the optional readers; the factory
    // result is narrowed here so the optionality stays for other fakes.
    const seatReaders = (client: ReturnType<typeof createFleetWebApiClient>) => ({
      catalog: client.fetchSeatCatalog!,
      next: client.fetchSeatNext!,
      workOrderSeats: client.fetchWorkOrderSeats!,
    });

    it("addresses /v1/seats for the catalog read", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await seatReaders(client).catalog(null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/seats`]);
    });

    it("encodes projectId and role into the /v1/seats/next query", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await seatReaders(client).next(
        { projectId: "fleet v2/x", role: "high-risk-reviewer" },
        null,
      );

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/seats/next?projectId=fleet+v2%2Fx&role=high-risk-reviewer`,
      ]);
    });

    it("encodes the optional kind, workOrderId, attemptId and round parameters", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await seatReaders(client).next(
        {
          projectId: "p",
          role: "fix",
          kind: "code-review",
          workOrderId: "wo 1",
          attemptId: "att_1",
          round: 3,
        },
        null,
      );

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/seats/next?projectId=p&role=fix&kind=code-review&` +
          `workOrderId=wo+1&attemptId=att_1&round=3`,
      ]);
    });

    it("addresses /v1/work-orders/:id/seats with an encoded id", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await seatReaders(client).workOrderSeats("wo 0142/../x", null);

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/work-orders/wo%200142%2F..%2Fx/seats`,
      ]);
    });

    it("requests no-store so a server render never serves a cached read", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return jsonResponse(200, { ok: true });
        },
      });

      await seatReaders(client).catalog(null);

      expect(capturedInit?.cache).toBe("no-store");
    });

    it("falls back to the fixture on a 501 for all three reads", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );
      const readers = seatReaders(client);

      const catalog = await readers.catalog(null);
      expect(catalog.source).toBe("fixture-fallback");
      expect(catalog.status).toBe(501);
      expect(catalog.fallbackReason).toContain("NOT_IMPLEMENTED");
      expect(catalog.fallbackReason).toContain("/v1/seats");

      const next = await readers.next({ projectId: "p", role: "fix" }, null);
      expect(next.source).toBe("fixture-fallback");
      expect(next.status).toBe(501);
      expect(next.fallbackReason).toContain("/v1/seats/next");

      const workOrderSeats = await readers.workOrderSeats("wo-1", null);
      expect(workOrderSeats.source).toBe("fixture-fallback");
      expect(workOrderSeats.status).toBe(501);
      expect(workOrderSeats.fallbackReason).toContain("/v1/work-orders/wo-1/seats");
    });
  });

  describe("fetchReaperFindings", () => {
    const reaperReader = (client: ReturnType<typeof createFleetWebApiClient>) =>
      client.fetchReaperFindings!;

    it("uses /v1/reaper/findings with no query when none is given", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await reaperReader(client)({}, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/reaper/findings`]);
    });

    it("encodes limit into the query string", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await reaperReader(client)({ limit: 200 }, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/reaper/findings?limit=200`]);
    });

    it("invents nothing when unserved", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "op-1",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );
      const fallback = { findings: [] };

      const view = await reaperReader(client)({}, fallback);

      expect(view.source).toBe("fixture-fallback");
      expect(view.status).toBe(501);
      expect(view.data).toBe(fallback);
      expect(view.data.findings).toEqual([]);
    });
  });

  describe("request readers", () => {
    const requestReaders = (client: ReturnType<typeof createFleetWebApiClient>) => ({
      list: client.fetchRequestList!,
      view: client.fetchRequestView!,
    });

    it("uses /v1/requests with no query when none is given", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await requestReaders(client).list({}, null);

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/requests`]);
    });

    it("encodes query and id", async () => {
      requestedUrls = [];
      const client = clientWith(() =>
        Promise.resolve(jsonResponse(200, { ok: true })),
      );

      await requestReaders(client).list(
        {
          projectId: "fleet v2/x",
          state: "queued",
          states: ["deferred", "claimed"],
          kind: "dispatch-attempt",
          limit: 25,
        },
        null,
      );
      await requestReaders(client).list({ states: ["queued"] }, null);
      await requestReaders(client).view("request 01/../x", null);

      expect(requestedUrls).toEqual([
        `${BASE_URL}/v1/requests?projectId=fleet+v2%2Fx&state=queued&states=deferred&states=claimed&kind=dispatch-attempt&limit=25`,
        // The API refuses a `states` key that is not repeated.
        `${BASE_URL}/v1/requests?states=queued&states=queued`,
        `${BASE_URL}/v1/requests/request%2001%2F..%2Fx`,
      ]);
    });

    it("keeps a successful answer serialized for the strict parser", async () => {
      const live = { operationId: "operation-one", code: "OK", result: null };
      const client = clientWith(() => Promise.resolve(jsonResponse(200, live)));

      const result = await requestReaders(client).list({}, null);

      expect(result.source).toBe("api");
      expect(result.data).toBe(JSON.stringify(live));
    });

    it("requests no-store for a request list read", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createFleetWebApiClient({
        baseUrl: BASE_URL,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return jsonResponse(200, { ok: true });
        },
      });

      await requestReaders(client).list({}, null);

      expect(capturedInit?.cache).toBe("no-store");
    });

    it("falls back to the fixture when request reads are not served", async () => {
      const client = clientWith(() =>
        Promise.resolve(
          jsonResponse(NOT_IMPLEMENTED_STATUS, {
            operationId: "operation-one",
            code: "NOT_IMPLEMENTED",
            result: null,
          }),
        ),
      );
      const fallback = { requests: [] };

      const list = await requestReaders(client).list({}, fallback);
      const view = await requestReaders(client).view("request-one", fallback);

      expect(list.source).toBe("fixture-fallback");
      expect(list.data).toBe(fallback);
      expect(view.source).toBe("fixture-fallback");
      expect(view.data).toBe(fallback);
    });
  });
});
