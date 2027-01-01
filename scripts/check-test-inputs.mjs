#!/usr/bin/env node
// Fails when a test names a file outside its workspace that is not in the cache key of its test task. turbo
// uses a stored test result again while that key stays the same, so a change of such a file would run no test.
//
// The texts of each test file, and of each helper in a test folder, are read for tracked paths:
//   - a text that starts with `..`, seen from the folder of the file;
//   - when such a text leads to a folder above the workspace: every other text, seen from that folder;
//   - a row of two or more texts in one call, such as `join(dir, "scripts", "x.sh")`, seen from the root.
// turbo itself says what the key covers: the inputs of the task and of every task it depends on, and the
// global files.
//
// It cannot see a path that is put together at run time, a path that only the code under test or a started
// program holds, or a file that a named file loads in turn. Only a trace of the file opens of a whole test run
// (strace) shows those.
//
//   node scripts/check-test-inputs.mjs     exit 0 clean, 1 findings
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const posix = path.posix;
const TEST_CODE = /(?:\.(?:test|spec)\.|\/(?:__tests__|tests?)\/.*\.)[cm]?[jt]sx?$/;
// What a test that walks over whole workspaces reads in them.
const WORKSPACE_CODE = /(?:\.[cm]?tsx?|\/package\.json)$/;

// Texts that are the same as a tracked path, and are not read from this repository: each with its reason.
const NOT_READ = new Map([
  ["apps/api/test/release-canary-built.test.ts AGENTS.md", "written into a sample repository"],
  ["apps/api/test/release-canary-built.test.ts .gitignore", "written into a sample repository"],
  ["apps/web/src/app/button-contrast.test.ts packages", "the first part of a row that names two files"],
  ["packages/brief-knowledge/src/infrastructure/adapters/__tests__/git-shelf-provider.test.ts .architecture/manifest.yaml", "written into a sample repository"],
  ["packages/work-execution/src/__tests__/pv7-1-sidecars.test.ts fleet-v2", "the name of a repository"],
  ["packages/work-execution/src/infrastructure/adapters/__tests__/GatePredicateAdapter.detached.test.ts scripts/check-turbo-env.mjs", "written into a sample repository"],
  ["packages/work-execution/src/infrastructure/adapters/__tests__/MutationProofRun.helper.test.ts fleet-v2", "a folder in a temporary folder"],
  ["packages/work-execution/src/infrastructure/adapters/__tests__/MutationProofRun.helper.test.ts .gitignore", "written into a sample repository"],
]);

const fixedText = (node) => {
  if (ts.isStringLiteralLike(node)) return node.text;
  // The folder in front of the first value of a template.
  return ts.isTemplateExpression(node) ? node.head.text.replace(/[^/]*$/, "") : "";
};

/** The single texts of a source file, and the rows of texts in one call. */
function textsOf(file, source) {
  const single = new Set();
  const rows = new Set();
  const visit = (node) => {
    single.add(fixedText(node));
    if (ts.isCallExpression(node)) {
      const parts = node.arguments.map(fixedText);
      while (parts[0] === "") parts.shift();
      if (parts.length > 1 && !parts.includes("")) rows.add(parts.join("/"));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false));
  const usable = (text) => text !== "" && text.length < 300 && !/[\s*]/.test(text);
  return { single: [...single].filter(usable), rows: [...rows].filter(usable) };
}

/** The tracked files, and for each folder the files in it. */
export function indexOf(files) {
  const folders = new Map();
  for (const file of files) {
    for (let at = posix.dirname(file); at !== "."; at = posix.dirname(at)) {
      if (!folders.has(at)) folders.set(at, []);
      folders.get(at).push(file);
    }
  }
  return { files: new Set(files), folders };
}

/** The tracked files a path stands for: itself, the source of a `.js` import, or what is in the folder. */
function filesAt(index, target) {
  const file = [target, target.replace(/\.([cm]?)js$/, ".$1ts"), target.replace(/\.js$/, ".tsx")].find((name) => index.files.has(name));
  if (file) return [file];
  const inFolder = index.folders.get(target) ?? [];
  return /^(?:apps|packages)(?:\/[^/]+)?$/.test(target) ? inFolder.filter((name) => WORKSPACE_CODE.test(name)) : inFolder;
}

/** The tracked paths outside the workspace folder `directory` that one source file names. */
export function namedOutside({ directory, file, source, index }) {
  const inside = (target) => target === directory || target.startsWith(`${directory}/`);
  const above = (target) => target === "." || directory.startsWith(`${target}/`);
  const join = (base, text) => posix.join(base, text).replace(/(.)\/$/, "$1");
  const { single, rows } = textsOf(file, source);
  const texts = [...single, ...rows];
  const stepped = texts.filter((text) => text.startsWith("..")).map((text) => join(posix.dirname(file), text));
  const bases = [...new Set(stepped.filter(above))];
  const plain = texts.filter((text) => !/^(?:\/|\.\.?(?:\/|$))/.test(text));
  const named = [
    ...stepped.filter((target) => !above(target)),
    ...bases.flatMap((base) => plain.map((text) => join(base, text))),
    ...rows.map((text) => join(".", text)).filter((target) => index.files.has(target)),
  ];
  return [...new Set(named)].filter((target) => target !== "." && !inside(target) && filesAt(index, target).length > 0);
}

/** The files in the cache key of one task, from the answer of `turbo run test --dry=json`. */
export function keyFiles(run, taskId) {
  const tasks = new Map(run.tasks.map((task) => [task.taskId, task]));
  const files = new Set(Object.keys(run.globalCacheInputs.files));
  const ids = new Set([taskId]);
  for (const id of ids) {
    const { directory, inputs, dependencies } = tasks.get(id);
    for (const input of Object.keys(inputs)) files.add(posix.join(directory, input));
    for (const next of dependencies) ids.add(next);
  }
  return files;
}

/** True when a source file can name a path outside its workspace; the others need no parsing. */
function canStepOut(file, source, rootNames) {
  const depth = file.split("/").length - 2;
  return new RegExp(`(?:\\.\\.[/"'\`,\\s]*){${depth}}|["'\`](?:${rootNames})(?:/[^"'\`]*)?["'\`]\\s*,`).test(source);
}

/** One line for each path that a test names and the key of its test task does not cover. */
export function inputProblems({ run, files, read, notRead = NOT_READ }) {
  const index = indexOf(files);
  const rootNames = [...new Set(files.map((file) => file.split("/")[0].replaceAll(".", "\\.")))].join("|");
  const problems = [];
  const unused = new Set(notRead.keys());
  for (const { taskId, directory } of run.tasks.filter((task) => task.task === "test" && task.command !== "<NONEXISTENT>")) {
    const key = keyFiles(run, taskId);
    for (const file of files.filter((name) => name.startsWith(`${directory}/`) && TEST_CODE.test(name))) {
      const source = read(file);
      if (!canStepOut(file, source, rootNames)) continue;
      for (const target of namedOutside({ directory, file, source, index })) {
        const missing = filesAt(index, target).filter((name) => !key.has(name));
        if (missing.length === 0) continue;
        if (notRead.has(`${file} ${target}`)) unused.delete(`${file} ${target}`);
        else problems.push(`${file} names ${target}, and ${missing[0]} is no input of ${taskId}`);
      }
    }
  }
  return [...problems, ...[...unused].map((entry) => `the exception "${entry}" is not needed`)];
}

function main() {
  const options = { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 };
  const problems = inputProblems({
    run: JSON.parse(execFileSync(path.join(root, "node_modules", ".bin", "turbo"), ["run", "test", "--dry=json"], options)),
    files: execFileSync("/usr/bin/git", ["ls-files"], options).split("\n").filter(Boolean),
    read: (file) => readFileSync(path.join(root, file), "utf8"),
  });
  for (const problem of problems) console.error(`test-inputs: ${problem}`);
  if (problems.length === 0) console.log("test-inputs: every path a test names outside its workspace is an input of its test task");
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
