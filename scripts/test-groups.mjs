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
// Tests run by node itself, not by vitest, so `yarn test` never covered them.
const NODE_TESTS = "scripts/__tests__/";
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * The problems with a split; empty when it is exact. `all` and each value of `groups` list the
 * test tasks as `{ package, directory }`; `files` are tracked paths; `workflow` is gate.yml's text.
 */
export function splitProblems({ all, groups, files, workflow }) {
  const problems = [];
  if (all.length === 0) problems.push("turbo reports no test task at all");
  const known = new Set(all.map((task) => task.package));
  const owners = new Map(all.map((task) => [task.package, []]));
  for (const [group, tasks] of Object.entries(groups)) {
    if (tasks.length === 0) problems.push(`group ${group} runs no test task`);
    for (const task of tasks) {
      if (known.has(task.package)) owners.get(task.package).push(group);
      else problems.push(`group ${group} runs ${task.package}, which yarn test does not`);
    }
  }
  for (const [name, owning] of owners) {
    if (owning.length !== 1) problems.push(`${name} is in ${owning.length} groups (${owning.join(", ") || "none"})`);
  }
  for (const file of files) {
    if (TEST_FILE.test(file) && !file.startsWith(NODE_TESTS) && !all.some((task) => file.startsWith(`${task.directory}/`))) {
      problems.push(`${file} is in no tested workspace`);
    }
  }
  // gate.yml: `rest` is a plain step, the others are the entries of the one `group: [...]` matrix.
  const code = workflow.replace(/^\s*#.*$/gm, "");
  const direct = [...code.matchAll(/test-groups\.mjs run ([\w-]+)/g)].map((match) => match[1]);
  const matrixSteps = [...code.matchAll(/test-groups\.mjs run \$\{\{ matrix\.group \}\}/g)].length;
  const matrices = [...code.matchAll(/^\s*group: \[([^\]]*)\]/gm)].map((match) => match[1].split(",").map((entry) => entry.trim()));
  if (matrixSteps !== 1 || matrices.length !== 1) problems.push("gate.yml must have one test group matrix and one step that runs it");
  const run = [...direct, ...matrices.flat()].sort();
  const wanted = Object.keys(groups).sort();
  if (run.join() !== wanted.join()) problems.push(`gate.yml runs the groups [${run}], expected [${wanted}]`);
  return problems;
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
      files: execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\n"),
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
