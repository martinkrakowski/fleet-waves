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

/** Waits long enough for the file operations that are already started to finish. */
async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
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

  it('cuts a short write back to the earlier log and appends again afterwards', async () => {
    const { root } = await makeRoot();
    const log = join(root, LOG_NAME);
    let writes = 0;
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer) => {
          writes += 1;
          return writes === 2 ? real(buffer.subarray(0, 2)) : real(buffer);
        }) as FileHandle['write'];
      }),
    });

    expect(await writer.append(RUN_ID, 'before\n')).toEqual({ outcome: 'appended', bytes: 7 });
    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual(refused('short-write'));
    expect(await fs.readFile(log, 'utf8')).toBe('before\n');
    expect(await writer.append(RUN_ID, 'after\n')).toEqual({ outcome: 'appended', bytes: 6 });
    expect(await fs.readFile(log, 'utf8')).toBe('before\nafter\n');
  });

  it('answers short-write and keeps the written bytes when the cut back fails', async () => {
    const { root } = await makeRoot();
    const truncate = vi.fn(async (_length: number): Promise<void> => {
      throw new Error('cut failed');
    });
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer) => real(buffer.subarray(0, 2))) as FileHandle['write'];
        handle.truncate = truncate as FileHandle['truncate'];
      }),
    });

    // The cut back fails: the two bytes of the call stay in the log, and the
    // answer is still a refusal, so the position of the caller stays where it
    // was and the unwritten part of the piece is never passed over.
    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual(refused('short-write'));
    expect(truncate).toHaveBeenCalledWith(0);
    expect(await fs.readFile(join(root, LOG_NAME), 'utf8')).toBe('ab');
  });

  it('writes the piece again in full after a short write whose cut back failed', async () => {
    const { root } = await makeRoot();
    const log = join(root, LOG_NAME);
    let writes = 0;
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer) => {
          writes += 1;
          return writes === 1 ? real(buffer.subarray(0, 2)) : real(buffer);
        }) as FileHandle['write'];
        handle.truncate = (async (_length: number): Promise<void> => {
          throw new Error('cut failed');
        }) as FileHandle['truncate'];
      }),
    });

    // The first call is short and its cut back fails: the answer is a refusal, so
    // the position of the caller stays and the piece is written again. The whole
    // piece is in the log, so no part of it is lost.
    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual(refused('short-write'));
    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual({ outcome: 'appended', bytes: 7 });
    expect(await fs.readFile(log, 'utf8')).toBe('ababcdef\n');
  });

  it('answers short-write without cutting the log when nothing was written', async () => {
    const { root } = await makeRoot();
    const truncate = vi.fn(async (_length: number): Promise<void> => undefined);
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer) => real(buffer.subarray(0, 0))) as FileHandle['write'];
        handle.truncate = truncate as FileHandle['truncate'];
      }),
    });

    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual(refused('short-write'));
    expect(truncate).not.toHaveBeenCalled();
    expect(await fs.readFile(join(root, LOG_NAME), 'utf8')).toBe('');
  });

  it('answers short-write and does not cut away the bytes of another append', async () => {
    const { root } = await makeRoot();
    const log = join(root, LOG_NAME);
    await fs.writeFile(log, 'other\n');
    await fs.chmod(log, 0o600);
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        const realStat = handle.stat.bind(handle);
        let stats = 0;
        handle.stat = (async () => {
          stats += 1;
          const stat = await realStat();
          // The second answer reports the bytes of another append behind ours.
          if (stats === 2) stat.size += 5;
          return stat;
        }) as FileHandle['stat'];
        handle.write = (async (buffer: Buffer) => real(buffer.subarray(0, 2))) as FileHandle['write'];
      }),
    });

    // The log holds more than the bytes of this call: the cut back is not made, so
    // the bytes of the other append stay in the log, and the answer is the same
    // refusal as for any other short write.
    expect(await writer.append(RUN_ID, 'abcdef\n')).toEqual(refused('short-write'));
    expect(await fs.readFile(log, 'utf8')).toBe('other\nab');
  });

  it('keeps the bytes of a later append when an earlier one is cut back', async () => {
    const { root } = await makeRoot();
    const log = join(root, LOG_NAME);
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const writer = new WatchLogWriterAdapter({
      rootDir: root,
      open: openWith((handle) => {
        const real = handle.write.bind(handle);
        handle.write = (async (buffer: Buffer) => {
          writes += 1;
          const call = writes;
          started.push(`write-${call}`);
          if (call === 1) {
            // The first write is short and waits until the test lets it go on.
            await gate;
            return real(buffer.subarray(0, 2));
          }
          return real(buffer);
        }) as FileHandle['write'];
      }),
    });

    const first = writer.append(RUN_ID, 'abcdef\n');
    const second = writer.append(RUN_ID, 'second\n');
    await settle();
    // The second append waits for the first one, so the cut back of the first one
    // cannot overlap it.
    expect(started).toEqual(['write-1']);
    release();

    expect(await first).toEqual(refused('short-write'));
    expect(await second).toEqual({ outcome: 'appended', bytes: 7 });
    expect(await fs.readFile(log, 'utf8')).toBe('second\n');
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
    for (const text of [null, undefined, 7, ['x'], { length: 1 }, 'a'.repeat(262_145)]) {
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
