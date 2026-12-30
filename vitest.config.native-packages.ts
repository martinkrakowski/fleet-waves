// The command-line app's tests import built workspace packages of more than a thousand modules, and every
// test file loads them again. Vitest transforms each of those modules unless they are external; Node then
// loads the built files itself, which is much faster.
//
// `vi.mock` of a Node builtin or an npm package does not reach code inside an external package: a test that
// replaces `node:child_process` would let that package start the real program. Files with such a mock
// therefore keep the transformed packages, in a project of their own. A mock call this file cannot read
// counts as such a mock.
//
// The name starts with `vitest.config.` so that lane-diff-check protects it like the config itself.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const NATIVE_PACKAGES = /\/(?:packages|apps)\/[^/]+\/dist\//;
const TEST_FILES = '**/*.{test,spec}.?(c|m)[jt]s?(x)';
const MOCK_CALL = /\b(?:vi|vitest)\s*(?:\??\.|(?:\?\.\s*)?\[\s*['"`])\s*(?:mock|doMock)\b/g;
/** A module of this app, or a workspace package: the app's own transformed code imports it, so its mock applies. */
const OWN_MODULE = /^\s*\(\s*['"`](?:\.{1,2}\/|@fleet(?:-waves)?\/)/;

/** Whether a test file replaces a module that a workspace package may import too. */
export function mocksBeyondOwnModules(source: string): boolean {
  return [...source.matchAll(MOCK_CALL)].some((call) => !OWN_MODULE.test(source.slice(call.index + call[0].length)));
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
