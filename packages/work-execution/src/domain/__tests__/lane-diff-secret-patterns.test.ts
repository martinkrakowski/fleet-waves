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
      expect(shellRules).toEqual([c.rule]);
      expect(shellRules).not.toContain("aws-access-key");
    });
  });
});

it("malformed lane-diff input is refused and is never a clean rule set", () => {
  // tsRules throws on non-string input
  // @ts-expect-error - tested at runtime, tsRules refuses non-string input
  expect(() => tsRules(null)).toThrow(TypeError("tsRules: refused"));
  // @ts-expect-error - tested at runtime, tsRules refuses non-string input
  expect(() => tsRules(undefined)).toThrow(TypeError("tsRules: refused"));
  // @ts-expect-error - tested at runtime, tsRules refuses non-string input
  expect(() => tsRules(42)).toThrow(TypeError("tsRules: refused"));
  // @ts-expect-error - tested at runtime, tsRules refuses non-string input
  expect(() => tsRules(true)).toThrow(TypeError("tsRules: refused"));
  // @ts-expect-error - tested at runtime, tsRules refuses non-string input
  expect(() => tsRules({})).toThrow(TypeError("tsRules: refused"));

  // checkLaneDiff refuses lying length
  const lyingLength = {
    path: "packages/x/src/fixture.txt",
    status: "added" as const,
    addedLines: [{ line: 1, text: "test" }],
  };
  lyingLength.addedLines.length = 100_001;
  const verdict = checkLaneDiff({
    allowedPathPrefixes: PREFIXES,
    secretPatterns: LANE_DIFF_SECRET_PATTERNS,
    changedPaths: [lyingLength],
  });
  expect(verdict.ok).toBe(false);
  expect(verdict.findings).toHaveLength(1);
  expect(verdict.findings[0].rule).toBe("outside-allowed-paths");

  // checkLaneDiff refuses too many keys (17 top-level keys, maxKeys is 16)
  const tooManyKeys: Record<string, string> = {};
  for (let i = 1; i <= 17; i += 1) {
    tooManyKeys["key_" + i] = "value_" + i;
  }
  const verdict2 = checkLaneDiff({
    allowedPathPrefixes: PREFIXES,
    secretPatterns: LANE_DIFF_SECRET_PATTERNS,
    changedPaths: [
      {
        path: "packages/x/src/fixture.txt",
        status: "added",
        ...tooManyKeys,
        addedLines: [{ line: 1, text: "test" }],
      },
    ],
  });
  expect(verdict2.ok).toBe(false);
  expect(verdict2.findings).toHaveLength(1);
  expect(verdict2.findings[0].rule).toBe("outside-allowed-paths");

  // checkLaneDiff refuses proxy (isProxy detector refuses before trap runs)
  const verdict4 = checkLaneDiff({
    allowedPathPrefixes: PREFIXES,
    secretPatterns: LANE_DIFF_SECRET_PATTERNS,
    changedPaths: [{ path: "packages/x/src/fixture.txt", status: "added", addedLines: [] }],
    isProxy: () => true,
  });
  expect(verdict4.ok).toBe(false);
  expect(verdict4.findings).toHaveLength(1);
  expect(verdict4.findings[0].rule).toBe("outside-allowed-paths");
});
