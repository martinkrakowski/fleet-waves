import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeBytesAtomically, writeJsonAtomically } from './file-store.js';

type AtomicWriter = (filePath: string, content: string) => Promise<void>;

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

/** Records the ordered durability steps of every atomic write against the real filesystem. */
function traceAtomicWrite(events: string[]): void {
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const [, flags, mode] = args;
    const handle = await realOpen(...args);
    const isDirectory = typeof flags === 'number';
    events.push(isDirectory ? 'open-dir' : `open:${String(flags)}:${Number(mode).toString(8)}`);
    const realWrite = handle.writeFile.bind(handle);
    const realSync = handle.sync.bind(handle);
    vi.spyOn(handle, 'writeFile').mockImplementation(async (...a: Parameters<typeof realWrite>) => {
      events.push('write');
      return realWrite(...a);
    });
    vi.spyOn(handle, 'sync').mockImplementation(async () => {
      events.push(isDirectory ? 'sync-dir' : 'sync');
      return realSync();
    });
    return handle;
  });
  const realRename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...a: Parameters<typeof fs.rename>) => {
    events.push('rename');
    return realRename(...a);
  });
}

/** Opens for real, then makes one step of the temp file handle fail; counts that handle's closes. */
function failTempHandle(method: 'sync' | 'writeFile', code: string): { closed: number } {
  const counter = { closed: 0 };
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args);
    if (typeof args[1] === 'string') {
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, method).mockRejectedValue(errnoError(code));
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        counter.closed += 1;
        return realClose();
      });
    }
    return handle;
  });
  return counter;
}

function describeAtomicWriter(title: string, write: AtomicWriter): void {
  describe(title, () => {
    let dir: string;
    let target: string;

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-write-'));
      target = path.join(dir, 'state.json');
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    });

    const residue = async (): Promise<string[]> =>
      (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

    it('writes temp exclusively, syncs it, renames, then syncs the directory', async () => {
      const events: string[] = [];
      traceAtomicWrite(events);
      await write(target, 'one');
      expect(events).toEqual(['open:wx:600', 'write', 'sync', 'rename', 'open-dir', 'sync-dir']);
      expect(await residue()).toEqual([]);
    });

    it('creates the target with mode 0o600 and replaces an existing file', async () => {
      await fs.writeFile(target, 'zero', { mode: 0o644 });
      await write(target, 'one');
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      await write(target, 'two');
      expect(await fs.readFile(target, 'utf8')).toContain('two');
      expect(await residue()).toEqual([]);
    });

    it('retries EEXIST with a new temp name and fails after bounded attempts', async () => {
      const realOpen = fs.open.bind(fs);
      const names: string[] = [];
      const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (typeof args[1] === 'string' && names.length < 2) {
          names.push(String(args[0]));
          throw errnoError('EEXIST');
        }
        return realOpen(...args);
      });
      await write(target, 'one');
      expect(new Set(names).size).toBe(2);
      expect(await fs.readFile(target, 'utf8')).toContain('one');

      // Every attempt now collides with a file that really exists.
      const taken: string[] = [];
      spy.mockReset();
      spy.mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const name = String(args[0]);
        taken.push(name);
        await fs.writeFile(name, 'taken');
        return realOpen(...args);
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EEXIST' });
      expect(taken).toHaveLength(8);
      expect(new Set(taken).size).toBe(8);
      for (const name of taken) {
        expect(await fs.readFile(name, 'utf8')).toBe('taken');
      }
      expect(await fs.readFile(target, 'utf8')).toContain('one');
    });

    it('leaves old content intact and removes temp file when handle.sync fails', async () => {
      await write(target, 'one');
      const rename = vi.spyOn(fs, 'rename');
      const counter = failTempHandle('sync', 'EIO');
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EIO' });
      expect(rename).not.toHaveBeenCalled();
      expect(counter.closed).toBe(1);
      expect(await fs.readFile(target, 'utf8')).toContain('one');
      expect(await residue()).toEqual([]);
    });

    it('leaves old content intact and removes temp file when handle.writeFile fails', async () => {
      await write(target, 'one');
      const rename = vi.spyOn(fs, 'rename');
      const counter = failTempHandle('writeFile', 'ENOSPC');
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(rename).not.toHaveBeenCalled();
      expect(counter.closed).toBe(1);
      expect(await fs.readFile(target, 'utf8')).toContain('one');
      expect(await residue()).toEqual([]);
    });

    it('leaves old content intact and removes temp file when rename fails', async () => {
      await write(target, 'one');
      vi.spyOn(fs, 'rename').mockRejectedValue(errnoError('EXDEV'));
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EXDEV' });
      expect(await fs.readFile(target, 'utf8')).toContain('one');
      expect(await residue()).toEqual([]);
    });

    it('fails the write when directory sync fails', async () => {
      const realOpen = fs.open.bind(fs);
      let closed = 0;
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (typeof args[1] === 'number') {
          vi.spyOn(handle, 'sync').mockRejectedValue(errnoError('EIO'));
          const realClose = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            closed += 1;
            return realClose();
          });
        }
        return handle;
      });
      await expect(write(target, 'one')).rejects.toMatchObject({ code: 'EIO' });
      expect(closed).toBe(1);
    });
  });
}

describeAtomicWriter('writeJsonAtomically', (filePath, content) =>
  writeJsonAtomically(filePath, { content }),
);

describeAtomicWriter('writeBytesAtomically', (filePath, content) =>
  writeBytesAtomically(filePath, Buffer.from(content, 'utf8')),
);

describe('atomic write refusals', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-write-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writeJsonAtomically rejects on throwing getter or unserializable input without touching target', async () => {
    const target = path.join(dir, 'state.json');
    await fs.writeFile(target, 'one');
    const throwing = {
      get value(): string {
        throw new Error('getter refused');
      },
    };
    await expect(writeJsonAtomically(target, throwing)).rejects.toThrow('getter refused');
    await expect(writeJsonAtomically(target, { value: 1n })).rejects.toThrow(TypeError);
    expect(await fs.readFile(target, 'utf8')).toBe('one');
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });

  it('writeBytesAtomically rejects when parent directory creation fails', async () => {
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, 'a file');
    await expect(
      writeBytesAtomically(path.join(blocker, 'nested', 'state.bin'), Buffer.from('one')),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(await fs.readFile(blocker, 'utf8')).toBe('a file');
  });
});
