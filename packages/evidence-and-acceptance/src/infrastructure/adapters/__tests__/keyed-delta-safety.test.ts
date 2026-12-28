import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateFileUnreadableReadOnlyError } from '../file-store.js';
import { appendKeyedDeltaLine, keyedDeltaPath, readKeyedDelta } from '../keyed-delta.js';

/**
 * A reader stub that accepts any object record: the safety tests below only
 * exercise the open and directory-sync paths, never record validation.
 */
const acceptRecord = (raw: unknown): unknown => (typeof raw === 'object' && raw !== null ? raw : undefined);

async function inTempDir(action: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kdt-safety-'));
  try {
    await action(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Opens every relative path below `dir`: a bare file name would otherwise be written into the
 * package folder, and stay there when the test process is ended before its clean-up.
 */
function openRelativePathsIn(dir: string) {
  const realOpen = fs.open.bind(fs);
  return vi.spyOn(fs, 'open').mockImplementation((target, flags, mode) =>
    realOpen(typeof target === 'string' ? path.resolve(dir, target) : target, flags, mode),
  );
}

describe('keyed delta safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends to a relative delta path using its own directory', async () => {
    await inTempDir(async (dir) => {
      const relativeTarget = 'bare-name.json';
      const openSpy = openRelativePathsIn(dir);
      await appendKeyedDeltaLine(relativeTarget, null, null, '{"kind":"record"}');
      const directoryPaths = openSpy.mock.calls
        .filter(([openedPath, flags]) => typeof openedPath === 'string' && typeof flags === 'number' && (flags & fsConstants.O_DIRECTORY) !== 0)
        .map(([openedPath]) => openedPath);
      expect(directoryPaths).toContain('.');
      expect(await fs.readdir(dir)).toEqual([path.basename(keyedDeltaPath(relativeTarget))]);
    });
  });

  it('refuses a FIFO at the delta path without hanging', async (ctx) => {
    await inTempDir(async (dir) => {
      const fifoPath = keyedDeltaPath(path.join(dir, 'store.json'));
      let made = false;
      try {
        execFileSync('mkfifo', [fifoPath]);
        made = true;
      } catch {
        made = false;
      }
      if (!made) {
        ctx.skip();
      }
      await expect(readKeyedDelta(path.join(dir, 'store.json'), acceptRecord)).rejects.toBeInstanceOf(
        StateFileUnreadableReadOnlyError,
      );
    });
  }, 10_000);
});
