/**
 * GCPARK1d: WorkspaceAdapter.verifySavedPatchExact against real git. True only
 * when the saved patch equals, byte for byte, the diff the worktree would be
 * saved as now; the saved patch is never written, moved or removed.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { physicalPathArgv } from '../ResolvePhysicalPath.helper.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

// Real git in new repositories: up to 5.4 s when the disk is busy, over the default limit of 5 s.
vi.setConfig({ testTimeout: 30_000 });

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
  const { stdout } = await execFileAsync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t.invalid', ...args], { cwd });
  return stdout;
}

class Recording implements CommandExecutorPort {
  readonly commands: string[][] = [];
  constructor(private readonly inner: CommandExecutorPort) {}
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.commands.push([...argv]);
    return this.inner.run(argv, options);
  }
}

async function dirtyRepo(): Promise<{ repo: string; patch: string; patchesDir: string; adapter: WorkspaceAdapter; rec: Recording }> {
  const repo = await temp('fleet-exact-repo-');
  await git(repo, ['init', '-q']);
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-q', '-m', 'init']);
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
  const patchesDir = await temp('fleet-exact-patches-');
  const patch = path.join(patchesDir, 'saved.park.patch');
  const rec = new Recording(new LocalExecutor());
  const adapter = new WorkspaceAdapter({ executor: rec });
  expect((await adapter.preserveWorktreeEdits({ worktreePath: repo, patchPath: patch })).outcome).toBe('preserved');
  return { repo, patch, patchesDir, adapter, rec };
}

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

describe('WorkspaceAdapter.verifySavedPatchExact', () => {
  it('compares a saved binary patch byte for byte without adding objects to the clone', async () => {
    const repo = await temp('fleet-exact-binary-repo-');
    await git(repo, ['init', '-q']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    const content = Buffer.from([0, 255, 10, 0, 128]);
    await fs.writeFile(path.join(repo, 'blob.bin'), content);
    const objectsBefore = await objectFiles(repo);
    const patchesDir = await temp('fleet-exact-binary-patches-');
    const patch = path.join(patchesDir, 'saved.park.patch');
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    expect((await adapter.preserveWorktreeEdits({ worktreePath: repo, patchPath: patch })).outcome).toBe('preserved');
    const before = await fs.readFile(patch);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect((await fs.readFile(patch)).equals(before)).toBe(true);
    expect(await objectFiles(repo)).toEqual(objectsBefore);
    expect((await fs.readdir(patchesDir)).sort()).toEqual(['saved.park.patch']);
  });

  it('is true when the saved patch equals the current diff, and leaves the patch and its folder unchanged', async () => {
    const { repo, patch, patchesDir, adapter } = await dirtyRepo();
    const before = await fs.readFile(patch);
    const listing = (await fs.readdir(patchesDir)).sort();
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect((await fs.readFile(patch)).equals(before)).toBe(true);
    expect((await fs.readdir(patchesDir)).sort()).toEqual(listing);
  });

  it('is false after an edit made following the save, even though the old patch still reverse-applies', async () => {
    const { repo, patch, adapter } = await dirtyRepo();
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
    await fs.writeFile(path.join(repo, 'b.txt'), 'new\n');
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
  });

  it('is false when one byte of the saved patch differs, and false when the worktree is clean', async () => {
    const { repo, patch, adapter } = await dirtyRepo();
    const bytes = await fs.readFile(patch);
    await fs.writeFile(patch, Buffer.concat([bytes, Buffer.from('\n')]));
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
    await fs.writeFile(patch, bytes);
    await git(repo, ['checkout', '--', 'a.txt']);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
  });

  it('is false for a symlinked patch, a patch inside the worktree and a missing patch, with no diff generated', async () => {
    const { repo, patch, patchesDir, adapter, rec } = await dirtyRepo();
    const link = path.join(patchesDir, 'link.park.patch');
    await fs.symlink(patch, link);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: link })).toBe(false);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: path.join(repo, 'in.park.patch') })).toBe(false);
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: path.join(patchesDir, 'none.park.patch') })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('read-tree'))).toBe(false);
  });

  it('removes its own temporary files and never writes to the saved patch', async () => {
    const { repo, patch, patchesDir, adapter, rec } = await dirtyRepo();
    rec.commands.length = 0;
    await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch });
    expect((await fs.readdir(patchesDir)).sort()).toEqual(['saved.park.patch']);
    for (const argv of rec.commands) {
      expect(argv.includes('mv') || argv.some((a) => a.startsWith('--output=' + patch))).toBe(false);
      if (argv[0] === 'rm') {
        expect(argv).not.toContain(patch);
      }
    }
  });

  it('is false for a clone whose configuration carries an untrusted key, and generates no diff', async () => {
    const { repo, patch, adapter, rec } = await dirtyRepo();
    await git(repo, ['config', 'http.proxy', 'x']);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('read-tree'))).toBe(false);
  });

  it('is false when cmp reports an error exit, and still removes its temporary diff', async () => {
    const { repo, patch, patchesDir } = await dirtyRepo();
    const failingCmp = new WorkspaceAdapter({
      executor: {
        run: (argv, options) =>
          argv[0] === 'cmp'
            ? Promise.resolve({ exitCode: 2, signal: null, stdout: '', stderr: '' })
            : new LocalExecutor().run(argv, options),
      },
    });
    expect(await failingCmp.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect((await fs.readdir(patchesDir)).sort()).toEqual(['saved.park.patch']);
    const throwingCmp = new WorkspaceAdapter({
      executor: {
        run: (argv, options) => (argv[0] === 'cmp' ? Promise.reject(new Error('boom')) : new LocalExecutor().run(argv, options)),
      },
    });
    expect(await throwingCmp.verifySavedPatchExact({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect((await fs.readdir(patchesDir)).sort()).toEqual(['saved.park.patch']);
  });
});

describe('WorkspaceAdapter.verifySavedPatch', () => {
  const FILE_CHECK = '[ -f "$1" ] && [ ! -L "$1" ]';

  it('is true for a regular saved patch outside the worktree', async () => {
    const { repo, patch, adapter, rec } = await dirtyRepo();
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect(rec.commands.some((argv) => argv[2] === FILE_CHECK && argv[4] === patch)).toBe(true);
    expect(rec.commands.some((argv) => argv.join(' ') === physicalPathArgv(path.dirname(patch)).join(' '))).toBe(true);
    expect(
      rec.commands.some((argv) => argv.includes('apply') && argv.includes('--check') && argv.includes('-R') && argv.includes(patch)),
    ).toBe(true);
  });

  it('is false for a symlinked patch file', async () => {
    const { repo, patch, patchesDir, adapter, rec } = await dirtyRepo();
    const link = path.join(patchesDir, 'link.park.patch');
    await fs.symlink(patch, link);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: link })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('apply'))).toBe(false);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect(
      rec.commands.some((argv) => argv.includes('apply') && argv.includes('--check') && argv.includes('-R')),
    ).toBe(true);
  });

  it('is false when the patch folder resolves into the worktree', async () => {
    const { repo, patch, patchesDir, adapter, rec } = await dirtyRepo();
    const bytes = await fs.readFile(patch);
    const inside = path.join(repo, 'saved');
    await fs.mkdir(inside);
    await fs.writeFile(path.join(inside, 'saved.park.patch'), bytes);
    const alias = path.join(patchesDir, 'alias');
    await fs.symlink(inside, alias);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: path.join(alias, 'saved.park.patch') })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('apply'))).toBe(false);
    await fs.writeFile(path.join(repo, 'root.park.patch'), bytes);
    const rootAlias = path.join(patchesDir, 'root-alias');
    await fs.symlink(repo, rootAlias);
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: path.join(rootAlias, 'root.park.patch') })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('apply'))).toBe(false);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(true);
    expect(rec.commands.some((argv) => argv.includes('apply') && argv.includes('--check'))).toBe(true);
  });

  it('is false when the worktree path ends with a space and the patch folder resolves into it', async () => {
    const parent = await temp('fleet-exact-space-');
    const repo = path.join(parent, 'work ');
    await fs.mkdir(repo);
    dirs.add(repo);
    await git(repo, ['init', '-q']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
    const patchesDir = await temp('fleet-exact-space-patches-');
    const rec = new Recording(new LocalExecutor());
    const adapter = new WorkspaceAdapter({ executor: rec });
    const saved = path.join(patchesDir, 'saved.park.patch');
    expect((await adapter.preserveWorktreeEdits({ worktreePath: repo, patchPath: saved })).outcome).toBe('preserved');
    const inside = path.join(repo, 'sub');
    await fs.mkdir(inside);
    const patch = path.join(inside, 'saved.park.patch');
    await fs.writeFile(patch, await fs.readFile(saved));
    const alias = path.join(patchesDir, 'alias');
    await fs.symlink(inside, alias);
    rec.commands.length = 0;
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: path.join(alias, 'saved.park.patch') })).toBe(false);
    expect(rec.commands.some((argv) => argv.includes('apply'))).toBe(false);
  });

  it('is false when the patch file check throws', async () => {
    const { repo, patch } = await dirtyRepo();
    const commands: string[][] = [];
    const adapter = new WorkspaceAdapter({
      executor: {
        run: (argv, options) => {
          commands.push([...argv]);
          return argv[2] === FILE_CHECK
            ? Promise.reject(new Error('boom'))
            : new LocalExecutor().run(argv, options);
        },
      },
    });
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect(commands.some((argv) => argv.includes('apply'))).toBe(false);
    expect(commands.some((argv) => argv[2] === FILE_CHECK)).toBe(true);
  });

  it('is false when the physical path check throws', async () => {
    const { repo, patch } = await dirtyRepo();
    const commands: string[][] = [];
    const adapter = new WorkspaceAdapter({
      executor: {
        run: (argv, options) => {
          commands.push([...argv]);
          return argv.join(' ') === physicalPathArgv(path.dirname(patch)).join(' ')
            ? Promise.reject(new Error('boom'))
            : new LocalExecutor().run(argv, options);
        },
      },
    });
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect(commands.some((argv) => argv.includes('apply'))).toBe(false);
    expect(commands.some((argv) => argv.join(' ') === physicalPathArgv(path.dirname(patch)).join(' '))).toBe(true);
  });

  it('is false when a physical path answer is empty, relative, null, an object, or has extra lines', async () => {
    const { repo, patch } = await dirtyRepo();
    const asked = physicalPathArgv(path.dirname(patch)).join(' ');
    for (const stdout of ['', 'relative/path\n', 'null\n', '{"path":"/patch"}\n', '/patch\n/extra\n']) {
      const commands: string[][] = [];
      const adapter = new WorkspaceAdapter({
        executor: {
          run: (argv, options) => {
            commands.push([...argv]);
            return argv.join(' ') === asked
              ? Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' })
              : new LocalExecutor().run(argv, options);
          },
        },
      });
      expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(false);
      expect(commands.some((argv) => argv.includes('apply'))).toBe(false);
      expect(commands.some((argv) => argv.join(' ') === asked)).toBe(true);
    }
  });

  it('is false when the physical path command overruns the executor output bound', async () => {
    const { repo, patch } = await dirtyRepo();
    const asked = physicalPathArgv(path.dirname(patch)).join(' ');
    const calls: { argv: string[]; maxBufferBytes?: number }[] = [];
    const adapter = new WorkspaceAdapter({
      executor: {
        run: (argv, options) => {
          calls.push({ argv: [...argv], maxBufferBytes: options?.maxBufferBytes });
          return argv.join(' ') === asked
            ? Promise.resolve({
              exitCode: null,
              signal: null,
              stdout: '',
              stderr: '',
              error: 'output exceeded maxBufferBytes',
              errorCode: 'max-buffer' as const,
            })
            : new LocalExecutor().run(argv, options);
        },
      },
    });
    expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: patch })).toBe(false);
    expect(calls.some((call) => call.argv.includes('apply'))).toBe(false);
    expect(calls.filter((call) => call.argv.join(' ') === asked)).toHaveLength(1);
    expect(calls.find((call) => call.argv.join(' ') === asked)?.maxBufferBytes).toBeUndefined();
  });

  it('treats reserved names in the patch folder as ordinary path text', async () => {
    const { repo, patch, patchesDir } = await dirtyRepo();
    const bytes = await fs.readFile(patch);
    const adapter = new WorkspaceAdapter({ executor: new LocalExecutor() });
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const folder = path.join(patchesDir, reserved);
      await fs.mkdir(folder);
      const reservedPatch = path.join(folder, 'saved.park.patch');
      await fs.writeFile(reservedPatch, bytes);
      expect(await adapter.verifySavedPatch({ worktreePath: repo, patchPath: reservedPatch })).toBe(true);
    }
  });
});
