import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { pinnedLocalGitArgv } from '../GitClonePinning.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { ReadyUnitSourceAdapter } from '../ReadyUnitSourceAdapter.adapter.js';

const COMMIT = 'a'.repeat(40);
/** The checkout the fake answers for; the pinned prefix names the path it is built with. */
const CHECKOUT = '/repo';
/** The pinned prefix of every call; the git subcommand follows it. */
const PINNED_PREFIX = pinnedLocalGitArgv(CHECKOUT, []);
let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ready-units-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** Writes files that changed at the given second. */
async function put(files: Record<string, string>, second = 100): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(folder, name), text);
    await utimes(join(folder, name), second, second);
  }
}

/**
 * A repository with one commit of the given subject, in a folder whose home and whose git configuration
 * are empty. The environment is the one the adapter's executor runs its calls with.
 */
async function makeRepository(subject: string): Promise<{
  readonly repo: string;
  readonly env: Record<string, string>;
  readonly git: (...args: string[]) => string;
}> {
  const repo = join(folder, 'repo');
  const home = join(folder, 'home');
  await mkdir(repo);
  await mkdir(home);
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    LANG: 'C',
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'file.txt'), 'content\n');
  git('add', 'file.txt');
  git('commit', '-q', '-m', subject);
  return { repo, env, git };
}

function adapter(answers: Record<string, string | null> = {}, calls: string[][] = []) {
  const commandExecutor: CommandExecutorPort = {
    run: async (argv) => {
      calls.push([...argv]);
      const stdout = answers[argv[PINNED_PREFIX.length]] ?? null;
      return { exitCode: stdout === null ? 128 : 0, signal: null, stdout: stdout ?? '', stderr: '' };
    },
  };
  return new ReadyUnitSourceAdapter({ commandExecutor });
}

describe('ReadyUnitSourceAdapter', () => {
  it('lists each dispatch brief with its notes and hold file, and no copy or handover file', async () => {
    await put({
      'AB1.dispatch.md': 'x', 'AB1.notes.md': 'TIER: 1', 'AB1.HOLD-owner': '',
      'CD2.dispatch.md': 'x', 'CD2.HELD': '', 'CD2.dispatch.md.pre-1218': 'x', 'CD2.dispatch.r-par.md': 'x',
      'AB1B.dispatch.md': 'x', 'EF3.notes.md': 'TIER: 1',
    });
    const read = await adapter().readBriefs(folder);
    expect(read.outcome === 'read' && read.briefs.map(({ unitId, notes, holdFile, lint }) => [unitId, notes?.tier, holdFile, lint])).toEqual([
      ['AB1', 1, 'AB1.HOLD-owner', 'not-run'],
      ['AB1B', undefined, null, 'not-run'],
      ['CD2', undefined, 'CD2.HELD', 'not-run'],
    ]);
  });

  it('takes a lint result only when it is newer than the brief and its notes', async () => {
    await put({ 'A.dispatch.md': 'x', 'B.dispatch.md': 'x', 'C.dispatch.md': 'x', 'D.dispatch.md': 'x', 'D.notes.md': '' });
    await put({ 'lint.txt': '# unit exit\nA 0\nB 1\nD 0\n' }, 200);
    await put({ 'D.notes.md': 'TIER: 1' }, 300);
    const read = await adapter().readBriefs(folder, join(folder, 'lint.txt'));
    expect(read.outcome === 'read' && read.briefs.map(({ lint }) => lint)).toEqual(['clean', 'refused', 'not-run', 'older-than-brief']);
  });

  it('refuses an unreadable folder, notes entry or lint file instead of a shorter list', async () => {
    await put({ 'A.dispatch.md': 'x', 'lint.txt': 'A clean' });
    expect(await adapter().readBriefs(join(folder, 'absent'))).toEqual({ outcome: 'unreadable', source: 'briefs' });
    expect(await adapter().readBriefs(folder, join(folder, 'absent'))).toEqual({ outcome: 'unreadable', source: 'lint' });
    expect(await adapter().readBriefs(folder, join(folder, 'lint.txt'))).toEqual({ outcome: 'unreadable', source: 'lint' });
    await mkdir(join(folder, 'A.notes.md'));
    expect(await adapter().readBriefs(folder)).toEqual({ outcome: 'unreadable', source: 'briefs' });
  });

  it('reads subjects, the title line of a merge commit and the paths of one pinned commit', async () => {
    const calls: string[][] = [];
    const log = [
      'Merge pull request #7 from o/helper/ab1\x1f\nAB1: title\nmore\n\x1e',
      'feat: plain\x1fbody is not a title\n\x1e',
    ].join('\n');
    const main = await adapter({ 'rev-parse': `${COMMIT}\n`, log, 'ls-tree': 'a.ts\0b/c.ts\0' }, calls).readMain(CHECKOUT, 'origin/main');
    expect(main).toEqual({
      outcome: 'read',
      commit: COMMIT,
      subjects: ['Merge pull request #7 from o/helper/ab1', 'AB1: title', 'feat: plain'],
      paths: new Set(['a.ts', 'b/c.ts']),
    });
    // Every call carries the shared pinned prefix; the git subcommand follows it.
    expect(calls.map((argv) => argv.slice(0, PINNED_PREFIX.length))).toEqual([PINNED_PREFIX, PINNED_PREFIX, PINNED_PREFIX]);
    expect(calls.map((argv) => argv[PINNED_PREFIX.length])).toEqual(['rev-parse', 'log', 'ls-tree']);
    expect(calls.slice(1).every((argv) => argv.at(-1) === COMMIT)).toBe(true);
  });

  it.each([
    ['no such ref', {}],
    ['no log', { 'rev-parse': COMMIT, 'ls-tree': '' }],
    ['no tree', { 'rev-parse': COMMIT, log: '' }],
  ])('refuses main with %s', async (_name, answers) => {
    expect(await adapter(answers).readMain(CHECKOUT, 'origin/main')).toEqual({ outcome: 'unreadable' });
  });

  it('reads the main history without running the signature program', async () => {
    const { repo, env, git } = await makeRepository('signed subject');
    const program = join(folder, 'gpg-program');
    const marker = join(folder, 'gpg-marker');

    // Insert a `gpgsig` header into the HEAD commit and store the rewritten object.
    const raw = git('cat-file', 'commit', 'HEAD');
    const separator = raw.indexOf('\n\n');
    const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n Q0YH\n -----END PGP SIGNATURE-----\n';
    const signedHead = execFileSync('git', ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: raw.slice(0, separator + 1) + signature + raw.slice(separator + 1),
      encoding: 'utf8',
    }).trim();
    git('update-ref', 'refs/heads/main', signedHead);

    await writeFile(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    await chmod(program, 0o755);
    git('config', 'log.showSignature', 'true');
    git('config', 'gpg.program', program);

    // Control: plain git starts the program for the same commit.
    rmSync(marker, { force: true });
    expect(git('log', '-1', '--format=%s')).toContain('signed subject');
    expect(existsSync(marker)).toBe(true);

    rmSync(marker, { force: true });
    const local = new LocalExecutor();
    const commandExecutor: CommandExecutorPort = {
      run: async (argv, options) => await local.run(argv, { ...(options ?? {}), env }),
    };
    const main = await new ReadyUnitSourceAdapter({ commandExecutor }).readMain(repo, 'main');
    expect(main).toEqual({
      outcome: 'read',
      commit: signedHead,
      subjects: ['signed subject'],
      paths: new Set(['file.txt']),
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('reads the recorded commit, not one that a replace ref puts in its place', async () => {
    const { repo, env, git } = await makeRepository('recorded subject');
    const recorded = git('rev-parse', 'HEAD').trim();
    const tree = git('rev-parse', 'HEAD^{tree}').trim();
    // A second commit object with the same tree, under another subject.
    const other = execFileSync('git', ['-C', repo, 'commit-tree', tree, '-m', 'other subject'], {
      env,
      encoding: 'utf8',
    }).trim();
    git('replace', 'HEAD', other);

    // Control: plain git reads the commit the replace ref puts in the place of the recorded one.
    expect(git('log', '-1', '--format=%s').trim()).toBe('other subject');

    const local = new LocalExecutor();
    const commandExecutor: CommandExecutorPort = {
      run: async (argv, options) => await local.run(argv, { ...(options ?? {}), env }),
    };
    const main = await new ReadyUnitSourceAdapter({ commandExecutor }).readMain(repo, 'main');
    expect(main).toEqual({
      outcome: 'read',
      commit: recorded,
      subjects: ['recorded subject'],
      paths: new Set(['file.txt']),
    });
  });
});
