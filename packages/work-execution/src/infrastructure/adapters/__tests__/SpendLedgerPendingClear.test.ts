import { createHash } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SpendLedgerRow } from '../../../domain/spend-ledger.js';
import { SpendLedgerFileAdapter } from '../SpendLedgerFileAdapter.adapter.js';
import { armSpendPending } from '../spend-pending.js';

const MONTH = '2026-11';
const ROW: SpendLedgerRow = {
  attemptId: 'attempt-1',
  workOrderId: 'wo-1',
  runId: null,
  seatId: null,
  seatRole: null,
  provider: 'openai',
  model: 'openai/gpt-6-luna',
  month: MONTH,
  tokensInput: 10,
  tokensOutput: 5,
  tokensReasoning: null,
  tokensCacheRead: null,
  tokensCacheWrite: null,
  costUsd: 0.01,
  costBasis: 'metered',
  recordedAtIso: '2026-11-16T09:05:00.000Z',
};

const dirs: string[] = [];

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spend-clear-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

const entryName = (id: string): string => createHash('sha256').update(id).digest('hex');
const pendingDir = (stateDir: string): string =>
  join(stateDir, 'telemetry', `spend-ledger-${MONTH}.pending`);

/** Make a marker old enough to be cleared. */
async function age(stateDir: string, id: string): Promise<void> {
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await utimes(join(pendingDir(stateDir), entryName(id)), old, old);
}

/** Fail the first `count` opens of the month's temporary file. */
function failMonthWrites(count: number): { readonly failed: () => number } {
  const realOpen = fsPromises.open.bind(fsPromises);
  let failed = 0;
  vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const path = String(args[0]);
    if (failed < count && path.includes(`${MONTH}.jsonl.`) && path.endsWith('.tmp')) {
      failed += 1;
      throw new Error('injected write failure');
    }
    return realOpen(...args);
  });
  return { failed: () => failed };
}

describe('SpendLedgerFileAdapter append retry', () => {
  it('stores the row when a later try succeeds, and leaves no marker', async () => {
    const stateDir = await tempStateDir();
    const injected = failMonthWrites(2);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'appended' });
    expect(injected.failed()).toBe(2);
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
  });

  it('gives up after three tries and keeps the marker', async () => {
    const stateDir = await tempStateDir();
    const injected = failMonthWrites(10);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(injected.failed()).toBe(3);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });
});

describe('SpendLedgerFileAdapter a row that cannot be written as a line', () => {
  it('keeps the marker of the refused append', async () => {
    const stateDir = await tempStateDir();
    const real = JSON.stringify;
    // No row the reader accepts gets here, so the serialiser is made to fail.
    vi.spyOn(JSON, 'stringify').mockImplementation(((...args: Parameters<typeof real>) =>
      typeof args[0] === 'object' && args[0] !== null && 'attemptId' in args[0]
        ? undefined
        : real(...args)) as typeof JSON.stringify);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'invalid-row' });
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });
});

describe('SpendLedgerFileAdapter append durability', () => {
  /** Fail every sync of the telemetry directory once the month file is renamed into place. */
  function failMonthDirectorySync(stateDir: string): () => void {
    const directory = join(stateDir, 'telemetry');
    const month = join(directory, `spend-ledger-${MONTH}.jsonl`);
    const realOpen = fsPromises.open.bind(fsPromises);
    let failing = true;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) === directory) {
        const realSync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (failing && (await fsPromises.stat(month).catch(() => null)) !== null) {
            throw new Error('injected sync failure');
          }
          await realSync();
        };
      }
      return handle;
    });
    return () => {
      failing = false;
    };
  }

  it('keeps the marker while the stored row cannot be synced', async () => {
    const stateDir = await tempStateDir();
    const restore = failMonthDirectorySync(stateDir);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
    restore();
    expect(await adapter.append(ROW)).toEqual({ outcome: 'duplicate' });
    expect(await readdir(pendingDir(stateDir))).toEqual([]);
  });

  it('records a gap when a removed marker cannot be written again', async () => {
    const stateDir = await tempStateDir();
    const marker = join(pendingDir(stateDir), entryName('attempt-1'));
    const realOpen = fsPromises.open.bind(fsPromises);
    let removed = false;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const path = String(args[0]);
      if (path.includes(`${MONTH}.jsonl.`) && path.endsWith('.tmp')) {
        removed = true;
        await unlink(marker).catch(() => undefined);
        throw new Error('injected write failure');
      }
      if (removed && path === marker) {
        throw new Error('injected arm failure');
      }
      return realOpen(...args);
    });
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'store-unreadable' });
    expect(await readdir(pendingDir(stateDir))).toEqual([]);
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
  });
});

describe('SpendLedgerFileAdapter held gaps', () => {
  /**
   * Refuse every month write, remove the markers of `ids` during it and refuse
   * to create them again, until the returned call lets the disk write.
   */
  function refuseWrites(stateDir: string, ids: readonly string[]): () => void {
    const markers = ids.map((id) => join(pendingDir(stateDir), entryName(id)));
    const refused = new Set<string>();
    const realOpen = fsPromises.open.bind(fsPromises);
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const path = String(args[0]);
      if (path.includes(`${MONTH}.jsonl.`) && path.endsWith('.tmp')) {
        for (const marker of markers) {
          await unlink(marker).then(
            () => refused.add(marker),
            () => undefined,
          );
        }
        throw new Error('injected write failure');
      }
      if (refused.has(path)) {
        throw new Error('injected arm failure');
      }
      return realOpen(...args);
    });
    return () => spy.mockRestore();
  }

  async function holdGaps(stateDir: string, ids: readonly string[]): Promise<() => void> {
    const restore = refuseWrites(stateDir, ids);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    for (const attemptId of ids) {
      await adapter.append({ ...ROW, attemptId });
    }
    expect(await readdir(pendingDir(stateDir))).toEqual([]);
    return restore;
  }

  /** An adapter of a module loaded again, so that nothing is held in memory. */
  async function restarted(stateDir: string): Promise<SpendLedgerFileAdapter> {
    vi.resetModules();
    const loaded = await import('../SpendLedgerFileAdapter.adapter.js');
    return new loaded.SpendLedgerFileAdapter({ stateDir });
  }

  it('a held gap gets its marker at the next call and is still known after a restart', async () => {
    const asked = await tempStateDir();
    (await holdGaps(asked, ['attempt-1']))();
    expect(await new SpendLedgerFileAdapter({ stateDir: asked }).hasGap(MONTH, [])).toBe(true);
    expect(await (await restarted(asked)).hasGap(MONTH, [])).toBe(true);

    const appended = await tempStateDir();
    (await holdGaps(appended, ['attempt-1']))();
    const other = new SpendLedgerFileAdapter({ stateDir: appended });
    expect(await other.append({ ...ROW, attemptId: 'attempt-2' })).toEqual({ outcome: 'appended' });
    expect(await readdir(pendingDir(appended))).toEqual([entryName('attempt-1')]);
    expect(await (await restarted(appended)).hasGap(MONTH, [])).toBe(true);
  });

  it('keeps a held gap while its marker cannot be written', async () => {
    const stateDir = await tempStateDir();
    const restore = await holdGaps(stateDir, ['attempt-1']);
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await readdir(pendingDir(stateDir))).toEqual([]);
    restore();
    expect(await adapter.hasGap(MONTH, [])).toBe(true);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  it('forgets a held gap once its own append stores the row', async () => {
    const stateDir = await tempStateDir();
    (await holdGaps(stateDir, ['attempt-1']))();
    const marker = join(pendingDir(stateDir), entryName('attempt-1'));
    const realOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === marker) {
        throw new Error('injected arm failure');
      }
      return realOpen(...args);
    });
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'appended' });
    expect(await adapter.hasGap(MONTH, [])).toBe(false);
  });

  it('writes at most 32 held markers at a call, the oldest first', async () => {
    const stateDir = await tempStateDir();
    const ids = Array.from({ length: 33 }, (_, index) => `attempt-${index}`);
    (await holdGaps(stateDir, ids))();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    await adapter.hasGap(MONTH, []);
    expect((await readdir(pendingDir(stateDir))).sort()).toEqual(ids.slice(0, 32).map(entryName).sort());
    await adapter.hasGap(MONTH, []);
    expect(await readdir(pendingDir(stateDir))).toHaveLength(33);
  }, 60_000);
});

describe('SpendLedgerFileAdapter refusals that may or may not pass', () => {
  /** Count the lock openings, and keep the lock of a live process for the first `held` of them. */
  async function holdLock(stateDir: string, held: number): Promise<{ readonly tries: () => number }> {
    const lock = join(stateDir, 'telemetry', `spend-ledger-${MONTH}.jsonl.lock`);
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: 'held', time: Date.now() }));
    const realMkdir = fsPromises.mkdir.bind(fsPromises);
    let tries = 0;
    vi.spyOn(fsPromises, 'mkdir').mockImplementation((async (...args: Parameters<typeof realMkdir>) => {
      if (String(args[0]) === join(stateDir, 'telemetry')) {
        tries += 1;
        if (tries > held) {
          await rm(lock, { force: true });
        }
      }
      return realMkdir(...args);
    }) as typeof fsPromises.mkdir);
    return { tries: () => tries };
  }

  it('tries again after a lock timeout and stores the row', async () => {
    const stateDir = await tempStateDir();
    const lock = await holdLock(stateDir, 1);
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 40 });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'appended' });
    expect(lock.tries()).toBeGreaterThan(1);
    expect(await adapter.readMonth(MONTH)).toEqual({ outcome: 'read', rows: [ROW] });
  });

  it('keeps the marker when every try meets a lock timeout', async () => {
    const stateDir = await tempStateDir();
    const lock = await holdLock(stateDir, Number.POSITIVE_INFINITY);
    const adapter = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 40 });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
    expect(lock.tries()).toBe(3);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  it('does not try again after a refusal that cannot pass', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir, maxRows: 0 });
    const realOpen = fsPromises.open.bind(fsPromises);
    const month = join(stateDir, 'telemetry', `spend-ledger-${MONTH}.jsonl`);
    let reads = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === month) {
        reads += 1;
      }
      return realOpen(...args);
    });
    expect(await adapter.append(ROW)).toEqual({ outcome: 'refused', reason: 'ledger-budget-exhausted' });
    expect(reads).toBe(1);
  });
});

describe('SpendLedgerFileAdapter pending list and clear', () => {
  it('says that a listing of more than 1,000 entries was cut', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    const names = Array.from({ length: 1_001 }, (_, index) => entryName(`attempt-${index}`));
    await Promise.all(names.map((name) => writeFile(join(pendingDir(stateDir), name), '')));
    const listed = await new SpendLedgerFileAdapter({ stateDir }).listPending(MONTH);
    expect(listed).toMatchObject({ outcome: 'listed', truncated: true, otherEntries: 0 });
    expect(listed.outcome === 'listed' && listed.entries.length).toBe(1_000);
  });

  it('does not read the month when there is no marker', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    await adapter.append(ROW);
    const read = vi.spyOn(adapter, 'readMonth');
    expect(await adapter.listPending(MONTH)).toMatchObject({ entries: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps a recent marker, including an old one armed again', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    const recent = { outcome: 'refused', reason: 'recent-marker' };
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'), { allowUnrecorded: true })).toEqual(recent);
    await age(stateDir, 'attempt-1');
    failMonthWrites(10);
    await adapter.append(ROW);
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'), { allowUnrecorded: true })).toEqual(recent);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  const cleared = async (stateDir: string): Promise<unknown[]> =>
    (await readFile(join(stateDir, 'telemetry', `spend-ledger-${MONTH}.cleared.jsonl`), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);

  it('clears a marker without a stored row only when allowed, and records each clear', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    await adapter.append(ROW);
    for (const id of ['attempt-1', 'attempt-2']) {
      await writeFile(join(pendingDir(stateDir), entryName(id)), '');
      await age(stateDir, id);
    }
    expect(await adapter.clearPending(MONTH, entryName('attempt-2'))).toEqual({
      outcome: 'refused',
      reason: 'unrecorded-row',
    });
    expect(await adapter.hasGap(MONTH, ['attempt-1'])).toBe(true);
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'))).toEqual({ outcome: 'cleared' });
    expect(await adapter.clearPending(MONTH, entryName('attempt-2'), { allowUnrecorded: true })).toEqual({
      outcome: 'cleared',
    });
    expect(await cleared(stateDir)).toEqual([
      { marker: entryName('attempt-1'), recorded: true, clearedAtIso: expect.any(String) },
      { marker: entryName('attempt-2'), recorded: false, clearedAtIso: expect.any(String) },
    ]);
  });

  it('keeps the marker when the clear cannot be recorded', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await mkdir(join(stateDir, 'telemetry', `spend-ledger-${MONTH}.cleared.jsonl`));
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    await age(stateDir, 'attempt-1');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'), { allowUnrecorded: true })).toEqual({
      outcome: 'refused',
      reason: 'store-unreadable',
    });
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  it('keeps a marker armed while two clears of it overlap', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    await age(stateDir, 'attempt-1');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    const clear = () => adapter.clearPending(MONTH, entryName('attempt-1'), { allowUnrecorded: true });
    const realLstat = fsPromises.lstat.bind(fsPromises);
    let judged = 0;
    let second: Promise<unknown> = Promise.resolve();
    let secondJudging = (): void => undefined;
    let firstDone = (): void => undefined;
    const reached = new Promise<void>((resolve) => (secondJudging = resolve));
    const done = new Promise<void>((resolve) => (firstDone = resolve));
    vi.spyOn(fsPromises, 'lstat').mockImplementation((async (path: string) => {
      const stat = await realLstat(path);
      if (!path.includes(entryName('attempt-1'))) {
        return stat;
      }
      judged += 1;
      if (judged === 1) {
        await armSpendPending(stateDir, MONTH, 'attempt-1');
        second = clear();
        // A second clear that has to wait never gets here before the first ends.
        await Promise.race([reached, new Promise((resolve) => setTimeout(resolve, 300))]);
      } else if (judged === 2) {
        secondJudging();
        await done;
      }
      return stat;
    }) as typeof fsPromises.lstat);
    await clear();
    firstDone();
    await second;
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  it('keeps a marker armed while it is being cleared', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    await age(stateDir, 'attempt-1');
    const realLstat = fsPromises.lstat.bind(fsPromises);
    let armed: boolean | null = null;
    vi.spyOn(fsPromises, 'lstat').mockImplementation((async (path: string) => {
      const stat = await realLstat(path);
      if (armed === null && path.includes(entryName('attempt-1'))) {
        armed = await armSpendPending(stateDir, MONTH, 'attempt-1');
      }
      return stat;
    }) as typeof fsPromises.lstat);
    await new SpendLedgerFileAdapter({ stateDir }).clearPending(MONTH, entryName('attempt-1'), {
      allowUnrecorded: true,
    });
    expect(armed).toBe(true);
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-1')]);
  });

  it('lists markers, says which are stored, and counts other entries', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    await adapter.append(ROW);
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    await writeFile(join(pendingDir(stateDir), entryName('attempt-2')), '');
    await writeFile(join(pendingDir(stateDir), 'stray'), '');
    const listed = await adapter.listPending(MONTH);
    const expected = [
      { marker: entryName('attempt-1'), recorded: true },
      { marker: entryName('attempt-2'), recorded: false },
    ].sort((a, b) => (a.marker < b.marker ? -1 : 1));
    expect(listed).toEqual({ outcome: 'listed', entries: expected, otherEntries: 1, truncated: false });
  });

  it('says recorded is unknown when the month cannot be read', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(stateDir, 'telemetry', `spend-ledger-${MONTH}.jsonl`), 'no header');
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    expect(await new SpendLedgerFileAdapter({ stateDir }).listPending(MONTH)).toMatchObject({
      entries: [{ marker: entryName('attempt-1'), recorded: null }],
    });
  });

  it('lists nothing for a month without markers and creates nothing', async () => {
    const stateDir = await tempStateDir();
    expect(await new SpendLedgerFileAdapter({ stateDir }).listPending(MONTH)).toEqual({
      outcome: 'listed',
      entries: [],
      otherEntries: 0,
      truncated: false,
    });
    expect(await readdir(stateDir)).toEqual([]);
  });

  it('clears only the named marker', async () => {
    const stateDir = await tempStateDir();
    await mkdir(pendingDir(stateDir), { recursive: true });
    await writeFile(join(pendingDir(stateDir), entryName('attempt-1')), '');
    await writeFile(join(pendingDir(stateDir), entryName('attempt-2')), '');
    await age(stateDir, 'attempt-1');
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    const allow = { allowUnrecorded: true };
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'), allow)).toEqual({ outcome: 'cleared' });
    expect(await readdir(pendingDir(stateDir))).toEqual([entryName('attempt-2')]);
    expect(await adapter.clearPending(MONTH, entryName('attempt-1'), allow)).toEqual({ outcome: 'not-found' });
  });

  it('refuses a bad month, a bad marker and a missing state directory', async () => {
    const stateDir = await tempStateDir();
    const adapter = new SpendLedgerFileAdapter({ stateDir });
    expect(await adapter.listPending('../x')).toEqual({ outcome: 'refused', reason: 'invalid-month' });
    expect(await adapter.clearPending('2026-13', entryName('a'))).toEqual({ outcome: 'refused', reason: 'invalid-month' });
    expect(await adapter.clearPending(MONTH, '../../x')).toEqual({ outcome: 'refused', reason: 'invalid-marker' });
    const memory = new SpendLedgerFileAdapter();
    expect(await memory.listPending(MONTH)).toEqual({ outcome: 'refused', reason: 'no-state-directory' });
    expect(await memory.clearPending(MONTH, entryName('a'))).toEqual({ outcome: 'refused', reason: 'no-state-directory' });
  });
});
