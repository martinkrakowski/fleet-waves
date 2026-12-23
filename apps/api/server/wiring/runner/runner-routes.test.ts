import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeJobProtocolFrame, encodeBytes, encodeLeaseRenewFrame } from "@fleet/hostd-protocol";

import guard from "../../middleware/01.runner-guard";
import security from "../../middleware/security";
import framesRoute from "../../routes/runner/v1/jobs/[jobId]/frames.post";
import leasesRoute from "../../routes/runner/v1/leases.post";
import runnersRoute from "../../routes/v1/runners.get";
import { configureFleetApiRuntime } from "../runtime";
import { configurePresentedTokenResolver } from "../presented-token";
import { setActiveApiToken } from "../token";
import { configureJobTokenVerifierPort, configureRunnerCredentialPort } from "./runner-credentials";
import { MAX_SINK_BYTES_PER_JOB, TOKEN_GRACE_MS, resetLeaseStore, type LeaseStore } from "./runner-leases";
import { resetRunnerLivenessStore, getRunnerLivenessStore, type RunnerLivenessStore } from "./runner-liveness";
import { handlePull, handleFrames } from "./runner-routes";
import { RUNNER_AUTH_MAX_FAILURES, configureTrustedTlsProxies, resetRunnerAuthRateLimiter } from "./runner-limits";
import { configureRunnerFromEnv } from "./runner-operator-config";

const ID = { runnerId: "runner-1", hostScope: "host-1" };
let dir: string;
let runnerToken: string;
let apiToken: string;
let store: LeaseStore;
let liveness: RunnerLivenessStore;
let clock: number;
let server: Server;
let base: string;

const newToken = (): string => randomBytes(32).toString("base64url");
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const post = async (path: string, token: string, body = "", extra: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { ...bearer(token), ...extra }, body: body === "" ? undefined : body });
const PULL_BODY = JSON.stringify({ v: 1, verbs: ["host.probe"] });
const lines = (frames: readonly object[]): string => frames.map((f) => `${JSON.stringify(f)}\n`).join("");
const frameOf = (over: object) => ({ v: 1, jobId: "job-1", leaseId: "lease-1", epoch: 1, ...over });
const logFrame = (bytes = 4, over: object = {}) =>
  frameOf({ type: "log.chunk", stream: "stdout", offset: 0, data: encodeBytes(new Uint8Array(bytes)), ...over });

async function start(): Promise<void> {
  const app = createApp();
  app.use(guard);
  app.use(security);
  const router = createRouter();
  router.post("/runner/v1/leases", leasesRoute);
  router.post("/runner/v1/jobs/:jobId/frames", framesRoute);
  router.get("/v1/runners", runnersRoute);
  app.use(router);
  server = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function grantJob(jobId = "job-1"): Promise<string> {
  expect(store.enqueue(ID, { jobId, leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [{ type: "job", verb: "host.probe", args: {} }] }).ok).toBe(true);
  const response = await post("/runner/v1/leases", runnerToken, PULL_BODY);
  expect(response.status).toBe(200);
  const first = (await response.text()).split("\n")[0]!;
  const grant = decodeJobProtocolFrame(JSON.parse(first));
  if (!grant.ok || grant.value.type !== "lease.grant") throw new Error("no grant");
  return grant.value.jobToken;
}

beforeEach(async () => {
  clock = 5_000_000;
  store = resetLeaseStore({ now: () => clock });
  liveness = resetRunnerLivenessStore({ now: () => clock });
  resetRunnerAuthRateLimiter();
  dir = mkdtempSync(join(tmpdir(), "runner-routes-"));
  runnerToken = newToken();
  const file = join(dir, "digests");
  writeFileSync(file, `${ID.runnerId} ${ID.hostScope} ${createHash("sha256").update(runnerToken).digest("hex")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  configureFleetApiRuntime({});
  apiToken = newToken();
  setActiveApiToken(apiToken);
  expect(configureRunnerFromEnv({ FLEET_RUNNER_DIGEST_FILE: file })).toEqual({ ok: true });
  await start();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
  configureTrustedTlsProxies(null);
  configureFleetApiRuntime(null);
  setActiveApiToken(null);
  configurePresentedTokenResolver(null);
  resetRunnerLivenessStore();
  resetRunnerAuthRateLimiter();
  rmSync(dir, { recursive: true, force: true });
});

describe("unmounted unless configured", () => {
  it("answers a fixed 404 on both routes with the settings absent and records no limiter state", async () => {
    configureRunnerFromEnv({});
    for (let i = 0; i < RUNNER_AUTH_MAX_FAILURES + 3; i += 1) {
      for (const path of ["/runner/v1/leases", "/runner/v1/jobs/job-1/frames"]) {
        const response = await post(path, newToken(), PULL_BODY);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "Not Found" });
      }
    }
    configureRunnerFromEnv({ FLEET_RUNNER_DIGEST_FILE: join(dir, "digests") });
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
  });
});

describe("POST /runner/v1/leases", () => {
  it("answers 204 with nothing queued, and 400 for a body that is not hostd's pull shape", async () => {
    const empty = await post("/runner/v1/leases", runnerToken, PULL_BODY);
    expect(empty.status).toBe(204);
    expect(empty.headers.get("cache-control")).toBe("no-store");
    for (const body of ["", "{}", "[]", "not json", JSON.stringify({ v: 1, verbs: "x" }), JSON.stringify({ v: 1, verbs: [], extra: 1 })]) {
      const response = await post("/runner/v1/leases", runnerToken, body);
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({ error: "Bad Request" });
    }
  });
  it("answers grant plus job as ndjson that the protocol decoder accepts, and mints the token for the puller", async () => {
    store.enqueue(ID, { jobId: "job-1", leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [{ type: "job", verb: "host.probe", args: {} }] });
    const response = await post("/runner/v1/leases", runnerToken, PULL_BODY);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/x-ndjson");
    const frames = (await response.text()).trim().split("\n").map((l) => decodeJobProtocolFrame(JSON.parse(l)));
    expect(frames.every((f) => f.ok)).toBe(true);
    expect(frames.map((f) => (f.ok ? f.value.type : null))).toEqual(["lease.grant", "job"]);
  });
  it("does not hand a lease to a verb set that cannot serve it", async () => {
    store.enqueue(ID, { jobId: "job-1", leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [{ type: "job", verb: "gate.poll", args: {} }] });
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
  });
  it("pull with a valid runner credential records last-seen", async () => {
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
    expect(liveness.ageMs(ID.runnerId)).toBe(0);
    clock += 2_000;
    expect(liveness.ageMs(ID.runnerId)).toBe(2_000);
    store.enqueue(ID, { jobId: "job-1", leaseId: "lease-1", epoch: 1, ttlMs: 60_000, trailing: [{ type: "job", verb: "host.probe", args: {} }] });
    clock += 1_000;
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(200);
    expect(liveness.ageMs(ID.runnerId)).toBe(0);
  });
  it("a refused or revoked credential does not update last-seen", async () => {
    expect((await post("/runner/v1/leases", newToken(), PULL_BODY)).status).toBe(401);
    expect(liveness.ageMs(ID.runnerId)).toBeNull();
    expect((await post("/runner/v1/leases", newToken(), PULL_BODY)).status).toBe(401);
    expect(liveness.ageMs(ID.runnerId)).toBeNull();
    expect(liveness.list()).toEqual([]);
  });
  it("a malformed pull body from a valid credential leaves last-seen unchanged", async () => {
    expect((await post("/runner/v1/leases", runnerToken, "not json")).status).toBe(400);
    expect((await post("/runner/v1/leases", runnerToken, "")).status).toBe(400);
    expect(liveness.ageMs(ID.runnerId)).toBeNull();
    expect(liveness.list()).toEqual([]);
  });
  it("a throwing identity getter passed to handlePull records nothing", () => {
    const hostile = {
      get runnerId(): string {
        throw new Error("secret detail");
      },
      hostScope: ID.hostScope,
    };
    try {
      handlePull(hostile as unknown as typeof ID, Buffer.from(PULL_BODY));
    } catch {
      // the lease store rejects the identity; only the liveness record is under test
    }
    expect(liveness.list()).toEqual([]);
  });
});

describe("GET /v1/runners", () => {
  it("lists ids and ages and no token, digest or path", async () => {
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
    clock += 1_500;
    const response = await fetch(`${base}/v1/runners`, { headers: { authorization: `Bearer ${apiToken}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    const body = JSON.parse(text) as { operationId: unknown; code: unknown; result: unknown };
    expect(body.code).toBe("OK");
    expect(typeof body.operationId).toBe("string");
    expect(body.result).toEqual([{ runnerId: ID.runnerId, ageMs: 1_500 }]);
    for (const secret of [runnerToken, createHash("sha256").update(runnerToken).digest("hex"), ID.hostScope, dir, "hostScope", "digest", "token", "path"]) {
      expect(text).not.toContain(secret);
    }
    for (const query of ["?runnerId=r1", "?host=h1", "?nowIso=x&runnerId=r1"]) {
      const refused = await fetch(`${base}/v1/runners${query}`, { headers: { authorization: `Bearer ${apiToken}` } });
      expect(refused.status, query).toBe(400);
      expect(refused.headers.get("cache-control"), query).toBe("no-store");
      expect(await refused.json(), query).toEqual({ error: "Bad Request" });
    }
  });
  it("lists a runner only while the digest file names it", async () => {
    const listed = async (): Promise<unknown> =>
      ((await (await fetch(`${base}/v1/runners`, { headers: { authorization: `Bearer ${apiToken}` } })).json()) as { result: unknown }).result;
    const file = join(dir, "digests");
    const own = readFileSync(file, "utf8");
    const line = (runnerId: string): string => `${runnerId} ${ID.hostScope} ${createHash("sha256").update(newToken()).digest("hex")}\n`;
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
    const seen = [{ runnerId: ID.runnerId, ageMs: 0 }];
    expect(await listed()).toEqual(seen);
    // Removed, or a file that cannot be used: not listed, although the pull was a moment ago.
    for (const content of [line("runner-2"), "# none\n", "broken\n"]) {
      writeFileSync(file, content);
      expect(await listed(), content).toEqual([]);
    }
    rmSync(file);
    expect(await listed()).toEqual([]);
    // A second line for the same runner keeps it listed.
    writeFileSync(file, own + line(ID.runnerId), { mode: 0o600 });
    expect(await listed()).toEqual(seen);
    configureRunnerCredentialPort({ authenticate: () => ({ ok: false, reason: "unknown" }) });
    expect(await listed()).toEqual([]);
    configureRunnerCredentialPort(null);
    expect(await listed()).toEqual([]);
  });
  it("GET /v1/runners with no read scope is refused", async () => {
    expect((await fetch(`${base}/v1/runners`)).status).toBe(401);
    configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["message"] }));
    const refused = await fetch(`${base}/v1/runners`, { headers: { authorization: `Bearer ${apiToken}` } });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Forbidden: scope required" });
    configurePresentedTokenResolver(() => ({ tokenId: "test-session", scopes: ["read"] }));
    expect((await fetch(`${base}/v1/runners`, { headers: { authorization: `Bearer ${apiToken}` } })).status).toBe(200);
  });
  it("answers 501 while the runtime is unconfigured and lists no runner ids", async () => {
    expect((await post("/runner/v1/leases", runnerToken, PULL_BODY)).status).toBe(204);
    expect(getRunnerLivenessStore().list()).toEqual([{ runnerId: ID.runnerId, ageMs: 0 }]);
    configureFleetApiRuntime(null);
    const response = await fetch(`${base}/v1/runners`);
    expect(response.status).toBe(501);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect((JSON.parse(text) as { code: unknown }).code).toBe("NOT_IMPLEMENTED");
    expect(text).not.toContain(ID.runnerId);
    configureFleetApiRuntime({});
    const again = await fetch(`${base}/v1/runners`, { headers: { authorization: `Bearer ${apiToken}` } });
    expect(again.status).toBe(200);
    expect((await again.json()).result).toEqual([{ runnerId: ID.runnerId, ageMs: 0 }]);
  });
});

describe("POST /runner/v1/jobs/<jobId>/frames", () => {
  it("accepts frames for the live lease and records the bytes", async () => {
    const token = await grantJob();
    const response = await post("/runner/v1/jobs/job-1/frames", token, lines([logFrame(8)]));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(store.sinkOf("job-1").map((c) => c.data.byteLength)).toEqual([8]);
  });
  it("refuses a wrong token, another job's token, the pull credential, an expired lease and a revoked one", async () => {
    const token = await grantJob("job-1");
    const other = await grantJob("job-2");
    const path = "/runner/v1/jobs/job-1/frames";
    expect((await post(path, newToken(), lines([logFrame()]))).status).toBe(401);
    expect((await post(path, other, lines([logFrame()]))).status).toBe(401);
    expect((await post(path, runnerToken, lines([logFrame()]))).status).toBe(403);
    expect((await post("/runner/v1/leases", token, PULL_BODY)).status).toBe(401);
    store.revoke("job-1");
    expect((await post(path, token, lines([logFrame()]))).status).toBe(401);
    clock += 60_000;
    expect((await post("/runner/v1/jobs/job-2/frames", other, lines([logFrame(4, { jobId: "job-2" })]))).status).toBe(401);
  });
  it("refuses malformed bodies with a fixed 400 and applies nothing", async () => {
    const token = await grantJob();
    const path = "/runner/v1/jobs/job-1/frames";
    const bad = [
      "", "not json\n", `${JSON.stringify(logFrame())}`, lines([logFrame(), { junk: true }]),
      lines([frameOf({ type: "job", verb: "host.probe", args: {}, expiresAt: 1 })]),
      lines([logFrame(4, { jobId: "job-2" })]),
    ];
    for (const body of bad) {
      const response = await post(path, token, body);
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({ error: "Bad Request" });
    }
    expect(store.sinkOf("job-1")).toEqual([]);
  });
  it("answers 409 for a stale lease or epoch and applies none of the frames", async () => {
    const token = await grantJob();
    const path = "/runner/v1/jobs/job-1/frames";
    expect((await post(path, token, lines([logFrame(4), logFrame(4, { epoch: 2 })]))).status).toBe(409);
    expect((await post(path, token, lines([logFrame(4, { leaseId: "lease-9" })]))).status).toBe(409);
    expect(store.sinkOf("job-1")).toEqual([]);
  });
  it("answers 413 once the per-job sink is full", async () => {
    const token = await grantJob();
    expect(store.append("job-1", "lease-1", 1, { type: "log.chunk", name: "stdout", offset: 0, data: new Uint8Array(MAX_SINK_BYTES_PER_JOB - 200) })).toBe("ok");
    expect((await post("/runner/v1/jobs/job-1/frames", token, lines([logFrame(1)]))).status).toBe(413);
  });
  it("renews through the route without recording the frame, then rotates the token on the next pull", async () => {
    const token = await grantJob();
    const renew = encodeLeaseRenewFrame({ jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: token, requestedTtlMs: 30_000 });
    const response = await post("/runner/v1/jobs/job-1/frames", token, lines([renew]));
    expect(response.status).toBe(200);
    expect(store.sinkOf("job-1")).toEqual([]);
    const pulled = await post("/runner/v1/leases", runnerToken, PULL_BODY);
    expect(pulled.status).toBe(200);
    const grant = decodeJobProtocolFrame(JSON.parse((await pulled.text()).trim()));
    if (!grant.ok || grant.value.type !== "lease.grant") throw new Error("no regrant");
    expect(grant.value.jobToken).not.toBe(token);
    expect((await post("/runner/v1/jobs/job-1/frames", grant.value.jobToken, lines([logFrame()]))).status).toBe(200);
    // first use of the new token ended the previous token's grace
    expect((await post("/runner/v1/jobs/job-1/frames", token, lines([logFrame()]))).status).toBe(401);
  });
  it("refuses a request carrying an Origin header", async () => {
    const token = await grantJob();
    expect((await post("/runner/v1/jobs/job-1/frames", token, lines([logFrame()]), { origin: "https://example.test" })).status).toBe(403);
  });
  it("handleFrames re-checks the token at apply time: a body delayed past a rotation is refused, a mixed batch applies nothing", async () => {
    const token = await grantJob();
    const body = Buffer.from(lines([logFrame(4)]));
    const renew = encodeLeaseRenewFrame({ jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: token, requestedTtlMs: 30_000 });
    expect(handleFrames("job-1", token, Buffer.from(lines([renew]))).status).toBe(200);
    const rotated = await post("/runner/v1/leases", runnerToken, PULL_BODY);
    const next = decodeJobProtocolFrame(JSON.parse((await rotated.text()).trim()));
    if (!next.ok || next.value.type !== "lease.grant") throw new Error("no regrant");
    clock += TOKEN_GRACE_MS;
    expect(handleFrames("job-1", token, body)).toEqual({ status: 401 });
    expect(handleFrames("job-1", null, body)).toEqual({ status: 401 });
    const wrongRenew = encodeLeaseRenewFrame({ jobId: "job-1", leaseId: "lease-1", epoch: 1, jobToken: "w".repeat(40), requestedTtlMs: 30_000 });
    expect(handleFrames("job-1", next.value.jobToken, Buffer.from(lines([logFrame(4), wrongRenew])))).toEqual({ status: 401 });
    expect(store.sinkOf("job-1")).toEqual([]);
    expect(handleFrames("job-1", next.value.jobToken, body).status).toBe(200);
    expect(store.sinkOf("job-1").length).toBe(1);
  });
});
