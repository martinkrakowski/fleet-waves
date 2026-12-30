import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const manifest = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')) as Record<string, unknown>;

/** The paths that `yarn pack` would put into the archive. Needs a build. */
const packed = execFileSync('yarn', ['pack', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((line) => line !== '')
  .flatMap((line) => (JSON.parse(line) as { location?: string }).location ?? []);

describe('the packed package', () => {
  it('can be published for everyone, on the public registry and with its own licence', () => {
    expect(manifest).not.toHaveProperty('private');
    expect(manifest['publishConfig']).toEqual({ access: 'public', registry: 'https://registry.npmjs.org/' });
    expect(manifest['license']).toBe('Apache-2.0');
    expect(readFileSync(`${ROOT}LICENSE`, 'utf8')).toContain('Apache License');
  });

  it('has no dependency', () => {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies']) {
      expect(manifest[field], field).toBeUndefined();
    }
  });

  it('holds the built files and its documents only', () => {
    expect([...packed].sort()).toEqual(
      [
        'LICENSE',
        'README.md',
        'dist/api.d.ts',
        'dist/api.js',
        'dist/testing.d.ts',
        'dist/testing.js',
        'package.json',
      ].sort(),
    );
  });

  it('imports nothing from outside the package', () => {
    const imported = packed
      .filter((path) => path.startsWith('dist/'))
      .flatMap((path) => [...readFileSync(`${ROOT}${path}`, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)])
      .map((match) => match[1]);
    expect(imported.length).toBeGreaterThan(0);
    expect([...new Set(imported)]).toEqual(['./api.js']);
  });
});
