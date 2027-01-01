import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { formatShellStopMark } from '../../domain/merge-owner.js';
import { ShellTrainStopAdapter } from './ShellTrainStopAdapter.adapter.js';
import { withFileLock } from './file-store.js';

/** Makes one bounded read fail as a temporary filesystem error. */
const transientRead = vi.hoisted(() => ({
  unreadablePath: undefined as string | undefined,
}));

vi.mock('./file-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-store.js')>();
  return {
    ...actual,
    readBoundedStoreBytes: async (filePath: string, maxBytes?: number) => {
      if (transientRead.unreadablePath === filePath) {
        transientRead.unreadablePath = undefined;
        throw new Error('temporarily unreadable');
      }
      return actual.readBoundedStoreBytes(filePath, maxBytes);
    },
  };
});

const MARK = 'merge-owner';
const ACK = 'merge-owner.ack';
const LOCK = 'merge-owner.lock';

const AT = '2027-01-01T00:00:00.000Z';
const AT2 = '2027-01-01T00:00:01.000Z';

function markText(side: 'platform' | 'shell', revision: number, atIso: string = AT): string {
  const text = formatShellStopMark({ side, revision, atIso });
  if (text === null) {
    throw new Error('test mark must be valid');
  }
  return text;
}

async function snapshot(dir: string): Promise<{ entries: string[]; mark: Buffer | null; ack: Buffer | null }> {
  const names = (await readdir(dir)).filter((name: string) => name !== LOCK).sort((left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0));
  const readMaybe = async (name: string): Promise<Buffer | null> => {
    try {
      return await readFile(join(dir, name));
    } catch {
      return null;
    }
  };
  return { entries: names, mark: await readMaybe(MARK), ack: await readMaybe(ACK) };
}

async function writeMark(dir: string, text: string): Promise<void> {
  await writeFile(join(dir, MARK), text);
}

async function writeAck(dir: string, text: string): Promise<void> {
  await writeFile(join(dir, ACK), text);
}

describe('ShellTrainStopAdapter', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    transientRead.unreadablePath = undefined;
    await Promise.all(dirs.splice(0).map((dir: string) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'shell-train-stop-'));
    dirs.push(dir);
    return dir;
  }

  it('reads stopped only with the exact answer to the stored mark', async () => {
    const dir = await makeDir();
    const mark = markText('platform', 3);
    await writeMark(dir, mark);
    await writeAck(dir, mark);

    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });
    const read = await adapter.read();

    expect(read).toEqual({ status: 'stopped', revision: 3 });
  });

  it('reads stopping until the answer arrives', async () => {
    const dir = await makeDir();
    const mark = markText('platform', 7);
    await writeMark(dir, mark);

    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 7 });
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 7 });

    await writeAck(dir, mark);
    expect(await adapter.read()).toEqual({ status: 'stopped', revision: 7 });
  });

  it('an old answer never counts for a new stop', async () => {
    const dir = await makeDir();
    const oldMark = markText('platform', 2);
    const newMark = markText('platform', 3);
    await writeMark(dir, newMark);
    await writeAck(dir, oldMark);

    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 3 });
  });

  it('a stop cut short before the mark is written is asked for again', async () => {
    const dir = await makeDir();
    const oldMark = markText('platform', 2);
    await writeMark(dir, oldMark);
    // old answer removed by hand, old mark kept
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    const before = await adapter.read();
    // old platform mark with no answer is stopping
    expect(before).toEqual({ status: 'stopping', revision: 2 });

    const result = await adapter.requestStop({ revision: 3, nowIso: AT2 });
    expect(result).toEqual({ outcome: 'changed' });

    const after = await adapter.read();
    expect(after).toEqual({ status: 'stopping', revision: 3 });

    const stored = await readFile(join(dir, MARK), 'utf8');
    expect(stored).toBe(markText('platform', 3, AT2));
  });

  it('a lift before any stop keeps its revision', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    const lift4 = await adapter.lift({ revision: 4, nowIso: AT });
    expect(lift4).toEqual({ outcome: 'changed' });
    expect(await adapter.read()).toEqual({ status: 'running', revision: 4 });

    const request4 = await adapter.requestStop({ revision: 4, nowIso: AT2 });
    expect(request4).toEqual({ outcome: 'refused', reason: 'newer-stop' });

    const lift6 = await adapter.lift({ revision: 6, nowIso: AT2 });
    expect(lift6).toEqual({ outcome: 'changed' });
    expect(await adapter.read()).toEqual({ status: 'running', revision: 6 });

    const before = await snapshot(dir);
    expect(await adapter.lift({ revision: 6, nowIso: AT2 })).toEqual({ outcome: 'unchanged' });
    expect(await adapter.lift({ revision: 5, nowIso: AT2 })).toEqual({ outcome: 'unchanged' });
    const after = await snapshot(dir);
    expect(after).toEqual(before);
  });

  it('a lift replaces a damaged mark', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });
    const target = join(dir, 'target.txt');
    await writeFile(target, 'keep-me');

    const cases: Array<{ name: string; setup: () => Promise<void> }> = [
      {
        name: 'wrong-text',
        setup: async () => {
          await writeFile(join(dir, MARK), 'garbage\n');
        },
      },
      {
        name: 'too-long',
        setup: async () => {
          await writeFile(join(dir, MARK), `platform 1 ${AT}\n` + 'x'.repeat(200));
        },
      },
      {
        name: 'symlink',
        setup: async () => {
          await symlink(target, join(dir, MARK));
        },
      },
    ];

    for (const entry of cases) {
      await rm(join(dir, MARK), { force: true });
      await entry.setup();
      expect(await adapter.read(), entry.name).toEqual({ status: 'unreadable' });
      const result = await adapter.lift({ revision: 9, nowIso: AT });
      expect(result, entry.name).toEqual({ outcome: 'changed' });
      expect(await adapter.read(), entry.name).toEqual({ status: 'running', revision: 9 });
      const stored = await readFile(join(dir, MARK), 'utf8');
      expect(stored, entry.name).toBe(markText('shell', 9, AT));
    }

    expect(await readFile(target, 'utf8')).toBe('keep-me');
  });

  it('refuses a stop without a configured folder and lifts nothing', async () => {
    const adapter = new ShellTrainStopAdapter();

    expect(await adapter.read()).toEqual({ status: 'running', revision: null });
    expect(await adapter.requestStop({ revision: 1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'not-configured',
    });
    expect(await adapter.lift({ revision: 1, nowIso: AT })).toEqual({ outcome: 'unchanged' });
  });

  it('an older move never lifts or replaces a newer stop', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    const requested = await adapter.requestStop({ revision: 5, nowIso: AT });
    expect(requested).toEqual({ outcome: 'changed' });
    const before = await snapshot(dir);

    expect(await adapter.lift({ revision: 4, nowIso: AT2 })).toEqual({
      outcome: 'refused',
      reason: 'newer-stop',
    });
    expect(await adapter.requestStop({ revision: 4, nowIso: AT2 })).toEqual({
      outcome: 'refused',
      reason: 'newer-stop',
    });

    const after = await snapshot(dir);
    expect(after).toEqual(before);
  });

  it('an older lift leaves a temporarily unreadable newer platform mark in place', async () => {
    const dir = await makeDir();
    const markPath = join(dir, MARK);
    const newerMark = markText('platform', 9);
    await writeMark(dir, newerMark);
    transientRead.unreadablePath = markPath;
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    expect(await adapter.lift({ revision: 4, nowIso: AT2 })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });

    expect(await readFile(markPath, 'utf8')).toBe(newerMark);
    expect(await adapter.read()).toEqual({ status: 'stopping', revision: 9 });
  });

  it('creates no folder and follows no link', async () => {
    const parent = await makeDir();

    const missingDir = join(parent, 'missing');
    const missingAdapter = new ShellTrainStopAdapter({ legacyStateDir: missingDir });
    const missingBefore = await readdir(parent);

    expect(await missingAdapter.read()).toEqual({ status: 'unreadable' });
    expect(await missingAdapter.requestStop({ revision: 1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });
    expect(await missingAdapter.lift({ revision: 1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });
    expect(await readdir(parent)).toEqual(missingBefore);

    const realDir = join(parent, 'real');
    await mkdir(realDir);
    const outside = join(parent, 'outside.txt');
    await writeFile(outside, 'outside');
    const linkDir = join(parent, 'link-dir');
    await symlink(realDir, linkDir);
    const linkAdapter = new ShellTrainStopAdapter({ legacyStateDir: linkDir });
    const realBefore = await snapshot(realDir);
    const outsideBefore = await readFile(outside);

    expect(await linkAdapter.read()).toEqual({ status: 'unreadable' });
    expect(await linkAdapter.requestStop({ revision: 1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });
    expect(await linkAdapter.lift({ revision: 1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'unreadable',
    });

    expect(await snapshot(realDir)).toEqual(realBefore);
    expect(await readFile(outside)).toEqual(outsideBefore);
  });

  it('a switch that was given up cannot stop the shell again', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    // A lift wrote a shell mark at revision 4 (switch given up before it wrote its mark)
    expect(await adapter.lift({ revision: 4, nowIso: AT })).toEqual({ outcome: 'changed' });
    const before = await snapshot(dir);

    // Later the same revision tries to request stop -> must be refused
    expect(await adapter.requestStop({ revision: 4, nowIso: AT2 })).toEqual({
      outcome: 'refused',
      reason: 'newer-stop',
    });

    const after = await snapshot(dir);
    expect(after).toEqual(before);
    expect(await adapter.read()).toEqual({ status: 'running', revision: 4 });
  });

  it('answers write-failed when the mark cannot be replaced, and refuses an invalid request', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });

    // invalid request: bad revision/time rejected before any write
    const beforeInvalid = await snapshot(dir);
    expect(await adapter.requestStop({ revision: 0, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.requestStop({ revision: 1.5, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.requestStop({ revision: 1, nowIso: 'not-a-time' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.lift({ revision: -1, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await adapter.lift({ revision: 1, nowIso: '2027-02-30T00:00:00.000Z' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(await snapshot(dir)).toEqual(beforeInvalid);

    // mark cannot be replaced because a folder has the mark's name
    await mkdir(join(dir, MARK));
    const beforeFolder = await snapshot(dir);
    expect(await adapter.requestStop({ revision: 2, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'write-failed',
    });
    expect(await adapter.lift({ revision: 2, nowIso: AT })).toEqual({
      outcome: 'refused',
      reason: 'write-failed',
    });
    // the folder named merge-owner still exists; ack not created
    const afterFolder = await snapshot(dir);
    expect(afterFolder.entries).toEqual(beforeFolder.entries);

    // lock held by another holder -> write-failed, mark unchanged
    const dir2 = await makeDir();
    const adapter2 = new ShellTrainStopAdapter({ legacyStateDir: dir2 });
    const existingMark = markText('platform', 5);
    await writeMark(dir2, existingMark);
    const beforeLock = await snapshot(dir2);
    await withFileLock(join(dir2, LOCK), async () => {
      expect(await adapter2.requestStop({ revision: 6, nowIso: AT2 })).toEqual({
        outcome: 'refused',
        reason: 'write-failed',
      });
      expect(await adapter2.lift({ revision: 6, nowIso: AT2 })).toEqual({
        outcome: 'refused',
        reason: 'write-failed',
      });
    }, { timeoutMs: 100, createParent: false });
    const afterLock = await snapshot(dir2);
    expect(afterLock.mark).toEqual(beforeLock.mark);
    expect(afterLock.ack).toEqual(beforeLock.ack);
  }, 15000);

  it('reads unreadable for a damaged mark or answer', async () => {
    const dir = await makeDir();
    const adapter = new ShellTrainStopAdapter({ legacyStateDir: dir });
    const target = join(dir, 'target.txt');
    await writeFile(target, 'outside');

    const damagedMarks: Array<{ name: string; setup: () => Promise<void> }> = [
      { name: 'bad-text', setup: async () => { await writeFile(join(dir, MARK), 'hello\n'); } },
      { name: 'missing-field', setup: async () => { await writeFile(join(dir, MARK), 'platform 1\n'); } },
      { name: 'null-word', setup: async () => { await writeFile(join(dir, MARK), 'null 1 2027-01-01T00:00:00.000Z\n'); } },
      { name: 'wrong-type-revision', setup: async () => { await writeFile(join(dir, MARK), 'platform one 2027-01-01T00:00:00.000Z\n'); } },
      { name: 'fourth-word', setup: async () => { await writeFile(join(dir, MARK), 'platform 1 2027-01-01T00:00:00.000Z extra\n'); } },
      { name: 'proto', setup: async () => { await writeFile(join(dir, MARK), '__proto__ 1 2027-01-01T00:00:00.000Z\n'); } },
      { name: 'constructor', setup: async () => { await writeFile(join(dir, MARK), 'constructor 1 2027-01-01T00:00:00.000Z\n'); } },
      { name: 'prototype', setup: async () => { await writeFile(join(dir, MARK), 'prototype 1 2027-01-01T00:00:00.000Z\n'); } },
      { name: 'empty-array', setup: async () => { await writeFile(join(dir, MARK), '[]'); } },
      { name: 'too-long', setup: async () => { await writeFile(join(dir, MARK), 'platform 1 2027-01-01T00:00:00.000Z\n' + 'x'.repeat(200)); } },
      { name: 'symlink', setup: async () => { await symlink(target, join(dir, MARK)); } },
      { name: 'empty', setup: async () => { await writeFile(join(dir, MARK), ''); } },
    ];

    for (const entry of damagedMarks) {
      await rm(join(dir, MARK), { force: true });
      await rm(join(dir, ACK), { force: true });
      await entry.setup();
      expect(await adapter.read(), `mark ${entry.name}`).toEqual({ status: 'unreadable' });
    }

    // damaged answers: platform mark present but answer is bad
    const platformMark = markText('platform', 5);
    const damagedAcks: Array<{ name: string; setup: () => Promise<void> }> = [
      { name: 'empty', setup: async () => { await writeFile(join(dir, ACK), ''); } },
      { name: 'symlink', setup: async () => { await symlink(target, join(dir, ACK)); } },
      { name: 'too-long', setup: async () => { await writeFile(join(dir, ACK), platformMark + 'x'.repeat(200)); } },
      { name: 'not-text-garbage', setup: async () => { await writeFile(join(dir, ACK), 'garbage'); } },
      { name: 'wrong-type', setup: async () => { await writeFile(join(dir, ACK), 'null'); } },
      { name: 'array-like', setup: async () => { await writeFile(join(dir, ACK), '[]'); } },
    ];

    for (const entry of damagedAcks) {
      await rm(join(dir, MARK), { force: true });
      await rm(join(dir, ACK), { force: true });
      await writeMark(dir, platformMark);
      await entry.setup();
      expect(await adapter.read(), `ack ${entry.name}`).toEqual({ status: 'unreadable' });
    }

    expect(await readFile(target, 'utf8')).toBe('outside');
  });
});
