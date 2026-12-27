import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';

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

function relativeDeltaName(): string {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `.kdt-safety-${unique}.json`;
}

describe('keyed delta safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends to a relative delta path using its own directory', async () => {
    const relativeTarget = relativeDeltaName();
    try {
      const openSpy = vi.spyOn(fs, 'open');
      await appendKeyedDeltaLine(relativeTarget, null, null, '{"kind":"record"}');
      const directoryPaths = openSpy.mock.calls
        .filter(([openedPath, flags]) => typeof openedPath === 'string' && typeof flags === 'number' && (flags & fsConstants.O_DIRECTORY) !== 0)
        .map(([openedPath]) => openedPath);
      expect(directoryPaths).toContain('.');
    } finally {
      await rm(keyedDeltaPath(relativeTarget), { force: true });
    }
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
