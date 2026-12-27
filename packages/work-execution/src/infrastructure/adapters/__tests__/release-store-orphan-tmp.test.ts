/**
 * CO14 follow-up, item 4.4: an interrupted repoint can leave
 * `<root>/.current.<something>.tmp` links. The cleanup pass removes only
 * entries that are links whose name matches that temp pattern — never the
 * `current` link, never a build directory, never an entry that is not a link
 * (that entry is reported as a finding). It is idempotent, and an unreadable
 * root is reported as unknown, never as empty.
 */

import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReleaseStoreAdapter } from '../ReleaseStoreAdapter.adapter.js';

const SHA = 'a'.repeat(40);

let root = '';
let store: ReleaseStoreAdapter;

async function verifiedBuild(sha: string): Promise<void> {
  const build = join(root, sha);
  await mkdir(join(build, 'apps', 'cli', 'dist'), { recursive: true });
  await writeFile(join(build, 'apps', 'cli', 'dist', 'bin.js'), '// built\n');
  await writeFile(join(build, '.fleet-release-verified'), JSON.stringify({ version: 1, sha, builtAtIso: '2026-11-10T10:00:00.000Z' }));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'co14b-orphans-'));
  store = new ReleaseStoreAdapter();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('orphaned .current temp links (CO14 follow-up)', () => {
  it('an interrupted repoint\'s orphan temp link is removed and the current link survives', async () => {
    await verifiedBuild(SHA);
    await symlink(SHA, join(root, 'current'));
    await symlink(SHA, join(root, '.current.1234.abc.tmp'));
    const result = await store.removeOrphanCurrentTemps({ root });
    expect(result).toEqual({ outcome: 'cleaned', removed: 1, findings: 0 });
    expect(await lstat(join(root, 'current'))).toBeTruthy();
    expect(await lstat(join(root, SHA))).toBeTruthy();
    expect(await readdir(root)).toEqual([SHA, 'current']);
  });

  it('a build directory and the current link are never removed; a temp-named directory is reported, not removed', async () => {
    await verifiedBuild(SHA);
    await symlink(SHA, join(root, 'current'));
    // A temp-named directory (not a link) is a finding: reported, never removed.
    await mkdir(join(root, '.current.5678.def.tmp'));
    const result = await store.removeOrphanCurrentTemps({ root });
    expect(result).toEqual({ outcome: 'cleaned', removed: 0, findings: 1 });
    expect(await lstat(join(root, 'current'))).toBeTruthy();
    expect(await lstat(join(root, SHA))).toBeTruthy();
    expect(await lstat(join(root, '.current.5678.def.tmp'))).toBeTruthy();
  });

  it('an unreadable root is reported as unknown, never as empty', async () => {
    // A root that is a file, not a directory: the read fails, the result is unknown.
    const filePath = join(root, 'not-a-directory');
    await writeFile(filePath, 'x');
    expect(await store.removeOrphanCurrentTemps({ root: filePath })).toEqual({ outcome: 'unknown' });
  });

  it('the cleanup is idempotent', async () => {
    await verifiedBuild(SHA);
    await symlink(SHA, join(root, 'current'));
    await symlink(SHA, join(root, '.current.1111.111111.tmp'));
    const first = await store.removeOrphanCurrentTemps({ root });
    expect(first).toEqual({ outcome: 'cleaned', removed: 1, findings: 0 });
    const second = await store.removeOrphanCurrentTemps({ root });
    expect(second).toEqual({ outcome: 'cleaned', removed: 0, findings: 0 });
    expect(await readdir(root)).toEqual([SHA, 'current']);
  });

  it('a failed or throwing fence stops the pass and removes nothing (an in-flight link is never deleted)', async () => {
    await verifiedBuild(SHA);
    await symlink(SHA, join(root, 'current'));
    await symlink(SHA, join(root, '.current.inflight.tmp'));
    expect(await store.removeOrphanCurrentTemps({ root, fence: async () => false })).toEqual({ outcome: 'unknown' });
    expect(
      await store.removeOrphanCurrentTemps({
        root,
        fence: async () => {
          throw new Error('lease lost');
        },
      }),
    ).toEqual({ outcome: 'unknown' });
    expect(await readdir(root)).toEqual(['.current.inflight.tmp', SHA, 'current']);
    expect(await store.removeOrphanCurrentTemps({ root, fence: async () => true })).toEqual({
      outcome: 'cleaned',
      removed: 1,
      findings: 0,
    });
  });
});

describe('staged driver binding files', () => {
  const OLD_NAME = '.release-driver.0123456789abcdef.tmp';
  const FRESH_NAME = '.release-driver.fedcba9876543210.tmp';
  const STATE_DIR = '/srv/fleet/state';

  async function age(name: string, minutes: number): Promise<void> {
    const then = new Date(Date.now() - minutes * 60_000);
    await utimes(join(root, name), then, then);
  }

  function failure(code: string): Error {
    return Object.assign(new Error(code), { code });
  }

  /** The real calls, recorded in order; `failOn` makes the sync of one path throw. */
  function recordingStore(calls: string[], failOn?: (file: string) => boolean, code = 'EIO'): ReleaseStoreAdapter {
    return new ReleaseStoreAdapter({
      open: (async (file: string, flags: string) => {
        const handle = await open(file, flags);
        const label = file === root ? 'directory' : 'staged';
        return {
          close: () => handle.close(),
          sync: async () => {
            calls.push(`sync ${label}`);
            if (failOn?.(file)) throw failure(code);
            await handle.sync();
          },
        };
      }) as unknown as typeof open,
      link: async (from, to) => {
        calls.push('link');
        await link(from, to);
      },
    });
  }

  it('prune removes a staged binding file older than ten minutes', async () => {
    await writeFile(join(root, OLD_NAME), STATE_DIR);
    await age(OLD_NAME, 11);
    expect(await store.prune({ root, keep: 2 })).toEqual({ outcome: 'pruned', removed: [] });
    expect(await readdir(root)).toEqual([]);
  });

  it('prune keeps a staged binding file younger than ten minutes', async () => {
    await writeFile(join(root, FRESH_NAME), STATE_DIR);
    await age(FRESH_NAME, 9);
    expect(await store.prune({ root, keep: 2 })).toEqual({ outcome: 'pruned', removed: [] });
    expect(await readdir(root)).toEqual([FRESH_NAME]);
  });

  it('prune keeps an old folder and an old link that carry a staged binding name', async () => {
    await mkdir(join(root, OLD_NAME));
    await age(OLD_NAME, 11);
    await symlink('missing', join(root, FRESH_NAME));
    const later = Date.now() + 3_600_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(await store.prune({ root, keep: 2 })).toEqual({ outcome: 'pruned', removed: [] });
    expect(await readdir(root)).toEqual([OLD_NAME, FRESH_NAME]);
  });

  it('prune answers unreadable when an old staged binding file cannot be removed', async () => {
    await writeFile(join(root, OLD_NAME), STATE_DIR);
    await age(OLD_NAME, 11);
    const failing = new ReleaseStoreAdapter({
      rm: async () => {
        throw failure('EACCES');
      },
    });
    expect(await failing.prune({ root, keep: 2 })).toEqual({ outcome: 'unreadable', removed: [] });
    expect(await readdir(root)).toEqual([OLD_NAME]);
  });

  it('a binding is synced before it is linked and the directory is synced after', async () => {
    const calls: string[] = [];
    const result = await recordingStore(calls).bindDriver({ root, stateDir: STATE_DIR });
    expect(result).toEqual({ outcome: 'bound', stateDir: STATE_DIR });
    expect(calls).toEqual(['sync staged', 'link', 'sync directory']);
  });

  it('a failed sync of the staged file leaves no binding and no staged file', async () => {
    const failing = recordingStore([], (file) => file !== root);
    expect(await failing.bindDriver({ root, stateDir: STATE_DIR })).toEqual({ outcome: 'unreadable' });
    expect(await readdir(root)).toEqual([]);
  });

  it('a failed sync of the directory reports a failure and keeps the whole binding', async () => {
    const failing = recordingStore([], (file) => file === root);
    expect(await failing.bindDriver({ root, stateDir: STATE_DIR })).toEqual({ outcome: 'unreadable' });
    expect(await readdir(root)).toEqual(['.release-driver']);
    expect(await readFile(join(root, '.release-driver'), 'utf8')).toBe(STATE_DIR);
    const bound = { outcome: 'bound', stateDir: STATE_DIR };
    expect(await store.bindDriver({ root, stateDir: STATE_DIR })).toEqual(bound);
    expect(await store.bindDriver({ root, stateDir: '/srv/fleet/other' })).toEqual(bound);
    expect(await readFile(join(root, '.release-driver'), 'utf8')).toBe(STATE_DIR);
  });

  it('a repeated bind answers bound only after the directory sync succeeds', async () => {
    let failures = 2;
    const flaky = recordingStore([], (file) => file === root && failures-- > 0);
    const bind = () => flaky.bindDriver({ root, stateDir: STATE_DIR });
    expect(await bind()).toEqual({ outcome: 'unreadable' });
    expect(await bind()).toEqual({ outcome: 'unreadable' });
    expect(await readFile(join(root, '.release-driver'), 'utf8')).toBe(STATE_DIR);
    expect(await bind()).toEqual({ outcome: 'bound', stateDir: STATE_DIR });
    expect(await readdir(root)).toEqual(['.release-driver']);
  });

  it('a binding read answers bound only when the directory sync succeeds', async () => {
    expect(await store.bindDriver({ root, stateDir: STATE_DIR })).toMatchObject({ outcome: 'bound' });
    const failing = recordingStore([], (file) => file === root);
    expect(await failing.readDriverBinding({ root })).toEqual({ outcome: 'unreadable' });
    expect(await store.readDriverBinding({ root })).toEqual({ outcome: 'bound', stateDir: STATE_DIR });
    expect(await readdir(root)).toEqual(['.release-driver']);
  });

  it('a repeated operation start is resumed only after the directory sync succeeds', async () => {
    let failures = 2;
    const flaky = recordingStore([], (file) => file === join(root, '.release-ops') && failures-- > 0);
    const opId = '1'.repeat(32);
    const begin = () =>
      flaky.beginOperation({ root, action: 'swap', sha: 'a'.repeat(40), opId, nowIso: '2026-11-01T09:00:00.000Z' });
    expect(await begin()).toEqual({ outcome: 'unreadable' });
    expect(await begin()).toEqual({ outcome: 'unreadable' });
    expect(await begin()).toEqual({ outcome: 'resumed', opId });
  });

  it('a refused directory sync is reported as a failure', async () => {
    const refused = recordingStore([], (file) => file === root, 'EPERM');
    expect(await refused.bindDriver({ root, stateDir: STATE_DIR })).toEqual({ outcome: 'unreadable' });
  });

  it('a platform that cannot sync a directory still binds', async () => {
    const unsupported = recordingStore([], (file) => file === root, 'EINVAL');
    expect(await unsupported.bindDriver({ root, stateDir: STATE_DIR })).toEqual({ outcome: 'bound', stateDir: STATE_DIR });
    expect(await readdir(root)).toEqual(['.release-driver']);
  });
});
