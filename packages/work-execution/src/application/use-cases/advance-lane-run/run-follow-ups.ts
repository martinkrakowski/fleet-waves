/** The follow-ups of a whole run: the remarks its reviews kept for later, over all rounds and both review kinds. */

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import { head12Of, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { ReviewReceiptSummary, ReviewRequestFinding, ReviewRequestPort } from '../../ports/out/ReviewRequestPort.out-port.js';

export interface RunFollowUps {
  /** Each id once, the oldest review first. */
  readonly findings: readonly ReviewRequestFinding[];
  /** False when a review of the run could not be read or disagrees with the journal, so the findings may be wrong. */
  readonly complete: boolean;
}

export interface RunFollowUpsInput {
  /** Without the port no review can be read. */
  readonly reviewRequest: Pick<ReviewRequestPort, 'findReviewReceipt'> | undefined;
  /** The journal of the run, oldest entry first. */
  readonly entries: readonly LaneRunJournalEntryRecord[];
  /** The attempts of the run; null where a record is missing. */
  readonly attempts: readonly (AttemptRecord | null)[];
  readonly runId: string;
}

interface AskedReview {
  readonly key: string;
  readonly requestId: string;
  readonly head12: string;
}

/** The brief checks and code reviews the run asked for, each request once, in journal order. */
function askedReviewsOf({ entries, runId }: RunFollowUpsInput): AskedReview[] {
  const asked = new Map<string, AskedReview>();
  for (const { kind, key, mintedId, runId: entryRunId } of entries) {
    if (kind !== 'intent' || key === null || mintedId === null || entryRunId !== runId || asked.has(mintedId)) {
      continue;
    }
    const parsed = parseLaneRunKey(key);
    if (
      parsed?.kind === 'step' && parsed.runId === runId && parsed.head12 !== null &&
      (parsed.step === 'brief-check' || parsed.step === 'code-review')
    ) {
      asked.set(mintedId, { key, requestId: mintedId, head12: parsed.head12 });
    }
  }
  return [...asked.values()];
}

/** What the journal says about one asked review. */
interface JournalledAnswer {
  /** A result that only a stored receipt can give. */
  readonly hadReceipt: boolean;
  /** The review passed because its open remarks were recorded for later. */
  readonly keptSome: boolean;
  /** The review passed no verdict on an earlier remark; remarks may have been recorded before that. */
  readonly mayHaveKept: boolean;
}

function journalledAnswerOf(entries: readonly LaneRunJournalEntryRecord[], key: string): JournalledAnswer {
  const results = entries.filter((entry) => entry.kind === 'result' && entry.key === key);
  const keptSome = results.some(({ reasonCode, detail }) => reasonCode === 'review-passed' && detail === 'follow-up-findings');
  const mayHaveKept = results.some(({ detail }) => detail === 'prior-verdict-missing');
  const verdict = results.some(({ reasonCode }) => reasonCode === 'review-passed' || reasonCode === 'review-failed');
  return { hadReceipt: verdict || mayHaveKept, keptSome, mayHaveKept };
}

/**
 * The receipt of one asked review, read under every attempt that collected its head. `none`: the review left no
 * receipt. `unreadable`: a read failed, no attempt has the head, or a receipt that must exist was not found.
 */
async function receiptOf(input: RunFollowUpsInput, asked: AskedReview): Promise<ReviewReceiptSummary | 'none' | 'unreadable'> {
  let failed = input.reviewRequest === undefined;
  let owners = 0;
  for (const attempt of input.attempts) {
    const candidateHeadSha = attempt?.artifacts?.headCommit;
    if (attempt === null || candidateHeadSha === undefined || head12Of(candidateHeadSha) !== asked.head12) {
      continue;
    }
    owners += 1;
    const found = await input.reviewRequest?.findReviewReceipt({ attemptId: attempt.id, requestId: asked.requestId, candidateHeadSha });
    if (found?.outcome === 'found') {
      return found.receipt;
    }
    failed ||= found?.outcome !== 'not-found';
  }
  const missing = owners === 0 || input.attempts.includes(null) || journalledAnswerOf(input.entries, asked.key).hadReceipt;
  return failed || missing ? 'unreadable' : 'none';
}

const isBlocking = ({ severity }: ReviewRequestFinding): boolean => severity === 'blocker' || severity === 'major';

/**
 * Whether the receipt and the journal tell the same about follow-ups. A receipt names none both when it has none and
 * when the store could not read them, so the journal is the second source. Every named id must be backed by a
 * blocking finding of the same receipt: a name held only by a minor (or by no finding) is not a kept follow-up.
 */
function agreesWithJournal(receipt: ReviewReceiptSummary, { keptSome, mayHaveKept }: JournalledAnswer): boolean {
  const named = receipt.followUpFindingIds ?? [];
  const namesSome = named.length > 0;
  if (keptSome || namesSome) {
    const backed = (id: string): boolean =>
      receipt.findings.some((finding) => finding.findingId === id && isBlocking(finding));
    return namesSome && (keptSome || mayHaveKept) && named.every(backed);
  }
  // Without a verdict on an earlier remark, a blocking one that is not named was kept or could not be read.
  return !mayHaveKept || !receipt.findings.some(isBlocking);
}

/**
 * Whether the id is held as a blocking entry more than once, so that the store does not treat it as settled: twice in
 * its own receipt, in any other counted one of the same head, or in a later one that does not keep it for later too.
 */
function isRaisedAgain(receipts: readonly ReviewReceiptSummary[], index: number, findingId: string): boolean {
  const own = receipts[index]!;
  const holds = (finding: ReviewRequestFinding): boolean => finding.findingId === findingId && isBlocking(finding);
  return own.findings.filter(holds).length > 1 || receipts.some(
    (other, at) =>
      at !== index && other.receiptId !== own.receiptId && other.superseded !== true &&
      (other.candidateHeadSha === own.candidateHeadSha || (at > index && other.followUpFindingIds?.includes(findingId) !== true)) &&
      other.findings.some(holds),
  );
}

/** The follow-ups of these receipts, oldest first, each id once, blocking only and none that is open in another review. */
function followUpsOf(receipts: readonly ReviewReceiptSummary[]): ReviewRequestFinding[] {
  const findings = new Map<string, ReviewRequestFinding>();
  for (const [index, receipt] of receipts.entries()) {
    const kept = new Set(receipt.followUpFindingIds);
    for (const finding of receipt.findings) {
      const { findingId } = finding;
      if (isBlocking(finding) && kept.has(findingId) && !findings.has(findingId) && !isRaisedAgain(receipts, index, findingId)) {
        findings.set(findingId, finding);
      }
    }
  }
  return [...findings.values()];
}

/** Collects the follow-ups of the run. Never throws: whatever cannot be read, or is in doubt, makes it incomplete. */
export async function runFollowUpsOf(input: RunFollowUpsInput): Promise<RunFollowUps> {
  const receipts: ReviewReceiptSummary[] = [];
  let complete = true;
  try {
    for (const asked of askedReviewsOf(input)) {
      const receipt = await receiptOf(input, asked).catch(() => 'unreadable' as const);
      if (receipt === 'none') {
        continue;
      }
      if (receipt === 'unreadable') {
        complete = false;
        continue;
      }
      complete &&= agreesWithJournal(receipt, journalledAnswerOf(input.entries, asked.key));
      receipts.push(receipt);
    }
    return { findings: followUpsOf(receipts), complete };
  } catch {
    return { findings: [], complete: false };
  }
}
