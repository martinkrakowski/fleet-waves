import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureFleetApiRuntime } from "../runtime";
import { bootstrapFleetApiFromEnv, startFleetApi } from "../../plugins/runtime";
import { configureTrustedTlsProxies } from "../runner/runner-limits";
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
});
