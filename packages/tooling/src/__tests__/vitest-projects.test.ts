// The root `vitest.config.ts` project list against the workspaces on disk.
// The config only lists projects when vitest runs from the repository root, so
// the working directory is faked for the import. No vitest run is started.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');

interface Manifest {
  workspaces?: string[];
  scripts?: { test?: string };
}

const readManifest = (directory: string): Manifest =>
  JSON.parse(readFileSync(join(repositoryRoot, directory, 'package.json'), 'utf8')) as Manifest;

/** Every directory with a manifest under the root's `<dir>/*` workspace globs. */
const workspaces = (): string[] =>
  (readManifest('.').workspaces ?? []).flatMap((glob) => {
    const base = glob.replace(/\/\*$/, '');
    return readdirSync(join(repositoryRoot, base))
      .map((entry) => `${base}/${entry}`)
      .filter((directory) => existsSync(join(repositoryRoot, directory, 'package.json')));
  });

const runsVitest = (directory: string): boolean => /\bvitest\b/.test(readManifest(directory).scripts?.test ?? '');

describe('root vitest projects', () => {
  let projectRoots: string[] = [];

  beforeAll(async () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repositoryRoot);
    try {
      // A variable specifier keeps the root config outside this package's rootDir.
      const url = `${pathToFileURL(join(repositoryRoot, 'vitest.config.ts')).href}?projects`;
      const mod = (await import(/* @vite-ignore */ url)) as { default: { test?: { projects?: { root: string }[] } } };
      projectRoots = (mod.default.test?.projects ?? []).map((project) => project.root);
    } finally {
      cwd.mockRestore();
    }
  });

  it('the root config names every workspace that runs vitest', () => {
    const expected = workspaces().filter(runsVitest);
    expect(expected).toContain('packages/tooling');
    expect(expected.filter((directory) => !projectRoots.includes(directory))).toEqual([]);
  });

  it('the root config names no workspace that does not exist', () => {
    const known = workspaces();
    expect(projectRoots.length).toBeGreaterThan(0);
    expect(projectRoots.filter((directory) => !known.includes(directory))).toEqual([]);
  });
});
