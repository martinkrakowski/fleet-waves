// LaneArchiveAdapter against real git and coreutils in a temporary folder: what is saved, that it restores from a fresh
// clone, that nothing in the worktree or clone changes, and that every doubt leaves no archive behind.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

import type { ArchiveLaneRequest } from '../../../application/ports/out/LaneArchivePort.out-port.js';
import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LaneArchiveAdapter } from '../LaneArchiveAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { RUN as OWN_RUN, ownLane } from './own-lane-cleanup-fixture.js';

const execFileAsync = promisify(execFile);
const HOST = { kind: 'opencode' as const, remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null };
const RUN = 'run-01JB000000000000000000000A';
/** Built at run time, so no secret-shaped text stands in this file. */
const SECRET = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function lane() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lane-archive-')));
  dirs.push(root);
  const git = async (cwd: string, ...args: string[]) =>
    (
      await execFileAsync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      })
    ).stdout.trim();
  const clone = path.join(root, 'pool', 'clone');
  const worktreeRoot = path.join(root, 'pool', 'worktrees');
  const wt = path.join(worktreeRoot, 'lane');
  const origin = path.join(root, 'origin.git');
  await fs.mkdir(clone, { recursive: true });
  await fs.mkdir(worktreeRoot);
  await git(clone, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(clone, '.gitignore'), 'node_modules\n.lane\n*.log\n');
  await fs.writeFile(path.join(clone, 'kept.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(clone, 'gone.txt'), 'to be deleted\n');
  await fs.writeFile(path.join(clone, 'image.bin'), Buffer.from([0, 1, 2, 3, 255]));
  await git(clone, 'add', '.');
  await git(clone, 'commit', '-qm', 'base');
  const base = await git(clone, 'rev-parse', 'HEAD');
  await git(root, 'init', '-q', '--bare', origin);
  await git(origin, 'config', 'receive.autogc', 'false');
  await git(clone, 'push', '-q', origin, 'main');
  await git(clone, 'update-ref', 'refs/remotes/origin/main', base);
  await git(clone, 'worktree', 'add', '-q', '-b', `fleet/${RUN}`, wt);
  const write = async (name: string, content: string | Buffer) => {
    await fs.mkdir(path.dirname(path.join(wt, name)), { recursive: true });
    await fs.writeFile(path.join(wt, name), content);
  };
  await write('committed.txt', 'from a commit\n');
  await git(wt, 'add', '.');
  await git(wt, 'commit', '-qm', 'lane work');
  await write('.lane/brief.md', '# the frozen brief\n');
  const archiveRoot = path.join(root, 'archive');
  const local = new LocalExecutor();
  const request = async (over: Partial<ArchiveLaneRequest> = {}): Promise<ArchiveLaneRequest> => ({
    runId: RUN, workOrderId: 'wo-1', attemptId: 'attempt-1', parkedReason: 'seat-plan-exhausted',
    repositoryRoot: clone, worktreeRoot, worktreePath: wt, expectedHead: await git(wt, 'rev-parse', 'HEAD'),
    briefPath: path.join(wt, '.lane/brief.md'), nowIso: '2026-12-21T00:00:00.000Z', recordedHost: HOST, ...over,
  });
  const archive = async (over: Partial<ArchiveLaneRequest> = {}, executor: CommandExecutorPort = local, rootDir = archiveRoot, maxArchiveBytes?: number) => {
    const executorForRecordedHost = () => ({ ok: true as const, executor });
    return new LaneArchiveAdapter({
      ...(maxArchiveBytes === undefined ? {} : { maxArchiveBytes }), archiveRoot: rootDir, executorForRecordedHost, workspace: new WorkspaceAdapter({ executorForRecordedHost }) as never,
    }).archiveLane(await request(over));
  };
  /** Runs `before` just ahead of the first command `when` accepts. */
  const interposed = (when: (argv: readonly string[]) => boolean, before: () => Promise<void>): CommandExecutorPort => {
    let done = false;
    return {
      run: async (argv, options) => {
        if (!done && when(argv)) {
          done = true;
          await before();
        }
        return local.run(argv, options);
      },
    };
  };
  const versions = async () => (await fs.readdir(path.join(archiveRoot, RUN)).catch(() => [])).sort();
  return { root, clone, worktreeRoot, wt, origin, base, git, write, archive, archiveRoot, interposed, versions };
}

type Lane = Awaited<ReturnType<typeof lane>>;

/** Every kind of uncommitted change: edited, deleted, new, binary, executable, linked, and an ignored file added by force. */
async function dirty(l: Lane) {
  await l.write('kept.txt', 'one\nTWO\nthree\n');
  await fs.rm(path.join(l.wt, 'gone.txt'));
  await l.write('new dir/ünïcode name.txt', 'untracked\n');
  await l.write('image.bin', Buffer.from([9, 8, 7, 0, 255, 254]));
  await l.write('run.sh', '#!/bin/sh\n');
  await fs.chmod(path.join(l.wt, 'run.sh'), 0o755);
  await fs.symlink('kept.txt', path.join(l.wt, 'link'));
  await l.write('forced.log', 'ignored, but staged on purpose\n');
  await l.git(l.wt, 'add', '-f', 'forced.log');
  await l.write('noise.log', 'ignored\n');
  await l.write('node_modules/pkg/index.js', 'rebuildable\n');
}

const archivedAt = (result: unknown): string => {
  expect(result).toMatchObject({ outcome: 'archived' });
  return (result as { location: string }).location;
};
const metaOf = async (location: string) => JSON.parse(await fs.readFile(path.join(location, 'meta.json'), 'utf8')) as Record<string, unknown>;

describe('LaneArchiveAdapter', { timeout: 60_000 }, () => {
  it('saves uncommitted, untracked and forced files, and a fresh clone of the default branch rebuilds the exact tree', async () => {
    const l = await lane();
    await dirty(l);
    const statusBefore = await l.git(l.wt, 'status', '--porcelain', '--ignored');
    const objectsBefore = await l.git(l.clone, 'count-objects', '-v');
    const refsBefore = await l.git(l.clone, 'for-each-ref');
    const result = await l.archive();
    const location = archivedAt(result);
    const head = await l.git(l.wt, 'rev-parse', 'HEAD');
    const { treeId } = result as { treeId: string };
    expect(result).toEqual({ outcome: 'archived', location: expect.stringMatching(new RegExp(`^${l.archiveRoot}/${RUN}/${head.slice(0, 12)}-${treeId.slice(0, 12)}-[0-9a-f]{12}$`)), treeId, existing: false, secretShaped: false });

    const fresh = path.join(l.root, 'fresh');
    await l.git(l.root, 'clone', '-q', '-b', 'main', l.origin, fresh);
    await l.git(fresh, 'checkout', '-q', '--detach', l.base);
    await l.git(fresh, 'apply', '--index', path.join(location, 'changes.diff'));
    expect(await l.git(fresh, 'write-tree')).toBe(treeId);
    expect(await fs.readFile(path.join(fresh, 'new dir/ünïcode name.txt'), 'utf8')).toBe('untracked\n');
    expect([...(await fs.readFile(path.join(fresh, 'image.bin')))]).toEqual([9, 8, 7, 0, 255, 254]);
    expect(await fs.readFile(path.join(fresh, 'forced.log'), 'utf8')).toContain('on purpose');
    expect((await fs.stat(path.join(fresh, 'run.sh'))).mode & 0o111).not.toBe(0);
    expect(await fs.readlink(path.join(fresh, 'link'))).toBe('kept.txt');
    for (const absent of ['gone.txt', 'noise.log', 'node_modules']) {
      await expect(fs.lstat(path.join(fresh, absent))).rejects.toThrow();
    }
    await l.git(fresh, 'fetch', '-q', path.join(location, `${RUN}.${head.slice(0, 12)}.bundle`), `refs/heads/fleet/${RUN}:refs/heads/restored`);
    expect(await l.git(fresh, 'log', '--format=%s', `${l.base}..restored`)).toBe('lane work');

    // The worktree, the clone's objects and its refs are as they were.
    expect(await l.git(l.wt, 'status', '--porcelain', '--ignored')).toBe(statusBefore);
    expect(await l.git(l.clone, 'count-objects', '-v')).toBe(objectsBefore);
    expect(await l.git(l.clone, 'for-each-ref')).toBe(refsBefore);
  });

  it('records ids, reason and digests, copies the brief, and only the owner can read any of it', async () => {
    const l = await lane();
    const location = archivedAt(await l.archive());
    const meta = await metaOf(location);
    expect(meta).toMatchObject({
      version: 1, runId: RUN, workOrderId: 'wo-1', attemptId: 'attempt-1', parkedReason: 'seat-plan-exhausted', baseCommit: l.base,
      headCommit: await l.git(l.wt, 'rev-parse', 'HEAD'), treeId: await l.git(l.wt, 'rev-parse', 'HEAD^{tree}'), secretShaped: false,
    });
    const files = (await fs.readdir(location)).sort();
    expect(files).toEqual(['brief.md', 'changes.diff', 'left-out.json', 'meta.json', expect.stringMatching(/^run-.*\.bundle$/)]);
    expect(Object.keys(meta['sha256'] as object).sort()).toEqual(files.filter((name) => name !== 'meta.json'));
    expect(await fs.readFile(path.join(location, 'brief.md'), 'utf8')).toBe('# the frozen brief\n');
    for (const entry of [l.archiveRoot, path.dirname(location), location, ...files.map((name) => path.join(location, name))]) {
      expect((await fs.stat(entry)).mode & 0o077, entry).toBe(0);
    }
  });

  it('archives a lane with no commit and no change, without a bundle, and says that its brief is missing', async () => {
    const l = await lane();
    await l.git(l.wt, 'reset', '-q', '--hard', l.base);
    await fs.rm(path.join(l.wt, '.lane'), { recursive: true });
    const location = archivedAt(await l.archive());
    expect((await fs.readdir(location)).sort()).toEqual(['changes.diff', 'left-out.json', 'meta.json']);
    expect((await metaOf(location))['brief']).toEqual({ status: 'missing', reason: 'not-found' });
    expect((await fs.stat(path.join(location, 'changes.diff'))).size).toBe(0);
  });

  it('reuses the archive of the same state, and gives a later state its own', async () => {
    const l = await lane();
    const first = await l.archive();
    const location = archivedAt(first);
    const before = await fs.readFile(path.join(location, 'meta.json'), 'utf8');
    expect(await l.archive({ nowIso: '2026-12-22T00:00:00.000Z' })).toEqual({ ...first, existing: true });
    await l.write('later.txt', 'more\n');
    const second = archivedAt(await l.archive());
    expect(second).not.toBe(location);
    expect(await fs.readFile(path.join(location, 'meta.json'), 'utf8')).toBe(before);
    expect(await l.versions()).toEqual([path.basename(location), path.basename(second)].sort());
  });

  it('reuses the archive an earlier attempt of the run made of the same state', async () => {
    const l = await lane();
    const first = await l.archive();
    expect(await l.archive({ attemptId: 'attempt-later', parkedReason: null })).toEqual({ ...first, existing: true });
  });

  it('refuses a damaged archive of the same state and leaves it as it is', async () => {
    const l = await lane();
    const location = archivedAt(await l.archive());
    await fs.appendFile(path.join(location, 'changes.diff'), 'x');
    expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'existing-archive-damaged' });
    expect((await fs.readFile(path.join(location, 'changes.diff'), 'utf8')).endsWith('x')).toBe(true);
    await fs.rm(path.join(location, 'meta.json'));
    expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'existing-archive-damaged' });
  });

  describe('an existing archive whose meta.json was made to agree with what was done to it', () => {
    /** Rewrites meta.json so that every file still there matches it, then applies `more`. */
    const reseal = async (location: string, more: (meta: Record<string, unknown>) => void = () => undefined) => {
      const meta = await metaOf(location);
      const names = (await fs.readdir(location)).filter((name) => name !== 'meta.json');
      const digest = async (name: string) => createHash('sha256').update(await fs.readFile(path.join(location, name))).digest('hex');
      meta['sha256'] = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await digest(name)])));
      more(meta);
      await fs.writeFile(path.join(location, 'meta.json'), JSON.stringify(meta));
    };
    const bundleIn = async (location: string) => path.join(location, (await fs.readdir(location)).find((name) => name.endsWith('.bundle'))!);

    it.each<[string, (l: Lane, location: string) => Promise<void>]>([
      ['the bundle is gone', async (_l, at) => { await fs.rm(await bundleIn(at)); await reseal(at); }],
      ['the bundle is damaged', async (_l, at) => {
        const file = await bundleIn(at);
        const bytes = await fs.readFile(file);
        bytes[bytes.length - 30]! ^= 0xff;
        await fs.writeFile(file, bytes);
        await reseal(at);
      }],
      ['the bundle holds another commit', async (l, at) => {
        const file = await bundleIn(at);
        const other = path.join(l.root, 'other.git');
        await l.git(l.root, 'clone', '-q', l.origin, other);
        await l.git(other, 'commit', '-q', '--allow-empty', '-m', 'other');
        await l.git(other, 'branch', `fleet/${RUN}`);
        await fs.rm(file);
        await l.git(other, 'bundle', 'create', '-q', file, `refs/heads/fleet/${RUN}`, '^origin/main');
        await reseal(at);
      }],
      ['the diff is empty', async (_l, at) => { await fs.writeFile(path.join(at, 'changes.diff'), ''); await reseal(at); }],
      ['the brief is gone', async (_l, at) => {
        await fs.rm(path.join(at, 'brief.md'));
        await reseal(at, (meta) => { meta['brief'] = { status: 'missing', reason: 'not-found' }; });
      }],
      ['the brief is another one', async (_l, at) => { await fs.writeFile(path.join(at, 'brief.md'), 'other\n'); await reseal(at); }],
      ['the left-out list is another one', async (_l, at) => { await fs.writeFile(path.join(at, 'left-out.json'), '{}'); await reseal(at); }],
      ['a file was added', async (_l, at) => { await fs.writeFile(path.join(at, 'extra'), 'x'); await reseal(at); }],
      ['it names another run', (_l, at) => reseal(at, (meta) => { meta['runId'] = 'run-01JB000000000000000000000B'; })],
      ['it has a key that is not known', (_l, at) => reseal(at, (meta) => { meta['extra'] = 1; })],
      ['it lacks a key', (_l, at) => reseal(at, (meta) => { delete meta['savedAtIso']; })],
      ['a known key gives way to an unknown one', (_l, at) => reseal(at, (meta) => { delete meta['attemptId']; meta['extra'] = 'x'; })],
      ['it has another version', (_l, at) => reseal(at, (meta) => { meta['version'] = 2; })],
      ['a value has another shape', (_l, at) => reseal(at, (meta) => { meta['sourceFolder'] = 'relative/folder'; })],
      ['its attempt id is not an id', (_l, at) => reseal(at, (meta) => { meta['attemptId'] = '../attempt'; })],
      ['its work order id is not an id', (_l, at) => reseal(at, (meta) => { meta['workOrderId'] = 'wo 1'; })],
      ['the secret flag is not a boolean', (_l, at) => reseal(at, (meta) => { meta['secretShaped'] = 'no'; })],
      ['it leaves the bundle out', (_l, at) => reseal(at, (meta) => {
        const kept = Object.entries(meta['sha256'] as object).filter(([name]) => !name.endsWith('.bundle'));
        meta['sha256'] = Object.fromEntries(kept);
      })],
    ])('is refused and left as it is when %s', async (_label, tamper) => {
      const l = await lane();
      await dirty(l);
      const location = archivedAt(await l.archive());
      await tamper(l, location);
      const before = await fs.readFile(path.join(location, 'meta.json'), 'utf8');
      expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'existing-archive-damaged' });
      expect(await fs.readFile(path.join(location, 'meta.json'), 'utf8')).toBe(before);
      expect(await l.versions()).toEqual([path.basename(location)]);
    });

    it('is refused when its base is a commit only this clone has, even if the diff fits it', async () => {
      const l = await lane();
      const location = archivedAt(await l.archive());
      await fs.writeFile(path.join(location, 'changes.diff'), '');
      await reseal(location, (meta) => { meta['baseCommit'] = meta['headCommit']; });
      expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'existing-archive-damaged' });
    });

    it('is taken when nothing but the seal was rewritten, and a removed secret flag is found again', async () => {
      const l = await lane();
      await l.write('config.txt', `key ${SECRET}\n`);
      const location = archivedAt(await l.archive());
      await reseal(location, (meta) => { meta['secretShaped'] = false; });
      expect(await l.archive()).toMatchObject({ outcome: 'archived', location, existing: true, secretShaped: true });
    });

    it('is still taken after its commits reached the default branch', async () => {
      const l = await lane();
      await l.write('kept.txt', 'edited\n');
      const location = archivedAt(await l.archive());
      await l.git(l.clone, 'update-ref', 'refs/remotes/origin/main', await l.git(l.wt, 'rev-parse', 'HEAD'));
      expect(await l.archive()).toMatchObject({ outcome: 'archived', location, existing: true });
    });
  });

  it('lists every ignored file with its size and the reason, and saves the content of none', async () => {
    const l = await lane();
    await fs.writeFile(path.join(l.wt, '.gitignore'), 'node_modules\n.lane\n*.log\n.env*\n*.pem\n');
    const marker = 'content-that-must-not-be-saved';
    await l.write('noise.log', marker);
    await l.write('new dir/deep.log', 'xy');
    await l.write('.env.local', marker);
    await l.write('certs/server.pem', marker);
    await l.write('.lane/notes/a b.txt', 'note');
    await l.write('node_modules/pkg/index.js', marker);
    await l.write('.lane/node_modules/inner.js', marker);
    await fs.symlink('/etc/hostname', path.join(l.wt, '.lane/link'));
    const location = archivedAt(await l.archive());
    const { entries } = JSON.parse(await fs.readFile(path.join(location, 'left-out.json'), 'utf8')) as { entries: { path: string; bytes: number; reason: string }[] };
    expect(entries).toEqual([
      { path: '.env.local', bytes: marker.length, reason: 'key-like-name' },
      { path: '.lane/brief.md', bytes: 19, reason: 'saved-as-brief' },
      { path: '.lane/link', bytes: 13, reason: 'ignored-by-git' },
      { path: '.lane/node_modules', bytes: expect.any(Number), reason: 'rebuildable' },
      { path: '.lane/notes/a b.txt', bytes: 4, reason: 'ignored-by-git' },
      { path: 'certs/server.pem', bytes: marker.length, reason: 'key-like-name' },
      { path: 'new dir/deep.log', bytes: 2, reason: 'ignored-by-git' },
      { path: 'node_modules', bytes: expect.any(Number), reason: 'rebuildable' },
      { path: 'noise.log', bytes: marker.length, reason: 'ignored-by-git' },
    ]);
    const sum = entries.reduce((total, entry) => total + entry.bytes, 0);
    expect(entries.find((entry) => entry.path === 'node_modules')!.bytes).toBeGreaterThanOrEqual(marker.length);
    expect((await metaOf(location))['leftOut']).toEqual({ entries: 9, bytes: sum, keyLike: 2 });
    for (const name of await fs.readdir(location)) {
      expect((await fs.readFile(path.join(location, name))).includes(marker), name).toBe(false);
    }
    // Another left-out file is another state: the first archive's list is not taken for it.
    await l.write('second.log', 'z');
    expect(archivedAt(await l.archive())).not.toBe(location);
  });

  it('leaves no archive when the ignored files cannot be listed or measured', async () => {
    const l = await lane();
    await dirty(l);
    const local = new LocalExecutor();
    for (const [step, fails] of [
      ['ignored', (argv: readonly string[]) => argv.includes('--ignored=matching')],
      ['ignored-files', (argv: readonly string[]) => argv.includes('-prune')],
      ['ignored-folders', (argv: readonly string[]) => argv[0] === 'du'],
    ] as const) {
      const executor: CommandExecutorPort = {
        run: async (argv, options) => (fails(argv) ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : local.run(argv, options)),
      };
      expect(await l.archive({}, executor)).toEqual({ outcome: 'unknown', step });
      expect(await l.versions()).toEqual([]);
    }
  });

  it('saves a brief recorded relative to the worktree, and says why any other is missing', async () => {
    const l = await lane();
    await fs.writeFile(path.join(l.root, 'outside.md'), 'not the brief\n');
    const saved = archivedAt(await l.archive({ briefPath: '.lane/brief.md' }));
    expect(await fs.readFile(path.join(saved, 'brief.md'), 'utf8')).toBe('# the frozen brief\n');
    expect((await metaOf(saved))['brief']).toEqual({ status: 'saved' });
    for (const [briefPath, reason] of [
      [null, 'not-recorded'],
      ['../../../outside.md', 'outside-worktree'],
      [path.join(l.root, 'outside.md'), 'outside-worktree'],
      ['.lane/none.md', 'not-found'],
      ['none/brief.md', 'not-found'],
      ['.lane', 'not-a-plain-file'],
    ] as const) {
      const location = archivedAt(await l.archive({ briefPath }));
      expect((await metaOf(location))['brief'], String(briefPath)).toEqual({ status: 'missing', reason });
      expect(await fs.readdir(location)).not.toContain('brief.md');
    }
    // Seven archives in turn, each of many processes: a busy host needs far longer than one case normally may.
  }, 120_000);

  it('flushes the folder that names the archive after the move, and answers archived only then', async () => {
    const l = await lane();
    const local = new LocalExecutor();
    const runDir = path.join(l.archiveRoot, RUN);
    const seen: string[] = [];
    let fails = true;
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        if ((argv[0] === 'mv' && argv.at(-1)!.startsWith(`${runDir}/`) && argv.includes('-T')) || (argv[0] === 'sync' && argv.at(-1) === runDir)) {
          seen.push(argv[0]);
        }
        return fails && argv[0] === 'sync' && argv.at(-1) === runDir ? { exitCode: 1, signal: null, stdout: '', stderr: '' } : local.run(argv, options);
      },
    };
    expect(await l.archive({}, executor)).toEqual({ outcome: 'unknown', step: 'flush-name' });
    // The archive is whole; found again, its name is flushed before it counts.
    expect(await l.archive({}, executor)).toEqual({ outcome: 'unknown', step: 'flush-name' });
    fails = false;
    expect(await l.archive({}, executor)).toMatchObject({ outcome: 'archived', existing: true });
    expect(seen).toEqual(['mv', 'sync', 'sync', 'sync']);
  });

  it.each<[string, (l: Lane) => Promise<void>, readonly string[]]>([
    // Refused before the file is copied anywhere.
    ['an untracked file', (l) => l.write('big.bin', Buffer.alloc(300_000)), ['add']],
    ['an edited file', (l) => l.write('kept.txt', 'x'.repeat(300_000)), ['add']],
    ['an ignored file added by force', async (l) => { await l.write('big.log', 'x'.repeat(300_000)); await l.git(l.wt, 'add', '-f', 'big.log'); }, ['-f']],
    ['a committed file', async (l) => { await l.write('big.txt', 'x'.repeat(300_000)); await l.git(l.wt, 'add', '.'); await l.git(l.wt, 'commit', '-qm', 'big'); }, ['--binary']],
    ['the run history', async (l) => {
      await l.write('big.bin', randomBytes(300_000));
      await l.git(l.wt, 'add', '.');
      await l.git(l.wt, 'commit', '-qm', 'big');
      await l.git(l.wt, 'rm', '-q', 'big.bin');
      await l.git(l.wt, 'commit', '-qm', 'gone');
    }, ['--binary']],
    // Small as an object, large as text: only the capped scan of the history sees it.
    ['the text of the history', async (l) => {
      await l.write('big.txt', 'x\n'.repeat(150_000));
      await l.git(l.wt, 'add', '.');
      await l.git(l.wt, 'commit', '-qm', 'big');
      await l.git(l.wt, 'rm', '-q', 'big.txt');
      await l.git(l.wt, 'commit', '-qm', 'gone');
    }, ['grep']],
    ['the brief', (l) => l.write('.lane/brief.md', 'x'.repeat(300_000)), ['exec dd ']],
  ])('refuses %s above the size bound, cuts nothing off and leaves nothing', async (_label, grow, never) => {
    const l = await lane();
    archivedAt(await l.archive({}, undefined, path.join(l.root, 'small'), 200_000));
    await grow(l);
    const local = new LocalExecutor();
    const ran: (readonly string[])[] = [];
    const executor: CommandExecutorPort = { run: async (argv, options) => { ran.push(argv); return local.run(argv, options); } };
    expect(await l.archive({}, executor, l.archiveRoot, 200_000)).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(ran.filter((argv) => never.some((word) => argv.includes(word) || (word === 'exec dd ' && argv[2]?.includes(word) === true)))).toEqual([]);
    expect(await l.versions()).toEqual([]);
    expect(await l.archive()).toMatchObject({ outcome: 'archived' });
  });

  it('bounds the archive as a whole, not only each part', async () => {
    const l = await lane();
    await l.write('half.bin', randomBytes(120_000));
    await l.write('.lane/brief.md', 'x'.repeat(120_000));
    expect(await l.archive({}, undefined, l.archiveRoot, 200_000)).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(await l.versions()).toEqual([]);
  });

  it('flags a secret shape in the diff, or only in the history, and never answers with it', async () => {
    const inDiff = await lane();
    await inDiff.write('config.txt', `key ${SECRET}\n`);
    const flagged = await inDiff.archive();
    expect(flagged).toMatchObject({ outcome: 'archived', secretShaped: true });
    expect(JSON.stringify(flagged)).not.toContain(SECRET);
    expect(await fs.readFile(path.join(archivedAt(flagged), 'meta.json'), 'utf8')).not.toContain(SECRET);
    expect(await inDiff.archive()).toMatchObject({ existing: true, secretShaped: true });

    const inHistory = await lane();
    await inHistory.write('config.txt', `key ${SECRET}\n`);
    await inHistory.git(inHistory.wt, 'add', '.');
    await inHistory.git(inHistory.wt, 'commit', '-qm', 'oops');
    await inHistory.git(inHistory.wt, 'rm', '-q', 'config.txt');
    await inHistory.git(inHistory.wt, 'commit', '-qm', 'remove it');
    expect(await inHistory.archive()).toMatchObject({ outcome: 'archived', secretShaped: true });
  });

  it('flags the content when the scan itself fails', async () => {
    const l = await lane();
    const local = new LocalExecutor();
    const executor: CommandExecutorPort = {
      run: async (argv, options) => (argv.includes('grep') ? { exitCode: 2, signal: null, stdout: '', stderr: '' } : local.run(argv, options)),
    };
    expect(await l.archive({}, executor)).toMatchObject({ outcome: 'archived', secretShaped: true });
  });

  it('leaves no archive when the diff does not rebuild the tree, also for content the clone already has', async () => {
    const l = await lane();
    // Committed, so its blob is in the clone: a proof made there would take the content from the clone.
    await l.write('image.bin', Buffer.from(Array.from({ length: 512 }, (_, n) => (n * 7) % 256)));
    await l.git(l.wt, 'commit', '-qam', 'binary');
    const isProof = (argv: readonly string[]) => argv.includes('init') && argv.includes('--bare');
    const corrupt = l.interposed(isProof, async () => {
      const runDir = path.join(l.archiveRoot, RUN);
      const staging = (await fs.readdir(runDir)).find((name) => name.startsWith('.staging-'))!;
      const file = path.join(runDir, staging, 'changes.diff');
      const text = await fs.readFile(file, 'utf8');
      // One changed character inside the binary hunk.
      const at = text.indexOf('\n', text.indexOf('literal ')) + 5;
      await fs.writeFile(file, text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1));
    });
    expect(await l.archive({}, corrupt)).toEqual({ outcome: 'refused', reason: 'not-reproducible' });
    expect(await l.versions()).toEqual([]);
  });

  it('leaves no archive when the worktree changes, or commits, while it is being saved', async () => {
    const isLate = (argv: readonly string[]) => argv[0] === 'tee' && argv.at(-1)!.endsWith('/meta.json');
    const edited = await lane();
    expect(await edited.archive({}, edited.interposed(isLate, () => edited.write('kept.txt', 'changed late\n')))).toEqual({ outcome: 'refused', reason: 'worktree-changed' });
    expect(await edited.versions()).toEqual([]);
    const committed = await lane();
    const commit = async () => { await committed.git(committed.wt, 'commit', '-q', '--allow-empty', '-m', 'late'); };
    expect(await committed.archive({}, committed.interposed(isLate, commit))).toEqual({ outcome: 'refused', reason: 'worktree-changed' });
    expect(await committed.versions()).toEqual([]);
  });

  it('writes every git object beside the archive, so the archive may be on another disk than the clone', async () => {
    const l = await lane();
    await dirty(l);
    const local = new LocalExecutor();
    const writers: string[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        if (['add', 'write-tree', 'pack-objects'].some((verb) => argv.includes(verb))) {
          const dir = argv.find((part) => part.startsWith('GIT_OBJECT_DIRECTORY='))?.replace('GIT_OBJECT_DIRECTORY=', '');
          writers.push(dir ?? argv[argv.indexOf('-C') + 1]!);
        }
        return local.run(argv, options);
      },
    };
    archivedAt(await l.archive({}, executor));
    expect(writers.length).toBeGreaterThan(4);
    for (const where of writers) {
      expect(where.startsWith(`${l.archiveRoot}/`), where).toBe(true);
    }
  });

  it('refuses a repository nested in the worktree, whose files git would not save', async () => {
    const l = await lane();
    const nested = path.join(l.wt, 'nested');
    await fs.mkdir(nested);
    await l.git(nested, 'init', '-q');
    await l.git(nested, 'commit', '-q', '--allow-empty', '-m', 'inner');
    expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'nested-repository' });
    expect(await l.versions()).toEqual([]);
  });

  it('refuses a clone that configures a filter program, before staging could run it', async () => {
    const l = await lane();
    const ran = path.join(l.root, 'filter-ran');
    await l.git(l.clone, 'config', 'filter.x.clean', `touch ${ran}; cat`);
    await l.write('.gitattributes', '* filter=x\n');
    expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'filter-configured' });
    await expect(fs.stat(ran)).rejects.toThrow();
  });

  it('refuses an archive root inside the clone or a worktree, a linked root, and a linked run folder, and writes nothing there', async () => {
    const l = await lane();
    const unsafe = { outcome: 'refused', reason: 'archive-root-unsafe' };
    expect(await l.archive({}, undefined, path.join(l.clone, 'a'))).toEqual(unsafe);
    expect(await l.archive({}, undefined, path.join(l.wt, 'a'))).toEqual(unsafe);
    expect(await l.archive({}, undefined, path.join(l.worktreeRoot, 'a'))).toEqual(unsafe);
    const elsewhere = path.join(l.root, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(l.root, 'linked'));
    expect(await l.archive({}, undefined, path.join(l.root, 'linked'))).toEqual(unsafe);
    await fs.mkdir(l.archiveRoot);
    await fs.symlink(elsewhere, path.join(l.archiveRoot, RUN));
    expect(await l.archive()).toEqual(unsafe);
    expect(await fs.readdir(elsewhere)).toEqual([]);
    expect(await l.git(l.wt, 'status', '--porcelain')).toBe('');
  });

  it('refuses a root that is or contains the home folder, the clone or the worktree root, whatever links lead there', async () => {
    const l = await lane();
    const unsafe = { outcome: 'refused', reason: 'archive-root-unsafe' };
    const local = new LocalExecutor();
    /** The host's home folder is `home`, which may be a link. */
    const at = (home: string): CommandExecutorPort => ({
      run: (argv, options) => local.run(argv[2]?.includes('"$HOME"') === true ? ['env', `HOME=${home}`, ...argv] : argv, options),
    });
    const real = path.join(l.root, 'people/op');
    await fs.mkdir(real, { recursive: true });
    await fs.symlink(real, path.join(l.root, 'home'));
    const before = (await fs.readdir(l.root)).sort();
    for (const root of [real, path.join(l.root, 'people')]) {
      expect(await l.archive({}, at(path.join(l.root, 'home')), root), root).toEqual(unsafe);
    }
    expect(await l.archive({}, undefined, '/')).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    // The parent of the clone and of the worktree root, with the home folder elsewhere.
    const held = path.join(l.root, 'held');
    await fs.mkdir(held);
    await fs.rename(l.clone, path.join(held, 'clone'));
    await fs.symlink(path.join(held, 'clone'), l.clone);
    expect(await l.archive({}, at(real), held)).toEqual(unsafe);
    await fs.rm(l.clone);
    await fs.rename(path.join(held, 'clone'), l.clone);
    await fs.rm(held, { recursive: true });
    expect((await fs.readdir(l.root)).sort()).toEqual(before);
    // No answer about the home folder is not a yes; a root inside the home folder is fine.
    expect(await l.archive({}, at(''))).toEqual({ outcome: 'unknown', step: 'archive-root' });
    archivedAt(await l.archive({}, at(real), path.join(real, 'lanes')));
  });

  it('never copies through a link put in the place of the brief or its folder after the checks', async () => {
    for (const swap of ['file', 'folder'] as const) {
      const l = await lane();
      const outside = path.join(l.root, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'brief.md'), 'not of this lane\n');
      const lanes = path.join(l.wt, '.lane');
      const swapped = l.interposed((argv) => argv.some((arg) => arg.includes('exec dd ')), async () => {
        const at = swap === 'file' ? path.join(lanes, 'brief.md') : lanes;
        await fs.rm(at, { recursive: true });
        await fs.symlink(swap === 'file' ? path.join(outside, 'brief.md') : outside, at);
      });
      expect(await l.archive({}, swapped), swap).toEqual({ outcome: 'unknown', step: 'brief' });
      expect(await l.versions()).toEqual([]);
    }
  });

  it('refuses when the brief, which git ignores, changed while a new or a found archive was judged', async () => {
    const l = await lane();
    const later = () => l.interposed((argv) => argv.includes('unbundle'), () => l.write('.lane/brief.md', '# another brief\n'));
    const changed = { outcome: 'refused', reason: 'worktree-changed' };
    expect(await l.archive({}, later())).toEqual(changed);
    expect(await l.versions()).toEqual([]);
    await l.write('.lane/brief.md', '# the frozen brief\n');
    archivedAt(await l.archive());
    expect(await l.archive({}, later())).toEqual(changed);
    await l.write('.lane/brief.md', '# the frozen brief\n');
    expect(await l.archive()).toMatchObject({ outcome: 'archived', existing: true });
  });

  it('archives a run on a chain branch against main, so a clone restores it after the chain branch is gone', async () => {
    const l = await lane();
    // What the lane holds so far becomes the chain branch; the run's own work comes on top.
    await l.git(l.clone, 'update-ref', 'refs/remotes/origin/chain/a', await l.git(l.wt, 'rev-parse', 'HEAD'));
    await l.write('own.txt', 'work on the chain\n');
    await l.git(l.wt, 'add', 'own.txt');
    await l.git(l.wt, 'commit', '-qm', 'own work');
    await l.write('open.txt', 'not committed\n');
    const result = await l.archive();
    const location = archivedAt(result);
    expect((await metaOf(location))['baseCommit']).toBe(l.base);
    const fresh = path.join(l.root, 'fresh');
    await l.git(l.root, 'clone', '-q', '-b', 'main', l.origin, fresh);
    await l.git(fresh, 'apply', '--index', path.join(location, 'changes.diff'));
    expect(await l.git(fresh, 'write-tree')).toBe((result as { treeId: string }).treeId);
  });

  it('refuses a moved head, another branch, a folder that is not the lane worktree, a missing base and a malformed request', async () => {
    const l = await lane();
    expect(await l.archive({ expectedHead: l.base })).toEqual({ outcome: 'refused', reason: 'branch-mismatch' });
    await l.git(l.wt, 'checkout', '-q', '--detach');
    await l.git(l.wt, 'commit', '-q', '--allow-empty', '-m', 'aside');
    const tip = await l.git(l.clone, 'rev-parse', `fleet/${RUN}`);
    expect(await l.archive({ expectedHead: tip })).toEqual({ outcome: 'refused', reason: 'head-moved' });
    await l.git(l.wt, 'checkout', '-q', `fleet/${RUN}`);
    await fs.mkdir(path.join(l.worktreeRoot, 'plain'));
    expect(await l.archive({ worktreePath: path.join(l.worktreeRoot, 'plain'), expectedHead: tip })).toEqual({ outcome: 'refused', reason: 'not-a-lane-worktree' });
    await fs.mkdir(path.join(l.wt, 'part'));
    expect(await l.archive({ worktreePath: path.join(l.wt, 'part'), expectedHead: tip })).toEqual({ outcome: 'refused', reason: 'not-a-lane-worktree' });
    for (const over of [{ runId: '../x' }, { worktreePath: `${l.worktreeRoot}/../lane` }, { worktreePath: l.clone }, { expectedHead: 'HEAD' }, { nowIso: 'x' }]) {
      expect(await l.archive(over)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    await l.git(l.clone, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(await l.archive()).toEqual({ outcome: 'refused', reason: 'no-base' });
    expect(await l.versions()).toEqual([]);
  });

  it('does not follow a linked brief or a linked brief folder out of the worktree', async () => {
    const l = await lane();
    const outside = path.join(l.root, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'brief.md'), 'not the brief\n');
    await fs.rm(path.join(l.wt, '.lane'), { recursive: true });
    await fs.symlink(outside, path.join(l.wt, '.lane'));
    const folder = archivedAt(await l.archive());
    expect(await fs.readdir(folder)).not.toContain('brief.md');
    expect((await metaOf(folder))['brief']).toEqual({ status: 'missing', reason: 'outside-worktree' });
    const other = await lane();
    await fs.rm(path.join(other.wt, '.lane/brief.md'));
    await fs.symlink('/etc/hostname', path.join(other.wt, '.lane/brief.md'));
    const linked = archivedAt(await other.archive());
    expect(await fs.readdir(linked)).not.toContain('brief.md');
    expect((await metaOf(linked))['brief']).toEqual({ status: 'missing', reason: 'not-a-plain-file' });
  });

  it('answers unknown with a fixed step and leaves nothing when the host stops answering', async () => {
    const l = await lane();
    const local = new LocalExecutor();
    for (const program of ['diff-tree', 'pack-objects', 'sha256sum', 'tee', 'sync']) {
      const executor: CommandExecutorPort = {
        run: async (argv, options) =>
          argv.includes(program) ? { exitCode: null, signal: null, stdout: '', stderr: '/secret/path', error: 'lost' } : local.run(argv, options),
      };
      expect(await l.archive({}, executor), program).toEqual({ outcome: 'unknown', step: 'unanswered' });
      expect(await l.versions(), program).toEqual([]);
    }
  });
});

describe('LaneArchiveAdapter under safe.bareRepository=explicit', { timeout: 60_000 }, () => {
  /** Every git command of the call runs with the setting that makes git use a bare repository only when the call names it. */
  const bareRepositoryExecutor: CommandExecutorPort = {
    run: (argv, options) =>
      new LocalExecutor().run(
        argv.flatMap((arg) => (arg === 'git' ? ['git', '-c', 'safe.bareRepository=explicit'] : [arg])),
        options,
      ),
  };

  it('archives a lane when git uses only bare repositories that are named', async () => {
    const l = await lane();
    await dirty(l);
    const result = await l.archive({}, bareRepositoryExecutor);
    expect(result).toMatchObject({ outcome: 'archived', secretShaped: false });
    const location = archivedAt(result);
    expect((await fs.readdir(location)).sort()).toEqual([
      'brief.md', 'changes.diff', 'left-out.json', 'meta.json', expect.stringMatching(/^run-.*\.bundle$/),
    ]);
    expect(await l.archive({}, bareRepositoryExecutor)).toEqual({ ...result, existing: true });
  });
});

describe('LaneArchiveAdapter with a lane folder that is a repository of its own', { timeout: 60_000 }, () => {
  /** A lane with a repository of its own, whose default branch went on after it began; the clone holds its commit. */
  async function own() {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    writeFileSync(path.join(env.lane, 'three'), 'changed');
    writeFileSync(path.join(env.lane, 'new'), 'untracked');
    git(env.clone, 'fetch', '-q', '--unshallow');
    git(env.clone, 'update-ref', 'refs/remotes/origin/main', commitFile(env.clone, 'later', 'later'));
    expect(await adapter().secureLaneWork({ ...env.target, recordedHost: HOST, commit: head })).toEqual({ outcome: 'secured' });
    const archiveRoot = path.join(env.root, 'archive');
    const executorForRecordedHost = () => ({ ok: true as const, executor: new LocalExecutor() });
    const archive = (over: Partial<ArchiveLaneRequest> = {}) =>
      new LaneArchiveAdapter({ archiveRoot, executorForRecordedHost, workspace: new WorkspaceAdapter({ executorForRecordedHost }) as never }).archiveLane({
        runId: OWN_RUN, workOrderId: 'wo-1', attemptId: 'attempt-1', parkedReason: null, repositoryRoot: env.clone, worktreeRoot: env.target.worktreeRoot,
        worktreePath: env.lane, expectedHead: head, briefPath: null, nowIso: '2026-12-30T00:00:00.000Z', recordedHost: HOST,
        laneRepository: { ...env.target, recordedHost: HOST }, ...over,
      });
    return { ...env, head, archive, archiveRoot };
  }

  it('saves its commits and files, and a fresh clone of the default branch rebuilds the exact tree', async () => {
    const env = await own();
    const status = git(env.lane, 'status', '--porcelain');
    const result = await env.archive();
    const location = archivedAt(result);
    const fresh = path.join(env.root, 'fresh');
    git(env.root, 'clone', '-q', `file://${env.root}/origin`, fresh);
    git(fresh, 'fetch', '-q', path.join(location, `${OWN_RUN}.${env.head.slice(0, 12)}.bundle`), `refs/heads/fleet/${OWN_RUN}:refs/heads/restored`);
    expect(git(fresh, 'log', '--format=%s', `${env.base}..restored`)).toBe('work');
    git(fresh, 'checkout', '-q', '--detach', env.base);
    git(fresh, 'apply', '--index', path.join(location, 'changes.diff'));
    expect(git(fresh, 'write-tree')).toBe((result as { treeId: string }).treeId);
    expect(git(env.lane, 'status', '--porcelain')).toBe(status);
    expect(await env.archive()).toEqual({ ...(result as object), existing: true });
  });

  it('counts from the default branch as the clone knows it, not as the lane knew it when it began', async () => {
    const env = await own();
    git(env.clone, 'update-ref', 'refs/remotes/origin/main', env.head);
    const later = commitFile(env.lane, 'more', 'more');
    expect(await adapter().secureLaneWork({ ...env.target, recordedHost: HOST, commit: later })).toEqual({ outcome: 'secured' });
    expect(await metaOf(archivedAt(await env.archive({ expectedHead: later })))).toMatchObject({ baseCommit: env.head, headCommit: later });
  });

  it('refuses it when the request does not say that it is one, or when the lane has a later commit', async () => {
    const env = await own();
    expect(await env.archive({ laneRepository: undefined })).toEqual({ outcome: 'refused', reason: 'not-a-lane-worktree' });
    commitFile(env.lane, 'more', 'more');
    expect(await env.archive()).toEqual({ outcome: 'refused', reason: 'head-moved' });
  });

  it('refuses a plain folder, a missing one, and a request that names another lane', async () => {
    const env = await own();
    const target = { ...env.target, recordedHost: HOST };
    for (const other of [{ worktreePath: `${env.lane}-2` }, { branchName: 'fleet/other' }, { clonePath: env.root }, { baseCommit: 'main' }]) {
      expect(await env.archive({ laneRepository: { ...target, ...other } })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    }
    await fs.rm(path.join(env.lane, '.git'), { recursive: true });
    expect(await env.archive()).toEqual({ outcome: 'refused', reason: 'not-a-lane-worktree' });
    await fs.rm(env.lane, { recursive: true });
    expect(await env.archive()).toEqual({ outcome: 'refused', reason: 'not-a-lane-worktree' });
  });
});
