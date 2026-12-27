import { describe, expect, it } from "vitest";
import { createCodec, InvalidCodecSchemaError } from "@fleet/shared";
import { MAX_SETTINGS_BYTES, parseSettingsEnvelope } from "./map-settings";

const ENV = { isProxy: () => false };

function host(name: string): Record<string, unknown> {
  return {
    name,
    transport: "ssh",
    sshAlias: "alias-one",
    worktreeRoot: "/srv/trees",
    roles: ["lane-runner"],
    runner: {
      kind: "agy",
      capabilitySource: "declared",
      filesystemScope: "unknown",
      networkEgressRestricted: null,
      cpuAndMemoryLimited: true,
      processTreeTermination: false,
      agy: { mode: "full", full: true, acknowledgementStale: false },
    },
  };
}

function summary(): Record<string, unknown> {
  return {
    status: "loaded",
    file: "/etc/example/installation.json",
    errors: [],
    warnings: ["a warning"],
    hosts: [host("one"), { name: "two", transport: "local", roles: [] }],
    seats: [
      {
        id: "seat-a",
        tool: "opencode",
        model: "vendor/model",
        variant: "low",
        agent: "lane",
        roles: ["implementer", "high-risk-reviewer"],
        costClass: "plan-quota",
        health: "unhealthy",
        state: "inactive",
        reason: "paused",
        until: "2026-01-01",
      },
      { id: "seat-b", tool: "agy", model: "m", roles: ["reviewer"] },
    ],
    tools: ["git"],
    freeTier: {
      setting: "absent",
      enabled: true,
      freeSeatIds: ["seat-a"],
      unhealthySeatIds: [],
      roles: [{ role: "fix", inFile: 2, inUse: 1 }],
    },
    autoMerge: {
      policy: { enabled: false, allowHighRisk: false, onBlocked: "ask-owner" },
      revision: "rev-1",
      explicit: false,
    },
    telemetrySaltSet: false,
    security: { version: "1", text: "security text" },
    credentials: [{ section: "waves.tokenFile", path: "/etc/example/token" }],
  };
}

function envelope(result: unknown, code: unknown = "OK"): string {
  return JSON.stringify({ operationId: "op-1", code, result });
}

function withSummary(change: (value: Record<string, unknown>) => void): string {
  const value = summary();
  change(value);
  return envelope(value);
}

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function firstHost(value: Record<string, unknown>): Record<string, unknown> {
  return record((value.hosts as unknown[])[0]);
}

describe("parseSettingsEnvelope", () => {
  it("copies every named field of a full answer", () => {
    expect(parseSettingsEnvelope(envelope(summary()))).toEqual(summary());
  });

  it("returns ordinary objects that can cross to a client component", () => {
    const parsed = parseSettingsEnvelope(envelope(summary()));
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(parsed?.hosts[0]?.runner)).toBe(Object.prototype);
  });

  it("accepts an answer without the location fields", () => {
    const text = withSummary((value) => {
      delete value.file;
      delete value.credentials;
      delete firstHost(value).sshAlias;
      delete firstHost(value).worktreeRoot;
    });
    const parsed = parseSettingsEnvelope(text);
    expect(parsed?.status).toBe("loaded");
    expect(parsed).not.toHaveProperty("file");
    expect(parsed?.hosts[0]).not.toHaveProperty("sshAlias");
  });

  it("leaves out unknown keys at every level", () => {
    const text = withSummary((value) => {
      value.extra = "leak";
      firstHost(value).extra = "leak";
      record(firstHost(value).runner).extra = "leak";
      record((value.seats as unknown[])[0]).extra = "leak";
      record(value.security).extra = "leak";
    });
    const parsed = parseSettingsEnvelope(text);
    expect(parsed).toEqual(summary());
    expect(JSON.stringify(parsed)).not.toContain("leak");
  });

  it("returns null for text over the byte limit that would otherwise parse", () => {
    const base = envelope(summary());
    const padded = (length: number) => base + " ".repeat(length - base.length);
    expect(parseSettingsEnvelope(padded(MAX_SETTINGS_BYTES))).not.toBeNull();
    expect(parseSettingsEnvelope(padded(MAX_SETTINGS_BYTES + 1))).toBeNull();
  });

  it("counts the limit in bytes, not characters", () => {
    const text = withSummary((value) => {
      value.warnings = Array.from({ length: 30 }, () => "€".repeat(12_000));
    });
    expect(text.length).toBeLessThan(MAX_SETTINGS_BYTES);
    expect(parseSettingsEnvelope(text)).toBeNull();
  });

  it.each([
    ["text that does not parse", "{not json"],
    ["a non-string value", { code: "OK", result: summary() }],
    ["a code other than OK", envelope(summary(), "NOT_IMPLEMENTED")],
    ["a null result", envelope(null)],
    ["a missing field", withSummary((v) => void delete v.telemetrySaltSet)],
    ["a missing nullable field", withSummary((v) => void delete record(firstHost(v).runner).cpuAndMemoryLimited)],
    ["a null list", withSummary((v) => void (v.seats = null))],
    ["a null optional field", withSummary((v) => void (v.file = null))],
    ["a wrong type", withSummary((v) => void (v.telemetrySaltSet = "no"))],
    ["a wrong type in a nullable field", withSummary((v) => void (record(firstHost(v).runner).processTreeTermination = 1))],
    ["a status outside the set", withSummary((v) => void (v.status = "other"))],
    ["an array-like list", withSummary((v) => void (v.hosts = { 0: host("one"), length: 1 }))],
    ["a list over 256 entries", withSummary((v) => void (v.tools = Array.from({ length: 257 }, () => "t")))],
  ])("returns null for %s", (_name, input) => {
    expect(parseSettingsEnvelope(input)).toBeNull();
  });

  it("accepts a list of exactly 256 entries", () => {
    const text = withSummary((v) => void (v.tools = Array.from({ length: 256 }, () => "t")));
    expect(parseSettingsEnvelope(text)?.tools).toHaveLength(256);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "returns null for the reserved key %s",
    (key) => {
      const marked = withSummary((v) => void (firstHost(v).MARK = 1));
      expect(parseSettingsEnvelope(marked)).not.toBeNull();
      expect(parseSettingsEnvelope(marked.replace('"MARK"', `"${key}"`))).toBeNull();
    },
  );
});

describe("createCodec open objects and nullable values", () => {
  const codec = createCodec(
    "web.test.open",
    {
      kind: "open-object",
      fields: {
        flag: { kind: "nullable", of: { kind: "boolean" } },
        closed: { optional: { kind: "object", exact: true, fields: {} } },
      },
    },
    ENV,
  );

  it("drops an unknown key of an open object and keeps null", () => {
    const decoded = codec.decode({ flag: null, other: 1 });
    expect(decoded.ok && { ...decoded.value }).toEqual({ flag: null });
  });

  it("still refuses an unknown key of an exact object inside it", () => {
    expect(codec.decode({ flag: true, closed: { other: 1 } })).toMatchObject({
      ok: false,
      reason: "unknown-key",
    });
  });

  it("refuses a value that is neither null nor the inner kind", () => {
    expect(codec.decode({ flag: "true" })).toMatchObject({ ok: false, reason: "wrong-type" });
  });

  it("refuses a nullable without an inner schema", () => {
    expect(() =>
      createCodec(
        "web.test.bare",
        { kind: "open-object", fields: { flag: { kind: "nullable" } as never } },
        ENV,
      ),
    ).toThrow(InvalidCodecSchemaError);
  });
});
