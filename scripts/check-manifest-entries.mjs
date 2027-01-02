#!/usr/bin/env node
// Reports when a port, use case or adapter file of a bounded context has no entry in
// .architecture/manifest.yaml, or when a port has no line in its context's `contracts`.
//
// Why: `hexagen sync --check` reads the manifest and looks for missing files, and
// `hexagen arch validate` looks for forbidden imports. Neither reports a file that exists and is
// not declared, so the manifest fell behind the code without a failure. This is the other
// direction, and the first half of `yarn sync:check`.
//
// A file is matched by its name: `<Name>.in-port.ts` needs `<Name>` in `ports.in`, and so on for
// the layout below, which is the generator's. An entry without a file is not reported here:
// `hexagen sync --check` already wants to create it.
//
// Output names file and symbol. Exit 0 clean, 1 findings, 2 the check itself could not run.
// With `--report` findings are listed and the exit code stays 0. `yarn sync:check` uses that form,
// because it also runs for changes that may not edit the manifest; `yarn check:manifest-entries`
// is the form that fails.
// Usage: node scripts/check-manifest-entries.mjs [--report] (checks the repository this script lives in)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(".architecture", "manifest.yaml");

// `list` is the path under a context's `layers`; `contract` marks the kinds that need a contract line.
const KINDS = [
  { folder: "application/ports/in", suffix: ".in-port.ts", list: ["application", "ports", "in"], contract: true },
  { folder: "application/ports/out", suffix: ".out-port.ts", list: ["application", "ports", "out"], contract: true },
  { folder: "application/use-cases", suffix: ".use-case.ts", list: ["application", "use_cases"], contract: false },
  { folder: "infrastructure/adapters", suffix: ".adapter.ts", list: ["infrastructure", "adapters"], contract: false },
];

/** The YAML parser of the installed generator, so both read the manifest the same way. */
function loadYaml(text) {
  const generator = createRequire(import.meta.url).resolve("@hexagen-monaco/sync");
  return createRequire(generator)("js-yaml").load(text);
}

function filesWithSuffix(folder, suffix) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true })
    .filter((file) => file.endsWith(suffix) && !file.split(path.sep).includes("__tests__"))
    .sort();
}

/** The declared names of one list; an absent list declares nothing, anything but a list is an error. */
function declaredNames(context, keys) {
  const names = keys.reduce((node, key) => node?.[key], context.layers) ?? [];
  if (!Array.isArray(names)) throw new Error(`${context.name}: layers.${keys.join(".")} is not a list`);
  return new Set(names);
}

function gapsOfKind(root, context, kind) {
  const list = `layers.${kind.list.join(".")}`;
  const names = declaredNames(context, kind.list);
  const folder = path.join("packages", context.name, "src", kind.folder);
  const files = filesWithSuffix(path.join(root, folder), kind.suffix);
  const gaps = [];
  for (const file of files) {
    const symbol = path.basename(file, kind.suffix);
    const missing = [];
    if (!names.has(symbol)) missing.push(list);
    if (kind.contract && !Object.hasOwn(context.contracts ?? {}, symbol)) missing.push("contracts");
    for (const where of missing) {
      gaps.push({ file: path.join(folder, file), symbol, context: context.name, where });
    }
  }
  return { count: files.length, gaps };
}

/** Every undeclared file of every bounded context, and how many files were looked at. */
function findManifestGaps(root) {
  const contexts = loadYaml(readFileSync(path.join(root, MANIFEST), "utf8"))?.bounded_contexts;
  if (!Array.isArray(contexts)) throw new Error("bounded_contexts is not a list");
  const results = contexts.flatMap((context) => KINDS.map((kind) => gapsOfKind(root, context, kind)));
  return {
    checked: results.reduce((sum, result) => sum + result.count, 0),
    gaps: results.flatMap((result) => result.gaps),
  };
}

function report(root, stdout, reportOnly) {
  const { checked, gaps } = findManifestGaps(root);
  // A layout that no longer matches would otherwise pass for ever.
  if (checked === 0) throw new Error("no port, use case or adapter file found");
  for (const { file, symbol, context, where } of gaps) {
    stdout(`${file}: ${symbol} is missing from ${where} of ${context} in ${MANIFEST}\n`);
  }
  if (gaps.length > 0) {
    const advice = reportOnly
      ? `, reported only: they stay missing on purpose until the orchestrator adds them; a lane changes nothing in ${MANIFEST}.`
      : "; add them to the manifest.";
    stdout(`check-manifest-entries: ${gaps.length} missing entries${advice}\n`);
    return reportOnly ? 0 : 1;
  }
  stdout(`check-manifest-entries: ${checked} files declared.\n`);
  return 0;
}

/** Check the repository at `root` and return the exit code. */
export function run(root, { stdout, stderr }, reportOnly = false) {
  try {
    return report(root, stdout, reportOnly);
  } catch (error) {
    stderr(`check-manifest-entries: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [option, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || (option !== undefined && option !== "--report")) {
    process.stderr.write("usage: check-manifest-entries.mjs [--report]\n");
    process.exitCode = 2;
  } else {
    const output = {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    };
    process.exitCode = run(repositoryRoot, output, option === "--report");
  }
}
