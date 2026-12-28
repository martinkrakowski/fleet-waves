// The build compiles the sources only; `yarn typecheck` checks the tests with configs of their own.
// These tests keep that split complete: a file that no config names would lose its type check silently.
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Loaded without its types: they are large, and only the compiler's own file matching is needed here.
const ts = createRequire(import.meta.url)('typescript');

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const TEST_CONFIGS = ['tsconfig.test.json', 'tsconfig.test.application.json'];

/** The files a config names, relative to the package, as the compiler itself resolves them. */
function filesOf(config: string): string[] {
  const file = path.join(packageRoot, config);
  const { config: json, error } = ts.readConfigFile(file, ts.sys.readFile);
  expect(error).toBeUndefined();
  const names: string[] = ts.parseJsonConfigFileContent(json, ts.sys, packageRoot, undefined, file).fileNames;
  return names.map((name) => path.relative(packageRoot, name));
}

const isTestCode = (file: string): boolean => file.includes('/__tests__/') || file.endsWith('.test.ts');

describe('type check coverage of the package', () => {
  it('names every TypeScript file under src in exactly one config', () => {
    const onDisk = readdirSync(path.join(packageRoot, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.[cm]?tsx?$/.test(name))
      .map((name) => path.join('src', name));
    const named = ['tsconfig.json', ...TEST_CONFIGS].flatMap(filesOf);

    expect(onDisk.length).toBeGreaterThan(0);
    expect(named.sort()).toEqual(onDisk.sort());
  });

  it('keeps test code out of the build', () => {
    expect(filesOf('tsconfig.json').filter(isTestCode)).toEqual([]);
  });

  it('runs the build config and every test config in the typecheck script', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    const configs = readdirSync(packageRoot).filter((name) => /^tsconfig\..+\.json$/.test(name));

    expect(configs.sort()).toEqual([...TEST_CONFIGS].sort());
    expect(scripts.build).toBe('tsc');
    expect(scripts.typecheck.split(' && ')).toEqual(['tsc', ...TEST_CONFIGS.map((config) => `tsc -p ${config}`)]);
  });
});
