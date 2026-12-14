import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EvidenceAssessmentRecord } from '../../domain/evidence-records.js';
import { EvidenceAssessmentRevisionConflictError } from '../../application/ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import { EvidenceAssessmentRepositoryAdapter } from './EvidenceAssessmentRepositoryAdapter.adapter.js';
import { StateFileUnreadableReadOnlyError } from './file-store.js';
import { keyedDeltaPath } from './keyed-delta.js';
import { EVIDENCE_AND_ACCEPTANCE_STATE_FILES } from './state-files.js';

function record(id: string, revision: number, head = `head-${id}`): EvidenceAssessmentRecord {
  return {
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: head,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: ['test'],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision,
    updatedAtIso: `2026-12-13T10:00:${String(revision).padStart(2, '0')}.000Z`,
  };
}

describe('EvidenceAssessmentRepositoryAdapter delta appends', () => {
  let dir: string;
  let snapshot: string;
  let delta: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assess-delta-'));
    snapshot = path.join(dir, 'assessments.json');
    delta = keyedDeltaPath(snapshot);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const on = (): EvidenceAssessmentRepositoryAdapter =>
    new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true });
  const off = (): EvidenceAssessmentRepositoryAdapter =>
    new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });

  async function seed(count: number): Promise<void> {
    const writer = off();
    for (let i = 0; i < count; i += 1) {
      await writer.saveAssessment(record(`a-${i}`, 1));
    }
  }

  it('appends one line per save and leaves the snapshot file untouched', async () => {
    await seed(200);
    const before = await fs.stat(snapshot);
    const bytesBefore = await fs.readFile(snapshot);
    const adapter = on();
    await adapter.saveAssessment(record('a-5', 2));
    const sizeAfterOne = (await fs.stat(delta)).size;
    await adapter.saveAssessment(record('a-new', 1));
    const after = await fs.stat(snapshot);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await fs.readFile(snapshot)).toEqual(bytesBefore);
    const lines = (await fs.readFile(delta, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(3); // header + two records
    expect((await fs.stat(delta)).size).toBeGreaterThan(sizeAfterOne);
    expect((await adapter.findAssessmentById('a-5'))?.revision).toBe(2);
    expect((await adapter.findAssessmentById('a-new'))?.revision).toBe(1);
    expect((await adapter.findAssessmentByHead('head-a-7'))?.id).toBe('a-7');
  });

  it('keeps the revision guard across snapshot and delta', async () => {
    await seed(3);
    const adapter = on();
    await adapter.saveAssessment(record('a-1', 2));
    await expect(adapter.saveAssessment(record('a-1', 2))).rejects.toBeInstanceOf(EvidenceAssessmentRevisionConflictError);
    await expect(adapter.saveAssessment(record('a-0', 1))).rejects.toBeInstanceOf(EvidenceAssessmentRevisionConflictError);
  });

  it('a fresh process (cold adapter) sees the same merged view', async () => {
    await seed(5);
    await on().saveAssessment(record('a-2', 3));
    const cold = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await cold.findAssessmentById('a-2'))?.revision).toBe(3);
  });

  it('compacting folds to exactly what the old writer would have produced', async () => {
    await seed(4);
    const adapter = on();
    await adapter.saveAssessment(record('a-1', 2));
    await adapter.saveAssessment(record('a-9', 1));
    await adapter.saveAssessment(record('a-1', 3));
    const result = await adapter.compactDelta();
    expect(result).toEqual({ outcome: 'compacted', folded: 3 });
    await expect(fs.stat(delta)).rejects.toThrow();
    const folded = await fs.readFile(snapshot, 'utf8');

    await fs.rm(snapshot);
    const reference = off();
    for (let i = 0; i < 4; i += 1) {
      await reference.saveAssessment(record(`a-${i}`, 1));
    }
    await reference.saveAssessment(record('a-1', 2));
    await reference.saveAssessment(record('a-9', 1));
    await reference.saveAssessment(record('a-1', 3));
    expect(await fs.readFile(snapshot, 'utf8')).toBe(folded);
    expect(await adapter.compactDelta()).toEqual({ outcome: 'none', folded: 0 });
  });

  it('compacts by itself past the record threshold and keeps every record', async () => {
    const adapter = on();
    for (let i = 0; i < 600; i += 1) {
      await adapter.saveAssessment(record(`k-${i % 40}`, Math.floor(i / 40) + 1));
    }
    const view = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    for (let k = 0; k < 40; k += 1) {
      expect((await view.findAssessmentById(`k-${k}`))?.revision).toBe(15);
    }
    const lines = (await fs.readFile(delta, 'utf8').catch(() => '')).split('\n').filter((l) => l !== '');
    expect(lines.length).toBeLessThan(512 + 1);
  }, 60_000);

  it('a torn final line is ignored and the next save cuts it away', async () => {
    await seed(2);
    const adapter = on();
    await adapter.saveAssessment(record('a-0', 2));
    await fs.appendFile(delta, '{"id":"a-1","revis');
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-0'))?.revision).toBe(2);
    expect((await reader.findAssessmentById('a-1'))?.revision).toBe(1);
    await adapter.saveAssessment(record('a-1', 2));
    const text = await fs.readFile(delta, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('"revis{');
    expect((await reader.findAssessmentById('a-1'))?.revision).toBe(2);
  });

  it('garbage inside the delta is unreadable for a read-only reader, and nothing is written', async () => {
    await seed(2);
    await on().saveAssessment(record('a-0', 2));
    const original = await fs.readFile(delta, 'utf8');
    const lines = original.split('\n');
    lines.splice(1, 0, 'not json');
    await fs.writeFile(delta, lines.join('\n'));
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    await expect(reader.findAssessmentById('a-0')).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await fs.readFile(delta, 'utf8')).toBe(lines.join('\n'));
  });

  it('a crash between the compaction rename and the unlink leaves a consumed delta that is ignored then removed', async () => {
    await seed(3);
    const adapter = on();
    await adapter.saveAssessment(record('a-1', 2));
    const savedDelta = await fs.readFile(delta);
    await adapter.compactDelta();
    await fs.writeFile(delta, savedDelta); // the unlink never happened
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-1'))?.revision).toBe(2);
    await on().saveAssessment(record('a-2', 2));
    const after = (await fs.readFile(delta, 'utf8')).trimEnd().split('\n');
    expect(after).toHaveLength(2); // a fresh delta: header + one record
    expect((await reader.findAssessmentById('a-1'))?.revision).toBe(2);
    expect((await reader.findAssessmentById('a-2'))?.revision).toBe(2);
  });

  it('refuses (changes nothing) when an older writer rewrote the snapshot under a live delta', async () => {
    await seed(3);
    await on().saveAssessment(record('a-1', 5));
    const deltaBytes = await fs.readFile(delta);
    // Older build: reads only the snapshot, saves a record, rewrites the whole array.
    const old = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    old[0] = record('a-0', 2);
    await fs.writeFile(`${snapshot}.tmp`, JSON.stringify(old, null, 2));
    await fs.rename(`${snapshot}.tmp`, snapshot);
    const snapshotBytes = await fs.readFile(snapshot);
    await expect(on().saveAssessment(record('a-2', 2))).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(
      new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true }).findAssessmentById('a-1'),
    ).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await fs.readFile(delta)).toEqual(deltaBytes);
    expect(await fs.readFile(snapshot)).toEqual(snapshotBytes);
  });

  it('refuses a symlinked delta', async () => {
    await seed(1);
    await fs.writeFile(path.join(dir, 'elsewhere'), '');
    await fs.symlink(path.join(dir, 'elsewhere'), delta);
    await expect(
      new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true }).findAssessmentById('a-0'),
    ).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
  });

  it('a save with appends off folds a pending delta into the snapshot', async () => {
    await seed(2);
    await on().saveAssessment(record('a-0', 2));
    await off().saveAssessment(record('a-1', 2));
    await expect(fs.stat(delta)).rejects.toThrow();
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-0'))?.revision).toBe(2);
    expect((await reader.findAssessmentById('a-1'))?.revision).toBe(2);
  });

  it('withDeltaFolded folds first and runs the work, never running it when the fold fails', async () => {
    await seed(2);
    const adapter = on();
    await adapter.saveAssessment(record('a-0', 2));
    const ran: string[] = [];
    const ok = await adapter.withDeltaFolded(async () => {
      ran.push('work');
      await expect(fs.stat(delta)).rejects.toThrow();
      return 7;
    });
    expect(ok).toEqual({ ok: true, value: 7 });

    await adapter.saveAssessment(record('a-0', 3));
    const lines = (await fs.readFile(delta, 'utf8')).split('\n');
    lines.splice(1, 0, 'not json');
    await fs.writeFile(delta, lines.join('\n'));
    const refused = await adapter.withDeltaFolded(async () => {
      ran.push('must-not-run');
      return 1;
    });
    expect(refused).toEqual({ ok: false });
    expect(ran).toEqual(['work']);
  });

  it('a delta-appending adapter serves repeat reads from its retained snapshot', async () => {
    await seed(50);
    const adapter = on();
    await adapter.saveAssessment(record('a-3', 2));
    const original = await fs.readFile(snapshot);
    expect((await adapter.findAssessmentById('a-3'))?.revision).toBe(2);
    expect(await fs.readFile(snapshot)).toEqual(original);
  });

  it('state restore refuses while a delta is pending', async () => {
    await seed(2);
    await on().saveAssessment(record('a-0', 2));
    const descriptor = EVIDENCE_AND_ACCEPTANCE_STATE_FILES[0] as (typeof EVIDENCE_AND_ACCEPTANCE_STATE_FILES)[number];
    await fs.writeFile(snapshot, '{ broken');
    const candidate = Buffer.from(JSON.stringify([record('a-0', 1)]));
    const current = await fs.readFile(snapshot);
    const { createHash } = await import('node:crypto');
    const outcome = await descriptor.restore({
      stateDir: dir,
      candidate,
      expectedCurrentSha256: createHash('sha256').update(current).digest('hex'),
    } as never);
    expect(outcome).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(outcome)).toContain('pending delta');
    expect(await fs.readFile(snapshot)).toEqual(current);
  });
});
