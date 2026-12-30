// The command-line app's tests import built workspace packages of more than a thousand modules, and every
// test file loads them again. Vitest transforms each of those modules unless they are external; Node then
// loads the built files itself, which is much faster.
//
// `vi.mock` of a Node builtin or an npm package does not reach code inside an external package: a test that
// replaces `node:child_process` would let that package start the real program. Files with such a mock
// therefore keep the transformed packages, in a project of their own. A use of `mock` this file does not
// know counts as such a mock.
//
// The name starts with `vitest.config.` so that lane-diff-check protects it like the config itself.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const NATIVE_PACKAGES = /\/(?:packages|apps)\/[^/]+\/dist\//;
const TEST_FILES = '**/*.{test,spec}.?(c|m)[jt]s?(x)';
const MOCK_WORD = /\b(?:mock|doMock)\b/g;
/** What may follow the word: the record of a mock function, or a mock of an own module, which applies as before (no path into another package). */
const HARMLESS_USE = /^(?:\.(?:calls|results|lastCall|instances|contexts|invocationCallOrder|settledResults)\b|\(\s*['"`](?![^'"`]*(?:node_modules|dist|packages)\/)(?:\.{1,2}\/|@fleet(?:-waves)?\/))/;

/** Whether a test file may replace a module that a workspace package imports too: any other use of the word counts. */
export function mocksBeyondOwnModules(source: string): boolean {
  return [...source.matchAll(MOCK_WORD)].some((use) => !HARMLESS_USE.test(source.slice(use.index + use[0].length)));
}

/** The two projects of the workspace at `root`; every test file is in exactly one of them. */
export function nativePackageProjects<T extends object>(root: string, exclude: readonly string[], shared: T) {
  const transformed = globSync(TEST_FILES, { cwd: root, exclude: [...exclude] })
    .filter((file) => mocksBeyondOwnModules(readFileSync(join(root, file), 'utf8')))
    .sort();
  return [
    {
      root,
      test: {
        ...shared,
        name: 'native-packages',
        include: [TEST_FILES],
        exclude: [...exclude, ...transformed],
        server: { deps: { external: [NATIVE_PACKAGES] } },
      },
    },
    ...(transformed.length === 0
      ? []
      : [{ root, test: { ...shared, name: 'transformed-packages', include: transformed, exclude: [...exclude] } }]),
  ];
}
