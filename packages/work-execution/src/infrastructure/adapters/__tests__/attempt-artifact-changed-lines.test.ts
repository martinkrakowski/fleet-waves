/**
 * `readChangedLineRanges`: one hardened `git diff` whose text is read whole or not at all. The parser runs against real
 * temporary repositories; the refusals run over a recording fake executor.
 */
import { execFileSync } from 'node:child_process';
import { RECORDED_OBJECTS_GIT_ENV_VARS } from '../GitClonePinning.helper.js';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';

const WORKTREE = '/tmp/example/worktree';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function fakeExecutor(result: Partial<CommandRunResult>): { executor: CommandExecutorPort; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const run = async (argv: readonly string[]): Promise<CommandRunResult> => {
    calls.push(argv);
    return { exitCode: 0, signal: null, stdout: '', stderr: '', ...result };
  };
  return { executor: { run }, calls };
}

/** What the adapter answers when git prints exactly `stdout`. */
async function readText(stdout: string) {
  return new AttemptArtifactAdapter({ executor: fakeExecutor({ stdout }).executor }).readChangedLineRanges!(WORKTREE, BASE, HEAD);
}

const text = (...lines: string[]): string => lines.map((line) => `${line}\n`).join('');
const FILE = ['diff --git a/src/a.ts b/src/a.ts', 'index 1111111..2222222 100644', '--- a/src/a.ts', '+++ b/src/a.ts'];
const HUNK = ['@@ -4 +4,2 @@ function a() {', '-old', '+new', '+newer'];
const FILE_RANGES = [{ path: 'src/a.ts', ranges: [{ first: 4, last: 5 }] }];

const repositories: string[] = [];
afterEach(() => {
  for (const repository of repositories.splice(0)) {
    rmSync(repository, { recursive: true, force: true });
  }
});

/** The answer for a real repository: `before` and `after` write the files of the two commits. */
async function readReal(before: (at: (name: string) => string) => void, after: (at: (name: string) => string) => void) {
  const repository = mkdtempSync(path.join(tmpdir(), 'changed-lines-'));
  repositories.push(repository);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env, encoding: 'utf8' });
  const commit = (write: (at: (name: string) => string) => void): string => {
    write((name) => path.join(repository, name));
    git('add', '-A');
    git('commit', '-q', '-m', 'state');
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  const [base, head] = [commit(before), commit(after)];
  const run = async (argv: readonly string[]): Promise<CommandRunResult> => ({
    exitCode: 0,
    signal: null,
    stdout: execFileSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8' }),
    stderr: '',
  });
  return new AttemptArtifactAdapter({ executor: { run } }).readChangedLineRanges!(repository, base, head);
}

const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `line ${index + 1}`);

describe('AttemptArtifactAdapter.readChangedLineRanges on a real repository', () => {
  it('reads the changed line ranges of a real change, a deletion and a new file', async () => {
    const changed = numbered(20);
    changed.splice(9, 1, 'ten', 'ten and a half');
    changed.splice(17, 0, 'an added line');
    const ranges = await readReal(
      (at) => {
        writeFileSync(at('change.txt'), text(...numbered(20)));
        writeFileSync(at('cut.txt'), text(...numbered(9)));
        writeFileSync(at('cut-top.txt'), text(...numbered(9)));
        writeFileSync(at('gone.txt'), text(...numbered(3)));
      },
      (at) => {
        writeFileSync(at('change.txt'), text(...changed));
        writeFileSync(at('cut.txt'), text(...numbered(9).filter((_, index) => index !== 4 && index !== 5)));
        writeFileSync(at('cut-top.txt'), text(...numbered(9).slice(2)));
        rmSync(at('gone.txt'));
        writeFileSync(at('new file.txt'), text(...numbered(3)));
      },
    );
    expect(ranges).toEqual([
      { path: 'change.txt', ranges: [{ first: 10, last: 11 }, { first: 18, last: 18 }] },
      { path: 'cut-top.txt', ranges: [{ first: 1, last: 1 }] },
      { path: 'cut.txt', ranges: [{ first: 4, last: 5 }] },
      { path: 'gone.txt', ranges: [] },
      { path: 'new file.txt', ranges: [{ first: 1, last: 3 }] },
    ]);
  });

  it('a content line that looks like a header is not read as one', async () => {
    const looksLikeHeaders = ['++ b/x', '@@ -1 +900 @@', 'diff --git a/y b/y'];
    const ranges = await readReal(
      (at) => writeFileSync(at('a.txt'), text('one', '-- a/x', 'three')),
      (at) => writeFileSync(at('a.txt'), text('one', ...looksLikeHeaders, 'three')),
    );
    expect(ranges).toEqual([{ path: 'a.txt', ranges: [{ first: 2, last: 4 }] }]);
  });

  it('reads files without a final newline, empty files, a mode change and a file that became a link', async () => {
    const ranges = await readReal(
      (at) => {
        writeFileSync(at('end.txt'), 'one\ntwo');
        writeFileSync(at('link'), text('content'));
        writeFileSync(at('mode.sh'), text('exit 0'));
        writeFileSync(at('was-empty.txt'), '');
      },
      (at) => {
        writeFileSync(at('end.txt'), 'one\nthree');
        rmSync(at('link'));
        symlinkSync('mode.sh', at('link'));
        chmodSync(at('mode.sh'), 0o755);
        rmSync(at('was-empty.txt'));
        writeFileSync(at('__proto__'), '');
      },
    );
    expect(ranges).toEqual([
      { path: '__proto__', ranges: [] },
      { path: 'end.txt', ranges: [{ first: 2, last: 2 }] },
      { path: 'link', ranges: [{ first: 1, last: 1 }] },
      { path: 'mode.sh', ranges: [] },
      { path: 'was-empty.txt', ranges: [] },
    ]);
  });
});

describe('AttemptArtifactAdapter.readChangedLineRanges', () => {
  it('runs one hardened diff through the recorded host', async () => {
    const configured = fakeExecutor({ stdout: '' });
    const recorded = fakeExecutor({ stdout: text(...FILE, ...HUNK) });
    const adapter = new AttemptArtifactAdapter({
      executor: configured.executor,
      executorForRecordedHost: () => ({ ok: true, executor: recorded.executor }),
    });
    const host = { hostName: 'lane-example' } as AttemptRunnerRecord;
    expect(await adapter.readChangedLineRanges!(WORKTREE, BASE, HEAD, host)).toEqual(FILE_RANGES);
    expect(configured.calls).toEqual([]);
    expect(recorded.calls).toEqual([
      [
        'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 
        'git', '-C', WORKTREE, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
        'diff', '--unified=0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', BASE, HEAD, '--',
      ],
    ]);
  });

  it('refuses a commit that is not a full hex id without running git', async () => {
    const { executor, calls } = fakeExecutor({ stdout: text(...FILE, ...HUNK) });
    const adapter = new AttemptArtifactAdapter({ executor });
    for (const commit of ['', 'HEAD', 'a'.repeat(39), 'A'.repeat(40), `${BASE}\n`, '--output=x']) {
      expect(await adapter.readChangedLineRanges!(WORKTREE, commit, HEAD)).toBeNull();
      expect(await adapter.readChangedLineRanges!(WORKTREE, BASE, commit)).toBeNull();
    }
    expect(calls).toEqual([]);
    expect(await adapter.readChangedLineRanges!(WORKTREE, 'a'.repeat(64), 'b'.repeat(64))).toEqual(FILE_RANGES);
  });

  it('a failed git command is null', async () => {
    const stdout = text(...FILE, ...HUNK);
    for (const exitCode of [1, 128, null]) {
      const adapter = new AttemptArtifactAdapter({ executor: fakeExecutor({ exitCode, stdout }).executor });
      expect(await adapter.readChangedLineRanges!(WORKTREE, BASE, HEAD)).toBeNull();
    }
    const throwing: CommandExecutorPort = { run: () => Promise.reject(new Error('transport gone')) };
    expect(await new AttemptArtifactAdapter({ executor: throwing }).readChangedLineRanges!(WORKTREE, BASE, HEAD)).toBeNull();
  });

  it('empty output is an empty list and a whole diff is read', async () => {
    expect(await readText('')).toEqual([]);
    expect(await readText(text(...FILE, ...HUNK))).toEqual(FILE_RANGES);
  });

  it('a binary file, a quoted path or a broken header makes the whole answer null', async () => {
    const other = (...lines: string[]): string => text(...FILE, ...HUNK, ...lines);
    const [header, index, minus, plus] = FILE as [string, string, string, string];
    const unreadable: Record<string, string> = {
      'a binary file': other('diff --git a/x.png b/x.png', index, 'Binary files a/x.png and b/x.png differ'),
      'a quoted path': other('diff --git "a/\\303\\244" "b/\\303\\244"', index, '--- "a/\\303\\244"', '+++ "b/\\303\\244"', ...HUNK),
      'two names in one header': other('diff --git a/x b/y', index, '--- a/x', '+++ b/y', ...HUNK),
      'two names in the header of a mode change': other('diff --git a/x b/y', 'old mode 100644', 'new mode 100755'),
      'half of a mode change': other('diff --git a/x b/x', 'old mode 100644'),
      'another name than in the header': text(header, index, minus, '+++ b/src/b.ts', ...HUNK),
      'text that is not a diff': text('fatal: something else'),
      'an empty line': other(''),
      'a header without a file name': text('diff --git ', index, minus, plus, ...HUNK),
      'an unknown header line': text(header, 'similarity index 90%', index, minus, plus, ...HUNK),
      'a file without hunks': text(...FILE),
      'a file without its content lines': text(header, index),
      'a header alone': text(header),
      'a content line outside a hunk': other('+more'),
      'a context line': text(...FILE, '@@ -4,2 +4,2 @@', ' same', '-old', '+new'),
      'a hunk header without its count': text(...FILE, '@@ -4, +4,2 @@', ...HUNK.slice(1)),
      'a hunk header without its new side': text(...FILE, '@@ -4 @@', ...HUNK.slice(1)),
      'a hunk header of a merge': text(...FILE, '@@@ -4 -4 +4,2 @@@', ...HUNK.slice(1)),
      'a hunk without any line': text(...FILE, '@@ -4,0 +4,0 @@'),
      'new lines from line zero': text(...FILE, '@@ -4 +0,2 @@', ...HUNK.slice(1)),
      'a number that is no safe integer': text(...FILE, '@@ -4 +9007199254740993,2 @@', ...HUNK.slice(1)),
      'an end that is no safe integer': text(...FILE, '@@ -4 +9007199254740991,2 @@', ...HUNK.slice(1)),
      'a deletion whose end is no safe integer': text(...FILE, '@@ -4 +9007199254740991,0 @@', '-old'),
    };
    for (const [name, stdout] of Object.entries(unreadable)) {
      expect(await readText(stdout), name).toBeNull();
    }
  });

  it('output over the limit is null and is not parsed', async () => {
    const shell = text(...FILE, '@@ -4,0 +5 @@', '+');
    const atLimit = shell.replace('\n+\n', `\n+${'x'.repeat(2_000_000 - shell.length)}\n`);
    expect(atLimit).toHaveLength(2_000_000);
    expect(await readText(atLimit)).toEqual([{ path: 'src/a.ts', ranges: [{ first: 5, last: 5 }] }]);
    expect(await readText(atLimit.replace('+x', '+xx'))).toBeNull();
    // A text over the limit is refused by its length alone: nothing splits it.
    let splits = 0;
    const watched = { length: 2_000_001, split: () => { splits += 1; return ['']; } };
    expect(await readText(watched as unknown as string)).toBeNull();
    expect(splits).toBe(0);
  });

  it('output that ends inside a hunk is null', async () => {
    const whole = text(...FILE, ...HUNK);
    expect(await readText(text(...FILE, ...HUNK.slice(0, -1)))).toBeNull();
    expect(await readText(text(...FILE, ...HUNK.slice(0, 1)))).toBeNull();
    // Cut anywhere, a diff is never read as a shorter one.
    for (let end = 1; end < whole.length; end += 1) {
      expect(await readText(whole.slice(0, end)), `cut after ${end}`).toBeNull();
    }
  });
});
