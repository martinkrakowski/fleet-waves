import { accessSync, constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, vi } from 'vitest';

/**
 * Makes every `FileHandle.sync()` of the calling test file return at once. On a busy disk one flush
 * can take a second, and a test sees no difference: what is written is read back from memory.
 * That a store flushes, and in which order, is tested in the files that count the calls.
 */
export function withoutDiskFlushes(): void {
  let restore = (): void => {};
  beforeEach(async () => {
    const handle = await fs.open(process.execPath, 'r');
    try {
      const spy = vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'sync').mockResolvedValue(undefined);
      restore = () => spy.mockRestore();
    } finally {
      await handle.close();
    }
  });
  afterEach(() => restore());
}

/**
 * A parent for small temporary folders whose files are flushed by other programs, such as git:
 * memory where the host has it, else the usual temporary folder.
 */
export function memoryTmpdir(): string {
  try {
    accessSync('/dev/shm', constants.W_OK | constants.X_OK);
    return '/dev/shm';
  } catch {
    return tmpdir();
  }
}
