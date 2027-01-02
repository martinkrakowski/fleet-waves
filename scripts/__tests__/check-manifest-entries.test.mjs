import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../check-manifest-entries.mjs";

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FILES = {
  in: "application/ports/in/ReadThingPort.in-port.ts",
  out: "application/ports/out/ThingStorePort.out-port.ts",
  useCase: "application/use-cases/ReadThingUseCase.use-case.ts",
  adapter: "infrastructure/adapters/ThingStoreAdapter.adapter.ts",
};

const COMPLETE = `bounded_contexts:
  - name: things
    layers:
      application:
        use_cases: [ReadThingUseCase]
        ports:
          in: [ReadThingPort]
          out: [ThingStorePort]
      infrastructure:
        adapters: [ThingStoreAdapter]
    contracts:
      ReadThingPort: "Read one thing."
      ThingStorePort: "Keep things."
`;

/** Run the check over a scratch repository with this manifest and these files of the context. */
function check(manifest, files = Object.values(FILES), reportOnly = false) {
  const root = mkdtempSync(path.join(tmpdir(), "check-manifest-entries-"));
  try {
    mkdirSync(path.join(root, ".architecture"));
    writeFileSync(path.join(root, ".architecture", "manifest.yaml"), manifest);
    for (const file of files) {
      const target = path.join(root, "packages", "things", "src", file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, "export {};\n");
    }
    let stdout = "";
    let stderr = "";
    const status = run(root, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    }, reportOnly);
    return { status, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("passes when every port, use case and adapter file is declared", () => {
  assert.deepEqual(check(COMPLETE), {
    status: 0,
    stdout: "check-manifest-entries: 4 files declared.\n",
    stderr: "",
  });
});

for (const [entry, file, symbol, where] of [
  ["in: [ReadThingPort]", FILES.in, "ReadThingPort", "layers.application.ports.in"],
  ["out: [ThingStorePort]", FILES.out, "ThingStorePort", "layers.application.ports.out"],
  ["use_cases: [ReadThingUseCase]", FILES.useCase, "ReadThingUseCase", "layers.application.use_cases"],
  ["adapters: [ThingStoreAdapter]", FILES.adapter, "ThingStoreAdapter", "layers.infrastructure.adapters"],
  ['ReadThingPort: "Read one thing."', FILES.in, "ReadThingPort", "contracts"],
]) {
  test(`fails and names file and symbol when ${symbol} is missing from ${where}`, () => {
    const emptied = entry.includes("[") ? entry.replace(/\[.*\]/, "[]") : 'OtherPort: "Another."';
    const result = check(COMPLETE.replace(entry, emptied));
    assert.equal(result.status, 1);
    assert.equal(
      result.stdout.split("\n")[0],
      `packages/things/src/${file}: ${symbol} is missing from ${where} of things in .architecture/manifest.yaml`,
    );
    assert.match(result.stdout, /: 1 missing entries;/);
  });
}

test("finds an undeclared file in a subfolder and ignores files under __tests__", () => {
  const nested = "infrastructure/adapters/nested/DeepAdapter.adapter.ts";
  const inTests = "infrastructure/adapters/__tests__/FakeAdapter.adapter.ts";
  const result = check(COMPLETE, [...Object.values(FILES), nested, inTests]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /nested\/DeepAdapter\.adapter\.ts: DeepAdapter is missing/);
  assert.doesNotMatch(result.stdout, /FakeAdapter/);
});

test("returns 2 when no file is found or the manifest has no usable contexts", () => {
  assert.equal(check(COMPLETE, []).status, 2);
  assert.equal(check("bounded_contexts: things\n").status, 2);
  assert.equal(check("bounded_contexts: [\n").status, 2);
  assert.equal(check(COMPLETE.replace("adapters: [ThingStoreAdapter]", "adapters: ThingStoreAdapter")).status, 2);
});

test("lists a missing entry without failing in report mode, and still fails when it cannot run", () => {
  const gap = COMPLETE.replace("adapters: [ThingStoreAdapter]", "adapters: []");
  const listed = check(gap, Object.values(FILES), true);
  assert.equal(listed.status, 0);
  const gapLine = `packages/things/src/${FILES.adapter}: ThingStoreAdapter is missing from layers.infrastructure.adapters of things in .architecture/manifest.yaml\n`;
  assert.equal(
    listed.stdout,
    `${gapLine}check-manifest-entries: 1 missing entries, reported only: they stay missing on purpose until the orchestrator adds them; a lane changes nothing in .architecture/manifest.yaml.\n`,
  );
  assert.equal(check(gap).stdout, `${gapLine}check-manifest-entries: 1 missing entries; add them to the manifest.\n`);
  assert.equal(check("bounded_contexts: things\n", Object.values(FILES), true).status, 2);
});

test("yarn sync:check reports, and yarn check:manifest-entries fails", () => {
  const { scripts: commands } = JSON.parse(readFileSync(path.join(scripts, "..", "package.json"), "utf8"));
  assert.match(commands["sync:check"], /^node scripts\/check-manifest-entries\.mjs --report && hexagen sync --check/);
  assert.equal(commands["check:manifest-entries"], "node scripts/check-manifest-entries.mjs");
});
