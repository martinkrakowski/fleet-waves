import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EvidenceAssessmentRecord, ReviewReceiptRecord } from '../../../domain/evidence-records.js';
import { EvidenceAssessmentRepositoryAdapter } from '../EvidenceAssessmentRepositoryAdapter.adapter.js';

const HEAD = '1111111111111111111111111111111111111111';
const SECRETS = ['sk-or-v1-PLANTED-SECRET', 'BRIEF-ECHO-PLANTED', 'PRIVATE KEY PLANTED'];

function receipt(extra: Record<string, unknown>): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'openai/gpt-4o',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    readOnlyVerified: true,
    result: 'unknown',
    findings: [],
    evidenceRef: 'ref-1',
    policyRevision: 'pol-1',
    completedAtIso: '2026-10-15T12:00:00.000Z',
    unknownReason: 'unparseable-verdict-no-json',
    unreadableLength: 42,
    unreadableSha256: 'c'.repeat(64),
    ...extra,
  } as unknown as ReviewReceiptRecord;
}

function assessment(reviewReceipts: ReviewReceiptRecord[]): EvidenceAssessmentRecord {
  return {
    id: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    policyRevision: 'pol-1',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts,
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 1,
    updatedAtIso: '2026-10-15T12:00:00.000Z',
  };
}

describe('review receipts through the real repository (CB35)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'receipt-keys-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('never persists a planted unlisted key, and keeps the declared metadata', async () => {
    const repo = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir });
    await repo.saveAssessment(
      assessment([receipt({ unreadableText: SECRETS.join(' '), unreadableExcerpt: SECRETS[0] })]),
    );
    const stored = await readFile(join(dir, 'assessments.json'), 'utf8');
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
    expect(stored).toContain('c'.repeat(64));
  });

  it('drops a planted key at read time instead of failing the whole read', async () => {
    const planted = assessment([receipt({ unreadableText: SECRETS.join(' ') })]);
    await writeFile(join(dir, 'assessments.json'), JSON.stringify([planted]), 'utf8');
    const repo = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir });
    const read = await repo.findAssessmentById('asm-1');
    expect(read).not.toBeNull();
    expect(JSON.stringify(read)).not.toContain(SECRETS[0]);
    expect(read?.reviewReceipts[0]?.unreadableSha256).toBe('c'.repeat(64));
  });
});
