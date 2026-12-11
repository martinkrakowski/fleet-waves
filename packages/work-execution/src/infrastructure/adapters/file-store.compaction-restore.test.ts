import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeRecordListStore } from './file-store.js';

const DATA = 'data.json';

function storeBytes(ids: string[]): Buffer {
  return Buffer.from(`${JSON.stringify(ids.map((id) => ({ id })), null, 2)}\n`, 'utf8');
}

describe('compaction restore after a post-swap mismatch', () => {
  let stateDir: string;
  let filePath: string;
  const original = storeBytes(['a', 'b', 'c']);

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-compaction-restore-'));
    filePath = path.join(stateDir, DATA);
    await fs.writeFile(filePath, original);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  /** Compacts while the read after the swap answers other bytes; `failRestore` also breaks the restore rename. */
  async function compactWithMismatch(failRestore: boolean) {
    const realRead = fs.readFile.bind(fs);
    const realRename = fs.rename.bind(fs);
    let swapped = false;
    let mismatched = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (swapped && failRestore && String(to) === filePath) {
        throw new Error('rename denied');
      }
      await realRename(from, to);
      swapped ||= String(from) === `${filePath}.compacted`;
    });
    vi.spyOn(fs, 'readFile').mockImplementation((async (target: string, options?: BufferEncoding) => {
      if (swapped && !mismatched && target === filePath) {
        mismatched = true;
        return Buffer.from('other bytes');
      }
      return realRead(target, options);
    }) as typeof fs.readFile);

    const descriptor = describeRecordListStore(DATA, (raw) => raw as { id: string });
    return descriptor.compact!({
      stateDir,
      keepIds: ['a'],
      expectedCurrentSha256: createHash('sha256').update(original).digest('hex'),
    });
  }

  it('compactVersionedRecordList returns a restore-failed refusal when post-swap verification mismatches and restore throws', async () => {
    await expect(compactWithMismatch(true)).resolves.toEqual({
      status: 'refused',
      reason:
        'the compacted file could not be verified after the swap and the previous bytes could not be restored (rename denied)',
    });
  });

  it('compactVersionedRecordList restores previous bytes when post-swap verification mismatches and restore succeeds', async () => {
    await expect(compactWithMismatch(false)).resolves.toEqual({
      status: 'refused',
      reason: 'the compacted file did not verify after the swap; the previous bytes were restored',
    });
    vi.restoreAllMocks();
    expect(await fs.readFile(filePath)).toEqual(original);
  });
});
