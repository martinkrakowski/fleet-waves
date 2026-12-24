import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createRouter, eventHandler, toNodeListener, type EventHandler } from "h3";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadInstallation } from "@fleet/installation";
import securityMiddleware from "../server/middleware/security.js";
import { FROZEN_SCOPES } from "../server/wiring/route-scopes.js";
import { bootstrapFleetApiFromEnv } from "../server/plugins/runtime.js";
import { configurePresentedTokenResolver } from "../server/wiring/presented-token.js";
import { setServiceCredential } from "../server/wiring/service-caller.js";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV } from "../server/wiring/runner/runner-operator-config.js";
import { configureFleetApiRuntime } from "../server/wiring/runtime.js";
import { resetWebLogin } from "../server/wiring/web-login.js";
import { setActiveApiToken } from "../server/wiring/token.js";

const VALID_TOKEN = "a".repeat(32);

describe("GET /v1/settings", () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;
  let handler: EventHandler;

  beforeAll(async () => {
    handler = (await import("../server/routes/v1/settings.get.js")).default;
  });

  function reset(): void {
    configureRunnerFromEnv({});
    configurePresentedTokenResolver(null);
    setServiceCredential(null);
    configureFleetApiRuntime(null);
    setActiveApiToken(null);
    resetWebLogin();
  }

  beforeEach(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-api-settings-")));
    reset();
    const app = createApp();
    app.use(securityMiddleware);
    const router = createRouter();
    router.get("/v1/settings", eventHandler((event) => handler(event)));
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    reset();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** An installation file whose secrets are built at run time, and the values they must never show. */
  function writeInstallation(): { file: string; tokenFile: string; secrets: readonly string[] } {
    const salt = randomBytes(32).toString("hex");
    const ownerKey = randomBytes(32).toString("base64");
    const credential = randomBytes(32).toString("base64url");
    const tokenFile = join(tempDir, "waves.token");
    writeFileSync(tokenFile, `${credential}\n`, { mode: 0o600 });
    const file = join(tempDir, "fleet.json");
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        forge: { mode: "none" },
        hosts: {
          here: { transport: "local", worktreeRoot: "/srv/fleet/worktrees", roles: ["orchestrator", "lane-runner"], runner: { kind: "opencode", port: 46000 } },
          there: { transport: "ssh", sshAlias: "lane.example", worktreeRoot: "/srv/fleet/remote", roles: ["verifier"] },
        },
        owner: { publicKey: ownerKey },
        waves: { baseUrl: "https://waves.example", tokenFile },
        policy: { telemetry: { enabled: false, salt } },
      }),
      { mode: 0o600 },
    );
    return { file, tokenFile, secrets: [salt, ownerKey, credential] };
  }

  function loadFrom(file: string) {
    const loadResult = loadInstallation({ env: { FLEET_INSTALLATION_FILE: file } });
    if (loadResult.status !== "loaded") {
      throw new Error("fixture installation did not load");
    }
    return loadResult;
  }

  function configureApi(loaded = true): void {
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({
      stateDir: tempDir,
      ...(loaded ? { loadResult: loadFrom(writeInstallation().file) } : {}),
    });
  }

  async function call(method = "GET", token: string | null = VALID_TOKEN): Promise<Response> {
    return fetch(`${baseUrl}/v1/settings`, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json",
      },
    });
  }

  it("answers not implemented without an installation", async () => {
    const res = await call("GET", null);
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });

  it("answers not implemented when the runtime has no load result", async () => {
    configureApi();
    expect((await call()).status).toBe(200);
    configureApi(false);
    const res = await call();
    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.code).toBe("NOT_IMPLEMENTED");
    expect(body.result).toBeNull();
  });

  it("requires the read scope", async () => {
    configureApi();
    expect((await call("GET", null)).status).toBe(401);
    expect((await call("GET", "b".repeat(32))).status).toBe(401);
    configurePresentedTokenResolver(() => ({ tokenId: "scoped", scopes: ["message", "operate"] }));
    expect((await call()).status).toBe(403);
    configurePresentedTokenResolver(() => ({ tokenId: "scoped", scopes: ["read"] }));
    expect((await call()).status).toBe(200);
  });

  it("refuses a runner client token that holds the read scope", async () => {
    configureApi();
    const read = randomBytes(32).toString("base64url");
    const file = join(tempDir, "clients");
    writeFileSync(file, `status read ${createHash("sha256").update(read).digest("hex")}\n`);
    chmodSync(file, 0o600);
    expect(configureRunnerFromEnv({ [RUNNER_CLIENT_DIGEST_FILE_ENV]: file })).toEqual({ ok: true });
    const res = await call("GET", read);
    // 403, not 401: the token authenticates and the route refuses it.
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("hosts");
  });

  it("refuses to change settings", async () => {
    configureApi();
    configurePresentedTokenResolver(() => ({ tokenId: "scoped", scopes: [...FROZEN_SCOPES] }));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await call(method);
      expect(res.status, method).toBe(403);
      expect(await res.json(), method).toEqual({ error: "Forbidden: unmapped route" });
    }
  });

  it("answers the summary of the installation the start-up loaded", async () => {
    const { file, tokenFile } = writeInstallation();
    const apiTokenFile = join(tempDir, "api.token");
    writeFileSync(apiTokenFile, `${VALID_TOKEN}\n`, { mode: 0o600 });
    expect(
      bootstrapFleetApiFromEnv({
        FLEET_STATE_DIR: tempDir,
        FLEET_API_TOKEN_FILE: apiTokenFile,
        FLEET_INSTALLATION_FILE: file,
      }),
    ).toBe(true);
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.code).toBe("OK");
    expect(body.result.status).toBe("loaded");
    expect(body.result.file).toBe(file);
    expect(body.result.credentials).toEqual([{ section: "waves.tokenFile", path: tokenFile }]);
  });

  it("shows credential file paths and no credential value", async () => {
    const { file, tokenFile, secrets } = writeInstallation();
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir, loadResult: loadFrom(file) });
    const res = await call();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(tokenFile);
    expect(JSON.parse(text).result.telemetrySaltSet).toBe(true);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
  });

  it("gives the operator token the ssh aliases and paths", async () => {
    const { file, tokenFile } = writeInstallation();
    setActiveApiToken(VALID_TOKEN);
    configureFleetApiRuntime({ stateDir: tempDir, loadResult: loadFrom(file) });
    const res = await call();
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.file).toBe(file);
    expect(result.credentials).toEqual([{ section: "waves.tokenFile", path: tokenFile }]);
    expect(result.hosts).toMatchObject([
      { name: "here", worktreeRoot: "/srv/fleet/worktrees" },
      { name: "there", sshAlias: "lane.example", worktreeRoot: "/srv/fleet/remote" },
    ]);
  });

  it("gives a service caller the summary without ssh aliases and paths", async () => {
    configureApi();
    const credential = randomBytes(32).toString("base64url");
    setServiceCredential(credential);
    const res = await fetch(`${baseUrl}/v1/settings`, {
      headers: {
        authorization: `Bearer ${credential}`,
        "x-fleet-actor": "someone",
        "x-fleet-scopes": "read",
      },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const { result } = JSON.parse(text);
    expect(result.status).toBe("loaded");
    expect(result.telemetrySaltSet).toBe(true);
    expect(result.hosts.map((host: { name: string }) => host.name)).toEqual(["here", "there"]);
    expect(result).not.toHaveProperty("file");
    expect(result).not.toHaveProperty("credentials");
    for (const host of result.hosts) {
      expect(host).not.toHaveProperty("sshAlias");
      expect(host).not.toHaveProperty("worktreeRoot");
    }
    expect(text).not.toContain(tempDir);
    expect(text).not.toContain("lane.example");
    expect(text).not.toContain("/srv/fleet");
  });
});
