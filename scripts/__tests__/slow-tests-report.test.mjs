import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { extractSlowTests, formatSlowTests, parseArgs, run } from "../slow-tests-report.mjs";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "slow-tests-report.mjs");

const report = (...suites) => JSON.stringify({ testResults: suites });
const suite = (name, ...tests) => ({
  name,
  assertionResults: tests.map(([title, duration]) => ({ fullName: title, title, duration })),
});

function withDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "slow-tests-report-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCapture(argv) {
  let stdout = "";
  let stderr = "";
  const code = run(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

function writeJson(dir, name, text) {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}

test("parses and sorts slow tests slowest-first across multiple files", () => {
  withDir((dir) => {
    const a = writeJson(dir, "a.json", report(suite("src/a.test.ts", ["a fast", 10], ["a slow", 3000.4], ["a mid", 2500])));
    const b = writeJson(dir, "b.json", report(suite("src/b.test.ts", ["b slowest", 9000], ["b mid", 2500])));
    const result = runCapture([a, b]);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(
      result.stdout,
      [
        "src/b.test.ts :: b slowest :: 9000",
        "src/a.test.ts :: a slow :: 3000",
        "src/a.test.ts :: a mid :: 2500",
        "src/b.test.ts :: b mid :: 2500",
        "",
      ].join("\n"),
    );
  });
});

test("--budget-ms threshold excludes duration equal to budget and includes greater", () => {
  const text = report(suite("f.test.ts", ["equal", 500], ["above", 500.5], ["below", 499]));
  assert.deepEqual(
    extractSlowTests(text, "f.json", 500).map((t) => t.title),
    ["above"],
  );
  assert.deepEqual(parseArgs(["--budget-ms", "500", "x.json"]), { budgetMs: 500, files: ["x.json"] });
  assert.deepEqual(parseArgs(["--budget-ms=750", "x.json", "y.json"]), { budgetMs: 750, files: ["x.json", "y.json"] });
  assert.equal(parseArgs(["x.json"]).budgetMs, 2000);
  assert.deepEqual(formatSlowTests(extractSlowTests(text, "f.json", 499)), [
    "f.test.ts :: above :: 501",
    "f.test.ts :: equal :: 500",
  ]);
});

test("exits 0 with empty output when no tests exceed budget", () => {
  withDir((dir) => {
    const empty = writeJson(dir, "empty.json", report());
    const fast = writeJson(dir, "fast.json", report(suite("f.test.ts", ["quick", 5], ["edge", 2000])));
    for (const file of [empty, fast]) {
      const result = runCapture([file]);
      assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
    }
  });
});

test("refuses missing file arguments and invalid --budget-ms with exit 2", () => {
  const invalid = [
    [],
    ["--budget-ms"],
    ["--budget-ms", "100"],
    ["--budget-ms", "abc", "x.json"],
    ["--budget-ms", "NaN", "x.json"],
    ["--budget-ms", "Infinity", "x.json"],
    ["--budget-ms", "0", "x.json"],
    ["--budget-ms=-5", "x.json"],
    ["--budget-ms=", "x.json"],
    ["--unknown", "x.json"],
  ];
  for (const argv of invalid) {
    const result = runCapture(argv);
    assert.equal(result.code, 2, JSON.stringify(argv));
    assert.equal(result.stdout, "");
    assert.notEqual(result.stderr, "");
  }
});

test("refuses unreadable or missing input file with exit 2", () => {
  withDir((dir) => {
    const missing = path.join(dir, "missing.json");
    const folder = path.join(dir, "folder.json");
    mkdirSync(folder);
    for (const file of [missing, folder]) {
      const result = runCapture([file]);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(file), result.stderr);
    }
    const locked = writeJson(dir, "locked.json", report());
    chmodSync(locked, 0o000);
    const readable = runCapture([locked]);
    if (readable.code !== 0) {
      assert.equal(readable.code, 2);
      assert.ok(readable.stderr.includes(locked));
    }
  });
});

test("refuses empty file and malformed JSON with exit 2", () => {
  withDir((dir) => {
    for (const [name, text] of [
      ["empty.json", ""],
      ["bad.json", "{ not json"],
    ]) {
      const file = writeJson(dir, name, text);
      const result = runCapture([file]);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(file), result.stderr);
    }
  });
});

test("refuses null root, non-array testResults, and non-array assertionResults with exit 2", () => {
  const cases = [
    ["null", "root"],
    ["7", "root"],
    ['"text"', "root"],
    ["[]", "root"],
    ["{}", "testResults"],
    [JSON.stringify({ testResults: {} }), "testResults"],
    [JSON.stringify({ testResults: null }), "testResults"],
    [JSON.stringify({ testResults: [{ name: "f", assertionResults: {} }] }), "assertionResults"],
    [JSON.stringify({ testResults: [{ name: "f" }] }), "assertionResults"],
  ];
  withDir((dir) => {
    for (const [text, field] of cases) {
      const file = writeJson(dir, "case.json", text);
      const result = runCapture([file]);
      assert.equal(result.code, 2, text);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(file), result.stderr);
      assert.ok(result.stderr.includes(field), `${text}: ${result.stderr}`);
    }
  });
});

test("refuses malformed test entry and ignores null-duration skipped tests", () => {
  const wrap = (entry) => JSON.stringify({ testResults: [{ name: "f.test.ts", assertionResults: [entry] }] });
  const bad = [
    wrap(null),
    wrap(5),
    wrap([]),
    wrap({ title: "t", duration: "10" }),
    wrap({ title: "t", duration: -1 }),
    '{"testResults":[{"name":"f.test.ts","assertionResults":[{"title":"t","duration":1e999}]}]}',
    wrap({ duration: 10 }),
    wrap({ fullName: 3, duration: 10 }),
    wrap({ title: 3, duration: 10 }),
    JSON.stringify({ testResults: [null] }),
    JSON.stringify({ testResults: [{ assertionResults: [] }] }),
    JSON.stringify({ testResults: [{ name: 4, assertionResults: [] }] }),
  ];
  for (const text of bad) {
    assert.throws(() => extractSlowTests(text, "f.json", 100), { name: "ReportError" }, text);
  }
  const ok = JSON.stringify({
    testResults: [
      {
        name: "f.test.ts",
        assertionResults: [
          { fullName: "skipped", title: "skipped", status: "pending", duration: null },
          { fullName: "todo", title: "todo", status: "todo" },
          { fullName: "slow", title: "slow", duration: 101 },
        ],
      },
    ],
  });
  assert.deepEqual(extractSlowTests(ok, "f.json", 100), [{ file: "f.test.ts", title: "slow", duration: 101 }]);
});

test("CLI exits 0 for valid input and 2 for invalid input", () => {
  withDir((dir) => {
    const good = writeJson(dir, "good.json", report(suite("f.test.ts", ["slow one", 2500])));
    const ok = spawnSync(process.execPath, [script, good], { encoding: "utf8" });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, "f.test.ts :: slow one :: 2500\n");
    assert.equal(ok.stderr, "");

    const bad = writeJson(dir, "bad.json", "nope");
    const refused = spawnSync(process.execPath, [script, bad], { encoding: "utf8" });
    assert.equal(refused.status, 2);
    assert.equal(refused.stdout, "");
    assert.ok(refused.stderr.includes(bad));

    const usage = spawnSync(process.execPath, [script], { encoding: "utf8" });
    assert.equal(usage.status, 2);
  });
});
