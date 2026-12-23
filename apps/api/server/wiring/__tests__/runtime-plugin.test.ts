import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, defineEventHandler, toWebHandler } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureFleetApiRuntime } from "../runtime";
import { bootstrapFleetApiFromEnv, startFleetApi } from "../../plugins/runtime";
import { configureTrustedTlsProxies } from "../runner/runner-limits";
import { matchesServiceCredential, resolveServiceCaller, setServiceCredential } from "../service-caller";
import { getActiveApiToken, setActiveApiToken } from "../token";

describe("API runtime installation bootstrap", () => {
  let tempDir: string;
  let tokenFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-test-"));
    // A valid token is required since the API hardening; each case below then
    // exercises only the installation condition it names.
    tokenFile = join(tempDir, "api-token");
    writeFileSync(tokenFile, `${"t".repeat(40)}\n`);
    chmodSync(tokenFile, 0o600);
  });

  afterEach(() => {
    configureFleetApiRuntime(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns false and does not configure runtime when installation file is invalid", () => {
    const invalidFilePath = join(tempDir, "invalid-fleet.json");
    writeFileSync(
      invalidFilePath,
      JSON.stringify({
        schemaVersion: 1,
        UNKNOWN_SENTINEL_FIELD: "secret-value",
      }),
    );

    const configured = bootstrapFleetApiFromEnv({
      FLEET_STATE_DIR: tempDir,
      FLEET_API_TOKEN_FILE: tokenFile,
      FLEET_INSTALLATION_FILE: invalidFilePath,
    });

    expect(configured).toBe(false);
  });

  it("returns true and configures runtime when installation file is absent and state dir is set", () => {
    const absentFilePath = join(tempDir, "non-existent-fleet.json");

    const configured = bootstrapFleetApiFromEnv({
      FLEET_STATE_DIR: tempDir,
      FLEET_API_TOKEN_FILE: tokenFile,
      FLEET_INSTALLATION_FILE: absentFilePath,
    });

    expect(configured).toBe(true);
  });

  it("returns false when FLEET_STATE_DIR is unset", () => {
    const configured = bootstrapFleetApiFromEnv({});
    expect(configured).toBe(false);
  });

  it("returns true and configures runtime when installation file is valid and state dir is set", () => {
    const validFilePath = join(tempDir, "valid-fleet.json");
    writeFileSync(
      validFilePath,
      JSON.stringify({
        schemaVersion: 1,
        runner: {
          agent: "api-test-agent",
          model: "api-test-model",
        },
      }),
    );

    const configured = bootstrapFleetApiFromEnv({
      FLEET_STATE_DIR: tempDir,
      FLEET_API_TOKEN_FILE: tokenFile,
      FLEET_INSTALLATION_FILE: validFilePath,
    });

    expect(configured).toBe(true);
  });
});

describe("startFleetApi ordering", () => {
  let tempDir: string;
  let tokenFile: string;
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "fleet-api-start-"));
    tokenFile = join(tempDir, "api-token");
    writeFileSync(tokenFile, `${"t".repeat(40)}\n`);
    chmodSync(tokenFile, 0o600);
  });
  const ok = (stateDir: string, tokenPath: string) => ({
    FLEET_STATE_DIR: stateDir,
    FLEET_API_TOKEN_FILE: tokenPath,
    HOST: "127.0.0.1",
  });
  afterEach(() => {
    configureTrustedTlsProxies(null);
    setServiceCredential(null);
    setActiveApiToken(null);
    configureFleetApiRuntime(null);
    rmSync(tempDir, { recursive: true, force: true });
  });
  it("starts when both checks pass", () => {
    expect(startFleetApi(ok(tempDir, tokenFile))).toEqual({ ok: true });
    expect(getActiveApiToken()).not.toBeNull();
  });
  it("a listen-host refusal wins over a runner refusal", () => {
    const result = startFleetApi({ ...ok(tempDir, tokenFile), HOST: "0.0.0.0", FLEET_RUNNER_TRUSTED_PROXIES: "bad" });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toContain("listen host");
  });
  it("a runner refusal leaves the bootstrap unrun", () => {
    const result = startFleetApi({ ...ok(tempDir, tokenFile), FLEET_RUNNER_TRUSTED_PROXIES: "bad" });
    expect(result).toEqual({ ok: false, reason: "invalid FLEET_RUNNER_TRUSTED_PROXIES" });
    expect(getActiveApiToken()).toBeNull();
  });

  const SERVICE_TOKEN = "s".repeat(40);
  const withService = (name: string, content: string, mode = 0o600) => {
    const file = join(tempDir, name);
    writeFileSync(file, content);
    chmodSync(file, mode);
    return { ...ok(tempDir, tokenFile), FLEET_API_SERVICE_TOKEN_FILE: file };
  };
  it("reads the service credential, and has none without the setting", () => {
    expect(startFleetApi(withService("service", `${SERVICE_TOKEN}\n`))).toEqual({ ok: true });
    expect(matchesServiceCredential(SERVICE_TOKEN)).toBe(true);
    for (const setting of [{}, { FLEET_API_SERVICE_TOKEN_FILE: "" }]) {
      setServiceCredential(SERVICE_TOKEN);
      expect(startFleetApi({ ...ok(tempDir, tokenFile), ...setting })).toEqual({ ok: true });
      expect(matchesServiceCredential(SERVICE_TOKEN)).toBe(false);
      expect(getActiveApiToken()).not.toBeNull();
    }
  });
  it("has service answers off unless the setting is exactly 1", async () => {
    const account = `acc_${"0123456789abcdef".repeat(2)}`;
    const app = createApp();
    app.use(defineEventHandler((event) => ({ caller: resolveServiceCaller(event) })));
    const handle = toWebHandler(app);
    const caller = async () => {
      const headers = {
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-fleet-actor": account,
        "x-fleet-scopes": "message",
      };
      return ((await (await handle(new Request("http://localhost/", { headers }))).json()) as { caller: unknown }).caller;
    };
    const service = withService("service", SERVICE_TOKEN);
    expect(startFleetApi({ ...service, FLEET_API_SERVICE_ANSWERS: "1" })).toEqual({ ok: true });
    expect(await caller()).toMatchObject({ answerActor: account, scopes: ["message"] });
    for (const setting of [undefined, "", "0", "true", "1 "]) {
      expect(startFleetApi({ ...service, FLEET_API_SERVICE_ANSWERS: setting })).toEqual({ ok: true });
      expect(await caller(), String(setting)).toBeNull();
    }
    expect(startFleetApi({ ...ok(tempDir, tokenFile), FLEET_API_SERVICE_ANSWERS: "1" })).toEqual({ ok: true });
    expect(await caller()).toBeNull();
  });
  it("does not start with a faulty service credential, and says neither path nor value", () => {
    const shared = `${"t".repeat(40)}\n`;
    symlinkSync(join(tempDir, "service-ok"), join(tempDir, "service-link"));
    const cases = {
      missing: { ...ok(tempDir, tokenFile), FLEET_API_SERVICE_TOKEN_FILE: join(tempDir, "nothing") },
      blank: { ...ok(tempDir, tokenFile), FLEET_API_SERVICE_TOKEN_FILE: " " },
      "readable by others": withService("service-mode", SERVICE_TOKEN, 0o640),
      "too short": withService("service-short", "s".repeat(31)),
      "wrong characters": withService("service-characters", `${SERVICE_TOKEN}!`),
      "the shared bearer": withService("service-shared", shared),
      link: { ...withService("service-ok", SERVICE_TOKEN), FLEET_API_SERVICE_TOKEN_FILE: join(tempDir, "service-link") },
    };
    for (const [name, env] of Object.entries(cases)) {
      expect(startFleetApi(env), name).toEqual({ ok: false, reason: "invalid FLEET_API_SERVICE_TOKEN_FILE" });
      expect(getActiveApiToken(), name).toBeNull();
      expect(matchesServiceCredential(SERVICE_TOKEN), name).toBe(false);
    }
  });
});
