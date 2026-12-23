/**
 * The real CLI client over loopback HTTP against the real middleware chain and the real runner job route files, with
 * the real lease store behind them. Nothing between the client's fetch and the store is replaced, so a header, a
 * scope or a middleware rule that would stop the client in production stops it here.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AttemptRecord, ShadowPendingEntry } from "@fleet/work-execution";
import { createApp, createRouter, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ShadowPullClient } from "../../../../cli/src/shadow-pull-client.js";
import setupGuard from "../../middleware/00.setup-guard.js";
import runnerGuard from "../../middleware/01.runner-guard.js";
import security from "../../middleware/security.js";
import statusRoute from "../../routes/v1/runner-jobs/[jobId].get.js";
import cancelRoute from "../../routes/v1/runner-jobs/[jobId]/cancel.post.js";
import submitRoute from "../../routes/v1/runner-jobs/index.post.js";
import runnersRoute from "../../routes/v1/runners.get.js";
import { configureFleetApiRuntime } from "../runtime.js";
import { configureSessionExchange, getInteractiveSession, mintSessionToken, registerInteractiveSession } from "../session-exchange.js";
import { setActiveApiToken } from "../token.js";
import { configureRunnerCredentialPort } from "./runner-credentials.js";
import { configureRunnerJobRecords } from "./runner-job-binding.js";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV } from "./runner-operator-config.js";
import { configureRunnerRegistry } from "./runner-jobs.js";
import { OUTCOME_ARTIFACT_NAME, resetLeaseStore, type LeaseStore } from "./runner-leases.js";
import { getRunnerLivenessStore } from "./runner-liveness.js";

const REPOSITORY = "https://example.test/owner/repository.git";
const TARGET = { runnerId: "runner-1", hostScope: "scope-1" };
const SHARED = "S".repeat(43);
const newToken = (): string => randomBytes(32).toString("base64url");
const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const JOB_ID = "attempt-1.s1";
const JOB: ShadowPendingEntry = {
  kind: "shadow-pending", attemptId: "attempt-1", runId: "run-1", jobId: JOB_ID, leaseId: `${JOB_ID}.l1`, epoch: 1, runnerId: "runner-1",
  baseCommit: "a".repeat(40), sshSessionId: "session-1", at: "2026-12-22T10:00:00.000Z", repository: REPOSITORY, worktree: "/worktrees/a",
  briefRef: "/worktrees/a/.lane/brief.md", seat: { agent: "lane", model: "provider/model-1", variant: null }, timeoutSeconds: 600,
};
/** The attempt the job belongs to, as the API's own work records hold it. */
const ATTEMPT = {
  id: "attempt-1", workOrderId: "wo-1", worktreePath: "/worktrees/a", baseCommit: "a".repeat(40), state: "running", dispatchRevision: 1, sessionId: "session-1",
  briefPackagePath: "/worktrees/a/.lane/brief.md", dispatchedTimeLimitSeconds: 600,
  runner: { kind: "opencode", remotePort: 4166, host: "box", hostName: "host-1", agent: "lane", model: "provider/model-1", variant: null },
} as unknown as AttemptRecord;
const REFUSAL = { outcome: "refused", sessionId: null, reason: "shadow-mode-not-launched" };

describe("the CLI client against the API over HTTP", () => {
  let dir = "";
  let url = "";
  let server: Server;
  let store: LeaseStore;
  let operateToken = "";
  let readToken = "";

  beforeEach(async () => {
    configureRunnerJobRecords({ find: async (id) => (id === ATTEMPT.id ? { attempt: ATTEMPT, repository: REPOSITORY } : null) });
    dir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-v2-client-http-")));
    store = resetLeaseStore();
    configureSessionExchange();
    configureFleetApiRuntime({});
    setActiveApiToken(SHARED);
    [operateToken, readToken] = [newToken(), newToken()];
    const clients = join(dir, "clients");
    writeFileSync(clients, `jobs operate ${digestOf(operateToken)}\nstatus read ${digestOf(readToken)}\n`, { mode: 0o600 });
    expect(configureRunnerFromEnv({ [RUNNER_CLIENT_DIGEST_FILE_ENV]: clients })).toEqual({ ok: true });
    configureRunnerRegistry({ resolveRunnerTarget: (repository) => (repository === REPOSITORY ? TARGET : null) });
    const app = createApp();
    for (const middleware of [setupGuard, runnerGuard, security]) app.use(middleware);
    const router = createRouter();
    router.get("/v1/runners", runnersRoute);
    router.get("/v1/runner-jobs/:jobId", statusRoute);
    router.post("/v1/runner-jobs", submitRoute);
    router.post("/v1/runner-jobs/:jobId/cancel", cancelRoute);
    app.use(router);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    configureRunnerRegistry(null);
    configureRunnerFromEnv({});
    configureRunnerJobRecords(null);
    configureSessionExchange();
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    resetLeaseStore();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A web session's token holding the operate scope. */
  function sessionToken(): string {
    const registered = registerInteractiveSession({ actor: "operator", scopes: ["operate"] });
    const session = registered === null ? null : getInteractiveSession(registered.sessionId);
    const minted = session === null ? null : mintSessionToken(session, ["operate"]);
    if (minted === null) throw new Error("no session token");
    return minted.token;
  }
  function client(operate = operateToken, read = readToken): ShadowPullClient {
    const file = (name: string, token: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `${token}\n`, { mode: 0o600 });
      return path;
    };
    return new ShadowPullClient({
      baseUrl: url,
      operateTokenFile: file("operate", operate),
      readTokenFile: file("read", read),
      registryPath: join(dir, "unused"),
      hasUnfinishedJob: async () => false,
    });
  }
  /** The host agent's part: post the job's outcome under the lease it was granted. */
  function finish(frames: ReturnType<LeaseStore["take"]>): void {
    const grant = frames?.find((frame) => frame.type === "lease.grant");
    if (grant?.type !== "lease.grant") throw new Error("no lease was granted");
    const { jobId, leaseId, epoch, jobToken } = grant;
    const chunk = { type: "artifact", name: OUTCOME_ARTIFACT_NAME, offset: 0, final: true, data: Buffer.from(JSON.stringify({ ok: true, result: REFUSAL })) } as const;
    expect(store.applyBatch(jobId, jobToken, [{ kind: "chunk", frame: { jobId, leaseId, epoch }, chunk }])).toBe("ok");
  }

  it("a submitted job is granted, answered and read back", async () => {
    const api = client();
    await expect(api.submit(JOB)).resolves.toEqual({ outcome: "submitted", jobId: JOB_ID });
    await expect(api.status(JOB_ID)).resolves.toMatchObject({ ok: true, state: "pending" });
    finish(store.take(TARGET, ["lane.dispatch"]));
    await expect(api.status(JOB_ID)).resolves.toEqual({ ok: true, state: "refused", outcome: "refused", reason: "shadow-mode-not-launched" });
  });

  it("a cancel reaches the store: a queued job is never granted, and a finished one is not live", async () => {
    const api = client();
    await api.submit(JOB);
    await expect(api.cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: "cancelled" });
    expect(store.take(TARGET, ["lane.dispatch"])).toBeNull();
    await expect(api.cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: "not-live" });
  });

  it("a cancel of a leased job queues the cancel frame for its runner", async () => {
    const api = client();
    await api.submit(JOB);
    store.take(TARGET, ["lane.dispatch"]);
    await expect(api.cancel(JOB_ID)).resolves.toEqual({ ok: true, outcome: "cancelled" });
    expect(store.take(TARGET, ["lane.dispatch"])).toMatchObject([{ type: "cancel", jobId: JOB_ID }]);
  });

  it("a job of no known attempt is refused and nothing is queued", async () => {
    await expect(client().submit({ ...JOB, attemptId: "attempt-2", jobId: "attempt-2.s1" })).resolves.toEqual({ outcome: "refused", reason: "not-admitted" });
    await expect(client().submit({ ...JOB, worktree: "/worktrees/b", briefRef: "/worktrees/b/.lane/brief.md" })).resolves.toMatchObject({ outcome: "refused" });
    expect(store.take(TARGET)).toBeNull();
  });

  it("lists the runners with the read token", async () => {
    getRunnerLivenessStore().record("runner-1");
    await expect(client().runners()).resolves.toEqual({ ok: true, runners: [] });
    configureRunnerCredentialPort({ authenticate: () => ({ ok: false, reason: "unknown" }), runnerIds: () => new Set(["runner-1"]) });
    await expect(client().runners()).resolves.toMatchObject({ ok: true, runners: [{ runnerId: "runner-1" }] });
  });

  it("each scope is needed for its own calls", async () => {
    const swapped = client(readToken, operateToken);
    await expect(swapped.submit(JOB)).resolves.toEqual({ outcome: "refused", reason: "unavailable" });
    await expect(swapped.cancel(JOB_ID)).resolves.toEqual({ ok: false, reason: "request-failed" });
    await expect(swapped.status(JOB_ID)).resolves.toEqual({ ok: false, reason: "request-failed" });
    await expect(client("U".repeat(43), "U".repeat(43)).status(JOB_ID)).resolves.toEqual({ ok: false, reason: "unauthorized" });
    expect(store.take(TARGET)).toBeNull();
  });

  it("an unconfigured API answers 501 to all three calls, whatever the token, and queues nothing", async () => {
    const tokens = [operateToken, sessionToken(), SHARED, "U".repeat(43)];
    configureFleetApiRuntime(null);
    const requests: ReadonlyArray<readonly [string, string]> = [
      ["POST", "/v1/runner-jobs"],
      ["GET", `/v1/runner-jobs/${JOB_ID}`],
      ["POST", `/v1/runner-jobs/${JOB_ID}/cancel`],
    ];
    const { attemptId, jobId, leaseId, epoch, repository, worktree, timeoutSeconds, baseCommit } = JOB;
    const body = JSON.stringify({ attemptId, jobId, leaseId, epoch, repository, worktree, timeoutSeconds, baseCommit, briefRef: ".lane/brief.md", seat: { model: "provider/model-1" } });
    for (const [method, path] of requests) {
      for (const token of [...tokens, null]) {
        const response = await fetch(`${url}${path}`, {
          method,
          headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
          ...(method === "POST" ? { body } : {}),
        });
        expect(response.status, `${method} ${path}`).toBe(501);
        expect(await response.json()).toEqual({ error: "Not Implemented" });
      }
    }
    await expect(client(tokens[0]).submit(JOB)).resolves.toEqual({ outcome: "unknown", reason: "submit-unconfirmed" });
    expect(store.take(TARGET)).toBeNull();
  });
});
