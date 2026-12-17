// Parity tests for the lane diff check's secret registry (O14d1): the
// `LANE_DIFF_SECRET_PATTERNS` registry must carry exactly the SECRET patterns
// of `scripts/lane-diff-check.sh`, in the script's order, with the same match
// semantics.
//
// The script's table is not all secrets. It also carries `lint-suppression`,
// which reports a lint rule the lane switched off. That one must NOT join the
// registry: the registry is what `containsSecretShape` and the aggregates'
// `isSecretShaped` consult to REFUSE text, so adding it would make any summary
// mentioning `@ts-ignore` or `eslint-disable` be refused as credential-shaped.
// So the parity rule is: every name in the script's table is either mirrored in
// the registry or listed in NON_SECRET_SCRIPT_PATTERNS below. A new pattern
// cannot slip past this test; it has to be classified. Every fixture value is built at run time from
// harmless parts, so this file itself matches none of the patterns, and no
// matched value is ever asserted or printed — only rule names.

import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { LANE_DIFF_SECRET_PATTERNS } from "@fleet/shared";
import { checkLaneDiff, type LaneDiffChangedPath } from "../lane-diff-check.js";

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

/** The script's pattern names, read from its own table, in order. */
function scriptPatternNames(): string[] {
  const source = readFileSync(
    path.join(repoRoot(), "scripts", "lane-diff-check.sh"),
    "utf8",
  );
  const names: string[] = [];
  for (const line of source.split("\n")) {
    const match = /^([a-z0-9-]+)\|.+$/.exec(line);
    if (match !== null) names.push(match[1]);
  }
  return names;
}

/**
 * Names in the script's table that are deliberately NOT secret patterns, and so
 * are not mirrored in `LANE_DIFF_SECRET_PATTERNS`. Adding one of these to the
 * registry would make the aggregates refuse ordinary text as credential-shaped.
 */
const NON_SECRET_SCRIPT_PATTERNS: readonly string[] = ["lint-suppression"];

/**
 * One obviously fake synthetic value per rule, built from harmless parts at
 * run time. `extra` lists rule names that necessarily also match (a pattern
 * that is a strict subset of another, as in the script's own table).
 */
const POSITIVE_FIXTURES: readonly {
  name: string;
  value: string;
  extra?: readonly string[];
}[] = [
  { name: "aws-access-key", value: "AKIA" + "QWERTYUIOP234567" },
  {
    name: "github-token",
    value: "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789",
  },
  {
    name: "github-fine-grained-token",
    value: "github_pat_" + "Abcdefghijklmnopqrstuv",
  },
  {
    name: "private-key-block",
    value: "-----BEGIN " + "OPENSSH PRIVATE KEY" + "-----",
  },
  {
    name: "google-oauth-access-token",
    value: "ya29." + "abcdefghijklmnopqrstuvwxyz",
  },
  { name: "google-api-key", value: "AIza" + "a".repeat(32) },
  { name: "openai-style-key", value: "sk-" + "abcdefghijklmnopqrst" },
  // A fake OpenRouter key also carries the openai `sk-` shape, in the TS
  // registry exactly as in the script's table.
  {
    name: "openrouter-key",
    value: "sk-or-v1-" + "0123456789abcdef0123",
    extra: ["openai-style-key"],
  },
  { name: "slack-token", value: "xoxb-" + "abcdefghij" },
  {
    name: "jwt",
    value:
      "eyJ" +
      "abcdefghijklmnopqrstuvwxyz" +
      "." +
      "abcdefghij" +
      "." +
      "abcdefghij",
  },
  {
    name: "ssh-public-key-material",
    value: "ssh-" + "ed25519" + " AAAA" + "A".repeat(20),
  },
  {
    name: "opencode-server-password",
    value: "OPENCODE_SERVER_PASSWORD = " + "dummy-placeholder",
  },
  { name: "agy-oauth-file", value: "antigravity-" + "oauth-token" },
  {
    name: "home-credential-path",
    value: "see /home/" + "testuser" + "/." + "ssh" + "/id_ed25519 here",
  },
  { name: "password-assignment", value: "password: " + '"hunter2hunter2"' },
  { name: "token-assignment", value: "token: " + '"abcdefghijklmnop"' },
  {
    name: "basic-auth-url",
    value: "https://" + "alice" + ":" + "supersecret1" + "@example.invalid/x",
  },
];

/** One near-miss line per rule: shaped like the rule but just below or beside it. */
const NEGATIVE_FIXTURES: readonly { name: string; value: string }[] = [
  { name: "aws-access-key", value: "AKIAIOSFODNN7EXAMPL" },
  { name: "github-token", value: "ghp_" + "abcdefghijklmnopqrs" },
  {
    name: "github-fine-grained-token",
    value: "github_pat_" + "Abcdefghijklmnopqrs",
  },
  { name: "private-key-block", value: "-----END PRIVATE KEY-----" },
  { name: "google-oauth-access-token", value: "ya29." + "abcdefghijklmnopqrs" },
  { name: "google-api-key", value: "AIza" + "a".repeat(29) },
  { name: "openai-style-key", value: "sk-" + "abcdefghijklmnopqr" },
  // 13 hex digits sit below the openai `sk-` threshold (6+13 < 20) and below
  // the openrouter threshold (20), so neither rule fires.
  { name: "openrouter-key", value: "sk-or-v1-" + "0123456789abc" },
  { name: "slack-token", value: "xoxb-" + "abcdefghi" },
  {
    name: "jwt",
    value:
      "eyJ" + "abcdefghijklmnopqrs" + "." + "abcdefghij" + "." + "abcdefghij",
  },
  {
    name: "ssh-public-key-material",
    value: "ssh-ed25519 AAAA" + "A".repeat(19),
  },
  { name: "opencode-server-password", value: "OPENCODE_SERVER_PASSWORD =" },
  { name: "agy-oauth-file", value: "antigravity oauth token" },
  {
    name: "home-credential-path",
    value: "see /home/testuser/documents/notes here",
  },
  { name: "password-assignment", value: "password: hunter2hunter2" },
  { name: "token-assignment", value: 'token: "abc123"' },
  { name: "basic-auth-url", value: "https://alice@example.invalid/x" },
];

const PREFIXES = ["packages/x"];

/** The TS verdict's secret rule names for one fixture line. */
function tsRules(text: string): string[] {
  if (typeof text !== "string") throw TypeError("tsRules: refused");
  const changed: LaneDiffChangedPath = {
    path: "packages/x/src/fixture.txt",
    status: "untracked",
    addedLines: [{ line: 1, text }],
  };
  const verdict = checkLaneDiff({
    changedPaths: [changed],
    allowedPathPrefixes: PREFIXES,
    secretPatterns: LANE_DIFF_SECRET_PATTERNS,
  });
  return verdict.findings
    .filter((f) => f.rule.startsWith("secret-pattern:"))
    .map((f) => f.rule.slice("secret-pattern:".length));
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Run the shell script over untracked fixture files; return (path, name) hits. */
function runScript(files: Record<string, string>): Set<string> {
  const repo = mkdtempSync(path.join(tmpdir(), "lane-diff-parity."));
  dirs.push(repo);
  execFileSync("git", ["init", "-q", "."], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.invalid"], {
    cwd: repo,
  });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  mkdirSync(path.join(repo, "packages/x/src"), { recursive: true });
  writeFileSync(
    path.join(repo, "packages/x/src/a.ts"),
    "export const a = 1;\n",
  );
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
    { cwd: repo },
  );
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(
      path.join(repo, "packages/x/src", `${name}.txt`),
      `${text}\n`,
    );
  }
  // Exit 1 means findings, which the positive fixtures legitimately produce.
  const run = spawnSync(
    "sh",
    [
      path.join(repoRoot(), "scripts", "lane-diff-check.sh"),
      repo,
      "--base",
      "HEAD",
    ],
    {
      encoding: "utf8",
    },
  );
  if (
    typeof run.stdout !== "string" ||
    (run.status !== 0 && run.status !== 1)
  ) {
    throw new Error("lane-diff-check: unexpected status");
  }
  const stdout = run.stdout;
  const hits = new Set<string>();
  for (const line of stdout.split("\n")) {
    const match =
      /^secret-pattern: packages\/x\/src\/([a-z0-9-]+)\.txt:\d+ \((.+)\)$/.exec(
        line,
      );
    if (match !== null) hits.add(`${match[1]}:${match[2]}`);
  }
  return hits;
}

/** Collect cross-pattern rule names from shell hits, returning a sorted array. */
function shellRulesFor(hits: Set<string>, index: number): string[] {
  if (!(hits instanceof Set)) throw TypeError("shellRulesFor: refused");
  if (!Number.isInteger(index) || index < 0) throw TypeError("shellRulesFor: refused");
  for (const member of hits) {
    if (typeof member !== "string") throw TypeError("shellRulesFor: refused");
  }
  const result: string[] = [];
  const prefix = `cross-${index}:`;
  for (const member of hits) {
    if (member.startsWith(prefix)) {
      result.push(member.slice(prefix.length));
    }
  }
  return result.sort();
}

describe("LANE_DIFF_SECRET_PATTERNS (script parity)", () => {
  it("carries exactly the script’s secret names, in the script’s order", () => {
    const script = scriptPatternNames();
    const secretNames = script.filter(
      (name) => !NON_SECRET_SCRIPT_PATTERNS.includes(name),
    );
    expect(secretNames.length).toBe(17);
    expect(LANE_DIFF_SECRET_PATTERNS.length).toBe(17);
    expect(LANE_DIFF_SECRET_PATTERNS.map((entry) => entry.name)).toEqual(
      secretNames,
    );
  });

  it("every name in the script table is classified: mirrored, or explicitly non-secret", () => {
    const script = scriptPatternNames();
    const mirrored = new Set(LANE_DIFF_SECRET_PATTERNS.map((e) => e.name));
    const unclassified = script.filter(
      (name) =>
        !mirrored.has(name) && !NON_SECRET_SCRIPT_PATTERNS.includes(name),
    );
    expect(unclassified).toEqual([]);
  });

  it("nothing declared non-secret is also in the registry", () => {
    const mirrored = new Set(LANE_DIFF_SECRET_PATTERNS.map((e) => e.name));
    expect(
      NON_SECRET_SCRIPT_PATTERNS.filter((name) => mirrored.has(name)),
    ).toEqual([]);
  });

  it("every pattern in the script table appears exactly once", () => {
    const names = LANE_DIFF_SECRET_PATTERNS.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const fixture of POSITIVE_FIXTURES) {
    it(`the synthetic positive line names exactly ${fixture.name} (and its declared supersets)`, () => {
      const expected = [fixture.name, ...(fixture.extra ?? [])].sort();
      expect(tsRules(fixture.value).sort()).toEqual(expected);
    });
  }

  for (const fixture of NEGATIVE_FIXTURES) {
    it(`the near-miss line for ${fixture.name} is clean`, () => {
      expect(tsRules(fixture.value)).toEqual([]);
    });
  }

  it(
    "the shell script reaches the same verdicts on the same fixture lines",
    { timeout: 60_000 },
    () => {
      const positives: Record<string, string> = {};
      const negatives: Record<string, string> = {};
      for (const fixture of POSITIVE_FIXTURES)
        positives[fixture.name] = fixture.value;
      for (const fixture of NEGATIVE_FIXTURES)
        negatives[fixture.name] = fixture.value;

      const positiveHits = runScript(positives);
      const negativeHits = runScript(negatives);

      expect(negativeHits.size).toBe(0);
      for (const fixture of POSITIVE_FIXTURES) {
        const expected = [fixture.name, ...(fixture.extra ?? [])].sort();
        const scriptRules = [...positiveHits]
          .filter((hit) => hit.startsWith(`${fixture.name}:`))
          .map((hit) => hit.slice(fixture.name.length + 1))
          .sort();
        expect(scriptRules).toEqual(expected);
      }
    },
  );
});

describe("documented example key exemption (both twins)", () => {
  const example = "AKIA" + "IOSFODNN7EXAMPLE";
  const fakeLines = [
    `repository: 'aws_key = ${example}',`,
    `${example}`,
    `a ${example} b ${example}`,
  ];
  const realShaped = [
    // Same prefix and length, different body: still a credential shape.
    "key = " + "AKIA" + "QWERTYUIOP234567",
    // The example embedded in a longer run of key characters is not the example.
    "key = " + example + "X",
    "key = " + "Z" + example,
    // One documented example does not hide a second, real-shaped value on the line.
    `${example} ${"AKIA" + "QWERTYUIOP234567"}`,
    // One-character near-miss of the example (still key-shaped).
    "key = " + "AKIA" + "IOSFODNN7EXAMPLF",
    // Lowercase or underscore suffix is not a token boundary.
    "key = " + example + "a",
    "key = " + example + "_",
    "key = " + "_" + example,
  ];
  // Other rules must still fire on a line that carries the example.
  const crossPattern: readonly { rule: string; line: string }[] = [
    { rule: "password-assignment", line: "password: " + `"${example}"` },
    {
      rule: "basic-auth-url",
      line: "https://" + "alice" + ":" + "supersecret1" + "@" + example + ".example.invalid/x",
    },
    { rule: "token-assignment", line: "token: " + `"${example}.abcdefgh"` },
  ];

  it("TS: the documented example alone passes, real-shaped values still fail", () => {
    for (const line of fakeLines) expect(tsRules(line)).toEqual([]);
    for (const line of realShaped) expect(tsRules(line)).toEqual(["aws-access-key"]);
    for (const c of crossPattern) {
      expect(tsRules(c.line).sort()).toEqual([c.rule]);
      expect(tsRules(c.line)).not.toContain("aws-access-key");
    }
  });

  it("shell: the documented example alone passes, real-shaped values still fail", { timeout: 60_000 }, () => {
    const fakes: Record<string, string> = {};
    fakeLines.forEach((line, i) => (fakes[`fake-${i}`] = line));
    expect(runScript(fakes).size).toBe(0);
    const reals: Record<string, string> = {};
    realShaped.forEach((line, i) => (reals[`real-${i}`] = line));
    const hits = runScript(reals);
    realShaped.forEach((_, i) => expect(hits.has(`real-${i}:aws-access-key`)).toBe(true));
    const cross: Record<string, string> = {};
    crossPattern.forEach((c, i) => (cross[`cross-${i}`] = c.line));
    const crossHits = runScript(cross);
    crossPattern.forEach((c, i) => {
      const shellRules = shellRulesFor(crossHits, i);
      const tsSorted = tsRules(c.line).sort();
      expect(shellRules).toEqual(tsSorted);
      expect(tsSorted).toEqual([c.rule]);
      expect(shellRules).toEqual([c.rule]);
      expect(shellRules).not.toContain("aws-access-key");
      expect(tsSorted).not.toContain("aws-access-key");
    });
  });
});

it("malformed lane-diff input is refused and is never a clean rule set", () => {
  const validPath = "packages/x/src/fixture.txt";
  const validRecord = (): Record<string, unknown> => ({
    path: validPath,
    status: "added",
    addedLines: [{ line: 1, text: "test" }],
  });
  const verdictFor = (changedPaths: unknown, isProxy?: () => boolean) =>
    checkLaneDiff({
      allowedPathPrefixes: PREFIXES,
      secretPatterns: LANE_DIFF_SECRET_PATTERNS,
      changedPaths: changedPaths as readonly LaneDiffChangedPath[],
      ...(isProxy === undefined ? {} : { isProxy }),
    });
  // A refusal is the typed verdict: not ok, at least one finding, every
  // finding outside-allowed-paths, and never a secret-pattern finding.
  const expectRefused = (verdict: ReturnType<typeof verdictFor>) => {
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.length).toBeGreaterThan(0);
    expect(verdict.findings.map((f) => f.rule)).toEqual(
      verdict.findings.map(() => "outside-allowed-paths"),
    );
    expect(
      verdict.findings.some((f) => f.rule.startsWith("secret-pattern:")),
    ).toBe(false);
  };

  // Controls: a refusal that was a constant would fail here.
  const clean = verdictFor([validRecord()]);
  expect(clean.ok).toBe(true);
  expect(clean.findings).toEqual([]);
  const secretRecord = validRecord();
  secretRecord["addedLines"] = [
    { line: 1, text: "password: " + '"hunter2hunter2"' },
  ];
  const flagged = verdictFor([secretRecord]);
  expect(flagged.ok).toBe(false);
  expect(flagged.findings.map((f) => f.rule)).toEqual([
    "secret-pattern:password-assignment",
  ]);

  // tsRules: throws TypeError for a non-string, never an empty rule set.
  for (const bad of [null, undefined, 42, true, {}]) {
    expect(() => tsRules(bad as unknown as string)).toThrow(
      TypeError("tsRules: refused"),
    );
  }

  // shellRulesFor: throws TypeError for a non-Set, a bad index or a non-string member.
  const refusedShell = TypeError("shellRulesFor: refused");
  expect(() => shellRulesFor([] as unknown as Set<string>, 0)).toThrow(
    refusedShell,
  );
  expect(() => shellRulesFor(null as unknown as Set<string>, 0)).toThrow(
    refusedShell,
  );
  expect(() => shellRulesFor(new Set<string>(), -1)).toThrow(refusedShell);
  expect(() => shellRulesFor(new Set<string>(), 1.5)).toThrow(refusedShell);
  expect(() => shellRulesFor(new Set<string>(), Number.NaN)).toThrow(
    refusedShell,
  );
  expect(() =>
    shellRulesFor(new Set<string>(), "0" as unknown as number),
  ).toThrow(refusedShell);
  expect(() =>
    shellRulesFor(new Set<unknown>(["cross-0:a", 7]) as Set<string>, 0),
  ).toThrow(refusedShell);
  // A well-formed Set without the key is an empty list; names stay array members.
  expect(shellRulesFor(new Set(["cross-1:b"]), 0)).toEqual([]);
  expect(
    shellRulesFor(new Set(["cross-0:z", "cross-0:__proto__", "cross-0:a"]), 0),
  ).toEqual(["__proto__", "a", "z"]);

  // checkLaneDiff: a null or undefined input, or a changedPaths that is not
  // iterable, throws. It is never rewritten into ok: true.
  type Input = Parameters<typeof checkLaneDiff>[0];
  expect(() => checkLaneDiff(null as unknown as Input)).toThrow();
  expect(() => checkLaneDiff(undefined as unknown as Input)).toThrow();
  expect(() => verdictFor(null)).toThrow();
  expect(() => verdictFor(undefined)).toThrow();
  expect(() => verdictFor(42)).toThrow();

  // A changedPaths entry that is not a record is a typed refusal: null,
  // undefined, a number, a boolean, a short string, an array.
  // Cost: one snapshot call per entry, each a handful of primitives.
  for (const entry of [null, undefined, 42, true, "ab", [], [validRecord()]]) {
    expectRefused(verdictFor([entry]));
  }
  // A hole in changedPaths reads as undefined and is refused the same way.
  const holey = new Array<unknown>(1);
  expect(0 in holey).toBe(false);
  expectRefused(verdictFor(holey));

  // A string changedPaths value is walked per character and never throws:
  // each character is a short string entry and is refused on its own.
  const perChar = verdictFor("abc");
  expectRefused(perChar);
  expect(perChar.findings).toHaveLength(3);

  // An addedLines hole: length 2 with index 0 missing refuses the record.
  const holeLines = validRecord();
  const sparse = new Array<unknown>(2);
  sparse[1] = { line: 2, text: "test" };
  expect(0 in sparse).toBe(false);
  holeLines["addedLines"] = sparse;
  expectRefused(verdictFor([holeLines]));

  // A hostile own accessor for path is refused without being invoked.
  let getterRan = false;
  const accessorRecord = validRecord();
  delete accessorRecord["path"];
  Object.defineProperty(accessorRecord, "path", {
    enumerable: true,
    configurable: true,
    get() {
      getterRan = true;
      return validPath;
    },
  });
  expectRefused(verdictFor([accessorRecord]));
  expect(getterRan).toBe(false);

  // An enumerable own data property named constructor, prototype or __proto__
  // fails validation. defineProperty keeps __proto__ an own key.
  for (const key of ["constructor", "prototype", "__proto__"]) {
    const polluted = validRecord();
    Object.defineProperty(polluted, key, {
      value: "x",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(Object.keys(polluted)).toContain(key);
    expectRefused(verdictFor([polluted]));
  }

  // A lying length (maxArrayLength is 100_000) is refused before key
  // enumeration. Cost: one descriptor read, no 100_001-slot fill.
  const lying = validRecord();
  const lyingLines: unknown[] = [{ line: 1, text: "test" }];
  lyingLines.length = 100_001;
  lying["addedLines"] = lyingLines;
  expectRefused(verdictFor([lying]));

  // Too many keys (17 own enumerable keys, maxKeys is 16). Cost: the walk
  // stops at maxKeys + 1.
  const manyKeys = validRecord();
  for (let i = 0; i < 14; i += 1) manyKeys[`extra_${i}`] = i;
  expect(Object.keys(manyKeys)).toHaveLength(17);
  expectRefused(verdictFor([manyKeys]));

  // A large line (maxStringLength is 1_048_576) is refused. Cost: one string,
  // one call, no pattern scan and no loop.
  const largeLine = validRecord();
  largeLine["addedLines"] = [{ line: 1, text: "x".repeat(1_048_577) }];
  const largeVerdict = verdictFor([largeLine]);
  expectRefused(largeVerdict);
  expect(
    largeVerdict.findings.some(
      (f) => f.rule === "secret-pattern:password-assignment",
    ),
  ).toBe(false);

  // isProxy: () => true refuses before any trap runs, and does not throw.
  expectRefused(verdictFor([validRecord()], () => true));

  // A Proxy whose traps throw, with the default detector, is a typed refusal
  // (hostile), not a thrown error.
  const thrower = (): never => {
    throw new Error("trap");
  };
  const trapped = new Proxy(validRecord(), {
    get: thrower,
    has: thrower,
    ownKeys: thrower,
    getOwnPropertyDescriptor: thrower,
    getPrototypeOf: thrower,
  });
  expect(() => verdictFor([trapped])).not.toThrow();
  expectRefused(verdictFor([trapped]));
});
