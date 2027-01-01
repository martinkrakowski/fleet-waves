import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { inputProblems } from "../check-test-inputs.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = (directory) => JSON.parse(readFileSync(path.join(root, directory, "turbo.json"), "utf8"));

const FILES = [
  "bin/tool",
  "docs/guide/start.md",
  "packages/a/src/__tests__/x.test.ts",
  "packages/a/src/own.ts",
  "packages/b/README.md",
  "packages/b/src/b.ts",
  "packages/c/src/c.ts",
  "root.json",
];
const TEST = "packages/a/src/__tests__/x.test.ts";

/** The problems when the one test of workspace `a`, which depends on the build of `c`, has this source. */
function problemsOf(source, { inputs = [], notRead = new Map() } = {}) {
  const named = (list) => Object.fromEntries(list.map((file) => [path.posix.relative("packages/a", file), "hash"]));
  const run = {
    globalCacheInputs: { files: { "root.json": "hash" } },
    tasks: [
      { taskId: "a#test", task: "test", command: "vitest", directory: "packages/a", inputs: named(inputs), dependencies: ["c#build"] },
      { taskId: "c#build", task: "build", command: "tsc", directory: "packages/c", inputs: { "src/c.ts": "hash" }, dependencies: [] },
    ],
  };
  return inputProblems({ run, files: FILES, read: (file) => (file === TEST ? source : ""), notRead });
}

const UNCOVERED = {
  "a file by its relative path": ["new URL('../../../b/src/b.ts', import.meta.url)", "packages/b/src/b.ts"],
  "the source of an import": ["import { b } from '../../../b/src/b.js'", "packages/b/src/b.ts"],
  "a file seen from a folder above the workspace": ["const ROOT = '../../../..'; read(ROOT, 'bin/tool')", "bin/tool"],
  "a folder seen from a folder above the workspace": ["const ROOT = '../../../../'; walk(ROOT + 'docs')", "docs/guide/start.md"],
  "a file below a folder that is found by walking up": ["join(dir, 'bin', 'tool')", "bin/tool"],
  "the folder in front of a value": ["new URL(`../../../../docs/guide/${name}`, import.meta.url)", "docs/guide/start.md"],
};
for (const [name, [source, file]] of Object.entries(UNCOVERED)) {
  test(`reports ${name}, and not once it is an input`, () => {
    const problems = problemsOf(source);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.ok(problems[0].startsWith(`${TEST} names `) && problems[0].endsWith(`, and ${file} is no input of a#test`), problems[0]);
    assert.deepEqual(problemsOf(source, { inputs: [file] }), []);
  });
}

test("accepts own files, files of a dependency, global files and paths that do not exist", () => {
  const source = "const ROOT = '../../../..'; r('../own.ts', '../../../c/src/c.ts'); r(ROOT, 'root.json'); r(ROOT, 'no/file')";
  assert.deepEqual(problemsOf(source), []);
});

test("accepts a path with an exception, and reports an exception that is not needed", () => {
  const notRead = new Map([[`${TEST} bin/tool`, "a sample name"]]);
  assert.deepEqual(problemsOf("join(dir, 'bin', 'tool')", { notRead }), []);
  assert.deepEqual(problemsOf("", { notRead }), [`the exception "${TEST} bin/tool" is not needed`]);
});

test("every path that a test of this repository names outside its workspace is an input of its test task", () => {
  const result = spawnSync(process.execPath, [path.join(root, "scripts/check-test-inputs.mjs")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("the affected-only selection follows the declared inputs of a task", () => {
  assert.equal(config(".").futureFlags?.filterUsingTasks, true);
});

test("a workspace with own test inputs keeps those of the root file", () => {
  const workspaces = spawnSync("/usr/bin/git", ["ls-files", "apps/*/turbo.json", "packages/*/turbo.json"], { cwd: root, encoding: "utf8" });
  const lists = workspaces.stdout.trim().split("\n").map((file) => [file, config(path.dirname(file)).tasks.test?.inputs]);
  assert.ok(lists.length > 0);
  for (const [file, inputs] of lists) assert.ok(inputs === undefined || inputs[0] === "$TURBO_EXTENDS$", file);
});
