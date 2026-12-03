import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { INVARIANT_IDS, type InvariantResult } from '../../../domain/invariant-checks.js';
import { INVARIANT_JOURNAL_FILE, InvariantJournalAdapter } from '../InvariantJournalAdapter.adapter.js';

const run = (tag: string): readonly InvariantResult[] =>
  INVARIANT_IDS.map((id) => ({ id, verdict: 'unknown' as const, evidence: [`refusal:probe-unavailable ${tag}`], observedAt: '2026-12-02T12:00:00.000Z' }));

describe('InvariantJournalAdapter.readRecent', () => {
  it('returns the last N runs oldest first, in memory and on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inv-journal-'));
    try {
      for (const adapter of [new InvariantJournalAdapter(), new InvariantJournalAdapter({ stateDir: dir })]) {
        for (const tag of ['a', 'b', 'c', 'd']) await adapter.append(run(tag));
        const read = await adapter.readRecent(3);
        expect(read.ok && read.runs.map((r) => r[0].evidence[0])).toEqual([
          'refusal:probe-unavailable b',
          'refusal:probe-unavailable c',
          'refusal:probe-unavailable d',
        ]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is empty for a missing journal and malformed for a corrupt line', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inv-journal-'));
    try {
      const adapter = new InvariantJournalAdapter({ stateDir: dir });
      expect(await adapter.readRecent(6)).toEqual({ ok: true, runs: [] });
      await adapter.append(run('a'));
      await writeFile(join(dir, INVARIANT_JOURNAL_FILE), `${await readFile(join(dir, INVARIANT_JOURNAL_FILE), 'utf8')}not json\n`);
      expect(await adapter.readRecent(6)).toEqual({ ok: false, reason: 'malformed' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
