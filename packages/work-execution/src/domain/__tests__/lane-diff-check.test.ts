// Parity tests for the pure lane diff check (O14d1): the same fixtures as
// tests/lane-diff-check.test.sh (S2) must reach the same verdicts here. The
// fake credentials are assembled at run time from harmless parts, so this
// file itself matches none of the patterns. Findings carry path, line and
// rule name only — never a matched value.

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  checkLaneDiff,
  diffCheckRefusalOf as diffCheckRefusalOfWith,
  encodeDiffCheckPath,
  decodeDiffCheckPath,
  isFixedProtectedPath,
  isGeneratedBarrel,
  pathUnderPrefix,
  validateAllowedPathPrefix,
  PROTECTED_PATH_RULES,
  PROTECTED_ALLOW_RULES,
  isValidProtectedAllowRule,
  BUILD_EXEMPT_PATTERNS,
  BUILD_EXEMPT_TREES,
  type LaneDiffChangedPath,
  type LaneDiffSecretPattern,
} from "../lane-diff-check.js";

/** The repo root, found by walking up from this test file. */
function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "scripts", "lane-diff-check.sh"))) {
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error("could not locate scripts/lane-diff-check.sh");
    dir = parent;
  }
  return dir;
}

// The script's pattern table, narrowed to the fixtures below. Patterns live
// in the input; the pure function never invents any.
const SCRIPT_PATTERNS: readonly LaneDiffSecretPattern[] = [
  { name: "github-token", regex: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "private-key-block", regex: /BEGIN [A-Z ]*PRIVATE KEY/ },
  {
    name: "home-credential-path",
    regex: /\/home\/[a-z]+\/\.(ssh|config\/gh|gemini|aws|docker\/config\.json)/,
  },
  {
    name: "password-assignment",
    regex: /[Pp]assword[ \t]*[:=][ \t]*["'][^"']{6,}["']/,
  },
];

const tok = `ghp_${"abcdefghij"}${"0123456789"}`;

function line(path: string, line: number, text: string): LaneDiffChangedPath {
  return { path, status: "added", addedLines: [{ line, text }] };
}

const PREFIXES = ["packages/x"];

function check(
  paths: LaneDiffChangedPath[],
  extra: Record<string, unknown> = {},
) {
  return checkLaneDiff({
    changedPaths: paths,
    allowedPathPrefixes: PREFIXES,
    secretPatterns: SCRIPT_PATTERNS,
    ...extra,
  });
}

describe("checkLaneDiff (script parity)", () => {
  it("an ordinary source change is clean", () => {
    const verdict = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [{ line: 1, text: "export const a = 2;" }],
      },
    ]);
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("a changed workflow under .github is a protected-path finding (and outside the prefixes)", () => {
    const verdict = check([
      { path: ".github/workflows/gate.yml", status: "modified" },
    ]);
    expect(verdict.findings).toEqual([
      { path: ".github/workflows/gate.yml", rule: "outside-allowed-paths" },
      { path: ".github/workflows/gate.yml", rule: "protected-path" },
    ]);
  });

  it("a lane plumbing change under .lane is a protected-path finding (D3)", () => {
    for (const status of ["added", "modified", "untracked"] as const) {
      const verdict = check([{ path: ".lane/brief.md", status }]);
      expect(verdict.findings).toEqual([
        { path: ".lane/brief.md", rule: "outside-allowed-paths" },
        { path: ".lane/brief.md", rule: "protected-path" },
      ]);
    }
  });

  it("a policy addition extends the protected list (.gemini)", () => {
    const verdict = check(
      [{ path: ".gemini/settings.json", status: "untracked" }],
      {
        policyProtectedPaths: [".gemini"],
      },
    );
    expect(verdict.findings).toEqual([
      { path: ".gemini/settings.json", rule: "outside-allowed-paths" },
      { path: ".gemini/settings.json", rule: "protected-path" },
    ]);
  });

  it("a Claude Code settings file under .claude is a protected-path finding (B3)", () => {
    const verdict = check([
      { path: ".claude/settings.json", status: "untracked" },
    ]);
    expect(verdict.findings).toEqual([
      { path: ".claude/settings.json", rule: "outside-allowed-paths" },
      { path: ".claude/settings.json", rule: "protected-path" },
    ]);
  });

  it("opencode config (.opencode/, opencode.json*) is a protected-path finding (B3)", () => {
    for (const path of [
      ".opencode/auth.json",
      "opencode.json",
      "opencode.jsonc",
      "opencode.json5",
    ]) {
      const verdict = check([{ path, status: "untracked" }]);
      expect(verdict.findings).toContainEqual({
        path,
        rule: "protected-path",
      });
    }
  });

  it(".claude/, .opencode/ and opencode.json* match at any depth and case-insensitively (Fix 3)", () => {
    for (const path of [
      ".Claude/settings.json",
      "packages/app/.claude/settings.json",
      "packages/x/.Claude/settings.json",
      "packages/x/.OpenCode/auth.json",
      "packages/x/opencode.jsonc",
      "packages/x/OpenCode.JSON5",
    ]) {
      const verdict = check([{ path, status: "untracked" }]);
      expect(verdict.findings).toContainEqual({
        path,
        rule: "protected-path",
      });
    }
  });

  it("a token-shaped string in a new file is a finding with its line and rule only", () => {
    const verdict = check([
      line("packages/x/src/b.ts", 1, `const t = "${tok}";`),
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/b.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a private key block is a finding with its line", () => {
    const pk = `-----BEGIN${" OPENSSH PRIVATE KEY"}-----`;
    const verdict = check([
      {
        path: "packages/x/src/key.txt",
        status: "untracked",
        addedLines: [
          { line: 1, text: "line one" },
          { line: 2, text: pk },
        ],
      },
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/key.txt",
        line: 2,
        rule: "secret-pattern:private-key-block",
      },
    ]);
  });

  it("a home credential path is a finding", () => {
    const verdict = check([
      {
        path: "packages/x/src/note.md",
        status: "added",
        addedLines: [
          { line: 1, text: `see /home/${"martin"}/.ssh/id_ed25519 for the key` },
        ],
      },
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/note.md",
        line: 1,
        rule: "secret-pattern:home-credential-path",
      },
    ]);
  });

  it("a password assignment is a finding but reading one from the environment is not", () => {
    const assigned = check([
      line("packages/x/src/c.ts", 1, `const password = ${'"hunter2hunter2"'};`),
    ]);
    expect(assigned.findings.map((f) => f.rule)).toEqual([
      "secret-pattern:password-assignment",
    ]);
    const fromEnv = check([
      line("packages/x/src/d.ts", 1, "const password = process.env.PASSWORD;"),
    ]);
    expect(fromEnv).toEqual({ ok: true, findings: [] });
  });

  it("the matched secret value never appears in any finding", () => {
    const verdict = check([
      line("packages/x/src/b.ts", 1, `const t = "${tok}";`),
    ]);
    expect(JSON.stringify(verdict)).not.toContain("abcdefghij");
  });

  it("a staged rename away from a protected path is still a protected-path finding", () => {
    const verdict = check([
      { path: ".github/workflows/gate.yml", status: "deleted" },
      { path: "packages/x/gate.yml", status: "added" },
    ]);
    expect(verdict.findings).toEqual([
      { path: ".github/workflows/gate.yml", rule: "outside-allowed-paths" },
      { path: ".github/workflows/gate.yml", rule: "protected-path" },
    ]);
  });

  it("an untracked non-ASCII file name is scanned as the real file", () => {
    const verdict = check([
      {
        path: "packages/x/src/caf\u00e9 file.ts",
        status: "untracked",
        addedLines: [{ line: 1, text: `const t = "${tok}";` }],
      },
    ]);
    expect(verdict.findings[0]).toEqual({
      path: "packages/x/src/caf\u00e9 file.ts",
      line: 1,
      rule: "secret-pattern:github-token",
    });
  });
});

describe("checkLaneDiff (allowed prefixes)", () => {
  it("a path outside every allowed prefix is refused as outside-allowed-paths", () => {
    const verdict = check([{ path: "apps/cli/other.ts", status: "untracked" }]);
    expect(verdict.findings).toEqual([
      { path: "apps/cli/other.ts", rule: "outside-allowed-paths" },
    ]);
  });

  it("a deleted file under an allowed prefix passes", () => {
    const verdict = check([
      { path: "packages/x/src/old.ts", status: "deleted" },
    ]);
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("a protected lockfile is refused even under an allowed prefix, unless a prefix explicitly allows it", () => {
    const refused = check([
      { path: "packages/x/yarn.lock", status: "modified" },
    ]);
    expect(refused.findings).toEqual([
      { path: "packages/x/yarn.lock", rule: "protected-path" },
    ]);
    const rootLock = checkLaneDiff({
      changedPaths: [{ path: "yarn.lock", status: "modified" }],
      allowedPathPrefixes: ["packages/x", "yarn.lock"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(rootLock).toEqual({ ok: true, findings: [] });
  });

  it("a .github path a prefix explicitly allows is not protected", () => {
    const verdict = checkLaneDiff({
      changedPaths: [
        { path: ".github/workflows/gate.yml", status: "modified" },
      ],
      allowedPathPrefixes: [".github"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("lifting a protected directory does not lift the protected files inside it (review of #129)", () => {
    const paths = [
      "scripts/package.json",
      "scripts/yarn.lock",
      "scripts/.gitattributes",
      "scripts/.gitmodules",
    ];
    const verdict = checkLaneDiff({
      changedPaths: [
        ...paths.map((path) => ({ path, status: "modified" as const })),
        { path: "scripts/tool.sh", status: "modified" },
      ],
      allowedPathPrefixes: ["scripts"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(verdict.findings).toEqual(
      paths.map((path) => ({ path, rule: "protected-path" })),
    );
    const exact = checkLaneDiff({
      changedPaths: [{ path: "scripts/package.json", status: "modified" }],
      allowedPathPrefixes: ["scripts", "scripts/package.json"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(exact).toEqual({ ok: true, findings: [] });
  });

  it("scripts/check-turbo-env.mjs alone is allowed; every other scripts/ path stays protected", () => {
    const only = checkLaneDiff({
      changedPaths: [{ path: "scripts/check-turbo-env.mjs", status: "modified" }],
      allowedPathPrefixes: ["scripts"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(only).toEqual({ ok: true, findings: [] });
    expect(isFixedProtectedPath("scripts/check-turbo-env.mjs")).toBe(false);
    for (const other of [
      "scripts/lane-diff-check.sh",
      "scripts/lane-diff-check.protected",
      "scripts/other.mjs",
      "scripts/bin/x.sh",
    ]) {
      expect(isFixedProtectedPath(other), other).toBe(true);
    }
  });

  it("a rename into scripts/check-turbo-env.mjs still flags its protected source", () => {
    const verdict = checkLaneDiff({
      changedPaths: [
        { path: "scripts/other.mjs", status: "deleted" },
        { path: "scripts/check-turbo-env.mjs", status: "added" },
      ],
      allowedPathPrefixes: ["packages", "scripts/check-turbo-env.mjs"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(verdict.findings).toEqual([
      { path: "scripts/other.mjs", rule: "outside-allowed-paths" },
      { path: "scripts/other.mjs", rule: "protected-path" },
    ]);
  });

  it("a symlink at scripts/check-turbo-env.mjs is still a finding", () => {
    const verdict = checkLaneDiff({
      changedPaths: [
        {
          path: "scripts/check-turbo-env.mjs",
          status: "added",
          addedLines: [{ line: 1, text: "../elsewhere" }],
          isSymlink: true,
        },
      ],
      allowedPathPrefixes: ["scripts/check-turbo-env.mjs"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(verdict.findings).toEqual([
      { path: "scripts/check-turbo-env.mjs", rule: "symlink" },
    ]);
  });

  it("an allow row must be one exact root file with no regex metacharacter beyond an escaped dot", () => {
    const row = (pattern: string, anyDepth = false) => ({ pattern, anyDepth, caseInsensitive: true });
    expect(isValidProtectedAllowRule(row(String.raw`scripts/check-turbo-env\.mjs`))).toBe(true);
    for (const bad of ["scripts/", "scripts/*", "scripts/.*", String.raw`scripts/a|b`, "scripts/a?", "[a]", "(a)", "a+", "a$", "", "!x"]) {
      expect(isValidProtectedAllowRule(row(bad)), bad).toBe(false);
    }
    expect(isValidProtectedAllowRule(row(String.raw`scripts/x\.mjs`, true))).toBe(false);
  });

  it("an absent or empty prefixes list refuses every path (fail closed)", () => {
    for (const allowedPathPrefixes of [[], undefined]) {
      const verdict = checkLaneDiff({
        changedPaths: [{ path: "packages/x/src/a.ts", status: "modified" }],
        ...(allowedPathPrefixes !== undefined ? { allowedPathPrefixes } : {}),
      } as unknown as Parameters<typeof checkLaneDiff>[0]);
      expect(verdict.findings).toEqual([
        { path: "packages/x/src/a.ts", rule: "outside-allowed-paths" },
        { path: "packages/x/src/a.ts", rule: "secret-patterns-missing" },
      ]);
    }
  });

  it("an empty secretPatterns list is a refusal finding, never a silent pass", () => {
    const verdict = checkLaneDiff({
      changedPaths: [
        {
          path: "packages/x/src/a.ts",
          status: "modified",
          addedLines: [{ line: 1, text: "export const a = 2;" }],
        },
      ],
      allowedPathPrefixes: PREFIXES,
      secretPatterns: [],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toEqual([
      { path: "packages/x/src/a.ts", rule: "secret-patterns-missing" },
    ]);
  });
});

describe("checkLaneDiff (hostile input at the boundary)", () => {
  it("emits outside-allowed-paths for null, undefined, and wrong-typed entries without throwing", () => {
    for (const changed of [
      null,
      undefined,
      7,
      "packages/x/src/domain/foo.ts",
      () => true,
      [barrel()],
      { path: 5, status: "modified" },
      { path: BARREL_PATH },
      barrelWithout("path"),
    ]) {
      const verdict = barrelVerdict(changed);
      expect(verdict.ok, JSON.stringify(changed)).toBe(false);
      expect(verdict.findings.some((finding) => finding.rule === "outside-allowed-paths")).toBe(
        true,
      );
    }
  });

  it("emits outside-allowed-paths for a throwing getter on path without running the getter", () => {
    let getterRan = false;
    const hostile = barrel();
    Object.defineProperty(hostile, "path", {
      enumerable: true,
      get() {
        getterRan = true;
        throw new Error("hostile getter");
      },
    });
    let verdict: ReturnType<typeof barrelVerdict> | undefined;
    expect(() => {
      verdict = barrelVerdict(hostile);
    }).not.toThrow();
    // The record is read once, by descriptor, at the boundary: the getter never
    // runs, and the refused record has no readable path, so its label is empty.
    expect(getterRan).toBe(false);
    expect(verdict).toEqual({
      ok: false,
      findings: [{ path: "", rule: "outside-allowed-paths" }],
    });
  });

  it("emits outside-allowed-paths for a throwing getter on status or addedLines without running it", () => {
    for (const field of ["status", "addedLines"]) {
      let getterRan = false;
      const hostile = barrel();
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          getterRan = true;
          throw new Error("hostile getter");
        },
      });
      expect(barrelVerdict(hostile), field).toEqual({
        ok: false,
        findings: [{ path: "", rule: "outside-allowed-paths" }],
      });
      expect(getterRan, field).toBe(false);
    }
  });

  it("emits outside-allowed-paths for a missing or non-status status, under a prefix or not", () => {
    const exactPath = "packages/x/src/domain/foo.ts";
    for (const status of [5, null, "", "renamed", "MODIFIED", ["modified"]]) {
      const verdict = barrelVerdict({ path: exactPath, status }, [exactPath]);
      expect(verdict, String(status)).toEqual({
        ok: false,
        findings: [{ path: exactPath, rule: "outside-allowed-paths" }],
      });
    }
    // A function-valued toString is refused by the decode itself, so the label is empty.
    expect(barrelVerdict({ path: exactPath, status: { toString: () => "modified" } }, [exactPath])).toEqual({
      ok: false,
      findings: [{ path: "", rule: "outside-allowed-paths" }],
    });
    expect(barrelVerdict({ path: exactPath }, [exactPath])).toEqual({
      ok: false,
      findings: [{ path: exactPath, rule: "outside-allowed-paths" }],
    });
    // A barrel with a bad status is neither a barrel nor under a prefix.
    expect(barrelVerdict(barrel({ status: 5 }))).toEqual(OUTSIDE);
    expect(barrelVerdict(barrelWithout("status"))).toEqual(OUTSIDE);
    // Each real status stays accepted under a prefix.
    for (const status of ["added", "modified", "deleted", "untracked"]) {
      expect(barrelVerdict({ path: exactPath, status }, [exactPath]), status).toEqual({
        ok: true,
        findings: [],
      });
    }
  });

  it("emits outside-allowed-paths for a Proxy with a hostile trap", () => {
    const trap = (): never => {
      throw new Error("hostile trap");
    };
    for (const handler of [
      { getPrototypeOf: trap },
      { getOwnPropertyDescriptor: trap },
      { ownKeys: trap },
    ]) {
      let verdict: { ok: boolean; findings: { rule: string }[] } | undefined;
      expect(() => {
        verdict = barrelVerdict(new Proxy(barrel(), handler)) as never;
      }, Object.keys(handler).join(",")).not.toThrow();
      expect(verdict?.ok).toBe(false);
      expect(verdict?.findings.some((finding) => finding.rule === "outside-allowed-paths")).toBe(
        true,
      );
    }
  });

  it("emits outside-allowed-paths for malformed addedLines even when the path is under a prefix", () => {
    const exactPath = "packages/x/src/domain/foo.ts";
    const lines = [{ line: 1, text: "ok" }];
    const sparse = [lines[0] as { line: number; text: string }];
    delete sparse[0];
    // A sparse array is refused by the decode itself, so its label is empty;
    // every other shape decodes and keeps its path as the label.
    const cases: [unknown, string][] = [
      [7, exactPath],
      [true, exactPath],
      [null, exactPath],
      [["plain string"], exactPath],
      [[{ line: 1 }], exactPath],
      [[{ text: "x" }], exactPath],
      [[{ line: "1", text: "x" }], exactPath],
      [{ length: 2 ** 32, 0: { line: 1, text: "x" } }, exactPath],
      [sparse, ""],
    ];
    for (const [addedLines, label] of cases) {
      const changed = { path: exactPath, status: "modified", addedLines };
      expect(barrelVerdict(changed, [exactPath]), String(addedLines)).toEqual({
        ok: false,
        findings: [{ path: label, rule: "outside-allowed-paths" }],
      });
    }
  });

  it("emits outside-allowed-paths for own __proto__, constructor or prototype keys under an allowed prefix", () => {
    const exactPath = "packages/x/src/domain/foo.ts";
    const prefixes = [exactPath];
    expect(
      barrelVerdict({ path: exactPath, status: "modified", addedLines: [{ line: 1, text: "ok" }] }, prefixes),
    ).toEqual({ ok: true, findings: [] });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const onRecord = JSON.parse(
        `{"${key}": {"polluted": true}, "path": "${exactPath}", "status": "modified"}`,
      ) as unknown;
      const onItem = JSON.parse(
        `{"path": "${exactPath}", "status": "modified", "addedLines": [{"${key}": 1, "line": 1, "text": "ok"}]}`,
      ) as unknown;
      const onLaterItem = {
        path: exactPath,
        status: "modified",
        addedLines: [{ line: 1, text: "ok" }, { [key]: 1, line: 2, text: "ok" }],
      };
      for (const changed of [onRecord, onItem, onLaterItem]) {
        expect(barrelVerdict(changed, prefixes), key).toEqual({
          ok: false,
          findings: [{ path: exactPath, rule: "outside-allowed-paths" }],
        });
      }
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("still scans a valid record under a prefix (positive control)", () => {
    const exactPath = "packages/x/src/domain/foo.ts";
    expect(barrelVerdict({ path: exactPath, status: "modified" }, [exactPath])).toEqual({
      ok: true,
      findings: [],
    });
    expect(
      barrelVerdict(barrel(), ["packages/x/src/domain/foo.ts"]),
    ).toEqual({ ok: true, findings: [] });
  });
});

const BARREL_MARKER = "// @generated by @hexagen/sync";
const BARREL_PATH = "packages/x/src/domain/index.ts";

function barrelLines(...texts: string[]): { line: number; text: string }[] {
  return [BARREL_MARKER, ...texts].map((text, i) => ({ line: i + 1, text }));
}

function barrel(overrides: Record<string, unknown> = {}): LaneDiffChangedPath {
  return {
    path: BARREL_PATH,
    status: "modified",
    addedLines: barrelLines("", 'export * from "./foo.js";', 'export * from "./entities/bar.js";'),
    ...overrides,
  } as LaneDiffChangedPath;
}

function barrelWithout(key: string): LaneDiffChangedPath {
  const changed = barrel() as unknown as Record<string, unknown>;
  delete changed[key];
  return changed as unknown as LaneDiffChangedPath;
}

function barrelVerdict(
  changed: unknown,
  allowedPathPrefixes: readonly string[] = ["packages/x/src/domain/foo.ts"],
) {
  return checkLaneDiff({
    changedPaths: [changed as LaneDiffChangedPath],
    allowedPathPrefixes,
    secretPatterns: SCRIPT_PATTERNS,
  });
}

const OUTSIDE = { ok: false, findings: [{ path: BARREL_PATH, rule: "outside-allowed-paths" }] };

describe("isGeneratedBarrel", () => {
  it("accepts a valid generated barrel and each allowed status (positive control)", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    for (const status of ["added", "modified", "untracked"]) {
      expect(isGeneratedBarrel(barrel({ status }))).toBe(true);
    }
    expect(isGeneratedBarrel(barrel({ isSymlink: false }))).toBe(true);
    expect(isGeneratedBarrel(barrel({ path: "index.ts" }))).toBe(true);
    expect(isGeneratedBarrel(barrel({ addedLines: barrelLines() }))).toBe(true);
    expect(isGeneratedBarrel(barrel({ addedLines: barrelLines("  \t", "") }))).toBe(true);
  });

  it("refuses a path whose last segment is not exactly index.ts", () => {
    for (const path of ["packages/x/src/domain/foo.ts", "packages/x/src/domain/index.tsx", "packages/x/src/domain/myindex.ts", "packages/x/index.ts/foo.ts", "packages/x/src/domain/index.ts/"]) {
      expect(isGeneratedBarrel(barrel({ path })), path).toBe(false);
    }
  });

  it("refuses null, undefined, and non-object inputs", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    for (const value of [null, undefined, 0, 7, "index.ts", true, Symbol("x"), () => true, [barrel()]]) {
      expect(isGeneratedBarrel(value as never)).toBe(false);
    }
    expect(isGeneratedBarrel(Object.create({ path: BARREL_PATH }) as never)).toBe(false);
    // A non-plain object (own valid data, foreign prototype) is refused, on the record and on a line item.
    class Foreign {
      path = BARREL_PATH;
      status = "modified";
      addedLines = barrelLines();
    }
    expect(isGeneratedBarrel(new Foreign() as never)).toBe(false);
    class ForeignLine {
      line = 1;
      text = BARREL_MARKER;
    }
    expect(isGeneratedBarrel(barrel({ addedLines: [new ForeignLine()] }))).toBe(false);
    expect(isGeneratedBarrel(Object.assign(Object.create(null), barrel()) as never)).toBe(true);
  });

  it("refuses non-iterable addedLines", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    for (const addedLines of [7, true, {}, { 0: { line: 1, text: BARREL_MARKER } }, "// @generated by @hexagen/sync", null, undefined]) {
      expect(isGeneratedBarrel(barrel({ addedLines })), String(addedLines)).toBe(false);
    }
  });

  it("refuses sparse addedLines arrays with holes", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    const lines = barrelLines("", 'export * from "./foo.js";');
    const holeInMiddle = [...lines];
    delete holeInMiddle[1];
    expect(holeInMiddle).toHaveLength(3);
    expect(isGeneratedBarrel(barrel({ addedLines: holeInMiddle }))).toBe(false);
    const holeAtStart = [...lines];
    delete holeAtStart[0];
    expect(isGeneratedBarrel(barrel({ addedLines: holeAtStart }))).toBe(false);
    const trailingHole = [...lines];
    trailingHole.length = 4;
    expect(isGeneratedBarrel(barrel({ addedLines: trailingHole }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [...lines, undefined] }))).toBe(false);
  });

  it("refuses wrong primitive types on path, status, and addedLines entries", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    expect(isGeneratedBarrel(barrel({ path: 5 }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ status: 5 }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ status: ["modified"] }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ isSymlink: "false" }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ isSymlink: 0 }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: 5 }] }))).toBe(false);
    expect(
      isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: BARREL_MARKER }, { line: "2", text: 'export * from "./foo.js";' }] })),
    ).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: BARREL_MARKER }, { line: 2, text: 7 }] }))).toBe(false);
    // An object that would coerce to a blank line is not a string, and its toString never runs.
    let coerced = false;
    const coercing = {
      toString(): string {
        coerced = true;
        return "";
      },
    };
    expect(
      isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: BARREL_MARKER }, { line: 2, text: coercing }] })),
    ).toBe(false);
    expect(coerced).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1 }] }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ text: BARREL_MARKER }] }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: ["// @generated by @hexagen/sync"] }))).toBe(false);
  });

  it("refuses throwing getter on changed or addedLines item without throwing", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    let getterRan = false;
    const getter = {
      enumerable: true,
      get(): never {
        getterRan = true;
        throw new Error("hostile getter");
      },
    };
    for (const field of ["path", "status", "addedLines", "isSymlink"]) {
      const hostile = barrel();
      Object.defineProperty(hostile, field, getter);
      expect(isGeneratedBarrel(hostile), field).toBe(false);
    }
    for (const field of ["text", "line"]) {
      const item = { line: 1, text: BARREL_MARKER };
      Object.defineProperty(item, field, getter);
      expect(isGeneratedBarrel(barrel({ addedLines: [item] })), field).toBe(false);
    }
    const lines = barrelLines("");
    Object.defineProperty(lines, 1, getter);
    expect(isGeneratedBarrel(barrel({ addedLines: lines }))).toBe(false);
    expect(getterRan).toBe(false);
  });

  it("handles a Proxy wrapping a valid-looking record without throwing", () => {
    // A transparent proxy is read through its traps like any object: the
    // descriptor trap runs and the result is a boolean, never a throw. No trap
    // immunity is claimed for it.
    // The read is direct: only the named own properties are probed, and the
    // key list of the record is never enumerated.
    const seen = new Set<string>();
    let enumerated = false;
    const logging = new Proxy(barrel(), {
      getOwnPropertyDescriptor(target, key) {
        seen.add(String(key));
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      ownKeys(target) {
        enumerated = true;
        return Reflect.ownKeys(target);
      },
    });
    expect(isGeneratedBarrel(logging)).toBe(true);
    expect(enumerated).toBe(false);
    expect([...seen].sort()).toEqual(
      ["__proto__", "addedLines", "constructor", "isSymlink", "path", "prototype", "status"],
    );
    // A property the check does not read is never probed, whatever it holds.
    expect(isGeneratedBarrel(barrel({ unrelated: () => 1 }))).toBe(true);
    const trap = (): never => {
      throw new Error("hostile trap");
    };
    for (const name of ["getOwnPropertyDescriptor", "getPrototypeOf", "has", "ownKeys"] as const) {
      const proxy = new Proxy(barrel(), { [name]: trap });
      expect(() => isGeneratedBarrel(proxy), name).not.toThrow();
    }
    expect(isGeneratedBarrel(new Proxy(barrel(), { getOwnPropertyDescriptor: trap }))).toBe(false);
    expect(isGeneratedBarrel(new Proxy(barrel(), { getPrototypeOf: trap }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: new Proxy(barrelLines(""), { getOwnPropertyDescriptor: trap }) }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [new Proxy({ line: 1, text: BARREL_MARKER }, { getOwnPropertyDescriptor: trap })] }))).toBe(false);
  });

  it("refuses array-like addedLines with lying or enormous length", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    const first = { line: 1, text: BARREL_MARKER };
    expect(isGeneratedBarrel(barrel({ addedLines: { length: 2 ** 32, 0: first } }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: { length: 1, 0: first } }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: { length: Infinity, 0: first } }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: new Array(2 ** 31) }))).toBe(false);
    const lying = [first];
    Object.defineProperty(lying, "length", { value: 3 });
    expect(isGeneratedBarrel(barrel({ addedLines: lying }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [] }))).toBe(false);
  });

  it("refuses prototype-polluting own keys on changed and addedLines items", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const onChanged = JSON.parse(
        `{"${key}": {"polluted": true}, "path": "${BARREL_PATH}", "status": "modified", "addedLines": [{"line": 1, "text": "${BARREL_MARKER}"}]}`,
      ) as unknown;
      expect(isGeneratedBarrel(onChanged as never), key).toBe(false);
      const onItem = JSON.parse(
        `{"path": "${BARREL_PATH}", "status": "modified", "addedLines": [{"${key}": 1, "line": 1, "text": "${BARREL_MARKER}"}]}`,
      ) as unknown;
      expect(isGeneratedBarrel(onItem as never), key).toBe(false);
      const onLaterItem = barrel({
        addedLines: [{ line: 1, text: BARREL_MARKER }, { [key]: 1, line: 2, text: "" }],
      });
      expect(isGeneratedBarrel(onLaterItem), key).toBe(false);
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("handles large valid barrel within linear bound", () => {
    const exports = Array.from({ length: 20_000 }, (_, i) => `export * from "./m${i}.js";`);
    expect(isGeneratedBarrel(barrel({ addedLines: barrelLines(...exports) }))).toBe(true);
    expect(isGeneratedBarrel(barrel({ addedLines: barrelLines(...exports, "const a = 1;") }))).toBe(false);
  });

  it("refuses a missing marker, a marker on line 2, and any non-export statement", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    const exportLine = 'export * from "./foo.js";';
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: exportLine }] }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: "" }, { line: 2, text: BARREL_MARKER }] }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ addedLines: [{ line: 1, text: `${BARREL_MARKER} ` }] }))).toBe(false);
    for (const text of [
      "const a = 1;",
      'export * from "../x.js";',
      'export * from "./a/../x.js";',
      'export * from "./a//x.js";',
      'export * from "./x.ts";',
      'export * from "x.js";',
      'export { a } from "./x.js";',
      'export * from "./x.js"; const a = 1;',
      ' export * from "./x.js";',
      'export * from "./x y.js";',
      BARREL_MARKER,
    ]) {
      expect(isGeneratedBarrel(barrel({ addedLines: barrelLines(exportLine, text) })), text).toBe(false);
    }
  });

  it("refuses a deleted barrel, a symlink barrel, and a missing status or addedLines", () => {
    expect(isGeneratedBarrel(barrel())).toBe(true);
    expect(isGeneratedBarrel(barrel({ status: "deleted" }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ status: "renamed" }))).toBe(false);
    expect(isGeneratedBarrel(barrel({ isSymlink: true }))).toBe(false);
    expect(isGeneratedBarrel(barrelWithout("addedLines"))).toBe(false);
    expect(isGeneratedBarrel(barrel({ status: "untracked", addedLines: undefined }))).toBe(false);
    expect(isGeneratedBarrel(barrelWithout("status"))).toBe(false);
  });
});

describe("checkLaneDiff (generated barrels)", () => {
  it("allows a generated barrel index.ts one level above a file or directory prefix", () => {
    const clean = { ok: true, findings: [] };
    expect(barrelVerdict(barrel(), ["packages/x/src/domain/foo.ts"])).toEqual(clean);
    expect(barrelVerdict(barrel(), ["packages/x/src/domain/entities"])).toEqual(clean);
    expect(barrelVerdict(barrel(), ["packages/x/src/domain/entities/"])).toEqual(clean);
    expect(barrelVerdict(barrel({ status: "untracked" }), ["packages/x/src/domain/foo.ts"])).toEqual(clean);
    expect(barrelVerdict(barrel({ path: "index.ts" }), ["foo.ts"])).toEqual({ ok: true, findings: [] });
    // One of several prefixes is enough, and a barrel inside a prefix directory passes as ever.
    expect(barrelVerdict(barrel(), ["apps/cli", "packages/x/src/domain/foo.ts"])).toEqual(clean);
    expect(barrelVerdict(barrel(), ["packages/x/src"])).toEqual(clean);
  });

  it("refuses a generated barrel in a sibling directory or two levels above the prefix", () => {
    for (const prefix of [
      "packages/x/src/application/foo.ts",
      "packages/x/src/domain/entities/deep/foo.ts",
      "packages/x/src/domain/entities/deep",
      "packages/x/src/other",
      "packages/x/lib/foo.ts",
      "packages/y/src/domain/foo.ts",
    ]) {
      expect(barrelVerdict(barrel(), [prefix]), prefix).toEqual(OUTSIDE);
    }
  });

  it("refuses a generated root index.ts when allowedPathPrefixes contains only empty string", () => {
    for (const prefixes of [[""], ["  "], ["/"], []]) {
      expect(barrelVerdict(barrel({ path: "index.ts" }), prefixes)).toEqual({
        ok: false,
        findings: [{ path: "index.ts", rule: "outside-allowed-paths" }],
      });
    }
    expect(barrelVerdict(barrel(), [""])).toEqual(OUTSIDE);
  });

  it("refuses hand-written or malformed index.ts barrels", () => {
    const exportLine = 'export * from "./foo.js";';
    const lines = (...texts: string[]) => texts.map((text, i) => ({ line: i + 1, text }));
    for (const addedLines of [
      lines(exportLine),
      lines("", BARREL_MARKER, exportLine),
      lines(BARREL_MARKER, "const a = 1;"),
      lines(BARREL_MARKER, 'export * from "../x.js";'),
      lines(BARREL_MARKER, 'export * from "./a//x.js";'),
    ]) {
      expect(barrelVerdict(barrel({ addedLines }))).toEqual(OUTSIDE);
    }
  });

  it("refuses a barrel with missing addedLines or deleted status", () => {
    expect(barrelVerdict(barrelWithout("addedLines"))).toEqual(OUTSIDE);
    // An own `undefined` value is refused by the decode itself, so the label is empty.
    expect(barrelVerdict(barrel({ status: "untracked", addedLines: undefined }))).toEqual({
      ok: false,
      findings: [{ path: "", rule: "outside-allowed-paths" }],
    });
    expect(barrelVerdict(barrel({ status: "untracked", addedLines: [] }))).toEqual(OUTSIDE);
    expect(barrelVerdict(barrel({ status: "deleted" }))).toEqual(OUTSIDE);
    expect(barrelVerdict({ path: BARREL_PATH, status: "deleted" })).toEqual(OUTSIDE);
  });

  it("refuses a symlink barrel", () => {
    expect(barrelVerdict(barrel({ isSymlink: true }))).toEqual({
      ok: false,
      findings: [
        { path: BARREL_PATH, rule: "outside-allowed-paths" },
        { path: BARREL_PATH, rule: "symlink" },
      ],
    });
  });

  it("emits outside-allowed-paths for wrong-typed or polluted barrel shapes", () => {
    expect(barrelVerdict(barrel())).toEqual({ ok: true, findings: [] });
    for (const changed of [
      barrel({ addedLines: [{ line: 1, text: 5 }] }),
      barrel({ addedLines: [{ line: "1", text: BARREL_MARKER }] }),
      JSON.parse(
        `{"constructor": 1, "path": "${BARREL_PATH}", "status": "modified", "addedLines": [{"line": 1, "text": "${BARREL_MARKER}"}]}`,
      ),
    ]) {
      expect(barrelVerdict(changed)).toEqual(OUTSIDE);
    }
    // A non-boolean isSymlink is not a barrel; Rule 4 still reports it as truthy.
    expect(barrelVerdict(barrel({ isSymlink: "false" })).findings).toContainEqual({
      path: BARREL_PATH,
      rule: "outside-allowed-paths",
    });
  });

  it("still scans generated barrels for secret-pattern findings", () => {
    const changed = barrel({ addedLines: barrelLines(`export * from "./${tok}.js";`) });
    expect(isGeneratedBarrel(changed)).toBe(true);
    expect(barrelVerdict(changed)).toEqual({
      ok: false,
      findings: [{ path: BARREL_PATH, line: 2, rule: "secret-pattern:github-token" }],
    });
  });

  it("does not lift protected-path for a generated barrel under a protected directory", () => {
    const changed = barrel({ path: "scripts/index.ts" });
    expect(barrelVerdict(changed, ["scripts/foo.ts"]).findings).toEqual([
      { path: "scripts/index.ts", rule: "protected-path" },
    ]);
  });
});

describe("validateAllowedPathPrefix (brief prepare)", () => {
  it("accepts ordinary relative prefixes", () => {
    for (const prefix of [
      "packages/x/src",
      "docs",
      "README.md",
      "packages/x/",
    ]) {
      expect(validateAllowedPathPrefix(prefix)).toBeNull();
    }
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["absolute path", "/etc/passwd"],
    ["parent traversal", "packages/../.."],
    ["leading dot-dot", "../escape"],
    ["git plumbing", ".git"],
    ["git plumbing subdir", ".git/hooks/pre-commit"],
    ["lane plumbing", ".lane"],
    ["lane plumbing subdir", ".lane/brief.md"],
  ])("refuses %s (%j)", (_label, prefix) => {
    expect(validateAllowedPathPrefix(prefix)).not.toBeNull();
  });

  it("refuses a reserved folder in any spelling and at any depth", () => {
    for (const prefix of [
      "./.git",
      ".//.git",
      ".GIT",
      "./.lane/brief.md",
      ".Lane",
      "packages/x/.git",
      "packages/x/.LANE/notes",
    ]) {
      expect(validateAllowedPathPrefix(prefix)).toBe(
        `allowedPathPrefixes entry must not name .git or .lane: ${prefix}`,
      );
    }
  });

  it("refuses a prefix that names the whole tree", () => {
    for (const prefix of [".", "./", ".//", "./."]) {
      expect(validateAllowedPathPrefix(prefix)).toBe(
        `allowedPathPrefixes entry must not name the whole tree: ${prefix}`,
      );
    }
  });

  it("keeps an ordinary prefix with a dot folder", () => {
    for (const prefix of [
      ".github",
      "./.github/workflows",
      "packages//x/./src",
      ".gitignore",
      "docs/.lanes",
    ]) {
      expect(validateAllowedPathPrefix(prefix)).toBeNull();
    }
  });
});

describe("pathUnderPrefix", () => {
  it("matches the prefix itself and anything under it, never a sibling", () => {
    expect(pathUnderPrefix("packages/x", "packages/x")).toBe(true);
    expect(pathUnderPrefix("packages/x/src/a.ts", "packages/x")).toBe(true);
    expect(pathUnderPrefix("packages/x/src/a.ts", "packages/x/")).toBe(true);
    expect(pathUnderPrefix("packages/xtra/a.ts", "packages/x")).toBe(false);
  });
});

describe("checkLaneDiff (policy additions are never lifted, O14d1 S3)", () => {
  it("a policy-protected path applies even when the brief explicitly allows the fixed protected prefix", () => {
    const verdict = checkLaneDiff({
      changedPaths: [{ path: ".github/workflows/ci.yml", status: "modified" }],
      allowedPathPrefixes: [".github"],
      policyProtectedPaths: [".github/workflows/"],
      secretPatterns: SCRIPT_PATTERNS,
    });
    expect(verdict.findings).toEqual([
      { path: ".github/workflows/ci.yml", rule: "protected-path" },
    ]);
  });
});

describe("isFixedProtectedPath (script parity, O14d1)", () => {
  function hasShAndGit(): boolean {
    for (const [cmd, args] of [
      ["sh", ["-c", "exit 0"]],
      ["git", ["--version"]],
    ] as const) {
      const res = spawnSync(cmd, args, { stdio: "ignore" });
      if (res.error || res.status !== 0) return false;
    }
    return true;
  }

  /**
   * Partition fixture paths into batches where no two paths in the same batch
   * collide case-insensitively on any path prefix, so case-insensitive volumes
   * (macOS APFS) keep the exact casing of every fixture path.
   */
  function partitionCaseSafe(paths: readonly string[]): string[][] {
    const batches: {
      paths: string[];
      prefixes: Map<string, string>;
      files: Set<string>;
    }[] = [];
    for (const relPath of paths) {
      const parts = relPath.split("/");
      const prefixes: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        prefixes.push(parts.slice(0, i + 1).join("/"));
      }
      let placed = false;
      for (const batch of batches) {
        const collides = prefixes.some((p) => {
          const lower = p.toLowerCase();
          if (batch.files.has(lower)) return true;
          const existing = batch.prefixes.get(lower);
          if (existing === undefined) return false;
          return p === relPath || existing !== p;
        });
        if (!collides) {
          for (const p of prefixes) {
            batch.prefixes.set(p.toLowerCase(), p);
          }
          batch.files.add(relPath.toLowerCase());
          batch.paths.push(relPath);
          placed = true;
          break;
        }
      }
      if (!placed) {
        const prefixMap = new Map<string, string>();
        for (const p of prefixes) {
          prefixMap.set(p.toLowerCase(), p);
        }
        batches.push({
          paths: [relPath],
          prefixes: prefixMap,
          files: new Set([relPath.toLowerCase()]),
        });
      }
    }
    return batches.map((b) => b.paths);
  }

  /**
   * Write the fixture paths as files into temporary git repository batches,
   * run the real `sh scripts/lane-diff-check.sh <repo>`, and collect its
   * `protected: <path>` lines.
   */
  function runRealScriptProtectedSet(paths: readonly string[]): Set<string> {
    const scriptPath = path.join(repoRoot(), "scripts", "lane-diff-check.sh");
    const protectedSet = new Set<string>();
    for (const batch of partitionCaseSafe(paths)) {
      const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "ldc-parity-"));
      try {
        execFileSync("git", ["init", "-q", "."], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        execFileSync("git", ["config", "core.excludesFile", "/dev/null"], {
          cwd: tmpRepo,
          stdio: "ignore",
        });
        for (const relPath of batch) {
          const fullPath = path.join(tmpRepo, relPath);
          mkdirSync(path.dirname(fullPath), { recursive: true });
          writeFileSync(fullPath, "x\n");
        }
        const res = spawnSync("sh", [scriptPath, tmpRepo], {
          encoding: "utf8",
        });
        expect([0, 1]).toContain(res.status);
        for (const outLine of (res.stdout ?? "").split("\n")) {
          const match = /^protected: (.+)$/.exec(outLine);
          if (match) {
            protectedSet.add(match[1]);
          }
        }
      } finally {
        rmSync(tmpRepo, { recursive: true, force: true });
      }
    }
    return protectedSet;
  }

  /**
   * Shared fixture for the shell/domain parity: every protected rule against
   * root and nested paths, case variants, and non-protected look-alikes
   * (L1b item 4, fix-1).
   */
  const PROTECTED_FIXTURE: readonly [string, boolean][] = [
    // Yarn/npm/manifest at any depth, case-insensitively (L1b item 1, fix-1).
    [".yarnrc", true],
    ["packages/x/.yarnrc", true],
    [".yarnrc.yml", true],
    [".Yarnrc.yml", true],
    ["packages/app/.yarnrc.yml", true],
    [".npmrc", true],
    [".NPMRC", true],
    ["packages/x/.npmrc", true],
    [".yarn/plugins/plugin.js", true],
    [".Yarn/plugins/x", true],
    [".yarn/releases/yarn.cjs", true],
    [".yarn/patches/pkg.patch", true],
    [".pnp.cjs", true],
    [".PNP.cjs", true],
    [".pnp.loader.mjs", true],
    ["package.json", true],
    ["Package.json", true],
    ["packages/x/package.json", true],
    ["packages/a/b/c/package.json", true],
    ["node_modules/pkg/package.json", false],
    ["packages/x/node_modules/y/package.json", false],
    ["node_modules/AGENTS.md", true],
    ["packages/app/node_modules/.cursorrules", true],
    ["node_modules/x/.yarnrc", true],
    ["node_modules/x/.gitattributes", true],
    ["mypackage.jsonc", false],
    ["package.jsonc", false],
    ["yarn.lock", true],
    ["packages/x/yarn.lock", true],
    ["package-lock.json", true],
    ["packages/x/package-lock.json", true],
    ["pnpm-lock.yaml", true],
    // Agent instruction and tool files at any depth, case-insensitively (L1b item 2).
    ["AGENTS.md", true],
    ["packages/app/AGENTS.md", true],
    ["packages/app/agents.md", true],
    ["CLAUDE.md", true],
    ["packages/app/CLAUDE.md", true],
    ["CLAUDE.local.md", true],
    ["packages/app/claude.local.md", true],
    ["GEMINI.md", true],
    ["packages/app/gemini.md", true],
    [".mcp.json", true],
    ["packages/app/.mcp.json", true],
    [".cursor/rules.mdc", true],
    ["packages/app/.cursor/rules.mdc", true],
    [".cursorrules", true],
    ["packages/app/.cursorrules", true],
    [".windsurfrules", true],
    ["packages/app/.WindsurfRules", true],
    [".github/copilot-instructions.md", true],
    ["packages/app/.github/copilot-instructions.md", true],
    [".vscode/tasks.json", true],
    ["packages/app/.vscode/launch.json", true],
    [".envrc", true],
    ["packages/app/.envrc", true],
    [".husky/pre-commit", true],
    ["packages/app/.husky/pre-commit", false],
    ["Makefile", true],
    ["makefile", true],
    ["GNUmakefile", true],
    ["packages/app/Makefile", false],
    // Git plumbing and the existing root-only classes.
    [".gitattributes", true],
    ["packages/x/.gitattributes", true],
    [".gitmodules", true],
    ["packages/x/.gitmodules", true],
    [".github/workflows/ci.yml", true],
    ["packages/app/.github/workflows/ci.yml", false],
    [".claude/settings.json", true],
    ["packages/app/.claude/settings.json", true],
    [".opencode/opencode.json", true],
    ["opencode.json", true],
    ["opencode.jsonc", true],
    ["OpenCode.JSON5", true],
    [".gemini/settings.json", true],
    [".agents/x.json", true],
    [".agy/lane.txt", true],
    [".lane/brief.md", true],
    ["bin/tool.sh", true],
    ["scripts/tool.sh", true],
    ["scripts/check-turbo-env.mjs", false],
    [`scripts/Check-Turbo-Env.${["M", "JS"].join("")}`, false],
    ["scripts/check-turbo-env.mjs.bak", true],
    ["scripts/other.mjs", true],
    ["scripts/lane-diff-check.sh", true],
    ["scripts/lane-diff-check.protected", true],
    ["scripts/bin/x.sh", true],
    ["scripts/sub/check-turbo-env.mjs", true],
    ["packages/x/scripts/check-turbo-env.mjs", false],
    [".architecture/manifest.yaml", true],
    ["deploy/x.yaml", true],
    ["installation/config.yaml", true],
    ["Dockerfile", true],
    ["packages/app/Dockerfile", false],
    // Toolchain configuration at any depth, and the dependency and build-tree exemption.
    ["vitest.config.ts", true],
    ["packages/x/vitest.config.ts", true],
    ["packages/x/VITEST.CONFIG.TS", true],
    ["vitest.config.mts", true],
    ["packages/x/vitest.config.mts", true],
    ["packages/x/VITEST.CONFIG.MTS", true],
    ["vitest.workspace.ts", true],
    ["packages/x/vitest.workspace.ts", true],
    ["packages/x/VITEST.WORKSPACE.TS", true],
    ["vitest.timeout.ts", true],
    ["packages/x/vitest.timeout.ts", true],
    ["packages/x/VITEST.TIMEOUT.TS", true],
    ["vitest.workers.ts", true],
    ["packages/x/vitest.workers.ts", true],
    ["packages/x/VITEST.WORKERS.TS", true],
    ["vitest.global-tmp.ts", true],
    ["packages/x/vitest.global-tmp.ts", true],
    ["packages/x/VITEST.GLOBAL-TMP.TS", true],
    ["eslint.config.js", true],
    ["packages/x/eslint.config.js", true],
    ["packages/x/ESLINT.CONFIG.JS", true],
    ["eslint.config.mjs", true],
    ["packages/x/eslint.config.mjs", true],
    ["packages/x/ESLINT.CONFIG.MJS", true],
    [".eslintrc", true],
    ["packages/x/.eslintrc", true],
    ["packages/x/.ESLINTRC", true],
    [".eslintrc.json", true],
    ["packages/x/.eslintrc.json", true],
    ["packages/x/.ESLINTRC.JSON", true],
    ["tsconfig.json", true],
    ["packages/x/tsconfig.json", true],
    ["packages/x/TSCONFIG.JSON", true],
    ["tsconfig.base.json", true],
    ["packages/x/tsconfig.base.json", true],
    ["packages/x/TSCONFIG.BASE.JSON", true],
    ["tsconfig.build.json", true],
    ["packages/x/tsconfig.build.json", true],
    ["packages/x/TSCONFIG.BUILD.JSON", true],
    [".env", true],
    ["packages/x/.env", true],
    ["packages/x/.ENV", true],
    [".env.local", true],
    ["packages/x/.env.local", true],
    ["packages/x/.ENV.LOCAL", true],
    [".nvmrc", true],
    ["packages/x/.nvmrc", true],
    ["packages/x/.NVMRC", true],
    [".node-version", true],
    ["packages/x/.node-version", true],
    ["packages/x/.NODE-VERSION", true],
    ["lefthook.yml", true],
    ["packages/x/lefthook.yml", true],
    ["packages/x/LEFTHOOK.YML", true],
    ["jest.config.ts", true],
    ["packages/x/jest.config.ts", true],
    ["packages/x/JEST.CONFIG.TS", true],
    ["playwright.config.ts", true],
    ["vite.config.ts", true],
    ["packages/x/vite.config.mts", true],
    ["packages/x/Vite.Config.JS", true],
    ["packages/x/node_modules/vite.config.ts", false],
    [".architecture/layout.yaml", true],
    [".architecture/tsconfig.lint.json", true],
    ["packages/x/.architecture/layout.yaml", true],
    ["packages/x/.ARCHITECTURE/LAYOUT.YAML", true],
    ["packages/x/.architecture/tsconfig.lint.json", true],
    ["packages/x/node_modules/y/.architecture/layout.yaml", false],
    ["packages/x/.architecture/layout.yaml.bak", false],
    ["packages/x/playwright.config.ts", true],
    ["packages/x/PLAYWRIGHT.CONFIG.TS", true],
    [".env.example", true],
    ["packages/x/.env.local", true],
    ["packages/x/tsconfig/sub.json", false],
    ["packages/x/tsconfig.json.bak", false],
    ["packages/x/vitest.timeout.tsx", false],
    ["packages/x/lefthook.yaml", false],
    ["node_modules/x/tsconfig.json", false],
    ["apps/api/.nitro/types/tsconfig.json", false],
    ["node_modules/x/.eslintrc", false],
    ["packages/x/dist/vitest.config.ts", false],
    ["packages/x/coverage/.env", false],
    ["apps/web/.next/.env.local", false],
    ["apps/x/.turbo/jest.config.js", false],
    ["apps/x/.output/server/tsconfig.json", false],
    // Other protected files stay protected under the build trees.
    ["packages/x/dist/.yarnrc", true],
    ["apps/web/.next/AGENTS.md", true],
    ["apps/api/.nitro/.npmrc", true],
    ["apps/x/.turbo/.yarnrc", true],
    ["apps/x/.output/CLAUDE.md", true],
    ["packages/x/coverage/.npmrc", true],
    // Look-alikes.
    ["docs/claude.md.txt", false],
    ["docs/claude.md", true],
    ["myAGENTS.md.bak", false],
    ["packages/app/CLAUDE.md.backup", false],
  ];

  it("the exported table matches scripts/lane-diff-check.protected row for row", () => {
    const ruleFile = path.join(
      repoRoot(),
      "scripts",
      "lane-diff-check.protected",
    );
    const allRows = readFileSync(ruleFile, "utf8")
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        return trimmed !== "" && !trimmed.startsWith("#");
      });
    const allowRows = allRows
      .filter((line) => line.startsWith("!"))
      .map((line) => {
        const [pattern, anyDepth, caseInsensitive] = line.slice(1).split("\t");
        return [pattern, Number(anyDepth), Number(caseInsensitive)];
      });
    expect(PROTECTED_ALLOW_RULES.every(isValidProtectedAllowRule)).toBe(true);
    expect(
      PROTECTED_ALLOW_RULES.map((rule) => [
        rule.pattern,
        rule.anyDepth ? 1 : 0,
        rule.caseInsensitive ? 1 : 0,
      ]),
    ).toEqual(allowRows);
    const rows = allRows
      .filter((line) => !line.startsWith("!"))
      .map((line) => {
        const fields = line.split("\t");
        expect(fields).toHaveLength(3);
        const [pattern, anyDepth, caseInsensitive] = fields;
        expect(Number(caseInsensitive)).toBe(1);
        return [pattern, Number(anyDepth), Number(caseInsensitive)];
      });
    expect(rows.length).toBeGreaterThanOrEqual(35);
    expect(
      PROTECTED_PATH_RULES.map((rule) => [
        rule.pattern,
        rule.anyDepth ? 1 : 0,
        rule.caseInsensitive ? 1 : 0,
      ]),
    ).toEqual(rows);
  });

  const readShellScript = (): string =>
    readFileSync(
      path.join(repoRoot(), "scripts", "lane-diff-check.sh"),
      "utf8",
    );

  it("BUILD_EXEMPT_PATTERNS matches scripts/lane-diff-check.sh is_toolchain_rule and every entry is in PROTECTED_PATH_RULES", () => {
    const body = /^is_toolchain_rule\(\) \{$([\s\S]*?)^\}$/m.exec(
      readShellScript(),
    )?.[1];
    expect(body).toBeDefined();
    const arm = /^\s*('.+')\) return 0 ;;$/m.exec(body ?? "")?.[1];
    expect(arm).toBeDefined();
    const shellPatterns = Array.from(
      (arm ?? "").matchAll(/'([^']+)'/g),
      (match) => match[1],
    );
    expect(shellPatterns.length).toBeGreaterThan(0);
    expect([...shellPatterns].sort()).toEqual(
      [...BUILD_EXEMPT_PATTERNS].sort(),
    );
    for (const pattern of BUILD_EXEMPT_PATTERNS) {
      const rules = PROTECTED_PATH_RULES.filter(
        (rule) => rule.pattern === pattern,
      );
      expect(rules.length, pattern).toBeGreaterThan(0);
      expect(
        rules.every((rule) => rule.anyDepth),
        pattern,
      ).toBe(true);
    }
  });

  it("BUILD_EXEMPT_TREES matches scripts/lane-diff-check.sh build-tree exemption", () => {
    const found = Array.from(
      readShellScript().matchAll(
        /grep -aEiv '\^\[0-9\]\+:\(\.\*\/\)\?\(([^()']+)\)\/'/g,
      ),
      (match) => match[1],
    );
    expect(found).toHaveLength(1);
    const shellTrees = (found[0] ?? "")
      .split("|")
      .map((tree) => tree.replaceAll("\\.", "."));
    expect(shellTrees.length).toBeGreaterThan(0);
    expect(shellTrees).toEqual(BUILD_EXEMPT_TREES);
  });

  it.skipIf(!hasShAndGit())(
    "shell and domain reach the same verdict on the shared fixture list (L1b item 4)",
    () => {
      expect(PROTECTED_FIXTURE.length).toBeGreaterThanOrEqual(40);
      const shellProtected = runRealScriptProtectedSet(
        PROTECTED_FIXTURE.map(([relPath]) => relPath),
      );
      for (const [relPath, expected] of PROTECTED_FIXTURE) {
        const ts = isFixedProtectedPath(relPath);
        const shell = shellProtected.has(relPath);
        expect({ path: relPath, ts, shell }).toEqual({
          path: relPath,
          ts: expected,
          shell: expected,
        });
      }
    },
    // It runs the real script over 40+ paths in a temporary repository: about 8 s under load.
    60_000,
  );

  it("also covers the plan's additions, case-variant yarn/npm/package rules, and non-package.json rules under node_modules", () => {
    for (const sample of [
      ".git/hooks/pre-commit",
      "installation/config.yaml",
      "package-lock.json",
      "pnpm-lock.yaml",
      ".lane/brief.md",
      ".Claude/settings.json",
      "packages/app/.claude/settings.json",
      "packages/app/.OpenCode/opencode.json",
      "opencode.jsonc",
      "packages/app/opencode.jsonc",
      "OpenCode.JSON5",
      "Package.json",
      ".Yarnrc.yml",
      ".NPMRC",
      ".PNP.cjs",
      ".Yarn/plugins/x",
      "node_modules/AGENTS.md",
      "packages/app/node_modules/.cursorrules",
      "node_modules/x/.yarnrc",
      "node_modules/x/.gitattributes",
    ]) {
      expect(isFixedProtectedPath(sample), sample).toBe(true);
    }
    for (const allowed of [
      // ASCII-only folding, as the shell's grep -i under LC_ALL=C: U+017F (long s) is not "s".
      ".hu\u017Fky/pre-commit",
      "foo/.git/config",
      "node_modules/pkg/package.json",
      "packages/x/node_modules/y/package.json",
    ]) {
      expect(isFixedProtectedPath(allowed), allowed).toBe(false);
    }
  });

  it("a supplied regex carrying the g flag still matches on every line", () => {
    // With `g` kept, lastIndex would survive across `.test()` calls and the
    // second line would silently be skipped.
    const verdict = check(
      [
        {
          path: "packages/x/src/a.ts",
          status: "modified",
          addedLines: [
            { line: 1, text: `const t = "${tok}";` },
            { line: 2, text: `const u = "${tok}";` },
          ],
        },
      ],
      {
        secretPatterns: [
          { name: "github-token", regex: /gh[pousr]_[A-Za-z0-9]{20,}/g },
        ],
      },
    );
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:github-token",
      },
    ]);
  });
});

describe("checkLaneDiff (KF-27: base-line allowance, symlinks, helper config keys)", () => {
  it("a hit on a line the base already had is excused", () => {
    const fixture = `const fixture = "${tok}";`;
    // Without a known base the same content fails.
    const withoutBase = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [
          { line: 1, text: "export const a = 2;" },
          { line: 2, text: fixture },
        ],
      },
    ]);
    expect(withoutBase.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:github-token",
      },
    ]);
    // The base already held that exact line: excused.
    const excused = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [
          { line: 1, text: "export const a = 2;" },
          { line: 2, text: fixture },
        ],
        baseLines: ["export const a = 1;", fixture],
      },
    ]);
    expect(excused).toEqual({ ok: true, findings: [] });
  });

  it("a second copy beyond the base count fails on the copy's line", () => {
    const fixture = `const fixture = "${tok}";`;
    const verdict = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [
          { line: 1, text: fixture },
          { line: 2, text: fixture },
        ],
        baseLines: [fixture],
      },
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a changed line the base had in a different form is not excused", () => {
    const verdict = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [{ line: 1, text: `const t = "${tok}";` }],
        baseLines: [`const t = "${tok}" // different text`],
      },
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("baseLines null excuses nothing (fail closed: unknown base)", () => {
    const fixture = `const fixture = "${tok}";`;
    const verdict = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [{ line: 1, text: fixture }],
        baseLines: null,
      },
    ]);
    expect(verdict.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 1,
        rule: "secret-pattern:github-token",
      },
    ]);
  });

  it("a line hit by two patterns is excused or not as one line", () => {
    // One line matching two patterns, base has it once: one excusal.
    // The password value is built at runtime so this file holds no credential-shaped literal.
    const pw = ["hunter2", "hunter2"].join("");
    const both = `const t = "${tok}"; password = "${pw}";`;
    const excused = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [{ line: 1, text: both }],
        baseLines: [both],
      },
    ]);
    expect(excused).toEqual({ ok: true, findings: [] });
    // The base has it once but the file carries it twice: the second copy
    // fails once per pattern, on the copy's line.
    const secondCopy = check([
      {
        path: "packages/x/src/a.ts",
        status: "modified",
        addedLines: [
          { line: 1, text: both },
          { line: 2, text: both },
        ],
        baseLines: [both],
      },
    ]);
    expect(secondCopy.findings).toEqual([
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:github-token",
      },
      {
        path: "packages/x/src/a.ts",
        line: 2,
        rule: "secret-pattern:password-assignment",
      },
    ]);
  });

  it("a changed path that is a symbolic link is a symlink finding even when its target stays inside the worktree", () => {
    const verdict = check([
      {
        path: "packages/x/src/link.ts",
        status: "added",
        addedLines: [{ line: 1, text: "../other.ts" }],
        isSymlink: true,
      },
    ]);
    expect(verdict.findings).toEqual([
      { path: "packages/x/src/link.ts", rule: "symlink" },
    ]);
  });

  it("helper config keys produce one finding each, deduplicated, with no value", () => {
    const verdict = check([
      { path: "packages/x/src/a.ts", status: "modified" },
    ], {
      helperConfigKeys: [
        "credential.<sub>.helper",
        "core.fsmonitor",
        "credential.<sub>.helper",
      ],
    });
    expect(verdict.findings).toEqual([
      { path: ".git/config", rule: "git-config-helper:credential.<sub>.helper" },
      { path: ".git/config", rule: "git-config-helper:core.fsmonitor" },
    ]);
  });
});

describe("diffCheckRefusalOf", () => {
  // The detector is a required argument; tests that are not about hostile
  // input pass an accurate real one rather than a neutral stub.
  const diffCheckRefusalOf = (
    results: Parameters<typeof diffCheckRefusalOfWith>[0],
    detector: (value: unknown) => boolean = (value) => types.isProxy(value),
  ) => diffCheckRefusalOfWith(results, detector);
  const record = (kind: string, verdict: string, detail: string) => ({
    name: kind,
    kind,
    verdict,
    detail,
  });
  const failing = (detail: string) => [
    record("commit", "pass", "HEAD is the candidate commit"),
    record("diff-check", "fail", detail),
    record("command 1: yarn build", "skipped", "skipped (diff-check)"),
  ];
  const VALID = "2 finding(s): a/b.ts outside-allowed-paths; c.ts:4 secret-pattern:token";
  const EXPECTED_VALID = {
    findings: [
      { path: "a/b.ts", rule: "outside-allowed-paths" },
      { path: "c.ts", rule: "secret-pattern:token" },
    ],
    code: "diff-check-outside-allowed-paths",
  };

  it("parses a failing diff-check detail into path and rule findings and a journal reason code", () => {
    expect(diffCheckRefusalOf(failing(VALID))).toEqual(EXPECTED_VALID);
    expect(diffCheckRefusalOf(failing("1 finding(s): dir with space/x.ts:12 key"))).toEqual({
      findings: [{ path: "dir with space/x.ts", rule: "key" }],
      code: "diff-check-key",
    });
    expect(diffCheckRefusalOf(failing("1 finding(s): x.ts Secret_Pattern:AWS"))?.code).toBe(
      "diff-check-secret-pattern-aws",
    );
    const long = diffCheckRefusalOf(failing("1 finding(s): x.ts " + "r".repeat(200)));
    expect(long?.code).toHaveLength(64);
    expect(long?.code).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });

  it("keeps a path containing the entry separator whole through the encode, join and parse round trip", () => {
    const hostilePath = "outside; packages/owned/file.ts";
    const detail = `2 finding(s): ${encodeDiffCheckPath(hostilePath)}:7 outside-allowed-paths; ${encodeDiffCheckPath("100%; x.ts")} rule-b`;
    expect(detail).not.toContain("outside; ");
    expect(diffCheckRefusalOf(failing(detail))).toEqual({
      findings: [
        { path: hostilePath, rule: "outside-allowed-paths" },
        { path: "100%; x.ts", rule: "rule-b" },
      ],
      code: "diff-check-outside-allowed-paths",
    });
    expect(diffCheckRefusalOf(failing(`1 finding(s): ${encodeDiffCheckPath("report:2026")} rule`))?.findings).toEqual([
      { path: "report:2026", rule: "rule" },
    ]);
    for (const path of ["a; b", "%3B", "%25%3B;", "plain/x.ts", "a%b", "r:12", "%3A:"]) {
      expect(decodeDiffCheckPath(encodeDiffCheckPath(path))).toBe(path);
    }
    expect(encodeDiffCheckPath("a; b%")).toBe("a%3B b%25");
    expect(encodeDiffCheckPath("r:12")).toBe("r%3A12");
  });

  it("drops unparseable entries but keeps the valid ones", () => {
    expect(diffCheckRefusalOf(failing("3 finding(s): norule; :9 x; ok.ts rule-a"))).toEqual({
      findings: [{ path: "ok.ts", rule: "rule-a" }],
      code: "diff-check-rule-a",
    });
  });

  it("stops after 10 findings and keeps the first ten in order", () => {
    const entries = Array.from({ length: 15 }, (_, i) => `f${i}.ts rule-${i}`);
    const parsed = diffCheckRefusalOf(failing(`15 finding(s): ${entries.join("; ")}`));
    expect(parsed?.findings).toEqual(
      Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, rule: `rule-${i}` })),
    );
    expect(parsed?.code).toBe("diff-check-rule-0");
  });

  it("caps the result at the first ten findings when a long tail of entries follows", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `g${i}.ts r${i}`).join("; ");
    const parsed = diffCheckRefusalOf(failing(`99 finding(s): ${ten}; ${"x; ".repeat(4000)}`));
    expect(parsed?.findings).toHaveLength(10);
    expect(parsed?.findings[9]).toEqual({ path: "g9.ts", rule: "r9" });
  });

  it("returns null when diff-check verdict is pass, skipped, or unknown, or when no diff-check result is present", () => {
    expect(diffCheckRefusalOf(failing(VALID))).toEqual(EXPECTED_VALID);
    for (const verdict of ["pass", "skipped", "unknown"]) {
      expect(diffCheckRefusalOf([record("diff-check", verdict, VALID)])).toBeNull();
    }
    expect(diffCheckRefusalOf([record("commit", "fail", VALID)])).toBeNull();
    expect(diffCheckRefusalOf([record("command", "fail", VALID)])).toBeNull();
    expect(diffCheckRefusalOf([])).toBeNull();
  });

  it("returns null when detail lacks the finding(s) prefix or has no parseable entries", () => {
    expect(diffCheckRefusalOf(failing(VALID))).toEqual(EXPECTED_VALID);
    expect(diffCheckRefusalOf(failing("a/b.ts outside-allowed-paths"))).toBeNull();
    expect(diffCheckRefusalOf(failing("finding(s): a/b.ts outside-allowed-paths"))).toBeNull();
    expect(diffCheckRefusalOf(failing("x finding(s): a/b.ts outside-allowed-paths"))).toBeNull();
    expect(diffCheckRefusalOf(failing("1 finding(s): "))).toBeNull();
    expect(diffCheckRefusalOf(failing("1 finding(s): norule"))).toBeNull();
    expect(diffCheckRefusalOf(failing("2 finding(s): :4 rule; path.ts "))).toBeNull();
  });

  it("refuses null, undefined, non-arrays, holes, wrong primitives, throwing getters, proxies, array-likes, and prototype-polluting keys by returning null", () => {
    const isProxy = (value: unknown): boolean => types.isProxy(value);
    // The paired positive control: the same shapes are accepted when valid, so a constant null cannot pass.
    expect(diffCheckRefusalOf(failing(VALID), isProxy)).toEqual(EXPECTED_VALID);

    // null and undefined: typed null, never a throw.
    expect(diffCheckRefusalOf(null as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf(undefined as never, isProxy)).toBeNull();

    // A non-array where an array is declared: typed null.
    expect(diffCheckRefusalOf({} as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf("diff-check" as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf(7 as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf({ ...record("diff-check", "fail", VALID) } as never, isProxy)).toBeNull();

    // An element that is not an object: typed null.
    expect(diffCheckRefusalOf([...failing(VALID), 5] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf([null, ...failing(VALID)] as never, isProxy)).toBeNull();

    // A sparse array hole inside the array: typed null.
    const holed: unknown[] = [];
    holed[1] = record("diff-check", "fail", VALID);
    expect(holed).toHaveLength(2);
    expect(0 in holed).toBe(false);
    expect(diffCheckRefusalOf(holed as never, isProxy)).toBeNull();

    // A wrong primitive: a number where a string is declared, and the reverse.
    expect(diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), detail: 5 }] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), kind: 5 }] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), verdict: 5 }] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), verdict: true }] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), detail: ["x"] }] as never, isProxy)).toBeNull();

    // A throwing getter is refused by descriptor and never runs.
    let getterRan = false;
    const hostile = record("diff-check", "fail", VALID);
    Object.defineProperty(hostile, "detail", {
      enumerable: true,
      get(): string {
        getterRan = true;
        throw new Error("hostile getter");
      },
    });
    expect(diffCheckRefusalOf([hostile] as never, isProxy)).toBeNull();
    expect(getterRan).toBe(false);

    // A Proxy wrapping a valid-looking record, and one wrapping the array.
    expect(diffCheckRefusalOf([new Proxy(record("diff-check", "fail", VALID), {})] as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf(new Proxy(failing(VALID), {}) as never, isProxy)).toBeNull();

    // An array-like with a lying or enormous length, and a real array over the bound.
    expect(
      diffCheckRefusalOf({ length: 2 ** 32, 0: record("diff-check", "fail", VALID) } as never, isProxy),
    ).toBeNull();
    expect(diffCheckRefusalOf({ length: 1, 0: record("diff-check", "fail", VALID) } as never, isProxy)).toBeNull();
    expect(diffCheckRefusalOf(new Array(2 ** 31) as never, isProxy)).toBeNull();
    const oversized = [record("diff-check", "fail", VALID)];
    for (let i = 0; i < 1100; i += 1) oversized.push(record("command", "pass", "ok"));
    expect(diffCheckRefusalOf(oversized, isProxy)).toBeNull();

    // Prototype-polluting keys on an element: typed null, and Object.prototype stays clean.
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const polluted = JSON.parse(
        `{"${key}": {"polluted": true}, "name": "diff-check", "kind": "diff-check", "verdict": "fail", "detail": ${JSON.stringify(VALID)}}`,
      ) as unknown;
      expect(diffCheckRefusalOf([polluted] as never, isProxy)).toBeNull();
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("refuses a result record with a missing or wrong-typed required field by returning null", () => {
    // Positive control: the same array without the damage parses.
    expect(diffCheckRefusalOf(failing(VALID))).toEqual(EXPECTED_VALID);
    for (const field of ["name", "kind", "verdict", "detail"] as const) {
      const missing = failing(VALID).map((entry) => {
        const copy = { ...entry } as Record<string, unknown>;
        delete copy[field];
        return copy;
      });
      expect(diffCheckRefusalOf(missing as never)).toBeNull();
    }
    // A non-string `name` on the diff-check result, even with kind, verdict
    // and detail parseable, is refused.
    expect(
      diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), name: 7 }] as never),
    ).toBeNull();
    expect(
      diffCheckRefusalOf([{ ...record("diff-check", "fail", VALID), name: undefined }] as never),
    ).toBeNull();
    // The shape applies to every element, not only the diff-check one.
    expect(
      diffCheckRefusalOf([
        { kind: "commit", verdict: "pass", detail: "HEAD is the candidate commit" },
        record("diff-check", "fail", VALID),
      ] as never),
    ).toBeNull();
  });

  it("never echoes anything but path and rule from the detail", () => {
    const parsed = diffCheckRefusalOf(failing("1 finding(s): src/x.ts:3 secret-pattern:aws"));
    expect(Object.keys(parsed!.findings[0]!).sort()).toEqual(["path", "rule"]);
    expect(Object.keys(parsed!).sort()).toEqual(["code", "findings"]);
  });
});

describe("checkLaneDiff (owned paths, OWN1)", () => {
  const isProxy = (value: unknown): boolean => types.isProxy(value);

  /** A generated barrel as `yarn sync` writes it: the marker, then `export *` lines. */
  function barrel(path: string): LaneDiffChangedPath {
    return {
      path,
      status: "added",
      addedLines: [
        { line: 1, text: "// @generated by @hexagen/sync" },
        { line: 2, text: 'export * from "./src/a.js";' },
      ],
    };
  }

  it("an owned file and an owned directory change pass", () => {
    const verdict = check(
      [
        { path: "packages/x/src/b.ts", status: "modified", addedLines: [{ line: 1, text: "export const b = 1;" }] },
        { path: "packages/x/a.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/", "packages/x/a.ts"] },
    );
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("refuses an in-allowed, non-owned path with outside-owned-paths", () => {
    const verdict = check(
      [
        { path: "packages/x/src/b.ts", status: "added" },
        { path: "packages/x/other.ts", status: "added" },
        { path: "packages/x/src2/c.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/other.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src2/c.ts", rule: "outside-owned-paths" },
      ],
    });
  });

  it("an expectedArtifacts entry passes, and a neighbouring path that is not listed is refused", () => {
    const verdict = check(
      [
        { path: "packages/x/report.md", status: "added" },
        { path: "packages/x/report.md.bak", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/"], expectedArtifacts: ["packages/x/report.md"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [{ path: "packages/x/report.md.bak", rule: "outside-owned-paths" }],
    });
  });

  it("a yarn sync-rewritten index.ts generated barrel under or one level above an owned directory passes", () => {
    // Positive controls: under an owned directory, one level above an owned
    // directory, and one level above an owned file.
    expect(check([barrel("packages/x/src/index.ts")], { ownedPaths: ["packages/x/src/"] })).toEqual({
      ok: true,
      findings: [],
    });
    expect(check([barrel("packages/x/index.ts")], { ownedPaths: ["packages/x/src/"] })).toEqual({
      ok: true,
      findings: [],
    });
    expect(check([barrel("packages/x/src/index.ts")], { ownedPaths: ["packages/x/src/a.ts"] })).toEqual({
      ok: true,
      findings: [],
    });
    // Negative controls: a barrel in a sibling directory, and a hand-written
    // index.ts (no marker) one level above the owned directory, are refused.
    expect(check([barrel("packages/x/other/index.ts")], { ownedPaths: ["packages/x/src/"] })).toEqual({
      ok: false,
      findings: [{ path: "packages/x/other/index.ts", rule: "outside-owned-paths" }],
    });
    const handWritten: LaneDiffChangedPath = {
      path: "packages/x/index.ts",
      status: "added",
      addedLines: [{ line: 1, text: "export const x = 1;" }],
    };
    expect(check([handWritten], { ownedPaths: ["packages/x/src/"] })).toEqual({
      ok: false,
      findings: [{ path: "packages/x/index.ts", rule: "outside-owned-paths" }],
    });
  });

  it("refuses every changed path when ownedPaths is empty", () => {
    const verdict = check(
      [
        { path: "packages/x/a.ts", status: "added" },
        { path: "packages/x/b.ts", status: "modified" },
      ],
      { ownedPaths: [] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/a.ts", rule: "outside-owned-paths" },
        { path: "packages/x/b.ts", rule: "outside-owned-paths" },
      ],
    });
  });

  it("refuses hostile ownedPaths and expectedArtifacts inputs with outside-owned-paths without throwing", () => {
    const changed: LaneDiffChangedPath = { path: "packages/x/a.ts", status: "added" };
    const sparse: string[] = new Array(2);
    sparse[0] = "packages/x/a.ts";
    let getterRuns = 0;
    const withGetter: string[] = ["packages/x/a.ts"];
    Object.defineProperty(withGetter, 0, {
      enumerable: true,
      get(): string {
        getterRuns += 1;
        throw new Error("hostile getter");
      },
    });
    const enormous: string[] = ["packages/x/a.ts"];
    Object.defineProperty(enormous, "length", { value: 2 ** 32 - 2 });
    const oversized: string[] = new Array(100_001).fill("packages/x/a.ts");
    const polluted: string[] = ["packages/x/a.ts"];
    Object.defineProperty(polluted, "__proto__", { value: "x", enumerable: true });
    const hostiles: [string, unknown][] = [
      ["null", null],
      ["a string", "packages/x/a.ts"],
      ["a number", 7],
      ["an array-like object", { length: 1, 0: "packages/x/a.ts" }],
      ["a sparse array", sparse],
      ["a throwing getter", withGetter],
      ["a Proxy over a valid array", new Proxy(["packages/x/a.ts"], {})],
      ["an enormous length", enormous],
      ["an array over the snapshot cap", oversized],
      ["a prototype-polluting own key", polluted],
      ["a prototype-polluting entry", ["__proto__"]],
      ["a non-string entry", ["packages/x/a.ts", 5]],
      ["a blank entry", ["   "]],
    ];
    const refusal = { ok: false, findings: [{ path: "packages/x/a.ts", rule: "outside-owned-paths" }] };
    const base = { changedPaths: [changed], allowedPathPrefixes: PREFIXES, secretPatterns: SCRIPT_PATTERNS, isProxy };

    const owned = hostiles.map(([label, value]) => [
      label,
      checkLaneDiff({ ...base, ownedPaths: value as never }),
    ]);
    expect(owned).toEqual(hostiles.map(([label]) => [label, refusal]));

    const expected = hostiles.map(([label, value]) => [
      label,
      checkLaneDiff({ ...base, ownedPaths: ["packages/x/a.ts"], expectedArtifacts: value as never }),
    ]);
    expect(expected).toEqual(hostiles.map(([label]) => [label, refusal]));

    // Positive controls: the same owned list is accepted when valid, and an
    // omitted expectedArtifacts defaults to empty.
    expect(checkLaneDiff({ ...base, ownedPaths: ["packages/x/a.ts"] })).toEqual({ ok: true, findings: [] });
    expect(
      checkLaneDiff({ ...base, ownedPaths: ["packages/x/a.ts"], expectedArtifacts: undefined }),
    ).toEqual({ ok: true, findings: [] });
    // A malformed owned scope with no changed path still refuses, with an empty label.
    expect(checkLaneDiff({ changedPaths: [], allowedPathPrefixes: PREFIXES, secretPatterns: SCRIPT_PATTERNS, isProxy, ownedPaths: null as never })).toEqual({
      ok: false,
      findings: [{ path: "", rule: "outside-owned-paths" }],
    });
    expect(getterRuns).toBe(0);
  });

  it("accepts an owned list at the snapshot cap and refuses one entry past it", () => {
    const atCap: string[] = new Array(100_000).fill("packages/x/other/");
    atCap[99_999] = "packages/x/a/";
    expect(check([{ path: "packages/x/a/b.ts", status: "added" }], { ownedPaths: atCap })).toEqual({
      ok: true,
      findings: [],
    });
    const pastCap: string[] = new Array(100_001).fill("packages/x/a/");
    expect(check([{ path: "packages/x/a/b.ts", status: "added" }], { ownedPaths: pastCap })).toEqual({
      ok: false,
      findings: [{ path: "packages/x/a/b.ts", rule: "outside-owned-paths" }],
    });
  });

  it("allows a depth-one __tests__ test file with any stem in an owned file's directory", () => {
    const verdict = check(
      [
        { path: "packages/x/src/__tests__/anything.test.ts", status: "added" },
        { path: "packages/x/src/__tests__/other.spec.ts", status: "added" },
        { path: "packages/x/src/__tests__/c.spec.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/a.ts", "packages/x/src/c.tsx"] },
    );
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("allows a sibling <stem>.test.ts or <stem>.spec.ts next to an owned <stem>.ts file", () => {
    const verdict = check(
      [
        { path: "packages/x/src/a.test.ts", status: "added" },
        { path: "packages/x/src/a.spec.ts", status: "modified" },
      ],
      { ownedPaths: ["packages/x/src/a.ts"] },
    );
    expect(verdict).toEqual({ ok: true, findings: [] });
  });

  it("refuses a colocated test path with .. traversal or missing package root", () => {
    expect(
      check([{ path: "packages/x/../x/a.test.ts", status: "added" }], { ownedPaths: ["packages/x/a.ts"] }),
    ).toEqual({
      ok: false,
      findings: [{ path: "packages/x/../x/a.test.ts", rule: "outside-owned-paths" }],
    });
    expect(check([{ path: "packages/x/a.test.ts", status: "added" }], { ownedPaths: ["packages/x/a.ts"] })).toEqual({
      ok: true,
      findings: [],
    });
    expect(
      check([{ path: "src/a.test.ts", status: "added" }], {
        allowedPathPrefixes: ["src"],
        ownedPaths: ["src/a.ts"],
      }),
    ).toEqual({
      ok: false,
      findings: [{ path: "src/a.test.ts", rule: "outside-owned-paths" }],
    });
  });

  it("refuses a test file under an unrelated directory", () => {
    const verdict = check(
      [
        { path: "packages/x/src/sub/a.test.ts", status: "added" },
        { path: "packages/x/other/a.test.ts", status: "added" },
        { path: "packages/x/src/b.test.ts", status: "added" },
        { path: "packages/x/src2/__tests__/z.test.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/a.ts"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/src/sub/a.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/other/a.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/b.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src2/__tests__/z.test.ts", rule: "outside-owned-paths" },
      ],
    });
  });

  it("refuses a nested test file inside __tests__ subdirectories", () => {
    const verdict = check(
      [
        { path: "packages/x/src/__tests__/sub/x.test.ts", status: "added" },
        { path: "packages/x/src/__tests__/sub/a.spec.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/a.ts"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/src/__tests__/sub/x.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/__tests__/sub/a.spec.ts", rule: "outside-owned-paths" },
      ],
    });
  });

  it("refuses colocated test files when the owned entry is a directory", () => {
    const verdict = check(
      [
        { path: "packages/x/__tests__/a.test.ts", status: "added" },
        { path: "packages/x/src2/__tests__/b.test.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/__tests__/a.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src2/__tests__/b.test.ts", rule: "outside-owned-paths" },
      ],
    });
    expect(
      check([{ path: "packages/x/__tests__/a.test.ts", status: "added" }], { ownedPaths: ["packages/x/src"] }),
    ).toEqual({
      ok: false,
      findings: [{ path: "packages/x/__tests__/a.test.ts", rule: "outside-owned-paths" }],
    });
    expect(
      check([{ path: "packages/x/src/a.test.ts", status: "added" }], { ownedPaths: ["packages/x/src/a.ts"] }),
    ).toEqual({ ok: true, findings: [] });
  });

  it("refuses colocated test files when the owned entry is a glob", () => {
    const verdict = check(
      [
        { path: "packages/x/src/a.test.ts", status: "added" },
        { path: "packages/x/src/__tests__/a.test.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/*.ts"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/src/a.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/__tests__/a.test.ts", rule: "outside-owned-paths" },
      ],
    });
    expect(
      check([{ path: "packages/x/src/__tests__/a.test.ts", status: "added" }], {
        ownedPaths: ["packages/x/src/**/*.ts"],
      }),
    ).toEqual({
      ok: false,
      findings: [{ path: "packages/x/src/__tests__/a.test.ts", rule: "outside-owned-paths" }],
    });
    expect(
      check([{ path: "packages/x/src/__tests__/a.test.ts", status: "added" }], {
        ownedPaths: ["packages/x/src/a.ts"],
      }),
    ).toEqual({ ok: true, findings: [] });
  });

  it("refuses a colocated test file outside allowedPathPrefixes", () => {
    const changed = [{ path: "packages/y/src/a.test.ts", status: "added" as const }];
    expect(check(changed, { ownedPaths: ["packages/y/src/a.ts"], allowedPathPrefixes: ["packages/y"] })).toEqual({
      ok: true,
      findings: [],
    });
    expect(check(changed, { ownedPaths: ["packages/y/src/a.ts"], allowedPathPrefixes: ["packages/x"] })).toEqual({
      ok: false,
      findings: [
        { path: "packages/y/src/a.test.ts", rule: "outside-allowed-paths" },
        { path: "packages/y/src/a.test.ts", rule: "outside-owned-paths" },
      ],
    });
  });

  it("refuses a non-test file next to an owned file or inside __tests__", () => {
    const verdict = check(
      [
        { path: "packages/x/src/b.ts", status: "added" },
        { path: "packages/x/src/__tests__/helper.ts", status: "added" },
        { path: "packages/x/src/a.test.tsx", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/a.ts"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/src/b.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/__tests__/helper.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/a.test.tsx", rule: "outside-owned-paths" },
      ],
    });
  });

  it("enforces case-sensitive matching for colocated test files", () => {
    const verdict = check(
      [
        { path: "packages/x/src/Foo.test.ts", status: "added" },
        { path: "packages/x/src/__TESTS__/foo.test.ts", status: "added" },
      ],
      { ownedPaths: ["packages/x/src/foo.ts"] },
    );
    expect(verdict).toEqual({
      ok: false,
      findings: [
        { path: "packages/x/src/Foo.test.ts", rule: "outside-owned-paths" },
        { path: "packages/x/src/__TESTS__/foo.test.ts", rule: "outside-owned-paths" },
      ],
    });
    expect(check([{ path: "packages/x/src/__tests__/A.test.ts", status: "added" }], { ownedPaths: ["packages/x/src/foo.ts"] })).toEqual({
      ok: true,
      findings: [],
    });
  });

  it("refuses hostile changedPaths entries with a typed verdict and leaves Object.prototype clean", () => {
    let getterRuns = 0;
    const getterPath: Record<string, unknown> = { status: "added" };
    Object.defineProperty(getterPath, "path", {
      enumerable: true,
      get(): string {
        getterRuns += 1;
        throw new Error("hostile getter");
      },
    });
    const ownProto: Record<string, unknown> = { path: "packages/x/a.ts", status: "added" };
    Object.defineProperty(ownProto, "__proto__", { value: "x", enumerable: true });
    const ownCtor = { path: "packages/x/a.ts", status: "added", constructor: 1 };
    const sparse: unknown[] = new Array(2);
    sparse[0] = { line: 1, text: "x" };
    const hostiles: [string, unknown, string][] = [
      ["null", null, ""],
      ["undefined", undefined, ""],
      ["a number", 7, ""],
      ["a string", "packages/x/a.ts", ""],
      ["a Proxy over a valid record", new Proxy({ path: "packages/x/a.ts", status: "added" }, {}), ""],
      ["a throwing getter", getterPath, ""],
      ["a sparse addedLines", { path: "packages/x/a.ts", status: "added", addedLines: sparse }, ""],
      ["a number addedLines", { path: "packages/x/a.ts", status: "added", addedLines: 5 }, "packages/x/a.ts"],
      ["a number path", { path: 5, status: "added" }, ""],
      ["an own __proto__ key", ownProto, "packages/x/a.ts"],
      ["an own constructor key", ownCtor, "packages/x/a.ts"],
    ];
    for (const [label, value, path] of hostiles) {
      const verdict = checkLaneDiff({
        changedPaths: [value as never],
        allowedPathPrefixes: PREFIXES,
        secretPatterns: SCRIPT_PATTERNS,
        ownedPaths: ["packages/x/a.ts"],
        isProxy,
      });
      expect(verdict, label).toEqual({
        ok: false,
        findings: [
          { path, rule: "outside-allowed-paths" },
          { path, rule: "outside-owned-paths" },
        ],
      });
    }
    expect(getterRuns).toBe(0);
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });
});
