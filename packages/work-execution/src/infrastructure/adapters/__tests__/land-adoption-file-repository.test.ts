import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectSingleLandAdoption, LandAdoptionFileRepositoryAdapter, landAdoptionFileName } from '../LandAdoptionFileRepositoryAdapter.adapter.js';
import { withoutDiskFlushes } from './without-disk-flushes.js';

withoutDiskFlushes();

const isProxy = (value: unknown): boolean => types.isProxy(value);
const DIGEST = 'b'.repeat(64);
const HEAD = 'a'.repeat(40);
const KEY = { repositoryDigest: DIGEST, pullRequest: 12 };

function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1, repositoryDigest: DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2, reviewedHeadOid: HEAD,
    receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T11:00:00.000Z', status: 'adopted', ...overrides,
  };
}

function rec(overrides: Record<string, unknown> = {}): never {
  return raw(overrides) as never;
}

describe.each([['file', true], ['memory', false]])('LandAdoptionFileRepositoryAdapter (%s)', (_label, onDisk) => {
  let dir: string;
  const make = (extra: Record<string, unknown> = {}): LandAdoptionFileRepositoryAdapter =>
    new LandAdoptionFileRepositoryAdapter({ stateDir: onDisk ? dir : undefined, isProxy, ...extra });
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'land-adopt-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads missing, then saved, then exists without overwriting', async () => {
    const repo = make();
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
    expect((await repo.put({ record: rec() })).outcome).toBe('saved');
    expect((await repo.read(KEY)).status).toBe('ok');
    const again = await repo.put({ record: rec({ adopter: 'someone-else' }) });
    expect(again.outcome).toBe('exists');
    expect(again.outcome === 'exists' && again.record.adopter).toBe('orchestrator');
  });

  it('two racing puts yield one saved and one exists', async () => {
    const repo = make();
    const results = await Promise.all([repo.put({ record: rec() }), repo.put({ record: rec() })]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['exists', 'saved']);
  });

  it('refuses mode live and oversize before any write', async () => {
    const repo = make();
    expect(await repo.put({ record: rec({ mode: 'live' }) })).toEqual({ outcome: 'refused', reason: 'live-not-permitted' });
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
  });

  it('refuses a read-only store', async () => {
    expect(await make({ readOnly: true }).put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'read-only' });
  });

  it('update compares status, mode and head, and keeps identity fields', async () => {
    const repo = make();
    await repo.put({ record: rec() });
    const expected = { status: 'adopted', mode: null, reviewedHeadOid: HEAD } as const;
    const stale = rec({ status: 'review-stale', reReviewKind: 'luna-recheck' });
    expect((await repo.update({ key: KEY, expected: { ...expected, status: 'review-stale' }, next: stale })).outcome).toBe('conflict');
    expect((await repo.update({ key: KEY, expected: { ...expected, mode: 'shadow' }, next: stale })).outcome).toBe('conflict');
    expect(await repo.update({ key: KEY, expected, next: rec({ status: 'review-stale', reReviewKind: 'luna-recheck', adopter: 'x' }) }))
      .toEqual({ outcome: 'refused', reason: 'invalid-record' });
    expect(await repo.update({ key: KEY, expected, next: rec({ mode: 'live' }) })).toEqual({ outcome: 'refused', reason: 'live-not-permitted' });
    expect((await repo.update({ key: KEY, expected, next: stale })).outcome).toBe('saved');
    const after = await repo.read(KEY);
    expect(after.status === 'ok' && after.record.status).toBe('review-stale');
  });

  it('update on a missing record reports missing', async () => {
    const out = await make().update({
      key: KEY, expected: { status: 'adopted', mode: null, reviewedHeadOid: HEAD }, next: rec(),
    });
    expect(out.outcome).toBe('missing');
  });

  it('hostile requests are refused typed and write nothing', async () => {
    const repo = make();
    const proxy = new Proxy({ record: rec() }, {});
    const getter = { get record() { return rec(); } };
    for (const bad of [proxy, getter, null, [], { record: rec(), extra: 1 }, { record: raw({ pullRequest: 0 }) }]) {
      expect((await repo.put(bad as never)).outcome).toBe('refused');
    }
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
  });

  it('a bad key reads unreadable and builds no file name', async () => {
    const repo = make();
    for (const key of [{ repositoryDigest: '../x', pullRequest: 1 }, { repositoryDigest: DIGEST, pullRequest: -1 },
      { repositoryDigest: DIGEST, pullRequest: 1.5 }, null]) {
      expect(landAdoptionFileName(key)).toBeNull();
      expect(await repo.read(key as never)).toEqual({ status: 'unreadable' });
    }
  });

  it('refuses a record over the byte cap reached through reviewedPaths, before any write', async () => {
    const repo = make();
    const paths = Array.from({ length: 300 }, (_unused, index) => `${String(index).padStart(4, '0')}${'p'.repeat(4000)}`);
    expect(await repo.put({ record: rec({ reviewedPaths: paths }) })).toEqual({ outcome: 'refused', reason: 'record-too-large' });
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
  });

  it('update refuses a Proxy key, expected or next, and a past deadline, changing nothing', async () => {
    const repo = make();
    await repo.put({ record: rec() });
    const expected = { status: 'adopted', mode: null, reviewedHeadOid: HEAD } as const;
    const next = rec({ status: 'review-stale', reReviewKind: 'luna-recheck' });
    expect(await repo.update({ key: new Proxy({ ...KEY }, {}), expected, next } as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await repo.update({ key: KEY, expected: new Proxy({ ...expected }, {}), next } as never)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await repo.update({ key: KEY, expected, next: new Proxy(raw({ status: 'review-stale', reReviewKind: 'luna-recheck' }), {}) } as never))
      .toEqual({ outcome: 'refused', reason: 'invalid-record' });
    expect(await repo.update({ key: KEY, expected, next, deadlineIso: '2000-01-01T00:00:00.000Z' }))
      .toEqual({ outcome: 'refused', reason: 'deadline-exceeded' });
    const after = await repo.read(KEY);
    expect(after.status === 'ok' && after.record.status).toBe('adopted');
  });

  it('put with a deadline already passed is refused deadline-exceeded and writes nothing', async () => {
    const repo = make();
    expect(await repo.put({ record: rec(), deadlineIso: '2000-01-01T00:00:00.000Z' })).toEqual({ outcome: 'refused', reason: 'deadline-exceeded' });
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
  });
});

describe('LandAdoptionFileRepositoryAdapter on disk only', () => {
  let dir: string;
  const file = (): string => path.join(dir, 'land-adoptions', `${DIGEST}-12.json`);
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'land-adopt-'));
    await fs.mkdir(path.join(dir, 'land-adoptions'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('classifies unreadable, unknown-version and oversize files and never overwrites them', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await fs.writeFile(file(), '{not json');
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readFile(file(), 'utf8')).toBe('{not json');
    await fs.writeFile(file(), JSON.stringify(raw({ schemaVersion: 9 })));
    expect(await repo.read(KEY)).toEqual({ status: 'unknown-version' });
    expect((await repo.put({ record: rec() })).outcome).toBe('refused');
    await fs.writeFile(file(), 'x'.repeat(1_048_577));
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
  });

  it('a symlink is unreadable, never missing', async () => {
    await fs.writeFile(path.join(dir, 'target.json'), JSON.stringify(raw()));
    await fs.symlink(path.join(dir, 'target.json'), file());
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
  });

  it('a file whose content names another key is unreadable', async () => {
    await fs.writeFile(file(), JSON.stringify(raw({ pullRequest: 13 })));
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
  });

  it('a held lock times out as a typed refusal, never missing', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await fs.writeFile(`${file()}.lock`, JSON.stringify({ pid: process.pid, nonce: 'n', host: 'h' }));
    const out = await repo.put({ record: rec(), deadlineIso: new Date(Date.now() + 300).toISOString() });
    expect(out).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
  });

  it('empty and truncated files are unreadable, and a put never overwrites them', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await fs.writeFile(file(), '');
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readFile(file(), 'utf8')).toBe('');
    const whole = JSON.stringify(raw(), null, 2);
    await fs.writeFile(file(), whole.slice(0, whole.length - 20));
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
    expect(await fs.readFile(file(), 'utf8')).toBe(whole.slice(0, whole.length - 20));
  });

  it('update on an unreadable or unknown-version file leaves its bytes unchanged', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    const expected = { status: 'adopted', mode: null, reviewedHeadOid: HEAD } as const;
    const next = rec({ status: 'review-stale', reReviewKind: 'luna-recheck' });
    await fs.writeFile(file(), '{broken');
    expect(await repo.update({ key: KEY, expected, next })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readFile(file(), 'utf8')).toBe('{broken');
    const future = JSON.stringify(raw({ schemaVersion: 9 }));
    await fs.writeFile(file(), future);
    expect(await repo.update({ key: KEY, expected, next })).toEqual({ outcome: 'refused', reason: 'unknown-version' });
    expect(await fs.readFile(file(), 'utf8')).toBe(future);
  });

  it('a put onto a symlink or a directory target is refused and the target stays untouched', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    const outside = path.join(dir, 'outside.json');
    await fs.writeFile(outside, 'untouched');
    await fs.symlink(outside, file());
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readFile(outside, 'utf8')).toBe('untouched');
    await fs.rm(file());
    await fs.mkdir(file());
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readdir(file())).toEqual([]);
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
  });

  it('a symlinked store directory is unreadable on read and refused on write, and is not followed', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, `${DIGEST}-12.json`), JSON.stringify(raw()));
    await fs.rm(path.join(dir, 'land-adoptions'), { recursive: true });
    await fs.symlink(elsewhere, path.join(dir, 'land-adoptions'));
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
    expect(await repo.put({ record: rec({ pullRequest: 13 }) })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await repo.update({
      key: KEY, expected: { status: 'adopted', mode: null, reviewedHeadOid: HEAD },
      next: rec({ status: 'review-stale', reReviewKind: 'luna-recheck' }),
    })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readdir(elsewhere)).toEqual([`${DIGEST}-12.json`]);
  });

  it('a store path that is a regular file is unreadable on read and refused on write', async () => {
    await fs.rm(path.join(dir, 'land-adoptions'), { recursive: true });
    await fs.writeFile(path.join(dir, 'land-adoptions'), 'not a directory');
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    expect(await repo.read(KEY)).toEqual({ status: 'unreadable' });
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    expect(await fs.readFile(path.join(dir, 'land-adoptions'), 'utf8')).toBe('not a directory');
  });

  it('an absent store directory reads missing and is created by the first put', async () => {
    await fs.rm(path.join(dir, 'land-adoptions'), { recursive: true });
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
    expect((await repo.put({ record: rec() })).outcome).toBe('saved');
    expect((await fs.lstat(path.join(dir, 'land-adoptions'))).isDirectory()).toBe(true);
    expect((await repo.read(KEY)).status).toBe('ok');
  });

  it('racing puts from two adapter instances yield one saved and one exists, with one stored record', async () => {
    const one = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    const two = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    const results = await Promise.all([one.put({ record: rec({ adopter: 'one' }) }), two.put({ record: rec({ adopter: 'two' }) })]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['exists', 'saved']);
    const saved = results.find((r) => r.outcome === 'saved');
    const stored = await one.read(KEY);
    expect(stored.status === 'ok' && stored.record.adopter).toBe(saved?.outcome === 'saved' ? saved.record.adopter : null);
  });

  it('a past deadline is refused deadline-exceeded even while the lock is held', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await fs.writeFile(`${file()}.lock`, JSON.stringify({ pid: process.pid, nonce: 'n', host: 'h' }));
    expect(await repo.put({ record: rec(), deadlineIso: '2000-01-01T00:00:00.000Z' })).toEqual({ outcome: 'refused', reason: 'deadline-exceeded' });
    expect(await repo.read(KEY)).toEqual({ status: 'missing' });
  });

  it('with no deadline a held lock is waited for about the default 10 s cap, then refused lock-timeout', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await fs.writeFile(`${file()}.lock`, JSON.stringify({ pid: process.pid, nonce: 'n', host: 'h' }));
    const started = Date.now();
    expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(14_000);
  }, 20_000);

  it('a stored record re-serialises byte-identically, with and without a mode', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    for (const [pullRequest, extra] of [[12, {}], [13, { mode: 'shadow' }]] as const) {
      await repo.put({ record: rec({ pullRequest, ...extra }) });
      const bytes = await fs.readFile(path.join(dir, 'land-adoptions', `${DIGEST}-${pullRequest}.json`), 'utf8');
      const read = await repo.read({ repositoryDigest: DIGEST, pullRequest });
      expect(read.status).toBe('ok');
      if (read.status === 'ok') {
        expect(`${JSON.stringify(read.record, null, 2)}\n`).toBe(bytes);
        expect(('mode' in read.record)).toBe(pullRequest === 13);
      }
    }
  });

  it('a symlink planted between the directory check and the mkdir is refused and not followed', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.rm(path.join(dir, 'land-adoptions'), { recursive: true });
    const original = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    const target = path.join(dir, 'land-adoptions');
    const spy = vi.spyOn(fs, 'mkdir').mockImplementation((async (...args: unknown[]) => {
      if (args[0] === target) await fs.symlink(elsewhere, target);
      return original(...args);
    }) as never);
    try {
      const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
      expect(await repo.put({ record: rec() })).toEqual({ outcome: 'refused', reason: 'unreadable' });
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it('read never writes or locks', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await repo.read(KEY);
    expect(await fs.readdir(path.join(dir, 'land-adoptions'))).toEqual([]);
  });

  it('state-check inspection maps versions', () => {
    expect(inspectSingleLandAdoption(raw(), isProxy).status).toBe('ok');
    expect(inspectSingleLandAdoption(raw({ schemaVersion: 9 }), isProxy).status).toBe('unknown-version');
    expect(inspectSingleLandAdoption('x', isProxy).status).toBe('unreadable');
  });
});
