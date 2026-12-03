// ArchiveBundleAdapter against real git: the bundle holds the archive refs and
// only unpublished commits, verifies, publishes by rename, lists and deletes;
// a repo with nothing unpublished yields nothing-to-bundle; bad names are refused.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import { ArchiveBundleAdapter } from '../ArchiveBundleAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const execFileAsync = promisify(execFile);
const HOST = { kind: 'opencode' as const, remotePort: null, host: null, hostName: 'sol', agent: null, model: null, variant: null };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-bundle-'));
  dirs.push(root);
  const clone = path.join(root, 'clone');
  const dest = path.join(root, 'archive', 'proj');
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
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const adapter = new ArchiveBundleAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) });
  return { clone, dest, git, adapter };
}

describe('ArchiveBundleAdapter against real git', () => {
  it('bundles only the unpublished archive refs, verifies, publishes, lists and deletes', async () => {
    const s = await setup();
    await s.git(['checkout', '-q', '-b', 'work']);
    await fs.writeFile(path.join(s.clone, 'b.txt'), 'b\n');
    await s.git(['add', '.']);
    await s.git(['commit', '-qm', 'unpublished work']);
    const head = await s.git(['rev-parse', 'HEAD']);
    await s.git(['update-ref', 'refs/archive/run-1', head]);
    const base = { recordedHost: HOST, destinationDir: s.dest };
    expect(
      await s.adapter.writePartial({ ...base, repositoryRoot: s.clone, partialName: 'p-archive-2026-12-10.bundle.partial', defaultRef: 'origin/main' }),
    ).toEqual({ outcome: 'written' });
    expect(await s.adapter.verifyPartial({ ...base, repositoryRoot: s.clone, partialName: 'p-archive-2026-12-10.bundle.partial' })).toEqual({ outcome: 'verified' });
    // The bundle's content: the archive ref at the unpublished head, with main as its prerequisite.
    const heads = (await execFileAsync('git', ['bundle', 'list-heads', path.join(s.dest, 'p-archive-2026-12-10.bundle.partial')])).stdout;
    expect(heads).toContain(`${head} refs/archive/run-1`);
    expect(heads).not.toContain('refs/heads/main');
    expect(await s.adapter.publish({ ...base, partialName: 'p-archive-2026-12-10.bundle.partial', finalName: 'p-archive-2026-12-10.bundle' })).toEqual({ outcome: 'done' });
    expect(await s.adapter.listBundles(base)).toEqual({ outcome: 'listed', names: ['p-archive-2026-12-10.bundle'] });
    // A fresh clone restores the unpublished commit from the bundle alone.
    const restore = path.join(path.dirname(s.dest), 'restore');
    await execFileAsync('git', ['clone', '-q', s.clone, restore]);
    await execFileAsync('git', ['-C', restore, 'fetch', '-q', path.join(s.dest, 'p-archive-2026-12-10.bundle'), 'refs/archive/run-1:refs/restored/run-1']);
    expect((await execFileAsync('git', ['-C', restore, 'rev-parse', 'refs/restored/run-1'])).stdout.trim()).toBe(head);
    expect(await s.adapter.deleteBundle({ ...base, name: 'p-archive-2026-12-10.bundle' })).toEqual({ outcome: 'done' });
    expect(await s.adapter.listBundles(base)).toEqual({ outcome: 'listed', names: [] });
  });

  it('a local branch shadowing origin/main cannot hide unpublished work from the bundle (qualified default ref)', async () => {
    const s = await setup();
    await s.git(['checkout', '-q', '-b', 'work']);
    await fs.writeFile(path.join(s.clone, 'b.txt'), 'b\n');
    await s.git(['add', '.']);
    await s.git(['commit', '-qm', 'unpublished']);
    const head = await s.git(['rev-parse', 'HEAD']);
    await s.git(['update-ref', 'refs/archive/run-1', head]);
    await s.git(['update-ref', 'refs/heads/origin/main', head]); // shadows the unqualified name
    const base = { recordedHost: HOST, destinationDir: s.dest };
    const written = await s.adapter.writePartial({
      ...base, repositoryRoot: s.clone, partialName: 'x.bundle.partial', defaultRef: 'refs/remotes/origin/main',
    });
    expect(written).toEqual({ outcome: 'written' });
    const heads = (await execFileAsync('git', ['bundle', 'list-heads', path.join(s.dest, 'x.bundle.partial')])).stdout;
    expect(heads).toContain(`${head} refs/archive/run-1`);
  });

  it('a corrupt bundle does not verify', async () => {
    const s = await setup();
    await s.git(['checkout', '-q', '-b', 'work']);
    await fs.writeFile(path.join(s.clone, 'b.txt'), 'b\n');
    await s.git(['add', '.']);
    await s.git(['commit', '-qm', 'w']);
    await s.git(['update-ref', 'refs/archive/run-1', 'HEAD']);
    const base = { recordedHost: HOST, destinationDir: s.dest };
    await s.adapter.writePartial({ ...base, repositoryRoot: s.clone, partialName: 'x.bundle.partial', defaultRef: 'origin/main' });
    await fs.writeFile(path.join(s.dest, 'x.bundle.partial'), 'garbage');
    expect(await s.adapter.verifyPartial({ ...base, repositoryRoot: s.clone, partialName: 'x.bundle.partial' })).toEqual({ outcome: 'invalid' });
  });

  it('nothing unpublished: no archive refs, or every archived commit already on main', async () => {
    const s = await setup();
    const base = { recordedHost: HOST, destinationDir: s.dest, repositoryRoot: s.clone, defaultRef: 'origin/main' };
    expect(await s.adapter.writePartial({ ...base, partialName: 'x.bundle.partial' })).toEqual({ outcome: 'nothing-to-bundle' });
    await s.git(['update-ref', 'refs/archive/run-1', 'HEAD']); // already on origin/main
    expect(await s.adapter.writePartial({ ...base, partialName: 'x.bundle.partial' })).toEqual({ outcome: 'nothing-to-bundle' });
  });

  it('publish never replaces an existing final bundle and does not report done', async () => {
    const s = await setup();
    await fs.mkdir(s.dest, { recursive: true });
    await fs.writeFile(path.join(s.dest, 'p-archive-2026-12-10-a1.bundle'), 'older');
    await fs.writeFile(path.join(s.dest, 'p-archive-2026-12-10-a1.bundle.partial'), 'newer');
    const result = await s.adapter.publish({ recordedHost: HOST, destinationDir: s.dest, partialName: 'p-archive-2026-12-10-a1.bundle.partial', finalName: 'p-archive-2026-12-10-a1.bundle' });
    // Newer coreutils fail `mv -n` on an existing target; older ones exit 0 and the partial-still-there check catches it.
    expect(result).toMatchObject({ outcome: 'failed' });
    expect(await fs.readFile(path.join(s.dest, 'p-archive-2026-12-10-a1.bundle'), 'utf8')).toBe('older');
  });

  it('refuses file names and directories that could escape', async () => {
    const s = await setup();
    const base = { recordedHost: HOST, destinationDir: s.dest };
    expect(await s.adapter.deleteBundle({ ...base, name: '../x.bundle' })).toMatchObject({ outcome: 'failed' });
    expect(await s.adapter.deleteBundle({ ...base, name: 'x.txt' })).toMatchObject({ outcome: 'failed' });
    expect(await s.adapter.listBundles({ ...base, destinationDir: '/a/../b' })).toMatchObject({ outcome: 'unknown' });
    expect(await s.adapter.publish({ ...base, partialName: 'a b', finalName: 'x.bundle' })).toMatchObject({ outcome: 'failed' });
  });
});
