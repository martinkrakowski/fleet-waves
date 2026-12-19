// Tests for the pure repository-exception rule model: the never-exceptable
// floor, the exception-path validator and the rule-row parser. The floor test
// reads the real rule table (`scripts/lane-diff-check.protected`) so the
// self-compiled floor regexes and the exporter table stay honest. Nothing here
// reads a credential value.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isFixedProtectedPath } from "../lane-diff-check.js";
import {
  isHardFloorPath,
  parseRepositoryExceptions,
  validateExceptionPath,
} from "../lane-exception.js";

/** The repo root, found by walking up from this test file. */
function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "scripts", "lane-diff-check.sh"))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("could not locate scripts/lane-diff-check.sh");
    }
    dir = parent;
  }
  return dir;
}

const PROTECTED_PATH = path.join(repoRoot(), "scripts", "lane-diff-check.protected");

function readProtectedFile(): string {
  return readFileSync(PROTECTED_PATH, "utf8");
}

/** The parsed rule rows of the protected table (comments and blank lines dropped). */
function protectedRows(text: string): { pattern: string; anyDepth: string }[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const rows: { pattern: string; anyDepth: string }[] = [];
  for (const line of lines) {
    if (line === "" || line.startsWith("#")) continue;
    const fields = line.split("\t");
    rows.push({ pattern: fields[0], anyDepth: fields[1] });
  }
  return rows;
}

/**
 * A representative path for one protected rule: unescape dots, drop regex
 * character classes, then a child for a directory, a suffix for a name prefix,
 * or the exact name for a file.
 */
function representativePath(pattern: string): string {
  const clean = pattern.replace(/\\\./g, ".").replace(/\[[^\]]*\]\*?/g, "");
  if (pattern.endsWith("/")) return `${clean.slice(0, -1)}/lane-entry`;
  if (pattern.endsWith("*")) return `${clean.slice(0, -1)}X`;
  return clean;
}

describe("validateExceptionPath", () => {
  it("accepts an exact non-floor path", () => {
    for (const path of [
      "packages/x/src/a.ts",
      "scripts/check-turbo-env.mjs",
      "docs/README.md",
    ]) {
      expect(validateExceptionPath(path), path).toEqual({ ok: true, path });
    }
    expect(isHardFloorPath("packages/x/src/a.ts")).toBe(false);
  });

  it("refuses globs, absolute paths, dot segments, backslashes, control characters and any character outside the path alphabet", () => {
    const invalid = [
      "foo/*",
      "foo/*.ts",
      "foo/bar?.ts",
      "foo/[a].ts",
      "foo/{a,b}.ts",
      "foo/!x",
      "/abs/path",
      "C:/drive",
      "C:\\drive",
      "foo//bar",
      "foo/./bar",
      "foo/../bar",
      ".",
      "..",
      "foo/bar\\baz",
      "foo bar",
      "foo\tbar",
      "foo\nbar",
      "foo\u0000bar",
      "caf\u00e9",
      "",
      "a".repeat(513),
    ];
    for (const bad of invalid) {
      expect(validateExceptionPath(bad), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: "path-invalid",
      });
    }
  });

  it("refuses a getter or Proxy path and prototype-polluting keys", () => {
    for (const value of [null, undefined, 7, true, () => true, Symbol("x")]) {
      expect(validateExceptionPath(value), String(value)).toEqual({
        ok: false,
        reason: "path-invalid",
      });
    }

    let getterRan = false;
    const withGetter = {};
    Object.defineProperty(withGetter, "length", {
      enumerable: true,
      get() {
        getterRan = true;
        return 3;
      },
    });
    expect(validateExceptionPath(withGetter)).toEqual({
      ok: false,
      reason: "path-invalid",
    });
    expect(getterRan).toBe(false);

    const proxy = new Proxy(
      {},
      {
        getPrototypeOf: (): never => {
          throw new Error("hostile trap");
        },
      },
    );
    expect(validateExceptionPath(proxy)).toEqual({
      ok: false,
      reason: "path-invalid",
    });

    const polluting = JSON.parse(
      '{"__proto__": {"polluted": true}, "constructor": 1, "prototype": 2}',
    ) as unknown;
    expect(validateExceptionPath(polluting)).toEqual({
      ok: false,
      reason: "path-invalid",
    });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("isHardFloorPath", () => {
  it("matches the floor against the protected table directly and ignores allow rows", () => {
    // The floor is deliberately at least as wide as the checker: it applies no
    // node_modules / build-tree exemption and no allow row.
    expect(isFixedProtectedPath("node_modules/pkg/package.json")).toBe(false);
    expect(isHardFloorPath("node_modules/pkg/package.json")).toBe(true);

    // The build-tree exemption is the cleanest split: under dist/ the toolchain
    // rule is exempt from the checker but stays floor.
    expect(isFixedProtectedPath("packages/x/dist/vitest.config.ts")).toBe(false);
    expect(isHardFloorPath("packages/x/dist/vitest.config.ts")).toBe(true);

    // A future allow row cannot lift the floor: the Part 1 allow path is not
    // floor, and nothing about the floor consults the allow rows.
    expect(isHardFloorPath("scripts/check-turbo-env.mjs")).toBe(false);
  });

  it("refuses every hard-floor path including scripts/lane-diff-check.sh, scripts/bin, AGENTS.md and CLAUDE.md", () => {
    const floorPaths = [
      ".git/config",
      ".github/workflows/ci.yml",
      "scripts/lane-diff-check.sh",
      "scripts/lane-diff-check.protected",
      "scripts/bin",
      "scripts/bin/x.sh",
      "AGENTS.md",
      "CLAUDE.md",
      "packages/x/AGENTS.md",
      "packages/x/CLAUDE.md",
      "node_modules/x/y.js",
      "packages/x/node_modules/y/z.ts",
      ".env",
      "foo/.env.local",
      "foo/server.pem",
      "foo/server.key",
      "foo/server.p12",
      "foo/server.pfx",
      "foo/server.kdbx",
      "foo/id_rsa",
      "foo/id_ed25519",
      "foo/id_ed25519.pub",
      "foo/credential.json",
      "foo/secret.txt",
      "foo/token.json",
      "Dockerfile",
      "yarn.lock",
      "package.json",
    ];
    for (const p of floorPaths) {
      expect(isHardFloorPath(p), p).toBe(true);
      expect(validateExceptionPath(p), p).toEqual({
        ok: false,
        reason: "path-hard-floor",
      });
    }
  });

  it("treats every protected table row except scripts/ and exception rows as hard floor", () => {
    const rows = protectedRows(readProtectedFile());
    for (const row of rows) {
      if (row.pattern.startsWith("!")) continue;
      const rep = representativePath(row.pattern);
      if (row.pattern === "scripts/") {
        expect(isHardFloorPath(rep), `${row.pattern} -> ${rep}`).toBe(false);
        continue;
      }
      expect(isHardFloorPath(rep), `${row.pattern} -> ${rep}`).toBe(true);
    }
  });

  it("allows scripts/check-turbo-env.mjs and refuses scripts/lane-diff-check.sh", () => {
    expect(isHardFloorPath("scripts/check-turbo-env.mjs")).toBe(false);
    expect(validateExceptionPath("scripts/check-turbo-env.mjs")).toEqual({
      ok: true,
      path: "scripts/check-turbo-env.mjs",
    });
    expect(isHardFloorPath("scripts/lane-diff-check.sh")).toBe(true);
    expect(validateExceptionPath("scripts/lane-diff-check.sh")).toEqual({
      ok: false,
      reason: "path-hard-floor",
    });
  });
});

describe("parseRepositoryExceptions", () => {
  it("lists the exception rows of the real rule file", () => {
    const text = readProtectedFile();
    const result = parseRepositoryExceptions(text);
    expect(result.ok).toBe(true);

    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const expected = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.startsWith("!"))
      .map(({ line, index }) => {
        const body = line.split("\t")[0].slice(1).replace(/\\\./g, ".");
        return { path: body, rowIndex: index, label: `exception:${body}` };
      });

    expect(result).toEqual({ ok: true, exceptions: expected });
    expect(expected).toEqual([
      {
        path: "scripts/check-turbo-env.mjs",
        rowIndex: 95,
        label: "exception:scripts/check-turbo-env.mjs",
      },
    ]);
  });

  it("parser returns an empty list for a file with no exception rows", () => {
    expect(parseRepositoryExceptions("")).toEqual({ ok: true, exceptions: [] });
    expect(parseRepositoryExceptions("# a comment only\n")).toEqual({
      ok: true,
      exceptions: [],
    });
    expect(parseRepositoryExceptions("\\.git/\t0\t1\nDockerfile\t0\t1\n")).toEqual({
      ok: true,
      exceptions: [],
    });
  });

  it("parser flags an exception row that names a floor path", () => {
    const result = parseRepositoryExceptions("!AGENTS\\.md\t0\t1\n");
    expect(result).toEqual({
      ok: true,
      exceptions: [
        {
          path: "AGENTS.md",
          rowIndex: 0,
          label: "exception:AGENTS.md",
          floorViolation: true,
        },
      ],
    });
  });

  it("parser accepts only an escaped dot after a backslash and exactly the row shape !pattern TAB 0 TAB 1", () => {
    const malformed = { ok: false, reason: "rule-file-malformed" } as const;
    // A backslash followed by any character other than a dot.
    expect(parseRepositoryExceptions("!foo\\x\t0\t1\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\\\\t0\t1\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\\t0\t1\n")).toEqual(malformed);
    // The second field is not exactly 0, and the third is not exactly 1.
    expect(parseRepositoryExceptions("!foo\\.mjs\t1\t1\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\.mjs\t0\t0\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\.mjs\t00\t1\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\.mjs\t0\t01\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("!foo\\.mjs\t\t1\n")).toEqual(malformed);
    // The exact shape is accepted, with the escaped dot turned back into a dot.
    expect(parseRepositoryExceptions("!foo\\.mjs\t0\t1\n")).toEqual({
      ok: true,
      exceptions: [{ path: "foo.mjs", rowIndex: 0, label: "exception:foo.mjs" }],
    });
  });

  it("parser refuses a NUL-bearing, malformed or oversized rule file", () => {
    const malformed = {
      ok: false,
      reason: "rule-file-malformed",
    } as const;

    expect(parseRepositoryExceptions("a\u0000b")).toEqual(malformed);
    expect(parseRepositoryExceptions(null)).toEqual(malformed);
    expect(parseRepositoryExceptions(42)).toEqual(malformed);
    // Space-separated, not tab-separated.
    expect(parseRepositoryExceptions("\\.git/ 0 1\n")).toEqual(malformed);
    // Missing a field, and a flag outside 0/1.
    expect(parseRepositoryExceptions("\\.git/\t0\n")).toEqual(malformed);
    expect(parseRepositoryExceptions("\\.git/\t0\t2\n")).toEqual(malformed);
    // Over 4096 rows.
    expect(parseRepositoryExceptions("x\t0\t1\n".repeat(4097))).toEqual(malformed);
    // Over 262_144 bytes.
    expect(parseRepositoryExceptions("x".repeat(262_145))).toEqual(malformed);
    // An allow row with any-depth 1.
    expect(parseRepositoryExceptions("!scripts/x\\.mjs\t1\t1\n")).toEqual(malformed);
    // An allow row with a non-alphabet (glob) character.
    expect(parseRepositoryExceptions("!scripts/x\\.*\t0\t1\n")).toEqual(malformed);
    // An allow row with a trailing slash.
    expect(parseRepositoryExceptions("!scripts/\t0\t1\n")).toEqual(malformed);
  });
});