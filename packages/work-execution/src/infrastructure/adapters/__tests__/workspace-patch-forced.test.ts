// The saved patch of a worktree, with real git: it holds the ignored files that were added by force, and no other
// ignored file. What a patch holds is read back by applying it to a fresh checkout of the same commit.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

const execFileAsync = promisify(execFile);
const dirs = new Set<string>();
afterAll(async () => {
  await Promise.all([...dirs].map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function temp(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.add(d);
  return d;
}
async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  return stdout;
}

type Override = (argv: readonly string[]) => CommandRunResult | null;

class Recording implements CommandExecutorPort {
  readonly commands: string[][] = [];
  override: Override = () => null;
  private readonly inner = new LocalExecutor();
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.commands.push([...argv]);
    return this.override(argv) ?? this.inner.run(argv, options);
  }
}

interface Lane {
  readonly repo: string;
  readonly patches: string;
  readonly patch: string;
  readonly rec: Recording;
  readonly adapter: WorkspaceAdapter;
}

async function lane(committed: Record<string, string> = {}): Promise<Lane> {
  const repo = await temp('fleet-forced-repo-');
  await git(repo, ['init', '-q']);
  await fs.writeFile(path.join(repo, '.gitignore'), '*.log\nbuild/\n');
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  for (const [name, content] of Object.entries(committed)) {
    await fs.writeFile(path.join(repo, name), content);
  }
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-q', '-m', 'init']);
  const patches = await temp('fleet-forced-patches-');
  const rec = new Recording();
  return { repo, patches, patch: path.join(patches, 'saved.park.patch'), rec, adapter: new WorkspaceAdapter({ executor: rec }) };
}

async function write(root: string, name: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await fs.writeFile(path.join(root, name), content);
}

async function force(l: Lane, ...names: string[]): Promise<void> {
  await git(l.repo, ['--literal-pathspecs', 'add', '-f', '--', ...names]);
}

const save = (l: Lane) => l.adapter.preserveWorktreeEdits({ worktreePath: l.repo, patchPath: l.patch });

/** A fresh checkout of the same commit with the saved patch applied. */
async function restored(l: Lane): Promise<string> {
  const copy = await temp('fleet-forced-copy-');
  await git(copy, ['clone', '-q', l.repo, '.']);
  await git(copy, ['apply', '--', l.patch]);
  return copy;
}

const read = (root: string, name: string) => fs.readFile(path.join(root, name), 'utf8').catch(() => null);

describe('the saved patch and ignored files added by force', () => {
  it('saves an ignored file added by force together with the other edits', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'new.txt', 'new\n');
    await write(l.repo, 'build/kept.log', 'on purpose\n');
    await force(l, 'build/kept.log');
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 'new.txt')).toBe('new\n');
    expect(await read(copy, 'build/kept.log')).toBe('on purpose\n');
    expect(await l.adapter.verifySavedPatchExact({ worktreePath: l.repo, patchPath: l.patch })).toBe(true);
  });

  it('saves an ignored file added by force when it is the only edit', async () => {
    const l = await lane();
    await write(l.repo, 'only.log', 'on purpose\n');
    await force(l, 'only.log');
    expect((await save(l)).outcome).toBe('preserved');
    expect(await read(await restored(l), 'only.log')).toBe('on purpose\n');
  });

  it('leaves out an ignored file that was never added', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'kept.log', 'on purpose\n');
    await write(l.repo, 'other.log', 'never added\n');
    await write(l.repo, 'build/out.bin', 'never added either\n');
    await force(l, 'kept.log');
    expect((await save(l)).outcome).toBe('preserved');
    const saved = await fs.readFile(l.patch, 'utf8');
    expect(saved).toContain('kept.log');
    expect(saved).not.toContain('other.log');
    expect(saved).not.toContain('out.bin');
  });

  it('saves a forced link and a forced empty file, and paths with spaces, line feeds and pathspec characters', async () => {
    const l = await lane({ 'n1.txt': 'neighbour\n' });
    const names = ['empty.log', 'with space.log', 'line\nfeed.log', 'n[1].log', '*.log', ':colon.log', ':!bang.log', '-dash.log'];
    for (const name of names) {
      await write(l.repo, name, name === 'empty.log' ? '' : `${name}\n`);
    }
    await fs.symlink('a.txt', path.join(l.repo, 'link.log'));
    await force(l, ...names, 'link.log');
    // Matches the pattern of a forced name, and was never added.
    await write(l.repo, 'n1.log', 'never added\n');
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    for (const name of names) {
      expect([name, await read(copy, name)]).toEqual([name, name === 'empty.log' ? '' : `${name}\n`]);
    }
    expect(await fs.readlink(path.join(copy, 'link.log'))).toBe('a.txt');
    expect(await read(copy, 'n1.log')).toBeNull();
  });

  const indexed = (argv: readonly string[]) => argv.some((word) => word.startsWith('GIT_INDEX_FILE='));
  const listing = (argv: readonly string[]) => argv.includes('ls-files') && !argv.includes('--others');

  it.each([
    ['the list of the committed paths', (argv: readonly string[]) => indexed(argv) && listing(argv), 0],
    ['the list of the staged paths', (argv: readonly string[]) => indexed(argv) && listing(argv), 1],
    ['the list of the added paths', (argv: readonly string[]) => !indexed(argv) && listing(argv) && !argv.includes('--deleted'), 0],
    ['the list of the deleted paths', (argv: readonly string[]) => argv.includes('--deleted'), 0],
    ['the list of the paths that are gone', (argv: readonly string[]) => argv.includes('diff-files'), 0],
    ['the add of the forced paths', (argv: readonly string[]) => indexed(argv) && argv.includes('-f') && argv.includes('add'), 0],
    ['the list after the add', (argv: readonly string[]) => indexed(argv) && listing(argv), 2],
  ])('saves nothing and refuses when a read of the index is not answered: %s', async (_label, chosen, nth) => {
    const l = await lane();
    await write(l.repo, 'kept.log', 'on purpose\n');
    await force(l, 'kept.log');
    let seen = 0;
    let failed = 0;
    l.rec.override = (argv) => {
      if (!chosen(argv) || seen++ !== nth) {
        return null;
      }
      failed += 1;
      return { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out' };
    };
    expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
    expect(failed).toBe(1);
    expect(await fs.readdir(l.patches)).toEqual([]);
  });

  it('saves the rest when a file that was added has since been deleted', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'added.txt', 'added\n');
    await write(l.repo, 'added.log', 'added\n');
    await git(l.repo, ['add', 'added.txt']);
    await force(l, 'added.log');
    await fs.rm(path.join(l.repo, 'added.txt'));
    await fs.rm(path.join(l.repo, 'added.log'));
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 'added.txt')).toBeNull();
    expect(await read(copy, 'added.log')).toBeNull();
  });

  it.each([
    ['an ignored file in the folder', true],
    ['nothing ignored in the folder', false],
  ])('saves the rest when a staged file has become a folder, with %s', async (_label, ignored) => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 's', 'staged\n');
    await git(l.repo, ['add', 's']);
    await fs.rm(path.join(l.repo, 's'));
    await write(l.repo, 's/in.txt', 'in\n');
    if (ignored) {
      await write(l.repo, 's/never.log', 'never added\n');
    }
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 's/in.txt')).toBe('in\n');
    expect(await read(copy, 's/never.log')).toBeNull();
  });

  it('saves the rest, and nothing below the folder, when a forced path has become a folder', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'was-a-file.log', 'on purpose\n');
    await force(l, 'was-a-file.log');
    await fs.rm(path.join(l.repo, 'was-a-file.log'));
    await write(l.repo, 'was-a-file.log/inside.log', 'never added\n');
    expect((await save(l)).outcome).toBe('preserved');
    expect(await read(await restored(l), 'a.txt')).toBe('two\n');
    expect(await fs.readFile(l.patch, 'utf8')).not.toContain('was-a-file.log');
  });

  it('saves the rest when a staged file has become an empty folder', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 's', 'staged\n');
    await git(l.repo, ['add', 's']);
    await fs.rm(path.join(l.repo, 's'));
    await fs.mkdir(path.join(l.repo, 's'));
    expect((await save(l)).outcome).toBe('preserved');
    expect(await read(await restored(l), 'a.txt')).toBe('two\n');
  });

  it('saves the rest when a staged file now lies behind a link', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'd/x.txt', 'staged\n');
    await git(l.repo, ['add', 'd/x.txt']);
    await fs.rename(path.join(l.repo, 'd'), path.join(l.repo, 'e'));
    await fs.symlink('e', path.join(l.repo, 'd'));
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 'e/x.txt')).toBe('staged\n');
    expect(await fs.readlink(path.join(copy, 'd'))).toBe('e');
  });

  it('saves a worktree with a conflict whose file is gone', async () => {
    const l = await lane({ 'base.txt': 'a\nb\nc\nd\n' });
    await git(l.repo, ['branch', '-M', 'main']);
    await git(l.repo, ['checkout', '-q', '-b', 'other']);
    await git(l.repo, ['mv', 'base.txt', 'theirs.txt']);
    await git(l.repo, ['commit', '-q', '-m', 'theirs']);
    await git(l.repo, ['checkout', '-q', 'main']);
    await git(l.repo, ['mv', 'base.txt', 'ours.txt']);
    await git(l.repo, ['commit', '-q', '-m', 'ours']);
    await expect(git(l.repo, ['merge', 'other'])).rejects.toThrow();
    expect((await save(l)).outcome).toBe('preserved');
    expect(await read(await restored(l), 'theirs.txt')).toBe('a\nb\nc\nd\n');
  });

  it('saves a committed file that became a folder after git was told to overlook it', async () => {
    const l = await lane({ 'turns.txt': 'file\n' });
    await git(l.repo, ['update-index', '--assume-unchanged', 'turns.txt']);
    await fs.rm(path.join(l.repo, 'turns.txt'));
    await write(l.repo, 'turns.txt/new.txt', 'new\n');
    expect((await save(l)).outcome).toBe('preserved');
    expect(await read(await restored(l), 'turns.txt/new.txt')).toBe('new\n');
  });

  it('refuses to save when adding by name does not take in a path', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 's', 'staged\n');
    await git(l.repo, ['add', 's']);
    await fs.rm(path.join(l.repo, 's'));
    // git accepts the name of a pipe and adds nothing.
    await execFileAsync('mkfifo', [path.join(l.repo, 's')]);
    expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
    expect(await fs.readdir(l.patches)).toEqual([]);
  });

  it('saves a committed file that was replaced by a folder, without its ignored files', async () => {
    const l = await lane({ 'turns.txt': 'file\n' });
    await fs.rm(path.join(l.repo, 'turns.txt'));
    await write(l.repo, 'turns.txt/new.txt', 'new\n');
    await write(l.repo, 'turns.txt/never.log', 'never added\n');
    expect((await save(l)).outcome).toBe('preserved');
    const copy = await restored(l);
    expect(await read(copy, 'turns.txt/new.txt')).toBe('new\n');
    expect(await read(copy, 'turns.txt/never.log')).toBeNull();
  });

  it("does not write to the worktree's own index", async () => {
    const l = await lane({ 'gone.txt': 'gone\n' });
    await write(l.repo, 'kept.log', 'on purpose\n');
    await force(l, 'kept.log');
    await write(l.repo, 'a.txt', 'two\n');
    await fs.rm(path.join(l.repo, 'gone.txt'));
    const before = await fs.readFile(path.join(l.repo, '.git', 'index'));
    expect((await save(l)).outcome).toBe('preserved');
    expect((await fs.readFile(path.join(l.repo, '.git', 'index'))).equals(before)).toBe(true);
  });

  it('asks the same number of commands for one and for five hundred deleted files', async () => {
    const counted = async (files: number): Promise<number> => {
      const committed = Object.fromEntries(Array.from({ length: files }, (_, n) => [`gone-${String(n)}.txt`, 'x\n']));
      const l = await lane(committed);
      await write(l.repo, 'kept.log', 'on purpose\n');
      await force(l, 'kept.log');
      await Promise.all(Object.keys(committed).map((name) => fs.rm(path.join(l.repo, name))));
      expect((await save(l)).outcome).toBe('preserved');
      return l.rec.commands.length;
    };
    expect(await counted(500)).toBe(await counted(1));
  });
});
