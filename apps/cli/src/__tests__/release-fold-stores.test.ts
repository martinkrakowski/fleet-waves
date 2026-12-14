/** The release swap's store hold (CB4, CB4b): both pending folds happen, inside both held locks. */

import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EvidenceAssessmentRepositoryAdapter } from '@fleet/evidence-and-acceptance';
import { LaneRunJournalAdapter, withFileLock } from '@fleet/work-execution';

import { foldStoresAroundSwap } from '../release.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function journalEntry(n: number): never {
  return {
    version: 1,
    entryId: `0${String(n).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: 'run-01JB0000000000000000000001',
    recordedAtIso: '2026-12-13T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'running',
    schemaVersion: 1,
  } as never;
}

function assessment(id: string, revision: number): never {
  return {
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: `head-${id}`,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision,
    updatedAtIso: '2026-12-13T10:00:00.000Z',
  } as never;
}

async function seeded(): Promise<{ dir: string; tail: string; delta: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-release-fold-'));
  dirs.push(dir);
  await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false }).saveAssessment(assessment('a-0', 1));
  const assessments = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true });
  await assessments.saveAssessment(assessment('a-1', 1));
  await assessments.saveAssessment(assessment('a-0', 2));
  const journal = new LaneRunJournalAdapter({ stateDir: dir, tailAppend: true });
  await journal.append(journalEntry(1));
  await journal.append(journalEntry(2));
  const tail = path.join(dir, 'run-journal.json.tail');
  const delta = path.join(dir, 'assessments.json.delta');
  await expect(fs.stat(tail)).resolves.toBeTruthy();
  await expect(fs.stat(delta)).resolves.toBeTruthy();
  return { dir, tail, delta };
}

const gone = { code: 'ENOENT' };

describe('foldStoresAroundSwap', () => {
  it('folds both stores and runs the work with both locks held', async () => {
    const { dir, tail, delta } = await seeded();
    const seen: Record<string, unknown> = {};
    const result = await foldStoresAroundSwap(dir)(async () => {
      seen['tailGone'] = await fs.stat(tail).then(() => false, () => true);
      seen['deltaGone'] = await fs.stat(delta).then(() => false, () => true);
      // Inside the work no other writer can take either lock: this is what keeps a swap from being straddled.
      seen['journalLockHeld'] = await withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 150 }).then(
        () => false,
        () => true,
      );
      seen['assessmentsLockHeld'] = await withFileLock(path.join(dir, 'assessments.json.lock'), () => 'got', { timeoutMs: 150 }).then(
        () => false,
        () => true,
      );
      return 'swapped';
    });
    expect(result).toEqual({ ok: true, value: 'swapped' });
    expect(seen).toEqual({ tailGone: true, deltaGone: true, journalLockHeld: true, assessmentsLockHeld: true });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8'))).toHaveLength(2);
    const snapshot = JSON.parse(await fs.readFile(path.join(dir, 'assessments.json'), 'utf8')) as { id: string; revision: number }[];
    expect(snapshot.map((r) => [r.id, r.revision])).toEqual([['a-0', 2], ['a-1', 1]]);
    // Both locks are released afterwards.
    await expect(withFileLock(path.join(dir, 'assessments.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
    await expect(withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
  });

  it('refuses without running the work when the assessments fold fails, and the run journal is still folded', async () => {
    const { dir, tail, delta } = await seeded();
    const lines = (await fs.readFile(delta, 'utf8')).split('\n');
    lines.splice(1, 0, 'not json');
    await fs.writeFile(delta, lines.join('\n'));
    let ran = false;
    const result = await foldStoresAroundSwap(dir)(async () => {
      ran = true;
      return 'swapped';
    });
    expect(result).toEqual({ ok: false });
    expect(ran).toBe(false);
    await expect(fs.stat(tail)).rejects.toMatchObject(gone);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'run-journal.json'), 'utf8'))).toHaveLength(2);
    expect(await fs.readFile(delta, 'utf8')).toBe(lines.join('\n'));
    await expect(withFileLock(path.join(dir, 'run-journal.json.lock'), () => 'got', { timeoutMs: 500 })).resolves.toBe('got');
  });

  it('an error from the work itself propagates and is not reported as a failed fold', async () => {
    const { dir } = await seeded();
    await expect(
      foldStoresAroundSwap(dir)(async () => {
        throw new Error('repoint failed');
      }),
    ).rejects.toThrow('repoint failed');
  });
});
