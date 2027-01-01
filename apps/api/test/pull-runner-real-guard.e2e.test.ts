/**
 * Pull runner against the real API code: the built host agent (`apps/hostd/dist/bin.js --pull`) talks over
 * loopback to the real middleware chain (setup guard, runner guard, security), the real route handlers, the real
 * digest-file credential port, job-token verifier and lease store, configured through configureRunnerFromEnv.
 * Jobs are seeded through the lease store; assertions read the store, not a recording fake. The hostile-server
 * and bad-credential-file scenarios stay in apps/cli/src/__tests__/e2e/pull-runner.e2e.test.ts because they need
 * a server that answers outside the real contract. A second block starts the built API process
 * (apps/api/.output) and checks the unmounted and mounted answers. Missing builds fail loudly.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import setupGuard from "../server/middleware/00.setup-guard";
import runnerGuard from "../server/middleware/01.runner-guard";
import security from "../server/middleware/security";
import framesRoute from "../server/routes/runner/v1/jobs/[jobId]/frames.post";
import leasesRoute from "../server/routes/runner/v1/leases.post";
import { configureJobTokenVerifierPort, configureRunnerCredentialPort } from "../server/wiring/runner/runner-credentials";
import { resetLeaseStore, type LeaseStore } from "../server/wiring/runner/runner-leases";
import { configureTrustedTlsProxies, resetRunnerAuthRateLimiter } from "../server/wiring/runner/runner-limits";
import { configureRunnerFromEnv } from "../server/wiring/runner/runner-operator-config";
import { configureFleetApiRuntime } from "../server/wiring/runtime";
import { setActiveApiToken } from "../server/wiring/token";

vi.setConfig({ testTimeout: 30_000 });

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const AGENT_BIN = path.join(ROOT, "apps/hostd/dist/bin.js");
const API_ENTRY = path.join(ROOT, "apps/api/.output/server/index.mjs");
const newToken = (): string => randomBytes(32).toString("base64url");
const ID = { runnerId: "runner-1", hostScope: "host-1" };
type Json = Record<string, unknown>;

let dir: string;
let runnerToken: string;
let digestFile: string;
let credentialFile: string;
let counter = 0;
const children: ChildProcess[] = [];

async function writeSecret(file: string, content: string): Promise<void> {
  await writeFile(file, content);
  await chmod(file, 0o600);
}

beforeAll(async () => {
  for (const needed of [AGENT_BIN, API_ENTRY]) {
    if (!existsSync(needed)) throw new Error(`build output missing: ${needed}`);
  }
  dir = await mkdtemp(path.join(tmpdir(), "runner-real-guard-"));
  runnerToken = newToken();
  digestFile = path.join(dir, "digests");
  credentialFile = path.join(dir, "credential");
  await writeSecret(digestFile, `${ID.runnerId} ${ID.hostScope} ${createHash("sha256").update(runnerToken).digest("hex")}\n`);
  await writeSecret(credentialFile, `${runnerToken}\n`);
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ worktreeRoots: [] }));
});
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("pull runner against the real guard and routes", () => {
  let server: Server;
  let url: string;
  let store: LeaseStore;

  beforeEach(async () => {
    store = resetLeaseStore();
    resetRunnerAuthRateLimiter();
    configureFleetApiRuntime({});
    setActiveApiToken(newToken());
    expect(configureRunnerFromEnv({ FLEET_RUNNER_DIGEST_FILE: digestFile })).toEqual({ ok: true });
    const app = createApp();
    app.use(setupGuard);
    app.use(runnerGuard);
    app.use(security);
    const router = createRouter();
    router.post("/runner/v1/leases", leasesRoute);
    router.post("/runner/v1/jobs/:jobId/frames", framesRoute);
    app.use(router);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    configureRunnerCredentialPort(null);
    configureJobTokenVerifierPort(null);
    configureTrustedTlsProxies(null);
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    resetRunnerAuthRateLimiter();
    vi.restoreAllMocks();
  });

  async function runAgent(options: { maxJobs?: number; credential?: string; terminateAfterFirstPull?: boolean } = {}) {
    counter += 1;
    const stateDir = path.join(dir, `state-${counter}`);
    const child = spawn(
      process.execPath,
      [AGENT_BIN, "--pull", "--config", path.join(dir, "config.json"), "--state-dir", stateDir, "--server", url, "--credential-file", options.credential ?? credentialFile, "--max-jobs", String(options.maxJobs ?? 1)],
      { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env["PATH"] ?? "" } },
    );
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    if (options.terminateAfterFirstPull) {
      // An answered pull proves that the agent is up and listens for signals.
      server.once("request", (_request, response: ServerResponse) => response.once("finish", () => child.kill("SIGTERM")));
    }
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    const audit = await readFile(path.join(stateDir, "audit.jsonl"), "utf8").catch(() => "");
    return { code, stderr, audit };
  }

  const spec = (over: Record<string, unknown> = {}) => ({
    jobId: "job-1", leaseId: "lease-1", epoch: 1, ttlMs: 60_000,
    trailing: [{ type: "job" as const, verb: "host.probe", args: {} }], ...over,
  });
  const auditOf = (audit: string): Json[] => audit.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Json);

  /** The decoded bytes of the one outcome artifact the store captured; the sink is dropped once it is captured. */
  function outcomeOf(jobId: string): Json {
    const read = store.outcomeOf(jobId);
    if (read.state !== "complete") {
      throw new Error(`outcome of ${jobId} is ${read.state}, not complete`);
    }
    return JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Json;
  }

  it("answers one granted job: digest-verified outcome stored, intent before result in the audit log", async () => {
    expect(store.enqueue(ID, spec()).ok).toBe(true);
    const { code, stderr, audit } = await runAgent();
    expect(code, stderr).toBe(0);
    const outcome = outcomeOf("job-1");
    expect(outcome["ok"]).toBe(true);
    expect((outcome["result"] as Json)["protocolVersion"]).toBe(1);
    expect(auditOf(audit).map((entry) => entry["id"])).toEqual(["job-1/intent", "job-1/result"]);
    expect(audit).not.toContain(runnerToken);
    expect(stderr).not.toContain(runnerToken);
  });

  it("renews before expiry, receives a rotated token and then the job", async () => {
    const apply = vi.spyOn(store, "applyBatch");
    const take = vi.spyOn(store, "take");
    const renewalAccepted = (): boolean =>
      apply.mock.calls.some(([, , frames], i) => frames.some((f) => f.kind === "renew") && apply.mock.results[i]?.value === "ok");
    expect(store.enqueue(ID, spec({ ttlMs: 3_000, trailing: [] })).ok).toBe(true);
    // Once a renewal has been accepted, deliver the job with the re-grant.
    const timer = setInterval(() => {
      if (renewalAccepted()) {
        store.script("job-1", [{ type: "job", verb: "host.probe", args: {} }]);
        clearInterval(timer);
      }
    }, 20);
    const { code, stderr } = await runAgent();
    clearInterval(timer);
    expect(code, stderr).toBe(0);
    expect(renewalAccepted()).toBe(true);
    // Only an applied renewal makes the store grant again, with a new token.
    const tokens = take.mock.results.flatMap((r) => ((r.value ?? []) as NonNullable<ReturnType<LeaseStore["take"]>>).flatMap((f) => (f.type === "lease.grant" ? [f.jobToken] : [])));
    expect(new Set(tokens).size).toBeGreaterThan(1);
    expect(outcomeOf("job-1")["ok"]).toBe(true);
  }, 30_000);

  it("fences a stale epoch: a job frame below the lease epoch is ignored and the current one runs", async () => {
    store.enqueue(ID, spec({
      epoch: 2,
      trailing: [
        { type: "job", verb: "worktree.inspect", args: {}, epoch: 1 },
        { type: "job", verb: "host.probe", args: {} },
      ],
    }));
    const { code, stderr, audit } = await runAgent();
    expect(code, stderr).toBe(0);
    expect(auditOf(audit).map((e) => [e["id"], e["epoch"], e["verb"]])).toEqual([
      ["job-1/intent", 2, "host.probe"],
      ["job-1/result", 2, "host.probe"],
    ]);
  });

  it("cancel before the job runs: the job never starts and one cancelled outcome is stored", async () => {
    store.enqueue(ID, spec({ trailing: [{ type: "cancel", reason: "operator" }, { type: "job", verb: "host.probe", args: {} }] }));
    const { code, stderr, audit } = await runAgent();
    expect(code, stderr).toBe(0);
    expect(audit).toBe("");
    expect(outcomeOf("job-1")).toEqual({ ok: false, code: "cancelled" });
  });

  it("a lease whose verb the agent does not advertise is never delivered (the refused-verb outcome stays in the fake-server e2e)", async () => {
    store.enqueue(ID, spec({ trailing: [{ type: "job", verb: "gate.start", args: {} }] }));
    const { code } = await runAgent({ maxJobs: 5, terminateAfterFirstPull: true });
    expect(code).toBe(0);
    expect(store.sinkOf("job-1")).toEqual([]);
    expect(store.take(ID)).not.toBeNull();
  });

  it("a wrong pull credential is refused by the real guard and nothing is granted", async () => {
    const wrong = path.join(dir, "wrong");
    await writeSecret(wrong, `${newToken()}\n`);
    store.enqueue(ID, spec());
    const result = await runAgent({ credential: wrong });
    expect(result.code).toBe(1);
    expect(store.sinkOf("job-1")).toEqual([]);
    // The queued job is still queued: a correct runner can take it.
    expect(store.take(ID)).not.toBeNull();
  });

  it("a SIGTERM while idle exits 0 without a job", async () => {
    const { code } = await runAgent({ maxJobs: 5, terminateAfterFirstPull: true });
    expect(code).toBe(0);
  });
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// This block proves only that the built process mounts the leases route and refuses on a bad setting: the frames
// route cannot be seeded in a separate process (jobs are enqueued in-process), so its behaviour is covered by the
// in-process block above and by runner-routes.test.ts.
describe("built API process", () => {
  async function startApi(env: Record<string, string>): Promise<{ base: string; stop: () => void }> {
    const port = await freePort();
    const child = spawn(process.execPath, [API_ENTRY], {
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1", PORT: String(port), NITRO_PORT: String(port), ...env },
    });
    children.push(child);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i += 1) {
      if (child.exitCode !== null) throw new Error("the API process exited at start");
      if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return { base, stop: () => child.kill("SIGKILL") };
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the API process did not start");
  }
  const pull = (base: string, token: string) =>
    fetch(`${base}/runner/v1/leases`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ v: 1, verbs: ["host.probe"] }) });

  it("answers a fixed 404 on both runner routes when the digest file is unset", async () => {
    const api = await startApi({});
    for (const p of ["/runner/v1/leases", "/runner/v1/jobs/job-1/frames"]) {
      const response = await fetch(`${api.base}${p}`, { method: "POST", headers: { authorization: `Bearer ${runnerToken}` }, body: "{}" });
      expect(response.status, p).toBe(404);
      expect(await response.json()).toEqual({ error: "Not Found" });
    }
    api.stop();
  }, 30_000);

  it("with the digest file set: 204 for the runner credential, 401 for any other", async () => {
    const api = await startApi({ FLEET_RUNNER_DIGEST_FILE: digestFile });
    expect((await pull(api.base, runnerToken)).status).toBe(204);
    expect((await pull(api.base, newToken())).status).toBe(401);
    const missing = await fetch(`${api.base}/runner/v1/leases`, { method: "POST", body: "{}" });
    expect(missing.status).toBe(401);
    api.stop();
  }, 30_000);

  it("refuses to start on a malformed runner setting", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [API_ENTRY], {
      stdio: "ignore",
      env: { PATH: process.env["PATH"] ?? "", HOST: "127.0.0.1", NITRO_HOST: "127.0.0.1", PORT: String(port), NITRO_PORT: String(port), FLEET_RUNNER_TRUSTED_PROXIES: "not-an-address" },
    });
    children.push(child);
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(1);
  }, 30_000);
});
