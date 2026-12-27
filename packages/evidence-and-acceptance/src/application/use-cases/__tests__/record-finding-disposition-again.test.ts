import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  EvidenceAssessmentRecord,
  FindingDispositionRecord,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '../../../domain/evidence-records.js';
import { EvidenceAssessmentRepositoryAdapter } from '../../../infrastructure/adapters/EvidenceAssessmentRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../../../infrastructure/adapters/file-store.js';
import type { EvidenceAssessmentRepositoryPort } from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import { RecordFindingDispositionUseCase } from '../RecordFindingDispositionUseCase.use-case.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';
const IMPLEMENTER_MODEL = 'openrouter/z-ai/glm-5.3-flash';
const REVIEWER_MODEL = 'openrouter/poolside/laguna-s-2.1';
const EARLIER_TIME = '2026-10-15T00:00:00.000Z';
const NOW = '2026-10-15T01:00:00.000Z';
const LATER_TIME = '2026-10-15T02:00:00.000Z';

function finding(findingId: string, overrides: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord {
  return {
    findingId,
    severity: 'major',
    summary: `summary for ${findingId}`,
    filePath: 'src/a.ts',
    line: 12,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
    ...overrides,
  };
}

function reviewReceipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: 'ea-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: REVIEWER_MODEL,
    implementerModel: IMPLEMENTER_MODEL,
    readOnlyVerified: true,
    result: 'fail',
    findings: [finding('f-1'), finding('f-2')],
    evidenceRef: 'evidence://review-ea-1',
    policyRevision: 'policy-7',
    completedAtIso: EARLIER_TIME,
    ...overrides,
  };
}

function disposition(overrides: Partial<FindingDispositionRecord> = {}): FindingDispositionRecord {
  return {
    id: 'fd-1',
    assessmentId: 'ea-1',
    findingId: 'f-1',
    candidateHeadSha: HEAD,
    state: 'fixed',
    reason: 'patched in the candidate head',
    evidenceRef: 'evidence://fix-f-1',
    recordedBy: 'orchestrator',
    recordedAtIso: NOW,
    ...overrides,
  };
}

function assessmentRecord(
  overrides: Partial<EvidenceAssessmentRecord> = {},
): EvidenceAssessmentRecord {
  return {
    id: 'ea-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    policyRevision: 'policy-7',
    implementerModel: IMPLEMENTER_MODEL,
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [reviewReceipt()],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 0,
    updatedAtIso: EARLIER_TIME,
    ...overrides,
  };
}

interface Store {
  readonly repo: EvidenceAssessmentRepositoryPort;
  readonly bytes: () => Promise<Buffer>;
  readonly saves: () => number;
}

async function store(stateDir: string, seed: readonly EvidenceAssessmentRecord[]): Promise<Store> {
  const inner = new EvidenceAssessmentRepositoryAdapter({ stateDir, deltaAppend: false });
  for (const record of seed) {
    await inner.saveAssessment(record);
  }
  let saves = 0;
  return {
    repo: {
      async saveAssessment(record) {
        saves += 1;
        await inner.saveAssessment(record);
      },
      async findAssessmentById(assessmentId) {
        return inner.findAssessmentById(assessmentId);
      },
      async findAssessmentByHead(candidateHeadSha) {
        return inner.findAssessmentByHead(candidateHeadSha);
      },
    },
    bytes: () => fs.readFile(path.join(stateDir, 'assessments.json')),
    saves: () => saves,
  };
}

/** The fixed id the conductor builds for one head and finding. */
function conductorDisposition(
  findingId: string,
  overrides: Partial<FindingDispositionRecord> = {},
): FindingDispositionRecord {
  return {
    id: 'disp-' + HEAD.slice(0, 12) + '-' + findingId,
    assessmentId: 'ea-1',
    findingId,
    candidateHeadSha: HEAD,
    state: 'out-of-scope',
    reason: 'names files this lane never changed',
    evidenceRef: 'scope:' + HEAD.slice(0, 12),
    recordedBy: 'conductor',
    recordedAtIso: NOW,
    ...overrides,
  };
}

describe('recording the same finding disposition twice', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-disposition-again-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('records the same disposition twice as one entry and one revision', async () => {
    const saved = await store(stateDir, [assessmentRecord()]);
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });
    const record = (overrides: Partial<FindingDispositionRecord> = {}, nowIso = NOW) =>
      useCase.recordFindingDisposition({
        assessmentId: 'ea-1',
        disposition: disposition(overrides),
        nowIso,
      });

    const first = await record({}, NOW);
    expect(first.outcome).toBe('recorded');
    if (first.outcome !== 'recorded') {
      throw new Error('expected the first disposition to be recorded');
    }
    expect(first.assessment.revision).toBe(1);
    expect(first.assessment.state).toBe('blocked');
    expect(first.assessment.blockers).toEqual(["finding 'f-2' is unresolved"]);
    expect(first.assessment.findingDispositions).toEqual([disposition({ recordedAtIso: NOW })]);
    expect(first.assessment.reviewReceipts[0]?.findings[0]).toMatchObject({
      state: 'fixed',
      dispositionReason: 'patched in the candidate head',
      dispositionEvidenceRef: 'evidence://fix-f-1',
    });
    const afterFirst = await saved.bytes();

    const second = await record({ recordedAtIso: LATER_TIME }, LATER_TIME);
    const stored = await saved.repo.findAssessmentById('ea-1');

    expect(second.outcome).toBe('recorded');
    expect(second).toEqual({ outcome: 'recorded', assessment: stored });
    expect(stored?.findingDispositions).toEqual([disposition({ recordedAtIso: NOW })]);
    expect(stored?.revision).toBe(1);
    expect(saved.saves()).toBe(1);
    expect((await saved.bytes()).equals(afterFirst)).toBe(true);
  });

  it('a repeat at a later time saves nothing and answers the stored assessment', async () => {
    const saved = await store(stateDir, [
      assessmentRecord({
        state: 'blocked',
        blockers: ["finding 'f-2' is unresolved"],
        revision: 2,
        updatedAtIso: NOW,
        findingDispositions: [disposition({ recordedAtIso: NOW })],
        reviewReceipts: [reviewReceipt({ findings: [
          finding('f-1', {
            state: 'fixed',
            dispositionReason: 'patched in the candidate head',
            dispositionEvidenceRef: 'evidence://fix-f-1',
          }),
          finding('f-2'),
        ] })],
      }),
    ]);
    const before = await saved.bytes();
    const stored = await saved.repo.findAssessmentById('ea-1');
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const again = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });

    expect(again).toEqual({ outcome: 'recorded', assessment: stored });
    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);

    // The repeat saved nothing because it was equal, not because nothing is ever
    // saved: a disposition that differs in one declared field is appended.
    const changed = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });
    expect(changed.outcome).toBe('recorded');
    if (changed.outcome !== 'recorded') {
      throw new Error('expected the changed disposition to be recorded');
    }
    expect(changed.assessment.findingDispositions).toEqual([
      disposition({ recordedAtIso: NOW }),
      disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
    ]);
    expect(saved.saves()).toBe(1);
  });

  it('completes a list that was recorded only in part without a second entry for the first finding', async () => {
    const firstDisposition = conductorDisposition('f-1', { recordedAtIso: NOW });
    const saved = await store(stateDir, [
      assessmentRecord({
        state: 'blocked',
        blockers: ["finding 'f-2' is unresolved"],
        revision: 1,
        updatedAtIso: NOW,
        findingDispositions: [firstDisposition],
        reviewReceipts: [reviewReceipt({ findings: [
          finding('f-1', {
            state: 'out-of-scope',
            dispositionReason: firstDisposition.reason,
            dispositionEvidenceRef: firstDisposition.evidenceRef,
          }),
          finding('f-2'),
        ] })],
      }),
    ]);
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });
    const record = (findingId: string) =>
      useCase.recordFindingDisposition({
        assessmentId: 'ea-1',
        disposition: conductorDisposition(findingId, { recordedAtIso: LATER_TIME }),
        nowIso: LATER_TIME,
      });

    const repeated = await record('f-1');
    expect(repeated.outcome).toBe('recorded');
    if (repeated.outcome !== 'recorded') {
      throw new Error('expected the repeated first finding to be recorded');
    }
    expect(repeated.assessment.revision).toBe(1);
    expect(repeated.assessment.findingDispositions).toEqual([firstDisposition]);
    const afterFirst = await saved.bytes();

    const second = await record('f-2');
    expect(second.outcome).toBe('recorded');
    if (second.outcome !== 'recorded') {
      throw new Error('expected the second finding to be recorded');
    }
    expect(saved.saves()).toBe(1);
    const afterSecond = await saved.bytes();
    expect(afterSecond.equals(afterFirst)).toBe(false);

    const stored = await saved.repo.findAssessmentById('ea-1');
    expect(stored?.findingDispositions).toEqual([
      firstDisposition,
      conductorDisposition('f-2', { recordedAtIso: LATER_TIME }),
    ]);
    expect(stored?.revision).toBe(2);
    expect(stored?.blockers).toEqual([]);
    expect(stored?.state).toBe('pending');
  });

  it('the same id with another reason is recorded as before', async () => {
    const saved = await store(stateDir, [
      assessmentRecord({
        state: 'blocked',
        blockers: ["finding 'f-2' is unresolved"],
        revision: 1,
        updatedAtIso: EARLIER_TIME,
        findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
      }),
    ]);
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const result = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });

    expect(result.outcome).toBe('recorded');
    if (result.outcome !== 'recorded') {
      throw new Error('expected the changed reason to be recorded');
    }
    expect(result.assessment.findingDispositions).toEqual([
      disposition({ recordedAtIso: EARLIER_TIME }),
      disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
    ]);
    expect(result.assessment.reviewReceipts[0]?.findings[0]?.dispositionReason).toBe('a different fix');
    expect(result.assessment.revision).toBe(2);
    expect(saved.saves()).toBe(1);
  });

  it('a differing state, evidence reference or author is recorded as before', async () => {
    const cases = [
      { state: 'refuted' as const },
      { evidenceRef: 'evidence://other-ref' },
      { recordedBy: 'reviewer' },
    ];
    for (const changed of cases) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-disposition-diff-'));
      try {
        const saved = await store(dir, [
          assessmentRecord({
            findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
          }),
        ]);
        const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });
        const result = await useCase.recordFindingDisposition({
          assessmentId: 'ea-1',
          disposition: disposition({ ...changed, recordedAtIso: LATER_TIME }),
          nowIso: LATER_TIME,
        });
        expect(result.outcome).toBe('recorded');
        if (result.outcome !== 'recorded') {
          throw new Error('expected the differing disposition to be recorded');
        }
        expect(result.assessment.findingDispositions).toHaveLength(2);
        expect(result.assessment.findingDispositions[1]).toEqual(
          disposition({ ...changed, recordedAtIso: LATER_TIME }),
        );
        expect(result.assessment.revision).toBe(1);
        expect(saved.saves()).toBe(1);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('a repeat that is no longer the latest for its finding is recorded as before', async () => {
    const first = disposition({ reason: 'first reason', recordedAtIso: EARLIER_TIME });
    const newer = disposition({ reason: 'second reason', recordedAtIso: NOW });
    const otherFinding = disposition({
      id: 'fd-2',
      findingId: 'f-2',
      reason: 'patched the second finding',
      evidenceRef: 'evidence://fix-f-2',
      recordedAtIso: LATER_TIME,
    });
    const saved = await store(stateDir, [
      assessmentRecord({ findingDispositions: [first, newer, otherFinding] }),
    ]);
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const result = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ reason: 'first reason', recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });

    expect(result.outcome).toBe('recorded');
    if (result.outcome !== 'recorded') {
      throw new Error('expected the older repeat to be recorded');
    }
    expect(result.assessment.findingDispositions).toEqual([
      first,
      newer,
      otherFinding,
      disposition({ reason: 'first reason', recordedAtIso: LATER_TIME }),
    ]);
    expect(result.assessment.reviewReceipts[0]?.findings[0]?.dispositionReason).toBe('first reason');
    expect(result.assessment.revision).toBe(1);
    expect(saved.saves()).toBe(1);
  });

  it('a repeat on a terminal assessment is still rejected', async () => {
    const saved = await store(stateDir, [
      assessmentRecord({
        state: 'accepted',
        revision: 2,
        findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
      }),
    ]);
    const before = await saved.bytes();
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const result = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') {
      throw new Error('expected the terminal assessment to reject the repeat');
    }
    expect(result.reason).toContain('terminal state');
    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);
  });

  it('a repeat for another head or an unknown finding is still rejected', async () => {
    const otherAssessment = assessmentRecord({
      id: 'ea-2',
      candidateHeadSha: OTHER_HEAD,
      reviewReceipts: [reviewReceipt({
        assessmentId: 'ea-2',
        candidateHeadSha: OTHER_HEAD,
      })],
      findingDispositions: [disposition({
        assessmentId: 'ea-2',
        candidateHeadSha: OTHER_HEAD,
        recordedAtIso: EARLIER_TIME,
      })],
    });
    const saved = await store(stateDir, [
      assessmentRecord({
        findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
      }),
      otherAssessment,
    ]);
    const before = await saved.bytes();
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });
    const record = (dispositionOverride: FindingDispositionRecord, assessmentId = 'ea-1') =>
      useCase.recordFindingDisposition({
        assessmentId,
        disposition: dispositionOverride,
        nowIso: LATER_TIME,
      });

    const anotherHead = await record(disposition({ candidateHeadSha: OTHER_HEAD }));
    expect(anotherHead.outcome).toBe('rejected');
    if (anotherHead.outcome !== 'rejected') {
      throw new Error('expected another head to be rejected');
    }
    expect(anotherHead.reason).toContain('not the assessed head');

    const anotherAssessment = await record(disposition({ assessmentId: 'ea-2' }));
    expect(anotherAssessment.outcome).toBe('rejected');
    if (anotherAssessment.outcome !== 'rejected') {
      throw new Error('expected another assessment to be rejected');
    }
    expect(anotherAssessment.reason).toContain('belongs to assessment');

    const unknownFinding = await record(disposition({ findingId: 'f-404' }));
    expect(unknownFinding.outcome).toBe('rejected');
    if (unknownFinding.outcome !== 'rejected') {
      throw new Error('expected an unknown finding to be rejected');
    }
    expect(unknownFinding.reason).toContain("No finding 'f-404'");

    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);
  });

  it('unknown and reserved keys on a disposition never make a repeat differ', async () => {
    const polluted = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"other","prototype":"other","extra":"other"}',
    ) as Record<string, unknown>;
    const incoming = {
      ...disposition({ recordedAtIso: LATER_TIME }),
      ...polluted,
    } as FindingDispositionRecord;
    const saved = await store(stateDir, [
      assessmentRecord({
        state: 'blocked',
        blockers: ["finding 'f-2' is unresolved"],
        findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
      }),
    ]);
    const before = await saved.bytes();
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const result = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: incoming,
      nowIso: LATER_TIME,
    });

    expect(result).toEqual({ outcome: 'recorded', assessment: await saved.repo.findAssessmentById('ea-1') });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);

    // The unknown and reserved keys never make a repeat differ, and a declared
    // field still does: the same polluted disposition with another reason is
    // appended rather than stored once.
    const changed = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: {
        ...disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
        ...polluted,
      } as FindingDispositionRecord,
      nowIso: LATER_TIME,
    });
    expect(changed.outcome).toBe('recorded');
    if (changed.outcome !== 'recorded') {
      throw new Error('expected the changed disposition to be recorded');
    }
    expect(changed.assessment.findingDispositions).toHaveLength(2);
    expect(changed.assessment.findingDispositions[1]).toEqual(
      disposition({ reason: 'a different fix', recordedAtIso: LATER_TIME }),
    );
    expect(saved.saves()).toBe(1);
  });

  it('malformed disposition fields are rejected before the comparison', async () => {
    const saved = await store(stateDir, [
      assessmentRecord({
        findingDispositions: [disposition({ recordedAtIso: EARLIER_TIME })],
      }),
    ]);
    const before = await saved.bytes();
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });
    const complete = disposition();
    const missingField = {
      id: complete.id,
      assessmentId: complete.assessmentId,
      findingId: complete.findingId,
      candidateHeadSha: complete.candidateHeadSha,
      state: complete.state,
      reason: complete.reason,
      evidenceRef: complete.evidenceRef,
      recordedAtIso: complete.recordedAtIso,
    };
    const wrongType = { ...complete, state: 42 };
    const malformed: unknown[] = [
      null,
      'not json',
      { ...complete, reason: null },
      missingField,
      wrongType,
    ];

    for (const value of malformed) {
      const result = await useCase.recordFindingDisposition({
        assessmentId: 'ea-1',
        disposition: value as FindingDispositionRecord,
        nowIso: LATER_TIME,
      });
      expect(result.outcome).toBe('rejected');
    }
    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);
  });

  it('a stored disposition missing recordedAtIso is refused instead of matching a valid repeat', async () => {
    const complete = disposition({ recordedAtIso: EARLIER_TIME });
    const withoutRecordedAt = {
      id: complete.id,
      assessmentId: complete.assessmentId,
      findingId: complete.findingId,
      candidateHeadSha: complete.candidateHeadSha,
      state: complete.state,
      reason: complete.reason,
      evidenceRef: complete.evidenceRef,
      recordedBy: complete.recordedBy,
    } as FindingDispositionRecord;
    const saved = await store(stateDir, [
      assessmentRecord({ findingDispositions: [withoutRecordedAt] }),
    ]);
    const before = await saved.bytes();
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    const result = await useCase.recordFindingDisposition({
      assessmentId: 'ea-1',
      disposition: disposition({ recordedAtIso: LATER_TIME }),
      nowIso: LATER_TIME,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') {
      throw new Error('expected the malformed stored disposition to be refused');
    }
    expect(result.reason).toContain('invalid finding disposition');
    expect(saved.saves()).toBe(0);
    expect((await saved.bytes()).equals(before)).toBe(true);
  });

  it('an unparsable stored assessment throws the store reader error', async () => {
    const saved = await store(stateDir, [assessmentRecord()]);
    await fs.writeFile(path.join(stateDir, 'assessments.json'), '{not json', 'utf8');
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    await expect(
      useCase.recordFindingDisposition({
        assessmentId: 'ea-1',
        disposition: disposition({ recordedAtIso: LATER_TIME }),
        nowIso: LATER_TIME,
      }),
    ).rejects.toThrow(StateFileUnreadableError);
    expect(saved.saves()).toBe(0);
  });

  it('an array-like object where the stored dispositions array is declared is refused by the store reader', async () => {
    const saved = await store(stateDir, [assessmentRecord()]);
    const records = JSON.parse(await fs.readFile(path.join(stateDir, 'assessments.json'), 'utf8')) as Record<string, unknown>[];
    const first = records[0];
    if (first === undefined) {
      throw new Error('expected the seeded assessment');
    }
    first.findingDispositions = { 0: disposition({ recordedAtIso: EARLIER_TIME }), length: 1 };
    await fs.writeFile(path.join(stateDir, 'assessments.json'), JSON.stringify([first]), 'utf8');
    const useCase = new RecordFindingDispositionUseCase({ repo: saved.repo });

    await expect(
      useCase.recordFindingDisposition({
        assessmentId: 'ea-1',
        disposition: disposition({ recordedAtIso: LATER_TIME }),
        nowIso: LATER_TIME,
      }),
    ).rejects.toThrow(StateFileUnreadableError);
    expect(saved.saves()).toBe(0);
  });
});
