// Assessment records hold their declared fields only: through the three record
// use cases and the real repository, from the snapshot and from the delta.
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RecordFindingDispositionUseCase } from '../../../application/use-cases/RecordFindingDispositionUseCase.use-case.js';
import { RecordReviewReceiptUseCase } from '../../../application/use-cases/RecordReviewReceiptUseCase.use-case.js';
import { RecordVerificationReceiptUseCase } from '../../../application/use-cases/RecordVerificationReceiptUseCase.use-case.js';
import { EvidenceAssessment } from '../../../domain/entities/EvidenceAssessment.js';
import type {
  EvidenceAssessmentRecord,
  FindingDispositionRecord,
  ReceiptSubject,
  ReviewFindingRecord,
  ReviewReceiptRecord,
  VerificationReceiptRecord,
} from '../../../domain/evidence-records.js';
import { EvidenceAssessmentRepositoryAdapter } from '../EvidenceAssessmentRepositoryAdapter.adapter.js';

const HEAD = '1111111111111111111111111111111111111111';
const AT = '2026-10-15T12:00:00.000Z';
const IMPLEMENTER = 'anthropic/claude-3-5-sonnet';
const REVIEWER = 'openai/gpt-4o';

/** One flat and one deeply nested field that no record declares. */
const UNDECLARED = {
  inventedFlat: 'invented-flat-value',
  inventedNested: { a: { b: { c: { d: { e: { f: { g: { h: 'invented-deep-value' } } } } } } } },
};

const verification: Required<VerificationReceiptRecord> = {
  id: 'vr-1',
  assessmentId: 'asm-1',
  projectId: 'proj-1',
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  hostId: 'host-1',
  procedureName: 'typecheck',
  result: 'fail',
  exitCode: 1,
  coverage: { ran: true, unitKind: 'files', units: 3 },
  failingFile: 'src/example.ts',
  evidenceRef: 'evidence://check-1',
  policyRevision: 'pol-1',
  completedAtIso: AT,
};

const finding: Required<ReviewFindingRecord> = {
  findingId: 'rr-1:review-1',
  severity: 'minor',
  summary: 'A sample finding',
  filePath: 'src/example.ts',
  line: 7,
  state: 'unresolved',
  dispositionReason: null,
  dispositionEvidenceRef: null,
  citationClass: 'cited',
};

const subject: Required<ReceiptSubject> = {
  kind: 'attempt',
  projectId: 'proj-1',
  attemptId: 'att-1',
  chainName: null,
  integrationHeadSha: null,
  briefPackageDigest: null,
  baseCommit: null,
};

const review: Required<ReviewReceiptRecord> = {
  id: 'rr-1',
  assessmentId: 'asm-1',
  projectId: 'proj-1',
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  reviewerModel: REVIEWER,
  implementerModel: IMPLEMENTER,
  readOnlyVerified: true,
  result: 'unknown',
  findings: [finding],
  evidenceRef: 'evidence://review-1',
  policyRevision: 'pol-1',
  completedAtIso: AT,
  kind: 'code-review',
  requestId: 'request-1',
  subject,
  unknownReason: 'empty',
  unreadableLength: 42,
  unreadableSha256: 'c'.repeat(64),
  diagnostics: {
    responseChars: 10,
    jsonParsed: true,
    verdictToken: 'FAIL',
    findingsDeclared: 0,
    findingsParsed: 0,
    finishReason: 'stop',
    truncated: false,
    inputChars: 99,
  },
  transport: 'opencode',
  fallbackFrom: 'api',
  fallbackCode: 'timeout',
};

const disposition: Required<FindingDispositionRecord> = {
  id: 'disp-1',
  assessmentId: 'asm-1',
  findingId: 'rr-1:review-1',
  candidateHeadSha: HEAD,
  state: 'fixed',
  reason: 'The finding was addressed in the recorded head',
  evidenceRef: 'evidence://disposition-1',
  recordedBy: 'operator',
  recordedAtIso: AT,
};

function assessment(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    policyRevision: 'pol-1',
    implementerModel: IMPLEMENTER,
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 1,
    updatedAtIso: AT,
    ...overrides,
  };
}

/** A value with the two undeclared fields added. */
function withExtras<T extends object>(value: T): T {
  return { ...value, ...UNDECLARED };
}

/** A record holding undeclared fields in every place, as an older store may. */
function plantedAssessment(revision = 1): EvidenceAssessmentRecord {
  return assessment({
    revision,
    verificationReceipts: [withExtras(verification)],
    reviewReceipts: [{ ...review, subject: withExtras(subject), findings: [withExtras(finding)] }],
    findingDispositions: [withExtras(disposition)],
  });
}

const cleanedAssessment = (revision = 1): EvidenceAssessmentRecord =>
  assessment({
    revision,
    verificationReceipts: [verification],
    reviewReceipts: [review],
    findingDispositions: [disposition],
  });

const snapshotText = (records: readonly unknown[]): string => `${JSON.stringify(records, null, 2)}\n`;

describe('assessment records hold declared fields only', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'declared-fields-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const repository = (deltaAppend = false): EvidenceAssessmentRepositoryAdapter =>
    new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend });
  const snapshot = (): Promise<string> => readFile(join(dir, 'assessments.json'), 'utf8');
  const delta = (): Promise<string> => readFile(join(dir, 'assessments.json.delta'), 'utf8');

  it('answers and stores a verification receipt without undeclared fields', async () => {
    const repo = repository();
    await repo.saveAssessment(assessment({ revision: 0 }));
    const answer = await new RecordVerificationReceiptUseCase({ repo }).recordVerificationReceipt({
      assessmentId: 'asm-1',
      receipt: withExtras(verification),
    });
    expect(answer.outcome).toBe('recorded');
    expect(JSON.stringify(answer)).not.toContain('invented');
    expect(answer).toMatchObject({ assessment: { verificationReceipts: [verification] } });
    expect(await snapshot()).not.toContain('invented');
  });

  it('answers and stores review findings and the subject without undeclared fields', async () => {
    const repo = repository();
    await repo.saveAssessment(assessment({ revision: 0 }));
    const answer = await new RecordReviewReceiptUseCase({ repo }).recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: { ...review, subject: withExtras(subject), findings: [withExtras(finding)] },
    });
    expect(answer.outcome).toBe('recorded');
    expect(JSON.stringify(answer)).not.toContain('invented');
    const stored = answer.outcome === 'recorded' ? answer.assessment.reviewReceipts[0] : undefined;
    // A manual receipt keeps no caller-supplied citation class.
    const { citationClass: _dropped, ...manualFinding } = finding;
    void _dropped;
    expect(stored?.findings).toStrictEqual([manualFinding]);
    expect(Object.keys(stored?.subject ?? {})).toEqual(Object.keys(subject));
    expect(await snapshot()).not.toContain('invented');
  });

  it('answers and stores a finding disposition without undeclared fields', async () => {
    const repo = repository();
    await repo.saveAssessment(assessment({ revision: 0, reviewReceipts: [review] }));
    const answer = await new RecordFindingDispositionUseCase({ repo }).recordFindingDisposition({
      assessmentId: 'asm-1',
      disposition: withExtras(disposition),
    });
    expect(answer.outcome).toBe('recorded');
    expect(JSON.stringify(answer)).not.toContain('invented');
    expect(answer).toMatchObject({ assessment: { findingDispositions: [disposition] } });
    expect(await snapshot()).not.toContain('invented');
  });

  it('cleans a stored file in its answers, and in the file only with the next save', async () => {
    const planted = snapshotText([plantedAssessment()]);
    await writeFile(join(dir, 'assessments.json'), planted, 'utf8');
    const read = await repository().findAssessmentById('asm-1');
    expect(read).toEqual(cleanedAssessment());
    expect(JSON.stringify(read)).not.toContain('invented');
    expect(await snapshot()).toBe(planted);

    // The next save of any record rewrites every record of the file.
    await repository().saveAssessment(assessment({ id: 'asm-2' }));
    expect(await snapshot()).toBe(snapshotText([cleanedAssessment(), assessment({ id: 'asm-2' })]));
  });

  it('writes no undeclared field into the snapshot or the delta', async () => {
    await repository().saveAssessment(plantedAssessment());
    expect(await snapshot()).toBe(snapshotText([cleanedAssessment()]));
    await repository(true).saveAssessment(plantedAssessment(2));
    expect(await delta()).not.toContain('invented');
    expect(await delta()).toContain(JSON.stringify(cleanedAssessment(2)));
  });

  it('answers a delta line without its undeclared fields', async () => {
    await repository().saveAssessment(assessment());
    await repository(true).saveAssessment(cleanedAssessment(2));
    const written = await delta();
    const planted = written.replace(JSON.stringify(cleanedAssessment(2)), JSON.stringify(plantedAssessment(2)));
    expect(planted).not.toBe(written);
    await writeFile(join(dir, 'assessments.json.delta'), planted, 'utf8');
    expect(await repository(true).findAssessmentById('asm-1')).toEqual(cleanedAssessment(2));
  });

  it('keeps every declared field, and the key order, byte for byte', async () => {
    const reversed = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).reverse()) as T;
    const full = assessment({
      requestedReviewerModel: REVIEWER,
      forgeEvidence: 'not-configured',
      requiredChecks: ['typecheck'],
      verificationReceipts: [verification, reversed({ ...verification, id: 'vr-2' })],
      reviewReceipts: [
        review,
        reversed({ ...review, id: 'rr-2', subject: reversed(subject), findings: [reversed(finding)] }),
      ],
      findingDispositions: [disposition, reversed({ ...disposition, id: 'disp-2' })],
      supersededReviewReceipts: [{ receiptId: 'rr-1', supersedingReviewKey: 'key-1', recordedAtIso: AT }],
      blockers: ['a sample blocker'],
    });
    const original = snapshotText([full]);
    await writeFile(join(dir, 'assessments.json'), original, 'utf8');
    const loaded = await repository().findAssessmentById('asm-1');
    expect(loaded).not.toBeNull();

    const other = await mkdtemp(join(tmpdir(), 'declared-fields-copy-'));
    try {
      await new EvidenceAssessmentRepositoryAdapter({ stateDir: other }).saveAssessment(loaded!);
      expect(await readFile(join(other, 'assessments.json'), 'utf8')).toBe(original);
    } finally {
      await rm(other, { recursive: true, force: true });
    }

    await repository(true).saveAssessment({ ...loaded!, revision: 2 });
    expect(await delta()).toContain(JSON.stringify({ ...full, revision: 2 }));
  });

  it('drops an index key and an inherited name that stand beside declared fields', async () => {
    const extras = { '0': 'undeclared-index', toString: 'undeclared-name' };
    const damaged = assessment({
      reviewReceipts: [{ ...review, subject: { ...subject, ...extras }, findings: [{ ...finding, ...extras }] }],
    });
    await writeFile(join(dir, 'assessments.json'), snapshotText([damaged]), 'utf8');

    const stored = (await repository().findAssessmentById('asm-1'))!.reviewReceipts[0]!;
    expect(Object.keys(stored.subject!)).toEqual(Object.keys(subject));
    expect(Object.keys(stored.findings[0]!)).toEqual(Object.keys(finding));
  });

  /** An entry that is not an object, and what a list other than the review receipts answers for it. */
  const listEntries: [string, unknown, object][] = [
    ['null', null, {}],
    ['a number', 5, {}],
    ['a string', 'ab', { '0': 'a', '1': 'b' }],
    ['an array', ['ab'], { '0': 'ab' }],
    ['an empty array', [], {}],
  ];

  it.each(listEntries)('keeps the result for %s, as a list entry and as a subject', async (_label, entry, answered) => {
    const odd = entry as never;
    const damaged = assessment({
      verificationReceipts: [odd, verification],
      reviewReceipts: [{ ...review, subject: odd, findings: [odd, finding] }],
      findingDispositions: [odd, disposition],
    });
    // A list entry is answered as an object; a subject stays as it is.
    const expected = {
      verificationReceipts: [answered, verification],
      reviewReceipts: [{ ...review, subject: entry, findings: [answered, finding] }],
      findingDispositions: [answered, disposition],
    };
    await writeFile(join(dir, 'assessments.json'), snapshotText([damaged]), 'utf8');

    const loaded = (await repository().findAssessmentById('asm-1'))!;
    expect(loaded).toMatchObject(expected);
    expect(await readdir(dir)).toEqual(['assessments.json']);
    await repository().saveAssessment({ ...loaded, revision: 2 });
    expect(JSON.parse(await snapshot())).toMatchObject([expected]);
  });

  it.each(listEntries)('refuses %s as a review receipt and keeps a copy of the file', async (_label, entry) => {
    const thrown = entry === null ? 'convert undefined or null to object' : "of undefined (reading 'map')";
    const damaged = assessment({ reviewReceipts: [entry as never] });
    await expect(repository().saveAssessment(damaged)).rejects.toThrow(thrown);

    const original = snapshotText([damaged]);
    await writeFile(join(dir, 'assessments.json'), original, 'utf8');
    await expect(repository().findAssessmentById('asm-1')).rejects.toThrow('record 0 failed validation');
    await expect(repository().saveAssessment(assessment({ id: 'asm-2' }))).rejects.toThrow(
      'record 0 failed validation',
    );
    expect(await snapshot()).toBe(original);
    const kept = await readdir(join(dir, 'quarantine'));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, 'quarantine', kept[0]!), 'utf8')).toBe(original);
  });

  it('lets blockers be collected over a record loaded with a null disposition', async () => {
    const damaged = assessment({ reviewReceipts: [review], findingDispositions: [null as never] });
    await writeFile(join(dir, 'assessments.json'), snapshotText([damaged]), 'utf8');
    const loaded = (await repository().findAssessmentById('asm-1'))!;

    // The aggregate refuses the record before blockers are collected ...
    expect(() => EvidenceAssessment.fromRecord(loaded)).toThrow(
      'EvidenceAssessment contains an invalid finding disposition',
    );
    // ... and the collection itself, past that check, does not throw on the entry.
    const Aggregate = EvidenceAssessment as unknown as new (record: EvidenceAssessmentRecord) => EvidenceAssessment;
    expect(new Aggregate(loaded).collectBlockers()).toEqual([]);
  });
});
