/**
 * Scaffold tests for @fleet/billing (FC2C). Cost bound: one small
 * package.json read and one module namespace enumeration, O(k + m) over its
 * keys and exports. The manifest is parsed JSON, so it can carry neither a
 * getter nor a Proxy; a null, array or primitive parse and a non-plain
 * dependencies map are refused explicitly rather than read.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const manifestPath = fileURLToPath(new URL("../../package.json", import.meta.url));

function readManifest(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("package.json is not a plain object");
  }
  return parsed as Record<string, unknown>;
}

describe("@fleet/billing scaffold", () => {
  it("package.json declares name @fleet/billing, private true, license UNLICENSED and only @fleet/shared among @fleet/* dependencies", () => {
    const manifest = readManifest();
    expect(manifest.name).toBe("@fleet/billing");
    expect(manifest.private).toBe(true);
    expect(manifest.license).toBe("UNLICENSED");
    const dependencies = manifest.dependencies;
    if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) {
      throw new Error("package.json dependencies is not a plain object");
    }
    const fleetNames = Object.keys(dependencies).filter((name) => name.startsWith("@fleet/"));
    expect(fleetNames).toEqual(["@fleet/shared"]);
  });

  it("src/index.ts re-exports the domain SpendCap, DailyMeter, MeterReadModel and plan-version modules at runtime (FC9B, FC-10.3, FC-10.4, FC-14.1)", async () => {
    const mod = await import("../index.js");
    expect(Object.keys(mod).sort()).toEqual([
      "DAILY_METER_MAX_ROWS",
      "MAX_ID_LENGTH",
      "MAX_NAME_LENGTH",
      "MAX_UNIT_REFS",
      "MAX_VERSIONS",
      "METER_READ_MODEL_MAX_DAYS",
      "SUBSCRIPTION_EVENTS",
      "SUBSCRIPTION_STATES",
      "SUBSCRIPTION_TRANSITIONS",
      "aggregateDailyMeter",
      "applySubscriptionEvent",
      "buildMeterReadModel",
      "decidePriceVersionForInstant",
      "decideSpend",
      "newRunsAllowed",
      "parsePlanRecord",
      "parsePriceVersionRecord",
      "parseSpendCap",
      "parseSubscription",
      "periodKeyOf",
    ]);
  });
});
