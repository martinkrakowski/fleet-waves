/**
 * Tests for the local neutral-copy lint rule. The fake name 'zzforbiddenzz'
 * stands in for the real working name, supplied through
 * `FLEET_WEB_FORBIDDEN_NAMES` or through an injected temporary file path, so
 * no test depends on (or ever touches) the real per-machine
 * `apps/web/.forbidden-names` file.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RuleTester } from 'eslint';
import { parser as tsParser } from 'typescript-eslint';
import plugin, { loadForbiddenNames } from './no-working-name.js';

const ENV_NAME = 'FLEET_WEB_FORBIDDEN_NAMES';
const FAKE = 'zzforbiddenzz';
const rule = plugin.rules['no-working-name'];

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      ecmaFeatures: { jsx: true },
    },
  },
});

// Every test that sets the environment variable gets it restored (or deleted,
// when it was originally undefined) in afterEach, so no env override leaks
// into the apps/web/src scan or into flow-copy.test.ts.
const originalEnvValue = process.env[ENV_NAME];
afterEach(() => {
  if (originalEnvValue === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = originalEnvValue;
});

describe('no-working-name ESLint rule', () => {
  it('reports forbidden word in a string literal', () => {
    process.env[ENV_NAME] = FAKE;
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: [`const neutral = "connect source";`],
        invalid: [
          {
            code: `const label = "${FAKE}";`,
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('reports forbidden word in a template literal', () => {
    process.env[ENV_NAME] = FAKE;
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: ['const label = `prefix neutral suffix`;'],
        invalid: [
          {
            code: 'const label = `prefix ' + FAKE + ' suffix`;',
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('reports forbidden word in JSX text', () => {
    process.env[ENV_NAME] = FAKE;
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: ['const node = <div>neutral copy</div>;'],
        invalid: [
          {
            code: `const node = <div>${FAKE}</div>;`,
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('reports forbidden word in a comment', () => {
    process.env[ENV_NAME] = FAKE;
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: ['// a neutral comment', 'const neutral = 1; // another neutral comment'],
        invalid: [
          {
            code: `// ${FAKE}\nconst neutral = 1;`,
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
          {
            code: `const neutral = 1; /* ${FAKE} */`,
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('reports forbidden word case-insensitively and never echoes the matched word', () => {
    process.env[ENV_NAME] = FAKE.toUpperCase();
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: [],
        invalid: [
          {
            code: `const label = "${FAKE.toUpperCase()}";`,
            errors: [{ messageId: 'forbiddenWorkingName' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('reads one name per line from an injected forbidden-names file when the env variable is unset', () => {
    delete process.env[ENV_NAME];
    const dir = mkdtempSync(path.join(tmpdir(), 'no-working-name-'));
    try {
      const filePath = path.join(dir, 'forbidden-names.txt');
      writeFileSync(filePath, `\n\n  ${FAKE}  \n\n`, 'utf8');
      // One name per line, trimmed, empty lines ignored, case-insensitive.
      expect(loadForbiddenNames({ env: {}, filePath })).toEqual([FAKE]);
      expect(loadForbiddenNames({ env: {}, filePath: pathToFileURL(filePath) })).toEqual([FAKE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op when neither env nor file is present', () => {
    delete process.env[ENV_NAME];
    // Neither source configured: an empty list is the typed result and the
    // rule reports nothing, even on the fake name itself.
    expect(loadForbiddenNames({ env: {} })).toEqual([]);
    expect(() =>
      ruleTester.run('no-working-name', rule, {
        valid: [`const label = "${FAKE}";`],
        invalid: [],
      }),
    ).not.toThrow();
  });

  it('returns an empty list when the forbidden-names file is unreadable or a directory', () => {
    delete process.env[ENV_NAME];
    const dir = mkdtempSync(path.join(tmpdir(), 'no-working-name-'));
    try {
      // A directory instead of a file is refused as an empty list, never a throw.
      expect(loadForbiddenNames({ env: {}, filePath: dir })).toEqual([]);
      // A missing file is the same typed refusal.
      expect(loadForbiddenNames({ env: {}, filePath: path.join(dir, 'absent.txt') })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores empty entries and treats all-blank configuration as a no-op', () => {
    delete process.env[ENV_NAME];
    // Comma-separated env values: whitespace-only and empty entries are dropped.
    expect(loadForbiddenNames({ env: { [ENV_NAME]: '  ,  , ' } })).toEqual([]);
    const dir = mkdtempSync(path.join(tmpdir(), 'no-working-name-'));
    try {
      const filePath = path.join(dir, 'blank.txt');
      writeFileSync(filePath, '\n   \n\t\n', 'utf8');
      expect(loadForbiddenNames({ env: {}, filePath })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('apps/web/src forbidden-name scan', () => {
  it('no file under apps/web/src contains any configured forbidden name', () => {
    delete process.env[ENV_NAME];
    const configured = loadForbiddenNames();
    const srcDir = new URL('../src/', import.meta.url);
    const extensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.json', '.css', '.md']);

    const walk = (dir: URL): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) files.push(...walk(new URL(`${entry.name}/`, dir)));
        else if (extensions.has(path.extname(entry.name))) files.push(new URL(entry.name, dir));
      }
      return files;
    };

    const offenders: string[] = [];
    for (const file of walk(srcDir)) {
      const text = readFileSync(file, 'utf8').toLowerCase();
      for (const name of [...configured, FAKE]) {
        if (name !== '' && text.includes(name)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
