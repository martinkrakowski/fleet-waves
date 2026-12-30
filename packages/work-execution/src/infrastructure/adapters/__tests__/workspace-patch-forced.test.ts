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
/** Without git's own background upkeep, whose short-lived files would show up in the object lists the tests compare. */
const SETTINGS = ['user.name=T', 'user.email=t@t.invalid', 'commit.gpgsign=false', 'maintenance.auto=false', 'gc.auto=0'].flatMap((entry) => ['-c', entry]);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...SETTINGS, ...args], {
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

/** Every file under a repository's object store, as sorted relative paths. */
async function objectFiles(repo: string): Promise<string[]> {
  const root = path.join(repo, '.git', 'objects');
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), name);
      } else {
        out.push(name);
      }
    }
  };
  await walk(root, '');
  return out.sort();
}

const namedEntries = async (dir: string, prefix: string): Promise<string[]> =>
  (await fs.readdir(dir)).filter((name) => name.startsWith(prefix)).sort();

const scratchFolders = (dir: string) => namedEntries(dir, '.fleet-index.');
const tempFiles = (dir: string) => namedEntries(dir, '.fleet-patch.');

/*
 * Hostile input on the two mktemp answers and the rev-parse answer of
 * generateWorktreeDiff is checked once, in one path parser. Every refusal is
 * the typed result `git-refused`; nothing throws. Bounded bytes (over 4096
 * bytes, counted as bytes and not as characters) and schema validation (more
 * than one line, not absolute, empty answer, null exit code, wrong type) are
 * refused with `git-refused`. Exact keys: an unknown key cannot occur because
 * the answer is text, not an object. Reserved keys (__proto__, constructor,
 * prototype): folder names in the store path are ordinary text. An array-like
 * object where an array is declared: none exists, because the answer is text
 * and no array is declared.
 */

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

describe('the scratch object directory of a saved patch', () => {
  it('adds no object to the clone when a patch is saved or compared', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    await write(l.repo, 'new.txt', 'new\n');
    const before = await objectFiles(l.repo);
    expect((await save(l)).outcome).toBe('preserved');
    expect(await l.adapter.verifySavedPatchExact({ worktreePath: l.repo, patchPath: l.patch })).toBe(true);
    expect(await objectFiles(l.repo)).toEqual(before);
    expect(await scratchFolders(l.patches)).toEqual([]);
    expect(await tempFiles(l.patches)).toEqual([]);
  });

  it('saves the same bytes with and without a store that already holds the files', async () => {
    const plain = await lane();
    const primed = await lane();
    for (const l of [plain, primed]) {
      await write(l.repo, 'a.txt', 'two\n');
      await write(l.repo, 'fresh.txt', 'content absent from any commit\n');
    }
    await git(primed.repo, ['hash-object', '-w', path.join(primed.repo, 'a.txt')]);
    await git(primed.repo, ['hash-object', '-w', path.join(primed.repo, 'fresh.txt')]);
    expect((await save(plain)).outcome).toBe('preserved');
    expect((await save(primed)).outcome).toBe('preserved');
    expect(await fs.readFile(primed.patch)).toEqual(await fs.readFile(plain.patch));
    expect(await read(await restored(plain), 'fresh.txt')).toBe('content absent from any commit\n');
  });

  it('saves from a linked worktree of a clone that borrows its objects', async () => {
    const source = await temp('fleet-forced-source-');
    await git(source, ['init', '-q']);
    await fs.writeFile(path.join(source, 'a.txt'), 'one\n');
    await git(source, ['add', '.']);
    await git(source, ['commit', '-q', '-m', 'init']);
    const borrower = await temp('fleet-forced-borrower-');
    await git(borrower, ['clone', '-q', '--shared', source, '.']);
    const linked = await temp('fleet-forced-linked-');
    await git(borrower, ['worktree', 'add', '-q', '--detach', linked, 'HEAD']);
    await write(linked, 'a.txt', 'two\n');
    await write(linked, 'new.txt', 'new\n');
    const sourceBefore = await objectFiles(source);
    const borrowerBefore = await objectFiles(borrower);
    const patches = await temp('fleet-forced-linked-patches-');
    const patch = path.join(patches, 'saved.park.patch');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    expect((await adapter.preserveWorktreeEdits({ worktreePath: linked, patchPath: patch })).outcome).toBe('preserved');
    expect(await objectFiles(source)).toEqual(sourceBefore);
    expect(await objectFiles(borrower)).toEqual(borrowerBefore);
    const copy = await temp('fleet-forced-linked-copy-');
    await git(copy, ['clone', '-q', source, '.']);
    await git(copy, ['apply', '--', patch]);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 'new.txt')).toBe('new\n');
  });

  it('saves when the clone path holds a colon, a space, a quote or a backslash', async () => {
    const parent = await temp('fleet-forced-special-');
    const repo = path.join(parent, 'clone: with space "quote" and \\slash');
    await fs.mkdir(repo);
    dirs.add(repo);
    await git(repo, ['init', '-q']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    await write(repo, 'a.txt', 'two\n');
    await write(repo, 'new.txt', 'new\n');
    const patches = await temp('fleet-forced-special-patches-');
    const patch = path.join(patches, 'saved.park.patch');
    const rec = new Recording();
    const adapter = new WorkspaceAdapter({ executor: rec });
    const before = await objectFiles(repo);
    expect((await adapter.preserveWorktreeEdits({ worktreePath: repo, patchPath: patch })).outcome).toBe('preserved');
    expect(await objectFiles(repo)).toEqual(before);
    const gitCalls = rec.commands.filter((argv) => argv[0] === 'env' && argv.includes('git'));
    const scratchGit = gitCalls.filter((argv) => argv.some((word) => word.startsWith('GIT_INDEX_FILE=')));
    expect(scratchGit.length).toBeGreaterThan(0);
    for (const argv of scratchGit) {
      expect(argv.some((word) => word.startsWith('GIT_OBJECT_DIRECTORY='))).toBe(true);
      const alternate = argv.find((word) => word.startsWith('GIT_ALTERNATE_OBJECT_DIRECTORIES='));
      expect(alternate).toMatch(/^GIT_ALTERNATE_OBJECT_DIRECTORIES=".*\\".*\\\\.*"$/);
    }
    for (const argv of gitCalls.filter((argv) => !argv.some((word) => word.startsWith('GIT_INDEX_FILE=')))) {
      expect(argv.some((word) => word.startsWith('GIT_OBJECT_DIRECTORY=') || word.startsWith('GIT_ALTERNATE_OBJECT_DIRECTORIES='))).toBe(false);
    }
    const copy = await temp('fleet-forced-special-copy-');
    await git(copy, ['clone', '-q', repo, '.']);
    await git(copy, ['apply', '--', patch]);
    expect(await read(copy, 'a.txt')).toBe('two\n');
    expect(await read(copy, 'new.txt')).toBe('new\n');
  });

  it('applies a saved binary file whose content is in no store', async () => {
    const l = await lane();
    const content = Buffer.from([0, 255, 10, 0, 1, 2, 13, 127, 128, 255]);
    await fs.writeFile(path.join(l.repo, 'blob.bin'), content);
    const before = await objectFiles(l.repo);
    expect((await save(l)).outcome).toBe('preserved');
    expect(await objectFiles(l.repo)).toEqual(before);
    expect(await fs.readFile(l.patch, 'utf8')).toContain('GIT binary patch');
    const copy = await restored(l);
    expect((await fs.readFile(path.join(copy, 'blob.bin'))).equals(content)).toBe(true);
  });

  it('refuses when the store path cannot be read', async () => {
    const control = await lane();
    await write(control.repo, 'a.txt', 'two\n');
    expect((await save(control)).outcome).toBe('preserved');
    const badAnswers: CommandRunResult[] = [
      { exitCode: 1, signal: null, stdout: '/store/.git\n', stderr: 'fatal' },
      { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out' },
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'relative/.git\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: '/store\n/extra\n', stderr: '' },
    ];
    for (const answer of badAnswers) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      l.rec.override = (argv) =>
        argv.includes('rev-parse') && argv.includes('--git-common-dir') ? answer : null;
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      expect(await scratchFolders(l.patches)).toEqual([]);
      expect(await tempFiles(l.patches)).toEqual([]);
    }
  });

  it('leaves no scratch folder behind', async () => {
    const control = await lane();
    await write(control.repo, 'a.txt', 'two\n');
    expect((await save(control)).outcome).toBe('preserved');
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    let asked = false;
    let removal: readonly string[] = [];
    l.rec.override = (argv) => {
      if (argv[0] === 'mktemp' && argv[1] === '-d') {
        asked = true;
        return null;
      }
      if (argv[0] === 'rm' && argv[1] === '-rf' && argv[2] === '--') {
        removal = argv;
        return null;
      }
      if (argv.includes('add') && argv.includes('-A')) {
        return { exitCode: 1, signal: null, stdout: '', stderr: 'add failed' };
      }
      return null;
    };
    expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
    expect(asked).toBe(true);
    expect(removal.length).toBeGreaterThan(3);
    expect(removal[3]).toMatch(new RegExp(`^${path.dirname(l.patch)}/\\.fleet-index\\.[A-Za-z0-9]{6}$`));
    expect(await fs.readdir(l.patches)).toEqual([]);
  });

  it('keeps a finished diff when scratch removal fails and drops the temp file when the diff failed', async () => {
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    l.rec.override = (argv) =>
      argv[0] === 'rm' && argv[1] === '-rf' && argv[2] === '--'
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'rm failed' }
        : null;
    const preserved = await save(l);
    expect(preserved).toMatchObject({ outcome: 'preserved', patchPath: l.patch });
    if (preserved.outcome !== 'preserved') return;
    expect(preserved.patchBytes).toBeGreaterThan(0);
    expect(await read(await restored(l), 'a.txt')).toBe('two\n');
    expect(await scratchFolders(l.patches)).toHaveLength(1);
    expect(l.rec.commands.some((argv) => argv[0] === 'mv' && argv.includes('-n') && argv.includes(l.patch))).toBe(true);
    expect(l.rec.commands.some((argv) => argv[0] === 'rm' && argv.some((word) => word.includes('.fleet-patch.')))).toBe(false);

    const failed = await lane();
    await write(failed.repo, 'a.txt', 'two\n');
    failed.rec.override = (argv) => {
      if (argv[0] === 'rm' && argv[1] === '-rf' && argv[2] === '--') {
        return { exitCode: 1, signal: null, stdout: '', stderr: 'rm failed' };
      }
      if (argv.includes('diff') && argv.includes('--cached')) {
        return { exitCode: 1, signal: null, stdout: '', stderr: 'diff failed' };
      }
      return null;
    };
    expect(await save(failed)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
    expect(await scratchFolders(failed.patches)).toHaveLength(1);
    expect(await tempFiles(failed.patches)).toEqual([]);
    expect(
      failed.rec.commands.some(
        (argv) => argv[0] === 'rm' && argv.includes('-f') && argv.some((word) => word.includes('.fleet-patch.')),
      ),
    ).toBe(true);
  });

  it('removes nothing when the scratch folder name is not one it asked for', async () => {
    const control = await lane();
    await write(control.repo, 'a.txt', 'two\n');
    expect((await save(control)).outcome).toBe('preserved');
    for (const name of ['.fleet-index.not-asked', '.fleet-index.123456 ']) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      const foreign = path.join(l.patches, name);
      await fs.mkdir(foreign);
      const sentinel = path.join(foreign, 'keep.txt');
      await fs.writeFile(sentinel, 'leave alone\n');
      const commands: string[][] = [];
      l.rec.override = (argv) => {
        commands.push([...argv]);
        if (argv[0] === 'mktemp' && argv[1] === '-d') {
          return { exitCode: 0, signal: null, stdout: `${foreign}\n`, stderr: '' };
        }
        return null;
      };
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      expect(await fs.readFile(sentinel, 'utf8')).toBe('leave alone\n');
      expect(await fs.readdir(foreign)).toEqual(['keep.txt']);
      expect(commands.some((argv) => argv.includes('rm') && argv.includes(foreign))).toBe(false);
      expect(commands.some((argv) => argv.some((word) => word.startsWith('GIT_INDEX_FILE=')))).toBe(false);
      expect(await fs.readdir(l.patches)).toEqual([name]);
    }
  });

  it('refuses a path over 4096 bytes with git-refused', async () => {
    const control = await lane();
    await write(control.repo, 'a.txt', 'two\n');
    expect((await save(control)).outcome).toBe('preserved');
    const long = '/store/' + 'x'.repeat(4096 - '/store/'.length + 1);
    for (const target of ['rev-parse', 'mktemp -d'] as const) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      l.rec.override = (argv) => {
        if (target === 'rev-parse' && argv.includes('rev-parse') && argv.includes('--git-common-dir')) {
          return { exitCode: 0, signal: null, stdout: `${long}\n`, stderr: '' };
        }
        if (target === 'mktemp -d' && argv[0] === 'mktemp' && argv[1] === '-d') {
          return { exitCode: 0, signal: null, stdout: `${long}\n`, stderr: '' };
        }
        return null;
      };
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      expect(await scratchFolders(l.patches)).toEqual([]);
    }
  });

  it('refuses a multibyte path over 4096 bytes with git-refused and never uses it', async () => {
    // Over 4096 bytes but under 4096 characters: the bound counts bytes, not code units.
    const long = '/stores/' + 'é'.repeat(2045);
    expect(Buffer.byteLength(long, 'utf8')).toBe(4098);
    expect(long.length).toBeLessThanOrEqual(4096);
    for (const target of ['mktemp', 'mktemp -d', 'rev-parse'] as const) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      l.rec.override = (argv) => {
        if (target === 'mktemp' && argv[0] === 'mktemp' && argv[1] !== '-d') {
          return { exitCode: 0, signal: null, stdout: `${long}\n`, stderr: '' };
        }
        if (target === 'mktemp -d' && argv[0] === 'mktemp' && argv[1] === '-d') {
          return { exitCode: 0, signal: null, stdout: `${long}\n`, stderr: '' };
        }
        if (target === 'rev-parse' && argv.includes('rev-parse') && argv.includes('--git-common-dir')) {
          return { exitCode: 0, signal: null, stdout: `${long}\n`, stderr: '' };
        }
        return null;
      };
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      // The refused answer is never used: no command names that path, and nothing is left behind.
      expect(l.rec.commands.some((argv) => argv.some((word) => word.includes(long)))).toBe(false);
      expect(await fs.readdir(l.patches)).toEqual([]);
    }
  });

  it('uses a multibyte path of exactly 4096 bytes, which the byte bound allows', async () => {
    const exact = '/stores/' + 'é'.repeat(2044);
    expect(Buffer.byteLength(exact, 'utf8')).toBe(4096);
    expect(exact.length).toBeLessThan(4096);
    const l = await lane();
    await write(l.repo, 'a.txt', 'two\n');
    l.rec.override = (argv) =>
      argv.includes('rev-parse') && argv.includes('--git-common-dir')
        ? { exitCode: 0, signal: null, stdout: `${exact}\n`, stderr: '' }
        : null;
    // The store path names no real store, so git finds no HEAD and the save is
    // refused; the point is that the answer was inside the bound and was used.
    expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
    expect(l.rec.commands.some((argv) => argv.some((word) => word.includes(exact)))).toBe(true);
  });

  it('refuses malformed one-line answers, a null exit code and a wrong type with git-refused', async () => {
    const control = await lane();
    await write(control.repo, 'a.txt', 'two\n');
    expect((await save(control)).outcome).toBe('preserved');
    const bad: CommandRunResult[] = [
      { exitCode: 0, signal: null, stdout: '/store\n/extra\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'relative/.git\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
      { exitCode: null, signal: null, stdout: '/store/.git\n', stderr: '', error: 'timed out' },
      { exitCode: 0, signal: null, stdout: null as unknown as string, stderr: '' },
    ];
    for (const answer of bad) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      l.rec.override = (argv) =>
        argv.includes('rev-parse') && argv.includes('--git-common-dir') ? answer : null;
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      expect(await scratchFolders(l.patches)).toEqual([]);
    }
  });

  it('refuses JSON and array-like text while treating reserved folder names in the store path as ordinary text', async () => {
    for (const stdout of ['{"path":"/store/.git"}\n', '{"0":"/store/.git","length":1}\n', '["/store/.git"]\n']) {
      const l = await lane();
      await write(l.repo, 'a.txt', 'two\n');
      l.rec.override = (argv) =>
        argv.includes('rev-parse') && argv.includes('--git-common-dir')
          ? { exitCode: 0, signal: null, stdout, stderr: '' }
          : null;
      expect(await save(l)).toMatchObject({ outcome: 'refused', reason: 'git-refused' });
      expect(await scratchFolders(l.patches)).toEqual([]);
    }
    const parent = await temp('fleet-forced-reserved-');
    const repo = path.join(parent, '__proto__', 'constructor', 'prototype');
    await fs.mkdir(repo, { recursive: true });
    await git(repo, ['init', '-q']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    await write(repo, 'a.txt', 'two\n');
    const patches = await temp('fleet-forced-reserved-patches-');
    const patch = path.join(patches, 'saved.park.patch');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    expect((await adapter.preserveWorktreeEdits({ worktreePath: repo, patchPath: patch })).outcome).toBe('preserved');
    const copy = await temp('fleet-forced-reserved-copy-');
    await git(copy, ['clone', '-q', repo, '.']);
    await git(copy, ['apply', '--', patch]);
    expect(await read(copy, 'a.txt')).toBe('two\n');
  });
});
