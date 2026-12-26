/**
 * A gate that failed only in test files outside the owned paths. It gets one fix round, whose brief says the tests
 * may not be edited: the lane's own source may have broken them. When that round changes nothing, or the same files
 * still fail after it, the run parks `gate-unrelated` with a notice naming them.
 */

import { failingTestReportsOf } from '../../../domain/gate-failure-report.js';
import type { FailingTestReport } from '../../../domain/gate-failure-report.js';
import { isRenderableHandoverPath } from '../../../domain/lane-run-handover.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { ParkCause } from '../../../domain/park-causes.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import { hasUnreadableGateRow, nonPassingGatePredicatesOf } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { fixingFailureSourceOf } from './fixing-source.js';
import { performPark } from './step-context.js';
import type { AdvanceStepContext } from './step-context.js';

/** The park reasons an unchanged or still failing round would otherwise end with. */
export const OUTSIDE_OWNED_REPLACED_PARKS: readonly string[] = ['fix-no-progress', 'blocker-after-round-2'];

/** The sentence the handover renders over its unowned files, and what this round says instead. */
const UNOWNED_SENTENCE = 'These failing files are outside your owned paths. Do not edit them.';
const OUTSIDE_OWNED_SENTENCE =
  'These failing tests are outside your owned paths: you may not edit them. If your source broke them, fix the source. ' +
  'If the change you were asked for makes such a test itself out of date, change nothing for it and say so.';

/** The handover of a round whose failing tests are all unowned. */
export function outsideOwnedBriefText(briefText: string): string {
  return briefText.replace(UNOWNED_SENTENCE, OUTSIDE_OWNED_SENTENCE);
}

interface AttemptFailure {
  /** Whether any check of the attempt's latest gate run did not pass. */
  readonly failed: boolean;
  /** Whether the journal holds any gate row for the attempt at its head, passed or not. */
  readonly gated: boolean;
  /** The failing files when every such check is a command failing only in unowned test files, else null. */
  readonly files: readonly string[] | null;
  readonly tails: readonly string[];
}

/**
 * Whether a failing file is known to be repo-relative: under a workspace directory, or under the same top-level
 * directory as an owned path. A path read from output that named no workspace is neither, and counts as unknown.
 */
function isPlacedPath(file: string, owned: readonly string[]): boolean {
  const top = file.split('/')[0];
  return /^(?:apps|packages)\/[^/]+\//.test(file) || owned.some((path) => path.split('/')[0] === top);
}

async function failureOf(ctx: AdvanceStepContext, attempt: AttemptRecord, owned: readonly string[]): Promise<AttemptFailure> {
  const head = attempt.artifacts!.headCommit;
  const journal = await ctx.deps.executionJournal!.listJournalEntriesForAttempt(attempt.id);
  const predicates = nonPassingGatePredicatesOf(journal, attempt.id, head);
  const prefix = `${attempt.id}:accept:${head}:`;
  const gated = journal.some(
    (entry) => entry.action === 'accept' && entry.attemptId === attempt.id && entry.id.startsWith(prefix),
  );
  // A row that cannot be read may be a failure of any kind, so the files are then unknown.
  const onlyOutside = !hasUnreadableGateRow(journal, attempt.id, head) && predicates.length > 0 && predicates.every(
    (predicate) =>
      predicate.kind === 'command' &&
      predicate.verdict === 'fail' &&
      predicate.failingFilesTruncated !== true &&
      predicate.failingFiles !== undefined &&
      predicate.failingFiles.every(
        (file) => isRenderableHandoverPath(file) && isPlacedPath(file, owned) && !isOwnedPath(file, owned),
      ),
  );
  const tails: string[] = [];
  for (const predicate of onlyOutside ? predicates : []) {
    try {
      const tail = typeof predicate.outputEvidenceRef === 'string'
        ? await ctx.deps.evidenceArchive?.readArchivedEvidence(predicate.outputEvidenceRef)
        : null;
      if (typeof tail === 'string') tails.push(tail);
    } catch {
      // An unreadable archive leaves the files without names.
    }
  }
  return {
    failed: predicates.length > 0,
    gated,
    files: onlyOutside ? [...new Set(predicates.flatMap((predicate) => predicate.failingFiles ?? []))] : null,
    tails,
  };
}

export interface OutsideOwnedGate {
  /** The latest gate failure is only in unowned test files. */
  readonly onlyOutside: boolean;
  /** Set when a fix round already had such a failure and ended without clearing it. */
  readonly spent: readonly FailingTestReport[] | null;
}

const NOT_OUTSIDE: OutsideOwnedGate = { onlyOutside: false, spent: null };

/**
 * Read from the stored gate results of the latest attempt and the one it fixed; nothing new is recorded. A round
 * that committed nothing and was not gated again counts as unchanged; one gated again that passed does not. A run
 * fixing a CI failure, and anything unreadable, take the normal path.
 */
export async function outsideOwnedGateOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord | null,
  attempts: readonly (AttemptRecord | null)[],
): Promise<OutsideOwnedGate> {
  try {
    if (latest === null || latest.artifacts === null) return NOT_OUTSIDE;
    const owned = (await ctx.deps.workOrderRepo?.findWorkOrderById(record.workOrderId))?.ownedPaths;
    if (owned === undefined || owned.length === 0) return NOT_OUTSIDE;
    const driver = fixingFailureSourceOf(await ctx.deps.runJournal.listForRun(record.runId), record.runId);
    // A CI failure is its own finding: an earlier gate's files say nothing about it.
    if (driver?.reasonCode === 'ci-failed') return NOT_OUTSIDE;
    const now = await failureOf(ctx, latest, owned);
    const previous = latest.kind === 'fix' ? attempts.find((attempt) => attempt?.id === latest.priorAttemptId) : undefined;
    if (previous === undefined || previous === null || previous.artifacts === null) {
      return { onlyOutside: now.files !== null, spent: null };
    }
    const before = await failureOf(ctx, previous, owned);
    if (before.files === null) return { onlyOutside: now.files !== null, spent: null };
    if (!now.gated && latest.artifacts.headCommit === previous.artifacts.headCommit) {
      // A later review failure at the same head is its own finding, not this round's.
      if (driver?.source !== 'gate') return NOT_OUTSIDE;
      return { onlyOutside: true, spent: failingTestReportsOf(before.files, before.tails) };
    }
    if (now.files === null) return NOT_OUTSIDE;
    const same = now.files.every((file) => before.files!.includes(file));
    return { onlyOutside: true, spent: same ? failingTestReportsOf(now.files, now.tails) : null };
  } catch {
    return NOT_OUTSIDE;
  }
}

/** Parks `gate-unrelated`; the park notice names the first file, its test and an excerpt. */
export async function parkFailingOutsideOwned(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  reports: readonly FailingTestReport[],
  parkedFrom: LaneRunStateValue,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult> {
  let slow = false;
  try {
    const source = fixingFailureSourceOf(await ctx.deps.runJournal.listForRun(record.runId), record.runId);
    slow = source?.reasonCode === 'acceptance-rejected';
  } catch {
    // The step named in the notice is then the gate's.
  }
  const [first, ...rest] = reports;
  const cause: ParkCause = {
    step: slow ? 'accept' : 'gate',
    reasonCode: slow ? 'acceptance-rejected' : 'gate-failed',
    detail: slow ? 'slow-gate' : null,
    resumeHelps: false,
    file: first!.file,
    ...(first!.test === null ? {} : { test: first!.test }),
    ...(first!.excerpt === null ? {} : { excerpt: first!.excerpt }),
    ...(rest.length === 0 ? {} : { more: rest.length }),
  };
  const notice = ctx.deps.parkNotice;
  const named = (parkRequest: LaneRunParkRequest): LaneRunParkRequest => ({ ...parkRequest, causes: [cause], causesState: 'listed' });
  const naming: AdvanceStepContext = notice === undefined ? ctx : {
    ...ctx,
    deps: {
      ...ctx.deps,
      parkNotice: {
        recordParkAttention: (parkRequest) => notice.recordParkAttention(named(parkRequest)),
        askParkQuestion: (parkRequest) => notice.askParkQuestion(named(parkRequest)),
        findParkQuestion: (parkRequest) => notice.findParkQuestion(parkRequest),
      },
    },
  };
  return performPark(naming, record, 'gate-unrelated', null, parkedFrom, request);
}
