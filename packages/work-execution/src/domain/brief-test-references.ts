/**
 * Which existing tests a brief's owned source files have and the brief does not own. A test refers to a module of its
 * own package when it imports a specifier ending in the module's file name, or when it is named after it. Entry
 * barrels (`index`) are skipped: nearly every test reaches them. Imports through a barrel are not followed. Pure.
 */

export interface ChangedModule {
  /** The file name without its extension, as an import specifier ends with it. */
  readonly name: string;
  /** The name up to its first dot, as a test file is named after it. */
  readonly stem: string;
  /** `packages/x`, `apps/x`, or the file's own folder. */
  readonly root: string;
  /** The file's own folder; empty at the repository root. */
  readonly folder: string;
}

/** At most this many modules are searched for, and this many tests named. */
export const BRIEF_TEST_MODULES_MAX = 32;
export const BRIEF_TEST_WARNINGS_MAX = 20;

const SOURCE_FILE = /^(?:.*\/)?([A-Za-z0-9_][A-Za-z0-9_.-]*)\.(?:ts|tsx)$/;
/** TypeScript only: named `.test.` or `.spec.`, or anywhere under `__tests__/`. */
const TEST_FILE = /(?:\.(?:test|spec)|(?:^|\/)__tests__\/.*)\.tsx?$/;

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

function folderOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

function rootOf(path: string): string {
  const parts = path.split('/');
  return (parts[0] === 'packages' || parts[0] === 'apps') && parts.length > 2
    ? `${parts[0]}/${parts[1]}`
    : folderOf(path);
}

/** Whether a path is in the module's package; the package of a root module is the root folder alone. */
export function isInPackageOf(path: string, root: string): boolean {
  return root === '' ? !path.includes('/') : path.startsWith(`${root}/`);
}

/** The owned source files a test can refer to; folders, tests and barrels are left out. */
export function changedModulesOf(ownedPaths: readonly string[]): readonly ChangedModule[] {
  const modules: ChangedModule[] = [];
  for (const path of ownedPaths) {
    const name = SOURCE_FILE.exec(path)?.[1];
    if (name === undefined || name === 'index' || isTestFile(path)) continue;
    modules.push(Object.freeze({ name, stem: name.split('.')[0]!, root: rootOf(path), folder: folderOf(path) }));
  }
  return modules.slice(0, BRIEF_TEST_MODULES_MAX);
}

/** Whether a test file is named after the module, in the module's package. */
export function isNamedAfter(testPath: string, module: Pick<ChangedModule, 'stem' | 'root'>): boolean {
  if (!isInPackageOf(testPath, module.root) || !isTestFile(testPath)) return false;
  const file = testPath.slice(testPath.lastIndexOf('/') + 1);
  return file.startsWith(`${module.stem}.`) || file.startsWith(`${module.stem}-`);
}

/** 0 for a test named after a module, 1 for one in a module's folder or its `__tests__`, 2 for the rest. */
function rankOf(test: string, modules: readonly ChangedModule[]): number {
  if (modules.some((module) => isNamedAfter(test, module))) return 0;
  const folder = folderOf(test).replace(/(?:^|\/)__tests__$/, '');
  return modules.some((module) => module.folder === folder) ? 1 : 2;
}

/** One warning per referring test outside the owned paths, the likeliest first, and bounded. */
export function unlistedTestWarnings(
  found: readonly string[],
  ownedPaths: readonly string[],
  modules: readonly ChangedModule[],
): readonly string[] {
  const unlisted = [...new Set(found)]
    .filter((test) => !ownedPaths.some((owned) => test === owned || test.startsWith(`${owned}/`)))
    .sort()
    .map((test) => ({ test, rank: rankOf(test, modules) }))
    .sort((left, right) => left.rank - right.rank)
    .map(({ test }) => test);
  const named = unlisted.slice(0, BRIEF_TEST_WARNINGS_MAX).map((test) => `test-not-listed: ${test}`);
  const more = unlisted.length - named.length;
  return more > 0 ? [...named, `test-not-listed: ${more} more`] : named;
}
