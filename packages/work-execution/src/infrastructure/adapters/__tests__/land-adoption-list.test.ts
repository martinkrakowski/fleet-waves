import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LandAdoptionFileRepositoryAdapter } from '../LandAdoptionFileRepositoryAdapter.adapter.js';
import { LAND_ADOPTION_LIST_MAX_RECORDS, LandAdoptionListAdapter } from '../LandAdoptionListAdapter.adapter.js';

const isProxy = (value: unknown): boolean => types.isProxy(value);
const DIGEST = 'b'.repeat(64);
const OTHER = 'd'.repeat(64);
const HEAD = 'a'.repeat(40);

function rec(pullRequest: number, overrides: Record<string, unknown> = {}): never {
  return {
    schemaVersion: 1, repositoryDigest: DIGEST, pullRequest, baseBranch: 'main', tier: 2, reviewedHeadOid: HEAD,
    receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T11:00:00.000Z', status: 'adopted', mode: 'shadow', ...overrides,
  } as never;
}

describe('LandAdoptionListAdapter', () => {
  let dir: string;
  let store: string;
  const list = (request: unknown = { repositoryDigest: DIGEST }, extra: Record<string, unknown> = {}) =>
    new LandAdoptionListAdapter({ stateDir: dir, isProxy, ...extra }).list(request as never);
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'land-list-'));
    store = path.join(dir, 'land-adoptions');
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('lists no records for an absent store and creates nothing', async () => {
    expect(await list()).toEqual({ outcome: 'found', records: [] });
    await expect(fs.stat(store)).rejects.toThrow();
  });

  it('lists no records without a state directory', async () => {
    expect(await new LandAdoptionListAdapter({ isProxy }).list({ repositoryDigest: DIGEST })).toEqual({ outcome: 'found', records: [] });
  });

  it('lists only the requested repository, sorted, and ignores lock files', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await repo.put({ record: rec(2) });
    await repo.put({ record: rec(1) });
    await repo.put({ record: rec(7, { repositoryDigest: OTHER }) });
    await fs.writeFile(path.join(store, `${DIGEST}-1.json.lock`), '');
    const result = await list();
    expect(result.outcome).toBe('found');
    expect(result.outcome === 'found' && result.records.map((r) => r.pullRequest)).toEqual([1, 2]);
  });

  it('writes nothing: the directory listing and file bytes are unchanged by a list', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await repo.put({ record: rec(1) });
    const before = await Promise.all((await fs.readdir(store)).map(async (n) => [n, await fs.readFile(path.join(store, n), 'utf8')]));
    await list();
    const after = await Promise.all((await fs.readdir(store)).map(async (n) => [n, await fs.readFile(path.join(store, n), 'utf8')]));
    expect(after).toEqual(before);
  });

  it('a symlinked store directory is unavailable, never an empty list', async () => {
    const real = await fs.mkdtemp(path.join(os.tmpdir(), 'land-list-real-'));
    await fs.symlink(real, store);
    expect(await list()).toEqual({ outcome: 'unavailable', reason: 'store-unreadable' });
    await fs.rm(real, { recursive: true, force: true });
  });

  it('a store path that is a file is unavailable', async () => {
    await fs.writeFile(store, 'x');
    expect(await list()).toEqual({ outcome: 'unavailable', reason: 'store-unreadable' });
  });

  it.each([
    ['unreadable json', 'not json'],
    ['unknown version', JSON.stringify({ ...(rec(3) as object), schemaVersion: 99 })],
    ['a record under another name', JSON.stringify(rec(4))],
  ])('%s makes the whole list unavailable, never a partial list', async (_label, bytes) => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await repo.put({ record: rec(1) });
    await fs.writeFile(path.join(store, `${DIGEST}-3.json`), bytes);
    expect(await list()).toEqual({ outcome: 'unavailable', reason: 'record-unreadable' });
  });

  it('a symlinked record file is unavailable', async () => {
    const repo = new LandAdoptionFileRepositoryAdapter({ stateDir: dir, isProxy });
    await repo.put({ record: rec(1) });
    await fs.symlink(path.join(store, `${DIGEST}-1.json`), path.join(store, `${DIGEST}-5.json`));
    expect(await list()).toEqual({ outcome: 'unavailable', reason: 'record-unreadable' });
  });

  it('more entries than the cap is unavailable, never truncated', async () => {
    await fs.mkdir(store);
    for (let n = 1; n <= LAND_ADOPTION_LIST_MAX_RECORDS + 1; n += 1) {
      await fs.writeFile(path.join(store, `${DIGEST}-${n}.json`), '{}');
    }
    expect(await list()).toEqual({ outcome: 'unavailable', reason: 'too-many-records' });
  });

  it('refuses hostile and malformed requests', async () => {
    const hostile = [null, 'x', new Proxy({ repositoryDigest: DIGEST }, {}), { repositoryDigest: 'x' }, { repositoryDigest: DIGEST, extra: 1 },
      { repositoryDigest: DIGEST, deadlineIso: 'soon' }];
    for (const request of hostile) {
      expect(await list(request)).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    }
  });

  it('a deadline already reached is unavailable', async () => {
    const result = await list(
      { repositoryDigest: DIGEST, deadlineIso: '2026-12-12T11:00:00.000Z' },
      { nowIso: () => '2026-12-12T12:00:00.000Z' },
    );
    expect(result).toEqual({ outcome: 'unavailable', reason: 'deadline-exceeded' });
  });
});
