/**
 * GCPARK1a: ReleaseParkedWorktreesUseCase. A lane run that stays `parked` past
 * a grace period, with no live attempt, no longer needs its worktree on disk:
 * everything it holds is put somewhere a later resume can rebuild it from
 * (GCPARK1b), and only then is the worktree removed. Not wired into the
 * conductor's gc: this unit is the use case alone.
 *
 * Per parked run, in order, and any failure keeps the worktree and reports a
 * typed refusal (never a throw, never a guess):
 *   1. the grace elapsed and no attempt or reservation of the run is live;
 *   2. the worktree is on the run branch, unlocked, idle and has no tracked
 *      conflicts; HEAD is archived locally (GCW5's `archiveWorktreeHead`);
 *   3. HEAD is pushed to `refs/heads/<run branch>` (never forced) and the
 *      remote head is read back and equals HEAD;
 *   4. the run's parked state and attempts are re-read FIRST; then the CURRENT
 *      tracked edits are saved to a patch name (an existing patch, such as the
 *      park-time one, is reused only when it equals them byte for byte) and verified, and exactly
 *      the patch's edits are taken out of the worktree with the reverse patch; untracked files
 *      cannot be saved, so a worktree that has any is kept, and so is one that holds what
 *      `readStagedDifference` reports;
 *   5. the very last reads, adjacent: the remote branch head, then the worktree
 *      (head, branch, clean); only then `removeWorktree` runs with the expected
 *      head, branch and activity;
 *   6. only after a successful removal is the versioned `worktree-released`
 *      fact journalled as a `collect` entry (a fact before the removal would
 *      repeat on every sweep when the removal failed).
 *
 * Whenever there is a saved patch, a `worktree-release-intent` is journalled
 * before the worktree is touched, and the parked state and a requested stop are
 * read once more (either ends the release with nothing touched). When a later
 * step refuses, the edits are put back; when the edits could not be taken out,
 * the removal gave no answer or the sweep dies in between, the next one puts
 * them back, or records the removal it finds done, and until then no resume runs
 * on the worktree. A clean worktree has no edits taken out and writes no intent
 * or undone row, with or without a lane archive.
 *
 * With a lane archive configured, step 4 changes. The saved patch may hold
 * untracked files too, and before anything is touched the worktree's full state
 * is archived and proven, together with the proof that HEAD plus that patch
 * gives exactly this state (what a resume rebuilds); a refusal or no answer
 * keeps the worktree. For a clean worktree the parked state and a requested stop
 * are still read once more after the archive. With or without an archive, a file
 * written after the edits were saved survives and keeps the worktree.
 *
 * Every outbound call runs under a deadline and a `try/catch`; every list is
 * read once through `snapshotPlainData`.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import type { ActionJournalEntryRecord, AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import { readAttemptRecord, readCapacityReservationRecord } from '../../domain/execution-record-readers.js';
import { readLaneRunRecord } from '../../domain/entities/LaneRun.js';
import { laneRunJournalState, readLaneRunJournalEntry } from '../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import {
  WORKTREE_RELEASED_DETAIL_VERSION,
  WORKTREE_RELEASE_INTENT_VERSION,
  WORKTREE_RELEASE_UNDONE_VERSION,
  checkParkReleaseGrace,
  formatWorktreeReleasedDetail,
  isProtectedParkBranchName,
  parkReleaseBranchFor,
  parseParkReleaseConfig,
  snapshotWorktreeJournal,
  unfinishedWorktreeReleaseOf,
} from '../../domain/park-release.js';
import type {
  WorktreeReleaseRefusalReason,
  WorktreeReleaseSkipReason,
  WorktreeReleasedFact,
} from '../../domain/park-release.js';
import { parkedAtIsoOf } from '../../domain/stall-attention.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneArchivePort } from '../ports/out/LaneArchivePort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ParkedWorktreeRemotePort } from '../ports/out/ParkedWorktreeRemotePort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';
import { conductedRunnerOf } from './advance-lane-run/conducted-host.js';
import {
  OWN_LANE_CALL_TIMEOUT_MS,
  ownLaneOf,
  ownLaneReason,
  releaseOwnLane,
  secureOwnLane,
  type OwnLane,
  type OwnLaneCleanupPort,
} from './own-lane-cleanup.js';
import { PARK_PATCH_SUFFIX } from './advance-lane-run/park-preserve.js';
import type { ResumeRecreateWorkspace } from './resume-recreate-worktree.js';

export type { ParkedWorktreeRemotePort };

export type ParkReleaseWorkspace = Required<Pick<WorkspacePort, 'inspectWorktreeForRemoval' | 'removeWorktree'>> &
  Partial<
    Pick<
      WorkspacePort,
      'archiveWorktreeHead' | 'preserveWorktreeEdits' | 'verifySavedPatch' | 'verifySavedPatchExact'
    >
  >;

type SavedEditsCall = NonNullable<ResumeRecreateWorkspace['applySavedPatch']>;
type RegisterCall = NonNullable<ResumeRecreateWorkspace['registerForcedFiles']>;

type StagedDifferenceAnswer = { readonly outcome: 'none' | 'present' } | { readonly outcome: 'unknown'; readonly reason: string };

/** Applying and reverting answer `applied` on success, registering answers `registered`; a refusal has changed nothing in the worktree when its reason is `patch-does-not-apply`. */
export interface SavedEdits {
  applySavedPatch(...request: Parameters<SavedEditsCall>): ReturnType<SavedEditsCall>;
  revertSavedPatch(...request: Parameters<SavedEditsCall>): ReturnType<SavedEditsCall>;
  registerForcedFiles(...request: Parameters<RegisterCall>): ReturnType<RegisterCall>;
  /** Asked before a patch is saved: anything but `none` keeps the worktree. */
  readStagedDifference(request: { readonly worktreePath: string; readonly recordedHost: AttemptRunnerRecord }): Promise<StagedDifferenceAnswer>;
}

export interface ReleaseParkedWorktreesDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list' | 'get'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations' | 'appendJournalEntry' | 'listJournalEntriesForAttempt'>;
  readonly profileRead?: ProjectProfileReadPort;
  readonly workspace?: ParkReleaseWorkspace;
  readonly remote?: ParkedWorktreeRemotePort;
  /**
   * Null is the installation's explicit "no lane archive": nothing is archived, untracked files keep the worktree and
   * the edits are taken out by the reverse patch. Left out by mistake, every release refuses `not-configured`.
   */
  readonly laneArchive: LaneArchivePort | null;
  /** Needed for an attempt whose record names a repository of its own; absent, its folder is kept. */
  readonly laneRepository?: OwnLaneCleanupPort;
  /** Needed with a lane archive or a dirty worktree: takes a saved patch's edits out and puts them back. */
  readonly savedEdits?: SavedEdits;
  /** The trusted Proxy detector (`util.types.isProxy`), passed in by infrastructure. */
  readonly isProxy: IsProxy;
  readonly now?: () => string;
  /** The deadline of one outbound call. Default 15 s. */
  readonly storeCallTimeoutMs?: number;
}

/**
 * One refused run. `journal-failed` is the one refusal that happens AFTER the
 * worktree was removed, so it names the pushed branch and the saved patch (null
 * when the tree was clean): the operator needs them to recover.
 */
export interface ReleaseRefusal {
  readonly runId: string;
  readonly reason: WorktreeReleaseRefusalReason;
  readonly branchName?: string;
  readonly patchPath?: string | null;
}

export interface ReleaseParkedWorktreesRequest {
  readonly dryRun: boolean;
  readonly graceMinutes?: number;
  readonly nowIso?: string;
  readonly maxReleases?: number;
  /** Epoch milliseconds: no further run is started once it has passed (a run already begun finishes). */
  readonly deadlineAtMs?: number;
  /** Most parked runs examined in one call, released, refused or skipped alike (default 256). */
  readonly maxExamined?: number;
}

export type ReleaseParkedWorktreesResult =
  | {
      readonly outcome: 'completed';
      readonly dryRun: boolean;
      readonly released: readonly WorktreeReleasedFact[];
      readonly refused: readonly ReleaseRefusal[];
      readonly skipped: readonly { readonly runId: string; readonly reason: WorktreeReleaseSkipReason }[];
      /** True when the deadline stopped the sweep before every parked run was looked at. */
      readonly stoppedAtDeadline?: true;
      /** True when `requestStop` ended the sweep before every parked run was looked at. */
      readonly stopped?: true;
      /** True when `maxExamined` ended the sweep before every parked run was looked at. */
      readonly cappedAtExamined?: true;
    }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-input' }
  | { readonly outcome: 'unknown'; readonly reason: 'store-unreadable' };

const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MAX_RUNS = 4_096;
const MAX_LIST = 4_096;
const COMMIT_HEX = /^[0-9a-f]{40,64}$/;
/** The highest sibling index tried after the park-time patch name is taken. */
const MAX_PATCH_SIBLINGS = 8;
const TIMED_OUT = Symbol('timed-out');
const UNREADABLE_RUN = 'unreadable-run';
/** A removal whose branch is archived locally and pushed: the same token GCW5's archive step uses. */
const ARCHIVE_REF_APPROVAL = 'archive-ref';

type Verdict =
  | { readonly kind: 'released'; readonly fact: WorktreeReleasedFact }
  | { readonly kind: 'refused'; readonly reason: WorktreeReleaseRefusalReason; readonly branchName?: string; readonly patchPath?: string | null }
  | { readonly kind: 'skipped'; readonly reason: WorktreeReleaseSkipReason };

const refuse = (reason: WorktreeReleaseRefusalReason): Verdict => ({ kind: 'refused', reason });
const refuseLane = (why: string): Verdict => refuse(`lane-repository:${why}`);
const skip = (reason: WorktreeReleaseSkipReason): Verdict => ({ kind: 'skipped', reason });

type Called<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: 'timeout' | 'store-unreadable' };

interface Inspected {
  readonly head: string;
  readonly branch: string | null;
  readonly locked: boolean;
  readonly busy: boolean;
  readonly tracked: number;
  readonly untracked: number;
  readonly unmerged: number;
  readonly lastActivityIso: string | null;
}

type Inspection = { readonly kind: 'inspected'; readonly facts: Inspected } | { readonly kind: 'gone' } | { readonly kind: 'unknown'; readonly laneReason?: string };

interface RunContext {
  readonly run: LaneRunRecord;
  readonly attempt: AttemptRecord;
  readonly recordedHost: AttemptRunnerRecord;
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly branchName: string;
  readonly projectId: string;
  readonly defaultBranch: string | null;
  readonly parkedAtIso: string;
  readonly nowIso: string;
  /** Set when the attempt's record says that the folder is a repository of its own. */
  readonly ownLane?: OwnLane;
}

/** The request field that names a lane repository; empty for a worktree, so its requests stay as they are. */
const laneRepositoryOf = ({ ownLane }: RunContext): { readonly laneRepository?: OwnLane['target'] } =>
  ownLane === undefined ? {} : { laneRepository: ownLane.target };

export class ReleaseParkedWorktreesUseCase {
  private stopRequested = false;
  private running = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: ReleaseParkedWorktreesDependencies) {}

  /**
   * Ask the sweep to stop: no further run is started, and a run not yet past its last non-destructive step
   * (before the worktree's edits are taken out) ends `stopped` with the tree untouched. A run already
   * past that point finishes its removal and journal entry, so a stop never leaves a half-released run. Final
   * for this instance: the flag is never cleared.
   */
  requestStop(): void {
    this.stopRequested = true;
  }

  /** True while a sweep of this instance is running. */
  isRunning(): boolean {
    return this.running > 0;
  }

  /** Resolves when no sweep of this instance is running (at once when none is). */
  whenIdle(): Promise<void> {
    return this.running === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          this.idleWaiters.push(resolve);
        });
  }

  async releaseParkedWorktrees(request: unknown): Promise<ReleaseParkedWorktreesResult> {
    this.running += 1;
    try {
      return await this.sweep(request);
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    } finally {
      this.running -= 1;
      if (this.running === 0) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  }

  private async sweep(request: unknown): Promise<ReleaseParkedWorktreesResult> {
    const config = parseParkReleaseConfig(request, this.deps.isProxy);
    if (!config.ok) {
      return { outcome: 'refused', reason: 'invalid-input' };
    }
    const nowIso = config.nowIso ?? this.deps.now?.() ?? new Date().toISOString();
    const listed = await this.call(() => this.deps.runRepo.list());
    const items = listed.ok ? this.list(listed.value, MAX_RUNS) : null;
    if (items === null) {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    const released: WorktreeReleasedFact[] = [];
    const refused: ReleaseRefusal[] = [];
    const skipped: { runId: string; reason: WorktreeReleaseSkipReason }[] = [];
    let candidates = 0;
    let stoppedAtDeadline = false;
    let stopped = false;
    let examined = 0;
    let cappedAtExamined = false;
    for (const item of items) {
      if (candidates >= config.maxReleases) {
        break;
      }
      if (this.stopRequested) {
        stopped = true;
        break;
      }
      if (config.deadlineAtMs !== null && Date.now() >= config.deadlineAtMs) {
        stoppedAtDeadline = true;
        break;
      }
      const read = readLaneRunRecord(item);
      if (!read.ok) {
        // An unreadable record is examined work too: it counts toward the cap.
        if (examined >= config.maxExamined) {
          cappedAtExamined = true;
          break;
        }
        examined += 1;
        refused.push({ runId: UNREADABLE_RUN, reason: 'record-malformed' });
        continue;
      }
      const run = read.record;
      if (run.parked === null) {
        continue;
      }
      // A run examined costs store reads and may cost a push: bound the examined runs, not only the releases.
      if (examined >= config.maxExamined) {
        cappedAtExamined = true;
        break;
      }
      examined += 1;
      const verdict = await this.releaseOne(run, nowIso, config.graceMinutes, config.dryRun);
      if (verdict.kind === 'released') {
        released.push(verdict.fact);
        candidates += 1;
      } else if (verdict.kind === 'refused') {
        refused.push({
          runId: run.runId,
          reason: verdict.reason,
          ...(verdict.branchName === undefined ? {} : { branchName: verdict.branchName }),
          ...(verdict.patchPath === undefined ? {} : { patchPath: verdict.patchPath }),
        });
      } else {
        skipped.push({ runId: run.runId, reason: verdict.reason });
        candidates += verdict.reason === 'dry-run' ? 1 : 0;
      }
    }
    return { outcome: 'completed', dryRun: config.dryRun, released, refused, skipped, ...(stoppedAtDeadline ? { stoppedAtDeadline: true as const } : {}), ...(stopped ? { stopped: true as const } : {}), ...(cappedAtExamined ? { cappedAtExamined: true as const } : {}) };
  }

  /** One run, start to finish. Never throws. */
  private async releaseOne(run: LaneRunRecord, nowIso: string, graceMinutes: number, dryRun: boolean): Promise<Verdict> {
    try {
      const parked = await this.readParkedAt(run);
      if (parked.kind === 'verdict') {
        return parked.verdict;
      }
      const grace = checkParkReleaseGrace(parked.parkedAtIso, nowIso, graceMinutes);
      if (!grace.ok) {
        return refuse('record-malformed');
      }
      if (!grace.elapsed) {
        return skip('within-grace');
      }
      const prepared = await this.prepare(run, parked.parkedAtIso, nowIso);
      if (prepared.kind === 'verdict') {
        return prepared.verdict;
      }
      return await this.release(prepared.context, dryRun);
    } catch {
      return refuse('store-unreadable');
    }
  }

  /** The run's journal state must be `parked`; returns when the current park began. */
  private async readParkedAt(
    run: LaneRunRecord,
  ): Promise<{ readonly kind: 'ok'; readonly parkedAtIso: string } | { readonly kind: 'verdict'; readonly verdict: Verdict }> {
    if (!LANE_RUN_ID_PATTERN.test(run.runId)) {
      return { kind: 'verdict', verdict: refuse('record-malformed') };
    }
    const raw = await this.call(() => this.deps.runJournal.listForRun(run.runId));
    if (!raw.ok) {
      return { kind: 'verdict', verdict: refuse(raw.reason) };
    }
    const items = this.list(raw.value, MAX_LIST);
    if (items === null) {
      return { kind: 'verdict', verdict: refuse('store-unreadable') };
    }
    const entries: LaneRunJournalEntryRecord[] = [];
    for (const item of items) {
      const read = readLaneRunJournalEntry(item);
      if (!read.ok) {
        return { kind: 'verdict', verdict: refuse('record-malformed') };
      }
      entries.push(read.entry);
    }
    if (laneRunJournalState(entries, run.runId) !== 'parked') {
      return { kind: 'verdict', verdict: skip('not-parked') };
    }
    const parkedAtIso = parkedAtIsoOf(entries, run.runId);
    return parkedAtIso === null
      ? { kind: 'verdict', verdict: refuse('record-malformed') }
      : { kind: 'ok', parkedAtIso };
  }

  /** Attempts, reservations, clone and the run branch; a run with a live attempt is skipped. */
  private async prepare(
    run: LaneRunRecord,
    parkedAtIso: string,
    nowIso: string,
  ): Promise<{ readonly kind: 'ready'; readonly context: RunContext } | { readonly kind: 'verdict'; readonly verdict: Verdict }> {
    const branch = parkReleaseBranchFor(run.runId, run.branchName);
    if (!branch.ok) {
      return { kind: 'verdict', verdict: refuse('record-malformed') };
    }
    const attempts = await this.readAttempts(run);
    if (attempts.kind === 'verdict') {
      return attempts;
    }
    const attempt = attempts.latest;
    const recordedHost = attempt === null ? null : conductedRunnerOf(attempt);
    if (attempt === null || recordedHost === null || !attempt.worktreePath.startsWith('/')) {
      return { kind: 'verdict', verdict: refuse('no-worktree') };
    }
    const deps = this.deps;
    if (deps.profileRead === undefined) {
      return { kind: 'verdict', verdict: refuse('not-configured') };
    }
    const profileRead = deps.profileRead;
    const workOrder = await this.call(() => deps.workOrderRepo.findWorkOrderById(run.workOrderId));
    if (!workOrder.ok) {
      return { kind: 'verdict', verdict: refuse(workOrder.reason) };
    }
    const projectId = this.record(workOrder.value)?.['projectId'];
    if (typeof projectId !== 'string' || this.record(workOrder.value)?.['id'] !== run.workOrderId) {
      return { kind: 'verdict', verdict: refuse('record-malformed') };
    }
    const profile = await this.call(() => profileRead.readProjectProfile(projectId));
    if (!profile.ok) {
      return { kind: 'verdict', verdict: refuse(profile.reason) };
    }
    const defaultBranch = this.record(profile.value)?.['defaultBranch'];
    if (defaultBranch !== undefined && defaultBranch !== null && typeof defaultBranch !== 'string') {
      return { kind: 'verdict', verdict: refuse('record-malformed') };
    }
    if (isProtectedParkBranchName(branch.branchName, typeof defaultBranch === 'string' ? defaultBranch : null)) {
      return { kind: 'verdict', verdict: refuse('protected-branch') };
    }
    const clone = this.record(this.record(this.record(profile.value)?.['clones'])?.[recordedHost.hostName ?? '']);
    const clonePath = clone?.['path'];
    const worktreeRoot = clone?.['worktreeRoot'];
    if (typeof clonePath !== 'string' || !clonePath.startsWith('/') || typeof worktreeRoot !== 'string' || !worktreeRoot.startsWith('/')) {
      return { kind: 'verdict', verdict: refuse('record-malformed') };
    }
    const own = ownLaneOf(attempt, deps.laneRepository, {
      clonePath, worktreeRoot, branchName: branch.branchName, repositoryAddress: this.record(profile.value)?.['repository'], recordedHost,
    });
    if (own.kind === 'refused') {
      return { kind: 'verdict', verdict: refuse(own.reason) };
    }
    return {
      kind: 'ready',
      context: {
        ...(own.kind === 'own' ? { ownLane: own.lane } : {}),
        run,
        attempt,
        recordedHost,
        clonePath,
        worktreeRoot,
        branchName: branch.branchName,
        projectId,
        defaultBranch: typeof defaultBranch === 'string' ? defaultBranch : null,
        parkedAtIso,
        nowIso,
      },
    };
  }

  /**
   * The run's newest attempt that exists; a verdict when any attempt of the
   * work order is not settled or holds a reservation, or a read failed.
   */
  private async readAttempts(
    run: LaneRunRecord,
  ): Promise<{ readonly kind: 'ok'; readonly latest: AttemptRecord | null } | { readonly kind: 'verdict'; readonly verdict: Verdict }> {
    const raw = await this.call(() => this.deps.attemptRepo.listAttemptsByWorkOrder(run.workOrderId));
    if (!raw.ok) {
      return { kind: 'verdict', verdict: refuse(raw.reason) };
    }
    const items = this.list(raw.value, MAX_LIST);
    if (items === null) {
      return { kind: 'verdict', verdict: refuse('store-unreadable') };
    }
    const byId = new Map<string, AttemptRecord>();
    for (const item of items) {
      const read = readAttemptRecord(item);
      if (!read.ok || read.record.workOrderId !== run.workOrderId || byId.has(read.record.id)) {
        return { kind: 'verdict', verdict: refuse('record-malformed') };
      }
      byId.set(read.record.id, read.record);
    }
    for (const attempt of byId.values()) {
      if (attempt.state !== 'ended' && attempt.state !== 'cancelled' && attempt.state !== 'collected') {
        return { kind: 'verdict', verdict: skip('live-attempt') };
      }
    }
    const reservations = await this.call(() => this.deps.executionJournal.listActiveReservations());
    if (!reservations.ok) {
      return { kind: 'verdict', verdict: refuse(reservations.reason) };
    }
    const reserved = this.list(reservations.value, MAX_LIST);
    if (reserved === null) {
      return { kind: 'verdict', verdict: refuse('store-unreadable') };
    }
    for (const item of reserved) {
      const read = readCapacityReservationRecord(item);
      if (!read.ok) {
        return { kind: 'verdict', verdict: refuse('record-malformed') };
      }
      if (byId.has(read.record.attemptId)) {
        return { kind: 'verdict', verdict: skip('live-attempt') };
      }
    }
    let latest: AttemptRecord | null = null;
    for (const attemptId of run.attemptIds) {
      latest = byId.get(attemptId) ?? latest;
    }
    return { kind: 'ok', latest };
  }

  private async release(context: RunContext, dryRun: boolean): Promise<Verdict> {
    const { run, attempt, branchName } = context;
    const { workspace, remote } = this.deps;
    if (
      workspace === undefined ||
      typeof workspace.inspectWorktreeForRemoval !== 'function' ||
      typeof workspace.removeWorktree !== 'function' ||
      remote?.pushBranch === undefined ||
      remote.readRemoteBranchHead === undefined ||
      workspace.archiveWorktreeHead === undefined ||
      (this.deps.laneArchive !== null && typeof this.deps.laneArchive?.archiveLane !== 'function')
    ) {
      return refuse('not-configured');
    }
    const archiving = this.deps.laneArchive !== null;
    if (archiving && this.deps.savedEdits === undefined) {
      return refuse('not-configured');
    }
    const first = await this.inspect(context);
    // With the archive switched off again too: a release begun while it was on may have left the worktree without its edits.
    if (!dryRun) {
      const setAside = first.kind === 'unknown' && first.laneReason === 'lane-set-aside';
      if ((first.kind === 'gone' || setAside) && context.ownLane !== undefined) {
        // Every sweep asks again, so a release that did not happen after a removal is made up for here. The same call
        // puts a folder back that a stopped removal set aside; the next sweep then finds it at its path.
        const kept = await releaseOwnLane(context.ownLane, ownLaneCall);
        if (kept !== null) {
          return refuseLane(kept);
        }
      }
      const earlier = await this.settleEarlierRelease(context, first);
      if (earlier !== null) {
        return earlier;
      }
    }
    if (first.kind === 'gone') {
      return skip('already-gone');
    }
    if (first.kind === 'unknown') {
      return first.laneReason === undefined ? refuse('store-unreadable') : refuseLane(first.laneReason);
    }
    const before = this.refusalOf(first.facts, branchName);
    if (before !== null) {
      return refuse(before);
    }
    const head = first.facts.head;
    const dirty = first.facts.tracked > 0 || (archiving && first.facts.untracked > 0);
    if (first.facts.unmerged > 0 || (first.facts.untracked > 0 && !archiving)) {
      // A conflict cannot be rebuilt from a patch; without an archive, untracked files keep the worktree too.
      return refuse('patch-failed');
    }
    if (
      dirty &&
      (typeof this.deps.savedEdits?.registerForcedFiles !== 'function' ||
        typeof this.deps.savedEdits.readStagedDifference !== 'function' ||
        workspace.preserveWorktreeEdits === undefined ||
        workspace.verifySavedPatch === undefined ||
        workspace.verifySavedPatchExact === undefined)
    ) {
      return refuse('not-configured');
    }
    if (context.ownLane !== undefined) {
      // Everything below reads the lane's commits in the clone.
      const unsecured = await secureOwnLane(context.ownLane, head, dryRun, ownLaneCall);
      if (unsecured !== null) {
        return refuseLane(unsecured);
      }
    }
    if (dryRun) {
      return skip('dry-run');
    }
    const archive = await this.archive(context, head);
    if (archive !== null) {
      return refuse(archive);
    }
    const pushed = await this.pushAndVerify(context, head);
    if (pushed !== null) {
      return refuse(pushed);
    }
    // Every read of the run and its journal comes before anything touches the worktree.
    if (!(await this.stillParked(context))) {
      return refuse('state-changed');
    }
    // The last point before anything destructive: a stop asked for until now leaves the tree untouched.
    if (this.stopRequested) {
      return refuse('stopped');
    }
    let patchPath: string | null = null;
    if (dirty) {
      const saved = await this.savePatch(context);
      if (saved.kind === 'refused') {
        return refuse(saved.reason);
      }
      patchPath = saved.patchPath;
    }
    const laneArchive = await this.archiveLane(context, head, patchPath);
    if (laneArchive !== null) {
      return refuse(laneArchive);
    }
    const fact: WorktreeReleasedFact = {
      runId: run.runId,
      attemptId: attempt.id,
      worktreePath: attempt.worktreePath,
      branchName,
      headSha: head,
      patchPath,
      releasedAtIso: context.nowIso,
    };
    const failure = await this.clearAndRemove(context, fact, archiving);
    if (failure !== null) {
      return failure;
    }
    if (await this.journalFact(context, fact)) {
      if (context.ownLane !== undefined) {
        // After the fact, which a resume needs. When it does not happen, the next sweep finds the folder gone and asks again.
        await releaseOwnLane(context.ownLane, ownLaneCall);
      }
      return { kind: 'released', fact };
    }
    // The tree is gone and the branch is pushed: name them, so the fact can be written by hand.
    return { kind: 'refused', reason: 'journal-failed', branchName, patchPath };
  }

  /** The steps that change the worktree, up to its removal; null once it is gone. */
  private async clearAndRemove(context: RunContext, fact: WorktreeReleasedFact, archiving: boolean): Promise<Verdict | null> {
    if (fact.patchPath === null) {
      return this.removeUnchanged(context, fact.headSha, archiving);
    }
    if (!(await this.patchIsExact(context, fact.patchPath))) {
      return refuse('patch-failed');
    }
    if (!(await this.journalFact(context, fact, WORKTREE_RELEASE_INTENT_VERSION))) {
      return refuse('release-unrecorded');
    }
    // Saving and archiving take minutes, so the run and the stop are read again. After the intent, not before it: a
    // resume that reads the journal from here on is refused, and one that has already left the park shows in these reads.
    const late = await this.lateRefusal(context);
    if (late !== null) {
      return refuse((await this.journalFact(context, fact, WORKTREE_RELEASE_UNDONE_VERSION)) ? late : 'release-unfinished');
    }
    const uncleared = await this.clearEdits(context, fact.patchPath);
    if (uncleared?.kind === 'refused' && uncleared.reason === 'state-changed') {
      // The worktree moved past the saved patch, so nothing was taken out of it: there is nothing to put back.
      return (await this.journalFact(context, fact, WORKTREE_RELEASE_UNDONE_VERSION)) ? uncleared : refuse('release-unfinished');
    }
    const failure = uncleared ?? (await this.removeCleared(context, fact.headSha));
    // A reverse patch or removal that did not succeed or answer may still be running: the next sweep looks at what it left.
    if (failure === null || (failure.kind === 'refused' && (failure.reason === 'reset-failed' || failure.reason === 'remove-unknown'))) {
      return failure;
    }
    return (await this.putBack(context, fact, await this.inspect(context))) ? failure : refuse('release-unfinished');
  }

  /** Remove a clean tree: no edit is taken out, so there is nothing to begin or to put back. */
  private async removeUnchanged(context: RunContext, head: string, archiving: boolean): Promise<Verdict | null> {
    // Archiving takes minutes, so the run and the stop are read again.
    const late = archiving ? await this.lateRefusal(context) : null;
    return late === null ? this.removeCleared(context, head) : refuse(late);
  }

  private async lateRefusal(context: RunContext): Promise<'state-changed' | 'stopped' | null> {
    if (!(await this.stillParked(context))) {
      return 'state-changed';
    }
    return this.stopRequested ? 'stopped' : null;
  }

  /** Take the saved edits out of the worktree; a refusal, or null when nothing of the patch is left in it. */
  private async clearEdits(context: RunContext, patchPath: string): Promise<Verdict | null> {
    // The patch is compared once more as the last step before the edits are taken out.
    if (!(await this.patchIsExact(context, patchPath))) {
      return refuse('state-changed');
    }
    const request = { worktreePath: context.attempt.worktreePath, patchPath, recordedHost: context.recordedHost };
    const reverted = await this.call(async () => this.deps.savedEdits?.revertSavedPatch(request));
    const answer = reverted.ok ? this.record(reverted.value) : null;
    if (answer?.['outcome'] === 'applied') {
      return null;
    }
    return refuse(answer?.['reason'] === 'patch-does-not-apply' ? 'state-changed' : 'reset-failed');
  }

  /** The last reads and the removal itself; null when the worktree is gone. */
  private async removeCleared(context: RunContext, head: string): Promise<Verdict | null> {
    const { attempt, recordedHost, clonePath, branchName } = context;
    const { workspace } = this.deps;
    if (workspace === undefined) {
      return refuse('not-configured');
    }
    // The last two reads, adjacent and immediately before the removal: the remote
    // branch must still show the head, and the worktree must still be that head, clean.
    const remoteNow = await this.remoteShows(context, head, 'remote-moved', 'remote-unverified');
    if (remoteNow !== null) {
      return refuse(remoteNow);
    }
    const second = await this.inspect(context);
    if (second.kind !== 'inspected') {
      return refuse('store-unreadable');
    }
    const after = this.refusalOf(second.facts, branchName);
    if (after !== null) {
      return refuse(after);
    }
    if (
      second.facts.head !== head ||
      second.facts.tracked + second.facts.untracked + second.facts.unmerged > 0 ||
      second.facts.lastActivityIso === null
    ) {
      return refuse('state-changed');
    }
    const lastActivityIso = second.facts.lastActivityIso;
    const removed = await this.call(() =>
      workspace.removeWorktree({
        repositoryRoot: clonePath,
        worktreeRoot: context.worktreeRoot,
        worktreePath: attempt.worktreePath,
        expectedHead: head,
        expectedBranch: branchName,
        expectedLastActivityIso: lastActivityIso,
        recordedHost,
        manifest: { kind: 'force-unsealed', attemptId: attempt.id, approvalReference: ARCHIVE_REF_APPROVAL },
        ...laneRepositoryOf(context),
      }),
      context.ownLane === undefined ? undefined : OWN_LANE_CALL_TIMEOUT_MS,
    );
    if (!removed.ok) {
      return refuse('remove-unknown');
    }
    const result = this.record(removed.value);
    if (result?.['outcome'] === 'refused') {
      return refuse('remove-refused');
    }
    return result?.['outcome'] === 'removed' && typeof result['branchTip'] === 'string' && COMMIT_HEX.test(result['branchTip'])
      ? null
      : refuse('remove-unknown');
  }

  /**
   * Settle a release an earlier sweep began and did not end: a worktree that is gone gets its missing fact, one that
   * stands gets its edits back. Without `savedEdits` a release with a saved patch stays unfinished, whether its edits
   * are out or still there.
   * Null when there is none.
   */
  private async settleEarlierRelease(context: RunContext, now: Inspection): Promise<Verdict | null> {
    const { executionJournal } = this.deps;
    const listed = await this.call(async () => executionJournal.listJournalEntriesForAttempt(context.attempt.id));
    const items = listed.ok ? snapshotWorktreeJournal(listed.value, this.deps.isProxy) : null;
    if (items === null) {
      return refuse('store-unreadable');
    }
    const begun = unfinishedWorktreeReleaseOf(items, context.run.runId);
    if (begun === null) {
      return null;
    }
    if (begun === 'refused') {
      return refuse('record-malformed');
    }
    if (now.kind === 'gone') {
      return (await this.journalFact(context, begun))
        ? { kind: 'released', fact: begun }
        : { kind: 'refused', reason: 'journal-failed', branchName: begun.branchName, patchPath: begun.patchPath };
    }
    return refuse((await this.putBack(context, begun, now)) ? 'release-put-back' : 'release-unfinished');
  }

  /**
   * Leave the saved edits in the worktree, as before its release began, and journal that. False, with the intent left
   * open, when it is not at the release's HEAD, the edits are neither wholly there nor can be applied, or the forced
   * files among them cannot be registered.
   */
  private async putBack(context: RunContext, fact: WorktreeReleasedFact, now: Inspection): Promise<boolean> {
    if (now.kind !== 'inspected' || now.facts.head !== fact.headSha || now.facts.branch !== fact.branchName) {
      return false;
    }
    if (fact.patchPath !== null && !(await this.restoreSavedEdits(context, fact.patchPath, now.facts))) {
      return false;
    }
    return this.journalFact(context, fact, WORKTREE_RELEASE_UNDONE_VERSION);
  }

  /** Apply the saved patch unless its edits are there, then register its forced files; false when either did not happen. */
  private async restoreSavedEdits(context: RunContext, patchPath: string, facts: Inspected): Promise<boolean> {
    const { workspace, savedEdits } = this.deps;
    const request = { worktreePath: context.attempt.worktreePath, patchPath, recordedHost: context.recordedHost };
    const checked = await this.call(async () => workspace?.verifySavedPatch?.call(workspace, request));
    const there = checked.ok && checked.value === true;
    // A clean tree holds no saved edit git knows of, so the patch is applied without relying on the check alone.
    const clean = facts.tracked + facts.untracked + facts.unmerged === 0;
    if (clean || !there) {
      const applied = await this.call(async () => savedEdits?.applySavedPatch(request));
      const answer = applied.ok ? this.record(applied.value) : null;
      // Ignored files that were applied and never registered leave the tree reading as clean: the patch passes the
      // check and does not apply a second time.
      if (answer?.['outcome'] !== 'applied' && !(there && answer?.['reason'] === 'patch-does-not-apply')) {
        return false;
      }
    }
    const registered = await this.call(async () => savedEdits?.registerForcedFiles(request));
    return registered.ok && this.record(registered.value)?.['outcome'] === 'registered';
  }

  private refusalOf(facts: Inspected, branchName: string): WorktreeReleaseRefusalReason | null {
    if (facts.branch === null) {
      return 'detached';
    }
    if (facts.branch !== branchName) {
      return 'branch-mismatch';
    }
    if (facts.locked) {
      return 'locked';
    }
    return facts.busy ? 'busy' : null;
  }

  private async inspect(context: RunContext): Promise<Inspection> {
    const { workspace } = this.deps;
    if (workspace === undefined) {
      return { kind: 'unknown' };
    }
    const raw = await this.call(() =>
      workspace.inspectWorktreeForRemoval.call(workspace, {
        repositoryRoot: context.clonePath,
        worktreePath: context.attempt.worktreePath,
        defaultRef: 'origin/main',
        recordedHost: context.recordedHost,
        ...laneRepositoryOf(context),
      }),
    );
    const result = raw.ok ? this.record(raw.value) : null;
    if (result === null) {
      return { kind: 'unknown' };
    }
    if (context.ownLane !== undefined && (result['outcome'] === 'refused' || result['outcome'] === 'unknown')) {
      return result['reason'] === 'lane-folder-missing'
        ? { kind: 'gone' }
        : { kind: 'unknown', laneReason: ownLaneReason({ outcome: result['outcome'], reason: result['reason'] }) };
    }
    if (result['outcome'] === 'refused') {
      return result['reason'] === 'not-a-linked-worktree' ? { kind: 'gone' } : { kind: 'unknown' };
    }
    const facts = result['outcome'] === 'inspected' ? this.record(result['facts']) : null;
    const status = this.record(facts?.['status']);
    const activity = this.record(facts?.['lastActivity']);
    const operations = this.list(facts?.['inProgressOperations'], MAX_LIST);
    if (facts === null || status === null || activity === null || operations === null) {
      return { kind: 'unknown' };
    }
    const { head, branch, locked, processInside } = facts;
    const { tracked, untracked, unmerged } = status;
    if (
      typeof head !== 'string' ||
      !COMMIT_HEX.test(head) ||
      (branch !== null && typeof branch !== 'string') ||
      typeof locked !== 'boolean' ||
      !isCount(tracked) ||
      !isCount(untracked) ||
      !isCount(unmerged) ||
      typeof activity['unknown'] !== 'boolean' ||
      (activity['iso'] !== null && typeof activity['iso'] !== 'string') ||
      (processInside !== undefined && processInside !== null && typeof processInside !== 'boolean')
    ) {
      return { kind: 'unknown' };
    }
    return {
      kind: 'inspected',
      facts: {
        head,
        branch: branch as string | null,
        locked,
        busy:
          operations.length > 0 ||
          activity['unknown'] === true ||
          activity['iso'] === null ||
          (processInside !== undefined && processInside !== false),
        tracked,
        untracked,
        unmerged,
        lastActivityIso: activity['iso'],
      },
    };
  }

  /** GCW5's local archive: HEAD is published, patch-equivalent, or now under `refs/archive/`. */
  private async archive(context: RunContext, head: string): Promise<WorktreeReleaseRefusalReason | null> {
    const { workspace } = this.deps;
    const archiveFn = workspace?.archiveWorktreeHead;
    if (workspace === undefined || archiveFn === undefined) {
      return 'not-configured';
    }
    const raw = await this.call(() =>
      archiveFn.call(workspace, {
        repositoryRoot: context.clonePath,
        runId: context.run.runId,
        head,
        defaultRef: 'origin/main',
        writeRef: true,
        recordedHost: context.recordedHost,
      }),
    );
    const result = raw.ok ? this.record(raw.value) : null;
    const outcome = result?.['outcome'];
    if (outcome === 'published' || outcome === 'patch-equivalent') {
      return null;
    }
    if (outcome === 'archived' && typeof result?.['ref'] === 'string' && result['ref'].startsWith('refs/archive/')) {
      return null;
    }
    return outcome === 'refused' || outcome === 'unpublished' ? 'archive-refused' : 'archive-unknown';
  }

  /** Archive the worktree's full state when an archive is configured; null when it is saved and proven, or there is none. */
  private async archiveLane(context: RunContext, head: string, patchPath: string | null): Promise<WorktreeReleaseRefusalReason | null> {
    const { laneArchive } = this.deps;
    if (laneArchive === null) {
      return null;
    }
    const { run, attempt } = context;
    const raw = await this.call(() =>
      laneArchive.archiveLane({
        runId: run.runId,
        workOrderId: run.workOrderId,
        attemptId: attempt.id,
        parkedReason: run.parked?.reason ?? null,
        repositoryRoot: context.clonePath,
        worktreeRoot: context.worktreeRoot,
        worktreePath: attempt.worktreePath,
        expectedHead: head,
        briefPath: attempt.briefPackagePath ?? null,
        restore: { patchPath },
        nowIso: context.nowIso,
        recordedHost: context.recordedHost,
        ...laneRepositoryOf(context),
      }),
    );
    const answer = raw.ok ? this.record(raw.value) : null;
    const outcome = answer?.['outcome'];
    if (outcome === 'archived' && typeof answer?.['location'] === 'string' && answer['location'] !== '') {
      return null;
    }
    return outcome === 'refused' ? 'lane-archive-refused' : 'lane-archive-unknown';
  }

  /** Push HEAD to the run branch (never forced), then read the remote back and require it to equal HEAD. */
  private async pushAndVerify(context: RunContext, head: string): Promise<WorktreeReleaseRefusalReason | null> {
    const { remote } = this.deps;
    const push = remote?.pushBranch;
    if (remote === undefined || push === undefined) {
      return 'not-configured';
    }
    const pushed = await this.call(() =>
      push.call(remote, {
        repositoryRoot: context.clonePath,
        worktreePath: context.attempt.worktreePath,
        headSha: head,
        branchName: context.branchName,
        defaultBranch: context.defaultBranch,
        projectId: context.projectId,
        recordedHost: context.recordedHost,
      }),
    );
    if (!pushed.ok || this.record(pushed.value)?.['outcome'] !== 'pushed') {
      return 'push-failed';
    }
    return this.remoteShows(context, head, 'origin-unverified', 'origin-unverified');
  }

  /**
   * Read the remote branch back: null only when it equals `head`. `moved` is
   * the refusal for a readable answer that differs (or no branch), `unverified`
   * for an answer that could not be read.
   */
  private async remoteShows(
    context: RunContext,
    head: string,
    moved: WorktreeReleaseRefusalReason,
    unverified: WorktreeReleaseRefusalReason,
  ): Promise<WorktreeReleaseRefusalReason | null> {
    const { remote } = this.deps;
    const read = remote?.readRemoteBranchHead;
    if (remote === undefined || read === undefined) {
      return 'not-configured';
    }
    const remoteHead = await this.call(() =>
      read.call(remote, {
        repositoryRoot: context.clonePath,
        branchName: context.branchName,
        projectId: context.projectId,
        recordedHost: context.recordedHost,
      }),
    );
    const answer = remoteHead.ok ? this.record(remoteHead.value) : null;
    if (answer?.['outcome'] !== 'read') {
      return unverified;
    }
    return answer['headSha'] === head ? null : moved;
  }

  /**
   * Save the worktree's CURRENT edits as a verified patch. The adapter never
   * overwrites a patch, so an existing one (the park-time patch) may be older
   * than the worktree: one that differs is never relied on and the current state
   * goes to the next free sibling name (at most 8). One that is byte for byte
   * the current state is taken instead, so a sweep that keeps refusing the run
   * does not use up the names.
   */
  private async savePatch(
    context: RunContext,
  ): Promise<{ readonly kind: 'saved'; readonly patchPath: string } | { readonly kind: 'refused'; readonly reason: WorktreeReleaseRefusalReason }> {
    const { workspace } = this.deps;
    const preserve = workspace?.preserveWorktreeEdits;
    const verify = workspace?.verifySavedPatch;
    if (workspace === undefined || preserve === undefined || verify === undefined) {
      return { kind: 'refused', reason: 'not-configured' };
    }
    const worktreePath = context.attempt.worktreePath;
    const recordedHost = context.recordedHost;
    // Asked before a name is taken: such a worktree is kept, with nothing saved and nothing journalled.
    const difference = await this.call(async () => this.deps.savedEdits?.readStagedDifference({ worktreePath, recordedHost }));
    if (!difference.ok || this.record(difference.value)?.['outcome'] !== 'none') {
      return { kind: 'refused', reason: 'patch-failed' };
    }
    const base = worktreePath + '.' + context.attempt.id;
    let patchPath: string | null = null;
    for (let n = 0; n <= MAX_PATCH_SIBLINGS && patchPath === null; n += 1) {
      const candidate = n === 0 ? base + PARK_PATCH_SUFFIX : base + '.' + String(n) + PARK_PATCH_SUFFIX;
      const preserved = await this.call(() => preserve.call(workspace, { worktreePath, patchPath: candidate, recordedHost }));
      const result = preserved.ok ? this.record(preserved.value) : null;
      if (result?.['outcome'] === 'preserved') {
        const verified = await this.call(() => verify.call(workspace, { worktreePath, patchPath: candidate, recordedHost }));
        if (!verified.ok || verified.value !== true) {
          return { kind: 'refused', reason: 'patch-failed' };
        }
        patchPath = candidate;
      } else if (!(result?.['outcome'] === 'refused' && result['reason'] === 'destination-exists')) {
        return { kind: 'refused', reason: 'patch-failed' };
      } else if (await this.patchIsExact(context, candidate)) {
        patchPath = candidate;
      }
    }
    if (patchPath === null) {
      // Every name is taken: keep the worktree rather than clear it unsaved.
      return { kind: 'refused', reason: 'patch-failed' };
    }
    return { kind: 'saved', patchPath };
  }

  /** The saved patch equals, byte for byte, what the worktree would be saved as right now. */
  private async patchIsExact(context: RunContext, patchPath: string): Promise<boolean> {
    const { workspace } = this.deps;
    const request = { worktreePath: context.attempt.worktreePath, patchPath, recordedHost: context.recordedHost };
    const exact = await this.call(async () => workspace?.verifySavedPatchExact?.call(workspace, request));
    return exact.ok && exact.value === true;
  }

  /** The run must still be parked, with the same park and no live attempt. */
  private async stillParked(context: RunContext): Promise<boolean> {
    const raw = await this.call(() => this.deps.runRepo.get(context.run.runId));
    if (!raw.ok || raw.value === null) {
      return false;
    }
    const read = readLaneRunRecord(raw.value);
    if (!read.ok || read.record.parked === null) {
      return false;
    }
    const parked = await this.readParkedAt(read.record);
    if (parked.kind !== 'ok' || parked.parkedAtIso !== context.parkedAtIso) {
      return false;
    }
    const attempts = await this.readAttempts(read.record);
    return attempts.kind === 'ok' && attempts.latest?.id === context.attempt.id;
  }

  private async journalFact(
    context: RunContext,
    fact: WorktreeReleasedFact,
    version: Parameters<typeof formatWorktreeReleasedDetail>[1] = WORKTREE_RELEASED_DETAIL_VERSION,
  ): Promise<boolean> {
    const detail = formatWorktreeReleasedDetail(fact, version);
    if (detail === null) {
      return false;
    }
    const { attempt } = context;
    const entry: ActionJournalEntryRecord = {
      id: [attempt.id, 'collect', version.slice(0, version.indexOf('/')), String(Date.parse(fact.releasedAtIso))].join(':'),
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'collect',
      baseCommit: attempt.baseCommit,
      recordedAtIso: context.nowIso,
      status: 'completed',
      sessionId: null,
      detail,
    };
    const appended = await this.call(() => this.deps.executionJournal.appendJournalEntry(entry));
    return appended.ok;
  }

  /** One outbound call under the deadline; a throw or a timeout is a typed failure. */
  private async call<T>(fn: () => Promise<T>, limit = this.deps.storeCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS): Promise<Called<T>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), limit);
    });
    try {
      const outcome = await Promise.race([fn(), deadline]);
      return outcome === TIMED_OUT ? { ok: false, reason: 'timeout' } : { ok: true, value: outcome };
    } catch {
      return { ok: false, reason: 'store-unreadable' };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** A plain record read once; null for anything else (a Proxy, an accessor, an array, a primitive). */
  private record(raw: unknown): Record<string, unknown> | null {
    const snap = snapshotPlainData(raw, this.deps.isProxy);
    return snap.ok && typeof snap.value === 'object' && snap.value !== null && !Array.isArray(snap.value)
      ? (snap.value as Record<string, unknown>)
      : null;
  }

  /** A dense array read once and bounded; null for a non-array, a hole, an accessor or a lying length. */
  private list(raw: unknown, max: number): readonly unknown[] | null {
    const snap = snapshotPlainData(raw, this.deps.isProxy, { maxArrayLength: max, maxNodes: 2_000_000 });
    return snap.ok && Array.isArray(snap.value) ? (snap.value as readonly unknown[]) : null;
  }
}

/** One call that works on a lane repository, under the deadline of these calls. */
async function ownLaneCall<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), OWN_LANE_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(), late]);
  } finally {
    clearTimeout(timer);
  }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
