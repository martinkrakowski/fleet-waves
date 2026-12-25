import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EvidenceAssessmentRecord } from '../../domain/evidence-records.js';
import {
  ASSESSMENT_DELTA_COMPACTION_FAILED,
  ASSESSMENT_SNAPSHOT_MAX_BYTES,
  AssessmentDeltaFullError,
  AssessmentSnapshotTooLargeError,
  EvidenceAssessmentRepositoryAdapter,
} from './EvidenceAssessmentRepositoryAdapter.adapter.js';
import { StateFileUnreadableError, writeJsonAtomically } from './file-store.js';
import { KEYED_DELTA_MAX_BYTES, keyedDeltaPath } from './keyed-delta.js';

describe('EvidenceAssessmentRepositoryAdapter cross-process safe persistence', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assessment-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('preserves both assessments when two adapter instances concurrently save to the same stateDir', async () => {
    const adapterA = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    const adapterB = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });

    const assessment1: EvidenceAssessmentRecord = {
      id: 'assessment-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: 'head-sha-1',
      policyRevision: 'pol-1',
      implementerModel: 'provider-b/model-implementer',
      requiredChecks: ['test', 'typecheck'],
      state: 'pending',
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      acceptanceReceiptId: null,
      blockers: [],
      revision: 1,
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    const assessment2: EvidenceAssessmentRecord = {
      id: 'assessment-2',
      projectId: 'proj-1',
      attemptId: 'att-2',
      candidateHeadSha: 'head-sha-2',
      policyRevision: 'pol-1',
      implementerModel: 'provider-b/model-implementer',
      requiredChecks: ['lint'],
      state: 'accepted',
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      acceptanceReceiptId: 'rcpt-2',
      blockers: [],
      revision: 1,
      updatedAtIso: '2026-10-15T10:01:00.000Z',
    };

    await Promise.all([adapterA.saveAssessment(assessment1), adapterB.saveAssessment(assessment2)]);

    const found1FromA = await adapterA.findAssessmentById('assessment-1');
    const found2FromA = await adapterA.findAssessmentById('assessment-2');
    const found1FromB = await adapterB.findAssessmentById('assessment-1');
    const found2FromB = await adapterB.findAssessmentById('assessment-2');

    expect(found1FromA?.id).toBe('assessment-1');
    expect(found2FromA?.id).toBe('assessment-2');
    expect(found1FromB?.id).toBe('assessment-1');
    expect(found2FromB?.id).toBe('assessment-2');

    const byHead1 = await adapterA.findAssessmentByHead('head-sha-1');
    const byHead2 = await adapterB.findAssessmentByHead('head-sha-2');
    expect(byHead1?.id).toBe('assessment-1');
    expect(byHead2?.id).toBe('assessment-2');
  });

  it('evaluates optimistic revision against the freshly read assessment', async () => {
    const adapterA = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    const adapterB = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });

    const assessment1: EvidenceAssessmentRecord = {
      id: 'assessment-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: 'head-sha-1',
      policyRevision: 'pol-1',
      implementerModel: 'provider-b/model-implementer',
      requiredChecks: ['test'],
      state: 'pending',
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      acceptanceReceiptId: null,
      blockers: [],
      revision: 1,
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    await adapterA.saveAssessment(assessment1);

    // adapterB advances to revision 2
    await adapterB.saveAssessment({ ...assessment1, revision: 2 });

    // adapterA attempts to save with revision 1
    await expect(adapterA.saveAssessment({ ...assessment1, revision: 1 })).rejects.toThrow(
      'Optimistic concurrency conflict for assessment assessment-1: revision 1 does not advance stored revision 2',
    );
  });

  it('throws and preserves file content when saving to a corrupt file', async () => {
    const filePath = path.join(tempDir, 'assessments.json');
    const corruptContent = '{ not valid json';
    await fs.writeFile(filePath, corruptContent, 'utf8');

    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    const assessment: EvidenceAssessmentRecord = {
      id: 'assessment-corrupt',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: 'head-sha-1',
      policyRevision: 'pol-1',
      implementerModel: 'provider-b/model-implementer',
      requiredChecks: ['test'],
      state: 'pending',
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      acceptanceReceiptId: null,
      blockers: [],
      revision: 1,
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    await expect(adapter.saveAssessment(assessment)).rejects.toThrow();

    const contentAfter = await fs.readFile(filePath, 'utf8');
    expect(contentAfter).toBe(corruptContent);
  });
});

describe('EvidenceAssessmentRepositoryAdapter quarantines unreadable state files', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assessment-quarantine-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeAssessment(): EvidenceAssessmentRecord {
    return {
      id: 'assessment-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: 'head-sha-1',
      policyRevision: 'pol-1',
      implementerModel: 'provider-b/model-implementer',
      requiredChecks: ['test'],
      state: 'pending',
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      acceptanceReceiptId: null,
      blockers: [],
      revision: 1,
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };
  }

  const assessmentsPath = () => path.join(tempDir, 'assessments.json');
  const quarantineDir = () => path.join(tempDir, 'quarantine');

  it('throws StateFileUnreadableError and quarantines garbage bytes', async () => {
    await fs.writeFile(assessmentsPath(), '{ not valid json', 'utf8');
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.findAssessmentById('nope')).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError and quarantines a wrong top-level shape', async () => {
    await fs.writeFile(assessmentsPath(), JSON.stringify({ assessments: [] }), 'utf8');
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.findAssessmentById('nope')).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError instead of skipping an assessment that fails validation', async () => {
    await fs.writeFile(
      assessmentsPath(),
      JSON.stringify([makeAssessment(), { id: 'broken' }]),
      'utf8',
    );
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.findAssessmentById('nope')).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws and leaves the bytes unchanged when a save reads an unreadable file', async () => {
    const garbage = '{ not valid json';
    await fs.writeFile(assessmentsPath(), garbage, 'utf8');
    const before = createHash('sha256').update(await fs.readFile(assessmentsPath())).digest('hex');
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveAssessment(makeAssessment())).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
    const after = createHash('sha256').update(await fs.readFile(assessmentsPath())).digest('hex');
    expect(after).toBe(before);
  });

  it('rejects saveAssessment with StateFileUnreadableError, keeps SHA-256 unchanged, and writes one quarantine copy when the file holds one valid and one invalid record', async () => {
    await fs.writeFile(
      assessmentsPath(),
      JSON.stringify([makeAssessment(), { id: 'broken' }]),
      'utf8',
    );
    const before = createHash('sha256').update(await fs.readFile(assessmentsPath())).digest('hex');
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir });
    await expect(
      adapter.saveAssessment({ ...makeAssessment(), id: 'assessment-2' }),
    ).rejects.toBeInstanceOf(StateFileUnreadableError);
    const after = createHash('sha256').update(await fs.readFile(assessmentsPath())).digest('hex');
    expect(after).toBe(before);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });
});

describe('EvidenceAssessmentRepositoryAdapter parsed-snapshot reuse', () => {
  let dir: string;
  const rec = (id: string, revision: number, state: EvidenceAssessmentRecord['state'] = 'pending'): EvidenceAssessmentRecord => ({
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: `head-${id}`,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: ['test'],
    state,
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision,
    updatedAtIso: `2026-12-13T10:00:${String(revision).padStart(2, '0')}.000Z`,
  });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assessment-reuse-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it('parses an unchanged file once across many reads', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    await adapter.findAssessmentById('a1');
    const parse = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 5; i += 1) {
      await adapter.findAssessmentById('a1');
      await adapter.findAssessmentByHead('head-a1');
    }
    expect(parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('['))).toHaveLength(0);
  });

  it('sees an external write between two reads, including one of the same size', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(1);
    const other = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await other.saveAssessment(rec('a1', 2));
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(2);
    const file = path.join(dir, 'assessments.json');
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace('"revision": 2', '"revision": 3'), 'utf8');
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(3);
  });

  it('a caller mutating a returned record never changes the next read', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    const first = (await adapter.findAssessmentById('a1'))!;
    (first as { state: string }).state = 'mutated';
    (first.requiredChecks as string[]).push('x');
    const again = (await adapter.findAssessmentById('a1'))!;
    expect(again.state).toBe('pending');
    expect(again.requiredChecks).toEqual(['test']);
  });

  it('does not re-read a file untouched for a while, and sees the next rewrite', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    const other = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    const file = path.join(dir, 'assessments.json');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(1);
    const probe = await fs.open(file, 'r');
    const proto = Object.getPrototypeOf(probe) as { read: () => Promise<unknown>; readFile: () => Promise<Buffer> };
    const handleReads = [vi.spyOn(proto, 'read'), vi.spyOn(proto, 'readFile')];
    await probe.close();
    for (let i = 0; i < 3; i += 1) {
      await adapter.findAssessmentById('a1');
    }
    for (const spy of handleReads) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    await other.saveAssessment(rec('a1', 2));
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(2);
  });

  it('a save reads the file under the lock instead of trusting a settled identity', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    const file = path.join(dir, 'assessments.json');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      expect((await adapter.findAssessmentById('a1'))?.revision).toBe(1);
      const probe = await fs.open(file, 'r');
      const settledIdentity = await probe.stat({ bigint: true });
      const proto = Object.getPrototypeOf(probe) as { stat: (options?: { bigint?: boolean }) => Promise<unknown> };
      await probe.close();
      const records = JSON.parse(await fs.readFile(file, 'utf8')) as EvidenceAssessmentRecord[];
      records.push(rec('a2', 1));
      await fs.writeFile(file, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
      const realStat = proto.stat;
      vi.spyOn(proto, 'stat').mockImplementation(function (this: unknown, options?: { bigint?: boolean }) {
        return options?.bigint === true ? Promise.resolve(settledIdentity) : realStat.call(this, options);
      });
      await adapter.saveAssessment(rec('a1', 2));
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
    const after = JSON.parse(await fs.readFile(file, 'utf8')) as EvidenceAssessmentRecord[];
    expect(after.map((record) => record.id).sort()).toEqual(['a1', 'a2']);
    expect(after.find((record) => record.id === 'a1')?.revision).toBe(2);
  });

  it('a save builds on a record another process wrote after this one last read', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    const other = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    await adapter.findAssessmentById('a1');
    await other.saveAssessment(rec('a2', 1));
    await adapter.saveAssessment(rec('a1', 2));
    expect((await other.findAssessmentById('a2'))?.id).toBe('a2');
    expect((await other.findAssessmentById('a1'))?.revision).toBe(2);
  });

  it('a failed write leaves the prior content readable and the next save works', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false });
    await adapter.saveAssessment(rec('a1', 1));
    await adapter.findAssessmentById('a1');
    await fs.chmod(dir, 0o555);
    let refused = false;
    try {
      await adapter.saveAssessment(rec('a1', 2));
    } catch {
      refused = true;
    } finally {
      await fs.chmod(dir, 0o755);
    }
    if (refused) {
      expect((await adapter.findAssessmentById('a1'))?.revision).toBe(1);
      await adapter.saveAssessment(rec('a1', 2));
    }
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(2);
  });
});

describe('EvidenceAssessmentRepositoryAdapter stored review diagnostics', () => {
  const FILE = 'assessments.json';
  const good = {
    responseChars: 10, jsonParsed: true, verdictToken: 'FAIL', findingsDeclared: 0, findingsParsed: 0,
    finishReason: 'stop', truncated: false, inputChars: 99,
  };
  const receipt = (fields: Record<string, unknown>): Record<string, unknown> => ({
    id: 'rr-1', assessmentId: 'assessment-1', projectId: 'proj-1', attemptId: 'att-1',
    candidateHeadSha: 'head-sha-1', reviewerModel: 'provider-a/model-reviewer',
    implementerModel: 'provider-b/other-implementer', readOnlyVerified: true, result: 'unknown', findings: [],
    evidenceRef: 'ev-1', policyRevision: 'pol-1', completedAtIso: '2026-10-15T10:00:00.000Z',
    unknownReason: 'no-findings-on-fail', ...fields,
  });
  const stored = (reviewReceipt: Record<string, unknown>): Record<string, unknown> => ({
    id: 'assessment-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: 'head-sha-1',
    policyRevision: 'pol-1', implementerModel: 'provider-b/other-implementer', requiredChecks: ['test'],
    state: 'pending', verificationReceipts: [], reviewReceipts: [reviewReceipt], findingDispositions: [],
    acceptanceReceiptId: null, blockers: [], revision: 1, updatedAtIso: '2026-10-15T10:00:00.000Z',
  });
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assessment-diagnostics-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Reads the stored record, saves its next revision, and returns the receipt as read and as written back. */
  async function readAndResave(
    reviewReceipt: Record<string, unknown>,
    deltaAppend: boolean,
  ): Promise<{ readonly read: unknown; readonly written: unknown }> {
    const file = path.join(tempDir, FILE);
    await fs.writeFile(file, JSON.stringify([stored(reviewReceipt)]), 'utf8');
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: tempDir, deltaAppend });
    const found = await adapter.findAssessmentById('assessment-1');
    if (found === null) {
      throw new Error('the stored assessment was not read');
    }
    await adapter.saveAssessment({ ...found, revision: 2 });
    await adapter.compactDelta();
    const [written] = JSON.parse(await fs.readFile(file, 'utf8')) as EvidenceAssessmentRecord[];
    expect(written?.revision).toBe(2);
    return { read: found.reviewReceipts[0], written: written?.reviewReceipts[0] };
  }

  it.each([
    ['an undeclared key', { diagnostics: { ...good, note: 'text' } }],
    ['a missing key', { diagnostics: { responseChars: 10 } }],
    ['a count of the wrong type', { diagnostics: { ...good, responseChars: '10' } }],
    ['a token outside the list', { diagnostics: { ...good, finishReason: 'free text' } }],
    ['a value that is not an object', { diagnostics: 'text' }],
    ['a null value', { diagnostics: null }],
    ['a result other than unknown', { result: 'pass', unknownReason: undefined, diagnostics: good }],
  ])('reads and writes back the receipt without its diagnostics for %s', async (_name, fields) => {
    // The JSON round trip leaves out the keys set to undefined.
    const expected = JSON.parse(JSON.stringify(receipt({ ...fields, diagnostics: undefined }))) as unknown;
    for (const deltaAppend of [false, true]) {
      const { read, written } = await readAndResave(receipt(fields), deltaAppend);
      expect(read).toStrictEqual(expected);
      expect(written).toStrictEqual(expected);
    }
  });

  it('keeps well-formed diagnostics of an unknown receipt', async () => {
    for (const deltaAppend of [false, true]) {
      const { read, written } = await readAndResave(receipt({ diagnostics: good }), deltaAppend);
      expect(read).toStrictEqual(receipt({ diagnostics: good }));
      expect(written).toStrictEqual(receipt({ diagnostics: good }));
    }
  });

  it('writes a well-formed receipt back with its keys in the stored order', async () => {
    const reviewReceipt = receipt({ diagnostics: good, transport: 'api' });
    for (const deltaAppend of [false, true]) {
      const { written } = await readAndResave(reviewReceipt, deltaAppend);
      expect(JSON.stringify(written)).toBe(JSON.stringify(reviewReceipt));
    }
  });

  it('drops diagnostics that are not well formed from a record handed to an in-memory save', async () => {
    const adapter = new EvidenceAssessmentRepositoryAdapter();
    const record = stored(receipt({ diagnostics: { ...good, note: 'text' } })) as unknown as EvidenceAssessmentRecord;
    await adapter.saveAssessment(record);
    const found = await adapter.findAssessmentById('assessment-1');
    expect(found?.reviewReceipts[0]).toStrictEqual(receipt({}));
  });
});

describe('EvidenceAssessmentRepositoryAdapter snapshot size limit', () => {
  let dir: string;
  let snapshot: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-assessment-limit-'));
    snapshot = path.join(dir, 'assessments.json');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const rec = (id: string, revision: number, blockers: string[] = []): EvidenceAssessmentRecord => ({
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: `head-${id}`,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: ['test'],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers,
    revision,
    updatedAtIso: '2026-12-13T10:00:00.000Z',
  });

  const limited = (snapshotMaxBytes: number, deltaAppend = false): EvidenceAssessmentRepositoryAdapter =>
    new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend, snapshotMaxBytes });

  const serialised = (records: readonly EvidenceAssessmentRecord[]): string => `${JSON.stringify(records, null, 2)}\n`;

  async function seed(records: readonly EvidenceAssessmentRecord[]): Promise<Buffer> {
    await fs.writeFile(snapshot, serialised(records), 'utf8');
    return fs.readFile(snapshot);
  }

  interface Handle {
    read(...args: unknown[]): Promise<{ bytesRead: number }>;
    readFile(...args: unknown[]): Promise<Buffer>;
    stat(options?: { bigint?: boolean }): Promise<unknown>;
  }

  /** Counts the reads of every handle opened on the snapshot; `afterBigintStat` runs once its size is known. */
  function watchSnapshotHandles(afterBigintStat: () => Promise<void> = async () => {}): {
    opened: number;
    reads: number;
    bytes: number;
  } {
    const seen = { opened: 0, reads: 0, bytes: 0 };
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]) !== snapshot) return handle;
      seen.opened += 1;
      const target = handle as unknown as Handle;
      const read = target.read.bind(target);
      const readFile = target.readFile.bind(target);
      const stat = target.stat.bind(target);
      target.read = async (...readArgs) => {
        const result = await read(...readArgs);
        seen.reads += 1;
        seen.bytes += result.bytesRead;
        return result;
      };
      target.readFile = async (...readArgs) => {
        const buffer = await readFile(...readArgs);
        seen.reads += 1;
        seen.bytes += buffer.length;
        return buffer;
      };
      target.stat = async (options) => {
        const result = await stat(options);
        if (options?.bigint === true) await afterBigintStat();
        return result;
      };
      return handle;
    }) as typeof fs.open);
    return seen;
  }

  it('refuses an oversized snapshot without reading, copying or changing it', async () => {
    const before = await seed([rec('a1', 1)]);
    const seen = watchSnapshotHandles();
    const adapter = limited(before.length - 1);

    await expect(adapter.findAssessmentById('a1')).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);
    await expect(adapter.findAssessmentByHead('head-a1')).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);
    await expect(adapter.saveAssessment(rec('a1', 2))).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);

    expect(seen.opened).toBe(3);
    expect(seen.reads).toBe(0);
    expect(await fs.readFile(snapshot)).toEqual(before);
    expect(await fs.readdir(dir)).toEqual(['assessments.json']);
  });

  it('refuses a save that would write a snapshot over the limit', async () => {
    const before = await seed([rec('a1', 1)]);
    const next = rec('a2', 1, ['\u00e9'.repeat(100)]);
    const bytes = Buffer.byteLength(serialised([rec('a1', 1), next]), 'utf8');

    // One byte short of what the save would write; the character count alone is well under it.
    await expect(limited(bytes - 1).saveAssessment(next)).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);

    expect(await fs.readFile(snapshot)).toEqual(before);
    expect(await fs.readdir(dir)).toEqual(['assessments.json']);
  });

  it('writes a snapshot exactly at the limit', async () => {
    await seed([rec('a1', 1)]);
    const next = rec('a2', 1, ['\u00e9'.repeat(100)]);
    const expected = serialised([rec('a1', 1), next]);

    await limited(Buffer.byteLength(expected, 'utf8')).saveAssessment(next);

    expect(await fs.readFile(snapshot, 'utf8')).toBe(expected);
  });

  it('refuses a snapshot that grew past the limit after its size was read', async () => {
    const before = await seed([rec('a1', 1)]);
    const limit = before.length + 10;
    const growth = ' '.repeat(100_000);
    const seen = watchSnapshotHandles(() => fs.appendFile(snapshot, growth));

    await expect(limited(limit).findAssessmentById('a1')).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);

    expect(seen.bytes).toBe(limit + 1);
    expect(await fs.readdir(dir)).toEqual(['assessments.json']);
    expect((await fs.stat(snapshot)).size).toBe(before.length + growth.length);
  });

  it('reads all of a snapshot that grew after its size was read but stayed within the limit', async () => {
    await seed([rec('a1', 1)]);
    const tail = JSON.stringify([rec('a1', 1), rec('a2', 1)]);
    let grown = false;
    watchSnapshotHandles(async () => {
      if (grown) return;
      grown = true;
      await fs.writeFile(snapshot, tail.padEnd(5_000), 'utf8');
    });

    expect((await limited(10_000).findAssessmentById('a2'))?.id).toBe('a2');
  });

  it('reports the snapshot limit when a full delta falls back to a snapshot', async () => {
    const before = await seed([rec('a1', 1)]);
    const stat = await fs.stat(snapshot);
    const delta = keyedDeltaPath(snapshot);
    const lines = [JSON.stringify({ deltaVersion: 1, base: { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } })];
    for (let i = 0; i < 37; i += 1) {
      lines.push(JSON.stringify(rec(`big-${i}`, 1, ['y'.repeat(900_000)])));
    }
    await fs.writeFile(delta, `${lines.join('\n')}\n`);
    const full = (await fs.stat(delta)).size;
    expect(full).toBeLessThan(KEYED_DELTA_MAX_BYTES);

    const refusal: unknown = await limited(64 * 1024, true)
      .saveAssessment(rec('a1', 2, ['z'.repeat(900_000)]))
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(refusal).toBeInstanceOf(AssessmentSnapshotTooLargeError);
    expect(refusal).not.toBeInstanceOf(AssessmentDeltaFullError);
    expect((await fs.stat(delta)).size).toBe(full);
    expect(await fs.readFile(snapshot)).toEqual(before);
  }, 60_000);

  it.each([false, true])('keeps an already folded delta when a save is refused for the limit (appends: %s)', async (deltaAppend) => {
    const before = await seed([rec('a1', 1)]);
    const delta = keyedDeltaPath(snapshot);
    // Written against another snapshot, but every record of it is held by this one.
    const header = JSON.stringify({ deltaVersion: 1, base: { ino: 1, size: 1, mtimeMs: 1 } });
    await fs.writeFile(delta, `${header}\n${JSON.stringify(rec('a1', 1))}\n`);
    const folded = await fs.readFile(delta);
    // A line over the delta's cap sends an appending save to the snapshot too.
    const size = deltaAppend ? KEYED_DELTA_MAX_BYTES : 100;

    await expect(limited(before.length, deltaAppend).saveAssessment(rec('a2', 1, ['w'.repeat(size)]))).rejects.toBeInstanceOf(
      AssessmentSnapshotTooLargeError,
    );

    expect(await fs.readFile(delta)).toEqual(folded);
    expect(await fs.readFile(snapshot)).toEqual(before);
  }, 60_000);

  it('keeps an appended save and counts the compaction that hit the limit', async () => {
    const before = await seed([rec('a1', 1)]);
    const adapter = limited(64 * 1024, true);

    for (let revision = 2; revision <= 6; revision += 1) {
      await adapter.saveAssessment(rec('a1', revision, ['x'.repeat(900_000)]));
    }

    expect(adapter.compactionFailures).toBeGreaterThan(0);
    expect(adapter.lastCompactionFailure).toBe(ASSESSMENT_DELTA_COMPACTION_FAILED);
    expect((await adapter.findAssessmentById('a1'))?.revision).toBe(6);
    expect(await fs.readFile(snapshot)).toEqual(before);
  }, 60_000);

  it('reads a snapshot exactly at the limit', async () => {
    const before = await seed([rec('a1', 1)]);

    expect(await limited(before.length).findAssessmentById('a1')).toEqual(rec('a1', 1));
  });

  it('writes the same snapshot bytes as before', async () => {
    const records = [rec('a1', 1, ['\u00e9 "quoted"\n']), rec('a2', 1)];
    const adapter = limited(64 * 1024);
    for (const record of records) {
      await adapter.saveAssessment(record);
    }
    const reference = path.join(dir, 'reference.json');
    await writeJsonAtomically(reference, records);

    expect(await fs.readFile(snapshot)).toEqual(await fs.readFile(reference));
  });

  it('quarantines a small snapshot that does not parse, as before', async () => {
    await fs.writeFile(snapshot, '{ not valid json', 'utf8');

    await expect(limited(1024).findAssessmentById('a1')).rejects.toBeInstanceOf(StateFileUnreadableError);

    expect(await fs.readdir(path.join(dir, 'quarantine'))).toHaveLength(1);
    expect(await fs.readFile(snapshot, 'utf8')).toBe('{ not valid json');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('uses the default limit for %s', async (limit) => {
    await seed([rec('a1', 1)]);
    expect((await limited(limit).findAssessmentById('a1'))?.id).toBe('a1');

    // A sparse file one byte over the default: refused from its size alone.
    await fs.truncate(snapshot, ASSESSMENT_SNAPSHOT_MAX_BYTES + 1);
    const seen = watchSnapshotHandles();
    await expect(limited(limit).findAssessmentById('a1')).rejects.toBeInstanceOf(AssessmentSnapshotTooLargeError);
    expect(seen.reads).toBe(0);
  });

  it('reports a snapshot near the limit once, and keeps working', async () => {
    await seed([rec('a1', 1)]);
    const size = (await fs.stat(snapshot)).size;
    const near: number[][] = [];
    const adapter = new EvidenceAssessmentRepositoryAdapter({
      stateDir: dir,
      snapshotMaxBytes: size + 1,
      onSnapshotNearLimit: (bytes, maxBytes) => {
        near.push([bytes, maxBytes]);
        throw new Error('the listener fails');
      },
    });

    expect((await adapter.findAssessmentById('a1'))?.id).toBe('a1');
    expect((await adapter.findAssessmentById('a1'))?.id).toBe('a1');
    expect(near).toEqual([[size, size + 1]]);
  });

  it('reports a write that takes the snapshot near the limit', async () => {
    const near: number[] = [];
    const reference = path.join(dir, 'reference.json');
    await writeJsonAtomically(reference, [rec('a1', 1)]);
    const size = (await fs.stat(reference)).size;
    const adapter = new EvidenceAssessmentRepositoryAdapter({
      stateDir: dir,
      deltaAppend: false,
      snapshotMaxBytes: size,
      onSnapshotNearLimit: (bytes) => near.push(bytes),
    });

    await adapter.saveAssessment(rec('a1', 1));
    expect(near).toEqual([size]);
  });

  it('does not report a snapshot well under the limit', async () => {
    await seed([rec('a1', 1)]);
    const near: number[] = [];
    const adapter = new EvidenceAssessmentRepositoryAdapter({
      stateDir: dir,
      snapshotMaxBytes: (await fs.stat(snapshot)).size * 2,
      onSnapshotNearLimit: (bytes) => near.push(bytes),
    });

    await adapter.findAssessmentById('a1');
    expect(near).toEqual([]);
  });
});
