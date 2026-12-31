import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import guard from "../../middleware/01.runner-guard.js";
import security from "../../middleware/security.js";
import framesRoute from "../../routes/runner/v1/jobs/[jobId]/frames.post.js";
import leasesRoute from "../../routes/runner/v1/leases.post.js";
import resultsRoute from "../../routes/runner/v1/results.post.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { setServiceCredential } from "../service-caller.js";
import { setActiveApiToken } from "../token.js";
import { classifyRunnerPath, configureJobTokenVerifierPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { resetLeaseStore, type LeaseMemory, type LeaseSpec, type LeaseStore, type RunnerTarget } from "./runner-leases.js";
import { RUNNER_PULL_BODY_MAX_BYTES, configureTrustedTlsProxies, resetRunnerAuthRateLimiter } from "./runner-limits.js";
import type { RunnerMemory } from "./runner-memory-file.js";

const PATH = "/runner/v1/results";
const A: RunnerTarget = { runnerId: "runner-a", hostScope: "host-a" };
const B: RunnerTarget = { runnerId: "runner-b", hostScope: "host-b" };
const START = { outcome: "started", sessionId: "session-1", reason: null };
const REFUSED = { outcome: "refused", sessionId: null, reason: "no seat" };
const JOB_ID = "attempt-1.p1";
const LEASE_ID = "lease-1";
const UNAUTH = { error: "Unauthorized" };
const FORBID = { error: "Forbidden" };
const NOT_FOUND = { error: "Not Found" };
const BAD = { error: "Bad Request" };
const CONFLICT = { error: "Conflict" };
const UNAVAILABLE = { error: "Service Unavailable" };
const TOO_LARGE = { error: "Payload Too Large" };
const newToken = (): string => randomBytes(32).toString("base64url");
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

let clock: number;
let counter: number;
let saveFault: boolean;
let saves: number;
let memory: LeaseMemory;
let store: LeaseStore;
let runnerToken: string;
let otherToken: string;
let jobToken: string;
let apiToken: string;
let serviceToken: string;
let server: Server;
let base: string;

/** Map-backed credential port: each token maps to its own identity. */
function fakePort(map: Map<string, RunnerTarget>) {
  return {
    authenticate: (token: string) => {
      const identity = map.get(token);
      return identity ? { ok: true as const, identity } : { ok: false as const, reason: "unknown" as const };
    },
  };
}

/** In-memory lease memory: no file is written, and a save can be made to fail on purpose. */
function heldMemory(): LeaseMemory {
  let current: RunnerMemory = { grants: [], cancels: [], outcomes: [], lateResults: [] };
  return {
    load: () => ({ ok: true as const, memory: current, recovered: false as const }),
    save: (value: RunnerMemory): boolean => {
      saves += 1;
      if (saveFault) {
        return false;
      }
      current = value;
      return true;
    },
  };
}

const resultBody = (fields: Record<string, unknown> = {}, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ v: 1, jobId: JOB_ID, leaseId: LEASE_ID, epoch: 1, result: START, ...fields, ...over });

const post = (path: string, token: string, body?: string, extra: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...bearer(token), ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    body,
  });

const answer = async (response: Response): Promise<{ status: number; text: string; cache: string | null; contentType: string | null }> => ({
  status: response.status,
  text: await response.text(),
  cache: response.headers.get("cache-control"),
  contentType: response.headers.get("content-type"),
});

const submit = async (token: string, body?: string, extra: Record<string, string> = {}) =>
  answer(await post(PATH, token, body, extra));

function declaredOversize(token: string, length: number): Promise<{ status: number; head: string; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(base).port), "127.0.0.1", () => {
      socket.write(
        `POST ${PATH} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-length: ${length}\r\n\r\n`,
      );
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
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
}

/** Enqueue and take one lane start grant; time is advanced by the caller from `expiresAt`. */
function grantLaneStart(target: RunnerTarget, over: Partial<LeaseSpec> = {}): { readonly spec: LeaseSpec; readonly expiresAt: number } {
  const spec: LeaseSpec = { jobId: JOB_ID, leaseId: LEASE_ID, epoch: 1, ttlMs: 60_000, trailing: [], ...over };
  expect(store.enqueue(target, spec)).toEqual({ ok: true });
  const frames = store.take(target);
  const grant = frames?.find((frame) => frame.type === "lease.grant");
  if (grant?.type !== "lease.grant") {
    throw new Error("no grant");
  }
  return { spec, expiresAt: grant.expiresAt };
}

const expire = (expiresAt: number): void => {
  clock = expiresAt;
};

const outcomeText = (jobId: string): unknown => {
  const read = store.outcomeOf(jobId);
  if (read.state !== "complete") {
    throw new Error(`outcome of ${jobId} is ${read.state}`);
  }
  return JSON.parse(Buffer.from(read.bytes).toString("utf8")) as unknown;
};

async function start(): Promise<void> {
  const app = createApp();
  app.use(guard);
  app.use(security);
  const router = createRouter();
  router.post("/runner/v1/leases", leasesRoute);
  router.post(PATH, resultsRoute);
  router.post("/runner/v1/jobs/:jobId/frames", framesRoute);
  app.use(router);
  server = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  clock = 1_700_000_000_000;
  counter = 0;
  saves = 0;
  saveFault = false;
  memory = heldMemory();
  store = resetLeaseStore({
    now: () => clock,
    randomToken: () => `token-${(counter += 1)}-${"x".repeat(40)}`,
    memory,
  });
  resetRunnerAuthRateLimiter();
  configureTrustedTlsProxies(null);
  configureFleetApiRuntime({});
  apiToken = newToken();
  serviceToken = newToken();
  runnerToken = newToken();
  otherToken = newToken();
  jobToken = newToken();
  setActiveApiToken(apiToken);
  setServiceCredential(serviceToken);
  configureRunnerCredentialPort(fakePort(new Map([[runnerToken, A], [otherToken, B]])));
  configureJobTokenVerifierPort({
    verify: (token) => (token === jobToken ? { ok: true } : { ok: false, reason: "unknown" }),
  });
  await start();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetLeaseStore();
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
  configureTrustedTlsProxies(null);
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  setServiceCredential(null);
  resetRunnerAuthRateLimiter();
});

describe("POST /runner/v1/results", () => {
  it("answers the fixed 404 while the store keeps no memory", async () => {
    const granted = grantLaneStart(A);
    expire(granted.expiresAt);
    const body = resultBody();
    expect(await submit(runnerToken, body)).toEqual({ status: 200, text: "{}", cache: "no-store", contentType: "application/json" });

    store = resetLeaseStore({ now: () => clock });
    for (let i = 0; i < 12; i += 1) {
      // The 404 comes before origin, transport, limiter and credential work.
      expect(await submit(runnerToken, body, { origin: "https://example.test" })).toEqual({
        status: 404, text: JSON.stringify(NOT_FOUND), cache: "no-store", contentType: "application/json",
      });
      expect(await submit(newToken(), body)).toEqual({
        status: 404, text: JSON.stringify(NOT_FOUND), cache: "no-store", contentType: "application/json",
      });
    }
    store = resetLeaseStore({ now: () => clock, memory });
    expect((await submit(runnerToken, body)).status).toBe(200);
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
  });

  it("refuses an API credential and a job token", async () => {
    expire(grantLaneStart(A).expiresAt);
    const body = resultBody();
    for (const token of [apiToken, serviceToken, jobToken]) {
      const refused = await submit(token, body);
      expect(refused, token).toEqual({ status: 401, text: JSON.stringify(UNAUTH), cache: "no-store", contentType: "application/json" });
      expect(refused.text, token).not.toContain(token);
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, body)).status).toBe(200);
  });

  it("answers 404 to a runner that was not granted the job", async () => {
    expire(grantLaneStart(A).expiresAt);
    const body = resultBody();
    const refused = await submit(otherToken, body);
    expect(refused).toEqual({ status: 404, text: JSON.stringify(NOT_FOUND), cache: "no-store", contentType: "application/json" });
    expect(refused.text).not.toContain(JOB_ID);
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, body)).status).toBe(200);
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
  });

  it("answers 404 for a job that is not a lane start", async () => {
    const plain = "job-plain";
    expire(grantLaneStart(A, { jobId: plain }).expiresAt);
    const refused = await submit(runnerToken, resultBody({}, { jobId: plain }));
    expect(refused).toEqual({ status: 404, text: JSON.stringify(NOT_FOUND), cache: "no-store", contentType: "application/json" });
    expect(store.outcomeOf(plain)).toEqual({ state: "absent" });
    expire(grantLaneStart(A, { jobId: "attempt-2.p1" }).expiresAt);
    expect((await submit(runnerToken, resultBody({}, { jobId: "attempt-2.p1" }))).status).toBe(200);
  });

  it("answers 409 for another result than the known one and keeps the known one", async () => {
    expire(grantLaneStart(A).expiresAt);
    expect((await submit(runnerToken, resultBody())).status).toBe(200);
    const conflict = await submit(runnerToken, resultBody({ result: REFUSED }));
    expect(conflict).toEqual({ status: 409, text: JSON.stringify(CONFLICT), cache: "no-store", contentType: "application/json" });
    expect(conflict.text).not.toContain("no seat");
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
    // The same canonical result with a different key order is still the known one.
    expect((await submit(runnerToken, resultBody({ result: { reason: null, sessionId: "session-1", outcome: "started" } }))).status).toBe(200);
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
  });

  it("answers 409 for another lease or epoch", async () => {
    expire(grantLaneStart(A, { leaseId: "lease-1", epoch: 1 }).expiresAt);
    expire(grantLaneStart(A, { leaseId: "lease-2", epoch: 2 }).expiresAt);
    for (const fields of [
      { leaseId: "lease-1", epoch: 1 },
      { leaseId: "lease-1", epoch: 2 },
      { leaseId: "lease-2", epoch: 1 },
    ]) {
      expect(await submit(runnerToken, resultBody(fields)), JSON.stringify(fields)).toEqual({
        status: 409, text: JSON.stringify(CONFLICT), cache: "no-store", contentType: "application/json",
      });
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, resultBody({ leaseId: "lease-2", epoch: 2, result: REFUSED }))).status).toBe(200);
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: REFUSED });
  });

  it("records a result and answers 200, twice for the same result", async () => {
    expire(grantLaneStart(A).expiresAt);
    const body = resultBody();
    const first = await submit(runnerToken, body);
    expect(first).toEqual({ status: 200, text: "{}", cache: "no-store", contentType: "application/json" });
    expect(first.text).not.toContain(JOB_ID);
    expect(first.text).not.toContain("session-1");
    const second = await submit(runnerToken, body);
    expect(second).toEqual(first);
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
    expect(saves).toBeGreaterThan(0);
  });

  it("answers 503 while the lease is live or the result cannot be saved", async () => {
    const live = grantLaneStart(A);
    const body = resultBody();
    expect(await submit(runnerToken, body)).toEqual({ status: 503, text: JSON.stringify(UNAVAILABLE), cache: "no-store", contentType: "application/json" });
    expect(store.isLive(JOB_ID, live.spec.leaseId, live.spec.epoch)).toBe(true);
    expire(live.expiresAt);
    expect((await submit(runnerToken, body)).status).toBe(200);

    const second = grantLaneStart(A, { jobId: "attempt-2.p1", leaseId: "lease-3", epoch: 2 });
    expire(second.expiresAt);
    const secondBody = resultBody({ jobId: "attempt-2.p1", leaseId: "lease-3", epoch: 2 });
    saveFault = true;
    expect(await submit(runnerToken, secondBody)).toEqual({ status: 503, text: JSON.stringify(UNAVAILABLE), cache: "no-store", contentType: "application/json" });
    saveFault = false;
    expect((await submit(runnerToken, secondBody)).status).toBe(200);
    expect(outcomeText("attempt-2.p1")).toEqual({ ok: true, result: START });
  });

  it("answers 400 for a body with a missing or an unknown field", async () => {
    expire(grantLaneStart(A).expiresAt);
    const base = { v: 1, jobId: JOB_ID, leaseId: LEASE_ID, epoch: 1, result: START };
    const cases = [
      JSON.stringify({ jobId: base.jobId, leaseId: base.leaseId, epoch: base.epoch, result: base.result }),
      JSON.stringify({ v: base.v, leaseId: base.leaseId, epoch: base.epoch, result: base.result }),
      JSON.stringify({ v: base.v, jobId: base.jobId, epoch: base.epoch, result: base.result }),
      JSON.stringify({ v: base.v, jobId: base.jobId, leaseId: base.leaseId, result: base.result }),
      JSON.stringify({ v: base.v, jobId: base.jobId, leaseId: base.leaseId, epoch: base.epoch }),
      JSON.stringify({ ...base, extra: 1 }),
      JSON.stringify({ ...base, result: { ...START, extra: 1 } }),
    ];
    for (const body of cases) {
      const refused = await submit(runnerToken, body);
      expect(refused, body).toEqual({ status: 400, text: JSON.stringify(BAD), cache: "no-store", contentType: "application/json" });
      expect(refused.text, body).not.toContain(JOB_ID);
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, resultBody())).status).toBe(200);
  });

  it("answers 400 for malformed text, null and wrong field types as typed refusals", async () => {
    expire(grantLaneStart(A).expiresAt);
    const cases = [
      "",
      "not json",
      "null",
      "7",
      "{}",
      resultBody({ v: 2 }),
      resultBody({ v: "1" }),
      resultBody({ jobId: null }),
      resultBody({ leaseId: 7 }),
      resultBody({ epoch: "1" }),
      resultBody({ epoch: -1 }),
      resultBody({ result: null }),
      resultBody({ result: { ...START, outcome: "bogus" } }),
    ];
    for (const body of cases) {
      const refused = await submit(runnerToken, body);
      expect(refused, body).toEqual({ status: 400, text: JSON.stringify(BAD), cache: "no-store", contentType: "application/json" });
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, resultBody())).status).toBe(200);
  });

  it("answers 400 for reserved keys as keys or ids as a typed refusal", async () => {
    expire(grantLaneStart(A).expiresAt);
    const base = resultBody();
    const cases = [
      ...["__proto__", "constructor", "prototype"].map((key) => `${base.slice(0, -1)},"${key}":1}`),
      resultBody({ jobId: "__proto__" }),
      resultBody({ jobId: "constructor" }),
      resultBody({ leaseId: "prototype" }),
      resultBody({ leaseId: "__proto__" }),
    ];
    for (const body of cases) {
      const refused = await submit(runnerToken, body);
      expect(refused, body).toEqual({ status: 400, text: JSON.stringify(BAD), cache: "no-store", contentType: "application/json" });
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, base)).status).toBe(200);
  });

  it("answers 400 for an array or array-like object as body or result as a typed refusal", async () => {
    expire(grantLaneStart(A).expiresAt);
    const cases = [
      "[]",
      "[1,2,3]",
      JSON.stringify({ 0: 1, 1: 2, length: 2 }),
      resultBody({ result: [] }),
      resultBody({ result: ["started", "session-1", null] }),
      resultBody({ result: { 0: "started", 1: "session-1", 2: null, length: 3 } }),
      resultBody({ result: { 0: START, length: 1 } }),
    ];
    for (const body of cases) {
      const refused = await submit(runnerToken, body);
      expect(refused, body).toEqual({ status: 400, text: JSON.stringify(BAD), cache: "no-store", contentType: "application/json" });
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect((await submit(runnerToken, resultBody())).status).toBe(200);
  });

  it("answers 413 for a declared body over the pull byte limit and handles exactly the cap", async () => {
    expect(RUNNER_PULL_BODY_MAX_BYTES).toBe(64 * 1024);
    const oversize = await declaredOversize(runnerToken, RUNNER_PULL_BODY_MAX_BYTES + 1);
    expect(oversize.status).toBe(413);
    expect(oversize.head.toLowerCase()).toContain("cache-control: no-store");
    expect(oversize.text).toBe(JSON.stringify(TOO_LARGE));
    expect(oversize.text).not.toContain(runnerToken);

    const atCap = await submit(runnerToken, "x".repeat(RUNNER_PULL_BODY_MAX_BYTES));
    expect(atCap).toEqual({ status: 400, text: JSON.stringify(BAD), cache: "no-store", contentType: "application/json" });
  });

  it("still refuses the runner credential on a job path", async () => {
    const refused = await answer(await post("/runner/v1/jobs/job-1/frames", runnerToken, ""));
    expect(refused).toEqual({ status: 403, text: JSON.stringify(FORBID), cache: "no-store", contentType: "application/json" });
    // A job token reaches the job handler, proving the 403 is specific to the runner credential.
    expect((await answer(await post("/runner/v1/jobs/job-1/frames", jobToken, ""))).status).toBe(400);
    expect((await answer(await post("/runner/v1/jobs/job-1/frames", apiToken, ""))).status).toBe(403);
  });

  it("leaves near misses of the path unknown", async () => {
    expect(classifyRunnerPath(PATH)).toBe("result");
    expect(classifyRunnerPath(`${PATH}?x=1`)).toBe("result");
    expire(grantLaneStart(A).expiresAt);
    const body = resultBody();
    for (const path of [
      "/runner/v1/results/",
      "/runner/v1/results/1",
      "/runner/v1/result",
      "/runner/v1/RESULTS",
      "/Runner/v1/results",
      "/runner/v1/results%00",
      "//runner/v1/results",
      "///runner/v1/results",
      "/runner//v1/results",
      "/runner/v1//results",
    ]) {
      expect(classifyRunnerPath(path), path).toBe("unknown");
      expect(await answer(await post(path, runnerToken, body)), path).toEqual({
        status: 404, text: JSON.stringify(NOT_FOUND), cache: "no-store", contentType: "application/json",
      });
    }
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect(classifyRunnerPath("//v1/runners")).toBe("not-runner");
    expect(classifyRunnerPath("//runners")).toBe("not-runner");
    const ok = await submit(runnerToken, body);
    expect(ok).toEqual({ status: 200, text: "{}", cache: "no-store", contentType: "application/json" });
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
  });

  it("refuses GET and PUT on the results route without storing a result", async () => {
    expire(grantLaneStart(A).expiresAt);
    const savesBefore = saves;
    for (const method of ["GET", "PUT"] as const) {
      const response = await fetch(`${base}${PATH}`, {
        method,
        headers: { ...bearer(runnerToken), "content-type": "application/json" },
        body: method === "GET" ? undefined : resultBody(),
      });
      const seen = await answer(response);
      expect(seen.status, method).toBe(404);
      expect(seen.cache, method).toBe("no-store");
    }
    expect(saves).toBe(savesBefore);
    expect(store.outcomeOf(JOB_ID)).toEqual({ state: "absent" });
    expect(await submit(runnerToken, resultBody())).toEqual({ status: 200, text: "{}", cache: "no-store", contentType: "application/json" });
    expect(outcomeText(JOB_ID)).toEqual({ ok: true, result: START });
  });
});
