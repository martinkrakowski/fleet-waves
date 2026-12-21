// Which stored review receipt is "the latest": the one the evidence store
// recorded last (its position in the assessment's `reviewReceipts`), never the
// one with the greatest `completedAtIso`. Covers ReviewRequestAdapter (attempt,
// chain and brief-verify paths) and AcceptanceReceiptReadAdapter (the order it
// lists). All fakes are object literals.

import { describe, expect, it } from 'vitest';

import {
  attemptIdForBrief,
  attemptIdForChain,
  type EvidenceAssessmentRecord,
  type ReviewReceiptRecord,
  type VerificationReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { AcceptanceReceiptReadAdapter } from '../AcceptanceReceiptReadAdapter.adapter.js';
import { ReviewRequestAdapter } from '../ReviewRequestAdapter.adapter.js';

const HEAD = '2222222222222222222222222222222222222222';
const PROJECT = 'proj-1';
const ATTEMPT = 'att-1';
const CHAIN = 'example-chain';
const CHAIN_ATTEMPT = attemptIdForChain(PROJECT, CHAIN);
const BRIEF_DIGEST = 'a'.repeat(64);
const BRIEF_ATTEMPT = attemptIdForBrief(PROJECT, BRIEF_DIGEST);
const NOW = '2026-11-10T12:00:00.000Z';
const HOUR_AGO = '2026-11-10T11:00:00.000Z';
const FORWARD_DATED = '2099-01-01T00:00:00.000Z';
const BACK_DATED = '2001-01-01T00:00:00.000Z';
const MISMATCH = { outcome: 'unavailable', reason: 'receipt-mismatch' };

type Fields = Record<string, unknown>;

/** A stored pre-merge receipt of the attempt; `fail` carries one blocker so it reads `failed`. */
function stored(id: string, result: 'pass' | 'fail', completedAtIso: unknown, extra: Fields = {}): ReviewReceiptRecord {
  const blocker = {
    findingId: id + '-f1', severity: 'blocker', summary: 'example', filePath: null, line: null,
    state: 'unresolved', dispositionReason: null, dispositionEvidenceRef: null,
  };
  return {
    id, result, completedAtIso, kind: 'pre-merge', findings: result === 'fail' ? [blocker] : [],
    assessmentId: 'assessment-' + ATTEMPT, projectId: PROJECT, attemptId: ATTEMPT, candidateHeadSha: HEAD,
    reviewerModel: 'example-provider/reviewer-1', implementerModel: 'example-provider/implementer-1',
    readOnlyVerified: true, evidenceRef: 'evidence://example/review', policyRevision: 'policy-1', ...extra,
  } as unknown as ReviewReceiptRecord;
}

/** The same receipt as the combined review of the chain at HEAD. */
function storedForChain(id: string, result: 'pass' | 'fail', completedAtIso: unknown): ReviewReceiptRecord {
  return stored(id, result, completedAtIso, {
    attemptId: CHAIN_ATTEMPT,
    subject: {
      kind: 'chain', projectId: PROJECT, attemptId: null, chainName: CHAIN, integrationHeadSha: HEAD,
      briefPackageDigest: null, baseCommit: null,
    },
  });
}

/** The same receipt as the brief-verify review of the brief at HEAD. */
function storedForBrief(id: string, result: 'pass' | 'fail', completedAtIso: unknown): ReviewReceiptRecord {
  return stored(id, result, completedAtIso, {
    attemptId: BRIEF_ATTEMPT,
    kind: 'brief-verify',
    subject: {
      kind: 'brief', projectId: PROJECT, attemptId: null, chainName: null, integrationHeadSha: null,
      briefPackageDigest: BRIEF_DIGEST, baseCommit: HEAD,
    },
  });
}

function holding(attemptId: string, reviewReceipts: unknown, verificationReceipts: unknown = []): EvidenceAssessmentRecord {
  return {
    id: 'assessment-' + attemptId, projectId: PROJECT, attemptId, candidateHeadSha: HEAD, policyRevision: 'policy-1',
    implementerModel: 'example-provider/implementer-1', requiredChecks: [], state: 'pending', verificationReceipts,
    reviewReceipts, findingDispositions: [], acceptanceReceiptId: null, blockers: [], revision: 3, updatedAtIso: NOW,
  } as unknown as EvidenceAssessmentRecord;
}

const reviewAdapterOver = (assessment: EvidenceAssessmentRecord): ReviewRequestAdapter =>
  new ReviewRequestAdapter({ inspectAcceptanceEvidence: async () => ({ outcome: 'found', assessment }) });

const latestOfAttempt = (reviewReceipts: unknown) =>
  reviewAdapterOver(holding(ATTEMPT, reviewReceipts)).findLatestReceiptOfKind({
    attemptId: ATTEMPT, candidateHeadSha: HEAD, kind: 'pre-merge',
  });

const latestOfChain = (reviewReceipts: unknown) =>
  reviewAdapterOver(holding(CHAIN_ATTEMPT, reviewReceipts)).findLatestReceiptOfKind({
    attemptId: CHAIN_ATTEMPT, candidateHeadSha: HEAD, kind: 'pre-merge',
    subject: { kind: 'chain', projectId: PROJECT, chainName: CHAIN, integrationHeadSha: HEAD },
  });

const latestOfBrief = (reviewReceipts: unknown) =>
  reviewAdapterOver(holding(BRIEF_ATTEMPT, reviewReceipts)).findLatestReceiptOfKind({
    attemptId: BRIEF_ATTEMPT, candidateHeadSha: HEAD, kind: 'brief-verify',
    subject: { kind: 'brief', projectId: PROJECT, briefPackageDigest: BRIEF_DIGEST, baseCommit: HEAD },
  });

/** `[receiptId, verdict]` of a found answer, else the whole answer. */
function chosen(answer: unknown): unknown {
  const found = answer as { outcome?: unknown; receipt?: { receiptId?: unknown; verdict?: unknown } };
  return found.outcome === 'found' ? [found.receipt?.receiptId, found.receipt?.verdict] : answer;
}

/** Replace `completedAtIso` by a getter that counts its reads. */
function countingTimestampReads(receipts: readonly ReviewReceiptRecord[]): { reads: number } {
  const counter = { reads: 0 };
  for (const receipt of receipts) {
    Object.defineProperty(receipt, 'completedAtIso', {
      enumerable: true,
      get() {
        counter.reads += 1;
        return FORWARD_DATED;
      },
    });
  }
  return counter;
}

const ODD_TIMESTAMPS: readonly (readonly [string, unknown])[] = [
  ['an unparseable', 'not-a-time'],
  ['an empty', ''],
  ['a missing', undefined],
  ['a null', null],
  ['a numeric', 4102444800000],
  ['a far-future', '9999-12-31T23:59:59.999Z'],
  ['a far-past', '0001-01-01T00:00:00.000Z'],
  ['an out-of-range', '+275760-09-13T00:00:00.001Z'],
];

describe('ReviewRequestAdapter.findLatestReceiptOfKind: latest is the last recorded (attempt path)', () => {
  it('reads failed when a forward-dated pass is followed by a fail at the same head', async () => {
    const answer = await latestOfAttempt([stored('rr-stale-pass', 'pass', FORWARD_DATED), stored('rr-real-fail', 'fail', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-fail', 'failed']);
  });

  it('reads passed when a forward-dated fail is followed by a pass at the same head', async () => {
    const answer = await latestOfAttempt([stored('rr-stale-fail', 'fail', FORWARD_DATED), stored('rr-real-pass', 'pass', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-pass', 'passed']);
  });

  it('reads failed when a back-dated fail is recorded after a pass', async () => {
    const answer = await latestOfAttempt([stored('rr-pass', 'pass', NOW), stored('rr-late-fail', 'fail', BACK_DATED)]);

    expect(chosen(answer)).toEqual(['rr-late-fail', 'failed']);
  });

  it('reads passed when a back-dated pass is recorded after a fail', async () => {
    const answer = await latestOfAttempt([stored('rr-fail', 'fail', NOW), stored('rr-late-pass', 'pass', BACK_DATED)]);

    expect(chosen(answer)).toEqual(['rr-late-pass', 'passed']);
  });

  it('follows recording order when the completion times are equal, in both orders', async () => {
    const passThenFail = await latestOfAttempt([stored('rr-a', 'pass', NOW), stored('rr-b', 'fail', NOW)]);
    const failThenPass = await latestOfAttempt([stored('rr-a', 'fail', NOW), stored('rr-b', 'pass', NOW)]);

    expect([chosen(passThenFail), chosen(failThenPass)]).toEqual([['rr-b', 'failed'], ['rr-b', 'passed']]);
  });

  it('skips receipts of another kind recorded after the last one of the kind', async () => {
    const answer = await latestOfAttempt([
      stored('rr-pass', 'pass', NOW),
      stored('rr-fail', 'fail', HOUR_AGO),
      stored('rr-other-kind', 'pass', FORWARD_DATED, { kind: 'code-review' }),
    ]);

    expect(chosen(answer)).toEqual(['rr-fail', 'failed']);
  });

  it.each(ODD_TIMESTAMPS)('%s completion time on an earlier pass does not outlive a later fail', async (_label, value) => {
    const answer = await latestOfAttempt([stored('rr-odd-pass', 'pass', value), stored('rr-fail', 'fail', NOW)]);

    expect(chosen(answer)).toEqual(['rr-fail', 'failed']);
  });

  it.each(ODD_TIMESTAMPS)('%s completion time on the last receipt neither throws nor hides it', async (_label, value) => {
    const answer = await latestOfAttempt([stored('rr-pass', 'pass', NOW), stored('rr-odd-fail', 'fail', value)]);

    expect(chosen(answer)).toEqual(['rr-odd-fail', 'failed']);
  });

  it('never reads completedAtIso: a getter in its place is not run', async () => {
    const receipts = [stored('rr-pass', 'pass', NOW), stored('rr-fail', 'fail', NOW)];
    const counter = countingTimestampReads(receipts);

    expect(chosen(await latestOfAttempt(receipts))).toEqual(['rr-fail', 'failed']);
    expect(counter.reads).toBe(0);
  });

  it('answers receipt-mismatch when a receipt about another attempt is recorded last, though it is dated earlier', async () => {
    const answer = await latestOfAttempt([
      stored('rr-about-pass', 'pass', NOW),
      stored('rr-other-pass', 'pass', BACK_DATED, {
        subject: {
          kind: 'attempt', projectId: PROJECT, attemptId: 'att-OTHER', chainName: null, integrationHeadSha: null,
          briefPackageDigest: null, baseCommit: null,
        },
      }),
    ]);

    expect(answer).toEqual(MISMATCH);
  });

  it('finds a pass about the attempt recorded after a forward-dated fail about another attempt', async () => {
    const answer = await latestOfAttempt([
      stored('rr-other-fail', 'fail', FORWARD_DATED, {
        subject: {
          kind: 'attempt', projectId: PROJECT, attemptId: 'att-OTHER', chainName: null, integrationHeadSha: null,
          briefPackageDigest: null, baseCommit: null,
        },
      }),
      stored('rr-about-pass', 'pass', NOW),
    ]);

    expect(chosen(answer)).toEqual(['rr-about-pass', 'passed']);
  });

  it('reads unknown, never the earlier pass, when the last receipt is not verified read-only', async () => {
    const answer = await latestOfAttempt([
      stored('rr-pass', 'pass', FORWARD_DATED),
      stored('rr-unverified', 'pass', NOW, { readOnlyVerified: false }),
    ]);

    expect(chosen(answer)).toEqual(['rr-unverified', 'unknown']);
  });

  it('answers receipt-mismatch, never the earlier pass, when the findings of the last receipt are not a list', async () => {
    const answer = await latestOfAttempt([
      stored('rr-pass', 'pass', FORWARD_DATED),
      stored('rr-broken', 'pass', NOW, { findings: 'none' }),
    ]);

    expect(answer).toEqual(MISMATCH);
  });

  it('is never a found answer when the stored receipt list is not an array', async () => {
    const outcome = await latestOfAttempt('rr-pass').then(
      (answer) => answer.outcome,
      () => 'threw',
    );

    expect(outcome).not.toBe('found');
  });
});

describe('ReviewRequestAdapter.findLatestReceiptOfKind: latest is the last recorded (chain path)', () => {
  it('reads failed when a forward-dated pass is followed by a fail', async () => {
    const answer = await latestOfChain([storedForChain('rr-stale-pass', 'pass', FORWARD_DATED), storedForChain('rr-real-fail', 'fail', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-fail', 'failed']);
  });

  it('reads passed when a forward-dated fail is followed by a pass', async () => {
    const answer = await latestOfChain([storedForChain('rr-stale-fail', 'fail', FORWARD_DATED), storedForChain('rr-real-pass', 'pass', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-pass', 'passed']);
  });

  it('reads failed when a fail with an unparseable completion time is recorded after a pass', async () => {
    const answer = await latestOfChain([storedForChain('rr-pass', 'pass', NOW), storedForChain('rr-odd-fail', 'fail', 'not-a-time')]);

    expect(chosen(answer)).toEqual(['rr-odd-fail', 'failed']);
  });

  it('answers receipt-mismatch when an earlier receipt of the kind is not this chain\'s review, whatever is recorded last', async () => {
    const answer = await latestOfChain([stored('rr-attempt-pass', 'pass', BACK_DATED), storedForChain('rr-chain-pass', 'pass', NOW)]);

    expect(answer).toEqual(MISMATCH);
  });

  it('never reads completedAtIso: a getter in its place is not run', async () => {
    const receipts = [storedForChain('rr-pass', 'pass', NOW), storedForChain('rr-fail', 'fail', NOW)];
    const counter = countingTimestampReads(receipts);

    expect(chosen(await latestOfChain(receipts))).toEqual(['rr-fail', 'failed']);
    expect(counter.reads).toBe(0);
  });
});

describe('ReviewRequestAdapter.findLatestReceiptOfKind: latest is the last recorded (brief-verify path)', () => {
  it('reads failed when a forward-dated pass is followed by a fail', async () => {
    const answer = await latestOfBrief([storedForBrief('rr-stale-pass', 'pass', FORWARD_DATED), storedForBrief('rr-real-fail', 'fail', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-fail', 'failed']);
  });

  it('reads passed when a forward-dated fail is followed by a pass', async () => {
    const answer = await latestOfBrief([storedForBrief('rr-stale-fail', 'fail', FORWARD_DATED), storedForBrief('rr-real-pass', 'pass', NOW)]);

    expect(chosen(answer)).toEqual(['rr-real-pass', 'passed']);
  });

  it('reads failed when a fail with an unparseable completion time is recorded after a pass', async () => {
    const answer = await latestOfBrief([storedForBrief('rr-pass', 'pass', NOW), storedForBrief('rr-odd-fail', 'fail', 'not-a-time')]);

    expect(chosen(answer)).toEqual(['rr-odd-fail', 'failed']);
  });

  it('never reads completedAtIso: a getter in its place is not run', async () => {
    const receipts = [storedForBrief('rr-pass', 'pass', NOW), storedForBrief('rr-fail', 'fail', NOW)];
    const counter = countingTimestampReads(receipts);

    expect(chosen(await latestOfBrief(receipts))).toEqual(['rr-fail', 'failed']);
    expect(counter.reads).toBe(0);
  });
});

async function listed(reviewReceipts: readonly ReviewReceiptRecord[], verificationReceipts: unknown = []) {
  const assessment = holding(ATTEMPT, reviewReceipts, verificationReceipts);
  const adapter = new AcceptanceReceiptReadAdapter({
    inspector: { inspectAcceptanceEvidence: async () => ({ outcome: 'found', assessment }) },
  });
  const read = await adapter.readReceiptsForHead(ATTEMPT, HEAD);
  if (read.outcome !== 'found') {
    throw new Error('expected a found read, got ' + read.outcome);
  }
  return read;
}

describe('AcceptanceReceiptReadAdapter.readReceiptsForHead: the stored order is the listed order', () => {
  it('lists review receipts in stored order when their completion times run backwards or do not parse', async () => {
    const read = await listed([
      stored('rr-1', 'pass', FORWARD_DATED),
      stored('rr-2', 'fail', NOW),
      stored('rr-3', 'pass', 'not-a-time'),
      stored('rr-4', 'fail', BACK_DATED),
    ]);

    expect(read.review.map((review) => [review.result, review.completedAtIso])).toEqual([
      ['pass', FORWARD_DATED], ['fail', NOW], ['pass', 'not-a-time'], ['fail', BACK_DATED],
    ]);
  });

  it('lists verification receipts in stored order when their completion times run backwards', async () => {
    const verification = (id: string, exitCode: number, completedAtIso: string): VerificationReceiptRecord =>
      ({ id, result: exitCode === 0 ? 'pass' : 'fail', exitCode, completedAtIso }) as unknown as VerificationReceiptRecord;
    const read = await listed([], [verification('vr-1', 0, FORWARD_DATED), verification('vr-2', 1, NOW), verification('vr-3', 0, BACK_DATED)]);

    expect(read.verification.map((receipt) => [receipt.exitCode, receipt.completedAtIso])).toEqual([
      [0, FORWARD_DATED], [1, NOW], [0, BACK_DATED],
    ]);
  });
});
