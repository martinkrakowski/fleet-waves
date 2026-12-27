import { beforeEach, describe, expect, it } from "vitest";
import {
  createEndpointReader,
  type EndpointReaderSettings,
} from "./transport";

const BASE_URL = "http://localhost:3001";

let requestedUrls: string[];
let requestedInits: RequestInit[];

function stubFetch(reply: () => Promise<Response>): typeof fetch {
  return async (input, init) => {
    requestedUrls.push(String(input));
    requestedInits.push(init ?? {});
    return reply();
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readerWith(overrides: Partial<EndpointReaderSettings> = {}) {
  const settings: EndpointReaderSettings = {
    baseUrl: BASE_URL,
    fetchImpl: stubFetch(() =>
      Promise.resolve(jsonResponse(200, { ok: true })),
    ),
    timeoutMs: 5000,
    token: "x".repeat(40),
    ...overrides,
  };
  return createEndpointReader(settings);
}

describe("createEndpointReader", () => {
  beforeEach(() => {
    requestedUrls = [];
    requestedInits = [];
  });

  it("falls back without requesting when baseUrl is empty", async () => {
    const read = readerWith({ baseUrl: "" });

    const result = await read("/v1/projects", { id: "fixture" });

    expect(result).toEqual({
      source: "fixture-fallback",
      status: null,
      data: { id: "fixture" },
      fallbackReason: "api boundary is not configured",
    });
    expect(requestedUrls).toEqual([]);
  });

  it("sends the bearer token when one is configured", async () => {
    const token = "x".repeat(40);
    const read = readerWith({ token });

    await read("/v1/projects", {});

    expect(requestedInits[0]?.headers).toMatchObject({
      authorization: `Bearer ${token}`,
    });
  });

  it("omits the authorization header when no token is configured", async () => {
    const read = readerWith({ token: null });

    await read("/v1/projects", {});

    expect(requestedInits[0]?.headers).not.toHaveProperty("authorization");
  });

  it("resolves a 200 JSON body as the live result", async () => {
    const body = { count: 2, items: [{ id: "p1" }] };
    const read = createEndpointReader({
      baseUrl: BASE_URL,
      fetchImpl: stubFetch(() => Promise.resolve(jsonResponse(200, body))),
      timeoutMs: 5000,
      token: null,
    });

    const result = await read("/v1/projects", []);

    expect(result).toEqual({
      source: "api",
      status: 200,
      data: body,
      fallbackReason: null,
    });
  });

  it("requests every read with cache 'no-store'", async () => {
    const read = readerWith();

    await read("/v1/projects", {});

    expect(requestedInits[0]?.cache).toBe("no-store");
  });

  it("passes redirect error and returns the fixture fallback on redirect", async () => {
    // A fetch with `redirect: "error"` rejects when the API answers with a
    // redirect, so the read degrades to the fixture instead of following it.
    const read = readerWith({
      fetchImpl: stubFetch(() => Promise.reject(new TypeError("fetch failed"))),
    });

    const result = await read("/v1/projects", { id: "fixture" });

    expect(requestedInits[0]?.redirect).toBe("error");
    expect(result).toEqual({
      source: "fixture-fallback",
      status: null,
      data: { id: "fixture" },
      fallbackReason: "api boundary is unreachable: fetch failed",
    });
  });

  it.each([
    ["dot-dot", "/v1/attempts/../secret"],
    ["dot", "/v1/attempts/./x"],
    ["empty segment", "/v1/attempts//x"],
    ["encoded control character", "/v1/attempts/a%00b"],
    ["encoded dot-dot", "/v1/attempts/%2E%2E"],
    ["overlong segment", `/v1/attempts/${"a".repeat(129)}`],
  ])("answers 404 fallback without a request for an unsafe path (%s)", async (_name, path) => {
    const read = readerWith();

    const result = await read(path, { id: "fixture" });

    expect(result).toMatchObject({
      source: "fixture-fallback",
      status: 404,
      data: { id: "fixture" },
    });
    expect(requestedUrls).toEqual([]);
  });

  it("still requests encoded ids and query strings", async () => {
    const read = readerWith();

    await read("/v1/attempts/chain%3Aproj-1%3Amain", {});
    await read("/v1/attempts/a%2Fb", {});
    await read("/v1/projects?limit=5", {});

    expect(requestedUrls).toHaveLength(3);
  });

  const INVALID = "api boundary URL is invalid";

  async function expectFallback(baseUrl: string, fallbackReason: string) {
    const read = readerWith({ baseUrl });

    const result = await read("/v1/projects", { id: "fixture" });

    expect(result).toEqual({
      source: "fixture-fallback",
      status: null,
      data: { id: "fixture" },
      fallbackReason,
    });
    expect(requestedUrls).toEqual([]);
  }

  it("falls back without requesting when baseUrl is whitespace only", async () => {
    await expectFallback("   ", "api boundary is not configured");
  });

  it.each(["not-a-url", "://bad"])(
    "falls back without requesting when baseUrl is malformed: %s",
    async (baseUrl) => {
      await expectFallback(baseUrl, INVALID);
    },
  );

  it.each([
    "file:///etc/passwd",
    "ftp://localhost:3001",
    "javascript:alert(1)",
    "localhost:3001",
  ])(
    "falls back without requesting when baseUrl uses a non-http scheme: %s",
    async (baseUrl) => {
      await expectFallback(baseUrl, INVALID);
    },
  );

  it.each([
    ["user", "pass"],
    ["user", ""],
    ["", "pass"],
  ])(
    "falls back without requesting when baseUrl contains credentials (%s, %s)",
    async (username, password) => {
      const url = new URL(BASE_URL);
      url.username = username;
      url.password = password;

      await expectFallback(url.href, INVALID);
    },
  );

  it.each([`${BASE_URL}?x=1`, `${BASE_URL}#frag`, `${BASE_URL}/prefix`])(
    "falls back without requesting when baseUrl contains a query, fragment, or path: %s",
    async (baseUrl) => {
      await expectFallback(baseUrl, INVALID);
    },
  );

  it.each([`${BASE_URL}/`, `${BASE_URL}?`, "HTTP://LOCALHOST:3001"])(
    "requests the normalised origin for %s",
    async (baseUrl) => {
      const read = readerWith({ baseUrl });

      await read("/v1/projects", {});

      expect(requestedUrls).toEqual([`${BASE_URL}/v1/projects`]);
    },
  );
});
