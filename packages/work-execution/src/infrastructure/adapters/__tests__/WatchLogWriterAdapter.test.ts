import { execFileSync } from 'node:child_process';
import { promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LaneStreamTailAdapter } from '../LaneStreamTailAdapter.adapter.js';
import { WatchLogWriterAdapter, type WatchLogOpen } from '../WatchLogWriterAdapter.adapter.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
const LOG_NAME = `${RUN_ID}.log`;
const created: string[] = [];

async function makeState(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'watch-writer-'));
  created.push(dir);
  return dir;
}

async function modeOf(path: string): Promise<number> {
  return (await fs.lstat(path)).mode & 0o777;
}

async function makeRoot(): Promise<{ root: string; writer: WatchLogWriterAdapter }> {
  const root = join(await makeState(), 'watch-logs');
  await fs.mkdir(root, { mode: 0o700 });
  return { root, writer: new WatchLogWriterAdapter({ rootDir: root }) };
}

/** The real open, with the handle's answers replaced. */
function openWith(change: (handle: FileHandle) => void): WatchLogOpen {
  return async (path, flags, mode) => {
    const handle = await fs.open(path, flags, mode);
    change(handle);
    return handle;
  };
}

function refused(reason: string): { outcome: 'refused'; reason: string } {
  return { outcome: 'refused', reason };
}

/** The real lstat, except that `change` answers for one path. */
function lstatWith(path: string, change: (stat: Stats) => Stats): void {
  const real = fs.lstat.bind(fs);
  vi.spyOn(fs, 'lstat').mockImplementation((async (target: string) => {
    const stat = (await real(target)) as Stats;
    return target === path ? change(stat) : stat;
  }) as typeof fs.lstat);
}

function failRead(): never {
  throw Object.assign(new Error('denied'), { code: 'EACCES' });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('WatchLogWriterAdapter', () => {
  it("appends text to a run's watch log with mode 0600 in a 0700 directory", async () => {
    const root = join(await makeState(), 'watch-logs');
    const writer = new WatchLogWriterAdapter({ rootDir: root });

    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'absent' });
    expect(await writer.append(RUN_ID, 'one é\n')).toEqual({ outcome: 'appended', bytes: 7 });
    expect(await writer.append(RUN_ID, 'two\n')).toEqual({ outcome: 'appended', bytes: 4 });

    expect(await fs.readFile(join(root, LOG_NAME), 'utf8')).toBe('one é\ntwo\n');
    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'ok', size: 11 });
    expect(await modeOf(root)).toBe(0o700);
    expect(await modeOf(join(root, LOG_NAME))).toBe(0o600);
  });

  it('refuses a symlink, a non-regular file and a file owned by another user', async () => {
    const { root, writer } = await makeRoot();
    const log = join(root, LOG_NAME);
    const target = join(await makeState(), 'target');
    await fs.writeFile(target, 'keep\n');

    for (const make of [
      () => fs.symlink(target, log),
      () => fs.symlink(`${target}-missing`, log),
      () => fs.mkdir(log),
      async () => void execFileSync('mkfifo', [log]),
    ]) {
      await make();
      expect(await writer.append(RUN_ID, 'x\n')).toEqual(refused('unsafe-file'));
      expect(await writer.size(RUN_ID)).toEqual(refused('unsafe-file'));
      expect(await writer.removeForRun(RUN_ID)).toEqual(refused('unsafe-file'));
      await fs.rm(log, { recursive: true });
    }
    expect(await fs.readFile(target, 'utf8')).toBe('keep\n');

    await fs.writeFile(log, 'theirs\n');
    const foreign = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.stat.bind(handle);
        handle.stat = (async () => {
          const stat = await real();
          stat.uid += 1;
          return stat;
        }) as FileHandle['stat'];
      }),
    });
    expect(await foreign.append(RUN_ID, 'x\n')).toEqual(refused('unsafe-file'));
    expect(await fs.readFile(log, 'utf8')).toBe('theirs\n');
  });

  it('refuses a root directory that is a symlink or not owned by the process user', async () => {
    const state = await makeState();
    const real = join(state, 'real');
    await fs.mkdir(real, { mode: 0o700 });
    await fs.writeFile(join(real, LOG_NAME), 'keep\n');
    const linked = join(state, 'watch-logs');
    await fs.symlink(real, linked);
    const plainFile = join(state, 'file');
    await fs.writeFile(plainFile, 'x');
    const otherUid = (process.getuid?.() ?? 0) + 1;

    for (const writer of [
      new WatchLogWriterAdapter({ rootDir: linked }),
      new WatchLogWriterAdapter({ rootDir: `${linked}/` }),
      new WatchLogWriterAdapter({ rootDir: plainFile }),
      new WatchLogWriterAdapter({ rootDir: real, uid: otherUid }),
      new WatchLogWriterAdapter({ rootDir: 'relative/watch-logs' }),
    ]) {
      expect(await writer.append(RUN_ID, 'x\n')).toEqual(refused('unsafe-root'));
      expect(await writer.size(RUN_ID)).toEqual(refused('unsafe-root'));
      expect(await writer.removeForRun(RUN_ID)).toEqual(refused('unsafe-root'));
    }
    expect(await fs.readFile(join(real, LOG_NAME), 'utf8')).toBe('keep\n');
  });

  it('refuses a group-writable or world-writable root directory', async () => {
    const root = join(await makeState(), 'watch-logs');
    await fs.mkdir(root, { mode: 0o700 });
    const writer = new WatchLogWriterAdapter({ rootDir: root });

    for (const mode of [0o777, 0o770]) {
      await fs.chmod(root, mode);
      expect(await writer.append(RUN_ID, 'x\n')).toEqual(refused('unsafe-root'));
      expect(await writer.size(RUN_ID)).toEqual(refused('unsafe-root'));
      expect(await writer.removeForRun(RUN_ID)).toEqual(refused('unsafe-root'));
      await expect(fs.readdir(root)).resolves.toEqual([]);
    }
  });

  it('refuses a group-writable or world-writable log file', async () => {
    const { root, writer } = await makeRoot();
    const log = join(root, LOG_NAME);
    await fs.writeFile(log, 'keep\n');

    for (const mode of [0o666, 0o660]) {
      await fs.chmod(log, mode);
      expect(await writer.append(RUN_ID, 'x\n')).toEqual(refused('unsafe-file'));
      expect(await writer.size(RUN_ID)).toEqual(refused('unsafe-file'));
      expect(await writer.removeForRun(RUN_ID)).toEqual(refused('unsafe-file'));
      expect(await fs.readFile(log, 'utf8')).toBe('keep\n');
      expect(await modeOf(log)).toBe(mode);
    }
  });

  it('allows owner-writable roots and files without group or world write bits', async () => {
    const root = join(await makeState(), 'watch-logs');
    await fs.mkdir(root, { mode: 0o700 });
    const writer = new WatchLogWriterAdapter({ rootDir: root });

    expect(await writer.append(RUN_ID, 'a\n')).toEqual({ outcome: 'appended', bytes: 2 });
    expect(await modeOf(root)).toBe(0o700);
    expect(await modeOf(join(root, LOG_NAME))).toBe(0o600);
    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'ok', size: 2 });
    expect(await writer.removeForRun(RUN_ID)).toEqual({ outcome: 'removed' });

    const log = join(root, LOG_NAME);
    await fs.writeFile(log, 'kept\n');
    await fs.chmod(log, 0o644);
    expect(await writer.append(RUN_ID, 'b\n')).toEqual({ outcome: 'appended', bytes: 2 });
    expect(await modeOf(log)).toBe(0o644);
    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'ok', size: 7 });
    expect(await writer.removeForRun(RUN_ID)).toEqual({ outcome: 'removed' });
  });

  it('refuses to measure or remove a log owned by another user', async () => {
    const { root, writer } = await makeRoot();
    const log = join(root, LOG_NAME);
    await fs.writeFile(log, 'theirs\n');
    lstatWith(log, (stat) => {
      stat.uid += 1;
      return stat;
    });

    expect(await writer.size(RUN_ID)).toEqual(refused('unsafe-file'));
    expect(await writer.removeForRun(RUN_ID)).toEqual(refused('unsafe-file'));
    expect(await fs.readFile(log, 'utf8')).toBe('theirs\n');
  });

  it('answers refused, never absent, when the log or the root cannot be examined', async () => {
    const { root, writer } = await makeRoot();
    const log = join(root, LOG_NAME);
    await fs.writeFile(log, 'kept\n');

    for (const path of [log, root]) {
      lstatWith(path, failRead);
      expect(await writer.size(RUN_ID)).toEqual(refused('io-error'));
      expect(await writer.removeForRun(RUN_ID)).toEqual(refused('io-error'));
      vi.restoreAllMocks();
    }
    expect(await fs.readFile(log, 'utf8')).toBe('kept\n');
  });

  it('refuses a short write, keeps its bytes and takes the rest as bytes', async () => {
    const { root } = await makeRoot();
    const log = join(root, LOG_NAME);
    const piece = Buffer.from('é€\n');
    let limit = 3;
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (bytes: Uint8Array) => real(bytes.subarray(0, limit))) as FileHandle['write'];
      }),
    });

    // Three bytes end inside the second character.
    expect(await writer.append(RUN_ID, 'é€\n')).toEqual(refused('short-write'));
    expect(await fs.readFile(log)).toEqual(piece.subarray(0, 3));
    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'ok', size: 3 });

    limit = 0;
    expect(await writer.append(RUN_ID, piece.subarray(3))).toEqual(refused('short-write'));
    expect(await writer.size(RUN_ID)).toEqual({ outcome: 'ok', size: 3 });

    limit = Infinity;
    expect(await writer.append(RUN_ID, piece.subarray(3))).toEqual({ outcome: 'appended', bytes: 3 });
    expect(await fs.readFile(log)).toEqual(piece);
  });

  it('refuses a second append to a log while the first is open', async () => {
    const { root } = await makeRoot();
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let opened!: () => void;
    const firstIsOpen = new Promise<void>((done) => {
      opened = done;
    });
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: async (path, flags, mode) => {
        opened();
        await gate;
        return fs.open(path, flags, mode);
      },
    });

    const first = writer.append(RUN_ID, 'first\n');
    await firstIsOpen;
    const second = writer.append(RUN_ID, 'second\n');
    release();

    expect(await second).toEqual(refused('io-error'));
    expect(await first).toEqual({ outcome: 'appended', bytes: 6 });
    expect(await writer.append(RUN_ID, 'third\n')).toEqual({ outcome: 'appended', bytes: 6 });
    expect(await fs.readFile(join(root, LOG_NAME), 'utf8')).toBe('first\nthird\n');
  });

  it('answers io-error when the write fails', async () => {
    const { root } = await makeRoot();
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        handle.write = (async () => {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }) as FileHandle['write'];
      }),
    });

    await expect(writer.append(RUN_ID, 'abcdef\n')).resolves.toEqual(refused('io-error'));
    expect(await fs.readFile(join(root, LOG_NAME), 'utf8')).toBe('');
  });

  it('reads back through LaneStreamTailAdapter the lines the writer appended', async () => {
    const { root, writer } = await makeRoot();
    const tail = new LaneStreamTailAdapter({ rootDir: root });

    await writer.append(RUN_ID, 'first\nsecond\n');
    const first = await tail.tailLaneStream({ runId: RUN_ID });
    expect(first).toEqual({ outcome: 'ok', lines: ['first', 'second'], nextCursor: 13, eof: true });

    await writer.append(RUN_ID, '[watch log cut: size limit]\n');
    const next = await tail.tailLaneStream({ runId: RUN_ID, cursor: 13 });
    expect(next).toEqual({
      outcome: 'ok',
      lines: ['[watch log cut: size limit]'],
      nextCursor: 41,
      eof: true,
    });
  });

  it('removes the log of a run and answers absent when there is none', async () => {
    const { root, writer } = await makeRoot();
    await writer.append(RUN_ID, 'x\n');

    expect(await writer.removeForRun(RUN_ID)).toEqual({ outcome: 'removed' });
    await expect(fs.lstat(join(root, LOG_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await writer.removeForRun(RUN_ID)).toEqual({ outcome: 'absent' });

    const noRoot = new WatchLogWriterAdapter({ rootDir: join(root, 'none') });
    expect(await noRoot.removeForRun(RUN_ID)).toEqual({ outcome: 'absent' });
    expect(await noRoot.size(RUN_ID)).toEqual({ outcome: 'absent' });
  });

  it('refuses a run id that is not a lane run id before touching the disk', async () => {
    const root = join(await makeState(), 'watch-logs');
    const writer = new WatchLogWriterAdapter({ rootDir: root });
    const bad = [null, undefined, 7, '', '../x', `${RUN_ID}/..`, `${RUN_ID}${'A'.repeat(100_000)}`, [RUN_ID], { toString: () => RUN_ID }];

    for (const runId of bad) {
      expect(await writer.append(runId as string, 'x\n')).toEqual(refused('invalid-run-id'));
      expect(await writer.size(runId as string)).toEqual(refused('invalid-run-id'));
      expect(await writer.removeForRun(runId as string)).toEqual(refused('invalid-run-id'));
    }
    for (const text of [null, undefined, 7, ['x'], { length: 1 }, 'a'.repeat(262_145), new Uint8Array(786_433)]) {
      expect(await writer.append(RUN_ID, text as string)).toEqual(refused('invalid-text'));
    }
    await expect(fs.lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await writer.append(RUN_ID, 'a'.repeat(262_144))).toEqual({
      outcome: 'appended',
      bytes: 262_144,
    });
  });

  it('never returns a path or an error message in a refusal', async () => {
    const { root } = await makeRoot();
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: async () => {
        throw new Error(`cannot open ${root}`);
      },
    });

    expect(await writer.append(RUN_ID, 'x\n')).toStrictEqual(refused('io-error'));
  });
});
