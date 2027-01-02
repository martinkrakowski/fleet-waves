/**
 * U6: the premerge receipt-carry facts of one advance. When the PR head moved
 * off the reviewed lane head while the Tier 2 hold waits in `merging`, read
 * the journalled carry for that head, or gather the git evidence through the
 * `ReceiptCarryEvidencePort`, the lane's collected changed paths and the CI
 * state of the PR head, and let the pure `qualifyBaseMergeCarry` decide. The
 * use case only gathers; it never decides, and every failed read leaves "no
 * carry, not refused" so the hold keeps waiting.
 */
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { resolveLaneRunBaseBranch } from '../../../domain/base-branch.js';
import { laneRunRecordedPremergeCarry } from '../../../domain/lane-run-step-facts.js';
import {
  premergeCarryMatches,
  qualifyBaseMergeCarry,
  receiptCarryRefusalIsTransient,
  type PremergeCarry,
} from '../../../domain/receipt-carry.js';
import { signOffPassesOldQualityFindings } from '../../../domain/old-quality-findings.js';
import { snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { CiFailureDetailsPort, ReadHeadCiFailureDetailsRequest } from '../../ports/out/CiFailureDetailsPort.out-port.js';
import type { AdvanceStepContext } from './step-context.js';
import { conductedRunnerOf } from './conducted-host.js';

/** The carry read: the verified carry, and whether the head move was definitively refused. */
export interface PremergeCarryRead {
  readonly carry: PremergeCarry | null;
  readonly refused: boolean;
  /** The new head would carry, but what is red in its CI could not be read; absent otherwise. */
  readonly qualityUnreadable?: true;
}

export const NO_PREMERGE_CARRY: PremergeCarryRead = Object.freeze({ carry: null, refused: false });

const HEX_40_PATTERN = /^[0-9a-f]{40}$/;

/** The evidence budget of one advance, in milliseconds. */
const EVIDENCE_BUDGET_MS = 60_000;

export async function premergeCarryFactsOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  state: LaneRunStateValue,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord | null,
  _attemptRecords: readonly (AttemptRecord | null)[],
  acceptance: {
    readonly preMerge: 'none' | 'passed' | 'failed' | 'unknown';
    readonly pr: { readonly state: string; readonly head12: string; readonly headSha?: string; readonly baseRef?: string } | null;
  },
  halted: boolean,
  nowIso: string,
): Promise<PremergeCarryRead> {
  try {
    if (record.tier !== 2 || state !== 'merging' || halted || acceptance.preMerge !== 'passed') {
      return NO_PREMERGE_CARRY;
    }
    const laneHead = latest?.artifacts?.headCommit;
    const pr = acceptance.pr;
    if (
      latest === null || pr === null || pr.state !== 'open' ||
      typeof laneHead !== 'string' || !HEX_40_PATTERN.test(laneHead) ||
      typeof pr.headSha !== 'string' || !HEX_40_PATTERN.test(pr.headSha) || pr.headSha === laneHead
    ) {
      return NO_PREMERGE_CARRY;
    }
    // Checked before a journalled carry is replayed too, so a PR retargeted after the
    // carry was recorded never reuses it. The evidence is computed against the run's own base branch: a PR whose
    // forge base is anything else (or unknown) is a definitive no, never a carry.
    if (pr.baseRef !== resolveLaneRunBaseBranch(record)) {
      return { carry: null, refused: true };
    }

    // Idempotent per (run, carried head): a journalled carry is the fact; no git is read again.
    const recorded = laneRunRecordedPremergeCarry(entries, record.runId, pr.head12);
    if (premergeCarryMatches(recorded, laneHead, pr.headSha) && recorded.attemptId === latest.id) {
      return { carry: recorded, refused: false };
    }
    const port = ctx.deps.receiptCarryEvidence;
    const digest = ctx.deps.repositoryDigest;
    if (port?.readCarryEvidence === undefined || digest === undefined) {
      return NO_PREMERGE_CARRY;
    }
    const evidence = snapshotPlainDataRecord(
      await port.readCarryEvidence({
        repositoryDigest: digest,
        reviewedHeadSha: laneHead,
        newHeadSha: pr.headSha,
        baseBranch: resolveLaneRunBaseBranch(record),
        deadlineIso: new Date(Date.parse(nowIso) + EVIDENCE_BUDGET_MS).toISOString(),
      }),
    );
    if (evidence === null || evidence.ok !== true) {
      return NO_PREMERGE_CARRY;
    }
    const lanePaths = await laneChangedPathsOf(ctx, latest, laneHead);
    const ci = await ciOf(ctx, pr.headSha, record.prNumber);
    const result = qualifyBaseMergeCarry({
      attemptId: latest.id,
      reviewedHeadSha: laneHead,
      newHeadSha: pr.headSha,
      newHeadParents: evidence.newHeadParents,
      secondParentOnBase: evidence.secondParentOnBase,
      mainRangeBaseSha: evidence.mainRangeBaseSha,
      automaticMergeTreeSha: evidence.automaticMergeTreeSha,
      newHeadTreeSha: evidence.newHeadTreeSha,
      prChangedPaths: evidence.prChangedPaths,
      laneChangedPaths: lanePaths,
      ci: ci === 'quality-unreadable' ? 'unknown' : ci,
      decidedAtIso: nowIso,
    });
    if (result.carry) {
      return { carry: result.premergeCarry, refused: false };
    }
    return {
      carry: null,
      refused: !receiptCarryRefusalIsTransient(result.reason),
      ...(ci === 'quality-unreadable' && result.reason === 'ci-not-ready' ? { qualityUnreadable: true as const } : {}),
    };
  } catch {
    return NO_PREMERGE_CARRY;
  }
}

type CarryCi = 'passed' | 'failed' | 'pending' | 'unknown' | 'quality-unreadable';

async function ciOf(ctx: AdvanceStepContext, headSha: string, prNumber: number | null): Promise<CarryCi> {
  let state: Exclude<CarryCi, 'quality-unreadable'>;
  try {
    const read = await ctx.deps.ciState?.readHeadCiState({ headSha });
    state = read !== undefined && read.headSha === headSha ? read.state : 'unknown';
  } catch {
    return 'unknown';
  }
  return state === 'failed' ? await failedCiOf(ctx, headSha, prNumber) : state;
}

/**
 * What a failed CI read means for the carry. That read counts every red check, also while others still run, so the
 * failure details decide. A red check that is required, or is no quality check, is `failed` at once. A red quality
 * check that is not required is `pending` until every check ended; then the head passes only by the rule of the owner
 * attestation (`signOffPassesOldQualityFindings`) and is `failed` otherwise. An answer that cannot be read, or a check
 * of the CI rule that is not shown to have passed, is `quality-unreadable`, a wait with an end. Unwired: `failed`.
 */
async function failedCiOf(ctx: AdvanceStepContext, headSha: string, prNumber: number | null): Promise<CarryCi> {
  const port = ctx.deps.ciFailureDetails;
  if (port === undefined || prNumber === null) {
    return 'failed';
  }
  try {
    const attestation = await ctx.deps.readCiRule?.();
    const details = await port.readHeadCiFailureDetails({
      headSha,
      pullRequestNumber: prNumber,
      ...(attestation === undefined ? {} : { attestation }),
    });
    if (details.headSha !== headSha) {
      return 'quality-unreadable';
    }
    if (details.failureClass === 'other' || details.qualityCheckRequired === true) {
      return 'failed';
    }
    if (details.failureClass === 'pending') {
      return 'pending';
    }
    if (details.failureClass === 'unknown') {
      return await unclassifiedCiOf(port, headSha, attestation);
    }
    const setting = ctx.deps.attestAllowOldQualityFindings;
    if (signOffPassesOldQualityFindings(setting, details, headSha)) {
      return 'passed';
    }
    // The rule said no. Only an answer that is missing, not one that is against the carry, is worth another read.
    return setting !== true || details.qualityOnChangedLines === 'some' ? 'failed' : 'quality-unreadable';
  } catch {
    return 'quality-unreadable';
  }
}

/** An `unknown` class is an unreadable answer, or red checks beside one that is neither passed nor failed: this read tells. */
async function unclassifiedCiOf(
  port: CiFailureDetailsPort,
  headSha: string,
  attestation: ReadHeadCiFailureDetailsRequest['attestation'],
): Promise<CarryCi> {
  // With the rule the answer is only for the asked head, as in the first read.
  const red = await port.readHeadCiFailureDetails({ headSha, forFixRound: true, ...(attestation === undefined ? {} : { attestation }) });
  const readable = red.headSha === headSha && (red.issues.length > 0 || (red.failedChecks ?? []).length > 0);
  return readable ? 'failed' : 'quality-unreadable';
}

/**
 * The collected changed paths from the head's own attempt base to the collected
 * head (a fix attempt has a base of its own, not the first attempt's); null when
 * the base is missing, invalid or the paths cannot be read.
 */
async function laneChangedPathsOf(
  ctx: AdvanceStepContext,
  latest: AttemptRecord,
  laneHead: string,
): Promise<readonly string[] | null> {
  const laneBase = latest.baseCommit;
  const host = conductedRunnerOf(latest);
  if (!HEX_40_PATTERN.test(laneBase) || host === null) {
    return null;
  }
  try {
    return (await ctx.deps.artifactPort.readChangedPaths?.(latest.worktreePath, laneBase, laneHead, host)) ?? null;
  } catch {
    return null;
  }
}
