#!/usr/bin/env node
// Report-only list of slow tests from Vitest JSON reporter output.
// Prints every test whose duration exceeds the budget as `file :: test title :: ms`, slowest first.
// Skipped/pending tests (duration null or absent) are ignored. Nothing is printed when no test is slow.
// Exit 0 for valid input (never a gate failure), 2 for a usage error or invalid input.
// Usage: node scripts/slow-tests-report.mjs [--budget-ms <ms>] <vitest-json-file...>
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BUDGET_MS = 2000;
// Bytewise order, the same on every host and locale.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const USAGE = "usage: node scripts/slow-tests-report.mjs [--budget-ms <ms>] <vitest-json-file...>";

export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReportError";
  }
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function parseBudget(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ReportError(`--budget-ms needs a value\n${USAGE}`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ReportError(`--budget-ms must be a finite number greater than 0, got "${raw}"`);
  }
  return value;
}

export function parseArgs(argv) {
  let budgetMs = DEFAULT_BUDGET_MS;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--budget-ms") {
      i += 1;
      budgetMs = parseBudget(argv[i]);
    } else if (arg.startsWith("--budget-ms=")) {
      budgetMs = parseBudget(arg.slice("--budget-ms=".length));
    } else if (arg.startsWith("--")) {
      throw new ReportError(`unknown option ${arg}\n${USAGE}`);
    } else {
      files.push(arg);
    }
  }
  if (files.length === 0) {
    throw new ReportError(`no input files given\n${USAGE}`);
  }
  return { budgetMs, files };
}

export function extractSlowTests(jsonText, filePath, budgetMs) {
  let root;
  try {
    root = JSON.parse(jsonText);
  } catch (error) {
    throw new ReportError(`${filePath}: cannot parse JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(root)) {
    throw new ReportError(`${filePath}: schema error: root must be an object`);
  }
  if (!Array.isArray(root.testResults)) {
    throw new ReportError(`${filePath}: schema error: testResults must be an array`);
  }
  const slow = [];
  root.testResults.forEach((suite, suiteIndex) => {
    if (!isRecord(suite)) {
      throw new ReportError(`${filePath}: schema error: testResults[${suiteIndex}] must be an object`);
    }
    if (typeof suite.name !== "string") {
      throw new ReportError(`${filePath}: schema error: testResults[${suiteIndex}].name must be a string`);
    }
    if (!Array.isArray(suite.assertionResults)) {
      throw new ReportError(`${filePath}: schema error: testResults[${suiteIndex}].assertionResults must be an array`);
    }
    suite.assertionResults.forEach((test, testIndex) => {
      const where = `${filePath}: schema error: testResults[${suiteIndex}].assertionResults[${testIndex}]`;
      if (!isRecord(test)) {
        throw new ReportError(`${where} must be an object`);
      }
      for (const field of ["fullName", "title"]) {
        if (test[field] !== undefined && typeof test[field] !== "string") {
          throw new ReportError(`${where}.${field} must be a string`);
        }
      }
      const title = test.fullName ?? test.title;
      if (typeof title !== "string") {
        throw new ReportError(`${where} needs a string fullName or title`);
      }
      const { duration } = test;
      if (duration === null || duration === undefined) {
        return;
      }
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
        throw new ReportError(`${where}.duration must be a finite number >= 0`);
      }
      if (duration > budgetMs) {
        slow.push({ file: suite.name, title, duration });
      }
    });
  });
  return slow.sort((a, b) => b.duration - a.duration || byCodeUnit(a.file, b.file) || byCodeUnit(a.title, b.title));
}

export function formatSlowTests(slowTests) {
  return slowTests.map((test) => `${test.file} :: ${test.title} :: ${Math.round(test.duration)}`);
}

// io: { stdout(text), stderr(text) }. Returns the exit code; prints nothing to stdout on refusal.
export function run(argv, io) {
  try {
    const { budgetMs, files } = parseArgs(argv);
    const slow = [];
    for (const file of files) {
      let text;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        throw new ReportError(`${file}: cannot read file: ${error instanceof Error ? error.message : String(error)}`);
      }
      slow.push(...extractSlowTests(text, file, budgetMs));
    }
    slow.sort((a, b) => b.duration - a.duration || byCodeUnit(a.file, b.file) || byCodeUnit(a.title, b.title));
    const lines = formatSlowTests(slow);
    if (lines.length > 0) {
      io.stdout(`${lines.join("\n")}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof ReportError) {
      io.stderr(`slow-tests-report: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

function isEntrypoint() {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
