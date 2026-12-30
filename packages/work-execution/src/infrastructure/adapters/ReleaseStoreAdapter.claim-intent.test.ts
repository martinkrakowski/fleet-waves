import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReleaseStoreAdapter } from './ReleaseStoreAdapter.adapter.js';

const SHA = 'a'.repeat(40);
const OP_ID = '1'.repeat(32);
const NOW = '2026-11-26T08:30:00Z';

describe('ReleaseStoreAdapter claim and intent', () => {
  let root: string;
  let ops: string;
  const store = new ReleaseStoreAdapter();

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-release-claim-'));
    ops = path.join(root, '.release-ops');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  function begin(overrides: { sha?: string; nowIso?: string; opId?: string } = {}) {
    return store.beginOperation({ root, action: 'install', sha: SHA, opId: OP_ID, nowIso: NOW, ...overrides });
  }

  it('concurrent takeClaim on a stale claim grants at most one caller', async () => {
    const claim = path.join(ops, `install-${SHA}.claim`);
    await fs.mkdir(ops, { recursive: true });
    await fs.writeFile(claim, '2026-01-01T00:00:00Z');

    const realRm = fs.rm.bind(fs);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let stalled!: () => void;
    const reachedRemoval = new Promise<void>((resolve) => (stalled = resolve));
    let held = false;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === claim && !held) {
        held = true;
        stalled();
        await released;
      }
      return realRm(target, options);
    });

    const first = begin();
    await reachedRemoval;
    const second = begin();
    // Give the second caller room to finish while the first is stalled.
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 300))]);
    release();

    const outcomes = (await Promise.all([first, second])).map((result) => result.outcome);
    expect(outcomes.filter((outcome) => outcome === 'busy')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'started' || outcome === 'resumed')).toHaveLength(1);
  });

  it('beginOperation leaves no empty intent when staging fails before link', async () => {
    const realWrite = fs.writeFile.bind(fs);
    let failed = false;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      if (failed || String(target).endsWith('.lock')) {
        return realWrite(target, data, options);
      }
      failed = true;
      await realWrite(target, '', { flag: 'wx' });
      throw new Error('interrupted');
    });

    await expect(begin()).resolves.toEqual({ outcome: 'unreadable' });
    expect(await fs.readdir(ops)).toEqual([]);
    await expect(begin()).resolves.toEqual({ outcome: 'started', opId: OP_ID });
  });

  it('beginOperation returns busy on lock timeout and unreadable on corrupted existing intent', async () => {
    await fs.mkdir(ops, { recursive: true });
    await fs.writeFile(path.join(ops, `install-${SHA}.claim.lock`), 'held elsewhere');

    const startedAt = Date.now();
    await expect(begin()).resolves.toEqual({ outcome: 'busy' });
    // The wait for the lock is one second; the rest is room for a busy host.
    expect(Date.now() - startedAt).toBeLessThan(10_000);

    await fs.writeFile(path.join(ops, `install-${SHA}.intent`), '');
    await expect(begin()).resolves.toEqual({ outcome: 'unreadable' });
  });

  it('beginOperation returns unreadable for a malformed sha, nowIso or opId and writes nothing', async () => {
    for (const overrides of [{ sha: 'abc' }, { nowIso: 'yesterday' }, { opId: '../x' }]) {
      await expect(begin(overrides)).resolves.toEqual({ outcome: 'unreadable' });
    }
    expect(await fs.readdir(root)).toEqual([]);
  });
});
