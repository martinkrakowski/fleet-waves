// Unit tests for the pure parity-exclusion helpers. Nothing here touches a
// live server or a subprocess: every helper under test is in-memory. The only
// file read is the helpers' own source, to count the shipped exclusion lines.
//
// Scope note: these tests assert only the hostile-input refusals listed for
// each helper. They deliberately do NOT claim getter/Proxy refusal coverage
// for `checkRouteParity`, do not claim that throwing Proxy traps are
// converted to typed refusals, and do not claim rejection of entries with
// custom prototypes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkRouteParity,
  MatchBudgetError,
  MAX_FILE_BYTES,
  MAX_MATCH_STEPS,
  MAX_RULES,
  normalizeRoutePattern,
  PARITY_EXCLUSIONS,
  parseMutationRouteRules,
  type ParsedRouteRule,
  PathRefusalError,
  type RouteKey,
  validateExclusions,
} from "./parity-exclusions.js";

const EXCLUSIONS_SOURCE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "parity-exclusions.ts",
);

/** How many `excluded(` entry lines the source text holds. */
function exclusionLineCount(source: string): number {
  return source.match(/^\s*excluded\(/gm)?.length ?? 0;
}

function makeRule(
  method: string,
  pattern: string,
  scope: string,
): ParsedRouteRule {
  return { method, pattern, scope };
}

function makeRoute(method: string, path: string): RouteKey {
  return { method, path };
}

function validEntry(): { method: string; pattern: string; reason: string } {
  return { method: "POST", pattern: "/v1/x", reason: "FVM1" };
}

/** Build a synthetic route-scopes source from raw rule lines. */
function makeSourceLines(lines: readonly string[]): string {
  return `const MUTATION_ROUTE_RULES = [\n${lines.join("\n")}\n];\n`;
}

function syntheticRuleLines(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `  ["POST", "/v1/fixtures/rule-${i}", "message"],`,
  );
}

function expectRefusal(
  result: { ok: boolean; code?: string },
  code: string,
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
  }
}

describe("exported bounds", () => {
  it("exposes the exact documented bounds for file size, rules and match steps", () => {
    expect(MAX_FILE_BYTES).toBe(262_144);
    expect(MAX_RULES).toBe(2000);
    expect(MAX_MATCH_STEPS).toBe(100_000);
  });
});

describe("refusal error classes", () => {
  it("PathRefusalError is an Error carrying its name and code", () => {
    const error = new PathRefusalError(
      "prototype-polluting-path",
      "segment refused",
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("PathRefusalError");
    expect(error.code).toBe("prototype-polluting-path");
  });

  it("MatchBudgetError is an Error carrying its name", () => {
    const error = new MatchBudgetError("budget exhausted");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("MatchBudgetError");
  });
});

describe("normalizeRoutePattern", () => {
  it("returns null for non-string, blank and non-/v1/ input", () => {
    for (const bad of [null, undefined, 7, true, "", "   ", "/v2/x", "v1/x"]) {
      expect(normalizeRoutePattern(bad)).toBeNull();
    }
  });
});

describe("validateExclusions", () => {
  it("accepts a valid list as fresh plain-data entries that preserve the raw pattern strings", () => {
    const input = [
      {
        method: "POST",
        pattern: "/v1/attempts/:id/stop?dry=1",
        reason: "FVM3 owns the stop tool.",
      },
      { method: "PATCH", pattern: "/v1/projects/:id", reason: "FVM4" },
    ];
    const result = validateExclusions(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries).toHaveLength(input.length);
    for (let i = 0; i < input.length; i++) {
      const entry = result.entries[i];
      // Fresh plain-data object: not the supplied reference, plain prototype,
      // exactly the three own string keys, raw pattern preserved verbatim.
      expect(entry).not.toBe(input[i]);
      expect(Object.getPrototypeOf(entry)).toBe(Object.prototype);
      expect(Object.keys(entry)).toEqual(["method", "pattern", "reason"]);
      expect(entry.pattern).toBe(input[i].pattern);
      expect(entry.method).toBe(input[i].method);
      expect(entry.reason).toBe(input[i].reason);
    }
    // Normalized route keys are asserted separately, never stored in entries.
    expect(normalizeRoutePattern(result.entries[0].pattern)).toBe(
      "/v1/attempts/:param/stop",
    );
    expect(normalizeRoutePattern(result.entries[1].pattern)).toBe(
      "/v1/projects/:param",
    );
  });

  // Cost: O(collection counts + total input string lengths + total entry key
  // counts + trie visits). Collection counts are bounded by MAX_RULES where
  // applicable; individual strings and entry key counts are not capped.
  // Parsing encodes the full source before rejecting sources over
  // MAX_FILE_BYTES, so that check costs O(source length).
  it("actually-asserts refusal for null, undefined, wrong primitives, array-likes, oversized and sparse lists", () => {
    const validEntry = {
      method: "POST",
      pattern: "/v1/x",
      reason: "FVM1",
    };
    const sparse = new Array(2);
    sparse[1] = validEntry;
    const cases: ReadonlyArray<unknown> = [
      null,
      undefined,
      42,
      "nope",
      true,
      { length: 1, 0: validEntry },
      Array.from({ length: MAX_RULES + 1 }, () => validEntry),
      sparse,
    ];
    for (const input of cases) {
      expectRefusal(validateExclusions(input), "invalid-exclusions");
    }
  });

  it("actually-asserts refusal for getter slots and getter fields without ever invoking the getter", () => {
    let getterInvoked = false;
    const watched = () => {
      getterInvoked = true;
      return "FVM1";
    };
    const getterSlot = [validEntry()];
    Object.defineProperty(getterSlot, 0, {
      get: watched,
      enumerable: true,
    });
    const getterField = {
      method: "POST",
      pattern: "/v1/x",
    };
    Object.defineProperty(getterField, "reason", {
      get: watched,
      enumerable: true,
    });
    expectRefusal(validateExclusions(getterSlot), "invalid-exclusions");
    expectRefusal(validateExclusions([getterField]), "invalid-exclusions");
    expect(getterInvoked).toBe(false);
  });

  it("actually-asserts refusal for non-array proxies and proxies whose targets miss descriptors, without any throwing trap", () => {
    // No Proxy trap here throws: these are plain forwarders (or empty
    // handlers) over non-array and holey targets. Typed refusal for
    // throwing traps is NOT claimed anywhere in this file.
    expectRefusal(
      validateExclusions(new Proxy({ length: 1, 0: validEntry() }, {})),
      "invalid-exclusions",
    );
    const sparseHoley = new Array(2);
    sparseHoley[1] = validEntry();
    expectRefusal(
      validateExclusions(new Proxy(sparseHoley, {})),
      "invalid-exclusions",
    );
  });

  it("actually-asserts refusal for entries carrying prototype-polluting own keys", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const entry: Record<string, unknown> = {
        method: "POST",
        pattern: "/v1/x",
        reason: "FVM1",
      };
      Object.defineProperty(entry, key, { value: {}, enumerable: true });
      expectRefusal(validateExclusions([entry]), "invalid-exclusions");
    }
  });

  it("actually-asserts refusal for missing or non-string method, pattern and reason fields", () => {
    const cases: ReadonlyArray<Record<string, unknown>> = [
      { pattern: "/v1/x", reason: "FVM1" },
      { method: "POST", reason: "FVM1" },
      { method: "POST", pattern: "/v1/x" },
      { method: 7, pattern: "/v1/x", reason: "FVM1" },
      { method: "POST", pattern: 7, reason: "FVM1" },
      { method: "POST", pattern: "/v1/x", reason: 7 },
    ];
    for (const entry of cases) {
      expectRefusal(validateExclusions([entry]), "invalid-exclusions");
    }
  });

  it("actually-asserts refusal for unsupported HTTP methods", () => {
    for (const method of ["OPTIONS", "get", "", "POST "]) {
      expectRefusal(
        validateExclusions([
          { method, pattern: "/v1/x", reason: "FVM1" },
        ]),
        "invalid-exclusions",
      );
    }
  });

  it("actually-asserts refusal for refused patterns and patterns that are not /v1/ paths", () => {
    const refused: ReadonlyArray<string> = [
      "/v1/__proto__/x",
      "/v1/constructor",
      "/v1/x/prototype",
    ];
    for (const pattern of refused) {
      expectRefusal(
        validateExclusions([
          { method: "POST", pattern, reason: "FVM1" },
        ]),
        "invalid-exclusions",
      );
    }
    for (const pattern of ["/v2/x", "v1/x", "/api/x", ""]) {
      expectRefusal(
        validateExclusions([
          { method: "POST", pattern, reason: "FVM1" },
        ]),
        "invalid-exclusions",
      );
    }
  });

  it("actually-asserts the empty-reason refusal for empty and whitespace reasons", () => {
    for (const reason of ["", "   ", "\t\n"]) {
      expectRefusal(
        validateExclusions([
          { method: "POST", pattern: "/v1/x", reason },
        ]),
        "empty-reason",
      );
    }
  });
});

describe("PARITY_EXCLUSIONS", () => {
  it("the shipped exclusion list has one entry per line of its source and is not empty", () => {
    const lines = exclusionLineCount(readFileSync(EXCLUSIONS_SOURCE_PATH, "utf8"));
    // The lower bound is the count when this was written: a lost entry fails, a new one needs no edit.
    expect(lines).toBeGreaterThanOrEqual(36);
    expect(PARITY_EXCLUSIONS).toHaveLength(lines);
  });

  it("actually-asserts every shipped entry validates, keeps a reason naming its follow-up unit, and yields unique route keys", () => {
    const result = validateExclusions(PARITY_EXCLUSIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries).toHaveLength(PARITY_EXCLUSIONS.length);
    for (const entry of result.entries) {
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      expect(entry.reason).toMatch(/Excluded until \S+ lands the \S+/);
    }
    const keys = new Set(
      result.entries.map((entry) => {
        const normalized = normalizeRoutePattern(entry.pattern);
        expect(normalized).not.toBeNull();
        return `${entry.method} ${normalized as string}`;
      }),
    );
    expect(keys.size).toBe(PARITY_EXCLUSIONS.length);
  });
});

describe("parseMutationRouteRules", () => {
  it("actually-asserts the unterminated-rules-array refusal when the initializer is never closed", () => {
    const source =
      'const MUTATION_ROUTE_RULES = [\n  ["POST", "/v1/fixtures/rule-0", "message"],\n';
    expectRefusal(parseMutationRouteRules(source), "unterminated-rules-array");
  });

  // Cost: O(source length). The source is fully comment-stripped and encoded
  // before the count refusal fires, and the oversized check encodes the whole
  // source first; both stay bounded by the literal input length.
  it("actually-asserts the too-many-rules refusal when the array holds more than MAX_RULES rules", () => {
    const source = makeSourceLines(syntheticRuleLines(MAX_RULES + 1));
    expect(source.length).toBeLessThan(MAX_FILE_BYTES);
    expectRefusal(parseMutationRouteRules(source), "too-many-rules");
  });
});

describe("checkRouteParity", () => {
  // Scope note: these cases cover only the invalid-rules and
  // invalid-tool-routes shape refusals. Getter/Proxy refusal coverage for
  // `checkRouteParity` inputs is deliberately NOT claimed here.
  it("actually-asserts refusal for null, non-array and empty rules", () => {
    const toolRoutes: RouteKey[] = [];
    const cases: ReadonlyArray<unknown> = [null, undefined, "nope", 42, []];
    for (const rules of cases) {
      expectRefusal(
        checkRouteParity(rules as readonly ParsedRouteRule[], toolRoutes, []),
        "invalid-rules",
      );
    }
  });

  it("actually-asserts refusal for rules with holes or non-string [method, pattern, scope] fields", () => {
    const holey: ParsedRouteRule[] = new Array(2);
    holey[1] = makeRule("POST", "/v1/x", "message");
    const cases: ReadonlyArray<unknown> = [
      holey,
      [{}],
      [{ method: "POST", pattern: "/v1/x" }],
      [{ method: "POST", scope: "message" }],
      [{ method: "POST", pattern: "/v1/x", scope: 7 }],
    ];
    for (const rules of cases) {
      expectRefusal(
        checkRouteParity(rules as readonly ParsedRouteRule[], [], []),
        "invalid-rules",
      );
    }
  });

  it("actually-asserts refusal for null, non-array and holey toolRoutes", () => {
    const rules = [makeRule("POST", "/v1/x", "message")];
    const cases: ReadonlyArray<unknown> = [null, undefined, "nope", 42];
    for (const toolRoutes of cases) {
      expectRefusal(
        checkRouteParity(rules, toolRoutes as readonly RouteKey[], []),
        "invalid-tool-routes",
      );
    }
    const holey: RouteKey[] = new Array(2);
    holey[1] = makeRoute("POST", "/v1/x");
    expectRefusal(
      checkRouteParity(rules, holey, []),
      "invalid-tool-routes",
    );
  });

  it("actually-asserts refusal for tool routes that are not [method, path] string pairs", () => {
    const rules = [makeRule("POST", "/v1/x", "message")];
    const cases: ReadonlyArray<unknown> = [
      [{}],
      [{ method: "POST" }],
      [{ method: "POST", path: 7 }],
    ];
    for (const toolRoutes of cases) {
      expectRefusal(
        checkRouteParity(rules, toolRoutes as readonly RouteKey[], []),
        "invalid-tool-routes",
      );
    }
  });

  it("actually-asserts refusal for tool route paths that are not /v1/ paths or carry a refused segment", () => {
    const rules = [makeRule("POST", "/v1/x", "message")];
    for (const path of ["/v2/x", "v1/x", "/api/x", "/v1/__proto__/x"]) {
      expectRefusal(
        checkRouteParity(rules, [makeRoute("POST", path)], []),
        "invalid-tool-routes",
      );
    }
  });
});
