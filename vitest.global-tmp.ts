// One run-scoped temp root per vitest run.
//
// `globalSetup` creates a single `fleet-vitest-` directory under the incoming
// `os.tmpdir()` and points `TMPDIR` at it, so setup code, workers and child
// processes resolve `os.tmpdir()` to the run directory. The returned teardown
// restores the previous `TMPDIR` and removes the run directory, refusing any
// path that is not contained in the parent the setup created. Teardown never
// throws: a failed removal is reported on stderr only.
//
// The same setup switches git's automatic maintenance off for every git process
// a test starts (`gitMaintenanceOff`).
import { rmSync } from 'node:fs';
import { accessSync, constants, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Remove `dir` only when it is contained inside `parentDir` (and is not
 * `parentDir` itself). Refusal, and any removal error, are each reported with
 * a single stderr line; this function never throws. Cost bound: O(1) — two
 * `path.resolve` calls and one string prefix comparison, no traversal.
 */
export function removeRunTmpDir(dir: string, parentDir: string): void {
  const resolvedDir = resolve(dir);
  const resolvedParent = resolve(parentDir);
  const prefix = resolvedParent.endsWith(sep) ? resolvedParent : resolvedParent + sep;
  if (resolvedDir === resolvedParent || !resolvedDir.startsWith(prefix)) {
    process.stderr.write(
      `vitest.global-tmp: refusing to remove ${resolvedDir}: outside the run temp parent ${resolvedParent}\n`,
    );
    return;
  }
  try {
    rmSync(resolvedDir, { recursive: true, force: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `vitest.global-tmp: failed to remove run temp directory ${resolvedDir}: ${message}\n`,
    );
  }
}

const GIT_CONFIG_TEXT = `[include]
\tpath = ~/.config/git/config
\tpath = ~/.gitconfig
[maintenance]
\tauto = false
[gc]
\tauto = 0
[receive]
\tautogc = false
`;

/** The absolute path of the first executable git on `searchPath`, or undefined. */
function findGit(searchPath: string): string | undefined {
  for (const dir of searchPath.split(delimiter).filter(isAbsolute)) {
    const candidate = join(dir, 'git');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/**
 * Switch git's automatic maintenance off for a test run; returns the variables
 * to set. Newer git versions detach it after a commit, so it writes and removes
 * files in `.git` while a test walks or deletes that folder.
 *
 * Many tests, and the code they run, give git an environment of their own that
 * keeps little more than PATH. So the first `git` on PATH is a small script that
 * starts the real one with the two settings on its command line, which git
 * passes on to every git it starts itself.
 *
 * Git drops command-line settings for the receiving side of a local push. That
 * side reads the global configuration, so one is named here too, unless the
 * caller names its own. It includes the user's files; git resolves `~` in the
 * child, so a test with its own HOME gets the files of that HOME. A test that
 * replaces the global configuration, or drops the variable, sets the settings in
 * the repository it pushes to.
 */
export function gitMaintenanceOff(env: NodeJS.ProcessEnv, dir: string): Record<string, string> {
  const configPath = join(dir, 'gitconfig');
  writeFileSync(configPath, GIT_CONFIG_TEXT);
  const changes: Record<string, string> = { GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL ?? configPath };

  const searchPath = env.PATH ?? '';
  const git = findGit(searchPath);
  if (git !== undefined) {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const quoted = `'${git.replaceAll("'", String.raw`'\''`)}'`;
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nexec ${quoted} -c maintenance.auto=false -c gc.auto=0 "$@"\n`, { mode: 0o755 });
    changes.PATH = `${bin}${delimiter}${searchPath}`;
  }
  return changes;
}

/**
 * Create the run temp root and redirect `TMPDIR` at it. Returns the teardown
 * function vitest runs after the suite.
 */
export default function globalSetup(): () => void {
  const parentTmp = tmpdir();
  const runDir = mkdtempSync(join(parentTmp, 'fleet-vitest-'));

  const changes = { TMPDIR: runDir, ...gitMaintenanceOff(process.env, runDir) };
  const previous = Object.keys(changes).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, changes);

  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    removeRunTmpDir(runDir, parentTmp);
  };
}
