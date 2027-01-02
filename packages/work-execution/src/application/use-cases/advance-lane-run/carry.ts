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
import type { CiStatePort } from '../../ports/out/CiStatePort.out-port.js';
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
    const ci = await readCarryCi(ctx.deps, pr.headSha, record.prNumber);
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

/** The CI verdict for a carry read. */
export type CarryCi = 'passed' | 'failed' | 'pending' | 'unknown' | 'quality-unreadable';

/** Ports needed to read carry CI with the shared rule. */
export interface CarryQualityPorts {
  readonly ciFailureDetails?: Pick<CiFailureDetailsPort, 'readHeadCiFailureDetails'>;
  readonly readCiRule?: () => Promise<ReadHeadCiFailureDetailsRequest['attestation']> | ReadHeadCiFailureDetailsRequest['attestation'];
  readonly attestAllowOldQualityFindings?: unknown;
}

/**
 * Reads the CI state and failure details for a carry decision, applying the shared
 * `signOffPassesOldQualityFindings` rule. Keeps every catch the original logic had.
 * @param ports - The ports needed for the read. `ciState` is optional; when absent the
 *   state is treated as `unknown`. `ciFailureDetails`, `readCiRule`, and
 *   `attestAllowOldQualityFindings` come from `CarryQualityPorts`.
 * @param headSha - The full 40-hex commit SHA to read CI for.
 * @param prNumber - The pull request number; when null the failure details are not read.
 * @returns The carry CI verdict.
 */
export async function readCarryCi(
  ports: CarryQualityPorts & { readonly ciState?: Pick<CiStatePort, 'readHeadCiState'> },
  headSha: string,
  prNumber: number | null,
): Promise<CarryCi> {
  let state: Exclude<CarryCi, 'quality-unreadable'>;
  try {
    const read = await ports.ciState?.readHeadCiState({ headSha });
    state = read !== undefined && read.headSha === headSha ? read.state : 'unknown';
  } catch {
    return 'unknown';
  }
  if (state !== 'failed') {
    return state;
  }
  const failurePort = ports.ciFailureDetails;
  if (failurePort === undefined || prNumber === null) {
    return 'failed';
  }
  try {
    const attestation = await ports.readCiRule?.();
    const details = await failurePort.readHeadCiFailureDetails({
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
      const red = await failurePort.readHeadCiFailureDetails({ headSha, forFixRound: true, ...(attestation === undefined ? {} : { attestation }) });
      const readable = red.headSha === headSha && (red.issues.length > 0 || (red.failedChecks ?? []).length > 0);
      return readable ? 'failed' : 'quality-unreadable';
    }
    const setting = ports.attestAllowOldQualityFindings;
    if (signOffPassesOldQualityFindings(setting, details, headSha)) {
      return 'passed';
    }
    // The rule said no. Only an answer that is missing, not one that is against the carry, is worth another read.
    return setting !== true || details.qualityOnChangedLines === 'some' ? 'failed' : 'quality-unreadable';
  } catch {
    return 'quality-unreadable';
  }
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
