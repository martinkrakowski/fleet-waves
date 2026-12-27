/**
 * GB3 adapter tests for the WorkspaceAdapter recovery methods, against real
 * files and real git output (no stubs): preserveWorktreeEdits writes a patch
 * outside the worktree, refuses inside-worktree / traversal / symlink-alias /
 * existing destinations before any git command, and resetWorktreeToHead
 * restores tracked edits while leaving untracked paths untouched, refusing
 * when restoring a tracked path would destroy an untracked one.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { readCommittedPathCover } from '../CommittedPathCover.helper.js';
import { CLONE_GIT_CONFIG_PINS, CLONE_LOCAL_GIT_ENV_VARS } from '../GitClonePinning.helper.js';

const execFileAsync = promisify(execFile);

const createdDirs = new Set<string>();

afterAll(async () => {
  await Promise.all(
    [...createdDirs].map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdDirs.add(directory);
  return directory;
}

async function git(repoPath: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', ...args],
    { cwd: repoPath },
  );
  return stdout;
}

/** Real temporary Git repository with a tracked README.md. */
async function createGitRepo(): Promise<string> {
  const repoPath = await makeTempDir('fleet-repo-');
  await git(repoPath, ['init']);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# fleet test\n', 'utf8');
  await git(repoPath, ['add', '.']);
  await git(repoPath, ['commit', '-m', 'initial commit']);
  return repoPath;
}

/** An executor that records every argv array it runs, delegating to a real executor. */
class RecordingExecutor implements CommandExecutorPort {
  readonly commands: string[][] = [];

  constructor(private readonly inner: CommandExecutorPort) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.commands.push([...argv]);
    return this.inner.run(argv, options);
  }
}

function gitCommands(recording: RecordingExecutor): string[][] {
  return recording.commands.filter((argv) => argv[0] === 'git' || (argv[0] === 'env' && argv.includes('git')));
}

describe('WorkspaceAdapter GB3 recovery', () => {
  it('preserve writes a patch outside the worktree and reset restores the head, keeping untracked files', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'preserved.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'scratch.txt'), 'scratch\n', 'utf8');

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const preserved = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(preserved.outcome).toBe('preserved');
    if (preserved.outcome !== 'preserved') return;
    expect(preserved.patchPath).toBe(patchPath);
    expect(preserved.patchBytes).toBeGreaterThan(0);
    const content = await fs.readFile(patchPath, 'utf8');
    expect(content.startsWith('diff --git')).toBe(true);

    const reset = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(reset.outcome).toBe('reset');
    if (reset.outcome !== 'reset') return;
    expect(reset.headCommit).toBe(head);
    expect((await git(repoPath, ['rev-parse', 'HEAD'])).trim()).toBe(head);
    const status = await git(repoPath, ['status', '--porcelain', '--untracked-files=all']);
    expect(status.trim()).toBe('?? scratch.txt');
  });

  it('every git call of a dirty preserve and reset is pinned, including the temporary-index calls', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'pinned.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'scratch.txt'), 'scratch\n', 'utf8');
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    expect((await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath })).outcome).toBe('preserved');
    expect((await adapter.resetWorktreeToHead({ worktreePath: repoPath })).outcome).toBe('reset');
    const calls = gitCommands(recording);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((argv) => argv.some((word) => word.startsWith('GIT_INDEX_FILE=')))).toBe(true);
    for (const argv of calls) {
      expect(argv[0]).toBe('env');
      for (const variable of CLONE_LOCAL_GIT_ENV_VARS) {
        expect(argv).toContain(variable);
      }
      const at = argv.indexOf('git');
      expect(argv.slice(at, at + 3 + CLONE_GIT_CONFIG_PINS.length)).toEqual([
        'git', '-C', repoPath, ...CLONE_GIT_CONFIG_PINS,
      ]);
    }
  });

  it('preserve refuses a clean worktree with nothing-to-preserve and writes nothing', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'clean.patch');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'nothing-to-preserve' });
    await expect(fs.access(patchPath)).rejects.toThrow();
  });

  it('preserve refuses a patch path inside the worktree before any git command runs', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    const inside = path.join(repoPath, 'inside.patch');
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath: inside });
    expect(result).toEqual({ outcome: 'refused', reason: 'patch-path-inside-worktree' });
    expect(gitCommands(recording)).toEqual([]);
    await expect(fs.access(inside)).rejects.toThrow();
  });

  it('preserve refuses a traversal patch path that starts inside the worktree', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    // A raw `..`-shaped path whose textual form begins inside the worktree is
    // refused before any command, no matter where the `..` would resolve.
    const traversal = repoPath + '/sub/../../escape.patch';
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath: traversal });
    expect(result).toEqual({ outcome: 'refused', reason: 'patch-path-inside-worktree' });
    expect(gitCommands(recording)).toEqual([]);
  });

  it('preserve refuses a patch path whose parent is a symlink alias into the worktree', { timeout: 20000 }, async () => {
    const root = await makeTempDir('fleet-symlink-');
    const repoPath = path.join(root, 'wt');
    await fs.mkdir(repoPath, { recursive: true });
    await git(repoPath, ['init']);
    await fs.writeFile(path.join(repoPath, 'README.md'), '# fleet test\n', 'utf8');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-m', 'initial commit']);
    await fs.symlink(repoPath, path.join(root, 'alias'));

    const patchPath = path.join(root, 'alias', 'inside.patch');
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'patch-path-inside-worktree' });
    expect(gitCommands(recording)).toEqual([]);
    await expect(fs.access(patchPath)).rejects.toThrow();
  });

  it('preserve answers git-refused for an empty file or a symlink at the destination, never destination-exists', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const emptyPath = path.join(patchesDir, 'empty.patch');
    await fs.writeFile(emptyPath, '', 'utf8');
    expect(await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath: emptyPath })).toEqual({ outcome: 'refused', reason: 'git-refused' });
    const linkPath = path.join(patchesDir, 'link.patch');
    await fs.symlink(path.join(patchesDir, 'nowhere'), linkPath);
    expect(await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath: linkPath })).toEqual({ outcome: 'refused', reason: 'git-refused' });
  });

  it('preserve refuses an existing destination and never overwrites it', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'existing.patch');
    await fs.writeFile(patchPath, 'do not clobber\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'destination-exists' });
    expect(gitCommands(recording)).toEqual([]);
    expect(await fs.readFile(patchPath, 'utf8')).toBe('do not clobber\n');
  });

  it('reset refuses when an untracked directory obstructs restoring a tracked path, leaving it untouched', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();
    await fs.rm(path.join(repoPath, 'README.md'));
    await fs.mkdir(path.join(repoPath, 'README.md'));
    await fs.writeFile(path.join(repoPath, 'README.md', 'inside.txt'), 'untracked payload\n', 'utf8');

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const result = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'untracked-obstructs' });
    // The untracked directory and its content are untouched; the tracked path
    // was not restored.
    expect(await fs.readFile(path.join(repoPath, 'README.md', 'inside.txt'), 'utf8')).toBe('untracked payload\n');
    const stat = await fs.stat(path.join(repoPath, 'README.md'));
    expect(stat.isDirectory()).toBe(true);
    expect((await git(repoPath, ['rev-parse', 'HEAD'])).trim()).toBe(head);
    const status = await git(repoPath, ['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain('README.md');
    expect(status).toContain('?? README.md/inside.txt');
  });

  it('reset refuses when a staged addition sits at a path occupied by an untracked directory', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();
    // A staged addition at P (in the index, absent from HEAD) whose worktree
    // path is now an untracked directory: only the index lists P, so a
    // HEAD-only obstruction check would miss the collision.
    await fs.writeFile(path.join(repoPath, 'P'), 'staged\n', 'utf8');
    await git(repoPath, ['add', 'P']);
    await fs.rm(path.join(repoPath, 'P'));
    await fs.mkdir(path.join(repoPath, 'P'));
    await fs.writeFile(path.join(repoPath, 'P', 'inner.txt'), 'untracked payload\n', 'utf8');

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const result = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'untracked-obstructs' });
    // Nothing was reset: the untracked directory and the staged addition are
    // both untouched.
    expect(await fs.readFile(path.join(repoPath, 'P', 'inner.txt'), 'utf8')).toBe('untracked payload\n');
    const status = await git(repoPath, ['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain('AD P');
    expect(status).toContain('?? P/inner.txt');
    expect((await git(repoPath, ['rev-parse', 'HEAD'])).trim()).toBe(head);
  });

  it('preserve refuses destination-exists when mv -n skips silently on existing destination', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'raced-skip.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    await fs.writeFile(patchPath, 'existing destination\n', 'utf8');

    const inner = new LocalExecutor();
    const skippingExecutor: CommandExecutorPort = {
      run: async (argv, options) => {
        if (argv[0] === 'mv' && argv.includes('-n')) {
          // Simulate mv -n silently skipping when destination exists (exit 0 without moving)
          return { exitCode: 0, stdout: '', stderr: '', signal: null };
        }
        return inner.run(argv, options);
      },
    };
    const adapter = new WorkspaceAdapter({ executor: skippingExecutor });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    // Proves the destination-exists branch is hit when temp file remains after mv -n
    expect(result).toEqual({ outcome: 'refused', reason: 'destination-exists' });
    expect(await fs.readFile(patchPath, 'utf8')).toBe('existing destination\n');
    const leftovers = (await fs.readdir(patchesDir)).filter((name) => name.startsWith('.fleet-patch.'));
    expect(leftovers).toEqual([]);
  });

  it('preserve refuses git-refused when mv -n fails on existing destination', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'raced-fail.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');

    const inner = new LocalExecutor();
    const failingExecutor: CommandExecutorPort = {
      run: async (argv, options) => {
        if (argv[0] === 'mv' && argv.includes('-n')) {
          // Simulate coreutils mv -n failing with exit 1 on existing destination
          return { exitCode: 1, stdout: '', stderr: 'mv: will not overwrite', signal: null };
        }
        return inner.run(argv, options);
      },
    };
    const adapter = new WorkspaceAdapter({ executor: failingExecutor });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    // Proves the git-refused branch is hit when mv -n reports a non-zero exit code
    expect(result).toEqual({ outcome: 'refused', reason: 'git-refused' });
    const leftovers = (await fs.readdir(patchesDir)).filter((name) => name.startsWith('.fleet-patch.'));
    expect(leftovers).toEqual([]);
  });

  it('preserve refuses and never clobbers destination when destination appears after existence checks', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'raced.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    // A racing writer creates the destination between the existence checks and
    // the rename: it hooks the git diff call, which runs after the checks.
    const inner = new LocalExecutor();
    const racing: CommandExecutorPort = {
      run: async (argv, options) => {
        const result = await inner.run(argv, options);
        if (argv.includes('git') && argv.includes('diff')) {
          await fs.writeFile(patchPath, 'raced writer\n', 'utf8');
        }
        return result;
      },
    };
    const adapter = new WorkspaceAdapter({ executor: racing });
    const result = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    // Depending on coreutils version, mv -n either skips silently (destination-exists)
    // or fails with non-zero exit (git-refused). In both cases it must refuse and not clobber.
    expect(result.outcome).toBe('refused');
    if (result.outcome === 'refused') {
      expect(['destination-exists', 'git-refused']).toContain(result.reason);
    }
    expect(await fs.readFile(patchPath, 'utf8')).toBe('raced writer\n');
    // The leftover temp file is cleaned up; no other file appeared.
    const leftovers = (await fs.readdir(patchesDir)).filter((name) => name.startsWith('.fleet-patch.'));
    expect(leftovers).toEqual([]);
  });

  it('reset refuses when a non-ASCII directory obstructs restoring a tracked path, leaving it untouched', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    // Track a file in a non-ASCII directory 'é/a.txt'
    await fs.mkdir(path.join(repoPath, 'é'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'é', 'a.txt'), 'tracked in é\n', 'utf8');
    await git(repoPath, ['add', 'é/a.txt']);
    await git(repoPath, ['commit', '-m', 'track é/a.txt']);
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();

    // In worktree: replace the tracked directory 'é' with an untracked file at the same path
    await fs.rm(path.join(repoPath, 'é'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'é'), 'non-ascii untracked payload\n', 'utf8');

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const result = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'untracked-obstructs' });

    // The non-ASCII directory and its untracked content survive; the tracked path was not restored
    expect(await fs.readFile(path.join(repoPath, 'é'), 'utf8')).toBe('non-ascii untracked payload\n');
    expect((await git(repoPath, ['rev-parse', 'HEAD'])).trim()).toBe(head);
  });

  it('preserve and reset handles Latin-1 edits byte-faithfully and restores exact bytes with git apply', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'latin1.patch');

    // Create a tracked file with Latin-1 bytes
    const initialBytes = Buffer.from('latin-1 initial: \xe9\xe8\xe0\n', 'latin1');
    await fs.writeFile(path.join(repoPath, 'latin1.txt'), initialBytes);
    await git(repoPath, ['add', 'latin1.txt']);
    await git(repoPath, ['commit', '-m', 'track latin1.txt']);
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();

    // Edit the tracked file with different Latin-1 bytes
    const editedBytes = Buffer.from('latin-1 edited: \xf1\xfc\xf6 \xff\xfe\n', 'latin1');
    await fs.writeFile(path.join(repoPath, 'latin1.txt'), editedBytes);

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const preserved = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(preserved.outcome).toBe('preserved');
    if (preserved.outcome !== 'preserved') return;
    expect(preserved.patchBytes).toBeGreaterThan(0);

    const reset = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(reset.outcome).toBe('reset');
    if (reset.outcome !== 'reset') return;
    expect(reset.headCommit).toBe(head);

    // After reset, worktree has initial content
    const resetBytes = await fs.readFile(path.join(repoPath, 'latin1.txt'));
    expect(Buffer.compare(resetBytes, initialBytes)).toBe(0);

    // Applying the patch restores the exact edited Latin-1 bytes
    await git(repoPath, ['apply', patchPath]);
    const restoredBytes = await fs.readFile(path.join(repoPath, 'latin1.txt'));
    expect(Buffer.compare(restoredBytes, editedBytes)).toBe(0);
  });

  it('reset refuses when an ignored path obstructs a tracked path and ensures ignored content survives', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    // Track a file under dist/ in HEAD
    await fs.mkdir(path.join(repoPath, 'dist'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'dist', 'bundle.js'), 'tracked bundle\n', 'utf8');
    await git(repoPath, ['add', 'dist/bundle.js']);
    await git(repoPath, ['commit', '-m', 'track dist/bundle.js']);
    const head = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();

    // Ignore dist/ in .gitignore
    await fs.writeFile(path.join(repoPath, '.gitignore'), 'dist\n', 'utf8');
    // Remove the tracked file from worktree and replace dist with an ignored directory containing untracked content
    await fs.rm(path.join(repoPath, 'dist'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'dist'), 'ignored build artifact\n', 'utf8');

    // Confirm that git status sees dist/ as ignored
    const status = await git(repoPath, ['status', '--porcelain', '--ignored']);
    expect(status).toContain('!! dist');

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const result = await adapter.resetWorktreeToHead({ worktreePath: repoPath });
    expect(result).toEqual({ outcome: 'refused', reason: 'untracked-obstructs' });

    // The ignored content survives and was not destroyed by reset
    expect(await fs.readFile(path.join(repoPath, 'dist'), 'utf8')).toBe('ignored build artifact\n');
    expect((await git(repoPath, ['rev-parse', 'HEAD'])).trim()).toBe(head);
  });

  it('SN1: preserve captures untracked files too, so reset and clean leave a clean worktree with every file in the patch', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'outside-owned.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    await fs.mkdir(path.join(repoPath, 'newdir'), { recursive: true });
    const secretShaped = 'token = ' + 'sk_' + 'live_' + 'x'.repeat(24) + '\n';
    await fs.writeFile(path.join(repoPath, 'newdir', 'secret.env'), secretShaped, 'utf8');
    const indexBefore = await git(repoPath, ['ls-files', '--stage']);

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const preserved = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(preserved.outcome).toBe('preserved');
    const patch = await fs.readFile(patchPath, 'utf8');
    expect(patch).toContain('README.md');
    expect(patch).toContain('newdir/secret.env');
    expect(patch).toContain(secretShaped.trim());
    // The worktree's own index is untouched and no temp index is left behind.
    expect(await git(repoPath, ['ls-files', '--stage'])).toBe(indexBefore);
    expect((await fs.readdir(patchesDir)).filter((name) => name.startsWith('.fleet-'))).toEqual([]);

    expect((await adapter.resetWorktreeToHead({ worktreePath: repoPath })).outcome).toBe('reset');
    expect((await adapter.removeUntrackedFiles({ worktreePath: repoPath })).outcome).toBe('removed');
    expect((await git(repoPath, ['status', '--porcelain', '--untracked-files=all'])).trim()).toBe('');

    // The patch restores both files on a clean worktree.
    await git(repoPath, ['apply', patchPath]);
    expect(await fs.readFile(path.join(repoPath, 'newdir', 'secret.env'), 'utf8')).toBe(secretShaped);
    expect(await fs.readFile(path.join(repoPath, 'README.md'), 'utf8')).toBe('# changed\n');
  });

  it('SN1: a worktree with only an untracked file is preserved, not reported as nothing-to-preserve', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'untracked-only.patch');
    await fs.writeFile(path.join(repoPath, 'only-new.txt'), 'new\n', 'utf8');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    const preserved = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(preserved.outcome).toBe('preserved');
    expect(await fs.readFile(patchPath, 'utf8')).toContain('only-new.txt');
  });

  it('SN1: a failed preserve leaves the untracked file and the tracked edit in place', { timeout: 20000 }, async () => {
    const repoPath = await createGitRepo();
    const patchesDir = await makeTempDir('fleet-patches-');
    const patchPath = path.join(patchesDir, 'failing.patch');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# changed\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'only-new.txt'), 'new\n', 'utf8');
    const failing: CommandExecutorPort = {
      run: async (argv, options) =>
        argv.includes('diff') && argv.includes('--cached')
          ? { exitCode: 128, signal: null, stdout: '', stderr: 'fail' }
          : new LocalExecutor().run(argv, options),
    };
    const adapter = new WorkspaceAdapter({ executor: failing });
    const preserved = await adapter.preserveWorktreeEdits({ worktreePath: repoPath, patchPath });
    expect(preserved).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect((await git(repoPath, ['status', '--porcelain', '--untracked-files=all'])).trim().split('\n').sort()).toEqual([
      '?? only-new.txt',
      'M README.md',
    ]);
    expect(await fs.readFile(path.join(repoPath, 'only-new.txt'), 'utf8')).toBe('new\n');
  });
});

/** One commit holding files, a committed link and nested folders, then an uncommitted edit of `other.txt`. */
async function createCoverRepo(): Promise<string> {
  const repoPath = await createGitRepo();
  for (const file of ['a.txt', 'other.txt', 'dir/x', 'dir/y', 'p/q/r', 'p/s', 'nw/F', 'nw/G']) {
    await put(repoPath, file, `${file}\n`);
  }
  await fs.symlink('other.txt', path.join(repoPath, 'lnk'));
  await git(repoPath, ['add', '-A']);
  await git(repoPath, ['commit', '-m', 'files']);
  await put(repoPath, 'other.txt', 'second edit\n');
  return repoPath;
}

async function put(repoPath: string, file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repoPath, file)), { recursive: true });
  await fs.writeFile(path.join(repoPath, file), content, 'utf8');
}

async function drop(repoPath: string, entry: string): Promise<void> {
  await fs.rm(path.join(repoPath, entry), { recursive: true, force: true });
}

async function emptyFolder(repoPath: string, folder: string): Promise<void> {
  await drop(repoPath, folder);
  await fs.mkdir(path.join(repoPath, folder), { recursive: true });
}

async function fifoIn(repoPath: string, folder: string): Promise<void> {
  await emptyFolder(repoPath, folder);
  await execFileAsync('mkfifo', [path.join(repoPath, folder, 'pipe')]);
}

async function gitContentIn(repoPath: string, folder: string): Promise<void> {
  await emptyFolder(repoPath, folder);
  await put(repoPath, `${folder}/.git/keep`, 'keep\n');
}

/** Turns what is in `folder` (nothing, when it is new) into a repository, with a commit unless told otherwise. */
async function initIn(repoPath: string, folder: string, commit = true): Promise<void> {
  const nested = path.join(repoPath, folder);
  await fs.mkdir(nested, { recursive: true });
  await git(nested, ['init']);
  if (commit) {
    await put(nested, 'inner', 'inner\n');
    await git(nested, ['add', '-A']);
    await git(nested, ['commit', '-m', 'inner']);
  }
}

async function repoInPlaceOf(repoPath: string, entry: string, commit = true): Promise<void> {
  await drop(repoPath, entry);
  await initIn(repoPath, entry, commit);
}

/** A committed folder taken out of the index, made a repository and staged as one (mode 160000). */
async function stageAsRepository(repoPath: string, folder: string): Promise<void> {
  await git(repoPath, ['rm', '-r', '-q', '--cached', folder]);
  await initIn(repoPath, folder);
  await git(repoPath, ['add', folder]);
}

/** Everything in the worktree outside its own `.git`, so that two snapshots are equal only when nothing changed. */
async function snapshot(root: string, base = ''): Promise<readonly string[]> {
  const entries: string[] = [];
  for (const name of (await fs.readdir(path.join(root, base))).sort()) {
    const relative = base === '' ? name : `${base}/${name}`;
    if (relative === '.git') continue;
    const full = path.join(root, relative);
    const stat = await fs.lstat(full);
    if (stat.isDirectory()) {
      entries.push(`dir ${relative}`, ...(await snapshot(root, relative)));
    } else if (stat.isSymbolicLink()) {
      entries.push(`link ${relative} ${await fs.readlink(full)}`);
    } else if (stat.isFile()) {
      entries.push(`file ${relative} ${(await fs.readFile(full)).toString('base64')}`);
    } else {
      entries.push(`other ${relative}`);
    }
  }
  return entries;
}

async function expectRefusedUnchanged(repoPath: string): Promise<void> {
  const before = await snapshot(repoPath);
  const indexBefore = await git(repoPath, ['ls-files', '-s', '-v']);
  const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
  expect(await adapter.resetWorktreeToHead({ worktreePath: repoPath })).toEqual({
    outcome: 'refused',
    reason: 'untracked-obstructs',
  });
  expect(await snapshot(repoPath)).toEqual(before);
  expect(await git(repoPath, ['ls-files', '-s', '-v'])).toBe(indexBefore);
  expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe('second edit\n');
}

async function expectReset(repoPath: string): Promise<void> {
  const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
  expect((await adapter.resetWorktreeToHead({ worktreePath: repoPath })).outcome).toBe('reset');
  expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe('other.txt\n');
}

type Shape = readonly [string, (repoPath: string) => Promise<unknown>];

/** Whether the disk that holds the temporary repositories takes two spellings of one name as the same file. */
async function diskIgnoresCase(): Promise<boolean> {
  const directory = await makeTempDir('fleet-case-');
  await fs.writeFile(path.join(directory, 'case'), '', 'utf8');
  return fs.access(path.join(directory, 'CASE')).then(
    () => true,
    () => false,
  );
}

const IGNORES_CASE = await diskIgnoresCase();

describe('WorkspaceAdapter reset with covered committed paths', () => {
  it.each<Shape>([
    ['a repository with a commit', (repo) => repoInPlaceOf(repo, 'a.txt')],
    ['a repository without a commit', (repo) => repoInPlaceOf(repo, 'a.txt', false)],
    [
      'a linked worktree with a new file',
      async (repo) => {
        await drop(repo, 'a.txt');
        await git(repo, ['worktree', 'add', '-q', '-b', 'side', 'a.txt']);
        await put(repo, 'a.txt/new', 'new\n');
      },
    ],
    ['only .git content', (repo) => gitContentIn(repo, 'a.txt')],
    ['a FIFO', (repo) => fifoIn(repo, 'a.txt')],
    ['nothing', (repo) => emptyFolder(repo, 'a.txt')],
    [
      'staged files',
      async (repo) => {
        await drop(repo, 'a.txt');
        await put(repo, 'a.txt/staged', 'staged\n');
        await git(repo, ['add', '-A']);
      },
    ],
    ['a FIFO, at a committed link', (repo) => fifoIn(repo, 'lnk')],
  ])('refuses a reset where a folder stands in place of a committed file: %s', { timeout: 20000 }, async (_name, arrange) => {
    const repoPath = await createCoverRepo();
    await arrange(repoPath);
    await expectRefusedUnchanged(repoPath);
  });

  it.each<Shape>([
    [
      'staged as a repository',
      async (repo) => {
        await repoInPlaceOf(repo, 'a.txt');
        await git(repo, ['add', 'a.txt']);
      },
    ],
    [
      'assume-unchanged',
      async (repo) => {
        await git(repo, ['update-index', '--assume-unchanged', 'a.txt']);
        await repoInPlaceOf(repo, 'a.txt');
      },
    ],
    [
      'skip-worktree',
      async (repo) => {
        await git(repo, ['update-index', '--skip-worktree', 'a.txt']);
        await repoInPlaceOf(repo, 'a.txt');
      },
    ],
  ])(
    'refuses it for a path that is staged as a repository, assume-unchanged or skip-worktree: %s',
    { timeout: 20000 },
    async (_name, arrange) => {
      const repoPath = await createCoverRepo();
      await arrange(repoPath);
      await expectRefusedUnchanged(repoPath);
    },
  );

  it.each<Shape>([
    [
      'git rm --cached, then a FIFO',
      async (repo) => {
        await git(repo, ['rm', '-q', '--cached', 'a.txt']);
        await fifoIn(repo, 'a.txt');
      },
    ],
    [
      'git rm, then a folder with staged files',
      async (repo) => {
        await git(repo, ['rm', '-q', 'a.txt']);
        await put(repo, 'a.txt/staged', 'staged\n');
        await git(repo, ['add', 'a.txt']);
      },
    ],
    [
      'git rm, then only .git content',
      async (repo) => {
        await git(repo, ['rm', '-q', 'a.txt']);
        await gitContentIn(repo, 'a.txt');
      },
    ],
  ])('refuses it for a committed path that is no longer in the index: %s', { timeout: 20000 }, async (_name, arrange) => {
    const repoPath = await createCoverRepo();
    await arrange(repoPath);
    await expectRefusedUnchanged(repoPath);
  });

  it.each<Shape>([
    [
      'a staged file',
      async (repo) => {
        await drop(repo, 'dir');
        await put(repo, 'dir', 'now a file\n');
        await git(repo, ['add', '-A']);
      },
    ],
    [
      'a staged link, two levels down',
      async (repo) => {
        await drop(repo, 'p/q');
        await fs.symlink('../dir', path.join(repo, 'p/q'));
        await git(repo, ['add', '-A']);
      },
    ],
    [
      'a file that is not staged',
      async (repo) => {
        await drop(repo, 'dir');
        await put(repo, 'dir', 'now a file\n');
      },
    ],
    [
      'a link to a folder with all the same names, not staged',
      async (repo) => {
        const elsewhere = await makeTempDir('fleet-same-names-');
        await put(elsewhere, 'x', 'x\n');
        await put(elsewhere, 'y', 'y\n');
        await drop(repo, 'dir');
        await fs.symlink(elsewhere, path.join(repo, 'dir'));
      },
    ],
    [
      'a staged link to a folder with all the same names',
      async (repo) => {
        const elsewhere = await makeTempDir('fleet-same-names-');
        await put(elsewhere, 'x', 'x\n');
        await put(elsewhere, 'y', 'y\n');
        await drop(repo, 'dir');
        await fs.symlink(elsewhere, path.join(repo, 'dir'));
        await git(repo, ['add', '-A']);
      },
    ],
  ])('refuses a reset where a committed folder is now a file or a link: %s', { timeout: 20000 }, async (_name, arrange) => {
    const repoPath = await createCoverRepo();
    await arrange(repoPath);
    await expectRefusedUnchanged(repoPath);
  });

  it.each<readonly [string, string, (repoPath: string) => Promise<unknown>]>([
    ['the index still holds its files', 'dir/x', (repo) => initIn(repo, 'dir', false)],
    ['it is staged as a repository', 'dir/x', (repo) => stageAsRepository(repo, 'dir')],
    ['it is two levels above the file', 'p/q/r', (repo) => stageAsRepository(repo, 'p')],
    ['it is between two committed folders', 'p/q/r', (repo) => stageAsRepository(repo, 'p/q')],
    [
      'its .git is a file',
      'dir/x',
      async (repo) => {
        const gitDir = path.join(await makeTempDir('fleet-gitdir-'), 'git');
        await git(path.join(repo, 'dir'), ['init', '--separate-git-dir', gitDir]);
      },
    ],
    [
      'it was staged as a repository and has no .git any more',
      'dir/x',
      async (repo) => {
        await stageAsRepository(repo, 'dir');
        await drop(repo, 'dir/.git');
      },
    ],
  ])(
    'refuses a reset where a committed folder is a repository or one entry in the index: %s',
    { timeout: 20000 },
    async (_name, file, arrange) => {
      const repoPath = await createCoverRepo();
      await arrange(repoPath);
      await put(repoPath, file, 'uncommitted edit\n');
      await expectRefusedUnchanged(repoPath);
    },
  );

  it.skipIf(!IGNORES_CASE).each<Shape>([
    ['the file in the index', (repo) => fifoIn(repo, 'nw/f')],
    [
      'the file removed from the index',
      async (repo) => {
        await git(repo, ['rm', '-q', 'nw/F']);
        await fifoIn(repo, 'nw/f');
      },
    ],
  ])('refuses a reset where a folder differs from a committed file only in case: %s', { timeout: 20000 }, async (_name, arrange) => {
    const repoPath = await createCoverRepo();
    await arrange(repoPath);
    await expectRefusedUnchanged(repoPath);
  });

  it.each([
    ['at the top', 'free'],
    ['in a committed folder', 'dir/free'],
    ['in a new folder', 'new/free'],
  ])('resets beside a repository at a path without committed files: %s', { timeout: 20000 }, async (_name, folder) => {
    const repoPath = await createCoverRepo();
    await initIn(repoPath, folder);
    const commit = await git(path.join(repoPath, folder), ['rev-parse', 'HEAD']);
    await expectReset(repoPath);
    expect(await git(path.join(repoPath, folder), ['rev-parse', 'HEAD'])).toBe(commit);
    expect(await fs.readFile(path.join(repoPath, folder, 'inner'), 'utf8')).toBe('inner\n');
  });

  it.each<Shape>([
    ['not checked out', (repo) => git(repo, ['submodule', 'deinit', '-q', '-f', 'sm'])],
    [
      'with its own commit',
      async (repo) => {
        await put(repo, 'sm/own', 'own\n');
        await git(path.join(repo, 'sm'), ['add', '-A']);
        await git(path.join(repo, 'sm'), ['commit', '-m', 'own']);
      },
    ],
    ['with new files', (repo) => put(repo, 'sm/new', 'new\n')],
  ])('resets a worktree with submodules: %s', { timeout: 20000 }, async (_name, arrange) => {
    const source = await createGitRepo();
    const repoPath = await createCoverRepo();
    await git(repoPath, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sm']);
    await git(repoPath, ['commit', '-m', 'submodule', '--', '.gitmodules', 'sm']);
    await arrange(repoPath);
    const before = await snapshot(path.join(repoPath, 'sm'));
    await expectReset(repoPath);
    expect(await snapshot(path.join(repoPath, 'sm'))).toEqual(before);
  });

  it.each(['the clone', 'the user'])(
    'leaves a submodule as it is when the configuration of %s turns recursion on',
    { timeout: 20000 },
    async (where) => {
      const source = await createGitRepo();
      const repoPath = await createCoverRepo();
      await git(repoPath, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sm']);
      await git(repoPath, ['commit', '-m', 'submodule', '--', '.gitmodules', 'sm']);
      const submodule = path.join(repoPath, 'sm');
      await put(submodule, 'own', 'own\n');
      await git(submodule, ['add', 'own']);
      await git(submodule, ['commit', '-m', 'own']);
      await put(submodule, 'README.md', 'edit in the submodule\n');
      await put(repoPath, 'a.txt', 'edit\n');
      const commit = await git(submodule, ['rev-parse', 'HEAD']);
      const before = await snapshot(submodule);

      // The user's configuration is found through HOME, which the executor hands to git.
      const home = await makeTempDir('fleet-home-');
      await put(home, '.gitconfig', where === 'the user' ? '[submodule]\n\trecurse = true\n' : '');
      if (where === 'the clone') await git(repoPath, ['config', 'submodule.recurse', 'true']);
      const originalHome = process.env['HOME'];
      process.env['HOME'] = home;
      try {
        await expectReset(repoPath);
      } finally {
        process.env['HOME'] = originalHome;
      }
      expect(await fs.readFile(path.join(repoPath, 'a.txt'), 'utf8')).toBe('a.txt\n');
      expect(await git(submodule, ['rev-parse', 'HEAD'])).toBe(commit);
      expect(await snapshot(submodule)).toEqual(before);
    },
  );

  it('keeps the files of a newly staged submodule when recursion is configured', { timeout: 20000 }, async () => {
    const source = await createGitRepo();
    const repoPath = await createCoverRepo();
    await git(repoPath, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sm']);
    await git(repoPath, ['config', 'submodule.recurse', 'true']);
    const submodule = path.join(repoPath, 'sm');
    await put(submodule, 'README.md', 'edit in the submodule\n');
    const commit = await git(submodule, ['rev-parse', 'HEAD']);
    const before = await snapshot(submodule);

    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    // The reset runs, and the submodule's folder is then an untracked path the listing did not have.
    expect(await adapter.resetWorktreeToHead({ worktreePath: repoPath })).toEqual({
      outcome: 'error',
      reason: 'Untracked paths changed while resetting',
    });
    expect(await git(submodule, ['rev-parse', 'HEAD'])).toBe(commit);
    expect(await snapshot(submodule)).toEqual(before);
  });

  it('asks about the committed paths as the last commands before the reset', { timeout: 20000 }, async () => {
    const repoPath = await createCoverRepo();
    const recording = new RecordingExecutor(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: recording });
    expect((await adapter.resetWorktreeToHead({ worktreePath: repoPath })).outcome).toBe('reset');
    const reset = recording.commands.findIndex((argv) => argv.includes('reset') && argv.includes('--hard'));
    const [tree, index, probe] = recording.commands.slice(reset - 3, reset);
    expect(tree).toEqual(expect.arrayContaining(['ls-tree', '-t', 'HEAD']));
    expect(index).toEqual(expect.arrayContaining(['ls-files', '--cached']));
    expect(probe).toContain('fleet-covered');
  });

  it('answers unknown and does not reset when xargs fails', { timeout: 20000 }, async () => {
    const repoPath = await createCoverRepo();
    const bin = await makeTempDir('fleet-bin-');
    const marker = path.join(bin, 'ran');
    await fs.writeFile(path.join(bin, 'xargs'), `#!/bin/sh\n: > '${marker}'\nexit 1\n`, { mode: 0o755 });
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:${originalPath ?? ''}`;
    try {
      expect(await readCommittedPathCover(new LocalExecutor(), repoPath)).toBe('unknown');
      const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
      expect(await adapter.resetWorktreeToHead({ worktreePath: repoPath })).toEqual({
        outcome: 'refused',
        reason: 'git-refused',
      });
    } finally {
      process.env['PATH'] = originalPath;
    }
    expect(await fs.readFile(marker, 'utf8')).toBe('');
    expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe('second edit\n');
  });

  it('resets edits, deleted files and a file replaced by a link to a folder', { timeout: 20000 }, async () => {
    const repoPath = await createCoverRepo();
    await put(repoPath, 'a.txt', 'edit\n');
    await drop(repoPath, 'p/q');
    await drop(repoPath, 'dir/y');
    await drop(repoPath, 'nw/G');
    await fs.symlink('../dir', path.join(repoPath, 'nw/G'));
    await expectReset(repoPath);
    expect(await git(repoPath, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
  });

  const unanswered: CommandRunResult = { exitCode: 128, signal: null, stdout: '', stderr: 'fail' };

  it.each<readonly [string, (argv: readonly string[]) => boolean, CommandRunResult]>([
    ['the committed paths', (argv) => argv.includes('ls-tree') && argv.includes('-t'), unanswered],
    ['the index paths', (argv) => argv.includes('ls-files') && argv.includes('--cached') && !argv.includes('color.ui=false'), unanswered],
    ['the probe', (argv) => argv.includes('fleet-covered'), unanswered],
    ['a probe without an exit code', (argv) => argv.includes('fleet-covered'), { ...unanswered, exitCode: null }],
    ['a probe with an error', (argv) => argv.includes('fleet-covered'), { ...unanswered, exitCode: 0, error: 'timed out' }],
  ])(
    'answers git-refused and does not reset when the paths cannot be read: %s',
    { timeout: 20000 },
    async (_name, isTheQuestion, answer) => {
      const repoPath = await createCoverRepo();
      let asked = 0;
      const recording = new RecordingExecutor({
        run: async (argv, options) => {
          if (!isTheQuestion(argv)) return new LocalExecutor().run(argv, options);
          asked += 1;
          return answer;
        },
      });
      const adapter = new WorkspaceAdapter({ executor: recording });
      expect(await adapter.resetWorktreeToHead({ worktreePath: repoPath })).toEqual({ outcome: 'refused', reason: 'git-refused' });
      expect(asked).toBe(1);
      expect(recording.commands.some((argv) => argv.includes('reset'))).toBe(false);
      expect(await fs.readFile(path.join(repoPath, 'other.txt'), 'utf8')).toBe('second edit\n');
    },
  );
});
