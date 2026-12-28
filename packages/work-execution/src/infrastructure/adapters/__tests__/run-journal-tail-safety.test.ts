import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateFileUnreadableReadOnlyError } from '../file-store.js';
import { appendRunJournalTailLine, readRunJournalTail, runJournalTailPath } from '../run-journal-tail.js';

/**
 * A reader stub that accepts no record: the safety tests below only exercise
 * the open and directory-sync paths, never record parsing, so a stub that
 * refuses everything keeps the boundary honest without importing the journal
 * record's schema.
 */
const refuseRecord = (): { readonly status: 'invalid' } => ({ status: 'invalid' });

async function inTempDir(action: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rjt-safety-'));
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

describe('run journal tail safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends to a relative tail path using its own directory', async () => {
    await inTempDir(async (dir) => {
      const relativeTarget = 'bare-name.state';
      const openSpy = openRelativePathsIn(dir);
      await appendRunJournalTailLine(relativeTarget, null, [], '{"kind":"entry"}');
      const directoryPaths = openSpy.mock.calls
        .filter(([openedPath, flags]) => typeof openedPath === 'string' && typeof flags === 'number' && (flags & fsConstants.O_DIRECTORY) !== 0)
        .map(([openedPath]) => openedPath);
      expect(directoryPaths).toContain('.');
      expect(await fs.readdir(dir)).toEqual([path.basename(runJournalTailPath(relativeTarget))]);
    });
  });

  it('refuses a FIFO at the tail path without hanging', async (ctx) => {
    await inTempDir(async (dir) => {
      const fifoPath = runJournalTailPath(path.join(dir, 'journal.state'));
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
      await expect(readRunJournalTail(path.join(dir, 'journal.state'), refuseRecord)).rejects.toBeInstanceOf(
        StateFileUnreadableReadOnlyError,
      );
    });
  }, 10_000);
});
