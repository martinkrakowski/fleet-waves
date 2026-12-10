import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeJsonAtomically } from './file-store.js';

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
    events.push(isDirectory ? 'open-dir' : `open:${String(flags)}:${(mode as number).toString(8)}`);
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
      await write(target, 'one');
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      await write(target, 'two');
      expect(await fs.readFile(target, 'utf8')).toContain('two');
      expect(await residue()).toEqual([]);
    });

    it('concurrent writers produce one valid file and no temp residue', async () => {
      await Promise.all(Array.from({ length: 24 }, (_, i) => write(target, `writer-${i}`)));
      const text = await fs.readFile(target, 'utf8');
      expect(text).toMatch(/writer-\d+/);
      expect(await fs.readdir(dir)).toEqual(['state.json']);
    }, 30_000);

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

      spy.mockReset();
      let calls = 0;
      spy.mockImplementation(async () => {
        calls += 1;
        throw errnoError('EEXIST');
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EEXIST' });
      expect(calls).toBe(8);
      expect(await fs.readFile(target, 'utf8')).toContain('one');
    });

    it('does not follow a symbolic link planted at a temp name', async () => {
      const victim = path.join(dir, 'victim.txt');
      await fs.writeFile(victim, 'untouched');
      const realOpen = fs.open.bind(fs);
      let planted = false;
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (!planted && typeof args[1] === 'string') {
          planted = true;
          await fs.symlink(victim, String(args[0]));
        }
        return realOpen(...args);
      });
      await write(target, 'one');
      expect(planted).toBe(true);
      expect(await fs.readFile(victim, 'utf8')).toBe('untouched');
      expect(await fs.readFile(target, 'utf8')).toContain('one');
    });

    it('propagates non-EEXIST open errors without retrying', async () => {
      await write(target, 'one');
      let calls = 0;
      vi.spyOn(fs, 'open').mockImplementation(async () => {
        calls += 1;
        throw errnoError('EACCES');
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EACCES' });
      expect(calls).toBe(1);
      expect(await fs.readFile(target, 'utf8')).toContain('one');
    });

    it('leaves old content intact and removes temp file when handle.sync fails', async () => {
      await write(target, 'one');
      const realOpen = fs.open.bind(fs);
      const rename = vi.spyOn(fs, 'rename');
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        vi.spyOn(handle, 'sync').mockRejectedValue(errnoError('EIO'));
        return handle;
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EIO' });
      expect(rename).not.toHaveBeenCalled();
      expect(await fs.readFile(target, 'utf8')).toContain('one');
      expect(await residue()).toEqual([]);
    });

    it('closes the temp handle and removes the temp file when handle.sync fails', async () => {
      await write(target, 'one');
      const realOpen = fs.open.bind(fs);
      let closed = 0;
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (typeof args[1] === 'string') {
          const realClose = handle.close.bind(handle);
          vi.spyOn(handle, 'sync').mockRejectedValue(errnoError('EIO'));
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            closed += 1;
            return realClose();
          });
        }
        return handle;
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EIO' });
      expect(closed).toBe(1);
      expect(await residue()).toEqual([]);
    });

    it('leaves old content intact and removes temp file when handle.writeFile fails', async () => {
      await write(target, 'one');
      const realOpen = fs.open.bind(fs);
      const rename = vi.spyOn(fs, 'rename');
      let closed = 0;
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (typeof args[1] === 'string') {
          const realClose = handle.close.bind(handle);
          vi.spyOn(handle, 'writeFile').mockRejectedValue(errnoError('ENOSPC'));
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            closed += 1;
            return realClose();
          });
        }
        return handle;
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(rename).not.toHaveBeenCalled();
      expect(closed).toBe(1);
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
      await write(target, 'one');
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
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EIO' });
      expect(closed).toBe(1);
      expect(await fs.readFile(target, 'utf8')).toContain('two');
      expect(await residue()).toEqual([]);
    });

    it('fails the write when the directory cannot be opened', async () => {
      await write(target, 'one');
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (typeof args[1] === 'number') throw errnoError('EIO');
        return realOpen(...args);
      });
      await expect(write(target, 'two')).rejects.toMatchObject({ code: 'EIO' });
      expect(await fs.readFile(target, 'utf8')).toContain('two');
      expect(await residue()).toEqual([]);
    });
  });
}

describeAtomicWriter('writeJsonAtomically durability', (p, c) => writeJsonAtomically(p, c));
