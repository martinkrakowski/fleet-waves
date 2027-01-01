// WorkspaceAdapter.bundleWorktreeHead against real git: the run branch's tip is
// saved as a verified bundle that lists exactly the head, a repeat reuses it, a
// moved branch is refused, and a dry request writes nothing.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

const execFileAsync = promisify(execFile);
const HOST = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: 'ex', model: 'm', variant: null };
const RUN = 'run-01TEST';
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function repo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-bundle-'));
  dirs.push(root);
  const clone = path.join(root, 'clone');
  await fs.mkdir(clone);
  const git = async (args: string[]) =>
    (
      await execFileAsync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      })
    ).stdout.trim();
  await git(['init', '-q', '-b', 'main']);
  await fs.writeFile(path.join(clone, 'a.txt'), 'a\n');
  await git(['add', '.']);
  await git(['commit', '-qm', 'base']);
  await git(['checkout', '-q', '-b', `fleet/${RUN}`]);
  await fs.writeFile(path.join(clone, 'b.txt'), 'b\n');
  await git(['add', '.']);
  await git(['commit', '-qm', 'work']);
  const head = await git(['rev-parse', 'HEAD']);
  const bundleDir = path.join(root, 'worktree-bundles');
  const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) });
  const worktreeRoot = path.join(root, 'worktrees');
  await fs.mkdir(worktreeRoot);
  const bundleAt = (dir: string, write = true, h = head) =>
    adapter.bundleWorktreeHead({
      repositoryRoot: clone, runId: RUN, head: h, bundleDir: dir, write, protectedRoots: [clone, worktreeRoot, root + '/pool'], recordedHost: HOST,
    });
  const bundle = (write: boolean, h = head) => bundleAt(bundleDir, write, h);
  return { root, clone, git, head, bundleDir, bundle, bundleAt, worktreeRoot };
}

describe('bundleWorktreeHead against real git', () => {
  it('writes a verified bundle listing exactly the head, and reuses it on a repeat', async () => {
    const r = await repo();
    const expected = path.join(r.bundleDir, `${RUN}.${r.head.slice(0, 12)}.bundle`);
    expect(await r.bundle(true)).toEqual({ outcome: 'bundled', path: expected });
    expect(await r.git(['bundle', 'list-heads', expected])).toContain(`${r.head} refs/heads/fleet/${RUN}`);
    expect(await r.bundle(true)).toEqual({ outcome: 'bundled', path: expected });
    expect((await fs.readdir(r.bundleDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a request that only checks writes nothing', async () => {
    const r = await repo();
    expect((await r.bundle(false)).outcome).toBe('bundled');
    await expect(fs.stat(r.bundleDir)).rejects.toThrow();
  });

  it('refuses a head that is not the branch tip, and an unsafe request', async () => {
    const r = await repo();
    expect(await r.bundle(true, 'b'.repeat(40))).toEqual({ outcome: 'refused', reason: 'head-mismatch' });
    expect(await r.bundleAt(path.join(r.clone, 'inside'))).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('refuses the pool root and anything inside it, through a symlink alias too', async () => {
    const r = await repo();
    const pool = path.join(r.root, 'pool');
    const unsafe = { outcome: 'refused', reason: 'bundle-dir-unsafe' };
    expect(await r.bundleAt(pool, false)).toEqual(unsafe);
    expect(await r.bundleAt(path.join(pool, 'bundles'))).toEqual(unsafe);
    await fs.mkdir(pool);
    const alias = path.join(r.root, 'pool-alias');
    await fs.symlink(pool, alias);
    expect(await r.bundleAt(path.join(alias, 'bundles'))).toEqual(unsafe);
    await expect(fs.stat(path.join(pool, 'bundles'))).rejects.toThrow();
  });

  it('answers unknown, writes nothing and never bundles when the directory cannot be made', async () => {
    const r = await repo();
    const blocker = path.join(r.root, 'blocker');
    await fs.writeFile(blocker, 'a file, not a directory');
    const result = await r.bundleAt(path.join(blocker, 'bundles'));
    expect(result).toEqual({ outcome: 'unknown', reason: 'dir-not-made' });
    expect(await fs.readFile(blocker, 'utf8')).toBe('a file, not a directory');
  });

  it('refuses a directory that equals, lies inside or contains the clone, a worktree root or a registered worktree, also through a symlink alias', async () => {
    const r = await repo();
    const unsafe = { outcome: 'refused', reason: 'bundle-dir-unsafe' };
    const link = path.join(r.root, 'alias');
    await fs.symlink(r.worktreeRoot, link);
    expect(await r.bundleAt(link)).toEqual(unsafe);
    expect(await r.bundleAt(path.join(link, 'deeper', 'still'))).toEqual(unsafe);
    expect(await r.bundleAt(r.worktreeRoot, false)).toEqual(unsafe);
    const cloneLink = path.join(r.root, 'clone-alias');
    await fs.symlink(r.clone, cloneLink);
    expect(await r.bundleAt(path.join(cloneLink, 'x'), false)).toEqual(unsafe);
    expect(await r.bundleAt(r.root, false)).toEqual(unsafe);
    const linked = path.join(r.root, 'registered');
    await r.git(['worktree', 'add', '-q', '-b', 'other', linked]);
    const registeredAlias = path.join(r.root, 'registered-alias');
    await fs.symlink(linked, registeredAlias);
    expect(await r.bundleAt(path.join(registeredAlias, 'b'))).toEqual(unsafe);
    await expect(fs.stat(path.join(r.worktreeRoot, 'deeper'))).rejects.toThrow();
    // A directory beside, not inside, all of them is accepted, and made on demand.
    expect((await r.bundleAt(path.join(r.root, 'elsewhere', 'bundles'))).outcome).toBe('bundled');
  });

  it('answers unknown, never bundled, when an existing file at the final name does not verify', async () => {
    const r = await repo();
    await fs.mkdir(r.bundleDir, { recursive: true });
    await fs.writeFile(path.join(r.bundleDir, `${RUN}.${r.head.slice(0, 12)}.bundle`), 'not a bundle');
    expect((await r.bundle(true)).outcome).toBe('unknown');
  });

  describe('with a default branch', () => {
    /** The repo above with its first commit published as origin/main, and an `origin` a stranger can clone. */
    async function published() {
      const r = await repo();
      const base = await r.git(['rev-parse', `${r.head}~1`]);
      await r.git(['update-ref', 'refs/remotes/origin/main', base]);
      const origin = path.join(r.root, 'origin.git');
      await r.git(['init', '-q', '--bare', origin]);
      await r.git(['-C', origin, 'config', 'receive.autogc', 'false']);
      await r.git(['push', '-q', origin, `${base}:refs/heads/main`]);
      return { ...r, base, origin };
    }
    const bundlePath = (r: { bundleDir: string; head: string }) => path.join(r.bundleDir, `${RUN}.${r.head.slice(0, 12)}.bundle`);

    it('saves only the branch\'s own commits, and a fresh clone of the default branch restores them exactly', async () => {
      const r = await published();
      expect(await r.bundle(true)).toEqual({ outcome: 'bundled', path: bundlePath(r) });
      expect(await r.git(['bundle', 'verify', bundlePath(r)])).toContain(r.base);

      const fresh = path.join(r.root, 'fresh');
      await r.git(['clone', '-q', '-b', 'main', r.origin, fresh]);
      const inFresh = (args: string[]) => r.git(['-C', fresh, ...args]);
      await expect(inFresh(['cat-file', '-e', r.head])).rejects.toThrow();
      await inFresh(['fetch', '-q', bundlePath(r), `refs/heads/fleet/${RUN}:refs/heads/restored`]);
      expect(await inFresh(['rev-parse', 'restored'])).toBe(r.head);
      expect(await inFresh(['log', '-1', '--format=%s', 'restored'])).toBe('work');
      expect(await inFresh(['show', 'restored:b.txt'])).toBe('b');
      await inFresh(['fsck', '--strict']);
    });

    it('restores a branch that merged the default branch, and leaves the published commits out', async () => {
      const r = await published();
      await r.git(['checkout', '-q', '-b', 'main-line', r.base]);
      await fs.writeFile(path.join(r.clone, 'published.txt'), 'published only\n');
      await r.git(['add', '.']);
      await r.git(['commit', '-qm', 'published']);
      const tip = await r.git(['rev-parse', 'HEAD']);
      await r.git(['update-ref', 'refs/remotes/origin/main', tip]);
      await r.git(['push', '-q', r.origin, `${tip}:refs/heads/main`]);
      await r.git(['checkout', '-q', `fleet/${RUN}`]);
      await r.git(['merge', '-q', '--no-edit', tip]);
      const merged = await r.git(['rev-parse', 'HEAD']);
      const saved = await r.bundle(true, merged);
      expect(saved.outcome).toBe('bundled');
      const file = (saved as { path: string }).path;
      expect(await r.git(['bundle', 'verify', file])).toContain(tip);
      const fresh = path.join(r.root, 'fresh');
      await r.git(['clone', '-q', '-b', 'main', r.origin, fresh]);
      await r.git(['-C', fresh, 'fetch', '-q', file, `refs/heads/fleet/${RUN}:refs/heads/restored`]);
      expect(await r.git(['-C', fresh, 'rev-parse', 'restored^{tree}'])).toBe(await r.git(['rev-parse', `${merged}^{tree}`]));
    });

    it('answers nothing-to-save and leaves no file for a branch with no commit of its own', async () => {
      const r = await published();
      await r.git(['update-ref', 'refs/remotes/origin/main', r.head]);
      expect(await r.bundle(true)).toEqual({ outcome: 'unknown', reason: 'nothing-to-save' });
      expect(await fs.readdir(r.bundleDir)).toEqual([]);
    });

    it('keeps and accepts a full bundle an earlier build wrote', async () => {
      const r = await published();
      await fs.mkdir(r.bundleDir);
      await r.git(['bundle', 'create', '-q', bundlePath(r), `refs/heads/fleet/${RUN}`]);
      const before = await fs.readFile(bundlePath(r));
      expect((await r.bundle(true)).outcome).toBe('bundled');
      expect((await fs.readFile(bundlePath(r))).equals(before)).toBe(true);
    });
  });

  it('judges the bundle directory in the same number of host calls however many worktrees are registered', async () => {
    const r = await repo();
    const local = new LocalExecutor();
    const count = async () => {
      let calls = 0;
      const executor = { run: (...args: Parameters<LocalExecutor['run']>) => { calls += 1; return local.run(...args); } };
      const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
      const result = await adapter.bundleWorktreeHead({
        repositoryRoot: r.clone, runId: RUN, head: r.head, bundleDir: r.bundleDir, write: false, protectedRoots: [r.clone], recordedHost: HOST,
      });
      expect(result.outcome).toBe('bundled');
      return calls;
    };
    const few = await count();
    for (let n = 0; n < 6; n += 1) {
      await r.git(['worktree', 'add', '-q', '--detach', path.join(r.worktreeRoot, `wt-${String(n)}`)]);
    }
    // One of them is gone from disk: it still occupies its line and shifts no other answer.
    await fs.rm(path.join(r.worktreeRoot, 'wt-0'), { recursive: true });
    expect(await count()).toBe(few);
    expect(await r.bundleAt(path.join(r.worktreeRoot, 'wt-5', 'b'), false)).toEqual({ outcome: 'refused', reason: 'bundle-dir-unsafe' });
    expect(await r.bundleAt(path.join(r.worktreeRoot, 'wt-0', 'b'), false)).toEqual({ outcome: 'refused', reason: 'bundle-dir-unsafe' });
  });
});
