import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { KnowledgeEntryRecord } from '../domain/knowledge-records.js';
import { KeeperPublicationAdapter } from '../infrastructure/adapters/KeeperPublicationAdapter.adapter.js';

function entry(id: string, revision = 1): KnowledgeEntryRecord {
  return {
    id,
    version: '1',
    projectId: 'project-1',
    sourceAttemptId: 'attempt-1',
    sourceCommitSha: 'abc123',
    claimText: `claim for ${id}`,
    pathPrefixes: [],
    sharedAcrossProjects: false,
    disposition: 'accepted',
    verification: 'supported',
    checkerId: 'checker-1',
    dispositionReason: null,
    supersededById: null,
    checks: [],
    reuses: [],
    revision,
    createdAtIso: '2026-01-01T00:00:00.000Z',
    updatedAtIso: '2026-01-01T00:00:00.000Z',
  };
}

describe('keeper shelf publication safety', () => {
  let stateDir: string;
  let shelfPath: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'keeper-shelf-'));
    shelfPath = join(stateDir, 'keepers-shelf.json');
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  async function shelf(): Promise<Array<{ id: string; revision: number }>> {
    return JSON.parse(await readFile(shelfPath, 'utf8')) as Array<{ id: string; revision: number }>;
  }

  async function expectFailedAndUntouched(content: string): Promise<string> {
    await writeFile(shelfPath, content, 'utf8');
    const adapter = new KeeperPublicationAdapter({ stateDir });
    const result = await adapter.publishKeeperToShelf({ entry: entry('keeper-a') });
    expect(result.outcome).toBe('failed');
    expect(await readFile(shelfPath, 'utf8')).toBe(content);
    return result.outcome === 'failed' ? result.reason : '';
  }

  it('concurrent shelf publishes preserve all entries under file lock', async () => {
    const adapter = new KeeperPublicationAdapter({ stateDir });
    const ids = Array.from({ length: 12 }, (_, index) => `keeper-${index}`);
    const results = await Promise.all(
      ids.map((id) => adapter.publishKeeperToShelf({ entry: entry(id) })),
    );
    expect(results.map((result) => result.outcome)).toEqual(ids.map(() => 'published'));
    expect((await shelf()).map((kept) => kept.id).sort()).toEqual([...ids].sort());
  });

  it('duplicate keeper entry id is deduplicated on shelf', async () => {
    const adapter = new KeeperPublicationAdapter({ stateDir });
    await adapter.publishKeeperToShelf({ entry: entry('keeper-a') });
    const written = await readFile(shelfPath, 'utf8');
    const again = await adapter.publishKeeperToShelf({
      entry: { ...entry('keeper-a'), claimText: 'resent claim' },
    });
    expect(again.outcome).toBe('published');
    expect(await readFile(shelfPath, 'utf8')).toBe(written);
    expect(await shelf()).toHaveLength(1);
  });

  it('same id with a higher revision is appended', async () => {
    const adapter = new KeeperPublicationAdapter({ stateDir });
    await adapter.publishKeeperToShelf({ entry: entry('keeper-a', 1) });
    await adapter.publishKeeperToShelf({ entry: entry('keeper-a', 2) });
    expect((await shelf()).map((kept) => kept.revision)).toEqual([1, 2]);
  });

  it('lock contention timeout returns failed outcome', async () => {
    await writeFile(shelfPath, '[]\n', 'utf8');
    await writeFile(`${shelfPath}.lock`, 'held elsewhere', 'utf8');
    const adapter = new KeeperPublicationAdapter({ stateDir, lockTimeoutMs: 200 });
    const result = await adapter.publishKeeperToShelf({ entry: entry('keeper-a') });
    expect(result).toMatchObject({ outcome: 'failed' });
    expect(await readFile(shelfPath, 'utf8')).toBe('[]\n');
    expect(await readFile(`${shelfPath}.lock`, 'utf8')).toBe('held elsewhere');
  });

  it('corrupt or non-array shelf returns failed outcome without overwriting', async () => {
    await expectFailedAndUntouched('{not json');
    await expectFailedAndUntouched('{"id":"keeper-a"}');
  });

  it('shelf with a non-record element returns failed outcome without overwriting', async () => {
    for (const element of ['null', '7', '[]', '{"revision":1}']) {
      const reason = await expectFailedAndUntouched(`[{"id":"ok","revision":1},${element}]`);
      expect(reason).toContain('element 1 is not a keeper record');
    }
  });
});
