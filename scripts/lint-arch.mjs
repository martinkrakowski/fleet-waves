// LINTARCH1: local stand-in for `hexagen arch validate`. It behaves like the pinned
// wrapper (same messages, exit contract 0 compliant / 1 violations / 2 could not run)
// except that the linter is not ended after a fixed 30 seconds. When the pin bump
// includes the upstream fix (hexagen-monaco #985), point `lint:arch` back at
// `hexagen arch validate` and delete this script.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BUFFER = 32 * 1024 * 1024;

// The spawn options carry no `timeout`: that is the whole point of this script.
// HEXAGEN_ROOT is pinned to the project root found here, so an inherited value that points
// at another project cannot change what is checked.
export function buildSpawnOptions(cwd) {
  return { cwd, maxBuffer: MAX_BUFFER, env: { ...process.env, HEXAGEN_ROOT: cwd } };
}

export function findProjectRoot(from) {
  let current = resolve(from);
  for (;;) {
    if (existsSync(join(current, '.architecture', 'manifest.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function resolveLinterBin(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, 'node_modules', '.bin', 'hexagen-lint');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function parseLintJsonLine(stdout) {
  let last = null;
  for (const line of stdout.split('\n')) {
    if (line.trimStart().startsWith('{')) last = line;
  }
  if (last === null) return null;
  let obj;
  try {
    obj = JSON.parse(last);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  if (!Array.isArray(obj.fresh) || !Array.isArray(obj.expired) || !Array.isArray(obj.baselineGrowth)) {
    return null;
  }
  const filesScanned = obj.filesScanned;
  if (filesScanned !== null) {
    if (typeof filesScanned !== 'number' || !Number.isInteger(filesScanned) || filesScanned <= 0) {
      return null;
    }
  }
  return { fresh: obj.fresh.length, expired: obj.expired.length, baselineGrowth: obj.baselineGrowth.length, filesScanned };
}

const couldNot = (reason) => ({ status: 'could-not-run', exitCode: 2, reason });

export function classifyLintRun(linterExit, stdout) {
  if (linterExit === null) return couldNot('hexagen-lint did not exit on its own (timeout or signal)');
  if (linterExit !== 0 && linterExit !== 1) return couldNot(`hexagen-lint exited ${String(linterExit)}`);
  if (parseLintJsonLine(stdout) === null) {
    return couldNot(`hexagen-lint exited ${String(linterExit)} but printed no readable JSON line`);
  }
  return linterExit === 0
    ? { status: 'compliant', exitCode: 0, reason: null }
    : { status: 'violations', exitCode: 1, reason: null };
}

function runLinter(bin, cwd) {
  const isJs = /\.[cm]?js$/i.test(bin);
  const file = isJs ? process.execPath : bin;
  const args = isJs ? [bin, '--json'] : ['--json'];
  return new Promise((done) => {
    execFile(file, args, buildSpawnOptions(cwd), (error, stdout, stderr) => {
      if (error === null) return done({ exit: 0, stdout: String(stdout), stderr: String(stderr) });
      done({
        exit: typeof error.code === 'number' ? error.code : null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

function numbered(lines, write) {
  lines
    .split('\n')
    .filter((line) => line.trim() !== '')
    .forEach((line, i) => write(`  ${i + 1}. ${line}`));
}

export async function main(cwd = process.cwd(), { linterBin } = {}) {
  const root = findProjectRoot(cwd);
  let outcome;
  let stderr = '';
  if (root === null) {
    outcome = couldNot(`no .architecture/manifest.yaml found from ${cwd}`);
  } else {
    console.log('Running architecture validation...\n');
    const bin = linterBin ?? resolveLinterBin(root);
    if (bin === null) {
      outcome = couldNot('arch-linter not found — install @hexagen-monaco/arch-linter');
    } else {
      const run = await runLinter(bin, root);
      stderr = run.stderr;
      outcome = classifyLintRun(run.exit, run.stdout);
    }
  }
  if (outcome.status === 'compliant') {
    console.log(
      '✅ Architecture is compliant (arch-linter: cross-context imports via manifest depends_on + linter-config, layer rules, subpath conventions, server markers, required communication).',
    );
  } else if (outcome.status === 'violations') {
    console.warn('⚠️  Architecture violations detected:\n');
    numbered(stderr, (l) => console.warn(l));
    console.log('');
  } else {
    console.error('❌ Could not run the architecture linter — nothing was checked: ' + outcome.reason);
    numbered(stderr, (l) => console.error(l));
  }
  return outcome.exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
