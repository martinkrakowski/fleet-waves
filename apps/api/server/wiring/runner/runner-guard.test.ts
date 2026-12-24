import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, defineEventHandler, toNodeListener, toWebHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import guard from "../../middleware/01.runner-guard.js";
import security from "../../middleware/security.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { setServiceCredential } from "../service-caller.js";
import { setActiveApiToken } from "../token.js";
import { createDigestFileCredentialPort } from "./runner-digest-file.js";
import {
  classifyRunnerPath,
  configureJobTokenVerifierPort,
  configureRunnerCredentialPort,
  readBearerToken,
  type JobTokenVerifierPort,
  type RunnerCredentialPort,
} from "./runner-credentials.js";
import {
  RUNNER_AUTH_MAX_FAILURES,
  configureTrustedTlsProxies,
  resetRunnerAuthRateLimiter,
} from "./runner-limits.js";

const newToken = (): string => randomBytes(32).toString("base64url");
const PULL = "/runner/v1/leases";
const JOB = "/runner/v1/jobs/job-1/heartbeat";

let runtimeToken: string;
let runnerToken: string;
let otherToken: string;
let jobToken: string;
let handle: (request: Request) => Promise<Response>;

/** Map-backed fake: the token maps to its own identity. */
function fakePort(map: Map<string, { runnerId: string; hostScope: string }>): RunnerCredentialPort {
  return {
    authenticate: (token) => {
      const identity = map.get(token);
      return identity ? { ok: true, identity } : { ok: false, reason: "unknown" };
    },
  };
}

function build(withGuard = true): (request: Request) => Promise<Response> {
  const app = createApp();
  if (withGuard) {
    app.use(guard);
  }
  app.use(security);
  app.use(defineEventHandler((event) => ({ marked: event.context.runnerRoute ?? null })));
  return toWebHandler(app);
}

const call = async (
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown; cache: string | null }> => {
  const response = await handle(new Request(`http://localhost${path}`, { headers }));
  return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
};
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const UNAUTH = { error: "Unauthorized" };
const FORBID = { error: "Forbidden" };

beforeEach(() => {
  resetRunnerAuthRateLimiter();
  runtimeToken = newToken();
  runnerToken = newToken();
  otherToken = newToken();
  jobToken = newToken();
  configureFleetApiRuntime({});
  setActiveApiToken(runtimeToken);
  configureRunnerCredentialPort(
    fakePort(
      new Map([
        [runnerToken, { runnerId: "runner-a", hostScope: "host-a" }],
        [otherToken, { runnerId: "runner-b", hostScope: "host-b" }],
      ]),
    ),
  );
  // The job class is mounted only when a verifier exists; the default one refuses every token.
  configureJobTokenVerifierPort({ verify: () => ({ ok: false, reason: "unknown" }) });
  handle = build();
});
afterEach(() => {
  resetRunnerAuthRateLimiter();
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  setServiceCredential(null);
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
});

describe("runner path classification", () => {
  it("classifies pull, job, unknown and non-runner paths", () => {
    expect(classifyRunnerPath(PULL)).toBe("pull");
    expect(classifyRunnerPath(`${PULL}?x=1`)).toBe("pull");
    expect(classifyRunnerPath(JOB)).toBe("job");
    expect(classifyRunnerPath("/v1/projects")).toBe("not-runner");
    expect(classifyRunnerPath("/runners")).toBe("not-runner");
    expect(classifyRunnerPath(undefined)).toBe("not-runner");
    for (const path of [
      "/runner",
      "/runner/",
      "/runner/v1/other",
      "/Runner/v1/leases",
      "/runner/v1/leases/",
      "/runner//v1/leases",
      "/runner/v1/%2e%2e/leases",
      "/runner/v1/jobs/job-1/../x",
      "/runner/v1/jobs/job-1/./x",
      "/runner/v1/jobs/job-1",
      "/runner/v1/jobs//x",
      "/runner/v1/jobs/-bad/x",
      "/runner/v1\\leases",
      "/runner/v1/leases\u0001",
    ]) {
      expect(classifyRunnerPath(path), path).toBe("unknown");
    }
  });

  it("/runner/v1/heartbeat stays unclassified (classifyRunnerPath unchanged, near-miss paths too)", () => {
    for (const path of [
      "/runner/v1/heartbeat",
      "/runner/v1/heartbeat/",
      "/runner/v1/heartbeats",
      "/runner/v1/leases/heartbeat",
      "/Runner/v1/heartbeat",
      "/runner/v1/heartbeat?x=1",
    ]) {
      expect(classifyRunnerPath(path), path).toBe("unknown");
    }
    expect(classifyRunnerPath("/v1/heartbeat")).toBe("not-runner");
  });

  it("answers a fixed 404 through the guard for an unclassified heartbeat path", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    for (const path of ["/runner/v1/heartbeat", "/runner/v1/heartbeat/", "/runner/v1/heartbeats", "/runner/v1/leases/heartbeat", "/Runner/v1/heartbeat", "/runner/v1/heartbeat?x=1"]) {
      expect(await call(path, bearer(runnerToken)), path).toEqual({ status: 404, body: { error: "Not Found" }, cache: "no-store" });
    }
  });

  it("accepts only an exact case-sensitive single-space Bearer header", () => {
    const token = newToken();
    expect(readBearerToken(`Bearer ${token}`)).toBe(token);
    for (const bad of [undefined, null, 5, "", `bearer ${token}`, `Bearer  ${token}`, `Bearer ${token} `, "Bearer short", token, [`Bearer ${token}`]]) {
      expect(readBearerToken(bad)).toBeNull();
    }
  });
});

describe("pull class", () => {
  it("takes runner identity from the credential only", async () => {
    const a = await call(PULL, { ...bearer(runnerToken), "x-runner-id": "runner-b", "x-host-scope": "host-b" });
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ marked: { kind: "pull", identity: { runnerId: "runner-a", hostScope: "host-a" } } });
    const b = await call(PULL, { ...bearer(otherToken), "x-runner-id": "runner-a" });
    expect(b.body).toEqual({ marked: { kind: "pull", identity: { runnerId: "runner-b", hostScope: "host-b" } } });
    expect(a.cache).toBe("no-store");
  });

  it("answers a fixed 404 when no credential port is configured (the path space is unmounted)", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    configureRunnerCredentialPort(null);
    const refused = await call(PULL, bearer(runnerToken));
    expect(refused).toEqual({ status: 404, body: { error: "Not Found" }, cache: "no-store" });
  });

  it("refuses an unknown runner token", async () => {
    expect(await call(PULL, bearer(newToken()))).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
  });

  it("refuses missing and malformed bearer headers on runner paths", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    for (const header of [undefined, `bearer ${runnerToken}`, `Bearer  ${runnerToken}`, "Bearer ", "Bearer", `Basic ${runnerToken}`, runnerToken]) {
      const result = await call(PULL, header === undefined ? {} : { authorization: header });
      expect(result, String(header)).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    }
  });

  it("refuses the shared API bearer on runner routes", async () => {
    expect((await call(PULL, bearer(runtimeToken))).status).toBe(401);
    expect((await call(JOB, bearer(runtimeToken))).status).toBe(403);
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
  });

  it("refuses the shared API bearer on the pull class even when a port would accept it", async () => {
    // A port that knows the shared bearer, as a digest file listing it would.
    configureRunnerCredentialPort(
      fakePort(new Map([[runtimeToken, { runnerId: "runner-a", hostScope: "host-a" }], [runnerToken, { runnerId: "runner-a", hostScope: "host-a" }]])),
    );
    expect(await call(PULL, bearer(runtimeToken))).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
  });

  it("refuses the service credential on runner routes, even when a port would accept it", async () => {
    const service = newToken();
    configureRunnerCredentialPort(fakePort(new Map([[service, { runnerId: "runner-a", hostScope: "host-a" }]])));
    expect((await call(PULL, bearer(service))).status).toBe(200);
    setServiceCredential(service);
    const named = { ...bearer(service), "x-fleet-actor": "ada", "x-fleet-scopes": "read" };
    expect(await call(PULL, named)).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });

    // The job class refuses it with 403, unlike an unknown token, even when a verifier would accept it.
    configureRunnerCredentialPort(fakePort(new Map()));
    configureJobTokenVerifierPort({ verify: () => ({ ok: true }) as never });
    expect((await call(JOB, bearer(service))).status).toBe(403);
  });

  it("treats a throwing or malformed port result as a refusal", async () => {
    const results: unknown[] = [
      null,
      undefined,
      "ok",
      42,
      [],
      { ok: true },
      { ok: true, identity: null },
      { ok: true, identity: { runnerId: 5, hostScope: "h" } },
      { ok: true, identity: { runnerId: "r", hostScope: "bad scope" } },
      { ok: true, identity: { runnerId: "../x", hostScope: "h" } },
      { ok: "true", identity: { runnerId: "r", hostScope: "h" } },
      { ok: 1, identity: { runnerId: "r", hostScope: "h" } },
      { get ok() { throw new Error("leaky detail"); } },
      { ok: true, get identity() { return { runnerId: "r", hostScope: "h" }; } },
      { ok: true, identity: { get runnerId() { return "r"; }, hostScope: "h" } },
      Object.create({ ok: true, identity: { runnerId: "r", hostScope: "h" } }),
      new Proxy({ ok: true, identity: { runnerId: "r", hostScope: "h" } }, {}),
      new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("leaky detail"); } }),
    ];
    for (const [index, result] of results.entries()) {
      configureRunnerCredentialPort({ authenticate: () => result as never });
      const refused = await call(PULL, bearer(runnerToken));
      expect(refused, `case ${index}`).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    }
    configureRunnerCredentialPort({ authenticate: () => { throw new Error("leaky detail"); } });
    expect((await call(PULL, bearer(runnerToken))).body).toEqual(UNAUTH);
    configureRunnerCredentialPort({} as unknown as RunnerCredentialPort);
    expect((await call(PULL, bearer(runnerToken))).status).toBe(401);
    configureRunnerCredentialPort({ authenticate: () => ({ ok: true, identity: { runnerId: "r", hostScope: "h" } }) });
    expect((await call(PULL, bearer(runnerToken))).body).toEqual({
      marked: { kind: "pull", identity: { runnerId: "r", hostScope: "h" } },
    });
  });

  it("does not echo the token, its digest or a reason", async () => {
    const wrong = newToken();
    const response = await handle(new Request(`http://localhost${PULL}`, { headers: bearer(wrong) }));
    const text = await response.text();
    expect(text).toBe(JSON.stringify(UNAUTH));
    expect(text).not.toContain(wrong);
    expect(text).not.toContain(createHash("sha256").update(wrong).digest("hex"));
  });
});

describe("job class", () => {
  it("answers a fixed 404 for a job path when no job-token verifier is configured", async () => {
    configureJobTokenVerifierPort(null);
    expect(await call(JOB, bearer(jobToken))).toEqual({ status: 404, body: { error: "Not Found" }, cache: "no-store" });
  });

  it("accepts a job bearer only when the injected verifier says ok", async () => {
    const seen: Array<[string, string]> = [];
    const verifier: JobTokenVerifierPort = {
      verify: (token, jobId) => {
        seen.push([token, jobId]);
        return token === jobToken ? { ok: true } : { ok: false, reason: "unknown" };
      },
    };
    configureJobTokenVerifierPort(verifier);
    expect(await call(JOB, bearer(jobToken))).toEqual({ status: 200, body: { marked: { kind: "job" } }, cache: "no-store" });
    expect(seen).toEqual([[jobToken, "job-1"]]);
    expect((await call(JOB, bearer(newToken()))).status).toBe(401);
  });

  it("refuses a malformed or throwing verifier result", async () => {
    const results: unknown[] = [null, undefined, true, 1, "ok", { ok: "true" }, { ok: 1 }, { ok: false }, { get ok() { return true; } }, new Proxy({ ok: true }, {}), Object.create({ ok: true })];
    for (const [index, result] of results.entries()) {
      configureJobTokenVerifierPort({ verify: () => result as never });
      expect((await call(JOB, bearer(jobToken))).status, `case ${index}`).toBe(401);
    }
    configureJobTokenVerifierPort({ verify: () => { throw new Error("leaky detail"); } });
    expect(await call(JOB, bearer(jobToken))).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    configureJobTokenVerifierPort({ verify: () => ({ ok: true }) });
    expect((await call(JOB, bearer(jobToken))).status).toBe(200);
  });

  it("refuses a runner token on a job route", async () => {
    configureJobTokenVerifierPort({ verify: () => ({ ok: true }) });
    expect(await call(JOB, bearer(runnerToken))).toEqual({ status: 403, body: FORBID, cache: "no-store" });
    expect((await call(JOB, bearer(jobToken))).status).toBe(200);
  });

  it("treats a throwing runner port on the job class as not a runner credential", async () => {
    configureRunnerCredentialPort({ authenticate: () => { throw new Error("x"); } });
    configureJobTokenVerifierPort({ verify: () => ({ ok: true }) });
    expect((await call(JOB, bearer(jobToken))).status).toBe(200);
  });
});

describe("every runner path", () => {
  it("refuses a runner request carrying an Origin header", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    expect(await call(PULL, { ...bearer(runnerToken), origin: "https://example.test" })).toEqual({
      status: 403,
      body: FORBID,
      cache: "no-store",
    });
    expect((await call(JOB, { ...bearer(jobToken), origin: "https://example.test" })).status).toBe(403);
  });

  it("answers 404 for unknown and tricky runner paths", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    for (const path of ["/runner/v1/other", "/Runner/v1/leases", "/runner/v1/leases/", "/runner//v1/leases", "/runner/v1/%2fleases", "/runner/v1/%2e%2e%2fleases", "/runner/v1/jobs/j/../x", "/runner/v1/leases%00", "/runner"]) {
      const result = await call(path, bearer(runnerToken));
      expect(result, path).toEqual({ status: 404, body: { error: "Not Found" }, cache: "no-store" });
    }
  });

  it("refuses a runner token on every other route", async () => {
    for (const path of ["/v1/projects", "/v1/unmapped", "/sessions/exchange", "/anything"]) {
      const result = await call(path, bearer(runnerToken));
      expect(result.status, path).toBeGreaterThanOrEqual(401);
      expect(result.body, path).not.toHaveProperty("marked");
    }
    expect((await call("/v1/projects", bearer(runtimeToken))).status).toBe(200);
  });

  it("security refuses a runner path the guard did not mark", async () => {
    handle = build(false);
    for (const path of [PULL, JOB, "/%72unner/v1/leases"]) {
      expect(await call(path, bearer(runnerToken)), path).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    }
    configureFleetApiRuntime(null);
    for (const path of [PULL, JOB]) {
      expect(await call(path, bearer(runnerToken)), `unconfigured ${path}`).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
    }
  });

  it("leaves non-runner routes with their existing behaviour", async () => {
    expect((await call("/health")).status).toBe(200);
    expect((await call("/v1/projects")).status).toBe(401);
    expect((await call("/v1/projects", bearer(runtimeToken))).status).toBe(200);
    configureFleetApiRuntime(null);
    expect((await call("/v1/projects")).status).toBe(200);
  });
});

describe("runner request limits", () => {
  const OVER = 64 * 1024 + 1;
  let server: Server;
  let base: string;
  let reached: number;
  let savedRemote: string | undefined;
  let failStreams = false;

  const listen = async (): Promise<void> => {
    const app = createApp();
    app.use(
      defineEventHandler((event) => {
        if (failStreams) {
          setTimeout(() => event.node.req.emit("error", new Error("stream failed")), 100);
        }
      }),
    );
    app.use(guard);
    app.use(security);
    app.use(defineEventHandler(() => { reached += 1; return { ok: true }; }));
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}${path}`, init);
    return { response, text: await response.text() };
  };
  // For a POST the server refuses before the client has finished sending: fetch can then fail on the write
  // before it reads the answer. This client writes only `rest` after the request head, then reads.
  const refusedPost = (path: string, token: string, framing: string, rest = "") =>
    new Promise<{ status: number; head: string; text: string }>((resolve, reject) => {
      const socket = connect(Number(new URL(base).port), "127.0.0.1", () => {
        socket.write(`POST ${path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\n${framing}\r\n\r\n${rest}`);
      });
      let data = "";
      socket.on("data", (d) => {
        data += d.toString();
        if (data.includes("\r\n\r\n") && data.includes("}")) {
          socket.destroy();
        }
      });
      socket.on("close", () => {
        const [head = "", text = ""] = data.split("\r\n\r\n");
        resolve({ status: Number(head.split(" ")[1]), head, text });
      });
      socket.on("error", reject);
    });
  const declaring = (path: string, token: string, length: number) =>
    refusedPost(path, token, `content-length: ${length}`);
  const forwarded = (source: string, token: string): Record<string, string> => ({
    ...bearer(token),
    "x-forwarded-for": source,
  });

  beforeEach(async () => {
    reached = 0;
    failStreams = false;
    savedRemote = process.env.FLEET_API_ALLOW_REMOTE;
    delete process.env.FLEET_API_ALLOW_REMOTE;
    configureTrustedTlsProxies(null);
    await listen();
  });
  afterEach(async () => {
    configureTrustedTlsProxies(null);
    if (savedRemote === undefined) {
      delete process.env.FLEET_API_ALLOW_REMOTE;
    } else {
      process.env.FLEET_API_ALLOW_REMOTE = savedRemote;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("answers 401 for failures 1-10 from one source and 429 with Retry-After on the 11th", async () => {
    for (let i = 1; i <= RUNNER_AUTH_MAX_FAILURES; i += 1) {
      expect((await send(PULL, { headers: bearer(newToken()) })).response.status, `failure ${i}`).toBe(401);
    }
    const limited = await send(PULL, { headers: bearer(runnerToken) });
    expect(limited.response.status).toBe(429);
    expect(limited.response.headers.get("cache-control")).toBe("no-store");
    expect(Number(limited.response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(limited.text).toBe(JSON.stringify({ error: "Too Many Requests" }));
    expect(limited.text).not.toContain(runnerToken);
    expect(reached).toBe(0);
  });

  it("gives a source-limited and a credential-limited refusal the same status, body and headers", async () => {
    // Credential limit: one unknown token tried from many sources, never reaching a source limit.
    const shared = newToken();
    configureTrustedTlsProxies(["127.0.0.1"]);
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      await send(PULL, { headers: forwarded(`198.51.100.${i + 1}`, shared) });
    }
    const byCredential = await send(PULL, { headers: forwarded("198.51.100.99", shared) });
    // Source limit: many tokens from one source.
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      await send(PULL, { headers: forwarded("203.0.113.5", newToken()) });
    }
    const bySource = await send(PULL, { headers: forwarded("203.0.113.5", newToken()) });
    expect(byCredential.response.status).toBe(429);
    expect(bySource.response.status).toBe(429);
    expect(byCredential.text).toBe(bySource.text);
    expect(byCredential.response.headers.get("cache-control")).toBe(bySource.response.headers.get("cache-control"));
    expect(byCredential.response.headers.has("retry-after")).toBe(true);
  });

  it("does not let bad bearers from one source lock another source out of the same job", async () => {
    configureTrustedTlsProxies(["127.0.0.1"]);
    configureJobTokenVerifierPort({ verify: (token) => (token === jobToken ? { ok: true } : { ok: false, reason: "unknown" }) });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      expect((await send(JOB, { headers: forwarded("198.51.100.1", newToken()) })).response.status).toBe(401);
    }
    expect((await send(JOB, { headers: forwarded("198.51.100.1", jobToken) })).response.status).toBe(429);
    expect((await send(JOB, { headers: forwarded("198.51.100.2", jobToken) })).response.status).toBe(200);
  });

  it("never counts port-null, port-throw or malformed-result refusals against a valid token", async () => {
    configureJobTokenVerifierPort(null);
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(404);
    }
    configureJobTokenVerifierPort({ verify: () => { throw new Error("boom"); } });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(401);
    }
    configureJobTokenVerifierPort({ verify: () => ({ ok: "maybe" }) as never });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(401);
    }
    configureRunnerCredentialPort(null);
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(404);
    }
    configureRunnerCredentialPort({ authenticate: () => ({ ok: "maybe" }) as never });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(401);
    }
    configureRunnerCredentialPort(fakePort(new Map([[runnerToken, { runnerId: "runner-a", hostScope: "host-a" }]])));
    expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(200);
  });

  it("does not count an unavailable port against a valid token, which works once the port recovers", async () => {
    let up = false;
    configureRunnerCredentialPort({
      authenticate: (token) =>
        up && token === runnerToken
          ? { ok: true, identity: { runnerId: "runner-a", hostScope: "host-a" } }
          : { ok: false, reason: "unavailable" },
    });
    configureJobTokenVerifierPort({
      verify: (token) => (up && token === jobToken ? { ok: true } : { ok: false, reason: "unavailable" }),
    });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(401);
      expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(401);
    }
    up = true;
    expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(200);
    expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(200);
  });

  it("counts only the \"unknown\" refusal: eleven \"malformed\" results stay 401 and the valid token then works", async () => {
    let good = false;
    configureRunnerCredentialPort({
      authenticate: (token) =>
        good && token === runnerToken
          ? { ok: true, identity: { runnerId: "runner-a", hostScope: "host-a" } }
          : { ok: false, reason: "malformed" },
    });
    configureJobTokenVerifierPort({ verify: (token) => (good && token === jobToken ? { ok: true } : { ok: false, reason: "malformed" }) });
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 1; i += 1) {
      expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(401);
      expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(401);
    }
    good = true;
    expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(200);
    expect((await send(JOB, { headers: bearer(jobToken) })).response.status).toBe(200);
  });

  it("does not count 404, origin, 413 or 429 refusals toward the budget", async () => {
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 5; i += 1) {
      expect((await send("/runner/v1/other", { headers: bearer(runnerToken) })).response.status).toBe(404);
      expect((await send(PULL, { headers: { ...bearer(runnerToken), origin: "https://example.test" } })).response.status).toBe(403);
      expect((await declaring(PULL, newToken(), OVER)).status).toBe(413);
    }
    expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(200);
  });

  it("refuses a declared oversize body with 413 and no-store before authentication and before the handler", async () => {
    const result = await declaring(PULL, runnerToken, OVER);
    expect(result.status).toBe(413);
    expect(result.head).toMatch(/^cache-control: no-store\r?$/im);
    expect(result.text).toBe(JSON.stringify({ error: "Payload Too Large" }));
    expect(reached).toBe(0);
  });

  it("refuses a chunked oversize body from an authenticated runner with 413 while it streams", async () => {
    // Four 16 KiB chunks fill the cap and one more byte crosses it. The last chunk is left unterminated, so
    // the server has nothing left unread when it closes.
    const chunk = `4000\r\n${"a".repeat(16 * 1024)}\r\n`;
    const result = await refusedPost(PULL, runnerToken, "transfer-encoding: chunked", `${chunk.repeat(4)}1\r\na`);
    expect(result.status).toBe(413);
    expect(result.head).toMatch(/^cache-control: no-store\r?$/im);
    expect(reached).toBe(0);
  });

  it("does not read the stream of an unauthenticated chunked request: it is refused 401", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024).fill(97));
        controller.close();
      },
    });
    const result = await send(PULL, { method: "POST", headers: bearer(newToken()), body, duplex: "half" } as RequestInit);
    expect(result.response.status).toBe(401);
    expect(reached).toBe(0);
  });

  it("lets the job class carry a hostd-sized frame, refuses one over the frame cap, and keeps the pull cap at 64 KiB", async () => {
    configureJobTokenVerifierPort({ verify: (token) => (token === jobToken ? { ok: true } : { ok: false, reason: "unknown" }) });
    const frame = await send(JOB, { method: "POST", headers: bearer(jobToken), body: "x".repeat(700_000) });
    expect(frame.response.status).toBe(200);
    const largest = await send(JOB, { method: "POST", headers: bearer(jobToken), body: "x".repeat(1_048_576 + 1) }); // a MAX_FRAME_BYTES body plus encodeFrame's newline
    expect(largest.response.status).toBe(200);
    expect((await declaring(JOB, jobToken, 1_048_576 + 2)).status).toBe(413);
    expect((await declaring(PULL, runnerToken, OVER)).status).toBe(413);
  });

  it("passes a body of exactly the cap to the handler", async () => {
    const result = await send(PULL, { method: "POST", headers: bearer(runnerToken), body: "x".repeat(64 * 1024) });
    expect(result.response.status).toBe(200);
    expect(reached).toBe(1);
  });

  it("answers a request stream that fails mid-body with a fixed 400, no-store, and does not count it", async () => {
    failStreams = true;
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(base).port), "127.0.0.1", () => {
        socket.write(
          `POST ${PULL} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${runnerToken}\r\ncontent-length: 100\r\n\r\nshort`,
        );
      });
      let data = "";
      socket.on("data", (d) => {
        data += d.toString();
        if (data.includes("\r\n\r\n") && data.includes("}")) {
          socket.destroy();
        }
      });
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400/);
    expect(raw.toLowerCase()).toContain("cache-control: no-store");
    expect(raw).toContain(JSON.stringify({ error: "Bad Request" }));
    expect(raw).not.toContain(runnerToken);
    expect(reached).toBe(0);
    failStreams = false;
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES; i += 1) {
      const retried = await send(PULL, { method: "POST", headers: bearer(newToken()), body: "x" });
      expect(retried.response.status).toBe(401);
    }
  });

  it("refuses plain HTTP on a remote listener with 403 and no-store, and counts nothing", async () => {
    process.env.FLEET_API_ALLOW_REMOTE = "1";
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 2; i += 1) {
      const result = await send(PULL, { headers: bearer(runnerToken) });
      expect(result.response.status).toBe(403);
      expect(result.response.headers.get("cache-control")).toBe("no-store");
    }
    expect(reached).toBe(0);
    delete process.env.FLEET_API_ALLOW_REMOTE;
    expect((await send(PULL, { headers: bearer(runnerToken) })).response.status).toBe(200);
  });

  it("accepts a remote request only through a trusted proxy that states https", async () => {
    process.env.FLEET_API_ALLOW_REMOTE = "1";
    const headers = { ...bearer(runnerToken), "x-forwarded-proto": "https" };
    expect((await send(PULL, { headers })).response.status).toBe(403);
    configureTrustedTlsProxies(["127.0.0.1"]);
    expect((await send(PULL, { headers })).response.status).toBe(200);
    expect((await send(PULL, { headers: { ...headers, "x-forwarded-proto": "https, http" } })).response.status).toBe(403);
  });
});

describe("runner guard over the real digest-file port", () => {
  it("answers 401 and never 429 for a valid token while the digest file is broken, then 200 once repaired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-guard-digest-"));
    try {
      const file = join(dir, "digests");
      const put = (content: string): void => {
        writeFileSync(file, content, { mode: 0o600 });
        chmodSync(file, 0o600);
      };
      const good = `runner-a host-a ${createHash("sha256").update(runnerToken).digest("hex")}\n`;
      put(`${good}not a record\n`);
      configureRunnerCredentialPort(createDigestFileCredentialPort(file));
      for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 1; i += 1) {
        expect((await call(PULL, bearer(runnerToken))).status).toBe(401);
      }
      put(good);
      expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
