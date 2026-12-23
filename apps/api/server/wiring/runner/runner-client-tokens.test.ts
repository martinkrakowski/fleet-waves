/**
 * Runner client tokens through the real middleware chain, the real runner job route files and the real CLI client,
 * configured through configureRunnerFromEnv. A last handler answers "reached" for every other path, so a token that
 * gets past the security middleware is always visible.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AttemptRecord } from "@fleet/work-execution";
import { createApp, createRouter, eventHandler, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShadowPullClient } from "../../../../cli/src/shadow-pull-client.js";
import runnerGuard from "../../middleware/01.runner-guard.js";
import security from "../../middleware/security.js";
import { startFleetApi } from "../../plugins/runtime.js";
import statusRoute from "../../routes/v1/runner-jobs/[jobId].get.js";
import cancelRoute from "../../routes/v1/runner-jobs/[jobId]/cancel.post.js";
import submitRoute from "../../routes/v1/runner-jobs/index.post.js";
import runnersRoute from "../../routes/v1/runners.get.js";
import routeSnapshot from "../__tests__/route-snapshot.json" with { type: "json" };
import { presentedToken } from "../presented-token.js";
import { configureFleetApiRuntime, isFleetApiRuntimeConfigured } from "../runtime.js";
import { setServiceCredential } from "../service-caller.js";
import { configureSessionExchange, getInteractiveSession, mintSessionToken, registerInteractiveSession } from "../session-exchange.js";
import { getActiveApiToken, setActiveApiToken } from "../token.js";
import { configureRunnerJobRecords } from "./runner-job-binding.js";
import { configureRunnerRegistry } from "./runner-jobs.js";
import { resetLeaseStore } from "./runner-leases.js";
import { resetRunnerAuthRateLimiter } from "./runner-limits.js";
import { getRunnerCredentialPort } from "./runner-credentials.js";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV, RUNNER_DIGEST_FILE_ENV } from "./runner-operator-config.js";

const newToken = (): string => randomBytes(32).toString("base64url");
const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const REPOSITORY = "https://example.test/owner/repository.git";
const TARGET = { runnerId: "runner-1", hostScope: "scope-1" };
const REFUSED_FILE = { ok: false, reason: `invalid ${RUNNER_CLIENT_DIGEST_FILE_ENV}` };

describe("runner client tokens", () => {
  let dir = "";
  let file = "";
  let server: Server;
  let url = "";
  let bearer = "";
  let operate = "";
  let read = "";

  const put = (content: string, name = "clients", mode = 0o600): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  };
  const bothLines = (): string => `# lasting tokens\njobs operate ${digestOf(operate)}\nstatus read ${digestOf(read)}\n`;
  const configure = (path: string, more: Record<string, string> = {}) =>
    configureRunnerFromEnv({ [RUNNER_CLIENT_DIGEST_FILE_ENV]: path, ...more });

  const call = async (token: string, method: string, path: string, body: unknown = {}): Promise<{ status: number; text: string }> => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    for (const secret of [token, digestOf(token), dir]) expect(text).not.toContain(secret);
    return { status: response.status, text };
  };
  const statusWith = async (token: string, path: string, body: unknown): Promise<number> => (await call(token, "POST", path, body)).status;
  const statusOf = async (token: string, method: string, path: string): Promise<number> => (await call(token, method, path)).status;

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "runner-clients-")));
    [bearer, operate, read] = [newToken(), newToken(), newToken()];
    file = put(bothLines());
    resetLeaseStore();
    resetRunnerAuthRateLimiter();
    configureSessionExchange();
    configureFleetApiRuntime({});
    setActiveApiToken(bearer);
    configureRunnerRegistry({ resolveRunnerTarget: (repository) => (repository === REPOSITORY ? TARGET : null) });
    expect(configure(file)).toEqual({ ok: true });

    const app = createApp();
    app.use(runnerGuard);
    app.use(security);
    const router = createRouter();
    router.get("/v1/runners", runnersRoute);
    router.get("/v1/runner-jobs/:jobId", statusRoute);
    router.post("/v1/runner-jobs", submitRoute);
    router.post("/v1/runner-jobs/:jobId/cancel", cancelRoute);
    app.use(router);
    app.use(eventHandler((event) => ({ reached: event.path, ...presentedToken(event) })));
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    configureRunnerFromEnv({});
    configureRunnerJobRecords(null);
    configureRunnerRegistry(null);
    configureSessionExchange();
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    setServiceCredential(null);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the CLI client submits, reads and cancels a job with the two tokens and never needs the shared bearer", async () => {
    const client = new ShadowPullClient({
      baseUrl: url,
      operateTokenFile: put(`${operate}\n`, "operate"),
      readTokenFile: put(`${read}\n`, "read"),
      registryPath: join(dir, "unused"),
      hasUnfinishedJob: async () => false,
    });
    const attempt = {
      id: "attempt-1", worktreePath: "/worktrees/a", baseCommit: "a".repeat(40), state: "running", dispatchRevision: 1, sessionId: "session-1",
      briefPackagePath: "/worktrees/a/.lane/brief.md", dispatchedTimeLimitSeconds: 600, runner: { hostName: "host-1", agent: "lane", model: "provider/model-1", variant: null },
    } as unknown as AttemptRecord;
    configureRunnerJobRecords({ find: async () => ({ attempt, repository: REPOSITORY }) });
    const submitted = await client.submit({
      kind: "shadow-pending", attemptId: "attempt-1", runId: "run-1", jobId: "attempt-1.s1", leaseId: "attempt-1.s1.l1", epoch: 1,
      runnerId: "runner-1", baseCommit: "a".repeat(40), sshSessionId: "session-1", at: "2026-12-22T10:00:00.000Z", repository: REPOSITORY,
      worktree: "/worktrees/a", briefRef: "/worktrees/a/.lane/brief.md", seat: { agent: "lane", model: "provider/model-1", variant: null }, timeoutSeconds: 600,
    });
    expect(submitted).toEqual({ outcome: "submitted", jobId: "attempt-1.s1" });
    expect(await client.status("attempt-1.s1")).toMatchObject({ ok: true, state: "pending" });
    expect(await client.runners()).toEqual({ ok: true, runners: [] });
    expect(await client.cancel("attempt-1.s1")).toEqual({ ok: true, outcome: "cancelled" });
    // The body is closed: a field the job does not have is refused, `nowIso` like any other.
    const body = {
      attemptId: "attempt-1", jobId: "attempt-1.s2", leaseId: "attempt-1.s2.l1", epoch: 1, baseCommit: "a".repeat(40), repository: REPOSITORY,
      worktree: "/worktrees/a", briefRef: ".lane/brief.md", seat: { agent: "lane", model: "provider/model-1" }, timeoutSeconds: 600,
    };
    for (const more of [{ nowIso: "2026-12-22T10:00:00.000Z" }, { other: 1 }]) {
      expect(await statusWith(operate, "/v1/runner-jobs", { ...body, ...more })).toBe(400);
    }
    expect(await statusWith(operate, "/v1/runner-jobs", body)).toBe(202);
  });

  it("each token reaches exactly its own runner routes and no other route of the API", async () => {
    const reached: Record<string, string[]> = { operate: [], read: [] };
    for (const { method, path } of routeSnapshot) {
      const target = path.replace(/\[[^\]]+\]/g, "x");
      for (const [name, token] of [["operate", operate], ["read", read]] as const) {
        const status = await statusOf(token, method, target);
        if (status !== 403) reached[name]?.push(`${method} ${path} ${status}`);
      }
    }
    expect(reached).toEqual({
      operate: ["POST /v1/runner-jobs 400", "POST /v1/runner-jobs/[jobId]/cancel 404"],
      read: ["GET /v1/runner-jobs/[jobId] 404", "GET /v1/runners 200"],
    });
    for (const path of ["/sessions/exchange", "/v1/not-a-route", "/v1"]) expect([401, 403]).toContain(await statusOf(operate, "POST", path));
    expect(await statusOf(operate, "POST", "/elsewhere")).toBe(401);
    expect(await statusOf(read, "HEAD", "/v1/runners")).toBe(403);
  });

  it("a token named like the shared bearer gets its own scope only", async () => {
    put(`shared-bearer read ${digestOf(read)}\n`);
    expect(await statusOf(read, "GET", "/v1/runners")).toBe(200);
    expect(await statusOf(read, "GET", "/v1/questions")).toBe(403);
    expect(await statusOf(read, "POST", "/v1/runner-jobs")).toBe(403);
  });

  /** A web session's token holding the operate scope. */
  const sessionOperate = (): string => {
    const registered = registerInteractiveSession({ actor: "operator", scopes: ["operate"] });
    const session = registered === null ? null : getInteractiveSession(registered.sessionId);
    const minted = session === null ? null : mintSessionToken(session, ["operate"]);
    if (minted === null) throw new Error("no session token");
    return minted.token;
  };
  /** A submit body the route admits, with its attempt on record, so that only the credential can refuse it. */
  const admissible = () => {
    const attempt = {
      id: "attempt-1", worktreePath: "/worktrees/a", baseCommit: "a".repeat(40), state: "running", dispatchRevision: 1, sessionId: "session-1",
      briefPackagePath: "/worktrees/a/.lane/brief.md", dispatchedTimeLimitSeconds: 600, runner: { hostName: "host-1", agent: "lane", model: "provider/model-1", variant: null },
    } as unknown as AttemptRecord;
    configureRunnerJobRecords({ find: async () => ({ attempt, repository: REPOSITORY }) });
    return {
      attemptId: "attempt-1", jobId: "attempt-1.s1", leaseId: "attempt-1.s1.l1", epoch: 1, baseCommit: "a".repeat(40), repository: REPOSITORY,
      worktree: "/worktrees/a", briefRef: ".lane/brief.md", seat: { agent: "lane", model: "provider/model-1" }, timeoutSeconds: 600,
    };
  };

  it("refuses a submit from a session token with the operate scope", async () => {
    const store = resetLeaseStore();
    const body = admissible();
    const session = sessionOperate();
    expect(await statusWith(session, "/v1/runner-jobs", body)).toBe(403);
    // Refused before the body is read: a body the route cannot use is a 403 too, not a 400.
    expect(await statusWith(session, "/v1/runner-jobs", { other: 1 })).toBe(403);
    expect(store.take(TARGET)).toBeNull();
    expect(await statusWith(operate, "/v1/runner-jobs", body)).toBe(202);
  });

  it("refuses a cancel from a session token and leaves the job queued", async () => {
    const store = resetLeaseStore();
    expect(await statusWith(operate, "/v1/runner-jobs", admissible())).toBe(202);
    const session = sessionOperate();
    expect(await statusWith(session, "/v1/runner-jobs/attempt-1.s1/cancel", {})).toBe(403);
    // Refused before the job id is looked up: an unknown job is a 403 too, not a 404.
    expect(await statusWith(session, "/v1/runner-jobs/x/cancel", {})).toBe(403);
    expect(store.take(TARGET, ["lane.dispatch"])).toMatchObject([{ type: "lease.grant", jobId: "attempt-1.s1" }, { type: "job" }]);
  });

  it("refuses both writes for a read client token", async () => {
    const store = resetLeaseStore();
    const body = admissible();
    expect(await statusWith(read, "/v1/runner-jobs", body)).toBe(403);
    expect(store.take(TARGET)).toBeNull();
    expect(await statusWith(operate, "/v1/runner-jobs", body)).toBe(202);
    expect(await statusWith(read, "/v1/runner-jobs/attempt-1.s1/cancel", {})).toBe(403);
    expect(store.take(TARGET, ["lane.dispatch"])).toMatchObject([{ type: "lease.grant", jobId: "attempt-1.s1" }, { type: "job" }]);
  });

  it("two tokens per name are valid during a rotation, and a removed line is refused without a restart", async () => {
    const next = newToken();
    put(`${bothLines()}status read ${digestOf(next)}\n`);
    expect([await statusOf(read, "GET", "/v1/runners"), await statusOf(next, "GET", "/v1/runners")]).toEqual([200, 200]);
    put(`status read ${digestOf(next)}\n`);
    expect([await statusOf(read, "GET", "/v1/runners"), await statusOf(next, "GET", "/v1/runners")]).toEqual([401, 200]);
  });

  it("an unknown token and every fault of the file after the start are a 401", async () => {
    expect(await statusOf(newToken(), "GET", "/v1/runners")).toBe(401);
    const faults: ReadonlyArray<() => void> = [
      () => chmodSync(file, 0o640),
      () => put(`${bothLines()}not a record\n`),
      () => put(`${bothLines()}third orchestrate ${digestOf(newToken())}\n`),
      () => put(`${bothLines()}status operate ${digestOf(newToken())}\n`),
      () => rmSync(file),
      () => {
        rmSync(file);
        symlinkSync(put(bothLines(), "elsewhere"), file);
      },
    ];
    for (const [index, fault] of faults.entries()) {
      put(bothLines());
      expect(await statusOf(read, "GET", "/v1/runners"), String(index)).toBe(200);
      fault();
      expect(await statusOf(read, "GET", "/v1/runners"), String(index)).toBe(401);
    }
    expect(await statusOf(bearer, "GET", "/v1/runners")).toBe(200);
  });

  it("the runner credential class and this class stay apart", async () => {
    const digests = put(`runner-1 scope-1 ${digestOf(read)}\n`, "digests");
    expect(configure(file, { FLEET_RUNNER_DIGEST_FILE: digests })).toEqual({ ok: true });
    expect(await statusOf(read, "GET", "/v1/runners")).toBe(401);
    expect(await statusOf(operate, "POST", "/runner/v1/leases")).toBe(401);
    expect(await statusOf(operate, "POST", "/v1/runner-jobs")).toBe(400);
    put(`runner-2 scope-1 ${digestOf(newToken())}\n`, "digests");
    expect(await statusOf(read, "GET", "/v1/runners")).toBe(200);
    chmodSync(digests, 0o644);
    expect(await statusOf(read, "GET", "/v1/runners")).toBe(401);
  });

  it("a client token and the service credential stay apart, whatever the file lists", async () => {
    const service = newToken();
    setServiceCredential(service);
    put(`${bothLines()}service operate ${digestOf(service)}\n`);
    const caller = { "x-fleet-actor": "ada", "x-fleet-scopes": "read" };
    const ask = async (token: string, method: string, path: string, headers: Record<string, string>): Promise<number> => {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
      return response.status;
    };
    // The credential acts for a named caller only, who can read; its line in the file gives it nothing.
    expect(await ask(service, "GET", "/v1/runners", {})).toBe(401);
    expect(await ask(service, "POST", "/v1/runner-jobs", {})).toBe(401);
    expect(await ask(service, "GET", "/v1/runners", caller)).toBe(200);
    expect(await ask(service, "GET", "/v1/runner-jobs/x", caller)).toBe(404);
    expect(await ask(service, "POST", "/v1/runner-jobs", caller)).toBe(403);
    expect(await ask(service, "POST", "/v1/runner-jobs/x/cancel", caller)).toBe(403);
    // A client token works as before beside a service, and cannot name a caller.
    expect(await ask(read, "GET", "/v1/runners", {})).toBe(200);
    expect(await ask(operate, "POST", "/v1/runner-jobs", {})).toBe(400);
    const named: ReadonlyArray<Record<string, string>> = [caller, { "x-fleet-actor": "ada" }, { "x-fleet-scopes": "read" }];
    for (const headers of named) {
      expect(await ask(read, "GET", "/v1/runners", headers)).toBe(401);
      expect(await ask(operate, "POST", "/v1/runner-jobs", headers)).toBe(401);
    }
  });

  it("the start is refused for an unusable file, naming the setting only", () => {
    const line = `jobs operate ${digestOf(operate)}\n`;
    const bad = [
      "relative", `${file} `, join(dir, "missing"),
      put(line, "loose", 0o644),
      put(`${line}jobs operate ${digestOf(read)}\njobs operate ${digestOf(bearer)}\n`, "three"),
      put(`jobs operate ${digestOf(operate)}\njobs read ${digestOf(read)}\n`, "two-scopes"),
      put(`jobs orchestrate ${digestOf(operate)}\n`, "other-scope"),
      put(`jobs operate ${operate}\n`, "plain-token"),
    ];
    for (const path of bad) expect(configure(path), path).toEqual(REFUSED_FILE);
    expect(configure("")).toEqual({ ok: true });
  });

  it.each([
    ["the client file only", true, false, RUNNER_CLIENT_DIGEST_FILE_ENV],
    ["the runner file only", false, true, RUNNER_DIGEST_FILE_ENV],
    ["both files", true, true, RUNNER_DIGEST_FILE_ENV],
  ] as const)("the start is refused when the shared bearer is listed in %s", (_name, inClients, inRunners, setting) => {
    const env = { HOST: "127.0.0.1", FLEET_STATE_DIR: join(dir, "state"), FLEET_API_TOKEN_FILE: put(`${bearer}\n`, "bearer"), FLEET_INSTALLATION_FILE: "" };
    const start = (clients: string, runners: string) =>
      startFleetApi({ ...env, [RUNNER_CLIENT_DIGEST_FILE_ENV]: clients, [RUNNER_DIGEST_FILE_ENV]: runners } as NodeJS.ProcessEnv);
    const runners = `runner-1 scope-1 ${digestOf(newToken())}\n`;
    expect(start(file, put(runners, "runners"))).toEqual({ ok: true });
    expect(isFleetApiRuntimeConfigured()).toBe(true);
    const clientsFile = put(`${bothLines()}${inClients ? `third operate ${digestOf(bearer)}\n` : ""}`, "clients-listed");
    const runnersFile = put(`${runners}${inRunners ? `runner-2 scope-1 ${digestOf(bearer)}\n` : ""}`, "runners-listed");
    const refusal = { ok: false, reason: `invalid ${setting}` };
    expect(start(clientsFile, runnersFile)).toEqual(refusal);
    expect([isFleetApiRuntimeConfigured(), getActiveApiToken(), getRunnerCredentialPort()]).toEqual([false, null, null]);
    // One file is refused without the other being configured.
    if (inClients !== inRunners) expect(start(inClients ? clientsFile : "", inRunners ? runnersFile : "")).toEqual(refusal);
  });
});
