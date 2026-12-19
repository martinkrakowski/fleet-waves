import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRecord } from '../../domain/execution-records.js';
import {
  ATTEMPT_DIFF_BINARY_FILE_LINES,
  ATTEMPT_DIFF_MAX_FILES,
  ATTEMPT_DIFF_MAX_LINES,
  AttemptDiffFactsAdapter,
  cloneForAttemptFromProfiles,
  measureAttemptPatch,
  parseAttemptDiffNumstat,
} from './AttemptDiffFactsAdapter.adapter.js';
import { LocalExecutor } from './LocalExecutor.adapter.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function attempt(overrides: Record<string, unknown> = {}): AttemptRecord {
  return { id: 'att-1', baseCommit: BASE, worktreePath: '/wt/a', ...overrides } as unknown as AttemptRecord;
}

function ok(stdout: string): CommandRunResult {
  return { exitCode: 0, signal: null, stdout, stderr: '' };
}

function adapterWith(run: (argv: readonly string[]) => Promise<CommandRunResult>, rec: AttemptRecord | null = attempt()) {
  const calls: (readonly string[])[] = [];
  const executor: CommandExecutorPort = {
    run: async (argv) => {
      calls.push(argv);
      return run(argv);
    },
  };
  const adapter = new AttemptDiffFactsAdapter({
    inspectAttempt: {
      inspectAttempt: async () =>
        rec === null ? { outcome: 'not-found', attemptId: 'att-1' } : { outcome: 'found', attempt: rec },
    },
    cloneFor: () => '/clone',
    executorFor: () => executor,
  });
  return { adapter, calls };
}

const read = (adapter: AttemptDiffFactsAdapter) => adapter.readAttemptDiffFacts({ attemptId: 'att-1', headCommit: HEAD });

describe('parseAttemptDiffNumstat', () => {
  it('reads lines and paths, including spaces and unicode', () => {
    expect(parseAttemptDiffNumstat('3\t1\ta b.ts\x000\t5\tdocs/ü.md\x00')).toEqual({
      outcome: 'read',
      changedLines: 9,
      files: ['a b.ts', 'docs/ü.md'],
    });
  });

  it('a binary-only diff reads as large, never as zero lines', () => {
    expect(parseAttemptDiffNumstat('-\t-\timg.png\x00')).toEqual({
      outcome: 'read',
      changedLines: ATTEMPT_DIFF_BINARY_FILE_LINES,
      files: ['img.png'],
    });
  });

  it('a real empty diff is read with zero lines, distinct from unavailable', () => {
    expect(parseAttemptDiffNumstat('')).toEqual({ outcome: 'read', changedLines: 0, files: [] });
  });

  it('a binary entry in a mixed diff is counted at the fixed weight, never as zero', () => {
    expect(parseAttemptDiffNumstat('2\t0\ta.ts\x00-\t-\timg.png\x00')).toEqual({
      outcome: 'read',
      changedLines: 2 + ATTEMPT_DIFF_BINARY_FILE_LINES,
      files: ['a.ts', 'img.png'],
    });
    expect(ATTEMPT_DIFF_BINARY_FILE_LINES).toBeGreaterThan(0);
  });

  it.each([
    ['unterminated', '1\t1\ta.ts'],
    ['missing fields', '1\ta.ts\x00'],
    ['non-numeric', 'x\t1\ta.ts\x00'],
    ['mixed binary marker', '-\t1\ta.ts\x00'],
    ['absolute path', '1\t1\t/etc/x\x00'],
    ['parent segment', '1\t1\ta/../x\x00'],
    ['duplicate path', '1\t1\ta.ts\x001\t1\ta.ts\x00'],
    ['empty path', '1\t1\t\x00'],
    ['over-long path', `1\t1\t${'x'.repeat(501)}\x00`],
  ])('is unreadable for %s', (_name, stdout) => {
    expect(parseAttemptDiffNumstat(stdout)).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
  });

  it('is too-large past the file and line bounds, never a truncated list', () => {
    const many = Array.from({ length: ATTEMPT_DIFF_MAX_FILES + 1 }, (_v, i) => `1\t0\tf${i}.ts\x00`).join('');
    expect(parseAttemptDiffNumstat(many)).toEqual({ outcome: 'unavailable', reason: 'too-large' });
    expect(parseAttemptDiffNumstat(`${ATTEMPT_DIFF_MAX_LINES + 1}\t0\ta.ts\x00`)).toEqual({
      outcome: 'unavailable',
      reason: 'too-large',
    });
    expect(parseAttemptDiffNumstat(`${ATTEMPT_DIFF_MAX_LINES}\t0\ta.ts\x00`).outcome).toBe('read');
  });
});

describe('AttemptDiffFactsAdapter', () => {
  it('reads the diff of the recorded base against the head in the recorded worktree', async () => {
    const { adapter, calls } = adapterWith(async () => ok('4\t2\tsrc/a.ts\x00'));
    expect(await read(adapter)).toEqual({
      outcome: 'read',
      changedLines: 6,
      files: ['src/a.ts'],
      patchBytes: Buffer.byteLength('4\t2\tsrc/a.ts\x00', 'utf8'),
      generatedPatchBytes: 0,
      generatedFiles: [],
    });
    const argv = calls[0]!.join(' ');
    expect(argv).toContain(`${BASE}...${HEAD}`);
    expect(argv).toContain('-C /clone');
    expect(argv).not.toContain('/wt/a');
    for (const flag of ['--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']) {
      expect(calls[0]).toContain(flag);
    }
  });

  it('is not-configured with no wiring, and unreadable when the attempt or its base is unrecorded', async () => {
    expect(await read(new AttemptDiffFactsAdapter())).toEqual({ outcome: 'unavailable', reason: 'not-configured' });
    expect(await read(adapterWith(async () => ok(''), null).adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
    for (const rec of [attempt({ baseCommit: null }), attempt({ baseCommit: 'main' })]) {
      const { adapter, calls } = adapterWith(async () => ok(''), rec);
      expect(await read(adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
      expect(calls).toHaveLength(0);
    }
  });

  it('refuses a request that is not a 40 hex head without running git', async () => {
    const { adapter, calls } = adapterWith(async () => ok(''));
    expect(await adapter.readAttemptDiffFacts({ attemptId: 'att-1', headCommit: '--upload-pack=x' })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['git failure', { exitCode: 128, signal: null, stdout: '', stderr: 'fatal: SECRET' }, 'unreadable'],
    ['signal', { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '' }, 'unreadable'],
    ['timeout', { exitCode: null, signal: null, stdout: '', stderr: '', error: 'x', errorCode: 'timeout' }, 'unreadable'],
    ['buffer limit', { exitCode: null, signal: null, stdout: '', stderr: '', error: 'x', errorCode: 'max-buffer' }, 'too-large'],
  ] as const)('is unavailable on %s', async (_name, result, reason) => {
    const { adapter } = adapterWith(async () => result);
    expect(await read(adapter)).toEqual({ outcome: 'unavailable', reason });
  });

  it('is unavailable when the executor or the lookup throws, and never echoes error text', async () => {
    const { adapter } = adapterWith(async () => {
      throw new Error('SECRET');
    });
    const result = await read(adapter);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});

describe('AttemptDiffFactsAdapter over a real clone', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  }

  it('reads the diff from the clone although the attempt worktree no longer exists', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fleet-diff-facts-'));
    dirs.push(root);
    const clone = path.join(root, 'clone');
    mkdirSync(clone);
    git(clone, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(clone, 'a.txt'), 'one\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'base');
    const base = git(clone, 'rev-parse', 'HEAD');
    mkdirSync(path.join(clone, 'docs'));
    writeFileSync(path.join(clone, 'docs', 'b.md'), 'x\ny\nz\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'head');
    const head = git(clone, 'rev-parse', 'HEAD');
    const gone = path.join(root, 'worktrees', 'removed');
    const adapter = new AttemptDiffFactsAdapter({
      inspectAttempt: {
        inspectAttempt: async () => ({
          outcome: 'found',
          attempt: attempt({ baseCommit: base, worktreePath: gone }),
        }),
      },
      cloneFor: () => clone,
      executorFor: () => new LocalExecutor(),
    });
    const real = await adapter.readAttemptDiffFacts({ attemptId: 'att-1', headCommit: head });
    expect(real).toMatchObject({ outcome: 'read', changedLines: 3, files: ['docs/b.md'], generatedPatchBytes: 0, generatedFiles: [] });
    // a real git diff is measured: its byte count is positive and the git header is part of it
    expect((real as { patchBytes: number }).patchBytes).toBeGreaterThan(50);
  });
});

function sectionOf(path: string, body: readonly string[], head: readonly string[] = ['index 1111111..2222222 100644']): string {
  return [`diff --git a/${path} b/${path}`, ...head, `--- a/${path}`, `+++ b/${path}`, '@@ -1,1 +1,2 @@', ...body].join('\n') + '\n';
}
const EXPORT_A = '+export * from "./a.js";';
const EXPORT_B = '-export * from "./b.js";';

describe('AttemptDiffFactsAdapter patch measure', () => {
  it('reports the patch bytes of the head against its recorded base', async () => {
    const patch = sectionOf('src/ü-€.ts', ['+const x = "日本語";']);
    const { adapter, calls } = adapterWith(async (argv) => ok(argv.includes('--numstat') ? '1\t0\tsrc/ü-€.ts\x00' : patch));
    const result = await read(adapter);
    expect(result).toMatchObject({ outcome: 'read', patchBytes: Buffer.byteLength(patch, 'utf8') });
    expect(Buffer.byteLength(patch, 'utf8')).toBeGreaterThan(patch.length);
    expect((result as { patchBytes: number }).patchBytes).not.toBe(patch.length);
    // the measured diff's argv is the review's list, so the measure cannot drift from it
    const argv = calls[1]!;
    expect(argv.slice(-8)).toEqual([
      '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', `${BASE}...${HEAD}`, '--',
    ]);
    expect(argv).toContain('-C');
  });

  it('counts a pure-export barrel change as generated and any other change as not', () => {
    const barrel = sectionOf('packages/x/src/index.ts', [EXPORT_A, EXPORT_B]);
    const withExtra = sectionOf('packages/y/src/index.ts', [EXPORT_A, '+export const z = 1;']);
    const stub = sectionOf('packages/z/src/stub.ts', [EXPORT_A]);
    const stubIndexBody = sectionOf('packages/w/src/index.ts', ['+export function f() { return 1; }']);
    const renamed = sectionOf('packages/v/src/index.ts', [EXPORT_A], ['similarity index 90%', 'rename from a/index.ts']);
    const all = barrel + withExtra + stub + stubIndexBody + renamed;
    expect(measureAttemptPatch(all)).toEqual({
      patchBytes: Buffer.byteLength(all, 'utf8'),
      generatedPatchBytes: Buffer.byteLength(barrel, 'utf8'),
      generatedFiles: ['packages/x/src/index.ts'],
    });
    expect(measureAttemptPatch(barrel + withExtra).generatedFiles).toEqual(['packages/x/src/index.ts']);
    expect(measureAttemptPatch(withExtra).generatedFiles).toEqual([]);
    expect(measureAttemptPatch('').generatedFiles).toEqual([]);
  });

  it('counts only a regular file as a generated barrel: a symlink or submodule with export-shaped text is not', () => {
    const regular = sectionOf('packages/a/src/index.ts', [EXPORT_A], ['new file mode 100644', 'index 0000000..2222222']);
    const executable = sectionOf('packages/b/src/index.ts', [EXPORT_A], ['new file mode 100755', 'index 0000000..2222222']);
    const symlink = sectionOf('packages/c/src/index.ts', [EXPORT_A], ['new file mode 120000', 'index 0000000..2222222']);
    const submodule = sectionOf('packages/d/src/index.ts', [EXPORT_A], ['new file mode 160000', 'index 0000000..2222222']);
    const changedSymlink = sectionOf('packages/e/src/index.ts', [EXPORT_A], ['index 1111111..2222222 120000']);
    const deletedSymlink = sectionOf('packages/f/src/index.ts', [EXPORT_B], ['deleted file mode 120000', 'index 1111111..0000000']);
    const modeChange = sectionOf('packages/g/src/index.ts', [EXPORT_A], ['old mode 100644', 'new mode 120000']);
    expect(measureAttemptPatch(regular + executable).generatedFiles).toEqual([
      'packages/a/src/index.ts',
      'packages/b/src/index.ts',
    ]);
    for (const section of [symlink, submodule, changedSymlink, deletedSymlink, modeChange]) {
      expect(measureAttemptPatch(section).generatedFiles).toEqual([]);
      expect(measureAttemptPatch(section).generatedPatchBytes).toBe(0);
    }
  });

  it('reports an unreadable or over-limit diff as unavailable, never zero bytes', async () => {
    const numstat = '1\t0\tsrc/a.ts\x00';
    const big = adapterWith(async (argv) => (argv.includes('--numstat') ? ok(numstat) : { exitCode: null, signal: null, stdout: '', stderr: '', errorCode: 'max-buffer' } as unknown as CommandRunResult));
    expect(await read(big.adapter)).toEqual({ outcome: 'unavailable', reason: 'too-large' });
    const bad = adapterWith(async (argv) => (argv.includes('--numstat') ? ok(numstat) : { exitCode: 128, signal: null, stdout: '', stderr: '' }));
    expect(await read(bad.adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
  });
});

describe('cloneForAttemptFromProfiles', () => {
  const lister = (clones: Record<string, { path: string; worktreeRoot: string }>[]) => ({
    listProjectProfiles: async () => ({ outcome: 'listed' as const, profiles: clones.map((c) => ({ clones: c })) }),
  });

  it('picks the one clone whose worktree root contains the worktree', async () => {
    const l = lister([{ h: { path: '/srv/clone', worktreeRoot: '/srv/wt' } }, { h: { path: '/srv/other', worktreeRoot: '/srv/wt2' } }]);
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/lane-1' })).toBe('/srv/clone');
  });

  it('refuses a worktree path that is not absolute or that normalisation would change', async () => {
    const l = lister([{ h: { path: '/srv/clone', worktreeRoot: '/srv/wt' } }, { h: { path: '/srv/outside', worktreeRoot: '/srv/outside' } }]);
    for (const worktreePath of ['/srv/wt/../outside/lane', '/srv/wt/./lane', '/srv/wt//lane', 'srv/wt/lane', '/srv/wt/lane/..', '']) {
      expect(await cloneForAttemptFromProfiles(l, { worktreePath })).toBeNull();
    }
  });

  it('requires the clone host key to match the recorded host when the record carries one', async () => {
    const l = lister([{ a: { path: '/srv/ca', worktreeRoot: '/srv/wt' } }, { b: { path: '/srv/cb', worktreeRoot: '/srv/wt' } }]);
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: 'b' } })).toBe('/srv/cb');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: 'c' } })).toBeNull();
    // No recorded host: the two matching clones are ambiguous.
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: null } })).toBeNull();
  });

  it('with no recorded host name the key is ignored and the one matching clone resolves', async () => {
    const l = lister([{ anything: { path: '/srv/only', worktreeRoot: '/srv/wt' } }]);
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x' })).toBe('/srv/only');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: null })).toBe('/srv/only');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: '' } })).toBe('/srv/only');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: {} })).toBe('/srv/only');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: null } })).toBe('/srv/only');
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: 7 as unknown as string } })).toBe('/srv/only');
    // A recorded host name that differs from the key is no match.
    expect(await cloneForAttemptFromProfiles(l, { worktreePath: '/srv/wt/x', runner: { hostName: 'other' } })).toBeNull();
  });

  it('is null for no match, an ambiguous match, a refused listing or a throwing listing', async () => {
    expect(await cloneForAttemptFromProfiles(lister([]), { worktreePath: '/srv/wt/lane-1' })).toBeNull();
    const two = lister([{ a: { path: '/c1', worktreeRoot: '/srv/wt' } }, { b: { path: '/c2', worktreeRoot: '/srv/wt' } }]);
    expect(await cloneForAttemptFromProfiles(two, { worktreePath: '/srv/wt/x' })).toBeNull();
    expect(await cloneForAttemptFromProfiles({ listProjectProfiles: async () => ({ outcome: 'refused' }) }, { worktreePath: '/srv/wt/x' })).toBeNull();
    expect(
      await cloneForAttemptFromProfiles(
        {
          listProjectProfiles: async () => {
            throw new Error('boom');
          },
        },
        { worktreePath: '/srv/wt/x' },
      ),
    ).toBeNull();
  });
});
