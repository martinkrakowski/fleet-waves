// WorkspaceAdapter.archiveWorktreeHead against real git: a HEAD on main needs
// no ref, a patch-equivalent HEAD needs none, unpublished work is archived
// under refs/archive/<runId> (and read back), and a classify-only call writes
// nothing.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';

const execFileAsync = promisify(execFile);
const HOST = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function repo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-archive-'));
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
  // origin/main as a remote-tracking ref at the current main.
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const adapter = new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) });
  const archive = (head: string, writeRef: boolean, runId = 'run-01TEST') =>
    adapter.archiveWorktreeHead({ repositoryRoot: clone, runId, head, defaultRef: 'origin/main', writeRef, recordedHost: HOST });
  return { clone, git, archive, adapter };
}

describe('archiveWorktreeHead against real git', () => {
  it('a HEAD already on the default branch needs no ref', async () => {
    const r = await repo();
    const head = await r.git(['rev-parse', 'HEAD']);
    expect(await r.archive(head, true)).toEqual({ outcome: 'published' });
    expect(await r.git(['for-each-ref', 'refs/archive'])).toBe('');
  });

  it('unpublished work is archived at exactly HEAD and read back', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'work']);
    const head = await r.git(['rev-parse', 'HEAD']);
    expect(await r.archive(head, false)).toEqual({ outcome: 'unpublished' });
    expect(await r.git(['for-each-ref', 'refs/archive'])).toBe('');
    expect(await r.archive(head, true)).toEqual({ outcome: 'archived', ref: 'refs/archive/run-01TEST' });
    expect(await r.git(['rev-parse', 'refs/archive/run-01TEST'])).toBe(head);
  });

  it('a commit whose patch is already on main (cherry-picked) needs no ref', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'work']);
    const head = await r.git(['rev-parse', 'HEAD']);
    await r.git(['checkout', '-q', 'main']);
    await fs.writeFile(path.join(r.clone, 'c.txt'), 'c\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'diverge']);
    await r.git(['cherry-pick', head]);
    await r.git(['update-ref', 'refs/remotes/origin/main', 'main']);
    expect(await r.archive(head, true)).toEqual({ outcome: 'patch-equivalent' });
    expect(await r.git(['for-each-ref', 'refs/archive'])).toBe('');
  });

  it('a merge commit the default branch lacks is never patch-equivalent, so its content is archived', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'side']);
    await fs.writeFile(path.join(r.clone, 's.txt'), 's\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'side']);
    await r.git(['checkout', '-q', 'main']);
    await fs.writeFile(path.join(r.clone, 'm.txt'), 'm\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'main work']);
    await r.git(['update-ref', 'refs/remotes/origin/main', 'main']);
    await r.git(['checkout', '-q', '-b', 'merged', 'side']);
    await r.git(['merge', '-q', '--no-ff', '-m', 'merge', 'main']);
    // Land the side commit's patch on main by cherry-pick, so cherry sees nothing unique.
    await r.git(['checkout', '-q', 'main']);
    await r.git(['cherry-pick', 'side']);
    await r.git(['update-ref', 'refs/remotes/origin/main', 'main']);
    const head = await r.git(['rev-parse', 'merged']);
    expect(await r.archive(head, true)).toEqual({ outcome: 'archived', ref: 'refs/archive/run-01TEST' });
  });

  it('never overwrites an existing archive ref: a different HEAD gets its own ref beside it', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'first']);
    const first = await r.git(['rev-parse', 'HEAD']);
    expect(await r.archive(first, true)).toEqual({ outcome: 'archived', ref: 'refs/archive/run-01TEST' });
    expect(await r.archive(first, true)).toEqual({ outcome: 'archived', ref: 'refs/archive/run-01TEST' });
    await fs.writeFile(path.join(r.clone, 'c.txt'), 'c\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'second']);
    const second = await r.git(['rev-parse', 'HEAD']);
    const result = await r.archive(second, true);
    expect(result).toEqual({ outcome: 'archived', ref: `refs/archive/run-01TEST.${second.slice(0, 12)}` });
    expect(await r.git(['rev-parse', 'refs/archive/run-01TEST'])).toBe(first);
    expect(await r.git(['rev-parse', `refs/archive/run-01TEST.${second.slice(0, 12)}`])).toBe(second);
  });

  it('a symbolic ref at the archive name is never followed: HEAD gets its own sibling ref, proven direct', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'work']);
    const head = await r.git(['rev-parse', 'HEAD']);
    // refs/archive/run-01TEST -> refs/heads/main (a symbolic ref at another commit)
    await r.git(['symbolic-ref', 'refs/archive/run-01TEST', 'refs/heads/main']);
    const main = await r.git(['rev-parse', 'refs/heads/main']);
    const result = await r.archive(head, true);
    expect(result).toEqual({ outcome: 'archived', ref: `refs/archive/run-01TEST.${head.slice(0, 12)}` });
    expect(await r.git(['symbolic-ref', 'refs/archive/run-01TEST'])).toBe('refs/heads/main');
    expect(await r.git(['rev-parse', 'refs/heads/main'])).toBe(main);
    // a symbolic ref pointing AT head's own branch is still not accepted as the archive
    await r.git(['symbolic-ref', '-d', 'refs/archive/run-01TEST']);
    await r.git(['update-ref', '-d', `refs/archive/run-01TEST.${head.slice(0, 12)}`]);
    await r.git(['symbolic-ref', 'refs/archive/run-01TEST', 'refs/heads/fleet/run-01TEST']);
    const again = await r.archive(head, true);
    expect(again).toEqual({ outcome: 'archived', ref: `refs/archive/run-01TEST.${head.slice(0, 12)}` });
  });

  it('an existing DIRECT sibling ref at HEAD is reused, not refused forever', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'work']);
    const head = await r.git(['rev-parse', 'HEAD']);
    await r.git(['update-ref', 'refs/archive/run-01TEST', 'refs/remotes/origin/main']); // taken by another commit
    const sibling = `refs/archive/run-01TEST.${head.slice(0, 12)}`;
    await r.git(['update-ref', sibling, head]);
    expect(await r.archive(head, true)).toEqual({ outcome: 'archived', ref: sibling });
    expect(await r.archive(head, true)).toEqual({ outcome: 'archived', ref: sibling });
  });

  it('a local branch or tag cannot shadow the qualified default ref', async () => {
    const r = await repo();
    await r.git(['checkout', '-q', '-b', 'fleet/run-01TEST']);
    await fs.writeFile(path.join(r.clone, 'b.txt'), 'b\n');
    await r.git(['add', '.']);
    await r.git(['commit', '-qm', 'work']);
    const head = await r.git(['rev-parse', 'HEAD']);
    await r.git(['update-ref', 'refs/heads/origin/main', head]); // shadows `origin/main`
    const result = await r.adapter.archiveWorktreeHead({
      repositoryRoot: r.clone, runId: 'run-01TEST', head, defaultRef: 'refs/remotes/origin/main', writeRef: true, recordedHost: HOST,
    });
    expect(result).toMatchObject({ outcome: 'archived' });
  });

  it('refuses a bad run id and an unknown commit, and writes nothing', async () => {
    const r = await repo();
    const head = await r.git(['rev-parse', 'HEAD']);
    expect(await r.archive(head, true, '../evil')).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await r.archive('f'.repeat(40), true)).toEqual({ outcome: 'refused', reason: 'unknown-commit' });
    expect(await r.git(['for-each-ref', 'refs/archive'])).toBe('');
  });
});
