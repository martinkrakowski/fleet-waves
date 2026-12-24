import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeJsonAtomically } from './file-store.js';

interface Faults {
  readonly fileSync?: Error;
  readonly directorySync?: Error;
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

/**
 * Records the ordered steps of a write against the real filesystem. A directory is told from a
 * file by its numeric open flags. A sync named in `faults` fails in place of the real one.
 */
function traceWrite(events: string[], faults: Faults = {}): void {
  const realOpen = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const [openedPath, flags, mode] = args;
    const handle = await realOpen(...args);
    const isDirectory = typeof flags === 'number';
    events.push(
      isDirectory ? `open-dir:${String(openedPath)}` : `open:${String(flags)}:${(mode as number).toString(8)}`,
    );
    const realWrite = handle.writeFile.bind(handle);
    const realSync = handle.sync.bind(handle);
    vi.spyOn(handle, 'writeFile').mockImplementation(async (...a: Parameters<typeof realWrite>) => {
      events.push('write');
      return realWrite(...a);
    });
    vi.spyOn(handle, 'sync').mockImplementation(async () => {
      events.push(isDirectory ? 'sync-dir' : 'sync');
      const fault = isDirectory ? faults.directorySync : faults.fileSync;
      if (fault !== undefined) throw fault;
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

describe('writeJsonAtomically', () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-file-store-'));
    target = path.join(dir, 'state.json');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes a temporary file, syncs it, renames it, then syncs the directory', async () => {
    const events: string[] = [];
    traceWrite(events);
    await writeJsonAtomically(target, { value: 'one' });
    expect(events).toEqual(['open:wx:600', 'write', 'sync', 'rename', `open-dir:${dir}`, 'sync-dir']);
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ value: 'one' });
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });

  it('keeps the old file and leaves no temporary file when the sync fails', async () => {
    await writeJsonAtomically(target, { value: 'old' });
    const events: string[] = [];
    traceWrite(events, { fileSync: errnoError('EIO') });
    await expect(writeJsonAtomically(target, { value: 'new' })).rejects.toMatchObject({ code: 'EIO' });
    expect(events).toEqual(['open:wx:600', 'write', 'sync']);
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ value: 'old' });
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });

  it('reports a failed sync of the directory as a failed write', async () => {
    const events: string[] = [];
    traceWrite(events, { directorySync: errnoError('EIO') });
    await expect(writeJsonAtomically(target, { value: 'one' })).rejects.toMatchObject({ code: 'EIO' });
    expect(events.at(-1)).toBe('sync-dir');
  });
});
