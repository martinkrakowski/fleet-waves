import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';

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

function relativeTailName(): string {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `.rjt-safety-${unique}.state`;
}

describe('run journal tail safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends to a relative tail path using its own directory', async () => {
    const relativeTarget = relativeTailName();
    try {
      const openSpy = vi.spyOn(fs, 'open');
      await appendRunJournalTailLine(relativeTarget, null, [], '{"kind":"entry"}');
      const directoryPaths = openSpy.mock.calls
        .filter(([openedPath, flags]) => typeof openedPath === 'string' && typeof flags === 'number' && (flags & fsConstants.O_DIRECTORY) !== 0)
        .map(([openedPath]) => openedPath);
      expect(directoryPaths).toContain('.');
    } finally {
      await rm(runJournalTailPath(relativeTarget), { force: true });
    }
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
