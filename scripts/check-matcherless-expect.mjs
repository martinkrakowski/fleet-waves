#!/usr/bin/env node
// CB36: fails when a test file the change adds or modifies contains a matcherless assertion,
// an `expect(x)` (or `expect.soft(x)`, `expect.poll(...)`) whose result is discarded, so it
// asserts nothing. SonarCloud blocked a reviewed PR on such a call; this check catches it
// in the lane gate instead.
//
// Test files are `*.test.*` and `*.spec.*` for ts, tsx, mts, js, jsx, mjs and anything under
// a `__tests__` or `tests` directory. A call is reported only when some line of its statement is
// an added line (or the file is untracked), so existing code never blocks a change but a
// matcher deleted from a multi-line expect is caught. Output is file and
// line only, never source text. The base handling is the same as scripts/check-duplication.mjs.
//
// Usage:
//   node scripts/check-matcherless-expect.mjs --base <rev> [--root <dir>]
//   node scripts/check-matcherless-expect.mjs -h | --help
//
// Exit codes: 0 clean, 1 at least one matcherless expect, 2 usage or setup error.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addedLinesByFile } from "./added-lines.mjs";

const NAME = "check-matcherless-expect";
// Git settings fixed for every call, so the settings of the checked tree do not apply to them.
const GIT_SETTINGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.attributesFile=/dev/null",
];
const TEST_FILE = /(?:\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$)|(?:(?:^|\/)(?:__tests__|tests)\/.+\.(?:[cm]?[jt]s|[jt]sx)$)/;
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function usage(message) {
  console.error(`${NAME}: ${message}; usage: node scripts/${NAME}.mjs --base <rev> [--root <dir>]`);
  process.exit(2);
}

/**
 * The `{ start, end }` 1-based line span of every matcherless `expect(...)` call in one source text: an `expect`,
 * `expect.soft` or `expect.poll` call that is the whole expression of a statement (optionally
 * awaited, voided, parenthesised or wrapped in a type assertion such as `as unknown`, `!` or `satisfies`), so no matcher is ever called on it. Pure over the supplied TypeScript module.
 */
export function matcherlessExpectLines(ts, fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lines = [];
  const isExpectCallee = (callee) =>
    (ts.isIdentifier(callee) && callee.text === "expect") ||
    (ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "expect" &&
      (callee.name.text === "soft" || callee.name.text === "poll"));
  const visit = (node) => {
    if (ts.isExpressionStatement(node)) {
      let expr = node.expression;
      while (
        ts.isAwaitExpression(expr) ||
        ts.isVoidExpression(expr) ||
        ts.isParenthesizedExpression(expr) ||
        ts.isAsExpression(expr) ||
        ts.isTypeAssertionExpression(expr) ||
        ts.isNonNullExpression(expr) ||
        ts.isSatisfiesExpression(expr)
      )
        expr = expr.expression;
      if (ts.isCallExpression(expr) && isExpectCallee(expr.expression))
        lines.push({
          start: sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1,
          end: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

function main(argv) {
  let rootArg;
  let baseArg;
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
      process.stdout.write(`${source.slice(0, source.indexOf("\nimport "))}\n`);
      process.exit(0);
    } else if (arg === "--base") {
      if (i + 1 >= argv.length) usage("--base needs a revision");
      i += 1;
      baseArg = argv[i];
    } else if (arg === "--root") {
      if (i + 1 >= argv.length) usage("--root needs a directory");
      i += 1;
      rootArg = argv[i];
    } else usage(`unexpected argument ${arg}`);
  }
  if (!baseArg) usage("--base <rev> is required");
  if (baseArg.startsWith("-") || !/^[A-Za-z0-9._/~^@{}-]{1,200}$/.test(baseArg)) usage("--base must be a revision name");

  const gitDir = () => (rootArg ? path.resolve(rootArg) : process.cwd());
  const gitOrDie = (args) => {
    try {
      return execFileSync("git", ["-C", gitDir(), ...GIT_SETTINGS, ...args], { maxBuffer: 1 << 28, encoding: "utf8" }).trim();
    } catch {
      console.error(`${NAME}: git ${args[0]} failed under ${gitDir()}`);
      process.exit(2);
    }
  };
  const top = gitOrDie(["rev-parse", "--show-toplevel"]);
  if (rootArg) {
    let real;
    try {
      real = realpathSync(path.resolve(rootArg));
    } catch {
      usage("--root must be an existing directory");
    }
    if (real !== realpathSync(top)) usage("--root must be the top of a git worktree");
  }
  const baseSha = gitOrDie(["rev-parse", "--verify", "--end-of-options", `${baseArg}^{commit}`]);
  if (!/^[0-9a-f]{40,64}$/.test(baseSha)) usage("--base did not resolve to a commit");
  const mergeBase = gitOrDie(["merge-base", baseSha, "HEAD"]);
  const nulNames = (args) => gitOrDie(args).split("\0").filter(Boolean);
  const untracked = new Set(nulNames(["ls-files", "-z", "--others", "--exclude-standard"]));
  const deleted = new Set(nulNames(["ls-files", "-z", "--deleted"]));
  const changed = [
    ...new Set([...nulNames(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--diff-filter=AMR", mergeBase]), ...untracked]),
  ]
    .filter((rel) => TEST_FILE.test(rel) && !deleted.has(rel) && !rel.split("/").includes("node_modules"))
    .sort(byCodeUnit);

  let ts;
  try {
    ts = createRequire(path.join(top, "package.json"))("typescript");
  } catch {
    console.error(`${NAME}: typescript is not resolvable from ${top}`);
    process.exit(2);
  }

  const addedByFile = addedLinesByFile(gitOrDie, mergeBase);
  const findings = [];
  for (const rel of changed) {
    let text;
    try {
      text = readFileSync(path.join(top, rel), "utf8");
    } catch {
      console.error(`${NAME}: cannot read ${rel} under ${top}`);
      process.exit(2);
    }
    const added = addedByFile.get(rel) ?? new Set();
    for (const { start, end } of matcherlessExpectLines(ts, rel, text)) {
      let touched = untracked.has(rel);
      for (let n = start; n <= end && !touched; n += 1) touched = added.has(n);
      if (touched) findings.push(`${NAME}: ${rel}:${start} expect() without a matcher`);
    }
  }
  if (findings.length === 0) {
    console.log(`${NAME}: clean`);
    process.exit(0);
  }
  for (const line of findings.sort(byCodeUnit)) console.log(line);
  console.log(`${NAME}: ${findings.length} matcherless expect call(s)`);
  process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv);
  } catch {
    console.error(`${NAME}: internal error`);
    process.exit(2);
  }
}
