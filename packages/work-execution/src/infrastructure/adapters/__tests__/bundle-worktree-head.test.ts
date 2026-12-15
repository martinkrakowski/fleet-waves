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
  const bundle = (write: boolean, h = head) =>
    adapter.bundleWorktreeHead({ repositoryRoot: clone, runId: RUN, head: h, bundleDir, write, recordedHost: HOST });
  return { clone, git, head, bundleDir, bundle };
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
    const bad = await new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) }).bundleWorktreeHead({
      repositoryRoot: r.clone, runId: RUN, head: r.head, bundleDir: path.join(r.clone, 'inside'), write: true, recordedHost: HOST,
    });
    expect(bad).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('answers unknown, never bundled, when an existing file at the final name does not verify', async () => {
    const r = await repo();
    await fs.mkdir(r.bundleDir, { recursive: true });
    await fs.writeFile(path.join(r.bundleDir, `${RUN}.${r.head.slice(0, 12)}.bundle`), 'not a bundle');
    expect((await r.bundle(true)).outcome).toBe('unknown');
  });
});
