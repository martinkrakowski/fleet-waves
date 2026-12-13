import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CARRY_FIRST_SEEN_DIR, CarryFirstSeenFileAdapter } from '../CarryFirstSeenFileAdapter.adapter.js';

const DIGEST = 'b'.repeat(64);
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'c'.repeat(40);
const T1 = '2026-12-12T10:00:00.000Z';
const T2 = '2026-12-12T10:20:00.000Z';
const T3 = '2026-12-12T10:40:00.000Z';
const key = (headOid = HEAD_A) => ({ repositoryDigest: DIGEST, pullRequest: 7, headOid });

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function stateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cfs-'));
  dirs.push(dir);
  return dir;
}

describe('CarryFirstSeenFileAdapter', () => {
  for (const mode of ['memory', 'file'] as const) {
    it(`${mode}: keeps the first observation of a head, restarts for a new head, forgets on clear`, async () => {
      const adapter = new CarryFirstSeenFileAdapter(mode === 'file' ? { stateDir: await stateDir() } : {});
      expect(await adapter.observe(key(), T1)).toEqual({ status: 'ok', firstSeenIso: T1 });
      expect(await adapter.observe(key(), T2)).toEqual({ status: 'ok', firstSeenIso: T1 });
      expect(await adapter.observe(key(HEAD_B), T3)).toEqual({ status: 'ok', firstSeenIso: T3 });
      expect(await adapter.observe(key(), T3)).toEqual({ status: 'ok', firstSeenIso: T3 });
      await adapter.clear({ repositoryDigest: DIGEST, pullRequest: 7 });
      expect(await adapter.observe(key(), T2)).toEqual({ status: 'ok', firstSeenIso: T2 });
    });
  }

  it('survives a new adapter on the same directory', async () => {
    const dir = await stateDir();
    await new CarryFirstSeenFileAdapter({ stateDir: dir }).observe(key(), T1);
    expect(await new CarryFirstSeenFileAdapter({ stateDir: dir }).observe(key(), T3)).toEqual({ status: 'ok', firstSeenIso: T1 });
  });

  it('refuses a malformed key or time as unavailable', async () => {
    const adapter = new CarryFirstSeenFileAdapter();
    expect(await adapter.observe({ ...key(), repositoryDigest: 'x' }, T1)).toEqual({ status: 'unavailable' });
    expect(await adapter.observe({ ...key(), pullRequest: 0 }, T1)).toEqual({ status: 'unavailable' });
    expect(await adapter.observe(key('zz'), T1)).toEqual({ status: 'unavailable' });
    expect(await adapter.observe(key(), 'yesterday')).toEqual({ status: 'unavailable' });
    expect(await adapter.observe(null as never, T1)).toEqual({ status: 'unavailable' });
  });

  it('an unreadable file is unavailable and is never overwritten', async () => {
    const dir = await stateDir();
    const store = path.join(dir, CARRY_FIRST_SEEN_DIR);
    await mkdir(store);
    const file = path.join(store, `${DIGEST}-7.json`);
    await writeFile(file, '{not json');
    const adapter = new CarryFirstSeenFileAdapter({ stateDir: dir });
    expect(await adapter.observe(key(), T1)).toEqual({ status: 'unavailable' });
    await adapter.clear({ repositoryDigest: DIGEST, pullRequest: 7 });
    expect((await readdir(store)).filter((name) => name.endsWith('.json'))).toEqual([`${DIGEST}-7.json`]);
  });

  it('a linked store directory is unavailable', async () => {
    const dir = await stateDir();
    const elsewhere = await stateDir();
    await symlink(elsewhere, path.join(dir, CARRY_FIRST_SEEN_DIR));
    expect(await new CarryFirstSeenFileAdapter({ stateDir: dir }).observe(key(), T1)).toEqual({ status: 'unavailable' });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('a read-only store never writes', async () => {
    const dir = await stateDir();
    expect(await new CarryFirstSeenFileAdapter({ stateDir: dir, readOnly: true }).observe(key(), T1)).toEqual({ status: 'unavailable' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('a failed clear is not trusted later: a stale file is ignored and a fresh clock starts', async () => {
    const dir = await stateDir();
    const adapter = new CarryFirstSeenFileAdapter({ stateDir: dir, remove: async () => { throw new Error('denied'); } });
    expect(await adapter.observe(key(), T1)).toEqual({ status: 'ok', firstSeenIso: T1 });
    await adapter.clear({ repositoryDigest: DIGEST, pullRequest: 7 });
    expect(await adapter.observe(key(), T3)).toEqual({ status: 'ok', firstSeenIso: T3 });
    expect(await adapter.observe(key(), '2026-12-12T11:00:00.000Z')).toEqual({ status: 'ok', firstSeenIso: T3 });
  });
});
