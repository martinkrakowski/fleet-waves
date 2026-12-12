import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileLockTimeoutError, withFileLock, writeJsonAtomically, type LockTakeoverInfo } from './file-store.js';

const DEAD_PID = 4242;
const HOST = 'test.host';
const BOOT = 'boot-current';
const HEX = '0123456789abcdef';
const probes = {
  hostTag: HOST,
  readBootId: (): string => BOOT,
  isPidAlive: (pid: number): boolean => pid !== DEAD_PID,
  bootStartMs: Date.now() - 3_600_000,
  timeoutMs: 300,
};

describe('withFileLock takeover of a gone holder (copy-parity suite)', () => {
  let dir: string;
  let lockPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lock-takeover-'));
    lockPath = path.join(dir, 'store.json.lock');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const json = (o: Record<string, unknown> = {}): string =>
    JSON.stringify({ pid: DEAD_PID, nonce: 'n', time: Date.now() - 5000, host: HOST, bootId: BOOT, ...o });

  async function refused(raw: string, reason: string, extra: Record<string, unknown> = {}): Promise<void> {
    await fs.writeFile(lockPath, raw, 'utf8');
    const critical = vi.fn();
    const error = await withFileLock(lockPath, critical, { ...probes, ...extra }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileLockTimeoutError);
    expect((error as FileLockTimeoutError).reason).toBe(reason);
    expect(critical).not.toHaveBeenCalled();
    expect(await fs.readFile(lockPath, 'utf8')).toBe(raw);
  }

  // red-first
  it('takes over a legacy host-tagged lock whose pid is gone on this host, and reports it', async () => {
    await fs.writeFile(lockPath, `${DEAD_PID}-${HEX}-${Date.now() - 5000}-${HOST}`, 'utf8');
    const seen: LockTakeoverInfo[] = [];
    await expect(
      withFileLock(lockPath, () => 'in', { ...probes, onTakeover: (i) => void seen.push(i) }),
    ).resolves.toBe('in');
    expect(seen).toEqual([
      expect.objectContaining({ deadPid: DEAD_PID, reason: 'dead-pid', format: 'legacy-host', lockPath }),
    ]);
  });

  // red-first
  it('takes over a new-format lock of an earlier boot even if the pid is in use', async () => {
    await fs.writeFile(lockPath, json({ pid: 7, bootId: 'boot-earlier' }), 'utf8');
    const seen: LockTakeoverInfo[] = [];
    await withFileLock(lockPath, () => undefined, { ...probes, onTakeover: (i) => void seen.push(i) });
    expect(seen[0]).toMatchObject({ deadPid: 7, reason: 'earlier-boot', format: 'json' });
  });

  // red-first
  it('without an observer the takeover is appended to <lock>.takeovers.jsonl', async () => {
    await fs.writeFile(lockPath, json(), 'utf8');
    await withFileLock(lockPath, () => undefined, probes);
    const lines = (await fs.readFile(`${lockPath}.takeovers.jsonl`, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ deadPid: DEAD_PID, reason: 'dead-pid' });
  });

  // red-first
  it('a legacy host-tagged lock written before this boot is taken over even if its pid is in use', async () => {
    const early = probes.bootStartMs - 11 * 60_000;
    await fs.writeFile(lockPath, `7-${HEX}-${early}-${HOST}`, 'utf8');
    const seen: LockTakeoverInfo[] = [];
    await withFileLock(lockPath, () => undefined, { ...probes, onTakeover: (i) => void seen.push(i) });
    expect(seen[0]).toMatchObject({ deadPid: 7, reason: 'earlier-boot' });
  });

  // red-first
  it('two contenders race on a dead legacy-host lock: never overlapping, exactly one takeover', async () => {
    // A legacy-host lock is taken over only by this code, so this test is red-first in every copy.
    await fs.writeFile(lockPath, `${DEAD_PID}-${HEX}-${Date.now() - 5000}-${HOST}`, 'utf8');
    const onTakeover = vi.fn();
    let active = 0;
    let max = 0;
    const critical = async (): Promise<void> => {
      active += 1;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 40));
      active -= 1;
    };
    await Promise.all([
      withFileLock(lockPath, critical, { ...probes, timeoutMs: 3000, onTakeover }),
      withFileLock(lockPath, critical, { ...probes, timeoutMs: 3000, onTakeover }),
    ]);
    expect(onTakeover).toHaveBeenCalledTimes(1);
    expect(max).toBe(1);
  });

  // red-first
  it('an observer that rejects asynchronously does not stop the acquisition or leave the lock', async () => {
    await fs.writeFile(lockPath, json(), 'utf8');
    const onTakeover = vi.fn(() => Promise.reject(new Error('observer failed')));
    await expect(withFileLock(lockPath, () => 'in', { ...probes, onTakeover })).resolves.toBe('in');
    expect(onTakeover).toHaveBeenCalledTimes(1);
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  // red-first
  it('refuses an implausible pid even from another boot', async () => {
    await refused(json({ pid: 9007199254740991, bootId: 'boot-earlier' }), 'malformed-lock');
  });

  // regression guards below
  it('refuses a host-less legacy lock with reason unattributed-legacy, however old', async () => {
    await refused(`${DEAD_PID}-${HEX}-${Date.now() - 86_400_000}`, 'unattributed-legacy');
  });

  it('refuses an empty lock with reason empty-lock', async () => {
    await refused('', 'empty-lock');
  });

  it('refuses a live holder (new and legacy format) with reason live-holder', async () => {
    await refused(json({ pid: 7 }), 'live-holder');
    await fs.rm(lockPath);
    await refused(`7-${HEX}-${Date.now() - 5000}-${HOST}`, 'live-holder');
  });

  it('refuses another host with reason other-host', async () => {
    await refused(json({ host: 'other.host' }), 'other-host');
    await fs.rm(lockPath);
    await refused(`${DEAD_PID}-${HEX}-${Date.now() - 5000}-other.host`, 'other-host');
  });

  it('refuses a new-format lock when no boot id is available', async () => {
    await refused(json(), 'no-boot-identity', { readBootId: () => null });
  });

  it('refuses malformed locks and leaves their bytes alone', async () => {
    for (const raw of ['{ not json', 'null', '[1]', json({ pid: 0 }), json({ pid: 1.5 }), json({ host: '' }), `${DEAD_PID}-${HEX}-1`]) {
      await refused(raw, 'malformed-lock');
      await fs.rm(lockPath);
    }
  });

  it('a stale takeover guard is refused with reason stale-takeover-guard and nothing is removed', async () => {
    const raw = json();
    await fs.writeFile(lockPath, raw, 'utf8');
    const guard = `${lockPath}.takeover`;
    await fs.writeFile(guard, `${DEAD_PID}-deadbeef`, 'utf8');
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(guard, old, old);
    const error = await withFileLock(lockPath, () => undefined, probes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileLockTimeoutError);
    expect((error as FileLockTimeoutError).reason).toBe('stale-takeover-guard');
    expect((error as FileLockTimeoutError).holderPid).toBe(DEAD_PID);
    expect(await fs.readFile(lockPath, 'utf8')).toBe(raw);
    expect(await fs.readFile(guard, 'utf8')).toBe(`${DEAD_PID}-deadbeef`);
  });

  it('the lock section equals work-execution\'s copy', async () => {
    const begin = '// --- file lock: copy-parity section begins';
    const end = '// --- file lock: copy-parity section ends ---';
    const cut = (text: string): string => text.slice(text.indexOf(begin), text.indexOf(end) + end.length);
    const mine = await fs.readFile(new URL('./file-store.ts', import.meta.url), 'utf8');
    const reference = await fs.readFile(new URL('../../../../work-execution/src/infrastructure/adapters/file-store.ts', import.meta.url), 'utf8');
    expect(mine.indexOf(begin)).toBeGreaterThanOrEqual(0);
    expect(cut(mine)).toBe(cut(reference));
  });

  // red-first
  it('an existing takeover side file is tightened to 0600 before the record is appended', async () => {
    await fs.writeFile(lockPath, json(), 'utf8');
    const side = `${lockPath}.takeovers.jsonl`;
    await fs.writeFile(side, '', { mode: 0o644 });
    await fs.chmod(side, 0o644);
    await withFileLock(lockPath, () => undefined, probes);
    expect((await fs.stat(side)).mode & 0o777).toBe(0o600);
    expect((await fs.readFile(side, 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  // red-first
  it('a symlinked takeover side file is not followed', async () => {
    await fs.writeFile(lockPath, json(), 'utf8');
    const victim = path.join(dir, 'victim.txt');
    await fs.writeFile(victim, 'untouched', 'utf8');
    await fs.symlink(victim, `${lockPath}.takeovers.jsonl`);
    await expect(withFileLock(lockPath, () => 'in', probes)).resolves.toBe('in');
    expect(await fs.readFile(victim, 'utf8')).toBe('untouched');
  });

  it('a stale temp file beside the store does not break the next write', async () => {
    const target = path.join(dir, 'store.json');
    const stale = `${target}.${process.pid}-0123456789abcdef.tmp`;
    await fs.writeFile(stale, 'junk', 'utf8');
    await writeJsonAtomically(target, { ok: true });
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ ok: true });
    expect(await fs.readFile(stale, 'utf8')).toBe('junk');
  });

  // red-first: the old counter-based name `<file>.<pid>-<ms>-<n>.tmp` was predictable; a planted symlink there was followed.
  it('a planted symlink at the old counter-based temp name is neither followed nor removed', async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_234_567);
    try {
      const fresh = await import('./file-store.js');
      const target = path.join(dir, 'store.json');
      const victim = path.join(dir, 'victim.txt');
      await fs.writeFile(victim, 'untouched', 'utf8');
      const planted = `${target}.${process.pid}-1234567-0.tmp`;
      await fs.symlink(victim, planted);
      await fresh.writeJsonAtomically(target, { ok: true });
      expect(await fs.readFile(victim, 'utf8')).toBe('untouched');
      expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    } finally {
      vi.useRealTimers();
    }
  });

  // red-first: the old counter-based name `<file>.<pid>-<ms>-<n>.tmp` was predictable; a planted symlink there was followed.
  it('a planted symlink (bytes writer) at the old counter-based temp name is neither followed nor removed', async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_234_567);
    try {
      const fresh = await import('./file-store.js');
      const target = path.join(dir, 'store.json');
      const victim = path.join(dir, 'victim.txt');
      await fs.writeFile(victim, 'untouched', 'utf8');
      const planted = `${target}.${process.pid}-1234567-0.tmp`;
      await fs.symlink(victim, planted);
      await fresh.writeBytesAtomically(target, Buffer.from('x'));
      expect(await fs.readFile(victim, 'utf8')).toBe('untouched');
      expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    } finally {
      vi.useRealTimers();
    }
  });

  // red-first: the whole file used to be read into memory on every retry
  it('refuses an oversized (sparse) lock with reason malformed-lock without reading it, and leaves it alone', async () => {
    const handle = await fs.open(lockPath, 'w');
    await handle.truncate(10 * 1024 * 1024);
    await handle.close();
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const critical = vi.fn();
    const error = await withFileLock(lockPath, critical, probes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileLockTimeoutError);
    expect((error as FileLockTimeoutError).reason).toBe('malformed-lock');
    expect(critical).not.toHaveBeenCalled();
    expect((await fs.stat(lockPath)).size).toBe(10 * 1024 * 1024);
    expect(readFileSpy.mock.calls.filter(([p]) => p === lockPath)).toEqual([]);
  });

  // red-first: removing the same-bytes re-check lets the takeover delete a new holder's lock
  it('aborts a takeover when the lock is rewritten after the judgement, and the new holder keeps its lock', async () => {
    await fs.writeFile(lockPath, json(), 'utf8');
    const newHolder = JSON.stringify({ pid: process.pid, nonce: 'new', time: Date.now(), host: HOST, bootId: BOOT });
    const onTakeover = vi.fn();
    const error = await withFileLock(lockPath, vi.fn(), {
      ...probes,
      onTakeover,
      beforeTakeoverRecheck: async () => {
        await fs.rm(lockPath);
        await fs.writeFile(lockPath, newHolder, 'utf8');
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FileLockTimeoutError);
    expect((error as FileLockTimeoutError).reason).toBe('live-holder');
    expect(onTakeover).not.toHaveBeenCalled();
    expect(await fs.readFile(lockPath, 'utf8')).toBe(newHolder);
    await expect(fs.access(`${lockPath}.takeover`)).rejects.toThrow();
  });
});
