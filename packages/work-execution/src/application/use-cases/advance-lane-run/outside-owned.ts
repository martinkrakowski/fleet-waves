/**
 * A gate that failed only in test files outside the owned paths. It gets one fix round, whose brief says the tests
 * may not be edited: the lane's own source may have broken them. When that round changes nothing, or the same files
 * still fail after it, the run parks `gate-unrelated` with a notice naming them.
 */

import { failingTestReportsOf } from '../../../domain/gate-failure-report.js';
import type { FailingTestReport } from '../../../domain/gate-failure-report.js';
import { isRenderableHandoverPath } from '../../../domain/lane-run-handover.js';
import { parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import type { ParkCause } from '../../../domain/park-causes.js';
import { isOwnedPath } from '../../../domain/park-class.js';
import { secondRunClaimEntryId, secondRunPassEntryId } from '../../../domain/execution-records.js';
import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';
import type { AdvanceLaneRunRequest, AdvanceLaneRunResult } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { LaneRunParkRequest } from '../../ports/out/LaneRunParkNoticePort.out-port.js';
import {
  hasUnreadableGateRow, nonPassingGatePredicatesOf, nonPassingSlowGatePredicatesOfRun, storedDetailOf,
} from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { fixingFailureSourceOf } from './fixing-source.js';
import { readVerifiedFrozenManifest } from './frozen-manifest.js';
import { askTheBase, waitIsOver } from './base-judgement.js';
import type { BaseJudgement } from './base-judgement.js';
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
 * Whether a failing file is known to be repo-relative: under a workspace directory, or a shell test, which only the
 * repository's own shell test runner names. Any other path, such as `src/x.test.ts`, may be relative to a package as
 * much as to the repository, so it counts as unknown.
 */
function isPlacedPath(file: string): boolean {
  return /^(?:apps|packages)\/[^/]+\//.test(file) || /^tests\/[^/]+\.test\.sh$/.test(file);
}

/** The failure of the attempt's latest gate run, or of its slow-gate run `slowRun` alone (0 is the first). */
async function failureOf(
  ctx: AdvanceStepContext,
  attempt: AttemptRecord,
  owned: readonly string[],
  slowRun?: number,
): Promise<AttemptFailure> {
  const head = attempt.artifacts!.headCommit;
  const journal = await ctx.deps.executionJournal!.listJournalEntriesForAttempt(attempt.id);
  const predicates = slowRun === undefined
    ? nonPassingGatePredicatesOf(journal, attempt.id, head)
    : nonPassingSlowGatePredicatesOfRun(journal, attempt.id, head, slowRun);
  const prefix = `${attempt.id}:accept:${head}:`;
  const gated = journal.some(
    (entry) => entry.action === 'accept' && entry.attemptId === attempt.id && entry.id.startsWith(prefix),
  );
  // A row that cannot be read may be a failure of any kind, so the files are then unknown.
  const onlyOutside = !hasUnreadableGateRow(journal, attempt.id, head, slowRun) && predicates.length > 0 && predicates.every(
    (predicate) =>
      predicate.kind === 'command' &&
      predicate.verdict === 'fail' &&
      predicate.failingFilesTruncated !== true &&
      predicate.failingFiles !== undefined &&
      predicate.failingFiles.length > 0 &&
      predicate.failingFiles.every(
        (file) => isRenderableHandoverPath(file) && isPlacedPath(file) && !isOwnedPath(file, owned),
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
  /** With `spent`: the attempt whose gate named the files, and every one of them (the reports may be fewer). */
  readonly failed?: { readonly attempt: AttemptRecord; readonly files: readonly string[] };
}

/** The accept detail of a head whose slow gate passed only when run again after an unchanged fix round. */
export const SECOND_RUN_PASS_DETAIL = 'passed-on-second-run';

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
      return { onlyOutside: true, spent: failingTestReportsOf(before.files, before.tails), failed: { attempt: previous, files: before.files } };
    }
    if (now.files === null) return NOT_OUTSIDE;
    const same = now.files.every((file) => before.files!.includes(file));
    return {
      onlyOutside: true,
      spent: same ? failingTestReportsOf(now.files, now.tails) : null,
      ...(same ? { failed: { attempt: latest, files: now.files } } : {}),
    };
  } catch {
    return NOT_OUTSIDE;
  }
}

/** The slow-gate run numbers (0 is the first) of the accept keys at the head that ended with `detail`, in order. */
function slowRunsAt(entries: readonly LaneRunJournalEntryRecord[], runId: string, head: string, detail: string): readonly number[] {
  const runs = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.key === null || entry.detail !== detail) continue;
    const parsed = parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'step' && parsed.step === 'accept' && parsed.head12 === head.slice(0, 12)) {
      runs.set(entry.key, parsed.retry ?? 0);
    }
  }
  return [...runs.values()].sort((a, b) => a - b);
}

interface SecondRunClaim {
  readonly attemptId: string;
  readonly failedFirst: readonly FailingTestReport[];
}

/** The durable record that the one re-run at this head was started, whichever attempt started it. Throws when unreadable. */
async function claimAt(ctx: AdvanceStepContext, record: LaneRunRecord, head: string): Promise<SecondRunClaim | null> {
  for (const attemptId of record.attemptIds) {
    const journal = await ctx.deps.executionJournal!.listJournalEntriesForAttempt(attemptId);
    const entry = journal.find((candidate) => candidate.id === secondRunClaimEntryId(attemptId, head));
    if (entry === undefined) continue;
    // A detail that does not decode throws below, which reads as unknown.
    const failedFirst = storedDetailOf(entry)?.failedFirst as readonly { file: string; test: string | null }[];
    return { attemptId, failedFirst: failedFirst.map(({ file, test }) => ({ file, test, excerpt: null })) };
  }
  return null;
}

/**
 * The tests that failed at the head of a fix round that changed nothing, when that head is owed one more slow-gate
 * run: every failing test known and none in an owned path, after one slow-gate failure, or after two (the first and
 * its immediate retry) that have no failing file in common. A file that failed twice is no chance failure, so it is
 * owed nothing. Throws when a fact it needs cannot be read.
 */
async function owedRerunOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord,
  head: string,
): Promise<readonly FailingTestReport[] | null> {
  const previous = await ctx.deps.attemptRepo.findAttemptById(latest.priorAttemptId!);
  if (previous === null || previous.artifacts === null) throw new Error('the prior attempt cannot be read');
  const failedRuns = slowRunsAt(entries, record.runId, head, 'slow-gate');
  if (previous.artifacts.headCommit !== head || failedRuns.length < 1 || failedRuns.length > 2) return null;
  const owned = (await ctx.deps.workOrderRepo?.findWorkOrderById(record.workOrderId))?.ownedPaths;
  if (owned === undefined || owned.length === 0) throw new Error('the owned paths cannot be read');
  if (failedRuns.length === 1) {
    const before = await failureOf(ctx, previous, owned);
    return before.files === null ? null : allReportsOf(before.files, before.tails);
  }
  const first = await failureOf(ctx, previous, owned, failedRuns[0]);
  const retry = await failureOf(ctx, previous, owned, failedRuns[1]);
  if (first.files === null || retry.files === null || first.files.some((file) => retry.files!.includes(file))) return null;
  // Read apart: a file has its test name and excerpt from the run it failed in.
  const firstReports = allReportsOf(first.files, first.tails);
  const retryReports = allReportsOf(retry.files, retry.tails);
  return firstReports === null || retryReports === null ? null : [...firstReports, ...retryReports];
}

/** One report per file, or null when the list is too long to report whole: the callers compare each with the lane's diff. */
function allReportsOf(files: readonly string[], tails: readonly string[]): readonly FailingTestReport[] | null {
  const reports = failingTestReportsOf(files, tails);
  return reports.length < files.length ? null : reports;
}

/** The head of an unchanged-or-not fix round that may be a second run, else null: an unknown head never is. */
function rerunHeadOf(ctx: AdvanceStepContext, latest: AttemptRecord | null): string | null {
  if (ctx.deps.gatePhases !== true || latest === null || latest.kind !== 'fix' || latest.priorAttemptId === null) return null;
  return latest.artifacts?.headCommit ?? null;
}

/**
 * The one more slow-gate run at the same head that is still to be started, for the gathering step: the tests that
 * failed first, else null. Null once it was started, and whenever anything cannot be read.
 */
export async function unownedSlowRerunOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
  latest: AttemptRecord | null,
): Promise<readonly FailingTestReport[] | null> {
  try {
    const head = rerunHeadOf(ctx, latest);
    if (head === null || (await claimAt(ctx, record, head)) !== null) return null;
    return await owedRerunOf(ctx, record, entries, latest!, head);
  } catch {
    return null;
  }
}

export type SlowRunKind =
  /** Not a re-run: the slow gate runs as usual. */
  | { readonly kind: 'usual' }
  /**
   * The one re-run, claimed: the same stored gate run is asked for however often this is repeated. `storedIn` names
   * the attempt whose re-run already passed: a later attempt at the head reads that stored result.
   */
  | { readonly kind: 'second'; readonly failedFirst: readonly FailingTestReport[]; readonly storedIn?: string }
  /** The head already had its two results: the slow gate is not run again. */
  | { readonly kind: 'spent' }
  | { readonly kind: 'unknown' };

/** The frozen acceptance spec and check names of an attempt. Throws when they cannot be read and verified. */
async function frozenChecksOf(ctx: AdvanceStepContext, attempt: AttemptRecord | null): Promise<string> {
  const manifest = attempt === null ? null : await readVerifiedFrozenManifest(attempt, ctx.deps.artifactPort, ctx.deps.computeDigest);
  if (manifest === null) throw new Error('the frozen checks cannot be read');
  return JSON.stringify([manifest.acceptanceSpec, manifest.acceptanceChecks]);
}

/**
 * What the accept may run at this head. A re-run is recorded here, before the slow gate is asked. The limit is on
 * results, not runs: at most two slow-gate results (passed or failed) per head, and a third only when the first two
 * failed in different unowned files. A run that stopped before its result was stored, or answered `unknown`, gave no
 * result, so running again then is right.
 */
export async function slowRunKindOf(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  recordedAtIso: string,
): Promise<SlowRunKind> {
  try {
    const head = rerunHeadOf(ctx, latest);
    if (head === null) return { kind: 'usual' };
    const entries = await ctx.deps.runJournal.listForRun(record.runId);
    if (slowRunsAt(entries, record.runId, head, 'slow-gate').length === 0) return { kind: 'usual' };
    const claim = await claimAt(ctx, record, head);
    if (claim !== null) {
      if (claim.attemptId === latest.id) return { kind: 'second', failedFirst: claim.failedFirst };
      if (slowRunsAt(entries, record.runId, head, SECOND_RUN_PASS_DETAIL).length === 0) return { kind: 'spent' };
      // The stored pass stands only for the same checks.
      const claimed = await ctx.deps.attemptRepo.findAttemptById(claim.attemptId);
      if ((await frozenChecksOf(ctx, claimed)) !== (await frozenChecksOf(ctx, latest))) return { kind: 'unknown' };
      return { kind: 'second', failedFirst: claim.failedFirst, storedIn: claim.attemptId };
    }
    const failedFirst = await owedRerunOf(ctx, record, entries, latest, head);
    if (failedFirst === null) {
      return slowRunsAt(entries, record.runId, head, 'slow-gate').length > 1 ? { kind: 'spent' } : { kind: 'usual' };
    }
    await ctx.deps.executionJournal!.appendJournalEntry!(
      secondRunEntry(record, latest, secondRunClaimEntryId(latest.id, head), { secondRun: 'started', failedFirst: namesOf(failedFirst) }, recordedAtIso),
    );
    return { kind: 'second', failedFirst };
  } catch {
    return { kind: 'unknown' };
  }
}

const namesOf = (reports: readonly FailingTestReport[]) => reports.map(({ file, test }) => ({ file, test }));

function secondRunEntry(
  record: LaneRunRecord,
  latest: AttemptRecord,
  id: string,
  detail: Record<string, unknown>,
  recordedAtIso: string,
): ActionJournalEntryRecord {
  return {
    id,
    attemptId: latest.id,
    workOrderId: record.workOrderId,
    action: 'accept',
    baseCommit: latest.baseCommit,
    recordedAtIso,
    status: 'completed',
    sessionId: null,
    detail: JSON.stringify(detail),
  };
}

/**
 * Keeps, beside the accept results, that this head passed only on the second run and which tests failed the first.
 * Best effort: the accept result's `passed-on-second-run` detail and the re-run's own record already say both.
 */
export async function recordSecondRunPass(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  latest: AttemptRecord,
  failedFirst: readonly FailingTestReport[],
  recordedAtIso: string,
): Promise<void> {
  try {
    const head = latest.artifacts!.headCommit;
    await ctx.deps.executionJournal?.appendJournalEntry?.(
      secondRunEntry(record, latest, secondRunPassEntryId(latest.id, head), { passedOnSecondRun: true, failedFirst: namesOf(failedFirst) }, recordedAtIso),
    );
  } catch {
    // See above.
  }
}

/**
 * What the base says about the files of a spent round. The wait for it is counted from the run's newest result: a
 * waiting pass writes none. Once the wait is over nothing is asked any more.
 */
async function judgeSpent(
  ctx: AdvanceStepContext, record: LaneRunRecord, failed: OutsideOwnedGate['failed'], nowIso: string,
): Promise<BaseJudgement> {
  const { failingTestsOnBase, isProxy, runJournal } = ctx.deps;
  // Without the comparison the file lists alone decide.
  if (failingTestsOnBase === undefined) {
    return 'unrelated';
  }
  // Wired but not safely judgeable: fail closed, never call it unrelated.
  if (isProxy === undefined) {
    return 'unknown';
  }
  if (failed === undefined || failed.attempt.artifacts === null) {
    return 'unknown';
  }
  try {
    const newest = (await runJournal.listForRun(record.runId)).filter((entry) => entry.kind === 'result').at(-1);
    if (waitIsOver(newest?.recordedAtIso ?? null, nowIso)) {
      return 'unknown';
    }
  } catch {
    return 'unknown';
  }
  return askTheBase({ failingTestsOnBase, isProxy }, {
    attemptId: failed.attempt.id, baseCommit: failed.attempt.baseCommit,
    headCommit: failed.attempt.artifacts.headCommit, failingFiles: failed.files,
  });
}

/**
 * Parks `gate-unrelated`; the park notice names the first file, its test and an excerpt. Where the base can be asked,
 * it parks only when the same tests fail there too, waits while that is not known yet, and else answers null: the
 * caller then goes on as for any other failure.
 */
export async function parkFailingOutsideOwned(
  ctx: AdvanceStepContext,
  record: LaneRunRecord,
  gate: OutsideOwnedGate,
  parkedFrom: LaneRunStateValue,
  request: AdvanceLaneRunRequest,
): Promise<AdvanceLaneRunResult | null> {
  const reports = gate.spent;
  if (reports === null) {
    return null;
  }
  const judgement = await judgeSpent(ctx, record, gate.failed, request.nowIso);
  if (judgement !== 'unrelated') {
    return judgement === 'pending' ? { outcome: 'waiting', reason: 'gate-pending' } : null;
  }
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
    ...(first === undefined ? {} : {
      file: first.file,
      ...(first.test === null ? {} : { test: first.test }),
      ...(first.excerpt === null ? {} : { excerpt: first.excerpt }),
      ...(rest.length === 0 ? {} : { more: rest.length }),
    }),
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
