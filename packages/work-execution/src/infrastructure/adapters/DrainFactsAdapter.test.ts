import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DrainFactsAdapter } from './DrainFactsAdapter.adapter.js';

let root: string;
let stateDir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'drain-facts-'));
  stateDir = join(root, 'state');
  mkdirSync(stateDir);
});

afterEach(() => {
  for (const child of children.splice(0)) killGroup(child);
  rmSync(root, { recursive: true, force: true });
});

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function adapter(extra: Partial<ConstructorParameters<typeof DrainFactsAdapter>[0]> = {}): DrainFactsAdapter {
  return new DrainFactsAdapter({ stateDir, conductorLockPath: join(root, 'conductor.lock'), settleMs: 5, ...extra });
}

function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

describe('DrainFactsAdapter.missingStores', () => {
  it('names every absent store file', async () => {
    writeFileSync(join(stateDir, 'lane-runs.json'), '[]');
    expect(await adapter().missingStores()).toEqual(['run-journal', 'work-orders']);
    writeFileSync(join(stateDir, 'run-journal.json'), '[]');
    writeFileSync(join(stateDir, 'work-orders.json'), '[]');
    expect(await adapter().missingStores()).toEqual([]);
  });
});

describe('DrainFactsAdapter.scanStateLocks', () => {
  it('reports a lingering lock with its age and relative path', async () => {
    writeFileSync(join(stateDir, 'a.json.lock'), '');
    mkdirSync(join(stateDir, 'sub'));
    writeFileSync(join(stateDir, 'sub', 'b.json.lock'), '');
    writeFileSync(join(stateDir, 'a.json'), '');
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(stateDir, 'a.json.lock'), old, old);
    const scan = await adapter().scanStateLocks();
    expect(scan.status).toBe('ok');
    if (scan.status !== 'ok') return;
    expect(scan.locks.map((l) => l.path).sort()).toEqual(['a.json.lock', 'sub/b.json.lock']);
    const a = scan.locks.find((l) => l.path === 'a.json.lock');
    expect(a?.ageSeconds).toBeGreaterThanOrEqual(119);
    expect(a?.symlink).toBe(false);
  });

  it('ignores a lock that vanishes inside the settle window', async () => {
    const path = join(stateDir, 'gone.json.lock');
    writeFileSync(path, '');
    const scan = await adapter({ sleep: async () => rmSync(path) }).scanStateLocks();
    expect(scan).toEqual({ status: 'ok', locks: [] });
  });

  it('ignores a lock replaced inside the settle window', async () => {
    const path = join(stateDir, 'r.json.lock');
    writeFileSync(path, '');
    const scan = await adapter({
      sleep: async () => {
        rmSync(path);
        writeFileSync(path, '');
        const later = new Date(Date.now() + 10_000);
        utimesSync(path, later, later);
      },
    }).scanStateLocks();
    expect(scan).toEqual({ status: 'ok', locks: [] });
  });

  it('does not descend past depth 2 or into skipped directories', async () => {
    mkdirSync(join(stateDir, 'a', 'b'), { recursive: true });
    writeFileSync(join(stateDir, 'a', 'b', 'deep.lock'), '');
    mkdirSync(join(stateDir, 'mirrors'));
    writeFileSync(join(stateDir, 'mirrors', 'm.lock'), '');
    expect(await adapter().scanStateLocks()).toEqual({ status: 'ok', locks: [] });
  });

  it('reports a symlinked lock as a blocker without following it', async () => {
    symlinkSync(join(root, 'nowhere'), join(stateDir, 'link.json.lock'));
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'outside', 'o.lock'), '');
    symlinkSync(join(root, 'outside'), join(stateDir, 'dirlink'));
    const scan = await adapter().scanStateLocks();
    expect(scan.status).toBe('ok');
    if (scan.status !== 'ok') return;
    expect(scan.locks).toEqual([expect.objectContaining({ path: 'link.json.lock', symlink: true })]);
  });

  it('is unknown past the candidate cap', async () => {
    for (let i = 0; i < 4; i += 1) writeFileSync(join(stateDir, `f${i}.lock`), '');
    expect(await adapter({ maxCandidates: 3 }).scanStateLocks()).toEqual({ status: 'unknown' });
  });

  it('is unknown when the state directory cannot be listed', async () => {
    expect(await adapter({ stateDir: join(root, 'absent') }).scanStateLocks()).toEqual({ status: 'unknown' });
  });
});

function holdFlock(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['-x', path, 'sh', '-c', 'echo held; sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    children.push(child);
    child.on('error', reject);
    child.stdout?.once('data', () => resolve());
  });
}

describe('DrainFactsAdapter lock probe', () => {
  it('is unknown for an absent lock file and does not create it', async () => {
    const before = snapshot(root);
    expect(await adapter().probeConductorLock()).toBe('unknown');
    expect(await adapter().probeDriverLock()).toBe('unknown');
    expect(snapshot(root)).toEqual(before);
  });

  it('is free for an existing, unheld file', async () => {
    writeFileSync(join(root, 'conductor.lock'), '');
    expect(await adapter().probeConductorLock()).toBe('free');
  });

  it('is held while another process flocks the file, and free after', async () => {
    const lock = join(root, 'conductor.lock');
    writeFileSync(lock, '');
    await holdFlock(lock);
    expect(await adapter().probeConductorLock()).toBe('held');
    expect(await adapter().probeDriverLock()).toBe('unknown');
    children.splice(0).forEach(killGroup);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await adapter().probeConductorLock()).toBe('free');
  });

  it('is unknown when /proc/locks cannot be read', async () => {
    writeFileSync(join(root, 'conductor.lock'), '');
    expect(await adapter({ procLocksPath: join(root, 'no-such-table') }).probeConductorLock()).toBe('unknown');
  });

  it('is unknown when the inode matches on another device', async () => {
    const lock = join(root, 'conductor.lock');
    writeFileSync(lock, '');
    const ino = statSync(lock).ino;
    const table = join(root, 'locks');
    writeFileSync(table, `1: FLOCK  ADVISORY  WRITE 99 ff:ff:${ino} 0 EOF\n`);
    expect(await adapter({ procLocksPath: table }).probeConductorLock()).toBe('unknown');
  });
});
