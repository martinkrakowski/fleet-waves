import { createHash, randomBytes } from "node:crypto";
import { createApp, defineEventHandler, toWebHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import guard from "../../middleware/01.runner-guard.js";
import security from "../../middleware/security.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { setActiveApiToken } from "../token.js";
import {
  classifyRunnerPath,
  configureJobTokenVerifierPort,
  configureRunnerCredentialPort,
  readBearerToken,
  type JobTokenVerifierPort,
  type RunnerCredentialPort,
} from "./runner-credentials.js";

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
  handle = build();
});
afterEach(() => {
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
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

  it("fails closed with 401 when no credential port is configured", async () => {
    expect((await call(PULL, bearer(runnerToken))).status).toBe(200);
    configureRunnerCredentialPort(null);
    const refused = await call(PULL, bearer(runnerToken));
    expect(refused).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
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
  it("refuses a well-formed job bearer when no job-token verifier is configured", async () => {
    expect(await call(JOB, bearer(jobToken))).toEqual({ status: 401, body: UNAUTH, cache: "no-store" });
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
