#!/usr/bin/env node
// Splits `yarn test` over several CI machines, one group of workspaces each. The two slowest
// workspaces have a group of their own; `rest` is everything else, stated as an exclusion, so a
// new workspace lands in it without an edit here.
//
//   node scripts/test-groups.mjs run <group>   run one group's tests
//   node scripts/test-groups.mjs check         fail unless the groups are exactly `yarn test`
//
// `check` asks turbo which test tasks each group runs, and fails when a task belongs to no group
// or to two, when a tracked vitest file lies outside every tested workspace, or when gate.yml
// does not run every group exactly once.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const turbo = path.join(root, "node_modules", ".bin", "turbo");

const ALONE = { "work-execution": "@fleet/work-execution", cli: "@fleet/cli" };
export const GROUPS = {
  rest: Object.values(ALONE).map((name) => `--filter=!${name}`),
  ...Object.fromEntries(Object.entries(ALONE).map(([group, name]) => [group, [`--filter=${name}`]])),
};
// Tests run by node itself, not by vitest: gate.yml runs every one of them with this command.
const NODE_TESTS = /^scripts\/__tests__\/[^/]+\.test\.mjs$/;
const NODE_TESTS_COMMAND = "run: node --test scripts/__tests__/*.test.mjs && ";
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

// Bytewise order, the same on every host and locale.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (names) => [...names].sort(byCodeUnit).join(", ");

function groupProblems(all, groups) {
  const problems = all.length === 0 ? ["turbo reports no test task at all"] : [];
  const owners = new Map(all.map((task) => [task.package, []]));
  for (const [group, tasks] of Object.entries(groups)) {
    if (tasks.length === 0) problems.push(`group ${group} runs no test task`);
    for (const task of tasks) {
      const owning = owners.get(task.package);
      if (owning) owning.push(group);
      else problems.push(`group ${group} runs ${task.package}, which yarn test does not`);
    }
  }
  for (const [name, owning] of owners) {
    if (owning.length !== 1) problems.push(`${name} is in ${owning.length} groups (${owning.join(", ") || "none"})`);
  }
  return problems;
}

function fileProblems(all, files) {
  const tested = (file) => NODE_TESTS.test(file) || all.some((task) => file.startsWith(`${task.directory}/`));
  return files.filter((file) => TEST_FILE.test(file) && !tested(file)).map((file) => `${file} is in no tested workspace`);
}

// `rest` is a plain step; the other groups are the entries of the one `group: [...]` matrix.
function workflowProblems(groups, workflow) {
  const lines = workflow.split("\n").map((line) => line.trim());
  const command = "run: node scripts/test-groups.mjs run ";
  const steps = lines.filter((line) => line.startsWith(command)).map((line) => line.slice(command.length));
  const direct = steps.filter((step) => step !== "${{ matrix.group }}");
  const matrices = lines
    .filter((line) => line.startsWith("group: [") && line.endsWith("]"))
    .map((line) => line.slice("group: [".length, -1).split(",").map((entry) => entry.trim()));
  const problems = [];
  if (steps.length - direct.length !== 1 || matrices.length !== 1) {
    problems.push("gate.yml must have one test group matrix and one step that runs it");
  }
  if (lines.filter((line) => line.startsWith(NODE_TESTS_COMMAND)).length !== 1) {
    problems.push("gate.yml must run every scripts/__tests__/*.test.mjs in one step");
  }
  const run = sorted([...direct, ...matrices.flat()]);
  const wanted = sorted(Object.keys(groups));
  if (run !== wanted) problems.push(`gate.yml runs the groups [${run}], expected [${wanted}]`);
  return problems;
}

/**
 * The problems with a split; empty when it is exact. `all` and each value of `groups` list the
 * test tasks as `{ package, directory }`; `files` are tracked paths; `workflow` is gate.yml's text.
 */
export function splitProblems({ all, groups, files, workflow }) {
  return [...groupProblems(all, groups), ...fileProblems(all, files), ...workflowProblems(groups, workflow)];
}

function testTasks(filters) {
  const text = execFileSync(turbo, ["run", "test", "--dry=json", ...filters], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return JSON.parse(text).tasks.filter((task) => task.task === "test" && task.command !== "<NONEXISTENT>");
}

function main([command, group, ...extra]) {
  if (command === "run" && Object.hasOwn(GROUPS, group ?? "") && extra.length === 0) {
    // A group of one vitest workspace must find tests; the workspace script alone would pass with none.
    const vitestArgs = Object.hasOwn(ALONE, group) ? ["--", "--no-passWithNoTests"] : [];
    const result = spawnSync(turbo, ["run", "test", ...GROUPS[group], ...vitestArgs], { cwd: root, stdio: "inherit" });
    return result.status ?? 1;
  }
  if (command === "check" && group === undefined) {
    const all = testTasks([]);
    const problems = splitProblems({
      all,
      groups: Object.fromEntries(Object.entries(GROUPS).map(([name, filters]) => [name, testTasks(filters)])),
      files: execFileSync("/usr/bin/git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\n"),
      workflow: readFileSync(path.join(root, ".github/workflows/gate.yml"), "utf8"),
    });
    for (const problem of problems) console.error(`test-groups: ${problem}`);
    if (problems.length === 0) console.log(`test-groups: ${all.length} test tasks, each in exactly one of ${Object.keys(GROUPS).length} groups`);
    return problems.length === 0 ? 0 : 1;
  }
  console.error("usage: node scripts/test-groups.mjs run <" + Object.keys(GROUPS).join("|") + "> | check");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
