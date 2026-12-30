/**
 * ResumeLaneRunUseCase: resumes a parked lane run as a record the driver
 * obeys (plan §3.8). The requester never writes the run: `requestResume`
 * validates against the plan's resume refusals and journals one intent under
 * the park's resume key with the revision the requester read. The driver
 * applies a recorded resume under its run lease through `applyPendingResume`:
 * conduct entry to the parked-from state first, then the record saved with no
 * park, then the result, so a crash between them is repaired by
 * AdvanceLaneRun's park-exit repair (K4-4a). A stop recorded after the
 * request still wins, and the CLI never takes a run lease.
 * R4a: for a run parked `ambiguous open-pr`, `applyPendingResume` re-reads
 * the PR by branch, adopts exactly one open PR whose head and base still match
 * (saving `prNumber` and journalling the spent key `reconciled` together), and
 * the decider's settled-open-pr rule then enters `watching-ci`; the park is
 * never cleared here and `open-pr` is never re-issued.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { isNonFinalLaneRunOutcome, laneRunJournalPendingIntent, laneRunJournalState, laneRunJournalStopFacts } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome, LaneRunJournalPendingIntent } from '../../domain/lane-run-journal.js';
import { LANE_RUN_KEY_VIAS, head12Of, laneRunResumeKey, parseLaneRunKey } from '../../domain/lane-run-keys.js';
import type { LaneRunKeyVia } from '../../domain/lane-run-keys.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { isCalendarDateTime, readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  LANE_RUN_INTENT_ABANDONED_REASON_CODE,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  laneRunSeatEscalated,
  OWN_LANE_NOT_REBUILT,
  planCollectManifestRetry,
  planGateFailedRetry,
} from '../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../domain/lane-run-step-facts.js';
import { canEnterLaneRunState, checkLaneRunResume, checkParkEscalation } from '../../domain/lane-run-transitions.js';
import type { ParkEscalationTransitionRefusal, RunStopMode } from '../../domain/lane-run-transitions.js';
import type { DirtyWorktreeFact, ParkEscalationMode, SEAT_ESCALATION_MODE } from '../../domain/park-escalation.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';
import {
  latestWorktreeReleasedFactOf,
  snapshotWorktreeJournal,
  worktreeRecreateStateOfItems,
} from '../../domain/park-release.js';
import type { WorktreeRecreateRefusalReason } from '../../domain/park-release.js';
import { call as boundedCall, recreateReleasedWorktree } from './resume-recreate-worktree.js';
import type { ResumeRecreateDependencies } from './resume-recreate-worktree.js';
import { matchLaneRunBaseBranch } from '../../domain/base-branch.js';
import type { AttemptRecord } from '../../domain/execution-records.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type {
  ApplyPendingResumeRequest,
  ApplyPendingResumeResult,
  RequestResumeRequest,
  RequestResumeResult,
  ResumeLaneRunPort,
} from '../ports/in/ResumeLaneRunPort.in-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunResumePathPort } from '../ports/out/LaneRunAdmissionPort.out-port.js';
import type { ForgeReadPort, PullRequestSnapshot } from '../ports/out/ForgeReadPort.out-port.js';

export interface ResumeLaneRunDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get' | 'save'>;
  readonly runJournal: LaneRunJournalPort;
  /** A fresh ULID per call (conduct and result entry ids). */
  readonly newUlid: () => string;
  /** R4a: the read-only forge read the settled open-pr park's resume re-checks. */
  readonly forgeRead?: ForgeReadPort;
  /** R4a: the attempt records the branch fallback and the lane head read from. */
  readonly attemptRepo?: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  /** CE1 (this change): the worktree read that decides a `fix-no-progress` park's escalation. */
  readonly worktreeInspect?: Pick<WorkspacePort, 'inspectWorktree'>;
  /**
   * BASE1b: refresh a `base-refresh-needed` park's branch from `origin/main` as
   * the resume's one write; absent → that resume is refused and the run stays
   * parked (wiring it into the `apps/cli` composition is BASE1c).
   */
  readonly workspaceRefresh?: Pick<WorkspacePort, 'refreshFromMain'>;
  /**
   * The trusted Proxy detector the collect retry planner reads the journal
   * through (production: `types.isProxy` from `node:util`, injected from the
   * composition root; the domain and this use case import no node builtin).
   * Absent → a resume of a transient collect refusal mints nothing and
   * replays as before.
   */
  readonly isProxy?: IsProxy;
  /**
   * GCPARK1b: recreates a released worktree before a parked resume conducts on it. Absent →
   * a resume of a released run proceeds unchanged, as before.
   */
  readonly worktreeRecreate?: ResumeRecreateDependencies;
  /**
   * C1: a parked run holds no owned path, so a resume re-checks the overlap and waits (the intent stays
   * pending, the run stays parked) while another active run owns a path. Absent → no re-check.
   */
  readonly resumePaths?: LaneRunResumePathPort;
}

interface ResumeFacts {
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly state: LaneRunStateValue;
  readonly stopMode: RunStopMode | null;
  readonly pendingIntent: LaneRunJournalPendingIntent | null;
}

function isPositiveSafeInteger(value: number | undefined): boolean {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1;
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const NOW_ISO_MAX_LENGTH = 64;
const HOLDER_ID_MAX_BYTES = 256;

function isBoundedNowIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= NOW_ISO_MAX_LENGTH && isZonedIsoDateTime(value) && isCalendarDateTime(value);
}

function isSecretShaped(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
}

/** Never throws and never echoes: a non-plain or throwing-getter request, or any invalid field, is null. */
/** `snapshotPlainDataRecord`, but a Proxy whose trap throws reads as not-a-record instead of throwing. */
function safeSnapshotPlainDataRecord(value: unknown): ReturnType<typeof snapshotPlainDataRecord> {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

function validateRequestResumeRequest(request: unknown): RequestResumeRequest | null {
  const snap = safeSnapshotPlainDataRecord(request);
  if (snap === null) {
    return null;
  }
  const { runId, via, expectedRevision, entryId, nowIso } = snap;
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  if (typeof via !== 'string' || !(LANE_RUN_KEY_VIAS as readonly string[]).includes(via)) {
    return null;
  }
  if (expectedRevision !== undefined && !(typeof expectedRevision === 'number' && isPositiveSafeInteger(expectedRevision))) {
    return null;
  }
  if (typeof entryId !== 'string' || !ULID_PATTERN.test(entryId)) {
    return null;
  }
  if (!isBoundedNowIso(nowIso)) {
    return null;
  }
  return {
    runId,
    via: via as LaneRunKeyVia,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    entryId,
    nowIso,
  };
}

/** Never throws and never echoes: the lease holder, fence, run id and time of an apply request, or null. */
function validateApplyPendingResumeRequest(request: unknown): ApplyPendingResumeRequest | null {
  const snap = safeSnapshotPlainDataRecord(request);
  if (snap === null) {
    return null;
  }
  const lease = safeSnapshotPlainDataRecord(snap.lease);
  if (lease === null) {
    return null;
  }
  const { runId, nowIso } = snap;
  const { holderId, fence } = lease;
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  if (
    typeof holderId !== 'string' ||
    holderId === '' ||
    Buffer.byteLength(holderId, 'utf8') > HOLDER_ID_MAX_BYTES ||
    isSecretShaped(holderId)
  ) {
    return null;
  }
  if (typeof fence !== 'number' || !isPositiveSafeInteger(fence)) {
    return null;
  }
  if (!isBoundedNowIso(nowIso)) {
    return null;
  }
  return {
    runId,
    lease: { holderId, fence },
    nowIso,
  };
}

/** The run's PR head branch (R4a): the recorded branchName, else the latest attempt's worktreePath last segment; null when neither yields a usable name. */
function branchNameOf(record: LaneRunRecord, latest: AttemptRecord): string | null {
  if (record.branchName !== undefined && record.branchName !== '') {
    return record.branchName;
  }
  const segments = latest.worktreePath.split('/');
  const last = segments[segments.length - 1];
  return last === undefined || last === '' ? null : last;
}

const LANE_HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Cost bound on the escalation's worktree read: a longer `uncommittedPaths`
 * list is refused, never counted (the count is the only fact this path uses).
 */
const PARK_ESCALATION_UNCOMMITTED_PATHS_MAX = 4096;

/**
 * The `checkParkEscalation` refusals that are already result reason codes; any
 * other escalation refusal (a stay reason, `malformed-input`) is journaled as
 * `fix-no-progress` with the precise reason in the result's detail.
 */
const RESUME_REFUSAL_REASON_CODES: ReadonlySet<string> = new Set([
  'run-stopped',
  'stale-revision',
  'not-parked',
  'stop-pending',
  'one-way-door',
  'fix-no-progress',
]);

function escalationRefusalCode(reason: ParkEscalationTransitionRefusal): { code: LaneRunResultReasonCode; detail: string | null } {
  if (RESUME_REFUSAL_REASON_CODES.has(reason)) {
    return { code: reason as LaneRunResultReasonCode, detail: null };
  }
  return { code: 'fix-no-progress', detail: reason };
}

/**
 * The once-per-run escalation marker: a conduct into `fixing` whose mode is
 * `commit-pending`. It is written on that conduct, before the unpark save, so
 * a crash after the conduct still leaves the marker in the journal.
 */
function escalationConductMarkerPresent(entries: readonly LaneRunJournalEntryRecord[]): boolean {
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.state === 'fixing' && entry.mode === 'commit-pending') {
      return true;
    }
  }
  return false;
}

/** GU2: the only park reasons a gate-failed park from gating carries (afterLaneRunFailure); every other reason takes the normal resume path. */
const GATE_RETRY_PARK_REASONS: ReadonlySet<string> = new Set(['blocker-after-round-2', 'gate-infrastructure', 'gate-unrelated']);

/**
 * R4a: whether the PR's full validated 40-hex head SHA equals the attempt's
 * collected head commit. Both sides are canonicalized (a non-40-hex value on
 * either side fails); the 12-hex prefix is only for keyed and decider facts.
 */
function sameLaneHeadSha(left: string | null | undefined, right: string | null | undefined): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    LANE_HEAD_SHA_PATTERN.test(left) &&
    LANE_HEAD_SHA_PATTERN.test(right) &&
    left === right
  );
}

export class ResumeLaneRunUseCase implements ResumeLaneRunPort {
  constructor(private readonly deps: ResumeLaneRunDependencies) {}

  /** C1: the same use case with the resume-time path re-check wired (the admission adapter is built after it). */
  withResumePaths(resumePaths: LaneRunResumePathPort): ResumeLaneRunUseCase {
    return new ResumeLaneRunUseCase({ ...this.deps, resumePaths });
  }

  /** The run's journal entries, projected state, strongest stop and last pending step intent: the facts both methods check against. */
  private async resumeFacts(record: LaneRunRecord): Promise<ResumeFacts> {
    const entries = await this.deps.runJournal.listForRun(record.runId);
    return {
      entries,
      state: laneRunJournalState(entries, record.runId),
      stopMode: laneRunJournalStopFacts(entries, record.runId).stopMode,
      pendingIntent: laneRunJournalPendingIntent(entries, record.runId),
    };
  }

  /**
   * CE1 (this change): the dirty-worktree fact of the run's latest attempt,
   * read through the optional `worktreeInspect` port. Fail closed: an
   * unwired port or attempt repo, an empty `attemptIds`, an unreadable
   * attempt, a missing or non-40-hex collected `headCommit`, a throwing or
   * malformed inspection (a non-plain record, a getter anywhere on the read
   * fields, a hole or an accessor in `uncommittedPaths`, a non-40-hex
   * `checkedOutCommit`, an over-bound path list) all read null, so the
   * caller keeps the plain `fix-no-progress` refusal. Cost: the read is one
   * port call; validation is O(1) on the record fields plus the
   * `readBoundedDenseArray` O(cap) walk with
   * `PARK_ESCALATION_UNCOMMITTED_PATHS_MAX`, so no unbounded hostile input
   * is ever iterated and no getter ever runs.
   */
  private async dirtyWorktreeFactOf(record: LaneRunRecord, when: 'request' | 'apply'): Promise<DirtyWorktreeFact | null> {
    const inspect = this.deps.worktreeInspect;
    const attemptRepo = this.deps.attemptRepo;
    if (inspect?.inspectWorktree === undefined || attemptRepo?.findAttemptById === undefined) {
      return null;
    }
    const attemptId = record.attemptIds[record.attemptIds.length - 1];
    if (typeof attemptId !== 'string' || attemptId === '') {
      return null;
    }
    let attempt: AttemptRecord | null = null;
    try {
      attempt = await attemptRepo.findAttemptById(attemptId);
    } catch {
      return null;
    }
    if (attempt === null) {
      return null;
    }
    // The attempt is read through own data descriptors too: a getter on any field
    // it exposes (or a throwing Proxy trap) reads as an unreadable attempt.
    const attemptFields = safeSnapshotPlainDataRecord(attempt);
    const artifacts = safeSnapshotPlainDataRecord(attemptFields?.artifacts);
    const headCommit = artifacts?.headCommit;
    if (attemptFields === null || typeof headCommit !== 'string' || !LANE_HEAD_SHA_PATTERN.test(headCommit)) {
      return null;
    }
    const { worktreePath, baseCommit, runner } = attemptFields;
    if (typeof worktreePath !== 'string' || typeof baseCommit !== 'string') {
      return null;
    }
    // GCPARK1d: a worktree that was released (removed, its tracked edits saved as a patch) cannot be
    // inspected on disk. Its dirty fact comes from the release fact, with zero workspace calls.
    const released = await this.releasedDirtyFactOf(record, attemptId, worktreePath, headCommit, when);
    if (released !== undefined) {
      return released;
    }
    let inspection: unknown;
    try {
      inspection = await inspect.inspectWorktree({
        worktreePath,
        baseCommit,
        expectedArtifactPaths: [],
        recordedHost: (runner ?? null) as AttemptRecord['runner'] ?? null,
      });
    } catch {
      return null;
    }
    // Own data descriptors only: a snapshot refuses any accessor, so no
    // getter on the inspection ever runs. A Proxy whose trap throws reads as
    // malformed too: the validation never lets an exception out of the use case.
    try {
      const snapshot = snapshotPlainDataRecord(inspection);
      if (snapshot === null) {
        return null;
      }
      const checkedOutCommit = snapshot.checkedOutCommit;
      if (typeof checkedOutCommit !== 'string' || !LANE_HEAD_SHA_PATTERN.test(checkedOutCommit)) {
        return null;
      }
      const paths = readBoundedDenseArray(snapshot.uncommittedPaths, PARK_ESCALATION_UNCOMMITTED_PATHS_MAX);
      if (paths === null) {
        return null;
      }
      for (const path of paths.array) {
        if (typeof path !== 'string') {
          return null;
        }
      }
      // CE2: the head fact is a strict inequality of the two 40-hex values
      // (both validated above). It proves the head differs, not that it
      // advanced (SPLIT_NEXT: the recollect must verify ancestry).
      return { trackedFilesChanged: paths.length, headAdvanced: checkedOutCommit !== headCommit };
    } catch {
      return null;
    }
  }

  /**
   * GCPARK1d: the dirty fact of a run whose worktree was released. `undefined` when the run has no
   * release fact (or the recreate dependencies are not wired), so the live worktree is inspected as
   * before; `null` (the plain refusal, no workspace call) when a fact exists but cannot stand for the
   * record: a recreate already begun, a fact of another run, attempt or worktree path, an unreadable
   * journal, or a clean release (no saved patch, nothing to escalate); at request time a completed recreate
   * is a plain refusal too, while at apply time (after this resume's own recreate step) it is `undefined`,
   * so the live tree decides; otherwise a dirty
   * fact whose `headAdvanced` compares the released head with the attempt's recorded head.
   * Apply time still decides from the recreated tree.
   */
  private async releasedDirtyFactOf(
    record: LaneRunRecord,
    attemptId: string,
    worktreePath: string,
    headCommit: string,
    when: 'request' | 'apply',
  ): Promise<DirtyWorktreeFact | null | undefined> {
    const deps = this.deps.worktreeRecreate;
    if (deps === undefined) {
      return undefined;
    }
    const limit = deps.storeCallTimeoutMs ?? 15_000;
    const journal: unknown[] = [];
    for (const id of record.attemptIds) {
      const listed = await boundedCall(limit, () => deps.executionJournal.listJournalEntriesForAttempt(id));
      if (!listed.ok) {
        return null;
      }
      const items = snapshotWorktreeJournal(listed.value, deps.isProxy);
      if (items === null) {
        return null;
      }
      journal.push(...items);
    }
    const latest = latestWorktreeReleasedFactOf(journal, record.runId);
    if (latest.kind === 'none') {
      return undefined;
    }
    if (latest.kind === 'refused') {
      return null;
    }
    const fact = latest.fact;
    const recreateState = worktreeRecreateStateOfItems(journal, fact);
    if (recreateState === 'completed' && when === 'apply') {
      // Already recreated by this resume's own recreate step: the tree is on disk again, so the live tree decides.
      return undefined;
    }
    if (
      recreateState !== 'none' ||
      fact.runId !== record.runId ||
      fact.attemptId !== attemptId ||
      fact.worktreePath !== worktreePath ||
      fact.patchPath === null
    ) {
      return null;
    }
    return { trackedFilesChanged: 1, headAdvanced: fact.headSha !== headCommit };
  }

  /**
   * CE1 (this change): the escalation decision for a `fix-no-progress` park.
   * Null when the worktree facts are unreadable or unwired; otherwise the
   * transition check `checkParkEscalation` gives, with the run's own journal
   * history and revision.
   */
  private async escalationCheck(
    record: LaneRunRecord,
    facts: ResumeFacts,
    expectedRevision: number,
    when: 'request' | 'apply',
  ): Promise<ReturnType<typeof checkParkEscalation> | null> {
    const dirtyWorktree = await this.dirtyWorktreeFactOf(record, when);
    if (dirtyWorktree === null) {
      return null;
    }
    return checkParkEscalation({
      record,
      state: facts.state,
      stopMode: facts.stopMode,
      expectedRevision,
      history: facts.entries,
      dirtyWorktree,
    });
  }

  /**
   * GCPARK1b: recreate the run's released worktree before a resume is conducted. The refusal reason
   * when the recreate refuses, else null. A refusal journals nothing: the intent stays pending.
   */
  private async recreateForResume(record: LaneRunRecord, nowIso: string): Promise<WorktreeRecreateRefusalReason | null> {
    const deps = this.deps.worktreeRecreate;
    if (deps === undefined) {
      return null;
    }
    const result = await recreateReleasedWorktree(
      deps,
      { runId: record.runId, workOrderId: record.workOrderId, attemptIds: record.attemptIds, resume: { branchName: record.branchName } },
      nowIso,
    );
    return result.kind === 'refused' ? result.reason : null;
  }

  /** The resume intent entry: every field null except the resume's own. */
  private resumeIntentEntry(
    snapshot: RequestResumeRequest,
    key: string,
    expectedRevision: number,
  ): LaneRunJournalEntryRecord {
    return {
      ...laneRunIntentEntry(snapshot.entryId, snapshot.runId, key, null, snapshot.nowIso),
      expectedRevision,
    };
  }

  /** The pending resume intents of the run's current park, earliest first; [] when none. */
  private async pendingResumeIntents(
    record: LaneRunRecord,
  ): Promise<readonly LaneRunJournalEntryRecord[]> {
    const keys: string[] = [];
    for (const via of LANE_RUN_KEY_VIAS) {
      const built = laneRunResumeKey(record.runId, record.parkCount, via);
      if (!built.ok) {
        return [];
      }
      keys.push(built.key);
    }
    const entriesByKey = await Promise.all(
      keys.map((key) => this.deps.runJournal.listForKey(key)),
    );
    const all = entriesByKey.flat();
    const finalKeys = new Set<string>();
    for (const entry of all) {
      if (entry.kind === 'result' && entry.outcome !== 'ambiguous' && entry.key !== null) {
        finalKeys.add(entry.key);
      }
    }
    return all
      .filter((entry) => entry.kind === 'intent' && entry.key !== null && !finalKeys.has(entry.key))
      .sort(
        (left, right) =>
          left.recordedAtIso.localeCompare(right.recordedAtIso) ||
          left.entryId.localeCompare(right.entryId),
      );
  }

  private async appendResult(
    runId: string,
    key: string,
    outcome: LaneRunJournalOutcome,
    reasonCode: LaneRunResultReasonCode,
    nowIso: string,
    detail: string | null = null,
  ): Promise<boolean> {
    const appended = await this.deps.runJournal.append(
      laneRunResultEntry(this.deps.newUlid(), runId, key, outcome, reasonCode, nowIso, detail),
    );
    return appended.outcome === 'appended';
  }

  /**
   * F171: close an ambiguous pending step intent as `overtaken`
   * `intent-abandoned-by-operator` before the resume applies, so the resumed run
   * never carries it. A reconcile intent is left to its own rule; a key that
   * already has a final result is never written twice. False only when the
   * journal refuses the closing result.
   */
  private async abandonAmbiguousPendingIntent(
    runId: string,
    pendingIntent: LaneRunJournalPendingIntent | null,
    nowIso: string,
  ): Promise<boolean> {
    if (pendingIntent === null || pendingIntent.reconciliation !== 'ambiguous' || pendingIntent.step === 'reconcile') {
      return true;
    }
    const keyEntries = await this.deps.runJournal.listForKey(pendingIntent.key);
    // CB49: a push whose reconcile left it `uncertain` (observed not done or unobservable) is abandoned too,
    // so the one proof-gated retry key can follow; a done, succeeded or refused result still blocks it.
    const blocks = (outcome: unknown): boolean =>
      pendingIntent.step === 'push' ? !isNonFinalLaneRunOutcome(outcome) : outcome !== 'ambiguous';
    if (keyEntries.some((entry) => entry.kind === 'result' && blocks(entry.outcome))) {
      return true;
    }
    return this.appendResult(runId, pendingIntent.key, 'overtaken', LANE_RUN_INTENT_ABANDONED_REASON_CODE, nowIso);
  }

  /**
   * RV4: settle every `brief-check`/`code-review` intent of this run that has
   * no final result as `reconciled` / `review-superseded`, so the next advance
   * sees verdict `none` and performReview opens the next free key. Never
   * throws; an append failure is ignored (the journal guard still protects).
   */
  private async supersedePendingReviewIntents(record: LaneRunRecord, nowIso: string): Promise<void> {
    const entries = await this.deps.runJournal.listForRun(record.runId);
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== 'intent' || entry.runId !== record.runId || entry.key === null) {
        continue;
      }
      const parsed = parseLaneRunKey(entry.key);
      if (parsed === null || parsed.kind !== 'step') {
        continue;
      }
      if (parsed.step !== 'brief-check' && parsed.step !== 'code-review' && parsed.step !== 'pre-merge') {
        continue;
      }
      if (seen.has(entry.key)) {
        continue;
      }
      seen.add(entry.key);
      const keyEntries = await this.deps.runJournal.listForKey(entry.key);
      const hasFinal = keyEntries.some(
        (candidate) => candidate.kind === 'result' && candidate.outcome !== 'ambiguous',
      );
      if (!hasFinal) {
        await this.appendResult(record.runId, entry.key, 'reconciled', 'review-superseded', nowIso);
      }
    }
  }

  async requestResume(request: RequestResumeRequest): Promise<RequestResumeResult> {
    const snapshot = validateRequestResumeRequest(request);
    if (snapshot === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const { runId, expectedRevision } = snapshot;

    const record = await this.deps.runRepo.get(runId);
    if (record === null) {
      return { outcome: 'not-found', runId };
    }

    const facts = await this.resumeFacts(record);
    const expected = expectedRevision ?? record.revision;
    const check = checkLaneRunResume({
      record,
      state: facts.state,
      stopMode: facts.stopMode,
      expectedRevision: expected,
      seatEscalated: laneRunSeatEscalated(facts.entries, record.runId),
    });
    if (!check.ok) {
      // CE1 (this change): a `fix-no-progress` park escalates instead of
      // refusing, when the worktree holds uncommitted tracked work and the
      // run has not escalated before. `checkParkEscalation` re-walks the
      // resume check order first, so a stop, a stale revision or a one-way
      // door is never bypassed by the escalation.
      if (check.reason === 'fix-no-progress') {
        const esc = await this.escalationCheck(record, facts, expected, 'request');
        if (esc === null) {
          return { outcome: 'refused', reason: 'fix-no-progress' };
        }
        if (!esc.ok) {
          return { outcome: 'refused', reason: esc.reason };
        }
        return this.recordResumeIntent(snapshot, record, expected, esc.to);
      }
      return { outcome: 'refused', reason: check.reason };
    }

    // GU2: a run parked from `gating` whose gate already failed past the retry
    // cap stays parked: the resume is refused before any intent is appended.
    if (record.parked !== null && record.parked.parkedFrom === 'gating' && GATE_RETRY_PARK_REASONS.has(record.parked.reason)) {
      const plan = planGateFailedRetry(facts.entries, record.runId, record.round);
      if (plan.kind === 'cap-reached') {
        return { outcome: 'refused', reason: 'gate-retry-cap-reached' };
      }
    }

    return this.recordResumeIntent(snapshot, record, expected, check.to);
  }

  /** CE1 (this change): build the resume key and append the intent, mapping the journal's outcomes to the request result. */
  private async recordResumeIntent(
    snapshot: RequestResumeRequest,
    record: LaneRunRecord,
    expected: number,
    to: LaneRunStateValue,
  ): Promise<RequestResumeResult> {
    const runId = snapshot.runId;
    const built = laneRunResumeKey(runId, record.parkCount, snapshot.via);
    if (!built.ok) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const key = built.key;
    const appended = await this.deps.runJournal.append(this.resumeIntentEntry(snapshot, key, expected));
    if (appended.outcome === 'appended') {
      return { outcome: 'resume-recorded', runId, to, key };
    }
    if (appended.reason === 'duplicate-key') {
      return { outcome: 'already-requested', runId, key };
    }
    return { outcome: 'refused', reason: 'journal-refused' };
  }

  async applyPendingResume(request: ApplyPendingResumeRequest): Promise<ApplyPendingResumeResult> {
    const snapshot = validateApplyPendingResumeRequest(request);
    if (snapshot === null) {
      return { outcome: 'refused', key: null, reason: 'invalid-request' };
    }
    // C1: a parked run holds no path, so its resume re-checks the overlap. The re-check and the unpark run
    // inside one admission critical section shared with starts, so a start cannot take a path between them.
    // The resume re-reads the run inside the section. A busy path makes it wait: nothing is journaled and
    // the intent stays pending.
    const resumePaths = this.deps.resumePaths;
    if (resumePaths !== undefined) {
      const record = await this.deps.runRepo.get(snapshot.runId);
      if (record !== null && record.parked !== null) {
        const pending = await this.pendingResumeIntents(record);
        const facts = pending.length === 0 ? null : await this.resumeFacts(record);
        if (facts !== null && facts.state === 'parked') {
          const guarded = await resumePaths.runResumeExclusive(snapshot.runId, () => this.applyPendingResumeUnguarded(snapshot));
          return guarded.outcome === 'ran'
            ? guarded.value
            : { outcome: 'refused', key: pending[0].key as string, reason: 'resume-path-busy' };
        }
      }
    }
    return this.applyPendingResumeUnguarded(snapshot);
  }

  private async applyPendingResumeUnguarded(snapshot: ApplyPendingResumeRequest): Promise<ApplyPendingResumeResult> {
    const { runId, nowIso } = snapshot;

    const record = await this.deps.runRepo.get(runId);
    if (record === null) {
      return { outcome: 'refused', key: null, reason: 'run-not-found' };
    }

    const pending = await this.pendingResumeIntents(record);
    if (pending.length === 0) {
      return { outcome: 'none' };
    }

    const facts = await this.resumeFacts(record);

    if (record.parked === null) {
      return this.settleAlreadyUnparkedResume(pending, facts.pendingIntent, snapshot);
    }

    const firstPendingKey = pending[0].key as string;

    // R4a: the open case of an `ambiguous open-pr` park intercepts the
    // crash-finish and the resume check below (both would leave the park
    // without adopting and force a second `open-pr` on the spent key). The
    // stop-pending check the parkedFrom branch performs is re-done inside the
    // open case, so nothing is lost.
    if (
      record.parked.reason === 'ambiguous' &&
      record.parked.qualifier === 'open-pr'
    ) {
      return this.settleAmbiguousOpenPrPark(record, firstPendingKey, facts.pendingIntent, facts.state, facts.stopMode, snapshot);
    }

    // BASE1b: a `base-refresh-needed` park resumes to `ready` through a refresh from main. A crash
    // after the `ready` conduct leaves the record parked from `gating`, so that state finishes the exit.
    if (record.parked.reason === 'base-refresh-needed') {
      if (facts.state === 'ready') {
        return this.finishConductedResumeExit(record, 'ready', pending, facts, null, snapshot);
      }
      if (facts.state === 'parked') {
        return this.refreshAndConductResume(record, pending, facts, snapshot);
      }
    }

    // Only the answer here; the review requests are closed once the resume has passed its refusals.
    const resumeDetail = this.isReviewResumePark(record.parked) ? 'review-retry' : null;

    // A crash after the escalation conduct (state `fixing`, record still
    // parked from `collecting`) is an exit only when the conduct carries the
    // marker. The same shape without the marker is not a crash repair.
    const escalatedCrashExit =
      record.parked.reason === 'fix-no-progress' &&
      facts.state === 'fixing' &&
      escalationConductMarkerPresent(facts.entries);
    if (facts.state === record.parked.parkedFrom || escalatedCrashExit) {
      return this.finishConductedResumeExit(
        record,
        escalatedCrashExit ? 'fixing' : record.parked.parkedFrom,
        pending,
        facts,
        resumeDetail,
        snapshot,
      );
    }
    if (record.parked.reason === 'fix-no-progress' && facts.state === 'fixing') {
      await this.appendResult(runId, firstPendingKey, 'refused', 'fix-no-progress', nowIso);
      return { outcome: 'refused', key: firstPendingKey, reason: 'fix-no-progress' };
    }

    // GU2: a bounded operator-driven gate retry for a run parked from `gating`
    // whose park is a failed-gate park (not a halt, an ambiguity or a stop).
    // A stop recorded since still wins first (no retry is minted). The retry
    // intent is only PLANNED here; conductAndSaveResume mints it once the
    // resume check has accepted, so a refused resume leaves no unread intent
    // for the decider to reconcile. A replay never mints twice: once the retry
    // intent exists without a final result the plan is `none`, and a
    // duplicate-key append is idempotent.
    let retryKey: string | null = null;
    if (
      record.parked.parkedFrom === 'gating' &&
      facts.stopMode === null &&
      record.parked.reason !== null && GATE_RETRY_PARK_REASONS.has(record.parked.reason)
    ) {
      const plan = planGateFailedRetry(facts.entries, record.runId, record.round);
      if (plan.kind === 'cap-reached') {
        await this.appendResult(runId, firstPendingKey, 'refused', 'gate-retry-cap-reached', nowIso);
        await this.refuseRemainingPendingResumes(runId, pending, nowIso);
        return { outcome: 'refused', key: firstPendingKey, reason: 'gate-retry-cap-reached' };
      }
      if (plan.kind === 'mint') {
        retryKey = plan.key;
      }
    }

    return this.conductAndSaveResume(record, pending, facts, resumeDetail, snapshot, retryKey);
  }

  /** Whether the latest attempt works in a repository of its own; an attempt that cannot be read is judged by what follows. */
  private async isOwnLane(record: LaneRunRecord): Promise<boolean> {
    const attemptId = record.attemptIds.at(-1);
    try {
      const attempt = attemptId === undefined ? null : await this.deps.attemptRepo?.findAttemptById?.(attemptId);
      return attempt?.laneFolder?.form === 'own';
    } catch {
      return false;
    }
  }

  /**
   * BASE1b: the latest attempt's worktree, base and collected head as plain
   * data, for the refresh; null when anything is unwired, missing or not a
   * plain record with 40-hex commits (fail closed).
   */
  private async refreshInputsOf(record: LaneRunRecord): Promise<{
    readonly worktreePath: string;
    readonly oldBaseCommit: string;
    readonly headCommit: string;
    readonly recordedHost: AttemptRecord['runner'];
  } | null> {
    const attemptRepo = this.deps.attemptRepo;
    const attemptId = record.attemptIds[record.attemptIds.length - 1];
    if (attemptRepo?.findAttemptById === undefined || typeof attemptId !== 'string' || attemptId === '') {
      return null;
    }
    try {
      const attempt = await attemptRepo.findAttemptById(attemptId);
      const fields = safeSnapshotPlainDataRecord(attempt);
      const artifacts = safeSnapshotPlainDataRecord(fields?.artifacts);
      const { worktreePath, baseCommit, runner } = fields ?? {};
      const headCommit = artifacts?.headCommit;
      if (
        typeof worktreePath !== 'string' ||
        typeof baseCommit !== 'string' || !LANE_HEAD_SHA_PATTERN.test(baseCommit) ||
        typeof headCommit !== 'string' || !LANE_HEAD_SHA_PATTERN.test(headCommit)
      ) {
        return null;
      }
      return { worktreePath, oldBaseCommit: baseCommit, headCommit, recordedHost: (runner ?? null) as AttemptRecord['runner'] };
    } catch {
      return null;
    }
  }

  /**
   * BASE1b: the resume of a `base-refresh-needed` park. A stop wins before
   * anything runs; the resume check runs next. The one write is
   * `refreshFromMain`: a conflict parks `base-refresh-conflict` (the park
   * record changes, the run stays parked); a refusal or an unwired port
   * settles `refused` and stays parked; an unanswered refresh is `ambiguous`
   * (the next pass retries, the refresh being idempotent); a refresh that
   * landed conducts to `ready` with the round preserved, so no fix round is
   * consumed.
   */
  private async refreshAndConductResume(
    record: LaneRunRecord,
    pending: readonly LaneRunJournalEntryRecord[],
    facts: ResumeFacts,
    snapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, lease, nowIso } = snapshot;
    const firstKey = pending[0].key as string;
    if (facts.stopMode !== null) {
      return this.refuseResumeStopPending(firstKey, snapshot);
    }
    const check = checkLaneRunResume({
      record,
      state: facts.state,
      stopMode: facts.stopMode,
      expectedRevision: pending[0].expectedRevision ?? record.revision,
      seatEscalated: laneRunSeatEscalated(facts.entries, record.runId),
    });
    if (!check.ok) {
      await this.appendResult(runId, firstKey, 'refused', check.reason, nowIso);
      return { outcome: 'refused', key: firstKey, reason: check.reason };
    }
    if (await this.isOwnLane(record)) {
      // The refreshed branch would have to replace the received one in the clone, which no step does yet.
      await this.appendResult(runId, firstKey, 'refused', OWN_LANE_NOT_REBUILT, nowIso);
      return { outcome: 'refused', key: firstKey, reason: OWN_LANE_NOT_REBUILT };
    }
    const recreateRefusal = await this.recreateForResume(record, nowIso);
    if (recreateRefusal !== null) {
      return { outcome: 'refused', key: firstKey, reason: recreateRefusal };
    }
    const inputs = await this.refreshInputsOf(record);
    const refresh = this.deps.workspaceRefresh;
    if (inputs === null || refresh === undefined || typeof refresh.refreshFromMain !== 'function') {
      await this.appendResult(runId, firstKey, 'refused', 'base-refresh-needed', nowIso);
      return { outcome: 'refused', key: firstKey, reason: 'base-refresh-needed' };
    }
    let answer: Awaited<ReturnType<NonNullable<typeof refresh.refreshFromMain>>>;
    try {
      answer = await refresh.refreshFromMain(inputs);
    } catch {
      answer = { outcome: 'unknown', reason: 'refresh did not complete' };
    }
    if (answer.outcome === 'unknown') {
      const existing = await this.deps.runJournal.listForKey(firstKey);
      if (!existing.some((entry) => entry.kind === 'result') && !(await this.appendResult(runId, firstKey, 'ambiguous', 'base-refresh-needed', nowIso))) {
        return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
      }
      return { outcome: 'refused', key: firstKey, reason: 'forge-ambiguous' };
    }
    if (answer.outcome === 'conflict') {
      const saved = await this.deps.runRepo.save(
        { ...record, parked: { ...record.parked!, reason: 'base-refresh-conflict', qualifier: null }, revision: record.revision + 1 },
        { holderId: lease.holderId, fence: lease.fence, nowIso },
      );
      if (saved.outcome !== 'saved') {
        return { outcome: 'refused', key: firstKey, reason: 'save-refused' };
      }
      await this.appendResult(runId, firstKey, 'refused', 'base-refresh-conflict', nowIso);
      return { outcome: 'refused', key: firstKey, reason: 'base-refresh-conflict' };
    }
    if (answer.outcome !== 'refreshed') {
      await this.appendResult(runId, firstKey, 'refused', 'base-refresh-needed', nowIso);
      return { outcome: 'refused', key: firstKey, reason: 'base-refresh-needed' };
    }
    if (!canEnterLaneRunState('parked', 'ready', record.parked!.parkedFrom, false, undefined, false, true)) {
      await this.appendResult(runId, firstKey, 'refused', 'base-refresh-needed', nowIso);
      return { outcome: 'refused', key: firstKey, reason: 'base-refresh-needed' };
    }
    if (!(await this.abandonAmbiguousPendingIntent(runId, facts.pendingIntent, nowIso))) {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }
    const conduct = await this.deps.runJournal.append(
      laneRunConductEntry(this.deps.newUlid(), runId, 'ready', nowIso, null),
    );
    if (conduct.outcome !== 'appended') {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }
    const saved = await this.deps.runRepo.save(
      { ...record, parked: null, revision: record.revision + 1, ...(record.reviewTransportRetry != null ? { reviewTransportRetry: null } : {}) },
      { holderId: lease.holderId, fence: lease.fence, nowIso },
    );
    if (saved.outcome !== 'saved') {
      // The conduct stays; the next apply finishes this exit from state `ready`.
      return { outcome: 'refused', key: firstKey, reason: 'save-refused' };
    }
    if (!(await this.appendResult(runId, firstKey, 'completed', 'base-refreshed-from-main', nowIso, answer.newBaseCommit))) {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }
    await this.refuseRemainingPendingResumes(runId, pending, nowIso);
    return { outcome: 'resumed', to: 'ready', key: firstKey };
  }

  /**
   * A resume whose save landed before a crash: the record is already
   * unparked, so every pending intent is settled as reconciled and the exit
   * is already complete. An ambiguous step intent the interrupted resume
   * left open is still abandoned first, so the resumed run never carries it
   * (the next advance would otherwise park the run again).
   */
  private async settleAlreadyUnparkedResume(
    pending: readonly LaneRunJournalEntryRecord[],
    pendingIntent: LaneRunJournalPendingIntent | null,
    snapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, nowIso } = snapshot;
    const crashKey = (pending[0]?.key ?? null) as string | null;
    if (!(await this.abandonAmbiguousPendingIntent(runId, pendingIntent, nowIso))) {
      return { outcome: 'refused', key: crashKey, reason: 'journal-refused' };
    }
    for (const intent of pending) {
      await this.appendResult(runId, intent.key as string, 'reconciled', 'resumed', nowIso);
    }
    return { outcome: 'none' };
  }

  /**
   * RV4: whether a parked run's resume starts a new review generation (from a
   * review-seat-unavailable park or an ambiguous brief-check/code-review park).
   */
  private isReviewResumePark(parked: NonNullable<LaneRunRecord['parked']>): boolean {
    if (parked.reason === 'review-seat-unavailable') {
      return true;
    }
    if (parked.reason !== 'ambiguous') {
      return false;
    }
    return (
      parked.qualifier === 'brief-check' ||
      parked.qualifier === 'code-review' ||
      parked.qualifier === 'pre-merge' ||
      parked.parkedFrom === 'brief-check' ||
      parked.parkedFrom === 'code-review' ||
      parked.parkedFrom === 'awaiting-premerge'
    );
  }

  /**
   * RV4: a resume from a review-seat-unavailable park, or from an ambiguous
   * review park, starts a NEW review generation: every pending brief-check and
   * code-review intent of this run is settled `review-superseded`. Written only
   * for a resume that passed its refusals (detail `review-retry`), so a refused
   * resume leaves the open review requests recordable.
   */
  private async closeSupersededReviewRequests(
    record: LaneRunRecord,
    resumeDetail: 'review-retry' | null,
    nowIso: string,
  ): Promise<void> {
    if (resumeDetail === 'review-retry') {
      await this.supersedePendingReviewIntents(record, nowIso);
    }
  }

  /**
   * Any other pending intent for the same park: the run has left it, so it
   * is refused as not-parked.
   */
  private async refuseRemainingPendingResumes(
    runId: string,
    pending: readonly LaneRunJournalEntryRecord[],
    nowIso: string,
  ): Promise<void> {
    for (const intent of pending.slice(1)) {
      await this.appendResult(runId, intent.key as string, 'refused', 'not-parked', nowIso);
    }
  }

  /**
   * The conduct landed but the save did not (a crash, or a refused save): the
   * journal already left the park for its parked-from state, or for `fixing`
   * when the conduct is the escalation marker, while the record is still
   * parked. Finish that exit here, so the intent is settled and never refused
   * as not-parked ahead of the repair. A stop recorded since still wins.
   */
  private async finishConductedResumeExit(
    record: LaneRunRecord,
    parkedFrom: LaneRunStateValue,
    pending: readonly LaneRunJournalEntryRecord[],
    facts: ResumeFacts,
    resumeDetail: 'review-retry' | null,
    snapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, lease, nowIso } = snapshot;
    const { holderId, fence } = lease;
    const firstPendingKey = pending[0].key as string;
    // A stop recorded since still wins: the resume is refused, and AdvanceLaneRun's park-exit repair
    // and stop handling settle the run, exactly as for a refused save without a stop.
    if (facts.stopMode !== null) {
      await this.appendResult(runId, firstPendingKey, 'refused', 'stop-pending', nowIso);
      return { outcome: 'refused', key: firstPendingKey, reason: 'stop-pending' };
    }
    await this.closeSupersededReviewRequests(record, resumeDetail, nowIso);
    if (!(await this.abandonAmbiguousPendingIntent(runId, facts.pendingIntent, nowIso))) {
      return { outcome: 'refused', key: firstPendingKey, reason: 'journal-refused' };
    }
    const finished = await this.deps.runRepo.save(
      // AB-TP4A: a conducted resume exit clears any outstanding review-transport retry.
      { ...record, parked: null, revision: record.revision + 1, ...(record.reviewTransportRetry != null ? { reviewTransportRetry: null } : {}) },
      { holderId, fence, nowIso },
    );
    if (finished.outcome !== 'saved') {
      return { outcome: 'refused', key: firstPendingKey, reason: 'save-refused' };
    }
    // A `fix-no-progress` park's conducted exit is its escalation: the recovery
    // must leave the same `park-escalated` marker the normal path does, or the
    // once-per-run history check would miss this escalation.
    const escalated = record.parked !== null && record.parked.reason === 'fix-no-progress';
    const refreshed = record.parked !== null && record.parked.reason === 'base-refresh-needed';
    if (
      !(await this.appendResult(
        runId,
        firstPendingKey,
        'reconciled',
        escalated ? 'park-escalated' : refreshed ? 'base-refreshed-from-main' : 'resumed',
        nowIso,
        escalated ? 'commit-pending' : resumeDetail,
      ))
    ) {
      return { outcome: 'refused', key: firstPendingKey, reason: 'journal-refused' };
    }
    await this.refuseRemainingPendingResumes(runId, pending, nowIso);
    return { outcome: 'resumed', to: parkedFrom, key: firstPendingKey };
  }

  /**
   * Apply a checked parked resume: abandon any ambiguous pending step intent,
   * journal the conduct entry to the target state, save the unparked record
   * under the driver's lease, settle the winning resume intent as completed,
   * and refuse any later pending resume intents for the same park.
   */
  private async conductAndSaveResume(
    record: LaneRunRecord,
    pending: readonly LaneRunJournalEntryRecord[],
    facts: ResumeFacts,
    resumeDetail: 'review-retry' | null,
    snapshot: ApplyPendingResumeRequest,
    gateRetryKey: string | null = null,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, lease, nowIso } = snapshot;
    const { holderId, fence } = lease;
    const first = pending[0];
    let resumeTo: LaneRunStateValue;
    let escalationDetail: ParkEscalationMode | typeof SEAT_ESCALATION_MODE | null = null;
    // CE1 (this change): a `fix-no-progress` park escalates to `fixing`
    // (mode `commit-pending`) instead of the plain resume check refusing it.
    // `checkParkEscalation` walks the resume check order first, so a stop, a
    // stale revision, a not-parked run or a one-way door is never bypassed;
    // the worktree fact is read fresh here.
    if (record.parked !== null && record.parked.reason === 'fix-no-progress') {
      // GCPARK1b: the side-effect-free resume-order refusals run before any workspace call; the
      // recreate follows, and only then the escalation reads the worktree.
      const preflight = checkLaneRunResume({
        record,
        state: facts.state,
        stopMode: facts.stopMode,
        expectedRevision: first.expectedRevision ?? record.revision,
        seatEscalated: laneRunSeatEscalated(facts.entries, record.runId),
      });
      if (!preflight.ok && preflight.reason !== 'fix-no-progress') {
        await this.appendResult(runId, first.key as string, 'refused', preflight.reason, nowIso);
        return { outcome: 'refused', key: first.key, reason: preflight.reason };
      }
      const recreateRefusal = await this.recreateForResume(record, nowIso);
      if (recreateRefusal !== null) {
        return { outcome: 'refused', key: first.key, reason: recreateRefusal };
      }
      const esc = await this.escalationCheck(record, facts, first.expectedRevision ?? record.revision, 'apply');
      if (esc === null) {
        await this.appendResult(runId, first.key as string, 'refused', 'fix-no-progress', nowIso);
        return { outcome: 'refused', key: first.key, reason: 'fix-no-progress' };
      }
      if (!esc.ok) {
        const { code, detail } = escalationRefusalCode(esc.reason);
        await this.appendResult(runId, first.key as string, 'refused', code, nowIso, detail);
        return { outcome: 'refused', key: first.key, reason: esc.reason };
      }
      if (!canEnterLaneRunState('parked', esc.to, record.parked.parkedFrom, false, undefined, true)) {
        await this.appendResult(runId, first.key as string, 'refused', 'fix-no-progress', nowIso);
        return { outcome: 'refused', key: first.key, reason: 'fix-no-progress' };
      }
      resumeTo = esc.to;
      escalationDetail = esc.journalDetail;
    } else {
      const check = checkLaneRunResume({
        record,
        state: facts.state,
        stopMode: facts.stopMode,
        expectedRevision: first.expectedRevision ?? record.revision,
        seatEscalated: laneRunSeatEscalated(facts.entries, record.runId),
      });
      if (!check.ok) {
        await this.appendResult(runId, first.key as string, 'refused', check.reason, nowIso);
        return { outcome: 'refused', key: first.key, reason: check.reason };
      }
      const recreateRefusal = await this.recreateForResume(record, nowIso);
      if (recreateRefusal !== null) {
        return { outcome: 'refused', key: first.key, reason: recreateRefusal };
      }
      resumeTo = check.to;
    }
    const firstKey = first.key as string;

    await this.closeSupersededReviewRequests(record, resumeDetail, nowIso);
    if (!(await this.abandonAmbiguousPendingIntent(runId, facts.pendingIntent, nowIso))) {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }

    // GU2: the resume is accepted; only now is the gate retry intent minted.
    if (gateRetryKey !== null) {
      const minted = await this.deps.runJournal.append(
        laneRunIntentEntry(this.deps.newUlid(), runId, gateRetryKey, null, nowIso),
      );
      if (minted.outcome !== 'appended' && minted.reason !== 'duplicate-key') {
        return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
      }
    }

    // A resume back to `collecting` after a transient collect refusal (an
    // unreadable frozen manifest) mints the next collect retry intent so the
    // next advance reads the manifest again; a permanent refusal mints nothing.
    if (resumeTo === 'collecting') {
      const collectRetry = planCollectManifestRetry(await this.deps.runJournal.listForRun(record.runId), record.runId, record.round, this.deps.isProxy);
      if (collectRetry.kind === 'mint') {
        const minted = await this.deps.runJournal.append(
          laneRunIntentEntry(this.deps.newUlid(), runId, collectRetry.key, null, nowIso),
        );
        if (minted.outcome !== 'appended' && minted.reason !== 'duplicate-key') {
          return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
        }
      }
    }

    const conduct = await this.deps.runJournal.append(
      laneRunConductEntry(this.deps.newUlid(), runId, resumeTo, nowIso, escalationDetail),
    );
    if (conduct.outcome !== 'appended') {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }

    const saved = await this.deps.runRepo.save(
      // AB-TP4A: a resume clears any outstanding review-transport retry.
      { ...record, parked: null, revision: record.revision + 1, ...(record.reviewTransportRetry != null ? { reviewTransportRetry: null } : {}) },
      {
        holderId,
        fence,
        nowIso,
      },
    );
    if (saved.outcome !== 'saved') {
      // The conduct, including an escalation marker, stays. The next apply
      // finishes that exit.
      return { outcome: 'refused', key: firstKey, reason: 'save-refused' };
    }

    if (escalationDetail !== null) {
      // The once-per-run marker is already on the conduct entry. This result
      // keeps `park-escalated` with detail `commit-pending`.
      if (!(await this.appendResult(runId, firstKey, 'completed', 'park-escalated', nowIso, escalationDetail))) {
        return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
      }
    } else if (!(await this.appendResult(runId, firstKey, 'completed', 'resumed', nowIso, resumeDetail))) {
      return { outcome: 'refused', key: firstKey, reason: 'journal-refused' };
    }

    await this.refuseRemainingPendingResumes(runId, pending, nowIso);
    return { outcome: 'resumed', to: resumeTo, key: firstKey };
  }

  /**
   * R4a: the open case of a run parked `ambiguous open-pr` (see
   * applyPendingResume). The open-pr intent spent its one-way key with an
   * ambiguous result, so the resume never re-issues it and never conducts
   * here. It re-reads the PR by branch immediately before its one write;
   * exactly one open PR whose head and base still equal the run's is
   * adopted: the record's `prNumber` is saved first (the park stays), then
   * the spent key is settled `reconciled` `pr-opened` and the resume key
   * `reconciled` `resumed` — the journal and `prNumber` land together, and
   * the decider's G3b0 then enters `watching-ci`. Anything else writes
   * nothing and stays parked; every failure journals `ambiguous`
   * `forge-ambiguous` on the resume key, so the next pass re-checks (a
   * final refusal would burn the single-use resume key on a possibly
   * transient mismatch). A stop recorded since the resume request still wins
   * before any PR read or record update.
   */
  private async settleAmbiguousOpenPrPark(
    record: LaneRunRecord,
    resumeKey: string,
    pending: LaneRunJournalPendingIntent | null,
    state: LaneRunStateValue,
    stopMode: RunStopMode | null,
    snapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    // Stop-wins, matching the parkedFrom branch: nothing is read or written.
    if (stopMode !== null) {
      return this.refuseResumeStopPending(resumeKey, snapshot);
    }
    // The open case only applies to a run whose journal state is the parked
    // park; a stray conduct (from a pre-R4a crashed resume) fails closed.
    if (state !== 'parked') {
      return this.ambiguousOpenPrResume(resumeKey, snapshot);
    }
    const spentKey = await this.spentOpenPrKey(record.runId, pending);
    if (spentKey === null) {
      return this.ambiguousOpenPrResume(resumeKey, snapshot);
    }
    const read = await this.readOpenPrByBranch(record);
    if (read === null) {
      return this.ambiguousOpenPrResume(resumeKey, snapshot);
    }
    if (!this.openPrAdoptable(record, read.snapshot, read.headSha, pending === null)) {
      return this.ambiguousOpenPrResume(resumeKey, snapshot);
    }
    return this.adoptOpenPr(record, resumeKey, spentKey, read.snapshot, snapshot);
  }

  /** The stop-pending refusal of a parked resume: one refused result, then the refused answer. */
  private async refuseResumeStopPending(
    resumeKey: string,
    snapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, nowIso } = snapshot;
    if (!(await this.appendResult(runId, resumeKey, 'refused', 'stop-pending', nowIso))) {
      return { outcome: 'refused', key: resumeKey, reason: 'journal-refused' };
    }
    return { outcome: 'refused', key: resumeKey, reason: 'stop-pending' };
  }

  /**
   * The spent open-pr key of the open case (R4a): the pending step intent's
   * key; else, for the crash-repair pass, the journalled open-pr intent
   * whose key already holds a final result. Null when neither: a pending
   * intent of another step, or no final open-pr key at all.
   */
  private async spentOpenPrKey(
    runId: string,
    pending: LaneRunJournalPendingIntent | null,
  ): Promise<string | null> {
    if (pending !== null) {
      return pending.step === 'open-pr' ? pending.key : null;
    }
    // A crash after the spent open-pr key's result but before the resume
    // key's result leaves laneRunJournalPendingIntent null for the now-final
    // step key. Inspect the journal for the existing open-pr intent and
    // continue only when it already has a reconciled/pr-opened result (the
    // brief's correction 1: any other final result adopts nothing); the
    // record's prNumber was saved before that result, so no second save.
    return this.adoptableSettledOpenPrKey(runId);
  }

  /**
   * The open case's PR read (R4a): the re-read is immediate and by branch —
   * the facts read of an earlier pass is never trusted for a write. The
   * attempt read and the head canonicalization run inside the try, so a
   * repository error or a malformed head fails closed (null) instead of
   * rejecting; so does every wiring gap, an unreadable read and a throw.
   * Answers the found snapshot with the attempt's collected head it must
   * still equal.
   */
  private async readOpenPrByBranch(
    record: LaneRunRecord,
  ): Promise<{ readonly snapshot: PullRequestSnapshot; readonly headSha: string | null } | null> {
    try {
      const latestId = record.attemptIds.length === 0 ? null : record.attemptIds[record.attemptIds.length - 1];
      const latest =
        this.deps.attemptRepo === undefined || latestId === null
          ? null
          : await this.deps.attemptRepo.findAttemptById(latestId);
      const branch = latest === null ? null : branchNameOf(record, latest);
      const headSha = latest === null || latest.artifacts === null ? null : latest.artifacts.headCommit;
      const head12 = headSha === null ? null : head12Of(headSha);
      if (this.deps.forgeRead === undefined || branch === null || head12 === null) {
        throw new Error('the forge read is not wired');
      }
      const read = await this.deps.forgeRead.readPullRequest({ ref: { kind: 'branch', branchName: branch } });
      return read.outcome === 'found' ? { snapshot: read.pullRequest, headSha } : null;
    } catch {
      return null;
    }
  }

  /**
   * The match check (R4a): exactly one open PR whose full validated 40-hex
   * head and base still equal the run's, and whose number agrees with any
   * recorded one. `alreadyRecorded` is the crash-repair pass: the adoption
   * already landed, so the record's prNumber must equal the re-read PR and
   * is never saved again.
   */
  private openPrAdoptable(
    record: LaneRunRecord,
    snapshot: PullRequestSnapshot,
    headSha: string | null,
    alreadyRecorded: boolean,
  ): boolean {
    const matches =
      snapshot.state === 'open' &&
      sameLaneHeadSha(snapshot.headSha, headSha) &&
      matchLaneRunBaseBranch(record, snapshot.baseRef) === 'run-base' &&
      (record.prNumber === null || snapshot.number === record.prNumber);
    if (!matches) {
      return false;
    }
    return !alreadyRecorded || snapshot.number === record.prNumber;
  }

  /** The adoption writes (R4a): `prNumber` first (the park stays), then the spent key and the resume key settle reconciled. */
  private async adoptOpenPr(
    record: LaneRunRecord,
    resumeKey: string,
    spentKey: string,
    snapshot: PullRequestSnapshot,
    applySnapshot: ApplyPendingResumeRequest,
  ): Promise<ApplyPendingResumeResult> {
    const { runId, lease, nowIso } = applySnapshot;
    const { holderId, fence } = lease;
    if (snapshot.number !== record.prNumber) {
      const saved = await this.deps.runRepo.save(
        { ...record, prNumber: snapshot.number, revision: record.revision + 1 },
        { holderId, fence, nowIso },
      );
      if (saved.outcome !== 'saved') {
        return { outcome: 'refused', key: resumeKey, reason: 'save-refused' };
      }
    }
    // The retry after a crash between the save and this result: the key may
    // already be settled (the journal refuses only after a FINAL result).
    const openPrEntries = await this.deps.runJournal.listForKey(spentKey);
    const alreadySettled = openPrEntries.some((entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous');
    if (!alreadySettled) {
      if (!(await this.appendResult(runId, spentKey, 'reconciled', 'pr-opened', nowIso))) {
        return { outcome: 'refused', key: resumeKey, reason: 'journal-refused' };
      }
    }
    if (!(await this.appendResult(runId, resumeKey, 'reconciled', 'resumed', nowIso))) {
      return { outcome: 'refused', key: resumeKey, reason: 'journal-refused' };
    }
    return { outcome: 'resumed', to: 'watching-ci', key: resumeKey };
  }

  /** The open case's fail-closed answer: nothing written, the resume stays retryable, no duplicate journal spam. */
  private async ambiguousOpenPrResume(resumeKey: string, snapshot: ApplyPendingResumeRequest): Promise<ApplyPendingResumeResult> {
    const { runId, nowIso } = snapshot;
    const existing = await this.deps.runJournal.listForKey(resumeKey);
    if (!existing.some((entry) => entry.kind === 'result')) {
      if (!(await this.appendResult(runId, resumeKey, 'ambiguous', 'forge-ambiguous', nowIso))) {
        return { outcome: 'refused', key: resumeKey, reason: 'journal-refused' };
      }
    }
    return { outcome: 'refused', key: resumeKey, reason: 'forge-ambiguous' };
  }

  /** R4a crash-repair: the last journalled open-pr step intent whose key already has a final result, or null. */
  private async settledOpenPrKey(runId: string): Promise<string | null> {
    const entries = await this.deps.runJournal.listForRun(runId);
    let key: string | null = null;
    for (const entry of entries) {
      if (entry.kind !== 'intent' || entry.key === null) {
        continue;
      }
      const parsed = parseLaneRunKey(entry.key);
      if (parsed === null || parsed.kind !== 'step' || parsed.step !== 'open-pr') {
        continue;
      }
      key = entry.key;
    }
    if (key === null) {
      return null;
    }
    const spent = await this.deps.runJournal.listForKey(key);
    return spent.some((entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous') ? key : null;
  }

  /**
   * R4a crash-repair, the brief's correction 1: `settledOpenPrKey` accepts
   * any final non-`ambiguous` result, but the adoption continues only when
   * that result says `reconciled` `pr-opened` — a `refused` or `completed`
   * final result adopts nothing and fails closed.
   */
  private async adoptableSettledOpenPrKey(runId: string): Promise<string | null> {
    const key = await this.settledOpenPrKey(runId);
    if (key === null) {
      return null;
    }
    const entries = await this.deps.runJournal.listForKey(key);
    const prOpened = entries.some(
      (entry) => entry.kind === 'result' && entry.outcome === 'reconciled' && entry.reasonCode === 'pr-opened',
    );
    return prOpened ? key : null;
  }
}
