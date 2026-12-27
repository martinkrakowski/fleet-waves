import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EvidenceAssessmentRecord } from '../../domain/evidence-records.js';
import { EvidenceAssessmentRevisionConflictError } from '../../application/ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import {
  ASSESSMENT_DELTA_CLEANUP_FAILED,
  ASSESSMENT_DELTA_COMPACTION_FAILED,
  ASSESSMENT_SNAPSHOT_MAX_BYTES,
  AssessmentDeltaFullError,
  AssessmentSnapshotTooLargeError,
  EvidenceAssessmentRepositoryAdapter,
  parseAssessmentStateRecord,
} from './EvidenceAssessmentRepositoryAdapter.adapter.js';
import { StateFileUnreadableError, StateFileUnreadableReadOnlyError } from './file-store.js';
import {
  KEYED_DELTA_COMPACT_BYTES,
  KEYED_DELTA_MAX_BYTES,
  KEYED_DELTA_MAX_LINE_BYTES,
  keyedDeltaExists,
  keyedDeltaLineBytes,
  keyedDeltaPath,
} from './keyed-delta.js';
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
    vi.restoreAllMocks();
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

  it('refuses a delta line without its lists and leaves both files unchanged', async () => {
    await seed(1);
    await on().saveAssessment(record('a-0', 2));
    const originalDelta = await fs.readFile(delta, 'utf8');
    const snapshotBytes = await fs.readFile(snapshot);
    const lines = originalDelta.trimEnd().split('\n');
    const header = lines[0] ?? '';
    const complete = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
    const missingLists: Record<string, unknown> = { ...complete };
    delete missingLists.requiredChecks;
    delete missingLists.reviewReceipts;
    const malformedLines: Record<string, unknown>[] = [
      missingLists,
      { ...complete, blockers: 'ab' },
      { ...complete, verificationReceipts: { '0': {}, length: 1 } },
      { ...complete, reviewReceipts: [null] },
    ];
    for (const malformed of malformedLines) {
      const malformedText = `${header}\n${JSON.stringify(malformed)}\n`;
      await fs.writeFile(delta, malformedText);
      const deltaBytes = await fs.readFile(delta);
      for (const reader of [on(), new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true })]) {
        const error = await reader.findAssessmentById('a-0').catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(StateFileUnreadableReadOnlyError);
        expect(error).not.toBeInstanceOf(TypeError);
      }
      expect(await fs.readFile(delta)).toEqual(deltaBytes);
      expect(await fs.readFile(snapshot)).toEqual(snapshotBytes);
    }
  });

  it('refuses a snapshot record with a malformed list without a TypeError', async () => {
    const base = record('a-0', 1);
    const missingRequiredChecks: Record<string, unknown> = { ...base };
    delete missingRequiredChecks.requiredChecks;
    const missingBlockers: Record<string, unknown> = { ...base };
    delete missingBlockers.blockers;
    const malformedRecords: Record<string, unknown>[] = [
      { ...base, requiredChecks: 'test' },
      { ...base, blockers: 'blocker' },
      { ...base, requiredChecks: { '0': 'test', length: 1 } },
      { ...base, blockers: { '0': 'blocker', length: 1 } },
      { ...base, reviewReceipts: [null] },
      missingRequiredChecks,
      missingBlockers,
    ];
    for (const [index, malformed] of malformedRecords.entries()) {
      const caseDir = path.join(dir, `malformed-${index}`);
      await fs.mkdir(caseDir);
      const caseSnapshot = path.join(caseDir, 'assessments.json');
      const original = `${JSON.stringify([malformed], null, 2)}\n`;
      await fs.writeFile(caseSnapshot, original, 'utf8');

      const readOnly = new EvidenceAssessmentRepositoryAdapter({ stateDir: caseDir, readOnly: true });
      const readOnlyError = await readOnly.findAssessmentById('a-0').catch((caught: unknown) => caught);
      expect(readOnlyError).toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(readOnlyError).not.toBeInstanceOf(TypeError);
      expect(await fs.readFile(caseSnapshot, 'utf8')).toBe(original);
      expect(await fs.readdir(caseDir)).toEqual(['assessments.json']);

      const writable = new EvidenceAssessmentRepositoryAdapter({ stateDir: caseDir });
      const writableError = await writable.findAssessmentById('a-0').catch((caught: unknown) => caught);
      expect(writableError).toBeInstanceOf(StateFileUnreadableError);
      expect(writableError).not.toBeInstanceOf(TypeError);
      expect(await fs.readFile(caseSnapshot, 'utf8')).toBe(original);
      const kept = await fs.readdir(path.join(caseDir, 'quarantine'));
      expect(kept).toHaveLength(1);
      expect(await fs.readFile(path.join(caseDir, 'quarantine', kept[0] ?? ''), 'utf8')).toBe(original);
    }
  });

  it('parses a complete record unchanged', async () => {
    const complete: EvidenceAssessmentRecord = {
      ...record('a-0', 1),
      requiredChecks: ['test', 'lint'],
      reviewReceipts: [
        {
          id: 'rr-1',
          assessmentId: 'att-a-0',
          projectId: 'proj-1',
          attemptId: 'att-a-0',
          candidateHeadSha: 'head-a-0',
          reviewerModel: 'provider-b/model-reviewer',
          implementerModel: 'provider-b/model-implementer',
          readOnlyVerified: true,
          result: 'pass',
          findings: [],
          evidenceRef: 'evidence://review-1',
          policyRevision: 'pol-1',
          completedAtIso: '2026-12-13T10:00:00.000Z',
        },
      ],
      blockers: ['a blocker'],
    };
    const text = `${JSON.stringify([complete], null, 2)}\n`;
    await fs.writeFile(snapshot, text, 'utf8');
    const raw = JSON.parse(text) as unknown[];
    const parsed = parseAssessmentStateRecord(raw[0]);
    expect(parsed).toEqual(complete);
    expect(parsed).not.toBe(raw[0]);
    expect(parsed?.reviewReceipts).not.toBe((raw[0] as EvidenceAssessmentRecord).reviewReceipts);

    const loaded = await on().findAssessmentById('a-0');
    expect(loaded).toEqual(complete);
    expect(await fs.readFile(snapshot, 'utf8')).toBe(text);
  });

  it('refuses a snapshot or delta over its byte bound with the existing typed error', async () => {
    const snapshotDir = path.join(dir, 'snapshot-bound');
    await fs.mkdir(snapshotDir);
    const boundedSnapshot = path.join(snapshotDir, 'assessments.json');
    await fs.writeFile(boundedSnapshot, JSON.stringify([record('a-0', 1)]), 'utf8');
    await fs.truncate(boundedSnapshot, ASSESSMENT_SNAPSHOT_MAX_BYTES + 1);
    const snapshotSize = (await fs.stat(boundedSnapshot)).size;
    const overSnapshot = new EvidenceAssessmentRepositoryAdapter({ stateDir: snapshotDir, readOnly: true });
    await expect(overSnapshot.findAssessmentById('a-0')).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);
    expect((await fs.stat(boundedSnapshot)).size).toBe(snapshotSize);

    const deltaDir = path.join(dir, 'delta-bound');
    await fs.mkdir(deltaDir);
    const boundedDelta = keyedDeltaPath(path.join(deltaDir, 'assessments.json'));
    await fs.writeFile(boundedDelta, '');
    await fs.truncate(boundedDelta, KEYED_DELTA_MAX_BYTES + 1);
    const deltaSize = (await fs.stat(boundedDelta)).size;
    const overDelta = new EvidenceAssessmentRepositoryAdapter({ stateDir: deltaDir, readOnly: true });
    await expect(overDelta.findAssessmentById('a-0')).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect((await fs.stat(boundedDelta)).size).toBe(deltaSize);
  });

  it.each([
    ['text that is not JSON', '{ not json'],
    ['a null record', '[null]'],
    [
      'a record missing a field',
      JSON.stringify([
        { id: 'a-0', revision: 1, requiredChecks: [], verificationReceipts: [], reviewReceipts: [], findingDispositions: [] },
      ]),
    ],
    ['a record with a wrong field type', JSON.stringify([{ ...record('a-0', 1), id: 42 }])],
  ])('refuses an unreadable snapshot (%s) with the typed unreadable-store error', async (_label, text) => {
    const caseDir = await fs.mkdtemp(path.join(dir, 'schema-snapshot-'));
    const caseSnapshot = path.join(caseDir, 'assessments.json');
    await fs.writeFile(caseSnapshot, text, 'utf8');
    await expect(
      new EvidenceAssessmentRepositoryAdapter({ stateDir: caseDir, readOnly: true }).findAssessmentById('a-0'),
    ).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(
      new EvidenceAssessmentRepositoryAdapter({ stateDir: caseDir }).findAssessmentById('a-0'),
    ).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readFile(caseSnapshot, 'utf8')).toBe(text);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a null record', 'null'],
    ['a record missing a field', JSON.stringify({ id: 'a-0', revision: 1 })],
    ['a record with a wrong field type', JSON.stringify({ ...record('a-0', 1), revision: '1' })],
  ])('refuses a delta line with %s and leaves the delta unchanged', async (_label, line) => {
    const caseDir = await fs.mkdtemp(path.join(dir, 'schema-delta-'));
    const caseDelta = keyedDeltaPath(path.join(caseDir, 'assessments.json'));
    const text = `${JSON.stringify({ deltaVersion: 1, base: null })}\n${line}\n`;
    await fs.writeFile(caseDelta, text, 'utf8');
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: caseDir, readOnly: true });
    const error = await reader.findAssessmentById('a-0').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(await fs.readFile(caseDelta, 'utf8')).toBe(text);
  });

  it('refuses an array-like object where a list is declared', () => {
    const arrayLike = { '0': 'test', length: 1 };
    expect(parseAssessmentStateRecord({ ...record('a-0', 1), requiredChecks: arrayLike })).toBeUndefined();
    expect(parseAssessmentStateRecord({ ...record('a-0', 1), blockers: arrayLike })).toBeUndefined();
  });

  it('drops unknown keys on a receipt and keeps unknown keys on the record', () => {
    const raw = {
      ...record('a-0', 1),
      undeclaredRecordKey: 'keep',
      reviewReceipts: [{ id: 'rr-1', findings: [], undeclaredReceiptKey: 'drop' }],
    };
    const parsed = parseAssessmentStateRecord(raw);
    expect(parsed).toMatchObject({ id: 'a-0', undeclaredRecordKey: 'keep' });
    expect(Object.keys(parsed?.reviewReceipts[0] ?? {})).toEqual(['id', 'findings']);
  });

  it('keeps reserved keys from replacing a list', () => {
    const reserved = ['replaced'];
    const raw: Record<string, unknown> = {
      ...record('a-0', 1),
      ['__proto__']: reserved,
      constructor: reserved,
      prototype: reserved,
    };
    const parsed = parseAssessmentStateRecord(raw);
    expect(parsed?.requiredChecks).toEqual(['test']);
    expect(parsed?.blockers).toEqual([]);
    const missing = { ...raw };
    delete missing.requiredChecks;
    expect(parseAssessmentStateRecord(missing)).toBeUndefined();
  });

  it('appends one line per save and leaves the snapshot file untouched', async () => {
    await seed(20);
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
    // Real file stores with a durable write per save: the same work as the tests of this file that already carry
    // 60 s. No timer, clock or concurrency is involved; the default 5 s only measured how busy the host was.
  }, 60_000);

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
    await seed(4);
    const adapter = on();
    await adapter.saveAssessment(record('a-3', 2));
    const original = await fs.readFile(snapshot);
    expect((await adapter.findAssessmentById('a-3'))?.revision).toBe(2);
    expect(await fs.readFile(snapshot)).toEqual(original);
  });

  /** Makes every stat of the snapshot file (the handle's `stat`, with or without bigint) answer `captured`. */
  async function forgeStat(captured: { plain: unknown; big: unknown }): Promise<void> {
    const probe = await fs.open(snapshot, 'r');
    const proto = Object.getPrototypeOf(probe) as { stat: (options?: { bigint?: boolean }) => Promise<unknown> };
    await probe.close();
    vi.spyOn(proto, 'stat').mockImplementation(function (options?: { bigint?: boolean }) {
      return Promise.resolve(options?.bigint === true ? captured.big : captured.plain);
    });
  }
  async function captureStat(): Promise<{ plain: unknown; big: unknown }> {
    const probe = await fs.open(snapshot, 'r');
    try {
      return { plain: await probe.stat(), big: await probe.stat({ bigint: true }) };
    } finally {
      await probe.close();
    }
  }

  it.each([true, false])('a save refuses a stale revision after another writer rewrote the file behind a forged settled stat (delta flag %s)', async (flag) => {
    await seed(3);
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: flag });
    await adapter.saveAssessment(record('a-0', 2));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      expect((await adapter.findAssessmentById('a-1'))?.revision).toBe(1);
      const captured = await captureStat();
      // Another process (raw file operations: nothing here runs through this process's adapters) folds the delta
      // and moves a-1 forward, in place (same inode).
      const rows = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
      const folded = rows.map((row) => (row.id === 'a-0' ? record('a-0', 2) : row.id === 'a-1' ? record('a-1', 5) : row));
      await fs.writeFile(snapshot, JSON.stringify(folded), 'utf8');
      await fs.rm(delta, { force: true });
      await forgeStat(captured);
      await expect(adapter.saveAssessment(record('a-1', 3))).rejects.toBeInstanceOf(EvidenceAssessmentRevisionConflictError);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
    expect((await off().findAssessmentById('a-1'))?.revision).toBe(5);
  });

  it('a compaction builds on the file as it is under the lock, behind a forged settled stat', async () => {
    await seed(3);
    const adapter = on();
    await adapter.saveAssessment(record('a-0', 2));
    await adapter.saveAssessment(record('a-1', 2));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      expect((await adapter.findAssessmentById('a-2'))?.revision).toBe(1);
      const captured = await captureStat();
      // Another process (raw file operations) folds the delta by hand and adds a record, rewriting the file in
      // place; the delta file stays.
      const rows = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
      const folded = rows.map((row) => (row.id === 'a-0' ? record('a-0', 2) : row.id === 'a-1' ? record('a-1', 2) : row));
      folded.push(record('a-new', 1));
      await fs.writeFile(snapshot, JSON.stringify(folded), 'utf8');
      await forgeStat(captured);
      await adapter.compactDelta();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
    const after = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    expect(after.map((row) => row.id).sort()).toEqual(['a-0', 'a-1', 'a-2', 'a-new']);
    await expect(fs.stat(delta)).rejects.toThrow();
  });

  it('an unlocked read does not trust a retained snapshot whose change time is recent, even when the modification time is old', async () => {
    await seed(3);
    const adapter = on();
    const oldNs = BigInt(Date.now() - 60_000) * 1_000_000n;
    const freshNs = BigInt(Date.now()) * 1_000_000n;
    const real = await captureStat();
    const big = real.big as { dev: bigint; ino: bigint; size: bigint };
    const forged = { dev: big.dev, ino: big.ino, size: big.size, mtimeNs: oldNs, ctimeNs: freshNs };
    const probe = await fs.open(snapshot, 'r');
    const proto = Object.getPrototypeOf(probe) as { stat: (options?: { bigint?: boolean }) => Promise<unknown> };
    await probe.close();
    const realStat = proto.stat;
    vi.spyOn(proto, 'stat').mockImplementation(function (this: unknown, options?: { bigint?: boolean }) {
      return options?.bigint === true ? Promise.resolve(forged) : realStat.call(this, options);
    });
    expect((await adapter.findAssessmentById('a-1'))?.revision).toBe(1);
    // The stat stays the same (as a coarse clock can make it), the content does not: only the change time term
    // of the settled rule can tell that this file is not settled yet.
    const rows = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    await fs.writeFile(snapshot, JSON.stringify(rows.map((row) => (row.id === 'a-1' ? { ...row, revision: 7 } : row))), 'utf8');
    expect((await adapter.findAssessmentById('a-1'))?.revision).toBe(7);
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

  it('keyedDeltaExists treats only ENOENT as absent', async () => {
    await expect(keyedDeltaExists(snapshot)).resolves.toBe(false);
    await fs.writeFile(delta, '');
    await expect(keyedDeltaExists(snapshot)).resolves.toBe(true);
    // A path below a regular file is ENOTDIR, not "absent".
    await expect(keyedDeltaExists(path.join(delta, 'child'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('an unreadable delta location is never taken for an absent delta (compaction, release hold, restore)', async () => {
    await seed(2);
    await on().saveAssessment(record('a-0', 2));
    const eio = Object.assign(new Error('EIO'), { code: 'EIO' });
    const real = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) =>
      String(p).endsWith('.delta') ? Promise.reject(eio) : (real as (...a: unknown[]) => unknown)(p, ...rest)) as never);
    await expect(on().compactDelta()).rejects.toMatchObject({ code: 'EIO' });
    const held = await on().withDeltaFolded(async () => 'must-not-run');
    expect(held).toEqual({ ok: false });
    const descriptor = EVIDENCE_AND_ACCEPTANCE_STATE_FILES[0] as (typeof EVIDENCE_AND_ACCEPTANCE_STATE_FILES)[number];
    await fs.writeFile(snapshot, '{ broken');
    const current = await fs.readFile(snapshot);
    const { createHash } = await import('node:crypto');
    const outcome = await descriptor.restore({
      stateDir: dir,
      candidate: Buffer.from(JSON.stringify([record('a-0', 1)])),
      expectedCurrentSha256: createHash('sha256').update(current).digest('hex'),
    } as never);
    expect(outcome).toMatchObject({ status: 'refused' });
    expect(await fs.readFile(snapshot)).toEqual(current);
    const check = await descriptor.check(dir);
    expect(check.result.status).toBe('unreadable');
  });

  it('compacts on the real bytes appended, so large records never push the delta past its read cap', async () => {
    await seed(1);
    const adapter = on();
    const big = (revision: number): EvidenceAssessmentRecord => ({ ...record('a-0', revision), blockers: ['x'.repeat(900_000)] });
    let largest = 0;
    for (let revision = 2; revision <= 14; revision += 1) {
      await adapter.saveAssessment(big(revision));
      largest = Math.max(largest, await fs.stat(delta).then((st) => st.size, () => 0));
    }
    // Far fewer than 512 records, yet compacted: bounded by bytes (threshold plus at most one line).
    expect(largest).toBeLessThan(KEYED_DELTA_COMPACT_BYTES + 1024 * 1024 + 4096);
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-0'))?.revision).toBe(14);
    // The bytes written are what is tested: they fill the delta twice. It took 2.0 s on a slow runner.
  }, 20_000);

  /** A revision 2 of `a-0` whose delta line, newline included, takes exactly `lineBytes`. */
  function sizedRecord(lineBytes: number): EvidenceAssessmentRecord {
    const empty = { ...record('a-0', 2), blockers: [''] };
    return { ...empty, blockers: ['x'.repeat(lineBytes - keyedDeltaLineBytes(JSON.stringify(empty)))] };
  }

  const coldReaders = (): EvidenceAssessmentRepositoryAdapter[] => [
    on(),
    new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true }),
  ];

  it('saves a record over the line limit to the snapshot and folds the pending delta', async () => {
    await seed(1);
    const adapter = on();
    await adapter.saveAssessment(record('a-pending', 1));
    expect(await keyedDeltaExists(snapshot)).toBe(true);
    const large = sizedRecord(KEYED_DELTA_MAX_LINE_BYTES + 1);

    await adapter.saveAssessment(large);

    expect(await keyedDeltaExists(snapshot)).toBe(false);
    const saved = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    expect(saved.map((entry) => entry.id).sort()).toEqual(['a-0', 'a-pending']);
    for (const reader of coldReaders()) {
      expect((await reader.findAssessmentById('a-0'))?.blockers).toEqual(large.blockers);
      expect((await reader.findAssessmentById('a-pending'))?.revision).toBe(1);
    }
  });

  it('appends a record of exactly the line limit', async () => {
    await seed(1);
    const adapter = on();
    await adapter.saveAssessment(record('a-pending', 1));
    const snapshotBytes = await fs.readFile(snapshot);
    const deltaSize = (await fs.stat(delta)).size;
    const large = sizedRecord(KEYED_DELTA_MAX_LINE_BYTES);

    await adapter.saveAssessment(large);

    expect((await fs.stat(delta)).size - deltaSize).toBe(KEYED_DELTA_MAX_LINE_BYTES);
    expect(await fs.readFile(snapshot)).toEqual(snapshotBytes);
    for (const reader of coldReaders()) {
      expect((await reader.findAssessmentById('a-0'))?.blockers).toEqual(large.blockers);
    }
  });

  it('refuses a record over the line limit when the snapshot cannot be written, and changes neither file', async () => {
    await seed(1);
    const adapter = on();
    await adapter.saveAssessment(record('a-pending', 1));
    const snapshotBytes = await fs.readFile(snapshot);
    const deltaBytes = await fs.readFile(delta);
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) =>
      String(to).endsWith('assessments.json') ? Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) : rename(from, to)) as never);

    await expect(adapter.saveAssessment(sizedRecord(KEYED_DELTA_MAX_LINE_BYTES + 1))).rejects.toBeInstanceOf(
      AssessmentDeltaFullError,
    );

    expect(await fs.readFile(snapshot)).toEqual(snapshotBytes);
    expect(await fs.readFile(delta)).toEqual(deltaBytes);
  });

  it.each([
    { path: 'a record over the line limit', writer: on, next: () => ({ ...sizedRecord(KEYED_DELTA_MAX_LINE_BYTES + 1), revision: 3 }) },
    { path: 'appends switched off', writer: off, next: () => record('a-0', 3) },
  ])('stays readable when the delta holding an older revision cannot be removed: $path', async ({ writer, next }) => {
    await seed(1);
    await on().saveAssessment(record('a-0', 2));
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation((target) =>
      String(target).endsWith('.delta') ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : unlink(target),
    );

    await expect(writer().saveAssessment(next())).rejects.toThrow();

    for (const reader of coldReaders()) {
      expect((await reader.findAssessmentById('a-0'))?.revision).toBe(2);
    }
    vi.restoreAllMocks();
    await writer().saveAssessment(next());
    for (const reader of coldReaders()) {
      expect((await reader.findAssessmentById('a-0'))?.revision).toBe(3);
    }
  });

  it('an older build that rewrote the snapshot with different content at the same revision is a mismatch, and the delta is kept', async () => {
    await seed(2);
    await on().saveAssessment({ ...record('a-0', 2), blockers: ['from the delta'] });
    const deltaBytes = await fs.readFile(delta);
    // Older build: never saw the delta, saved its own a-0 at revision 2 with other content.
    const old = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    old[0] = { ...record('a-0', 2), blockers: ['from the older build'] };
    await fs.writeFile(`${snapshot}.tmp`, JSON.stringify(old, null, 2));
    await fs.rename(`${snapshot}.tmp`, snapshot);
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    await expect(reader.findAssessmentById('a-0')).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(on().saveAssessment(record('a-1', 2))).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(on().compactDelta()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await fs.readFile(delta)).toEqual(deltaBytes);
  });

  it('refuses the save with a fixed reason when the delta is full and cannot be folded, and never grows past the cap', async () => {
    await seed(1);
    const snap = await fs.stat(snapshot);
    const header = JSON.stringify({ deltaVersion: 1, base: { ino: snap.ino, size: snap.size, mtimeMs: snap.mtimeMs } });
    const lines = [header];
    for (let i = 0; i < 37; i += 1) {
      lines.push(JSON.stringify({ ...record(`big-${i}`, 1), blockers: ['y'.repeat(900_000)] }));
    }
    await fs.writeFile(delta, `${lines.join('\n')}\n`);
    const full = (await fs.stat(delta)).size;
    expect(full).toBeLessThan(32 * 1024 * 1024);
    const adapter = on();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) =>
      String(to).endsWith('assessments.json') ? Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) : rename(from, to)) as never);
    await expect(adapter.saveAssessment({ ...record('a-0', 2), blockers: ['z'.repeat(900_000)] })).rejects.toBeInstanceOf(
      AssessmentDeltaFullError,
    );
    expect((await fs.stat(delta)).size).toBe(full);
  }, 60_000);

  it('reports a compaction that failed after an acknowledged save, and the save stands', async () => {
    await seed(1);
    const adapter = on();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) =>
      String(to).endsWith('assessments.json') ? Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) : rename(from, to)) as never);
    expect(adapter.compactionFailures).toBe(0);
    for (let revision = 2; revision <= 6; revision += 1) {
      await adapter.saveAssessment({ ...record('a-0', revision), blockers: ['x'.repeat(900_000)] });
    }
    expect(adapter.compactionFailures).toBeGreaterThan(0);
    expect(adapter.lastCompactionFailure).toBe(ASSESSMENT_DELTA_COMPACTION_FAILED);
    vi.restoreAllMocks();
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-0'))?.revision).toBe(6);
  });

  it('a save committed to the snapshot stands when removing the delta then fails, with a warning and exactly one record', async () => {
    await seed(1);
    const snap = await fs.stat(snapshot);
    const header = JSON.stringify({ deltaVersion: 1, base: { ino: snap.ino, size: snap.size, mtimeMs: snap.mtimeMs } });
    const lines = [header];
    for (let i = 0; i < 37; i += 1) {
      lines.push(JSON.stringify({ ...record(`big-${i}`, 1), blockers: ['y'.repeat(900_000)] }));
    }
    await fs.writeFile(delta, `${lines.join('\n')}\n`);
    const adapter = on();
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(((p: string) =>
      String(p).endsWith('.delta') ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : unlink(p)) as never);
    // Cap path: the save goes into the snapshot; the delta cleanup fails after the rename.
    await adapter.saveAssessment({ ...record('a-0', 2), blockers: ['committed'] });
    expect(adapter.deltaCleanupFailures).toBe(1);
    expect(adapter.lastCompactionFailure).toBe(ASSESSMENT_DELTA_CLEANUP_FAILED);
    vi.restoreAllMocks();
    const stored = JSON.parse(await fs.readFile(snapshot, 'utf8')) as EvidenceAssessmentRecord[];
    expect(stored.filter((r) => r.id === 'a-0')).toHaveLength(1);
    expect(stored.find((r) => r.id === 'a-0')?.revision).toBe(2);
    // The leftover delta holds nothing the snapshot lacks: reads consume it, the record is seen once.
    const reader = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect((await reader.findAssessmentById('a-0'))?.blockers).toEqual(['committed']);
    expect((await reader.findAssessmentByHead('head-a-0'))?.revision).toBe(2);
    // A retry of the same save is a revision conflict (it is already stored), never a second copy.
    await expect(adapter.saveAssessment({ ...record('a-0', 2), blockers: ['committed'] })).rejects.toBeInstanceOf(
      EvidenceAssessmentRevisionConflictError,
    );
    // The next save removes the leftover delta and appends normally.
    await adapter.saveAssessment(record('a-0', 3));
    expect((await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, readOnly: true }).findAssessmentById('a-0'))?.revision).toBe(3);
  }, 60_000);

  describe('timing', () => {
    /** Counts what started and what ended, and in which order. */
    function recording() {
      const events: string[] = [];
      const member = (name: string) => () => {
        events.push(`${name}+`);
        return () => {
          events.push(`${name}-`);
        };
      };
      return { events, timing: { read: member('read'), write: member('write'), lockWait: member('lock') } };
    }

    it('reports a save as one lock wait, then its read, then its write, each ended before the next', async () => {
      const { events, timing } = recording();
      const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false, timing });
      await adapter.saveAssessment(record('a-0', 1));
      expect(events).toEqual(['lock+', 'lock-', 'read+', 'read-', 'write+', 'write-']);
      events.length = 0;
      await adapter.findAssessmentById('a-0');
      expect(events).toEqual(['read+', 'read-']);
    });

    it('reports a delta append as one write', async () => {
      await seed(5);
      const { events, timing } = recording();
      await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true, timing }).saveAssessment(record('a-0', 2));
      expect(await keyedDeltaExists(snapshot)).toBe(true);
      expect(events.filter((event) => event.startsWith('write'))).toEqual(['write+', 'write-']);
      expect(events.slice(0, 2)).toEqual(['lock+', 'lock-']);
    });

    it('ends the write of a save that fails, and the save still fails with its own error', async () => {
      const { events, timing } = recording();
      const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false, timing });
      vi.spyOn(fs, 'rename').mockRejectedValue(new Error('disk full'));
      await expect(adapter.saveAssessment(record('a-0', 1))).rejects.toThrow('disk full');
      expect(events.slice(-2)).toEqual(['write+', 'write-']);
    });

    it('a timing callback that throws changes no save and no read', async () => {
      const refuse = () => {
        throw new Error('timing');
      };
      for (const member of [refuse, () => refuse]) {
        const adapter = new EvidenceAssessmentRepositoryAdapter({
          stateDir: dir, timing: { read: member, write: member, lockWait: member },
        });
        const id = member === refuse ? 'a-start' : 'a-end';
        await adapter.saveAssessment(record(id, 1));
        expect((await adapter.findAssessmentById(id))?.revision).toBe(1);
      }
    });
  });
});
