import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  judgeMutation,
  MUTATION_DIFF_MAX_LENGTH,
  partitionDiff,
  type MutationJudgement,
  type PartitionResult,
} from '../mutation-proof.js';

const INVALID_PARTITION: PartitionResult = { ok: false, reason: 'invalid-input' };
const TOO_LARGE: PartitionResult = { ok: false, reason: 'too-large' };
const MALFORMED: PartitionResult = { ok: false, reason: 'malformed' };
const INVALID_JUDGEMENT: MutationJudgement = { verdict: 'inconclusive', reason: 'invalid-input' };
const NOT_APPLICABLE: MutationJudgement = { verdict: 'not-applicable', reason: 'no-source-change' };
const BINARY_SOURCE_ONLY: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'binary-source-only',
};
const BASELINE_NOT_GREEN: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'baseline-not-green',
};
const MUTATED_RUN_BROKE: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'mutated-run-broke',
};
const NO_TESTS_SELECTED: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'no-tests-selected',
};
const PROVES: MutationJudgement = { verdict: 'proves', reason: 'test-failed-without-change' };
const TEST_COUNT_CHANGED: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'test-count-changed',
};
const BINARY_SOURCE_NOT_REVERTED: MutationJudgement = {
  verdict: 'inconclusive',
  reason: 'binary-source-not-reverted',
};
const VACUOUS: MutationJudgement = { verdict: 'vacuous', reason: 'test-passed-without-change' };
const EMPTY_PARTITION: PartitionResult = {
  ok: true,
  sourcePatch: '',
  testPatch: '',
  sourceSections: 0,
  testSections: 0,
  binarySourceSections: 0,
};

function git(repo: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function withDiff(
  base: Readonly<Record<string, string | Buffer>>,
  change: (repo: string) => void,
  use: (diff: string) => void,
  diffArgs: readonly string[] = [],
): void {
  const repo = mkdtempSync(join(tmpdir(), 'mutproof-'));
  try {
    git(repo, ['init', '-q']);
    for (const [name, content] of Object.entries(base)) {
      const full = join(repo, name);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'base']);
    change(repo);
    git(repo, ['add', '-A']);
    use(git(repo, ['diff', '--cached', '--find-renames', '--no-color', ...diffArgs]));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe('partitionDiff (SX22)', () => {
  it('accepts the empty string with zero sections', () => {
    expect(partitionDiff('')).toEqual(EMPTY_PARTITION);
  });

  it('splits a real git diff into source and test sections', () => {
    withDiff(
      {
        'src/calc.ts': 'export function add(a: number, b: number) { return a + b; }\n',
        'src/__tests__/calc.test.ts': "it('adds', () => {});\n",
      },
      (repo) => {
        writeFileSync(join(repo, 'src/calc.ts'), 'export function add(a: number, b: number) { return a + b + 0; }\n');
        writeFileSync(join(repo, 'src/__tests__/calc.test.ts'), "it('adds', () => {});\nit('more', () => {});\n");
      },
      (diff) => {
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.sourceSections).toBe(1);
        expect(result.testSections).toBe(1);
        expect(result.binarySourceSections).toBe(0);
        expect(result.sourcePatch).toContain('diff --git a/src/calc.ts b/src/calc.ts');
        expect(result.testPatch).toContain('diff --git a/src/__tests__/calc.test.ts');
        expect(result.sourcePatch).not.toContain('diff --git a/src/__tests__/');
        expect(result.testPatch).not.toContain('diff --git a/src/calc.ts ');
        expect(diff).toContain(result.sourcePatch);
        expect(diff).toContain(result.testPatch);
        expect(result.sourcePatch.length + result.testPatch.length).toBe(
          diff.length - diff.indexOf('diff --git '),
        );
      },
    );
  });

  it('a diff that touches only tests has no source section', () => {
    withDiff(
      { 'src/__tests__/only.test.ts': "it('a', () => {});\n" },
      (repo) => writeFileSync(join(repo, 'src/__tests__/only.test.ts'), "it('b', () => {});\n"),
      (diff) => {
        expect(partitionDiff(diff)).toEqual({
          ok: true,
          sourcePatch: '',
          testPatch: diff,
          sourceSections: 0,
          testSections: 1,
          binarySourceSections: 0,
        });
      },
    );
  });

  it('a rename from a source path to a test path counts as source', () => {
    withDiff(
      { 'src/helpers.ts': 'export const helper = 1;\n' },
      (repo) => {
        mkdirSync(join(repo, 'src/__tests__'), { recursive: true });
        renameSync(join(repo, 'src/helpers.ts'), join(repo, 'src/__tests__/helpers.test.ts'));
      },
      (diff) => {
        expect(diff).toContain('rename from src/helpers.ts');
        expect(diff).toContain('rename to src/__tests__/helpers.test.ts');
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.sourceSections).toBe(1);
        expect(result.testSections).toBe(0);
        expect(result.testPatch).toBe('');
      },
    );
  });

  it('a deletion keeps the source section and names the path from --- and /dev/null', () => {
    withDiff(
      { 'src/legacy.ts': 'export const legacy = 1;\n' },
      (repo) => rmSync(join(repo, 'src/legacy.ts')),
      (diff) => {
        expect(diff).toContain('--- a/src/legacy.ts');
        expect(diff).toContain('+++ /dev/null');
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.sourceSections).toBe(1);
        expect(result.testSections).toBe(0);
        expect(result.testPatch).toBe('');
      },
    );
  });

  it('counts a binary source file and keeps it out of the source patch', () => {
    withDiff(
      { 'assets/logo.bin': Buffer.from([0, 1, 2, 3, 0, 9]) },
      (repo) => writeFileSync(join(repo, 'assets/logo.bin'), Buffer.from([0, 1, 8, 7, 0, 9])),
      (diff) => {
        expect(diff).toContain('Binary files');
        expect(partitionDiff(diff)).toEqual({
          ok: true,
          sourcePatch: '',
          testPatch: '',
          sourceSections: 0,
          testSections: 0,
          binarySourceSections: 1,
        });
      },
    );
  });

  it('counts a GIT binary patch source file and keeps it out of the source patch', () => {
    withDiff(
      { 'assets/icon.bin': Buffer.from([0, 1, 2, 3, 0, 9]) },
      (repo) => writeFileSync(join(repo, 'assets/icon.bin'), Buffer.from([0, 1, 8, 7, 0, 9])),
      (diff) => {
        expect(diff).toContain('GIT binary patch');
        expect(partitionDiff(diff)).toEqual({
          ok: true,
          sourcePatch: '',
          testPatch: '',
          sourceSections: 0,
          testSections: 0,
          binarySourceSections: 1,
        });
      },
      ['--binary'],
    );
  });

  it('classifies a file name with a space', () => {
    withDiff(
      {
        'src/my file.ts': 'export const value = 1;\n',
        'src/__tests__/my test.test.ts': "it('a', () => {});\n",
      },
      (repo) => {
        writeFileSync(join(repo, 'src/my file.ts'), 'export const value = 2;\n');
        writeFileSync(join(repo, 'src/__tests__/my test.test.ts'), "it('b', () => {});\n");
      },
      (diff) => {
        expect(diff).toContain('diff --git a/src/my file.ts b/src/my file.ts');
        expect(diff).toContain('diff --git a/src/__tests__/my test.test.ts');
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.sourceSections).toBe(1);
        expect(result.testSections).toBe(1);
      },
    );
  });

  it('reads an empty new file with a space in its path from the header alone', () => {
    withDiff(
      { 'src/anchor.ts': 'export const anchor = 1;\n' },
      (repo) => {
        writeFileSync(join(repo, 'src/my empty.ts'), '');
      },
      (diff) => {
        expect(diff).toContain('diff --git a/src/my empty.ts b/src/my empty.ts');
        expect(diff).not.toContain('--- a/src/my empty.ts');
        expect(partitionDiff(diff)).toEqual({
          ok: true,
          sourcePatch: diff,
          testPatch: '',
          sourceSections: 1,
          testSections: 0,
          binarySourceSections: 0,
        });
      },
    );
  });

  it('classifies a quoted path from the text between the quotes', () => {
    withDiff(
      { 'src/café.test.ts': "it('a', () => {});\n" },
      (repo) => writeFileSync(join(repo, 'src/café.test.ts'), "it('b', () => {});\n"),
      (diff) => {
        expect(diff).toContain('"a/src/caf');
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.sourceSections).toBe(0);
        expect(result.testSections).toBe(1);
      },
    );
  });

  it('classifies a quoted test path with an escaped quote as a test', () => {
    withDiff(
      { 'src/"quoted"/__tests__/x.test.ts': "it('a', () => {});\n" },
      (repo) => writeFileSync(join(repo, 'src/"quoted"/__tests__/x.test.ts'), "it('b', () => {});\n"),
      (diff) => {
        expect(diff).toContain('\\"quoted\\"');
        expect(partitionDiff(diff)).toEqual({
          ok: true,
          sourcePatch: '',
          testPatch: diff,
          sourceSections: 0,
          testSections: 1,
          binarySourceSections: 0,
        });
      },
    );
  });

  it('a removed line that looks like a file header stays inside its hunk', () => {
    withDiff(
      { 'src/__tests__/flow.test.ts': 'line one\n-- a/src/helpers.ts\nline three\n' },
      (repo) => writeFileSync(join(repo, 'src/__tests__/flow.test.ts'), 'line one\nline three\n'),
      (diff) => {
        expect(diff).toContain('--- a/src/helpers.ts');
        const result = partitionDiff(diff);
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.testSections).toBe(1);
        expect(result.sourceSections).toBe(0);
        expect(result.sourcePatch).toBe('');
        expect(result.testPatch).toContain('--- a/src/helpers.ts');
      },
    );
  });

  it('refuses text before the first section', () => {
    expect(partitionDiff('not a diff\n')).toEqual(MALFORMED);
  });

  it('refuses a combined diff', () => {
    expect(partitionDiff('diff --cc a/x b/x\nindex 1,2..3\n--- a/x\n+++ b/x\n')).toEqual(MALFORMED);
  });

  it('refuses a hunk header without its closing @@', () => {
    expect(
      partitionDiff(
        'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1\n-old\n+new\n',
      ),
    ).toEqual(MALFORMED);
  });

  it('refuses a hunk that ends early', () => {
    expect(
      partitionDiff('diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,3 +1,3 @@\n one\n'),
    ).toEqual(MALFORMED);
  });

  it('refuses a section whose paths cannot be read', () => {
    expect(partitionDiff('diff --git a/x.ts b/y.ts\nindex 1..2 100644\n')).toEqual(MALFORMED);
  });

  it('refuses a diff of more than the character limit', () => {
    expect(partitionDiff('x'.repeat(MUTATION_DIFF_MAX_LENGTH + 1))).toEqual(TOO_LARGE);
  });
});

describe('judgeMutation (SX22)', () => {
  it('rejects a negative or fractional count as invalid input', () => {
    expect(judgeMutation(-1, 0, 'pass', 3, 'pass', 3)).toEqual(INVALID_JUDGEMENT);
    expect(judgeMutation(1, 0, 'pass', 1.5, 'pass', 3)).toEqual(INVALID_JUDGEMENT);
  });

  it('no source change is not applicable', () => {
    expect(judgeMutation(0, 0, 'pass', 3, 'pass', 3)).toEqual(NOT_APPLICABLE);
  });

  it('a binary-only source change is inconclusive', () => {
    expect(judgeMutation(0, 1, 'pass', 3, 'fail', 3)).toEqual(BINARY_SOURCE_ONLY);
  });

  it('a baseline that did not pass, or ran no test, is inconclusive', () => {
    expect(judgeMutation(1, 0, 'fail', 3, 'fail', 3)).toEqual(BASELINE_NOT_GREEN);
    expect(judgeMutation(1, 0, 'error', 3, 'fail', 3)).toEqual(BASELINE_NOT_GREEN);
    expect(judgeMutation(1, 0, 'timeout', 3, 'fail', 3)).toEqual(BASELINE_NOT_GREEN);
    expect(judgeMutation(1, 0, 'pass', 0, 'fail', 3)).toEqual(BASELINE_NOT_GREEN);
  });

  it('the test fails without the change: proves', () => {
    expect(judgeMutation(1, 0, 'pass', 3, 'fail', 3)).toEqual(PROVES);
  });

  it('the test still passes without the change: vacuous', () => {
    expect(judgeMutation(1, 0, 'pass', 3, 'pass', 3)).toEqual(VACUOUS);
  });

  it('a timeout, an error, no tests or a changed test count is inconclusive', () => {
    expect(judgeMutation(1, 0, 'pass', 3, 'timeout', 3)).toEqual(MUTATED_RUN_BROKE);
    expect(judgeMutation(1, 0, 'pass', 3, 'error', 3)).toEqual(MUTATED_RUN_BROKE);
    expect(judgeMutation(1, 0, 'pass', 3, 'pass', 0)).toEqual(NO_TESTS_SELECTED);
    expect(judgeMutation(1, 0, 'pass', 3, 'pass', 4)).toEqual(TEST_COUNT_CHANGED);
  });

  it('a zero-test mutated run that reports fail is not proof', () => {
    expect(judgeMutation(1, 0, 'pass', 3, 'fail', 0)).toEqual(NO_TESTS_SELECTED);
    expect(judgeMutation(1, 0, 'pass', 3, 'fail', 1)).toEqual(PROVES);
  });

  it('an unreverted binary source change is inconclusive', () => {
    expect(judgeMutation(1, 1, 'pass', 3, 'pass', 3)).toEqual(BINARY_SOURCE_NOT_REVERTED);
  });
});

describe('hostile input', () => {
  const withHole: unknown[] = [];
  withHole.length = 3;

  const cases: ReadonlyArray<{ readonly title: string; readonly value: unknown }> = [
    { title: 'null', value: null },
    { title: 'undefined', value: undefined },
    { title: 'a boolean', value: true },
    { title: 'a wrong primitive type (number)', value: 7 },
    { title: 'a symbol', value: Symbol('x') },
    { title: 'a plain object', value: {} },
    { title: 'a non-plain object', value: new Date(0) },
    { title: 'an array', value: [1, 2] },
    { title: 'an array with a hole', value: withHole },
    { title: 'an array-like object with an enormous length', value: { length: 1e12 } },
    {
      title: 'an object with a getter that must not run',
      value: {
        get trap() {
          throw new Error('getter ran');
        },
      },
    },
    { title: 'an object with an extra key', value: { extra: true } },
    { title: 'an object with a __proto__ key', value: { ['__proto__']: 'polluted' } },
    { title: 'an object with a constructor key', value: { constructor: 1 } },
    { title: 'an object with a prototype key', value: { prototype: 1 } },
  ];

  it.each(cases)('partitionDiff rejects $title', ({ value }) => {
    expect(partitionDiff(value)).toEqual(INVALID_PARTITION);
  });

  it.each(cases)('judgeMutation rejects $title', ({ value }) => {
    expect(judgeMutation(value, value, value, value, value, value)).toEqual(INVALID_JUDGEMENT);
  });

  it('rejects a Proxy argument without running a trap', () => {
    let trapRan = false;
    const trap = (): never => {
      trapRan = true;
      throw new Error('trap ran');
    };
    const proxy = new Proxy({}, { get: trap, ownKeys: trap, getPrototypeOf: trap });
    expect(partitionDiff(proxy)).toEqual(INVALID_PARTITION);
    expect(judgeMutation(proxy, proxy, proxy, proxy, proxy, proxy)).toEqual(INVALID_JUDGEMENT);
    expect(trapRan).toBe(false);
  });
});
