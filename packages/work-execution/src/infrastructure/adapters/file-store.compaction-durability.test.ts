import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeRecordListStore } from './file-store.js';
import type { StateFileDescriptor } from './file-store.js';

const DATA = 'data.json';

function storeBytes(ids: string[]): Buffer {
  return Buffer.from(`${JSON.stringify(ids.map((id) => ({ id })), null, 2)}\n`, 'utf8');
}

function eioError(): Error & { code: string } {
  return Object.assign(new Error('sync failed'), { code: 'EIO' });
}

describe('compaction swap durability', () => {
  let stateDir: string;
  let filePath: string;
  let tempPath: string;
  const original = storeBytes(['a', 'b', 'c']);

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-compaction-durability-'));
    filePath = path.join(stateDir, DATA);
    tempPath = `${filePath}.compacted`;
    await fs.writeFile(filePath, original);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  interface DurabilitySpies {
    events: string[];
    compact: () => Promise<Awaited<ReturnType<NonNullable<StateFileDescriptor['compact']>>>>;
  }

  /**
   * Spies on the `fs` object the store uses: every handle opened on the compaction temp file
   * or on the store's own directory gets a recording (and optionally failing) `sync`, and the
   * rename out of the temp file is recorded. Other handles (the lock file, the quarantine
   * copy, the restore's random-named temp file) pass through uncounted.
   */
  function spyDurability(options: { failTempSync?: boolean; failDirectorySync?: boolean; failRestoreRename?: boolean }): DurabilitySpies {
    const events: string[] = [];
    const realOpen = fs.open.bind(fs);
    const realRename = fs.rename.bind(fs);
    let directorySyncFailed = false;
    let swapped = false;
    vi.spyOn(fs, 'open').mockImplementation((async (target: fs.FileHandle | string, flags?: string, mode?: number) => {
      const handle = await realOpen(target as string, flags, mode);
      const opened = String(target);
      if (opened !== tempPath && opened !== stateDir) return handle;
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        if (opened === tempPath) {
          if (options.failTempSync) throw eioError();
          events.push('temp sync');
        } else {
          if (options.failDirectorySync && !directorySyncFailed) {
            directorySyncFailed = true;
            throw eioError();
          }
          events.push('directory sync');
        }
        return realSync();
      });
      return handle;
    }) as typeof fs.open);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (swapped && options.failRestoreRename && String(to) === filePath) {
        throw new Error('rename denied');
      }
      await realRename(from, to);
      if (String(from) === tempPath) {
        swapped = true;
        events.push('rename');
      }
    });
    return {
      events,
      compact: () => {
        const descriptor = describeRecordListStore(DATA, (raw) => raw as { id: string });
        return descriptor.compact!({
          stateDir,
          keepIds: ['a'],
          expectedCurrentSha256: createHash('sha256').update(original).digest('hex'),
        });
      },
    };
  }

  it('syncs the temp file before the rename and the directory after it', async () => {
    const spies = spyDurability({});
    const outcome = await spies.compact();

    expect(outcome.status).toBe('compacted');
    expect(spies.events).toEqual(['temp sync', 'rename', 'directory sync']);
  });

  it('leaves the compacted store owner-only', async () => {
    const spies = spyDurability({});
    const outcome = await spies.compact();

    expect(outcome.status).toBe('compacted');
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('refuses and keeps the store when the temp file cannot be synced', async () => {
    const spies = spyDurability({ failTempSync: true });
    const outcome = await spies.compact();

    expect(outcome.status).toBe('refused');
    if (outcome.status === 'refused') {
      expect(outcome.reason).toBe('the compaction failed (sync failed)');
    }
    expect(await fs.readFile(filePath)).toEqual(original);
    await expect(fs.access(tempPath)).rejects.toThrow();
  });

  it('restores the previous bytes when the directory sync fails', async () => {
    const spies = spyDurability({ failDirectorySync: true });
    const outcome = await spies.compact();

    expect(outcome).toEqual({
      status: 'refused',
      reason: 'the compacted file could not be made durable; the previous bytes were restored (EIO)',
    });
    expect(await fs.readFile(filePath)).toEqual(original);
  });

  it('says so when the previous bytes cannot be restored', async () => {
    const spies = spyDurability({ failDirectorySync: true, failRestoreRename: true });
    const outcome = await spies.compact();

    expect(outcome).toEqual({
      status: 'refused',
      reason: 'the compacted file could not be made durable and the previous bytes could not be restored (EIO)',
    });
    expect(await fs.readFile(filePath)).toEqual(storeBytes(['a']));
  });
});
