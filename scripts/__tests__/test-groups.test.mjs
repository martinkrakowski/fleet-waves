import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { GROUPS, splitProblems } from "../test-groups.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const task = (name) => ({ package: name, directory: name });
const exact = () => ({
  all: [task("a"), task("b"), task("c")],
  groups: { rest: [task("a")], "work-execution": [task("b")], cli: [task("c")] },
  files: ["a/x.test.ts", "b/x.spec.tsx", "c/x.ts", "docs/x.md", "scripts/__tests__/x.test.mjs"],
  workflow: readFileSync(path.join(root, ".github/workflows/gate.yml"), "utf8"),
});

test("an exact split with the real workflow has no problem", () => {
  assert.deepEqual(new Set(Object.keys(exact().groups)), new Set(Object.keys(GROUPS)));
  assert.deepEqual(splitProblems(exact()), []);
});

const broken = {
  "a workspace in no group": [(s) => s.all.push(task("d")), /d is in 0 groups/],
  "a workspace in two groups": [(s) => s.groups.cli.push(task("a")), /a is in 2 groups/],
  "a group with nothing to run": [(s) => (s.groups.cli = []), /group cli runs no test task/],
  "a group running an unknown workspace": [(s) => s.groups.cli.push(task("z")), /z, which yarn test does not/],
  "no test task at all": [(s) => (s.all = []), /no test task at all/],
  "a test file outside every workspace": [(s) => s.files.push("lib/x.test.ts"), /lib\/x\.test\.ts is in no tested workspace/],
  "a group missing from the matrix": [(s) => (s.workflow = s.workflow.replace("[work-execution, cli]", "[cli]")), /runs the groups \[cli, rest\]/],
  "a group twice in the matrix": [(s) => (s.workflow = s.workflow.replace("[work-execution, cli]", "[work-execution, cli, cli]")), /runs the groups/],
  "the rest step commented out": [(s) => (s.workflow = s.workflow.replace("run: node scripts/test-groups.mjs run rest", "# run: node scripts/test-groups.mjs run rest")), /runs the groups \[cli, work-execution\]/],
  "a script test the node step would not match": [(s) => s.files.push("scripts/__tests__/x.test.js"), /x\.test\.js is in no tested workspace/],
  "the node step naming one file": [(s) => (s.workflow = s.workflow.replace("__tests__/*.test.mjs", "__tests__/test-groups.test.mjs")), /must run every scripts/],
  "the matrix step gone": [(s) => (s.workflow = s.workflow.replace("test-groups.mjs run ${{ matrix.group }}", "true")), /one step that runs it/],
};
for (const [name, [breakIt, expected]] of Object.entries(broken)) {
  test(`refuses ${name}`, () => {
    const split = exact();
    breakIt(split);
    assert.match(splitProblems(split).join("\n"), expected);
  });
}

test("a wrong argument is a usage error and runs nothing", () => {
  for (const args of [[], ["run"], ["run", "nope"], ["run", "cli", "extra"], ["check", "x"]]) {
    assert.equal(spawnSync(process.execPath, [path.join(root, "scripts/test-groups.mjs"), ...args]).status, 2, args.join(" "));
  }
});
