import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseAssessmentStateRecord } from '../EvidenceAssessmentRepositoryAdapter.adapter.js';
import { inspectRecordListBytes } from '../file-store.js';

const fixturePath = fileURLToPath(new URL('../__fixtures__/state-record-corpus.json', import.meta.url));
const fixtureBytes = readFileSync(fixturePath);
const assessments = JSON.parse(fixtureBytes.toString('utf8')) as Record<string, unknown>[];
/** The fixture stands for old files: its `checkId`, `outcome` and `disposition` are not declared fields. */
const answered = [
  assessments[0],
  {
    ...assessments[1],
    verificationReceipts: [{}],
    findingDispositions: [{ findingId: 'finding-example-0001' }],
  },
];

describe('evidence-and-acceptance stored-record compatibility corpus', () => {
  it('reads every assessments.json fixture through the current reader', () => {
    expect(inspectRecordListBytes(fixtureBytes, parseAssessmentStateRecord)).toEqual({
      status: 'ok',
      records: answered,
    });
    expect(parseAssessmentStateRecord(assessments[0])).toEqual({
      id: 'assessment-empty-0001',
      revision: 1,
      requiredChecks: [],
      verificationReceipts: [],
      reviewReceipts: [],
      findingDispositions: [],
      blockers: [],
    });
    expect(parseAssessmentStateRecord(assessments[1])).toEqual(answered[1]);
  });

  it('copies the nested arrays instead of aliasing the stored record', () => {
    const raw = assessments[1] as {
      requiredChecks: unknown[];
      verificationReceipts: Record<string, unknown>[];
      reviewReceipts: { findings: Record<string, unknown>[] }[];
      findingDispositions: Record<string, unknown>[];
      blockers: unknown[];
    };
    const parsed = parseAssessmentStateRecord(raw) as unknown as typeof raw;

    expect(parsed).not.toBe(raw);
    expect(parsed.requiredChecks).not.toBe(raw.requiredChecks);
    expect(parsed.verificationReceipts).not.toBe(raw.verificationReceipts);
    expect(parsed.verificationReceipts[0]).not.toBe(raw.verificationReceipts[0]);
    expect(parsed.reviewReceipts).not.toBe(raw.reviewReceipts);
    expect(parsed.reviewReceipts[0]!.findings).not.toBe(raw.reviewReceipts[0]!.findings);
    expect(parsed.reviewReceipts[0]!.findings[0]).not.toBe(raw.reviewReceipts[0]!.findings[0]);
    expect(parsed.findingDispositions).not.toBe(raw.findingDispositions);
    expect(parsed.findingDispositions[0]).not.toBe(raw.findingDispositions[0]);
    expect(parsed.blockers).not.toBe(raw.blockers);

    parsed.blockers.push('mutated-copy-only');
    expect(raw.blockers).toEqual(['example-blocker-0001']);
  });

  it('refuses invalid JSON bytes', () => {
    expect(inspectRecordListBytes(Buffer.from('[{"id":', 'utf8'), parseAssessmentStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'not valid JSON',
      recordIndex: null,
    });
  });

  it('refuses non-array JSON root', () => {
    for (const root of ['{}', '"text"', '42', 'null', 'true']) {
      expect(inspectRecordListBytes(Buffer.from(root, 'utf8'), parseAssessmentStateRecord)).toEqual({
        status: 'unreadable',
        detail: 'expects a record list',
        recordIndex: null,
      });
    }
  });

  it('refuses null record element', () => {
    expect(parseAssessmentStateRecord(null)).toBeUndefined();
    expect(inspectRecordListBytes(Buffer.from('[null]', 'utf8'), parseAssessmentStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'record 0 failed validation',
      recordIndex: 0,
    });
  });

  it('refuses malformed assessment record', () => {
    expect(parseAssessmentStateRecord({ id: 'assessment-missing-revision' })).toBeUndefined();
    expect(parseAssessmentStateRecord({ id: 42, revision: 1 })).toBeUndefined();

    const bytes = Buffer.from(JSON.stringify([assessments[0], { id: 'assessment-missing-revision' }]), 'utf8');
    expect(inspectRecordListBytes(bytes, parseAssessmentStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'record 1 failed validation',
      recordIndex: 1,
    });
  });
});
