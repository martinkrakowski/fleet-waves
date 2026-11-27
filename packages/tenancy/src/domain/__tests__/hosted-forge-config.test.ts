import { readFileSync } from "node:fs";
import { types } from "node:util";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { type IsProxy } from "@fleet/shared";

import {
  validateHostedForgeConfig as validateHostedForgeConfigRequired,
  type HostedForgeValidationResult,
} from "../hosted-forge-config.js";

const SOURCE = readFileSync(new URL("../hosted-forge-config.ts", import.meta.url), "utf8");
const DOMAIN_DIR = dirname(fileURLToPath(new URL("../hosted-forge-config.ts", import.meta.url)));
const SRC_DIR = resolve(DOMAIN_DIR, "../..");

/** The trusted detector every caller must supply (`node:util`'s real one). */
const DETECTOR: IsProxy = types.isProxy;

/**
 * The exported validator requires `isProxy` as a REQUIRED positional
 * parameter with no default; the tests pass `node:util`'s `types.isProxy`
 * except where the detector itself is under test.
 */
const validateHostedForgeConfig = (raw: unknown, isProxy: IsProxy = DETECTOR): HostedForgeValidationResult =>
  validateHostedForgeConfigRequired(raw, isProxy);

const MINIMAL = { kind: "github-app", installationId: "12345" };

function assertRefused(
  result: HostedForgeValidationResult,
  reason: string,
  field?: string,
): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.reason).toBe(reason);
  if (field === undefined) {
    expect(result.field).toBeUndefined();
  } else {
    expect(result.field).toBe(field);
  }
}

describe("validateHostedForgeConfig", () => {
  it("accepts a minimal github-app config and returns a frozen config", () => {
    const result = validateHostedForgeConfig(MINIMAL);
    expect(result).toEqual({ ok: true, config: { kind: "github-app", installationId: "12345" } });
    expect(Object.isFrozen((result as { config: object }).config)).toBe(true);
  });

  it("accepts a full config and returns a frozen config", () => {
    const full = {
      kind: "github-app",
      installationId: "12345",
      appId: "678",
      owner: "acme-org",
      apiBaseUrl: "https://api.github.com",
    };
    const result = validateHostedForgeConfig(full);
    expect(result).toEqual({ ok: true, config: full });
    expect(Object.isFrozen((result as { config: object }).config)).toBe(true);
  });

  it("accepts an enterprise apiBaseUrl path", () => {
    const result = validateHostedForgeConfig({
      kind: "github-app",
      installationId: "12345",
      apiBaseUrl: "https://ghe.example.com/api/v3",
    });
    expect(result).toEqual({
      ok: true,
      config: {
        kind: "github-app",
        installationId: "12345",
        apiBaseUrl: "https://ghe.example.com/api/v3",
      },
    });
  });

  it("refuses personal-token kind with personal-credential-refused", () => {
    const result = validateHostedForgeConfig({ kind: "personal-token", installationId: "12345" });
    assertRefused(result, "personal-credential-refused", "kind");
  });

  it("refuses missing or unsupported forge kind", () => {
    for (const kind of ["oauth", "ssh", "", 123, null]) {
      const result = validateHostedForgeConfig({ installationId: "12345", kind });
      assertRefused(result, "unsupported-forge-kind", "kind");
    }
    const missing = validateHostedForgeConfig({ installationId: "12345" });
    assertRefused(missing, "unsupported-forge-kind", "kind");
  });

  it("refuses top-level and nested credential-named keys without echoing key or value", () => {
    const inputs: Array<Record<string, unknown>> = [
      { ...MINIMAL, apiToken: "x" },
      { ...MINIMAL, PAT: "x" },
      { ...MINIMAL, github_pat: "x" },
      { ...MINIMAL, userPat: "x" },
      { ...MINIMAL, patValue: "x" },
      { ...MINIMAL, clientSecret: "x" },
      { ...MINIMAL, nested: { dbPassword: "x" } },
      { ...MINIMAL, items: [{ auth_token: "x" }] },
    ];
    for (const input of inputs) {
      const result = validateHostedForgeConfig(input);
      assertRefused(result, "personal-credential-refused");
      // The refusal text must never carry the key's value or the raw key name.
      expect(JSON.stringify(result)).not.toContain("x");
      expect(JSON.stringify(result)).not.toMatch(/apiToken|github_pat|userPat|patValue|clientSecret|dbPassword|auth_token|clientSecret|"PAT"/);
    }
  });

  it("does not misclassify compatibilityMode or other ordinary pat-containing keys as personal credentials", () => {
    const result = validateHostedForgeConfig({
      ...MINIMAL,
      options: { compatibilityMode: "v2", pattern: "a", patch: "b" },
    });
    assertRefused(result, "unknown-key");
    if (!result.ok) {
      expect(result.reason).not.toBe("personal-credential-refused");
    }
  });

  it("refuses arrays, nested sparse arrays, and inherited keys", () => {
    assertRefused(validateHostedForgeConfig([]), "invalid-forge-config");
    const hole: unknown[] = [];
    hole[1] = 1; // sparse: index 0 is a hole
    const sparseNested = { ...MINIMAL, items: hole } as Record<string, unknown>;
    assertRefused(validateHostedForgeConfig(sparseNested), "invalid-forge-config");
    const inherited = Object.create({ token: "x", kind: "github-app", installationId: "1" });
    assertRefused(validateHostedForgeConfig(inherited), "invalid-forge-config");
    class Custom {}
    Object.assign(Object.create(Custom.prototype), { kind: "github-app", installationId: "1" });
    assertRefused(
      validateHostedForgeConfig(Object.create(Custom.prototype, {
        kind: { value: "github-app", enumerable: true },
        installationId: { value: "1", enumerable: true },
      })),
      "invalid-forge-config",
    );
  });

  it("refuses Proxy inputs via required isProxy detector without running traps", () => {
    const proxy = new Proxy({ ...MINIMAL }, {});
    assertRefused(validateHostedForgeConfig(proxy), "invalid-forge-config");
    const trapping = new Proxy({ ...MINIMAL }, {
      ownKeys() {
        throw new Error("trap must never run");
      },
    });
    const trappingResult = validateHostedForgeConfig(trapping);
    assertRefused(trappingResult, "invalid-forge-config");
  });

  it("refuses missing or non-function isProxy detector", () => {
    const missing = validateHostedForgeConfigRequired(MINIMAL, undefined as unknown as IsProxy);
    assertRefused(missing, "proxy-detector-required");
    const nonFunction = validateHostedForgeConfigRequired(MINIMAL, 42 as unknown as IsProxy);
    assertRefused(nonFunction, "proxy-detector-required");
  });

  it("refuses null, undefined, and non-object primitives without throwing", () => {
    for (const raw of [null, undefined, 42, true, "github-app"]) {
      const result = validateHostedForgeConfig(raw);
      assertRefused(result, "invalid-forge-config");
    }
  });

  it("refuses getter properties without invoking them", () => {
    let getterRan = false;
    const input = {
      ...MINIMAL,
      get appId() {
        getterRan = true;
        return "678";
      },
    };
    expect(() => validateHostedForgeConfig(input)).not.toThrow();
    assertRefused(validateHostedForgeConfig(input), "invalid-forge-config", "appId");
    expect(getterRan).toBe(false);
  });

  it("refuses oversized strings, cycles, symbol keys, non-enumerable keys, and over-limit objects", () => {
    assertRefused(
      validateHostedForgeConfig({ ...MINIMAL, owner: "a".repeat(5000) }),
      "invalid-forge-config",
      "owner",
    );
    const cycle: Record<string, unknown> = { ...MINIMAL };
    cycle.self = cycle;
    assertRefused(validateHostedForgeConfig(cycle), "invalid-forge-config");
    const symbolKey = Symbol("extra");
    const withSymbol = { ...MINIMAL } as unknown as Record<PropertyKey, unknown>;
    withSymbol[symbolKey] = 1;
    assertRefused(validateHostedForgeConfig(withSymbol), "invalid-forge-config");
    const hidden = { ...MINIMAL };
    Object.defineProperty(hidden, "hidden", { value: 1, enumerable: false });
    assertRefused(validateHostedForgeConfig(hidden), "invalid-forge-config");
    const manyKeys: Record<string, unknown> = { ...MINIMAL };
    for (let i = 0; i < 40; i += 1) {
      manyKeys[`k${i}`] = i;
    }
    assertRefused(validateHostedForgeConfig(manyKeys), "invalid-forge-config");
  });

  it("refuses prototype-polluting keys at root and nested levels", () => {
    const protoInput: Record<string, unknown> = { ...MINIMAL, extra: 1 };
    Object.defineProperty(protoInput, "__proto__", {
      value: {},
      enumerable: true,
      configurable: true,
      writable: true,
    });
    assertRefused(validateHostedForgeConfig(protoInput), "forbidden-key");
    assertRefused(
      validateHostedForgeConfig({ ...MINIMAL, nested: { constructor: "x" } }),
      "forbidden-key",
    );
    assertRefused(
      validateHostedForgeConfig({ ...MINIMAL, deep: { list: [{ prototype: "x" }] } }),
      "forbidden-key",
    );
  });

  it("refuses plain-object array-likes with unsupported-forge-kind or unknown-key", () => {
    const arrayLike = { length: 1000000000 };
    assertRefused(validateHostedForgeConfig(arrayLike), "unsupported-forge-kind", "kind");
    const withKind = { kind: "github-app", installationId: "12345", length: 1000000000 };
    assertRefused(validateHostedForgeConfig(withKind), "unknown-key");
  });

  it("refuses unknown top-level keys without echoing key name or value", () => {
    const result = validateHostedForgeConfig({ ...MINIMAL, mystery: "secret-value" });
    assertRefused(result, "unknown-key");
    expect(JSON.stringify(result)).not.toContain("mystery");
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("refuses invalid installationId, appId, owner, and malformed apiBaseUrl endpoints", () => {
    // Missing installationId.
    assertRefused(validateHostedForgeConfig({ kind: "github-app" }), "invalid-forge-config", "installationId");
    // Invalid installationId shapes.
    for (const installationId of ["", "a".repeat(65), "has space", "bad/id", 123]) {
      assertRefused(
        validateHostedForgeConfig({ kind: "github-app", installationId }),
        "invalid-forge-config",
        "installationId",
      );
    }
    // Invalid appId.
    assertRefused(
      validateHostedForgeConfig({ ...MINIMAL, appId: "a".repeat(65) }),
      "invalid-forge-config",
      "appId",
    );
    // Invalid owner.
    for (const owner of ["-lead", "trail-", "a".repeat(40), "has space"]) {
      assertRefused(
        validateHostedForgeConfig({ ...MINIMAL, owner }),
        "invalid-forge-config",
        "owner",
      );
    }
    // Malformed apiBaseUrl inputs, each refused without throwing.
    for (const apiBaseUrl of [
      "https:///v1",
      "https://",
      "https://:443",
      "http://api.github.com",
      "https://user:pass@api.github.com",
      "https://api.github.com?q=1",
      "https://api.github.com#f",
      "https://api.github.com/path?x=1",
      " https://api.github.com",
      "https://api.github.com ",
      "https://api.github.com\u0007",
      "https://api.github.com\f",
      "https://api.github.com\u007f",
      "",
      123,
    ]) {
      const result = validateHostedForgeConfig({ ...MINIMAL, apiBaseUrl });
      assertRefused(result, "invalid-forge-config", "apiBaseUrl");
    }
  });

  it("imports nothing from @fleet/installation or node builtins", () => {
    expect(SOURCE).not.toContain("@fleet/installation");
    expect(SOURCE).not.toContain("packages/installation");
    // Every import specifier in the module, whatever its form: package-name
    // imports, absolute repository paths, and relative climbs. Relative
    // specifiers are resolved against the domain directory, so an escape such
    // as `../../../installation/...` (which resolves into packages/installation)
    // is caught even though the literal string `packages/installation` never
    // appears in the source.
    const specifiers = [
      ...SOURCE.matchAll(
        /\bfrom\s+(?:"([^"]+)"|'([^']+)')|\bimport\s*\(\s*(?:"([^"]+)"|'([^']+)')/g,
      ),
    ].map((match) => match[1] ?? match[2] ?? match[3] ?? match[4]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        const resolved = resolve(DOMAIN_DIR, specifier);
        expect(resolved.startsWith(`${SRC_DIR}${sep}`)).toBe(true);
      }
    }
    // Absence of ANY node: specifier, whatever the import form.
    expect(SOURCE).not.toMatch(/["']node:/);
  });
});
