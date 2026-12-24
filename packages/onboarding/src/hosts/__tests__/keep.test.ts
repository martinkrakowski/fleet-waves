import { describe, expect, it } from "vitest";

import { TELEMETRY_SALT_SETTING, isKeepRefusal, keepWithheldSetting, readKeep } from "../keep.js";
import type { InstallationFileRead } from "../write.js";

// Made up, and assembled so that no long literal sits in the code.
const SALT = "9a8b7c6d5e4f3021".repeat(4);

const BASE = {
  schemaVersion: 2,
  hosts: {
    here: {
      transport: "local",
      worktreeRoot: "/home/dev/fleet-v2",
      roles: ["orchestrator", "lane-runner"],
      runner: { kind: "opencode", port: 46000 },
    },
  },
  forge: { mode: "none" },
};

function withTelemetry(telemetry: unknown): Record<string, unknown> {
  return { ...BASE, policy: { telemetry } };
}

function read(value: unknown): InstallationFileRead {
  return { status: "read", hash: "h", text: JSON.stringify(value) ?? "", value };
}

const CURRENT = read(withTelemetry({ enabled: true, salt: SALT }));

const HELD = "policy.telemetry.salt: cannot be kept; the candidate holds its own value";
const NO_POLICY = "policy.telemetry.salt: cannot be kept; the candidate has no telemetry policy";
const NO_FILE = "policy.telemetry.salt: cannot be kept; there is no current file";
const REFUSED_FILE = "policy.telemetry.salt: cannot be kept; the current file is not accepted";
const NONE_IN_FILE = "policy.telemetry.salt: cannot be kept; the current file holds none";

describe("readKeep", () => {
  it("takes no field, an empty list and the one known name", () => {
    expect(readKeep(undefined)).toEqual([]);
    expect(readKeep([])).toEqual([]);
    expect(readKeep([TELEMETRY_SALT_SETTING])).toEqual(["policy.telemetry.salt"]);
  });

  it.each([
    ["null", null],
    ["a string", "policy.telemetry.salt"],
    ["an object", { 0: "policy.telemetry.salt", length: 1 }],
    ["an unknown name", ["policy.telemetry.projectName"]],
    ["a duplicate", [TELEMETRY_SALT_SETTING, TELEMETRY_SALT_SETTING]],
    ["a number in the list", [1]],
  ])("refuses %s", (_label, value) => {
    expect(readKeep(value)).toBeUndefined();
  });
});

describe("keepWithheldSetting", () => {
  it("puts the salt of the current file into a copy of the candidate", () => {
    const candidate = withTelemetry({ enabled: true, projectName: "edited" });
    const before = structuredClone(candidate);
    expect(keepWithheldSetting(CURRENT, candidate)).toEqual({
      ok: true,
      candidate: withTelemetry({ enabled: true, projectName: "edited", salt: SALT }),
    });
    expect(candidate).toEqual(before);
  });

  it.each([
    ["a string", "x"],
    ["the same string", SALT],
    ["null", null],
    ["undefined", undefined],
  ])("refuses a candidate whose own salt is %s", (_label, salt) => {
    const result = keepWithheldSetting(CURRENT, withTelemetry({ enabled: true, salt }));
    expect(result).toEqual({ ok: false, error: HELD });
  });

  it("names the candidate's reason when the file also holds no salt", () => {
    const result = keepWithheldSetting(read(BASE), withTelemetry({ enabled: true, salt: SALT }));
    expect(result).toEqual({ ok: false, error: HELD });
  });

  it.each([
    ["no policy", BASE],
    ["no telemetry", { ...BASE, policy: {} }],
    ["a telemetry list", withTelemetry([])],
    ["a null telemetry", withTelemetry(null)],
    ["a null policy", { ...BASE, policy: null }],
    ["a candidate that is not an object", null],
  ])("refuses a candidate with %s", (_label, candidate) => {
    expect(keepWithheldSetting(CURRENT, candidate)).toEqual({ ok: false, error: NO_POLICY });
  });

  it.each([
    ["an absent file", { status: "absent" }, NO_FILE],
    ["an unreadable file", { status: "unreadable", reason: "EACCES" }, REFUSED_FILE],
    ["a file that is not JSON", read(undefined), REFUSED_FILE],
    ["a refused file with a salt", read({ ...withTelemetry({ enabled: true, salt: SALT }), extra: 1 }), REFUSED_FILE],
    ["a file without a salt", read(withTelemetry({ enabled: false })), NONE_IN_FILE],
    ["a file without a policy", read(BASE), NONE_IN_FILE],
    ["a version 1 file", read({ schemaVersion: 1, runner: { agent: "build", model: "example/one" } }), NONE_IN_FILE],
  ] as const)("refuses %s", (_label, current, error) => {
    const result = keepWithheldSetting(current as InstallationFileRead, withTelemetry({ enabled: true }));
    expect(result).toEqual({ ok: false, error });
  });

  it("runs no getter of the candidate", () => {
    let ran = false;
    const telemetry = {
      get enabled(): boolean {
        ran = true;
        return true;
      },
    };
    const result = keepWithheldSetting(CURRENT, withTelemetry(telemetry));
    expect(result.ok).toBe(true);
    expect(ran).toBe(false);
  });

  it("knows its own refusals and no other line", () => {
    for (const line of [HELD, NO_POLICY, NO_FILE, REFUSED_FILE, NONE_IN_FILE]) {
      expect(isKeepRefusal(line)).toBe(true);
    }
    expect(isKeepRefusal("policy.telemetry.salt: required when enabled")).toBe(false);
  });
});
