/**
 * Which existing tests a brief's owned source files have and the brief does not own. A test refers to a module when it
 * imports a specifier ending in the module's file name, or when it is named after the module in the same package. Entry
 * barrels (`index`) are skipped: nearly every test reaches them. Imports through a barrel are not followed. Pure.
 */

export interface ChangedModule {
  /** The file name without its extension, as an import specifier ends with it. */
  readonly name: string;
  /** The name up to its first dot, as a test file is named after it. */
  readonly stem: string;
  /** `packages/x`, `apps/x`, or the file's own folder. */
  readonly root: string;
}

/** At most this many modules are searched for, and this many tests named. */
export const BRIEF_TEST_MODULES_MAX = 32;
export const BRIEF_TEST_WARNINGS_MAX = 20;

const SOURCE_FILE = /^(?:.*\/)?([A-Za-z0-9_][A-Za-z0-9_.-]*)\.(?:ts|tsx)$/;
const TEST_FILE = /(?:\.(?:test|spec)\.tsx?$)|(?:^|\/)__tests__\//;

function rootOf(path: string): string {
  const parts = path.split('/');
  return (parts[0] === 'packages' || parts[0] === 'apps') && parts.length > 2
    ? `${parts[0]}/${parts[1]}`
    : parts.slice(0, -1).join('/');
}

/** The owned source files a test can refer to; folders, tests and barrels are left out. */
export function changedModulesOf(ownedPaths: readonly string[]): readonly ChangedModule[] {
  const modules: ChangedModule[] = [];
  for (const path of ownedPaths) {
    const name = SOURCE_FILE.exec(path)?.[1];
    if (name === undefined || name === 'index' || TEST_FILE.test(path)) continue;
    modules.push(Object.freeze({ name, stem: name.split('.')[0]!, root: rootOf(path) }));
  }
  return modules.slice(0, BRIEF_TEST_MODULES_MAX);
}

/** Whether a test file is named after the module, in the module's package. */
export function isNamedAfter(testPath: string, module: ChangedModule): boolean {
  if (module.root !== '' && !testPath.startsWith(`${module.root}/`)) return false;
  const file = testPath.slice(testPath.lastIndexOf('/') + 1);
  return TEST_FILE.test(testPath) && (file.startsWith(`${module.stem}.`) || file.startsWith(`${module.stem}-`));
}

/** One warning per referring test outside the owned paths, sorted and bounded. */
export function unlistedTestWarnings(found: readonly string[], ownedPaths: readonly string[]): readonly string[] {
  const unlisted = [...new Set(found)]
    .filter((test) => !ownedPaths.some((owned) => test === owned || test.startsWith(`${owned}/`)))
    .sort();
  const named = unlisted.slice(0, BRIEF_TEST_WARNINGS_MAX).map((test) => `test-not-listed: ${test}`);
  const more = unlisted.length - named.length;
  return more > 0 ? [...named, `test-not-listed: ${more} more`] : named;
}
