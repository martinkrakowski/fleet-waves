// Which command-line test files load the built workspace packages natively (`vitest.config.native-packages.ts`).
// The modules lie outside this package's `rootDir`, so they are imported through a variable specifier.
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');

interface Project {
  readonly root: string;
  readonly test: {
    readonly name: string;
    readonly include: readonly string[];
    readonly exclude: readonly string[];
    readonly server?: { readonly deps: { readonly external: readonly RegExp[] } };
    readonly testTimeout?: number;
  };
}
interface NativePackages {
  readonly mocksBeyondOwnModules: (source: string) => boolean;
  readonly nativePackageProjects: (root: string, exclude: readonly string[], shared: object) => Project[];
}

let config: NativePackages;

beforeAll(async () => {
  const url = pathToFileURL(join(repositoryRoot, 'vitest.config.native-packages.ts')).href;
  config = (await import(/* @vite-ignore */ url)) as NativePackages;
});

describe('mocksBeyondOwnModules', () => {
  it.each([
    ["vi.mock('node:fs', () => ({}));"],
    ['vi.mock("fs/promises");'],
    ["vi.doMock('node:child_process', factory);"],
    ["vi.mock(\n  'node:net',\n  factory,\n);"],
    ["vi.mock<typeof import('node:fs')>('node:fs', factory);"],
    ["vi.mock(import('node:fs'), factory);"],
    ["vi.mock('undici');"],
    ['vi.mock(MODULE, factory);'],
    ["vitest.mock('node:fs');"],
    ["vi\n  .mock('node:fs');"],
    ["vi.mock(/* why */ '../a.js');"],
    ["vi['doMock']('node:child_process', factory);"],
    ["vi?.mock('node:fs');"],
    ["vi.mock('../../node_modules/execa/index.js');"],
    ["vi.mock('../../../../packages/tooling/dist/index.js');"],
    ["vi /* why */ .mock('node:child_process', factory);"],
    ["const { mock: replace } = vi; replace('node:fs');"],
    ["vi.mock('../a.js'); vi.mock('node:fs');"],
  ])('keeps transformed packages for %j', (source) => {
    expect(config.mocksBeyondOwnModules(source)).toBe(true);
  });

  it.each([
    ["import { it } from 'vitest';"],
    ["vi.mock('../composition.js');"],
    ["vi.mock('./file-store.js', factory);"],
    ["vi.mock('@fleet/work-execution', async (importOriginal) => ({ ...(await importOriginal()) }));"],
    ['expect(run.mock.calls).toEqual([]);'],
    ["vi.spyOn(fs, 'open').mockRejectedValue(new Error('x'));"],
  ])('loads packages natively for %j', (source) => {
    expect(config.mocksBeyondOwnModules(source)).toBe(false);
  });
});

describe('nativePackageProjects', () => {
  let root: string;
  const exclude = ['**/node_modules/**', '**/dist/**'];
  const file = (name: string, text: string): void => {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'native-packages-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('puts every test file into exactly one project', () => {
    file('src/plain.test.ts', "vi.mock('./own.js');");
    file('src/deep/mocked.test.ts', "vi.mock('node:fs');");
    file('src/other.spec.tsx', '');
    file('dist/mocked.test.js', "vi.mock('node:fs');");
    const [native, transformed, ...others] = config.nativePackageProjects(root, exclude, { testTimeout: 7 });
    expect(others).toEqual([]);
    expect(transformed.test).toMatchObject({ include: ['src/deep/mocked.test.ts'], exclude, testTimeout: 7 });
    expect(transformed.test.server).toBeUndefined();
    expect(native.test).toMatchObject({ exclude: [...exclude, 'src/deep/mocked.test.ts'], testTimeout: 7 });
    const found = globSync([...native.test.include], { cwd: root, exclude: [...native.test.exclude] });
    expect(found.sort()).toEqual(['src/other.spec.tsx', 'src/plain.test.ts']);
  });

  it('has one project when no file mocks a foreign module', () => {
    file('src/plain.test.ts', '');
    expect(config.nativePackageProjects(root, exclude, {}).map((project) => project.test.name)).toEqual(['native-packages']);
  });

  it('makes only built workspace packages external', () => {
    const external = config.nativePackageProjects(root, exclude, {})[0].test.server?.deps.external ?? [];
    const isExternal = (path: string): boolean => external.some((pattern) => pattern.test(path));
    expect(isExternal('/repo/packages/work-execution/dist/index.js')).toBe(true);
    expect(isExternal('/repo/apps/cli/src/index.ts')).toBe(false);
    expect(isExternal('/repo/packages/work-execution/src/index.ts')).toBe(false);
  });
});
