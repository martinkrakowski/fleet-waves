/**
 * Scaffold tests for @fleet/cloud-runtime (FC2D). Cost bound: one small
 * package.json read and one module namespace enumeration; the manifest is read
 * once through snapshotPlainData, O(own keys) bounded by package.json size and
 * DEFAULT_PLAIN_DATA_LIMITS, and the module check is one enumeration of the
 * exports.
 */
import { readFileSync } from "node:fs";
import { isProxy } from "node:util/types";
import { fileURLToPath } from "node:url";

import { snapshotPlainData } from "@fleet/shared";
import { InMemoryInstallationTokenBroker } from "../application/ports/out/__tests__/in-memory-installation-token-broker.js";
import { InMemoryKmsSigner } from "../application/ports/out/__tests__/in-memory-kms-signer.js";
import { describe, expect, it } from "vitest";

const manifestPath = fileURLToPath(new URL("../../package.json", import.meta.url));

const PROTOTYPE_POLLUTING_KEYS = ["__proto__", "constructor", "prototype"];

function readManifest(): Record<string, unknown> {
  const snapshot = snapshotPlainData(JSON.parse(readFileSync(manifestPath, "utf8")), isProxy);
  if (!snapshot.ok) {
    throw new Error(`package.json refused: ${snapshot.reason} at ${snapshot.path ?? "<root>"}`);
  }
  const value = snapshot.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("package.json is not a plain object");
  }
  return value as Record<string, unknown>;
}

describe("@fleet/cloud-runtime scaffold", () => {
  it("package.json declares name @fleet/cloud-runtime, private true, license UNLICENSED and exactly @fleet/shared and @fleet/work-execution among @fleet/* dependencies", () => {
    const manifest = readManifest();
    expect(manifest.name).toBe("@fleet/cloud-runtime");
    expect(manifest.private).toBe(true);
    expect(manifest.license).toBe("UNLICENSED");
    const dependencies = manifest.dependencies;
    if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) {
      throw new Error("package.json dependencies is not a plain object");
    }
    const fleetNames = Object.keys(dependencies)
      .filter((name) => name.startsWith("@fleet/"))
      .sort();
    expect(fleetNames).toEqual(["@fleet/shared", "@fleet/work-execution"]);
  });

  it("exports both ports and validators from @fleet/cloud-runtime package root", async () => {
    // The package root resolves to the built dist entrypoint; the specifier
    // is held in a variable so the package's own tsc build, which precedes
    // the first dist on a cold tree, does not statically self-resolve.
    const root = "@fleet/cloud-runtime";
    const mod = (await import(root)) as typeof import("../index.js");
    expect(mod.MAX_INSTALLATION_TOKEN_TTL_SECONDS).toBe(3600);
    expect(mod.FORGE_CREDENTIAL_PERMISSIONS).toEqual(["read", "push", "status", "merge"]);
    expect(mod.MAX_SIGN_PAYLOAD_BYTES).toBe(65_536);
    expect(typeof mod.validateBrokerRequest).toBe("function");
    expect(typeof mod.validateSignInputs).toBe("function");
    expect(typeof mod.isInstallationTokenExpired).toBe("function");
    // The two port types are usable in type position against the fakes, so
    // the package root grants the ports themselves, not only helpers.
    const broker: import("../index.js").InstallationTokenBrokerPort = new InMemoryInstallationTokenBroker();
    const signer: import("../index.js").KmsSignerPort = new InMemoryKmsSigner();
    expect(typeof broker.issue).toBe("function");
    expect(typeof signer.sign).toBe("function");
    expect(mod.isInstallationTokenExpired("2026-11-28T00:00:00.000Z", "2026-11-28T00:00:00.000Z")).toBe(true);
  });

  it("package.json has no own prototype-polluting key at the top level or in dependencies", () => {
    const manifest = readManifest();
    const dependencies = manifest.dependencies as Record<string, unknown>;
    for (const key of PROTOTYPE_POLLUTING_KEYS) {
      expect(Object.hasOwn(manifest, key)).toBe(false);
      expect(Object.hasOwn(dependencies, key)).toBe(false);
    }
  });

  it("snapshotPlainData refuses a Proxy and an accessor, the hostile shapes the manifest read relies on it to refuse", () => {
    const hostile = new Proxy({}, {});
    expect(snapshotPlainData(hostile, isProxy).ok).toBe(false);
    const withGetter = Object.defineProperty({}, "name", { enumerable: true, get: () => "x" });
    expect(snapshotPlainData(withGetter, isProxy).ok).toBe(false);
  });

  it("the built entrypoint exports the port constants and validators at runtime", async () => {
    const mod = await import("../index.js");
    expect(Object.keys(mod).sort()).toEqual(
      [
        "FORGE_CREDENTIAL_PERMISSIONS",
        "MAX_INSTALLATION_TOKEN_TTL_SECONDS",
        "MAX_ISO_INSTANT_MS",
        "MAX_SIGN_PAYLOAD_BYTES",
        "isInstallationTokenExpired",
        "validateBrokerRequest",
        "validateSignInputs",
      ].sort(),
    );
  });

  it("the domain barrel exports exactly decideMigrationRun, checksumOfMigration, MIGRATION_ID_PATTERN, MAX_MIGRATIONS, MAX_SQL_LENGTH and EXECUTION_JOURNAL_DDL_STATEMENTS", async () => {
    const mod = await import("../domain/index.js");
    expect(Object.keys(mod).sort()).toEqual(
      [
        "checksumOfMigration",
        "decideMigrationRun",
        "MIGRATION_ID_PATTERN",
        "MAX_MIGRATIONS",
        "MAX_SQL_LENGTH",
        "EXECUTION_JOURNAL_DDL_STATEMENTS",
      ].sort(),
    );
  });
});
