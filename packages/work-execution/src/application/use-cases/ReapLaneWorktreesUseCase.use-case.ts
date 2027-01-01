// @generated use-case scaffold — refined for EX-2b, reworked for C2'.
/**
 * ReapLaneWorktreesUseCase: on the operator's explicit request, list or
 * remove the clean worktree of every finished lane run. A candidate is a run
 * whose journal state is `merged` or `stopped`, whose work order is `merged`
 * or `stopped`, whose every attempt is `cancelled` or `collected`, and none
 * of whose attempts holds a reservation. A terminal run whose every attempt
 * is ended or missing, and whose journal has been idle for seven days, is
 * also a candidate, and so is one that has ended or missing attempts beside
 * settled ones, once the grace period has passed; on conductor gc (`archiveUncollected`) its uncollected
 * worktree is removed without `--force-unsealed`, only after a
 * `refs/archive/` ref was written. Anything else is skipped with a reason
 * and never touched.
 *
 * C2': removal goes through `WorkspacePort.inspectWorktreeForRemoval` and
 * `WorkspacePort.removeWorktree`, one run at a time — destructive writes,
 * never parallel. `removeWorktree` is gated on the attempt's sealed artifact
 * manifest: an uncollected or tampered worktree is refused unless the
 * operator passes `forceUnsealed`, and even then the removal consumes a
 * scoped, one-way owner approval (`ActionAuthorizationPort`) and still runs
 * every clean, unlocked, in-progress and bounded-activity check inside the
 * adapter. The branch `fleet/<runId>` is the record of the run and is kept:
 * no branch command is ever issued. A dry run calls no removal and reports
 * the candidates as `removed` with a null tip.
 *
 * Every outbound store, journal, profile, workspace, artifact and
 * authorization call is guarded by a deadline (`storeCallTimeoutMs`) and a
 * `try/catch`: an unreadable read is a typed refusal, never a throw, never a
 * silent skip, and never a guessed empty answer.
 */

import { LANE_DIFF_SECRET_PATTERNS, containsSecretShape } from '@fleet/shared';
import type { ActionJournalEntryRecord, AttemptRecord, AttemptRunnerRecord, WorkOrderRecord } from '../../domain/execution-records.js';
import { attemptManifestCoordinates } from '../../domain/artifact-manifest.js';
import { runCleanupEntry, runCleanupState, type RunCleanupOutcome } from '../../domain/run-cleanup.js';
import { readLaneRunRecord } from '../../domain/entities/LaneRun.js';
import { WorkOrder } from '../../domain/entities/WorkOrder.js';
import {
  readActionJournalEntryRecord,
  readAttemptRecord,
  readCapacityReservationRecord,
} from '../../domain/execution-record-readers.js';
import { isCalendarDateTime, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  laneRunJournalState,
  readLaneRunJournalEntry,
  type LaneRunJournalEntryRecord,
} from '../../domain/lane-run-journal.js';
import { LANE_RUN_ID_PATTERN, type LaneRunRecord } from '../../domain/lane-run-records.js';
import { LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type { ActionAuthorizationPort } from '../ports/out/ActionAuthorizationPort.out-port.js';
import type { AttemptArtifactPort, VerifyArtifactManifestRequest } from '../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneArchivePort } from '../ports/out/LaneArchivePort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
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
import { simpleDeterministicHexDigest } from './PrepareBriefPackageUseCase.use-case.js';
import { journalsForRuns, type RunJournalRunReads } from './run-journal-reads.js';
import type {
  ReapLaneWorktreesPort,
  ReapLaneWorktreesRequest,
  ReapLaneWorktreesResult,
  ReapWorktreeJournalFailureEntry,
  RemovedLaneWorktreeEntry,
} from '../ports/in/ReapLaneWorktreesPort.in-port.js';

/** The reads and writes the reap needs; narrowed so composition supplies only what it has. */
export interface ReapLaneWorktreesDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: RunJournalRunReads;
  readonly executionJournal: Pick<
    ExecutionJournalPort,
    'listActiveReservations' | 'appendJournalEntry' | 'listJournalEntriesForAttempt' | 'listAllJournalEntries'
  >;
  /** Absent: any candidate that needs a clone is refused `not-configured`. */
  readonly profileRead?: ProjectProfileReadPort;
  /**
   * C2'. Absent (or without `inspectWorktreeForRemoval` / `removeWorktree`):
   * a removal is refused `not-configured`.
   */
  readonly workspace?: Pick<WorkspacePort, 'inspectWorktreeForRemoval' | 'removeWorktree' | 'archiveWorktreeHead'> &
    Partial<
      Pick<
        WorkspacePort,
        'bundleWorktreeHead' | 'listWorktrees' | 'preserveWorktreeEdits' | 'verifySavedPatch' | 'resetWorktreeToHead' | 'removeUntrackedFiles'
      >
    >;
  /** C2': the fail-closed artifact-manifest check for `--force-unsealed`. */
  readonly attemptArtifact?: Pick<AttemptArtifactPort, 'checkArtifactManifestForRemoval'>;
  /** C2': the scoped owner approval for `--force-unsealed`. */
  readonly actionAuthorization?: Pick<ActionAuthorizationPort, 'authorizeUnsealedWorktreeRemoval'>;
  /**
   * C2': Required. Absent at runtime (an untyped caller): every removal
   * candidate is refused `not-configured`; nothing is removed.
   */
  readonly runnerForAttempt: RunnerForAttemptPort;
  /** F129: infrastructure digest of the one-way intent; the pure fallback is used when absent. */
  readonly computeDigest?: (content: string) => string;
  /** Clock override; production uses the system clock. */
  readonly now?: () => string;
  /**
   * The grace-period reap of a clean, terminal, never-published run: absent means the
   * rule is off and such a run keeps being refused `unpublished-work-recent`.
   */
  readonly graceReap?: GraceReapConfig;
  /**
   * Archives and proves a stopped run's full state before its worktree is removed. Null is the installation's explicit
   * "no lane archive"; left out by mistake, a stopped run's worktree is kept as `not-configured`.
   */
  readonly laneArchive: LaneArchivePort | null;
  /** Needed for an attempt whose record names a repository of its own; absent, its folder is kept as `not-configured`. */
  readonly laneRepository?: OwnLaneCleanupPort;
  /** The open-PR check the grace reap requires: absent refuses the grace reap `not-configured`. */
  readonly forgeRead?: Pick<ForgeReadPort, 'listOpenPullRequestHeads'>;
  /** C2': the deadline of one outbound store/journal/workspace call. Default 15 s. */
  readonly storeCallTimeoutMs?: number;
}

/** A finished run whose folder is still registered more than `OVERDUE_FOLDER_MS` after the run ended. */
export interface OverdueWorktreeEntry {
  readonly runId: string;
  readonly projectId: string;
  /** This pass's refusal or skip code, or `remembered-refusal` when the request's `skipRunIds` passed over the run. */
  readonly reason: string;
}

/**
 * The reap's answer plus the finished runs of this pass whose folder is overdue. `overdue` is present only when
 * there are any. A run whose clone could not be listed is not counted: its folder is not known to exist.
 */
export type ReapLaneWorktreesReport = ReapLaneWorktreesResult & { readonly overdue?: readonly OverdueWorktreeEntry[] };

/** A finished run's folder is overdue this long after the run ended (24 hours). */
export const OVERDUE_FOLDER_MS = 24 * 60 * 60 * 1000;

/** The grace-period reap's configuration. */
export interface GraceReapConfig {
  /** How long a run must have been terminal before its unpublished HEAD is bundled and removed (default 72 hours). */
  readonly graceMs?: number;
  /** Absolute directory the bundles are written to; default `<dirname(clone)>/../worktree-bundles`. */
  readonly bundleDir?: string;
  /** Extra absolute directories (the policy's extra cleanup roots) the bundle directory may never equal, lie inside or contain. */
  readonly protectedRoots?: readonly string[];
}

/** The default grace since a run became terminal (72 hours). */
export const DEFAULT_GRACE_REAP_MS = 72 * 60 * 60 * 1000;

/**
 * How long a stopped run waits when its full state is archived before the removal: the archive replaces the longer
 * waits, and one hour is left for a second look at a run that was just stopped.
 */
export const ARCHIVED_STOP_WAIT_MS = 60 * 60 * 1000;

/** The default deadline of one outbound call. */
const DEFAULT_STORE_CALL_TIMEOUT_MS = 15_000;

/** The default deadline of the bundle call: it packs, verifies and moves, so it does not share the budget of one read. */
const DEFAULT_BUNDLE_CALL_TIMEOUT_MS = 60_000;

/** The default deadline of one lane archive: many git commands, and a proof of the result. */
const DEFAULT_LANE_ARCHIVE_CALL_TIMEOUT_MS = 150_000;

/** The fixed codes a bundle answer may carry into a refusal; any other text is dropped. */
const BUNDLE_REASON_CODES: ReadonlySet<string> = new Set([
  'invalid-request',
  'head-mismatch',
  'no-executor',
  'git-unanswered',
  'dir-unresolved',
  'dir-not-made',
  'existing-not-verified',
  'nothing-to-save',
  'not-created',
  'not-verified',
  'not-moved',
]);

/** The one whole-journal read may legitimately take longer than one per-attempt call. */
const SWEEP_JOURNAL_READ_TIMEOUT_MS = 120_000;

/** The largest whole-journal entry list one sweep may index before it is refused. */
const MAX_ALL_JOURNAL_ENTRIES = 1_000_000;

/** A stopped run's unpublished work is archived and removed only after this much idleness (seven days). */
const STOPPED_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

/** A terminal run whose attempts ended uncollected or are missing is a candidate only after its journal was idle this long (seven days). */
const ENDED_RUN_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

/** The largest number of runs one reap pass scans; more is a refusal. */
const MAX_RUNS_PER_REAP = 4_096;

/** The largest number of attempts one work order may list before its runs are refused. */
const MAX_ATTEMPTS_PER_WORK_ORDER = 4_096;

/** The largest run-journal entry list one run may carry before it is refused. */
const MAX_RUN_JOURNAL_ENTRIES = 4_096;

/** The largest action-journal entry list one attempt may carry before its run is refused. */
const MAX_ATTEMPT_JOURNAL_ENTRIES = 4_096;

/** The largest reservation list one reap pass reads. */
const MAX_RESERVATIONS_PER_REAP = 4_096;

/** The longest filesystem path a stored or answered record may carry. */
const MAX_PATH_CHARS = 4_096;

/** A git object id as the workspace answers it. */
const COMMIT_HEX_RE = /^[0-9a-f]{40,64}$/;

/** Every refusal `WorkspacePort.removeWorktree` declares; any other reason is unknown. */
const DECLARED_REMOVE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid-request',
  'path-refused',
  'not-a-linked-worktree',
  'head-moved',
  'branch-mismatch',
  'detached',
  'dirty',
  'locked',
  'busy',
  'git-refused',
  'artifacts not collected',
  'artifacts changed since collection',
]);

/** The longest cursor (a run id) a request may carry. */
const MAX_CURSOR_CHARS = 256;

/** The most worktrees one clone listing may carry before it is treated as unavailable. */
const MAX_LISTED_WORKTREES = 16_384;

/** The `branchTip` text recorded when a worktree was already gone, so no removal ever produced a tip. */
const GONE_WORKTREE_BRANCH_TIP = 'unknown (worktree already gone)';

/**
 * One sweep's answer for one clone: the registered, non-stale worktree paths,
 * or `unavailable` when the listing failed, was malformed, was empty or does
 * not demonstrably use the path form the runs record.
 */
type ClonePathListing = ReadonlySet<string> | 'unavailable';

/** Drop trailing and repeated slashes so a cosmetic path variant still compares equal. */
function normalisePathForCompare(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * Validate one clone's `listWorktrees` answer. Anything but a non-empty,
 * fully well-formed `listed` answer is `unavailable`: git always lists the
 * main worktree, so an empty list is a glitch, never "everything is gone". An
 * answer none of whose live paths sits under the clone's worktree root also
 * proves nothing about the recorded path form (a symlinked root would make
 * every present worktree look absent), so it is `unavailable` too.
 */
function readClonePathListing(raw: unknown, worktreeRoot: string, clonePath: string): ClonePathListing {
  try {
    const snap = snapshotPlainDataRecord(raw);
    if (snap === null || snap['outcome'] !== 'listed') {
      return 'unavailable';
    }
    const dense = readDenseArray(snap['worktrees'], MAX_LISTED_WORKTREES);
    if (dense.kind !== 'ok' || dense.items.length === 0) {
      return 'unavailable';
    }
    const live = new Set<string>();
    for (const item of dense.items) {
      const entry = snapshotPlainDataRecord(item);
      if (entry === null || !isSafeAbsolutePath(entry['path']) || typeof entry['prunable'] !== 'boolean') {
        return 'unavailable';
      }
      if (entry['prunable'] === false) {
        live.add(normalisePathForCompare(entry['path']));
      }
    }
    const rootPrefix = normalisePathForCompare(worktreeRoot) + '/';
    const normalisedClonePath = normalisePathForCompare(clonePath);
    // Git always lists the main worktree at its physical path: its absence
    // means the clone path is a symlink or alias and the namespaces differ.
    if (!live.has(normalisedClonePath)) {
      return 'unavailable';
    }
    let underRoot = false;
    for (const path of live) {
      if (path.startsWith(rootPrefix)) {
        underRoot = true;
      } else if (path !== normalisedClonePath) {
        // A live worktree at a physical path outside the root: a symlinked
        // root or worktree is present, so the path forms cannot be compared.
        return 'unavailable';
      }
    }
    return underRoot ? live : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The marker a completed removal journal entry carries (keyed idempotence). */
function removalCompletedMarker(runId: string): string {
  return `branch ${branchForRun(runId)} kept at `;
}

/** The id prefix every crash-recoverable unsealed-removal intent entry of an attempt carries. */
function unsealedIntentPrefix(attemptId: string): string {
  return `${attemptId}:collect:reap-unsealed-intent:`;
}

/** The id of the crash-recoverable unsealed-removal intent entry. */
function unsealedIntentEntryId(attemptId: string, runId: string): string {
  return `${unsealedIntentPrefix(attemptId)}${runId}`;
}

/** The request digest an intent entry records in its detail (F129). */
const INTENT_DIGEST_RE = /(?:^|;\s*)requestDigest=([0-9a-f]{64})(?:$|;)/;

/** Every field the one-way `--force-unsealed` intent binds to. */
export interface UnsealedRemovalDigestInput {
  readonly attemptId: string;
  readonly expectedHeadSha: string;
  readonly projectId: string;
  readonly repositoryRoot: string;
  readonly runId: string;
  readonly worktreePath: string;
  readonly worktreeRoot: string;
}

/** F129: the full request digest of a one-way unsealed-removal intent. */
export function unsealedRemovalRequestDigest(
  fields: UnsealedRemovalDigestInput,
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): string {
  return computeDigest(
    JSON.stringify({
      action: 'reap-unsealed-worktree',
      attemptId: fields.attemptId,
      expectedHeadSha: fields.expectedHeadSha,
      forceUnsealed: true,
      projectId: fields.projectId,
      repositoryRoot: fields.repositoryRoot,
      runId: fields.runId,
      worktreePath: fields.worktreePath,
      worktreeRoot: fields.worktreeRoot,
    }),
  );
}

/** The deadline guard: the call's own answer, or a throw when it runs past `timeoutMs`. */
class StoreCallTimeoutError extends Error {}

async function withBudget<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreCallTimeoutError('store call exceeded its budget')), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Whether an inspection of a lane repository answers that something is at its path: every answer that names the folder. */
function ownLaneIsThere(raw: unknown): boolean {
  const snap = snapshotPlainDataRecord(raw);
  const reason = typeof snap?.['reason'] === 'string' ? snap['reason'] : '';
  return (
    snap?.['outcome'] === 'inspected' ||
    (snap?.['outcome'] === 'refused' && !['lane-folder-missing', 'invalid-request', 'clone-config-untrusted'].includes(reason)) ||
    (snap?.['outcome'] === 'unknown' && reason.startsWith('lane-'))
  );
}

function isTerminalRun(state: LaneRunStateValue): boolean {
  return (LANE_RUN_TERMINAL_STATES as readonly LaneRunStateValue[]).includes(state);
}

function isTerminalWorkOrder(state: WorkOrderRecord['state']): boolean {
  return state === 'merged' || state === 'stopped';
}

/** The branch of a run's worktree (K7-D7): `fleet/<runId>`. */
function branchForRun(runId: string): string {
  return 'fleet/' + runId;
}

export class ReapLaneWorktreesUseCase implements ReapLaneWorktreesPort {
  constructor(private readonly deps?: ReapLaneWorktreesDependencies) {}

  async execute(input: unknown): Promise<ReapLaneWorktreesReport> {
    if (!this.deps) {
      throw new Error('Not implemented: ReapLaneWorktreesUseCase');
    }
    // Fail safe: a missing input is a dry run, so the pinned EX-2b defaulting
    // (`execute(null)` is a dry run) stays exact. A primitive or an unreadable
    // input is a typed refusal, and only an explicit `dryRun: false` removes.
    if (input === null || input === undefined) {
      return this.reapLaneWorktrees({ dryRun: true });
    }
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(input);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (snap === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const dryRun = snap['dryRun'] !== false;
    return this.reapLaneWorktrees({ ...snap, dryRun } as unknown as ReapLaneWorktreesRequest);
  }

  async reapLaneWorktrees(request: ReapLaneWorktreesRequest): Promise<ReapLaneWorktreesReport> {
    if (!this.deps) {
      throw new Error('Not implemented: ReapLaneWorktreesUseCase');
    }
    const validation = validateReapRequest(request);
    if (validation === 'invalid-request') {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // The validated snapshot is what `reap` reads: the original request is
    // never read again after validation, so a stateful proxy cannot change a
    // field (for example, `dryRun`) between the validation and the reap.
    try {
      return await this.reap(this.deps, validation.snap as unknown as ReapLaneWorktreesRequest);
    } catch {
      // The request was validated above, so no failure after it is an invalid request.
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
  }

  private async reap(
    deps: ReapLaneWorktreesDependencies,
    request: ReapLaneWorktreesRequest,
  ): Promise<ReapLaneWorktreesReport> {
    const dryRun = request.dryRun;
    const forceUnsealed = request.forceUnsealed === true;
    const archiveUncollected = request.archiveUncollected === true;
    let nowIso: string;
    try {
      const clock: unknown = request.nowIso ?? deps.now?.() ?? new Date().toISOString();
      if (typeof clock !== 'string' || clock.length > 64 || !isCalendarDateTime(clock)) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
      nowIso = clock;
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    const budget = deps.storeCallTimeoutMs ?? DEFAULT_STORE_CALL_TIMEOUT_MS;

    // Top-level reads are deadline-guarded and fail closed: an unreadable
    // store is `unknown`, never an empty scan.
    const refused: { readonly runId: string; readonly reason: string }[] = [];
    let runs: LaneRunRecord[];
    try {
      const listed: unknown = await withBudget(deps.runRepo.list(), budget);
      if (!Array.isArray(listed)) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
      const listedLength = Object.getOwnPropertyDescriptor(listed, 'length')?.value as unknown;
      if (typeof listedLength !== 'number' || !Number.isSafeInteger(listedLength) || listedLength < 0) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
      if (listedLength > MAX_RUNS_PER_REAP) {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      // A run whose record is malformed but whose id is readable is refused
      // `record-malformed` and the scan goes on; a duplicate run id is
      // ambiguous, so every record of it is refused. An entry with no
      // readable run id leaves the list unidentifiable.
      const validByRunId = new Map<string, LaneRunRecord>();
      const malformedRunIds = new Set<string>();
      for (let index = 0; index < listedLength; index += 1) {
        if (!Object.hasOwn(listed, index)) {
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(listed, index);
        if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
          return { outcome: 'unknown', reason: 'store-unreadable' };
        }
        const validated = readLaneRunRecord(descriptor.value);
        if (validated.ok) {
          if (validByRunId.has(validated.record.runId)) {
            malformedRunIds.add(validated.record.runId);
          } else {
            validByRunId.set(validated.record.runId, validated.record);
          }
          continue;
        }
        const runId = readSafeRunId(descriptor.value);
        if (runId === null) {
          return { outcome: 'unknown', reason: 'store-unreadable' };
        }
        malformedRunIds.add(runId);
      }
      // A bounded pass looks at its named runs only: no other run is evaluated or reported.
      const only: ReadonlySet<string> | null = request.runIds === undefined ? null : new Set(request.runIds);
      runs = [...validByRunId.values()].filter(
        (run) => !malformedRunIds.has(run.runId) && (only === null || only.has(run.runId)),
      );
      for (const runId of malformedRunIds) {
        if (only === null || only.has(runId)) {
          refused.push({ runId, reason: 'record-malformed' });
        }
      }
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    let entriesByRun: ReadonlyMap<string, unknown>;
    try {
      entriesByRun = await withBudget(
        journalsForRuns(deps.runJournal, runs.map((run) => run.runId)),
        budget,
      );
      if (!(entriesByRun instanceof Map)) {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }
    let heldAttemptIds: ReadonlySet<string>;
    try {
      const reservations: unknown = await withBudget(deps.executionJournal.listActiveReservations(), budget);
      const dense = readDenseArray(reservations, MAX_RESERVATIONS_PER_REAP);
      if (dense.kind !== 'ok') {
        return { outcome: 'unknown', reason: 'store-unreadable' };
      }
      const held = new Set<string>();
      for (const item of dense.items) {
        const read = readCapacityReservationRecord(item);
        if (!read.ok) {
          return { outcome: 'unknown', reason: 'store-unreadable' };
        }
        if (read.record.held) {
          held.add(read.record.attemptId);
        }
      }
      heldAttemptIds = held;
    } catch {
      return { outcome: 'unknown', reason: 'store-unreadable' };
    }

    const removed: RemovedLaneWorktreeEntry[] = [];
    const alreadyRemoved: { readonly runId: string }[] = [];
    const skipped: { readonly runId: string; readonly reason: string }[] = [];
    const journalFailed: ReapWorktreeJournalFailureEntry[] = [];
    let memoSkipped = 0;
    const overdue: OverdueWorktreeEntry[] = [];
    const presentPathsByClone = new Map<string, ReadonlySet<string> | null>();

    const workOrderCache = new Map<string, unknown>();
    const attemptsCache = new Map<string, unknown>();
    const findWorkOrder = async (workOrderId: string): Promise<unknown> => {
      if (workOrderCache.has(workOrderId)) {
        return workOrderCache.get(workOrderId);
      }
      const record: unknown = await withBudget(deps.workOrderRepo.findWorkOrderById(workOrderId), budget);
      workOrderCache.set(workOrderId, record);
      return record;
    };
    const listAttempts = async (workOrderId: string): Promise<unknown> => {
      if (attemptsCache.has(workOrderId)) {
        return attemptsCache.get(workOrderId);
      }
      const records: unknown = await withBudget(deps.attemptRepo.listAttemptsByWorkOrder(workOrderId), budget);
      attemptsCache.set(workOrderId, records);
      return records;
    };

    const noteOverdue = async (run: LaneRunRecord, reason: string): Promise<void> => {
      const projectId = await overdueProjectOf({
        deps, run, entriesByRun, findWorkOrder, listAttempts, nowMs: Date.parse(nowIso), budget, presentPathsByClone,
      });
      if (projectId !== null) {
        overdue.push({ runId: run.runId, projectId, reason });
      }
    };

    const maxRemovals = request.maxRemovals ?? Number.POSITIVE_INFINITY;
    const skipRunIds = new Set<string>(request.skipRunIds ?? []);
    const listedPathsByClone = new Map<string, ClonePathListing>();
    // Resume after the previous scan's last evaluated run; a cursor no longer
    // in the list starts over, so a vanished run can never hide the rest.
    const cursorIndex = typeof request.cursor === 'string' ? runs.findIndex((run) => run.runId === request.cursor) : -1;
    const startIndex = cursorIndex >= 0 ? cursorIndex + 1 : 0;
    let lastVisitedRunId: string | null = null;
    let stoppedEarly = false;
    let sweepIndex: SweepJournalIndex | undefined;
    for (let index = startIndex; index < runs.length; index += 1) {
      const run = runs[index] as LaneRunRecord;
      if (removed.length >= maxRemovals || (request.deadlineAtMs !== undefined && Date.now() >= request.deadlineAtMs)) {
        stoppedEarly = true;
        break;
      }
      const previousVisitedRunId: string | null = lastVisitedRunId;
      lastVisitedRunId = run.runId;
      if (skipRunIds.has(run.runId)) {
        memoSkipped += 1;
        await noteOverdue(run, 'remembered-refusal');
        continue;
      }
      const refusedBefore = refused.length;
      const skippedBefore = skipped.length;
      try {
        const evaluation = await evaluateRunCandidate({
          deps,
          run,
          heldAttemptIds,
          findWorkOrder,
          listAttempts,
          entriesByRun,
          nowMs: Date.parse(nowIso),
          budget,
          skipped,
          refused,
          mergedImmediate: archiveUncollected && !forceUnsealed,
        });
        if (evaluation.outcome !== 'candidate') {
          const verdict = refused[refusedBefore] ?? skipped[skippedBefore];
          if (verdict !== undefined) {
            await noteOverdue(run, verdict.reason);
          }
          continue;
        }
        if (sweepIndex === undefined) {
          const cap = deps.storeCallTimeoutMs ?? SWEEP_JOURNAL_READ_TIMEOUT_MS;
          const remaining = request.deadlineAtMs === undefined ? cap : request.deadlineAtMs - Date.now();
          if (remaining < 1) {
            // The deadline passed while this run was evaluated: stop as the loop-top check does, cursor not past this run.
            stoppedEarly = true;
            lastVisitedRunId = previousVisitedRunId;
            break;
          }
          const loadBudget = Math.min(cap, remaining);
          const loaded = await SweepJournalIndex.load(deps.executionJournal, loadBudget);
          if (!loaded.ok) {
            return { outcome: 'unknown', reason: 'store-unreadable' };
          }
          sweepIndex = loaded.index;
        }
        await reapCandidateWorktree({
          deps,
          run,
          latestAttempt: evaluation.latestAttempt,
          workOrder: evaluation.workOrder,
          clone: evaluation.clone,
          recordedHost: evaluation.recordedHost,
          isMerged: evaluation.isMerged,
          terminalSinceMs: evaluation.terminalSinceMs,
          dryRun,
          forceUnsealed,
          archiveUncollected,
          recordCleanup: request.recordCleanup === true,
          nowIso,
          budget,
          removed,
          alreadyRemoved,
          refused,
          journalFailed,
          listedPathsByClone,
          journalIndex: sweepIndex ?? SweepJournalIndex.perAttempt(),
        });
        const refusal = refused[refusedBefore];
        if (refusal !== undefined) {
          await noteOverdue(run, refusal.reason);
        }
      } catch {
        // No single run may abort the pass or discard what the others reported.
        refused.push({ runId: run.runId, reason: 'unknown:evaluate-threw' });
      }
    }

    const byRunId = (a: { readonly runId: string }, b: { readonly runId: string }): number =>
      byCodeUnit(a.runId, b.runId);
    removed.sort(byRunId);
    alreadyRemoved.sort(byRunId);
    refused.sort(byRunId);
    skipped.sort(byRunId);
    journalFailed.sort(byRunId);
    overdue.sort(byRunId);

    const nextCursor = stoppedEarly ? (lastVisitedRunId ?? request.cursor ?? null) : null;
    // Present only when the scan stopped early; absent means it reached the end of the run list.
    return {
      outcome: 'reaped',
      dryRun,
      removed,
      alreadyRemoved,
      refused,
      skipped,
      journalFailed,
      ...(memoSkipped > 0 ? { memoSkipped } : {}),
      ...(overdue.length > 0 ? { overdue } : {}),
      ...(nextCursor !== null ? { nextCursor } : {}),
    };
  }
}

/**
 * The project of a finished run whose folder is still registered `OVERDUE_FOLDER_MS` after the run ended, or null
 * when the run is not finished, not old enough, has no folder, or any of that cannot be read. Read-only, never
 * throws: it only reports, so it never changes what a pass removes. A path git lists is proof the folder is
 * registered whatever else the clone holds, so this does not need `readClonePathListing`'s stricter answer.
 */
async function overdueProjectOf(params: {
  readonly deps: ReapLaneWorktreesDependencies;
  readonly run: LaneRunRecord;
  readonly entriesByRun: ReadonlyMap<string, unknown>;
  readonly findWorkOrder: (workOrderId: string) => Promise<unknown>;
  readonly listAttempts: (workOrderId: string) => Promise<unknown>;
  readonly nowMs: number;
  readonly budget: number;
  readonly presentPathsByClone: Map<string, ReadonlySet<string> | null>;
}): Promise<string | null> {
  const { deps, run, nowMs, budget, presentPathsByClone } = params;
  try {
    const listWorktrees = deps.workspace?.listWorktrees;
    if (listWorktrees === undefined || deps.profileRead === undefined) {
      return null;
    }
    // The shared readers report into these sinks; the run's own verdict is already recorded.
    const quiet: EvaluateRunCandidateParams = {
      ...params, heldAttemptIds: new Set(), skipped: [], refused: [], mergedImmediate: false,
    };
    const journal = readRunJournalState(quiet);
    if (journal.kind !== 'ok' || !isTerminalRun(journal.state)) {
      return null;
    }
    const endedMs = lastRunActivityMs(journal.entries);
    if (endedMs === null || !(nowMs - endedMs >= OVERDUE_FOLDER_MS)) {
      return null;
    }
    const attempts = await readRunAttempts(quiet);
    const latest = attempts.kind === 'ok' ? attempts.runAttempts[attempts.runAttempts.length - 1] : undefined;
    const recordedHost = latest === undefined ? null : conductedRunnerOf(latest);
    const workOrder = readValidWorkOrder(await params.findWorkOrder(run.workOrderId), run.workOrderId);
    if (latest === undefined || recordedHost === null || workOrder === null) {
      return null;
    }
    const clone = await readCloneForHost(quiet, workOrder, recordedHost);
    if (clone.kind !== 'ok') {
      return null;
    }
    const own = ownLaneOf(latest, deps.laneRepository, ownLanePlace(clone.clone, run.runId, recordedHost));
    if (own.kind !== 'worktree') {
      // The clone does not list it, so the folder itself is asked. Without the port nothing is known about it.
      const inspect = deps.workspace?.inspectWorktreeForRemoval;
      if (own.kind === 'refused' || inspect === undefined) {
        return null;
      }
      const seen: unknown = await withBudget(
        inspect.call(deps.workspace, {
          repositoryRoot: clone.clone.path, worktreePath: latest.worktreePath, defaultRef: 'origin/main', recordedHost, laneRepository: own.lane.target,
        }),
        budget,
      );
      return ownLaneIsThere(seen) ? workOrder.projectId : null;
    }
    const key = `${clone.clone.path}\0${recordedHost.hostName ?? ''}`;
    let present = presentPathsByClone.get(key);
    if (present === undefined) {
      present = readPresentPaths(
        await withBudget(listWorktrees.call(deps.workspace, { repositoryRoot: clone.clone.path, recordedHost }), budget).catch(() => null),
      );
      presentPathsByClone.set(key, present);
    }
    return present !== null && present.has(normalisePathForCompare(latest.worktreePath)) ? workOrder.projectId : null;
  } catch {
    return null;
  }
}

/** The registered paths whose folder exists, from a `listWorktrees` answer; null when it is not a readable listing. */
function readPresentPaths(raw: unknown): ReadonlySet<string> | null {
  const snap = snapshotPlainDataRecord(raw);
  const dense = snap === null || snap['outcome'] !== 'listed' ? null : readDenseArray(snap['worktrees'], MAX_LISTED_WORKTREES);
  if (dense === null || dense.kind !== 'ok') {
    return null;
  }
  const present = new Set<string>();
  for (const item of dense.items) {
    const entry = snapshotPlainDataRecord(item);
    if (entry !== null && isSafeAbsolutePath(entry['path']) && entry['prunable'] === false) {
      present.add(normalisePathForCompare(entry['path']));
    }
  }
  return present;
}

/** True when `value` is a plain object (never an array, never null). */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A bounded identifier: no path separator, control character or secret shape. Never throws. */
function isSafeIdentifier(value: unknown, maxLen = 256): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !hasControlCharacter(value) &&
    !containsSecretShape(value) &&
    !LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(value))
  );
}

/** A bounded absolute path with no NUL. Never throws. */
function isSafeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= MAX_PATH_CHARS &&
    !value.includes('\0')
  );
}

type DenseArrayRead =
  | { readonly kind: 'ok'; readonly items: readonly unknown[] }
  | { readonly kind: 'not-array' }
  | { readonly kind: 'malformed' };

/**
 * The elements of a dense array read through own data descriptors, so no
 * getter runs. A sparse hole, an accessor, an extra array property, a length
 * past `maxLen` or a throwing Proxy trap is `malformed`; a non-array is
 * `not-array`. Never throws.
 */
function readDenseArray(value: unknown, maxLen: number): DenseArrayRead {
  try {
    if (!Array.isArray(value)) {
      return { kind: 'not-array' };
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      lengthDescriptor === undefined ||
      lengthDescriptor.get !== undefined ||
      lengthDescriptor.set !== undefined
    ) {
      return { kind: 'malformed' };
    }
    const length: unknown = lengthDescriptor.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > maxLen) {
      return { kind: 'malformed' };
    }
    if (Reflect.ownKeys(value).length !== length + 1) {
      return { kind: 'malformed' };
    }
    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        return { kind: 'malformed' };
      }
      items.push(descriptor.value);
    }
    return { kind: 'ok', items };
  } catch {
    return { kind: 'malformed' };
  }
}

/** The run id of a record that failed validation, only when it is a well-formed run id. */
function readSafeRunId(raw: unknown): string | null {
  try {
    if (!isRecordObject(raw)) {
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, 'runId');
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined ||
      typeof descriptor.value !== 'string' ||
      !LANE_RUN_ID_PATTERN.test(descriptor.value)
    ) {
      return null;
    }
    return descriptor.value;
  } catch {
    return null;
  }
}

/** A fresh, validated work order whose id is the one asked for; null on anything malformed. */
function readValidWorkOrder(raw: unknown, expectedId: string): WorkOrderRecord | null {
  try {
    const snap = snapshotPlainDataRecord(raw);
    if (
      snap === null ||
      snap['id'] !== expectedId ||
      !isSafeIdentifier(snap['projectId']) ||
      readDenseArray(snap['ownedPaths'], 4_096).kind !== 'ok' ||
      readDenseArray(snap['prerequisiteWorkOrderIds'], 4_096).kind !== 'ok'
    ) {
      return null;
    }
    return WorkOrder.fromRecord(snap as unknown as WorkOrderRecord).toRecord();
  } catch {
    return null;
  }
}

/**
 * A fresh, validated attempt of the work order asked for; null on anything
 * malformed. Partial or corrupt manifest coordinates are malformed: they are
 * never read as sealed and never as uncollected.
 */
function readValidAttemptForWorkOrder(raw: unknown, expectedWorkOrderId: string): AttemptRecord | null {
  try {
    const parsed = readAttemptRecord(raw);
    if (!parsed.ok) {
      return null;
    }
    const record = parsed.record;
    if (record.workOrderId !== expectedWorkOrderId || !isSafeAbsolutePath(record.worktreePath)) {
      return null;
    }
    const artifacts = record.artifacts;
    if (
      artifacts !== null &&
      (artifacts.manifestPath !== undefined || artifacts.manifestSha256 !== undefined) &&
      attemptManifestCoordinates(artifacts).kind !== 'sealed'
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

type ProfileCloneRead =
  | { readonly kind: 'clone'; readonly clone: CloneRecord }
  | { readonly kind: 'no-clone' }
  | { readonly kind: 'malformed' };

/** The clone a profile records for a host: none for a null profile or an absent host, malformed otherwise. */
function readProfileClone(rawProfile: unknown, hostName: string): ProfileCloneRead {
  if (rawProfile === null) {
    return { kind: 'no-clone' };
  }
  try {
    const profileSnap = snapshotPlainDataRecord(rawProfile);
    if (profileSnap === null) {
      return { kind: 'malformed' };
    }
    const clonesSnap = snapshotPlainDataRecord(profileSnap['clones']);
    if (clonesSnap === null) {
      return { kind: 'malformed' };
    }
    if (!Object.hasOwn(clonesSnap, hostName) || clonesSnap[hostName] === undefined) {
      return { kind: 'no-clone' };
    }
    const cloneSnap = snapshotPlainDataRecord(clonesSnap[hostName]);
    if (
      cloneSnap === null ||
      !isSafeAbsolutePath(cloneSnap['path']) ||
      !isSafeAbsolutePath(cloneSnap['worktreeRoot'])
    ) {
      return { kind: 'malformed' };
    }
    return {
      kind: 'clone',
      clone: {
        path: cloneSnap['path'],
        worktreeRoot: cloneSnap['worktreeRoot'],
        forgeRepository: parseForgeRepository(profileSnap['repository']),
        repositoryAddress: profileSnap['repository'],
      },
    };
  } catch {
    return { kind: 'malformed' };
  }
}

/** The result of validating a reap request: the validated snapshot or a refusal. */
type ReapRequestValidation = { readonly snap: Record<string, unknown> } | 'invalid-request';

/**
 * C2': the strict runtime-input guard. A null, a non-object, an unreadable
 * (throwing-getter) request, a missing or non-boolean `dryRun`, a non-boolean
 * `forceUnsealed` or a malformed `nowIso` is refused; a missing `nowIso` is
 * fine (the clock answers). The single validated snapshot is returned so the
 * caller never re-reads the original request (a stateful proxy could return
 * different field values, such as `dryRun`, across reads).
 */
function validateReapRequest(input: unknown): ReapRequestValidation {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(input);
  } catch {
    return 'invalid-request';
  }
  if (snap === null) {
    return 'invalid-request';
  }
  if (typeof snap['dryRun'] !== 'boolean') {
    return 'invalid-request';
  }
  const forceUnsealed = snap['forceUnsealed'];
  if (forceUnsealed !== undefined && typeof forceUnsealed !== 'boolean') {
    return 'invalid-request';
  }
  if (snap['recordCleanup'] !== undefined && typeof snap['recordCleanup'] !== 'boolean') {
    return 'invalid-request';
  }
  const archiveUncollected = snap['archiveUncollected'];
  if (archiveUncollected !== undefined && typeof archiveUncollected !== 'boolean') {
    return 'invalid-request';
  }
  const maxRemovals = snap['maxRemovals'];
  if (
    maxRemovals !== undefined &&
    (typeof maxRemovals !== 'number' || !Number.isSafeInteger(maxRemovals) || maxRemovals < 1 || maxRemovals > 1000)
  ) {
    return 'invalid-request';
  }
  const skipRunIds = snap['skipRunIds'];
  if (
    skipRunIds !== undefined &&
    (!Array.isArray(skipRunIds) || skipRunIds.length > 4096 || skipRunIds.some((id) => typeof id !== 'string'))
  ) {
    return 'invalid-request';
  }
  const runIds = snap['runIds'];
  if (runIds !== undefined) {
    const dense = readDenseArray(runIds, MAX_RUNS_PER_REAP);
    if (dense.kind !== 'ok') {
      return 'invalid-request';
    }
    const ids: string[] = [];
    for (const id of dense.items) {
      if (typeof id !== 'string' || !LANE_RUN_ID_PATTERN.test(id)) {
        return 'invalid-request';
      }
      ids.push(id);
    }
    // The copy replaces the caller's array, so the reap never re-reads it.
    snap['runIds'] = Object.freeze(ids);
  }
  const deadlineAtMs = snap['deadlineAtMs'];
  if (deadlineAtMs !== undefined && (typeof deadlineAtMs !== 'number' || !Number.isFinite(deadlineAtMs))) {
    return 'invalid-request';
  }
  const cursor = snap['cursor'];
  if (
    cursor !== undefined &&
    cursor !== null &&
    (typeof cursor !== 'string' ||
      cursor.length === 0 ||
      cursor.length > MAX_CURSOR_CHARS ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/.test(cursor))
  ) {
    return 'invalid-request';
  }
  const nowIso = snap['nowIso'];
  if (
    nowIso !== undefined &&
    (typeof nowIso !== 'string' || nowIso.length > 64 || !isCalendarDateTime(nowIso))
  ) {
    return 'invalid-request';
  }
  return { snap };
}

/** A project-profile clone: the clone root and the worktree root it manages. */
type CloneRecord = {
  readonly path: string;
  readonly worktreeRoot: string;
  /** The forge repository the profile names (owner and name), or null when it cannot be told. */
  readonly forgeRepository: { readonly owner: string; readonly repo: string } | null;
  /** The project's repository as the profile records it, unread. */
  readonly repositoryAddress: unknown;
};

/** Where a run's lane folder is, for `ownLaneOf`. */
function ownLanePlace(clone: CloneRecord, runId: string, recordedHost: AttemptRunnerRecord): Parameters<typeof ownLaneOf>[2] {
  return {
    clonePath: clone.path,
    worktreeRoot: clone.worktreeRoot,
    branchName: branchForRun(runId),
    repositoryAddress: clone.repositoryAddress,
    recordedHost,
  };
}

/**
 * The `owner/repo` of a profile's repository string, strictly: `owner/repo`, `https://github.com/owner/repo(.git)`
 * or `git@github.com:owner/repo(.git)`, each with exactly two segments and nothing after; anything else is null.
 */
function parseForgeRepository(raw: unknown): { readonly owner: string; readonly repo: string } | null {
  if (typeof raw !== 'string' || raw.length > 512 || raw !== raw.trim()) {
    return null;
  }
  const name = '[A-Za-z0-9][A-Za-z0-9._-]*';
  const forms = [
    new RegExp(`^(${name})/(${name}?)$`),
    new RegExp(`^https://github\\.com/(${name})/(${name}?)(?:\\.git)?$`),
    new RegExp(`^git@github\\.com:(${name})/(${name}?)(?:\\.git)?$`),
  ];
  for (const form of forms) {
    const match = form.exec(raw);
    if (match !== null) {
      const repo = match[2]!;
      return repo === '.' || repo === '..' ? null : { owner: match[1]!, repo };
    }
  }
  return null;
}

/** One run's eligibility decision; a candidate carries what removal needs. */
type RunCandidateEvaluation =
  | {
      readonly outcome: 'candidate';
      readonly latestAttempt: AttemptRecord;
      readonly workOrder: WorkOrderRecord;
      readonly clone: CloneRecord;
      readonly recordedHost: AttemptRunnerRecord;
      /** True when the merged bypass applies: journal and work order are both `merged` and the pass allows it. */
      readonly isMerged: boolean;
      /** The run's newest journal entry in epoch ms (when it became terminal), or null when unreadable. */
      readonly terminalSinceMs: number | null;
    }
  | { readonly outcome: 'skipped' }
  | { readonly outcome: 'refused' };

interface EvaluateRunCandidateParams {
  readonly deps: ReapLaneWorktreesDependencies;
  readonly run: LaneRunRecord;
  readonly heldAttemptIds: ReadonlySet<string>;
  /** The raw repository answer: every record is validated per run. */
  readonly findWorkOrder: (workOrderId: string) => Promise<unknown>;
  readonly listAttempts: (workOrderId: string) => Promise<unknown>;
  readonly entriesByRun: ReadonlyMap<string, unknown>;
  /** The validated request clock, in epoch ms: idle time is measured against it, never the wall clock. */
  readonly nowMs: number;
  readonly budget: number;
  readonly skipped: { readonly runId: string; readonly reason: string }[];
  readonly refused: { readonly runId: string; readonly reason: string }[];
  /** Conductor gc without `forceUnsealed`: a merged run skips the idle windows. */
  readonly mergedImmediate: boolean;
}

type RunVerdict = { readonly outcome: 'skipped' | 'refused' };
type Sinks = Pick<EvaluateRunCandidateParams, 'skipped' | 'refused'>;

function refuseRun(sinks: Sinks, run: LaneRunRecord, reason: string): RunVerdict {
  sinks.refused.push({ runId: run.runId, reason });
  return { outcome: 'refused' };
}

function skipRun(sinks: Sinks, run: LaneRunRecord, reason: string): RunVerdict {
  sinks.skipped.push({ runId: run.runId, reason });
  return { outcome: 'skipped' };
}

/** The run's journal state from its grouped entries, or a refusal. */
function readRunJournalState(
  params: EvaluateRunCandidateParams,
): { readonly kind: 'ok'; readonly state: ReturnType<typeof laneRunJournalState>; readonly entries: readonly LaneRunJournalEntryRecord[] } | { readonly kind: 'verdict'; readonly verdict: RunVerdict } {
  const { run, entriesByRun } = params;
  const rawEntries = entriesByRun.has(run.runId) ? entriesByRun.get(run.runId) : [];
  if (!Array.isArray(rawEntries)) {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'unknown:store-read') };
  }
  const denseEntries = readDenseArray(rawEntries, MAX_RUN_JOURNAL_ENTRIES);
  if (denseEntries.kind !== 'ok') {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'record-malformed') };
  }
  const runJournalEntries: LaneRunJournalEntryRecord[] = [];
  for (const item of denseEntries.items) {
    const entryRead = readLaneRunJournalEntry(item);
    if (!entryRead.ok) {
      return { kind: 'verdict', verdict: refuseRun(params, run, 'record-malformed') };
    }
    runJournalEntries.push(entryRead.entry);
  }
  return { kind: 'ok', state: laneRunJournalState(runJournalEntries, run.runId), entries: runJournalEntries };
}

/** The newest `recordedAtIso` of a run's validated journal entries in epoch ms, or null when there is none or any is unparseable. */
function lastRunActivityMs(entries: readonly LaneRunJournalEntryRecord[]): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    const parsed = Date.parse(entry.recordedAtIso);
    if (!Number.isFinite(parsed)) {
      return null;
    }
    latest = latest === null || parsed > latest ? parsed : latest;
  }
  return latest;
}

/** The run's work order when it is terminal, or a skip or refusal. */
async function readTerminalWorkOrder(
  params: EvaluateRunCandidateParams,
): Promise<{ readonly kind: 'ok'; readonly workOrder: WorkOrderRecord } | { readonly kind: 'verdict'; readonly verdict: RunVerdict }> {
  const { run, findWorkOrder } = params;
  let rawWorkOrder: unknown;
  try {
    rawWorkOrder = await findWorkOrder(run.workOrderId);
  } catch {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'unknown:store-read') };
  }
  if (rawWorkOrder === null) {
    return { kind: 'verdict', verdict: skipRun(params, run, 'work-order-active') };
  }
  const workOrder = readValidWorkOrder(rawWorkOrder, run.workOrderId);
  if (workOrder === null) {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'record-malformed') };
  }
  if (!isTerminalWorkOrder(workOrder.state)) {
    return { kind: 'verdict', verdict: skipRun(params, run, 'work-order-active') };
  }
  return { kind: 'ok', workOrder };
}

/**
 * The run's own attempts in the run's order, with whether one is missing from
 * the store. Every attempt the work order lists is validated, not only the
 * run's own: fix attempts share the worktree, so a corrupt sibling is never
 * bypassed.
 */
async function readRunAttempts(
  params: EvaluateRunCandidateParams,
): Promise<{ readonly kind: 'ok'; readonly runAttempts: AttemptRecord[]; readonly missingAttempt: boolean } | { readonly kind: 'verdict'; readonly verdict: RunVerdict }> {
  const { run, listAttempts } = params;
  let rawAttempts: unknown;
  try {
    rawAttempts = await listAttempts(run.workOrderId);
  } catch {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'unknown:store-read') };
  }
  const denseAttempts = readDenseArray(rawAttempts, MAX_ATTEMPTS_PER_WORK_ORDER);
  if (denseAttempts.kind !== 'ok') {
    return { kind: 'verdict', verdict: refuseRun(params, run, denseAttempts.kind === 'not-array' ? 'unknown:store-read' : 'record-malformed') };
  }
  const attemptsById = new Map<string, AttemptRecord>();
  for (const item of denseAttempts.items) {
    const attempt = readValidAttemptForWorkOrder(item, run.workOrderId);
    if (attempt === null || attemptsById.has(attempt.id)) {
      return { kind: 'verdict', verdict: refuseRun(params, run, 'record-malformed') };
    }
    attemptsById.set(attempt.id, attempt);
  }
  const runAttempts: AttemptRecord[] = [];
  let missingAttempt = false;
  for (const attemptId of run.attemptIds) {
    const attempt = attemptsById.get(attemptId);
    if (attempt === undefined) {
      missingAttempt = true;
      continue;
    }
    runAttempts.push(attempt);
  }
  return { kind: 'ok', runAttempts, missingAttempt };
}

/** An attempt that is neither ended nor settled: an unknown state is never success. */
function isLiveAttempt(attempt: AttemptRecord): boolean {
  return attempt.state !== 'ended' && attempt.state !== 'cancelled' && attempt.state !== 'collected';
}

/**
 * The skip label for a run whose attempts are not all settled, or null when
 * the run may go on. A missing attempt cannot be proven cancelled or
 * collected (attempt-missing); an unsettled attempt not yet ended is live;
 * only when every unsettled attempt has ended is the run uncollected.
 * A run whose every attempt is ended or missing (no other state) passes only
 * once its newest journal entry is at least `endedIdleMs` old. A run
 * that also has a settled attempt passes after `mixedIdleMs`: an attempt left
 * `ended` when the run was stopped never settles, so waiting for it would last
 * for ever. Passing decides nothing about the folder: one with an uncommitted
 * or untracked file is still refused `dirty`, a commit the default branch
 * lacks is still saved first, and a runner that is not idle still refuses, so
 * an uncollected edit is kept, never dropped. A merged
 * run (`isMerged`, conductor gc only) skips that wait: with no live attempt it
 * goes on at once, its commits archived and its edits saved before removal.
 */
function attemptSkipReason(
  runAttempts: readonly AttemptRecord[],
  missingAttempt: boolean,
  lastActivityMs: number | null,
  nowMs: number,
  isMerged: boolean,
  mixedIdleMs: number,
  endedIdleMs: number,
): 'attempt-missing' | 'attempt-live' | 'attempt-uncollected' | null {
  if (runAttempts.some(isLiveAttempt)) {
    return missingAttempt ? 'attempt-missing' : 'attempt-live';
  }
  if (isMerged) {
    return null;
  }
  const anyEnded = runAttempts.some((attempt) => attempt.state === 'ended');
  const anyUnsettled = anyEnded || missingAttempt;
  if (!anyUnsettled) {
    return null;
  }
  const anySettled = runAttempts.some((attempt) => attempt.state !== 'ended');
  const unsettledLabel = anyEnded ? 'attempt-uncollected' : 'attempt-missing';
  const idle = lastActivityMs === null || !Number.isFinite(nowMs) ? null : nowMs - lastActivityMs;
  return idle === null || idle < (anySettled ? mixedIdleMs : endedIdleMs) ? unsettledLabel : null;
}

/**
 * How long a finished run waits before attempts that never settled, or artifacts that were never collected, stop
 * keeping a folder with nothing unsaved in it: the grace period, or seven days when the grace-period reap is off.
 */
function unsettledIdleMs(deps: ReapLaneWorktreesDependencies): number {
  return deps.graceReap === undefined ? ENDED_RUN_IDLE_MS : stoppedGraceMs(deps, deps.graceReap);
}

/** The grace of a stopped run: the configured one, or the short wait when the lane archive saves its state first. */
function stoppedGraceMs(deps: ReapLaneWorktreesDependencies, config: GraceReapConfig): number {
  return archivedStopWait(deps) ?? config.graceMs ?? DEFAULT_GRACE_REAP_MS;
}

/**
 * The short wait, or null when it does not apply: no lane archive, or the owner switched the grace-period rule off. It
 * never lengthens a configured grace. No removal rests on it alone: `archiveStoppedLane` archives the state found
 * after the wait, and a removal without that archive is refused.
 */
function archivedStopWait(deps: ReapLaneWorktreesDependencies): number | null {
  return deps.laneArchive === null || deps.laneArchive === undefined || deps.graceReap === undefined
    ? null
    : Math.min(ARCHIVED_STOP_WAIT_MS, deps.graceReap.graceMs ?? DEFAULT_GRACE_REAP_MS);
}

/** The project clone for the recorded host, or a skip, refusal or not-configured. */
async function readCloneForHost(
  params: EvaluateRunCandidateParams,
  workOrder: WorkOrderRecord,
  recordedHost: AttemptRunnerRecord,
): Promise<{ readonly kind: 'ok'; readonly clone: CloneRecord } | { readonly kind: 'verdict'; readonly verdict: RunVerdict }> {
  const { deps, run, budget } = params;
  if (deps.profileRead === undefined) {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'not-configured') };
  }
  let profile: unknown;
  try {
    profile = await withBudget(deps.profileRead.readProjectProfile(workOrder.projectId), budget);
  } catch {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'unknown:profile-read') };
  }
  const cloneRead = readProfileClone(profile, recordedHost.hostName ?? '');
  if (cloneRead.kind === 'no-clone') {
    return { kind: 'verdict', verdict: skipRun(params, run, 'no-clone') };
  }
  if (cloneRead.kind === 'malformed') {
    return { kind: 'verdict', verdict: refuseRun(params, run, 'record-malformed') };
  }
  return { kind: 'ok', clone: cloneRead.clone };
}

/**
 * Decide one run's eligibility and, for a candidate, return its latest attempt,
 * work order, clone and recorded host. Non-candidates push their own skip or
 * refusal entry. Every outbound read is deadline-guarded: an unreadable read
 * is a per-run refusal (`unknown`) and the scan continues — never a skip,
 * never a guessed empty answer.
 */
async function evaluateRunCandidate(
  params: EvaluateRunCandidateParams,
): Promise<RunCandidateEvaluation> {
  const { run, heldAttemptIds } = params;
  const journal = readRunJournalState(params);
  if (journal.kind === 'verdict') {
    return journal.verdict;
  }
  if (!isTerminalRun(journal.state)) {
    return skipRun(params, run, 'run-not-terminal');
  }
  const order = await readTerminalWorkOrder(params);
  if (order.kind === 'verdict') {
    return order.verdict;
  }
  const attempts = await readRunAttempts(params);
  if (attempts.kind === 'verdict') {
    return attempts.verdict;
  }
  const { runAttempts } = attempts;
  const isMerged = params.mergedImmediate && journal.state === 'merged' && order.workOrder.state === 'merged';
  const attemptReason = attemptSkipReason(
    runAttempts,
    attempts.missingAttempt,
    lastRunActivityMs(journal.entries),
    params.nowMs,
    isMerged,
    unsettledIdleMs(params.deps),
    archivedStopWait(params.deps) ?? ENDED_RUN_IDLE_MS,
  );
  if (attemptReason === 'attempt-live' || (attemptReason === 'attempt-missing' && runAttempts.some(isLiveAttempt))) {
    return skipRun(params, run, attemptReason);
  }
  // A held id is checked on the run's own ids: a missing id can be held.
  if (run.attemptIds.some((attemptId) => heldAttemptIds.has(attemptId))) {
    return skipRun(params, run, 'slot-held');
  }
  if (attemptReason !== null) {
    return skipRun(params, run, attemptReason);
  }
  // No attempt, no worktree to remove.
  const latestAttempt = runAttempts[runAttempts.length - 1];
  const recordedHost = latestAttempt === undefined ? null : conductedRunnerOf(latestAttempt);
  if (latestAttempt === undefined || recordedHost === null) {
    return skipRun(params, run, 'no-recorded-host');
  }
  const cloneResult = await readCloneForHost(params, order.workOrder, recordedHost);
  if (cloneResult.kind === 'verdict') {
    return cloneResult.verdict;
  }
  return {
    outcome: 'candidate',
    latestAttempt,
    workOrder: order.workOrder,
    clone: cloneResult.clone,
    recordedHost,
    isMerged,
    terminalSinceMs: lastRunActivityMs(journal.entries),
  };
}

/**
 * One sweep's view of the action journal: the whole journal is read once and
 * grouped by attempt, so a candidate costs no further whole-file read. An
 * attempt whose append failed is marked stale and read per attempt from then
 * on, because a timed-out append may still have landed. Foreign writes made
 * mid-sweep are unseen; that is bounded by one sweep.
 */
export class SweepJournalIndex {
  private readonly stale = new Set<string>();

  private constructor(private readonly byAttempt: Map<string, unknown[]> | null) {}

  static async load(
    journal: Pick<ExecutionJournalPort, 'listAllJournalEntries'>,
    budgetMs: number,
  ): Promise<{ readonly ok: true; readonly index: SweepJournalIndex } | { readonly ok: false }> {
    if (typeof journal.listAllJournalEntries !== 'function') {
      return { ok: true, index: new SweepJournalIndex(null) };
    }
    try {
      const answer: unknown = await withBudget(journal.listAllJournalEntries.call(journal), budgetMs);
      const answerSnap = snapshotPlainDataRecord(answer);
      if (answerSnap === null) {
        return { ok: false };
      }
      const outcome = answerSnap['outcome'];
      if (outcome === 'per-attempt-only') {
        return { ok: true, index: new SweepJournalIndex(null) };
      }
      if (outcome !== 'listed') {
        return { ok: false };
      }
      const entries = answerSnap['entries'];
      const dense = readDenseArray(entries, MAX_ALL_JOURNAL_ENTRIES);
      if (dense.kind !== 'ok') {
        return { ok: false };
      }
      const byAttempt = new Map<string, unknown[]>();
      for (const item of dense.items) {
        const itemSnap = snapshotPlainDataRecord(item);
        const attemptId = itemSnap?.['attemptId'];
        if (itemSnap === null || typeof attemptId !== 'string') {
          return { ok: false };
        }
        const list = byAttempt.get(attemptId);
        if (list === undefined) {
          byAttempt.set(attemptId, [item]);
        } else {
          list.push(item);
        }
      }
      return { ok: true, index: new SweepJournalIndex(byAttempt) };
    } catch {
      return { ok: false };
    }
  }

  async entriesFor(
    attemptId: string,
    journal: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt'>,
    budgetMs: number,
  ): Promise<unknown> {
    if (this.byAttempt === null || this.stale.has(attemptId)) {
      return withBudget(journal.listJournalEntriesForAttempt(attemptId), budgetMs);
    }
    return [...(this.byAttempt.get(attemptId) ?? [])];
  }

  recordAppended(entry: ActionJournalEntryRecord): void {
    if (this.byAttempt === null) {
      return;
    }
    const list = this.byAttempt.get(entry.attemptId);
    if (list === undefined) {
      this.byAttempt.set(entry.attemptId, [entry]);
    } else {
      list.push(entry);
    }
  }

  markStale(attemptId: string): void {
    this.stale.add(attemptId);
  }

  /** An index that always reads per attempt (a sweep that has not loaded the whole journal). */
  static perAttempt(): SweepJournalIndex {
    return new SweepJournalIndex(null);
  }
}

interface ReapCandidateWorktreeParams {
  readonly deps: ReapLaneWorktreesDependencies;
  readonly run: LaneRunRecord;
  readonly latestAttempt: AttemptRecord;
  readonly workOrder: WorkOrderRecord;
  readonly clone: CloneRecord;
  readonly recordedHost: AttemptRunnerRecord;
  /** The merged bypass applies to this run (conductor gc, no `forceUnsealed`, journal and work order merged). */
  readonly isMerged: boolean;
  /** When the run became terminal (its newest journal entry), epoch ms; null when unreadable. */
  readonly terminalSinceMs: number | null;
  readonly dryRun: boolean;
  readonly forceUnsealed: boolean;
  /** Conductor gc only: an uncollected worktree may go once its archive ref was written. */
  readonly archiveUncollected: boolean;
  /** Record this clean-up of a merged run as facts (the pass that saw the merge). */
  readonly recordCleanup: boolean;
  readonly nowIso: string;
  readonly budget: number;
  readonly removed: RemovedLaneWorktreeEntry[];
  readonly alreadyRemoved: { readonly runId: string }[];
  readonly refused: { readonly runId: string; readonly reason: string }[];
  readonly journalFailed: ReapWorktreeJournalFailureEntry[];
  /** One sweep's per-clone listing cache, shared across runs. */
  readonly listedPathsByClone: Map<string, ClonePathListing>;
  /** One sweep's whole-journal view, loaded once (a read, so a dry run loads it too) at the first candidate. */
  readonly journalIndex: SweepJournalIndex;
  /** Set when the attempt's record says that the folder is a repository of its own. */
  readonly ownLane?: OwnLane;
}

/**
 * Remove one candidate's sealed worktree and report the outcome (C2'). A
 * failed post-removal journal append never aborts the scan: the removal stays
 * in `removed` and the failure is reported in `journalFailed`. Keyed
 * idempotence: a completed removal journal entry reports `alreadyRemoved`
 * without re-acting, so a repeat reap never fails on an already-reaped
 * attempt. For `--force-unsealed` the clean/unlocked/idle pre-check runs
 * before any owner approval is consumed, so a dirty worktree never burns a
 * signed grant.
 */
async function reapCandidateWorktree(params: ReapCandidateWorktreeParams): Promise<void> {
  const { run, latestAttempt, nowIso, removed, alreadyRemoved, refused } = params;
  const priorEntries = await readPriorJournalEntries(params);
  if (priorEntries === null) {
    return;
  }
  const cleanup = runCleanupState(priorEntries, run.runId);
  const begins = params.recordCleanup && cleanup.open === null && !hasCompletedRemovalMarker(priorEntries, run.runId);
  if (!params.isMerged || params.dryRun || (cleanup.open === null && !begins)) {
    return reapWithEntries(params, priorEntries);
  }
  const subject = { runId: run.runId, attempt: latestAttempt, ordinal: cleanup.open ?? cleanup.next, nowIso };
  if (begins && !(await appendCleanupFact(params, subject, null))) {
    refused.push({ runId: run.runId, reason: 'cleanup-unrecorded' });
    return;
  }
  const before = { removed: removed.length, gone: alreadyRemoved.length, refused: refused.length };
  await reapWithEntries(params, priorEntries);
  const outcome: RunCleanupOutcome =
    removed.length > before.removed
      ? 'removed'
      : alreadyRemoved.length > before.gone
        ? 'already-removed'
        : `refused:${refused[before.refused]?.reason ?? 'unknown'}`;
  // A result that cannot be written leaves the intent open: the next pass over the run writes it.
  await appendCleanupFact(params, subject, outcome);
}

/** Append one clean-up fact; false when it may not be there. Never throws. */
async function appendCleanupFact(
  params: ReapCandidateWorktreeParams,
  subject: Parameters<typeof runCleanupEntry>[0],
  outcome: RunCleanupOutcome | null,
): Promise<boolean> {
  const { deps, budget, journalIndex, latestAttempt } = params;
  const entry = runCleanupEntry(subject, outcome);
  try {
    await withBudget(deps.executionJournal.appendJournalEntry(entry), budget);
    journalIndex.recordAppended(entry);
    return true;
  } catch {
    // It may have landed after all: read this attempt afresh from now on.
    journalIndex.markStale(latestAttempt.id);
    return false;
  }
}

async function reapWithEntries(
  candidate: ReapCandidateWorktreeParams,
  priorEntries: readonly ActionJournalEntryRecord[],
): Promise<void> {
  const { deps, run, latestAttempt, dryRun, removed, alreadyRemoved, refused } = candidate;
  // Keyed idempotence first: a repeat reap of an already-reaped attempt is
  // `alreadyRemoved`, never a second removal and never a manifest refusal.
  if (hasCompletedRemovalMarker(priorEntries, run.runId)) {
    alreadyRemoved.push({ runId: run.runId });
    return;
  }
  const workspace = deps.workspace;
  if (!isConfiguredWorkspace(workspace)) {
    refused.push({ runId: run.runId, reason: 'not-configured' });
    return;
  }
  const own = ownLaneOf(latestAttempt, deps.laneRepository, ownLanePlace(candidate.clone, run.runId, candidate.recordedHost));
  if (own.kind === 'refused') {
    refused.push({ runId: run.runId, reason: own.reason });
    return;
  }
  const params: ReapCandidateWorktreeParams = own.kind === 'own' ? { ...candidate, ownLane: own.lane } : candidate;
  // The clone does not list a repository of its own, so its absence there says nothing.
  if (own.kind === 'worktree' && (await listingShowsWorktreeGone(params, workspace))) {
    return;
  }
  const firstReady = await inspectRemovableWorktree(params, workspace, params.isMerged);
  if (firstReady === null || !(await runnerIsIdle(params))) {
    return;
  }
  let ready: ReadyWorktree = firstReady;
  if (own.kind === 'own') {
    // Everything below reads the lane's commits in the clone.
    const unsecured = await secureOwnLane(own.lane, ready.head, dryRun, ownLaneCall(params));
    if (unsecured !== null) {
      refused.push({ runId: run.runId, reason: unsecured });
      return;
    }
  }
  const archiveNote = await checkArchiveStep(params, workspace, ready);
  if (archiveNote === null) {
    return;
  }
  // Before the first step that could change the folder: without a proven archive nothing below runs.
  const laneNote = dryRun ? '' : await archiveStoppedLane(params, ready.head);
  if (laneNote === null) {
    return;
  }
  // A merged run's dirty worktree: its edits are saved and verified, then cleaned, before any removal.
  let savedPatchPath: string | undefined;
  if (ready.dirty) {
    const patchWorkspace = readPatchWorkspace(workspace);
    if (patchWorkspace === null) {
      refused.push({ runId: run.runId, reason: 'not-configured' });
      return;
    }
    if (!dryRun) {
      const cleaned = await saveAndCleanDirtyWorktree(params, workspace, patchWorkspace, ready);
      if (cleaned === null) {
        return;
      }
      ready = cleaned.ready;
      savedPatchPath = cleaned.patchPath;
    }
  }
  // C2': where the sealed manifest lives, read from the attempt's record.
  const coords = attemptManifestCoordinates(latestAttempt.artifacts);
  if (dryRun) {
    if (await dryRunManifestAccepted(params, coords)) {
      // Refusals made inside removeWorktree itself cannot be predicted without removing.
      removed.push({ runId: run.runId, branchTip: null });
    }
    return;
  }
  const manifest = await resolveRemovalManifest(params, coords, priorEntries, ready.head, archiveNote);
  if (manifest === null) {
    return;
  }
  await removeWorktreeAndRecord(params, workspace, ready, manifest, archiveNote + laneNote, savedPatchPath);
}

/** The request field that names a lane repository; empty for a worktree, so its requests stay as they are. */
function laneRepositoryOf({ ownLane }: ReapCandidateWorktreeParams): { readonly laneRepository?: OwnLane['target'] } {
  return ownLane === undefined ? {} : { laneRepository: ownLane.target };
}

/** One call that works on a lane repository, under its own deadline. */
function ownLaneCall({ deps }: ReapCandidateWorktreeParams): <T>(work: () => Promise<T>) => Promise<T> {
  return (work) => withBudget(work(), deps.storeCallTimeoutMs ?? OWN_LANE_CALL_TIMEOUT_MS);
}

/**
 * With a lane archive configured, save and prove a stopped run's full state; the worktree may go only then. Returns
 * the journal note, '' when there is nothing to do (no archive, or a merged run), or null when a refusal was reported.
 * `removeWorktree` re-reads the head, status and activity, so what it removes is what was archived.
 */
async function archiveStoppedLane(params: ReapCandidateWorktreeParams, head: string): Promise<string | null> {
  const { deps, run, latestAttempt, clone, recordedHost, nowIso, refused } = params;
  const { laneArchive } = deps;
  if (laneArchive === null || params.isMerged) {
    return '';
  }
  if (typeof laneArchive?.archiveLane !== 'function') {
    refused.push({ runId: run.runId, reason: 'not-configured' });
    return null;
  }
  let raw: unknown;
  try {
    raw = await withBudget(
      laneArchive.archiveLane({
        runId: run.runId,
        workOrderId: run.workOrderId,
        attemptId: latestAttempt.id,
        parkedReason: null,
        repositoryRoot: clone.path,
        worktreeRoot: clone.worktreeRoot,
        worktreePath: latestAttempt.worktreePath,
        expectedHead: head,
        briefPath: latestAttempt.briefPackagePath ?? null,
        nowIso,
        recordedHost,
        ...laneRepositoryOf(params),
      }),
      deps.storeCallTimeoutMs ?? DEFAULT_LANE_ARCHIVE_CALL_TIMEOUT_MS,
    );
  } catch {
    refused.push({ runId: run.runId, reason: 'lane-archive-unknown' });
    return null;
  }
  const outcome = readOutcomeOf(raw);
  if (outcome === 'archived') {
    return '; lane archived';
  }
  refused.push({ runId: run.runId, reason: outcome === 'refused' ? 'lane-archive-refused' : 'lane-archive-unknown' });
  return null;
}

/** The four ports a dirty merged worktree needs, each present. */
interface PatchWorkspace {
  readonly preserveWorktreeEdits: NonNullable<ReapWorkspace['preserveWorktreeEdits']>;
  readonly verifySavedPatch: NonNullable<ReapWorkspace['verifySavedPatch']>;
  readonly resetWorktreeToHead: NonNullable<ReapWorkspace['resetWorktreeToHead']>;
  readonly removeUntrackedFiles: NonNullable<ReapWorkspace['removeUntrackedFiles']>;
}

function readPatchWorkspace(workspace: ConfiguredReapWorkspace): PatchWorkspace | null {
  const { preserveWorktreeEdits, verifySavedPatch, resetWorktreeToHead, removeUntrackedFiles } = workspace;
  if (
    preserveWorktreeEdits === undefined ||
    verifySavedPatch === undefined ||
    resetWorktreeToHead === undefined ||
    removeUntrackedFiles === undefined
  ) {
    return null;
  }
  return { preserveWorktreeEdits, verifySavedPatch, resetWorktreeToHead, removeUntrackedFiles };
}

/** True only for a `preserved` answer that names a patch path and a positive byte count. */
function preserveAnswerSaved(raw: unknown): boolean {
  const snap = snapshotPlainDataRecord(raw);
  return (
    snap !== null &&
    snap['outcome'] === 'preserved' &&
    typeof snap['patchPath'] === 'string' &&
    typeof snap['patchBytes'] === 'number' &&
    Number.isSafeInteger(snap['patchBytes']) &&
    snap['patchBytes'] > 0
  );
}

/** Highest sibling index `<worktree>.<attempt>.<n>.patch` tried after the base name is taken. */
const MAX_PATCH_SIBLINGS = 8;

/** True only for a `refused` answer whose reason is `destination-exists`. */
function preserveAnswerDestinationExists(raw: unknown): boolean {
  const snap = snapshotPlainDataRecord(raw);
  return snap !== null && snap['outcome'] === 'refused' && snap['reason'] === 'destination-exists';
}

/**
 * Save the dirty worktree's edits as a patch next to the worktree, verify it,
 * then reset tracked edits and remove untracked files, and read the worktree
 * again so its head and activity are fresh. Any failure keeps the worktree
 * (reported as refused) and returns null; nothing is cleaned before the patch
 * is proven saved.
 */
async function saveAndCleanDirtyWorktree(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
  patch: PatchWorkspace,
  ready: ReadyWorktree,
): Promise<{ readonly ready: ReadyWorktree; readonly patchPath: string } | null> {
  const { run, latestAttempt, recordedHost, budget, refused } = params;
  // The patch sits beside the worktree, as a preserved refused-dispatch patch does.
  // The adapter never overwrites a patch, so an existing one may be older than the
  // worktree's current state: the current state goes to the next free sibling name.
  const basePatchPath = `${latestAttempt.worktreePath}.${latestAttempt.id}.patch`;
  const refuse = (reason: string): null => {
    refused.push({ runId: run.runId, reason });
    return null;
  };
  let patchPath: string | null = null;
  try {
    for (let n = 0; n <= MAX_PATCH_SIBLINGS && patchPath === null; n += 1) {
      const candidate =
        n === 0 ? basePatchPath : `${latestAttempt.worktreePath}.${latestAttempt.id}.${String(n)}.patch`;
      if (!isSafeAbsolutePath(candidate)) {
        return refuse('patch-failed');
      }
      const rawPreserve: unknown = await withBudget(
        patch.preserveWorktreeEdits.call(workspace, {
          worktreePath: latestAttempt.worktreePath,
          patchPath: candidate,
          recordedHost,
        }),
        budget,
      );
      if (preserveAnswerSaved(rawPreserve)) {
        const verified: unknown = await withBudget(
          patch.verifySavedPatch.call(workspace, {
            worktreePath: latestAttempt.worktreePath,
            patchPath: candidate,
            recordedHost,
          }),
          budget,
        );
        if (verified !== true) {
          return refuse('patch-failed');
        }
        patchPath = candidate;
      } else if (!preserveAnswerDestinationExists(rawPreserve)) {
        return refuse('patch-failed');
      }
    }
  } catch {
    return refuse('patch-failed');
  }
  if (patchPath === null) {
    // Every candidate name, from the base through `.${MAX_PATCH_SIBLINGS}.patch`, is taken: keep the
    // worktree rather than clean it unsaved, and name the cause apart from a git or path failure.
    return refuse('patch-names-exhausted');
  }
  const { tracked, untracked, unmerged } = ready.status;
  try {
    if (tracked > 0 || unmerged > 0) {
      const rawReset: unknown = await withBudget(
        patch.resetWorktreeToHead.call(workspace, { worktreePath: latestAttempt.worktreePath, recordedHost }),
        budget,
      );
      const reset = snapshotPlainDataRecord(rawReset);
      if (reset === null || reset['outcome'] !== 'reset') {
        return refuse('patch-clean-failed');
      }
    }
    if (untracked > 0) {
      const rawClean: unknown = await withBudget(
        patch.removeUntrackedFiles.call(workspace, { worktreePath: latestAttempt.worktreePath, recordedHost }),
        budget,
      );
      const clean = snapshotPlainDataRecord(rawClean);
      if (clean === null || clean['outcome'] !== 'removed') {
        return refuse('patch-clean-failed');
      }
    }
  } catch {
    return refuse('patch-clean-failed');
  }
  // Fresh head and activity: the clean moved the worktree's newest write.
  const again = await inspectRemovableWorktree(params, workspace, false);
  if (again === null) {
    return null;
  }
  if (again.head !== ready.head) {
    return refuse('busy');
  }
  return { ready: again, patchPath };
}

type ReapWorkspace = NonNullable<ReapLaneWorktreesDependencies['workspace']>;
type ConfiguredReapWorkspace = ReapWorkspace &
  Required<Pick<ReapWorkspace, 'inspectWorktreeForRemoval' | 'removeWorktree'>>;

function isConfiguredWorkspace(workspace: ReapWorkspace | undefined): workspace is ConfiguredReapWorkspace {
  return workspace?.inspectWorktreeForRemoval !== undefined && workspace.removeWorktree !== undefined;
}

/** The facts of a worktree that passed every read-only refusal check, with the narrowed values a removal needs. */
interface ReadyWorktree {
  readonly head: string;
  readonly lastActivityIso: string;
  /** True only when `allowDirty` was set and the worktree has uncommitted changes. */
  readonly dirty: boolean;
  readonly status: ValidatedRemovalFacts['status'];
}

type RemovalManifestResolution = {
  readonly manifest: RemoveWorktreeManifestInput;
  readonly approvalReference?: string;
};

/** The attempt's journal entries, read and validated; null when a refusal was reported. */
async function readPriorJournalEntries(
  params: ReapCandidateWorktreeParams,
): Promise<ActionJournalEntryRecord[] | null> {
  const { deps, run, latestAttempt, budget, refused, journalIndex } = params;
  let rawPrior: unknown;
  try {
    rawPrior = await journalIndex.entriesFor(latestAttempt.id, deps.executionJournal, budget);
  } catch {
    refused.push({ runId: run.runId, reason: 'unknown:journal-read' });
    return null;
  }
  const densePrior = readDenseArray(rawPrior, MAX_ATTEMPT_JOURNAL_ENTRIES);
  if (densePrior.kind !== 'ok') {
    refused.push({ runId: run.runId, reason: densePrior.kind === 'not-array' ? 'unknown:journal-read' : 'record-malformed' });
    return null;
  }
  // A malformed journal entry could be a completed removal or an intent this
  // reap cannot see: refuse before any inspection, approval or removal.
  const priorEntries: ActionJournalEntryRecord[] = [];
  for (const item of densePrior.items) {
    const entryRead = readActionJournalEntryRecord(item);
    if (!entryRead.ok) {
      refused.push({ runId: run.runId, reason: 'record-malformed' });
      return null;
    }
    priorEntries.push(entryRead.record);
  }
  return priorEntries;
}

function hasCompletedRemovalMarker(priorEntries: readonly ActionJournalEntryRecord[], runId: string): boolean {
  const completedMarker = removalCompletedMarker(runId);
  return priorEntries.some(
    (entry) =>
      isRecordObject(entry) &&
      entry['action'] === 'collect' &&
      entry['status'] === 'completed' &&
      typeof entry['detail'] === 'string' &&
      (entry['detail'] as string).includes(completedMarker),
  );
}

/** The sweep's per-clone listing for this candidate's clone, read once per clone. */
async function readCloneListing(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace & Required<Pick<ReapWorkspace, 'listWorktrees'>>,
): Promise<ClonePathListing> {
  const { clone, recordedHost, budget, listedPathsByClone } = params;
  const cacheKey = `${clone.path}\0${recordedHost.hostName ?? ''}`;
  const cached = listedPathsByClone.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  let listing: ClonePathListing;
  try {
    listing = readClonePathListing(
      await withBudget(workspace.listWorktrees.call(workspace, { repositoryRoot: clone.path, recordedHost }), budget),
      clone.worktreeRoot,
      clone.path,
    );
  } catch {
    listing = 'unavailable';
  }
  listedPathsByClone.set(cacheKey, listing);
  return listing;
}

/**
 * One listing per clone answers "is it still registered" for every run of
 * that clone, so the runs whose worktrees are long gone cost no per-run
 * inspection. Any doubt falls through to the per-run inspection. Returns true
 * when the worktree is gone and the outcome was reported.
 */
async function listingShowsWorktreeGone(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
): Promise<boolean> {
  const { latestAttempt, clone } = params;
  if (typeof workspace.listWorktrees !== 'function') {
    return false;
  }
  const listing = await readCloneListing(params, workspace as ConfiguredReapWorkspace & Required<Pick<ReapWorkspace, 'listWorktrees'>>);
  const recordedPath = normalisePathForCompare(latestAttempt.worktreePath);
  if (
    listing === 'unavailable' ||
    !recordedPath.startsWith(normalisePathForCompare(clone.worktreeRoot) + '/') ||
    listing.has(recordedPath)
  ) {
    return false;
  }
  await recordGoneWorktree(params);
  return true;
}

/** Reports a worktree that is gone as already removed, and journals it. */
async function recordGoneWorktree(params: ReapCandidateWorktreeParams): Promise<void> {
  const { deps, run, latestAttempt, dryRun, nowIso, budget, alreadyRemoved, journalFailed, journalIndex } = params;
  // The worktree is gone. Record it under the same keyed marker a removal
  // writes (no path in the detail), so later sweeps skip it before any read.
  // A dry run appends nothing to the journal.
  const failureReason = dryRun
    ? null
    : await recordRemovalJournalEntry(
        deps,
        latestAttempt,
        run.runId,
        nowIso,
        GONE_WORKTREE_BRANCH_TIP,
        budget,
        journalIndex,
      );
  if (failureReason !== null) {
    journalFailed.push({
      runId: run.runId,
      attemptId: latestAttempt.id,
      branchTip: GONE_WORKTREE_BRANCH_TIP,
      reason: failureReason,
    });
  }
  alreadyRemoved.push({ runId: run.runId });
}

/**
 * The end of a lane repository whose folder is gone: the clone keeps nothing for it any more, and only then is it
 * recorded, so a release that did not happen is tried again by the next pass.
 */
async function finishGoneOwnLane(params: ReapCandidateWorktreeParams, lane: OwnLane): Promise<void> {
  const kept = params.dryRun ? null : await releaseOwnLane(lane, ownLaneCall(params));
  if (kept !== null) {
    params.refused.push({ runId: params.run.runId, reason: kept });
    return;
  }
  await recordGoneWorktree(params);
}

/** The first refusal code the inspected facts call for, or null when the worktree is clean, unlocked and quiet. */
function inspectRefusalReason(runId: string, facts: ValidatedRemovalFacts, allowDirty: boolean): string | null {
  if (facts.branch === null) {
    return 'detached';
  }
  if (facts.branch !== branchForRun(runId)) {
    return 'branch-mismatch';
  }
  if (!allowDirty && facts.status.tracked + facts.status.untracked + facts.status.unmerged > 0) {
    return 'dirty';
  }
  if (facts.locked !== false) {
    return 'locked';
  }
  if (
    facts.head === null ||
    facts.lastActivity.unknown ||
    facts.lastActivity.iso === null ||
    facts.processInside === true
  ) {
    return 'busy';
  }
  if (facts.inProgressOperations.length > 0) {
    return operationsRefusalReason(facts.inProgressOperations);
  }
  // Only a definite "no process inside" goes on.
  return facts.processInside === false ? null : 'unknown:process-probe';
}

/**
 * Nested commits alone get their own reason: a person has to push the commits
 * or move the repository. Any other operation, or an item that is no string,
 * keeps the worktree under `busy`.
 */
function operationsRefusalReason(operations: readonly unknown[]): string {
  return operations.every((operation) => operation === 'nested-commits') ? 'nested-commits' : 'busy';
}

/** Reads the facts under the caller's hold (an unreadable read is unknown); null when an outcome was reported. */
async function inspectRemovableWorktree(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
  allowDirty: boolean,
): Promise<ReadyWorktree | null> {
  const { run, latestAttempt, clone, recordedHost, budget, alreadyRemoved, refused } = params;
  let rawInspect: unknown;
  try {
    rawInspect = await withBudget(
      workspace.inspectWorktreeForRemoval.call(workspace, {
        repositoryRoot: clone.path,
        worktreePath: latestAttempt.worktreePath,
        defaultRef: 'origin/main',
        recordedHost,
        ...laneRepositoryOf(params),
      }),
      budget,
    );
  } catch {
    refused.push({ runId: run.runId, reason: 'unknown:inspect-threw' });
    return null;
  }
  if (params.ownLane !== undefined) {
    const answer = snapshotPlainDataRecord(rawInspect);
    // A folder that a stopped removal set aside is put back by the same call; until then nothing is recorded as gone.
    const setAside = answer?.['reason'] === 'lane-set-aside' && !params.dryRun;
    if (answer?.['outcome'] === 'refused' && (answer['reason'] === 'lane-folder-missing' || setAside)) {
      await finishGoneOwnLane(params, params.ownLane);
      return null;
    }
    if (answer?.['outcome'] === 'refused') {
      refused.push({ runId: run.runId, reason: ownLaneReason({ outcome: 'refused', reason: answer['reason'] }) });
      return null;
    }
  }
  const inspect = readInspectResult(rawInspect);
  if (inspect.kind === 'unknown') {
    refused.push({ runId: run.runId, reason: unknownInspectReason(inspect.why) });
    return null;
  }
  if (inspect.kind === 'not-a-linked-worktree') {
    // Not listed at all: the worktree is already gone.
    alreadyRemoved.push({ runId: run.runId });
    return null;
  }
  const facts = inspect.facts;
  const reason = inspectRefusalReason(run.runId, facts, allowDirty);
  if (reason !== null || facts.head === null || facts.lastActivity.iso === null) {
    refused.push({ runId: run.runId, reason: reason ?? 'busy' });
    return null;
  }
  const dirty = facts.status.tracked + facts.status.untracked + facts.status.unmerged > 0;
  return { head: facts.head, lastActivityIso: facts.lastActivity.iso, dirty, status: facts.status };
}

/**
 * C2': the runner must prove the worktree idle before any approval is
 * consumed or any removal runs; unprovable liveness is never idle.
 */
async function runnerIsIdle(params: ReapCandidateWorktreeParams): Promise<boolean> {
  const { deps, run, latestAttempt, recordedHost, budget, refused } = params;
  const runnerForAttempt: unknown = deps.runnerForAttempt;
  const resolveRunner =
    typeof runnerForAttempt === 'object' &&
    runnerForAttempt !== null &&
    typeof (runnerForAttempt as RunnerForAttemptPort).runnerForAttempt === 'function'
      ? (runnerForAttempt as RunnerForAttemptPort)
      : undefined;
  if (resolveRunner === undefined) {
    refused.push({ runId: run.runId, reason: 'not-configured' });
    return false;
  }
  const liveness = await worktreeRunnerLiveness(resolveRunner, latestAttempt, recordedHost, budget);
  if (liveness !== 'idle') {
    refused.push({ runId: run.runId, reason: liveness === 'unknown' ? 'unknown:runner-liveness' : liveness });
    return false;
  }
  return true;
}

/**
 * The archive rule: a merged run, or a stopped run idle for seven days, may
 * be removed with its unpublished work archived under refs/archive/<runId>;
 * work already on the default branch (or patch-equivalent to it) needs no
 * ref; any other stopped run is kept. The ref is written and read back
 * BEFORE any approval is consumed or any removal runs. A dry run only asks
 * the port, read-only, what a real run would do. Returns the journal note
 * ('' when no ref is written), or null when a refusal was reported.
 */
async function checkArchiveStep(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
  ready: ReadyWorktree,
): Promise<string | null> {
  const { run, workOrder, clone, recordedHost, dryRun, nowIso, budget, refused } = params;
  const activityMs = Date.parse(ready.lastActivityIso);
  const idleLongEnough = Number.isFinite(activityMs) && Date.parse(nowIso) - activityMs >= STOPPED_IDLE_MS;
  const mayArchive = workOrder.state === 'merged' || idleLongEnough;
  if (workspace.archiveWorktreeHead === undefined) {
    refused.push({ runId: run.runId, reason: 'not-configured' });
    return null;
  }
  let rawArchive: unknown;
  try {
    rawArchive = await withBudget(
      workspace.archiveWorktreeHead.call(workspace, {
        repositoryRoot: clone.path,
        runId: run.runId,
        head: ready.head,
        defaultRef: 'refs/remotes/origin/main',
        // A dry run is read-only: it never asks the port to write a ref.
        writeRef: dryRun ? false : mayArchive,
        recordedHost,
      }),
      budget,
    );
  } catch {
    refused.push({ runId: run.runId, reason: 'archive-unknown' });
    return null;
  }
  const verdict = archiveVerdict(readOutcomeOf(rawArchive), rawArchive, dryRun, mayArchive);
  if (verdict.kind === 'refuse') {
    if (params.ownLane !== undefined && verdict.reason === 'archive-refused') {
      // Only a dry run comes here: a real one has received the head before it asks.
      refused.push({ runId: run.runId, reason: 'lane-not-received' });
      return null;
    }
    if (verdict.reason === 'unpublished-work-recent') {
      return graceReapStep(params, workspace, ready);
    }
    refused.push({ runId: run.runId, reason: verdict.reason });
    return null;
  }
  return verdict.note;
}

/**
 * The grace-period reap of a clean, terminal, never-published run. The run is already terminal
 * (so neither active nor parked) and its worktree clean (a dirty one was refused before this
 * point). After the grace since it became terminal, with no open pull request on its branch,
 * the HEAD is saved to a verified git bundle and only then may the worktree go. Returns the
 * journal note naming the bundle, or null when a refusal was reported. A dry run writes nothing.
 */
async function graceReapStep(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
  ready: ReadyWorktree,
): Promise<string | null> {
  const { deps, run, clone, recordedHost, dryRun, nowIso, budget, refused } = params;
  const refuse = (reason: string): null => {
    refused.push({ runId: run.runId, reason });
    return null;
  };
  const config = deps.graceReap;
  if (config === undefined) {
    return refuse('unpublished-work-recent');
  }
  if (ready.dirty) {
    return refuse('dirty');
  }
  const graceMs = stoppedGraceMs(deps, config);
  const sinceMs = params.terminalSinceMs;
  if (sinceMs === null || !Number.isFinite(Date.parse(nowIso)) || Date.parse(nowIso) - sinceMs < graceMs) {
    return refuse('unpublished-work-recent');
  }
  const forgeRepository = clone.forgeRepository;
  const forgeRead: unknown = deps.forgeRead;
  if (
    typeof forgeRead !== 'object' ||
    forgeRead === null ||
    typeof (forgeRead as { listOpenPullRequestHeads?: unknown }).listOpenPullRequestHeads !== 'function' ||
    workspace.bundleWorktreeHead === undefined
  ) {
    return refuse('not-configured');
  }
  if (forgeRepository === null) {
    // The run's own repository cannot be told: never fall back to the adapter's default repository.
    return refuse('unknown:forge-repository');
  }
  let rawPrs: unknown;
  try {
    rawPrs = await withBudget(
      (forgeRead as Pick<ForgeReadPort, 'listOpenPullRequestHeads'>).listOpenPullRequestHeads!({ repository: forgeRepository, timeoutMs: budget }),
      budget,
    );
  } catch {
    return refuse('unknown:forge-read');
  }
  const prs = snapshotPlainDataRecord(rawPrs);
  const list = prs === null ? null : readDenseArray(prs['pullRequests'], 100_000);
  if (prs === null || prs['outcome'] !== 'listed' || list === null || list.kind !== 'ok') {
    return refuse('unknown:forge-read');
  }
  const branch = branchForRun(run.runId);
  for (const item of list.items) {
    let row: Record<string, unknown> | null = null;
    try {
      row = snapshotPlainDataRecord(item);
    } catch {
      row = null;
    }
    // A row that cannot be read might be this run's open pull request: never bundle or remove past it.
    if (row === null || typeof row['headRef'] !== 'string') {
      return refuse('unknown:forge-row-malformed');
    }
    if (row['headRef'] === branch) {
      return refuse('open-pull-request');
    }
  }
  const bundleDir = config.bundleDir ?? defaultBundleDir(clone.path);
  let rawBundle: unknown;
  try {
    rawBundle = await withBudget(
      workspace.bundleWorktreeHead.call(workspace, {
        repositoryRoot: clone.path,
        runId: run.runId,
        head: ready.head,
        bundleDir,
        protectedRoots: [clone.path, clone.worktreeRoot, poolRootOf(clone.path), ...(config.protectedRoots ?? [])],
        // A dry run only asks whether the request is well-formed.
        write: !dryRun,
        recordedHost,
      }),
      deps.storeCallTimeoutMs ?? DEFAULT_BUNDLE_CALL_TIMEOUT_MS,
    );
  } catch (error) {
    return refuse(error instanceof StoreCallTimeoutError ? 'bundle-failed:timeout' : 'bundle-failed');
  }
  const answer = snapshotPlainDataRecord(rawBundle);
  const path = answer?.['path'];
  if (answer?.['outcome'] !== 'bundled' || typeof path !== 'string' || !isSafeAbsolutePath(path)) {
    const reason = answer?.['reason'];
    const code = typeof reason === 'string' && BUNDLE_REASON_CODES.has(reason) ? `:${reason}` : '';
    if (answer?.['outcome'] === 'refused') {
      return refuse(reason === 'bundle-dir-unsafe' ? 'bundle-dir-unsafe' : `bundle-refused${code}`);
    }
    return refuse(`bundle-failed${code}`);
  }
  return `; bundled ${path}`;
}

/** The directory holding the clone. */
function poolRootOf(clonePath: string): string {
  const trimmed = clonePath.replace(/\/+$/, '');
  return trimmed.slice(0, Math.max(trimmed.lastIndexOf('/'), 1));
}

/** `<pool root>/../worktree-bundles`, the pool root being the directory holding the clone. */
function defaultBundleDir(clonePath: string): string {
  const trimmed = clonePath.replace(/\/+$/, '');
  const pool = trimmed.slice(0, Math.max(trimmed.lastIndexOf('/'), 1));
  const parent = pool.slice(0, Math.max(pool.lastIndexOf('/'), 1));
  return `${parent === '/' ? '' : parent}/worktree-bundles`;
}

type ArchiveVerdict =
  | { readonly kind: 'continue'; readonly note: string }
  | { readonly kind: 'refuse'; readonly reason: string };

/** Maps the archive port's answer to a continue or a refusal code. */
function archiveVerdict(outcome: unknown, rawArchive: unknown, dryRun: boolean, mayArchive: boolean): ArchiveVerdict {
  if (outcome === 'published' || outcome === 'patch-equivalent') {
    return { kind: 'continue', note: '' };
  }
  if (outcome === 'unpublished') {
    // A dry run of a run that may archive continues: a real run would archive and remove.
    return dryRun && mayArchive
      ? { kind: 'continue', note: '' }
      : { kind: 'refuse', reason: 'unpublished-work-recent' };
  }
  if (outcome === 'archived' && !dryRun) {
    const writtenRef = readRefOf(rawArchive);
    return writtenRef === null
      ? { kind: 'refuse', reason: 'archive-unknown' }
      : { kind: 'continue', note: `; archived ${writtenRef}` };
  }
  // A read-only call cannot have archived anything, so a dry run's `archived` is unknown.
  return { kind: 'refuse', reason: outcome === 'refused' ? 'archive-refused' : 'archive-unknown' };
}

/**
 * A dry run never consumes an owner approval, so under `--force-unsealed` it
 * accepts only a manifest verified `sealed` (a read). Reports the refusal and
 * returns false otherwise.
 */
async function dryRunManifestAccepted(
  params: ReapCandidateWorktreeParams,
  coords: ReturnType<typeof attemptManifestCoordinates>,
): Promise<boolean> {
  const { run, forceUnsealed, refused } = params;
  if (!forceUnsealed) {
    return true;
  }
  const verdict = coords.kind === 'sealed' ? await verifySealedManifest(params, coords) : 'unavailable';
  if (verdict !== 'sealed') {
    refused.push({ runId: run.runId, reason: 'unknown:manifest-verify' });
    return false;
  }
  return true;
}

/** The manifest check's verdict; `unavailable` when the check is missing, throws or answers something unreadable. */
async function verifySealedManifest(
  params: ReapCandidateWorktreeParams,
  coords: { readonly manifestPath: string; readonly expectedManifestSha256: string },
): Promise<'sealed' | 'missing' | 'mismatch' | 'unavailable'> {
  const { deps, latestAttempt, recordedHost, budget } = params;
  const check = deps.attemptArtifact?.checkArtifactManifestForRemoval;
  if (check === undefined) {
    return 'unavailable';
  }
  const request: VerifyArtifactManifestRequest = {
    attemptId: latestAttempt.id,
    worktreePath: latestAttempt.worktreePath,
    manifestPath: coords.manifestPath,
    expectedManifestSha256: coords.expectedManifestSha256,
    recordedHost,
  };
  let rawVerdict: unknown;
  try {
    rawVerdict = await withBudget(check.call(deps.attemptArtifact as object, request), budget);
  } catch {
    return 'unavailable';
  }
  const outcome = readOutcomeOf(rawVerdict);
  // An unreadable, unknown or unrecognised verdict is never a reason to ask for approval.
  return outcome === 'sealed' || outcome === 'missing' || outcome === 'mismatch' ? outcome : 'unavailable';
}

/** Authorises an unsealed removal (consuming an owner approval); null when a refusal was reported. */
async function authorizeUnsealed(
  params: ReapCandidateWorktreeParams,
  priorEntries: readonly ActionJournalEntryRecord[],
  head: string,
): Promise<RemovalManifestResolution | null> {
  const unsealed = await authorizeUnsealedRemoval(params, priorEntries, head);
  if (unsealed.outcome === 'refused') {
    params.refused.push({ runId: params.run.runId, reason: unsealed.reason });
    return null;
  }
  return { manifest: unsealed.manifest, approvalReference: unsealed.approvalReference };
}

/** The manifest input a real removal passes, or null when a refusal was reported. */
async function resolveRemovalManifest(
  params: ReapCandidateWorktreeParams,
  coords: ReturnType<typeof attemptManifestCoordinates>,
  priorEntries: readonly ActionJournalEntryRecord[],
  head: string,
  archiveNote: string,
): Promise<RemovalManifestResolution | null> {
  const { latestAttempt, forceUnsealed, archiveUncollected, refused, run } = params;
  if (coords.kind !== 'sealed') {
    // Conductor gc only: the head was archived or bundled in this very pass (owner decision 2026-12-11).
    // A head that needed no archive (published or patch-equivalent) has nothing to protect either: at once for a
    // merged run, after the same wait as an unpublished one for a stopped run.
    const endedLongAgo =
      params.terminalSinceMs !== null && Date.parse(params.nowIso) - params.terminalSinceMs >= unsettledIdleMs(params.deps);
    if (
      !forceUnsealed &&
      archiveUncollected &&
      (archiveNote.startsWith('; archived refs/archive/') || archiveNote.startsWith('; bundled /') || ((params.isMerged || endedLongAgo) && archiveNote === ''))
    ) {
      return { manifest: { kind: 'force-unsealed', attemptId: latestAttempt.id, approvalReference: 'archive-ref' } };
    }
    return forceUnsealed ? authorizeUnsealed(params, priorEntries, head) : { manifest: { kind: 'uncollected' } };
  }
  const sealed: RemoveWorktreeManifestInput = {
    kind: 'sealed',
    attemptId: latestAttempt.id,
    manifestPath: coords.manifestPath,
    expectedManifestSha256: coords.expectedManifestSha256,
  };
  if (!forceUnsealed) {
    return { manifest: sealed };
  }
  // A genuinely sealed worktree needs no owner approval: verify it first.
  const verdict = await verifySealedManifest(params, coords);
  if (verdict === 'sealed') {
    return { manifest: sealed };
  }
  if (verdict === 'unavailable') {
    refused.push({ runId: run.runId, reason: 'unknown:manifest-verify' });
    return null;
  }
  // Missing or mismatched: fall through to the unsealed authorization.
  return authorizeUnsealed(params, priorEntries, head);
}

/** Removes the worktree and journals it; a failed append never aborts the scan. */
async function removeWorktreeAndRecord(
  params: ReapCandidateWorktreeParams,
  workspace: ConfiguredReapWorkspace,
  ready: ReadyWorktree,
  resolution: RemovalManifestResolution,
  archiveNote: string,
  savedPatchPath?: string,
): Promise<void> {
  const { deps, run, latestAttempt, clone, recordedHost, nowIso, budget, removed, refused, journalFailed, journalIndex, ownLane } =
    params;
  // The call keeps the workspace as its receiver: extracting the method
  // would lose `this`, and the adapter reads `this.options`.
  let rawResult: unknown;
  try {
    rawResult = await withBudget(
      workspace.removeWorktree.call(workspace, {
        repositoryRoot: clone.path,
        worktreeRoot: clone.worktreeRoot,
        worktreePath: latestAttempt.worktreePath,
        expectedHead: ready.head,
        expectedBranch: branchForRun(run.runId),
        expectedLastActivityIso: ready.lastActivityIso,
        recordedHost,
        manifest: resolution.manifest,
        ...laneRepositoryOf(params),
      }),
      ownLane === undefined ? budget : (deps.storeCallTimeoutMs ?? OWN_LANE_CALL_TIMEOUT_MS),
    );
  } catch {
    // A call cut short before the removal (or after it, ambiguously) leaves
    // state the next reap pass completes: reported unknown, never a guess.
    refused.push({ runId: run.runId, reason: 'unknown:remove-threw' });
    return;
  }
  const result = readRemoveResult(rawResult, ownLane !== undefined);
  if (result.kind === 'removed') {
    const kept = ownLane === undefined ? null : await releaseOwnLane(ownLane, ownLaneCall(params));
    if (kept !== null) {
      // Not journalled: the next pass finds the folder gone and releases what the clone still keeps.
      refused.push({ runId: run.runId, reason: kept });
      return;
    }
    const failureReason = await recordRemovalJournalEntry(
      deps,
      latestAttempt,
      run.runId,
      nowIso,
      result.branchTip,
      budget,
      journalIndex,
      resolution.approvalReference,
      // Only the patch file's name is journalled, never a path.
      archiveNote + (savedPatchPath === undefined ? '' : `; patch=${savedPatchPath.slice(savedPatchPath.lastIndexOf('/') + 1)}`),
    );
    if (failureReason !== null) {
      journalFailed.push({
        runId: run.runId,
        attemptId: latestAttempt.id,
        branchTip: result.branchTip,
        reason: failureReason,
      });
    }
    removed.push(
      savedPatchPath === undefined
        ? { runId: run.runId, branchTip: result.branchTip }
        : { runId: run.runId, branchTip: result.branchTip, patchPath: savedPatchPath },
    );
  } else if (result.kind === 'refused') {
    refused.push({ runId: run.runId, reason: result.reason });
  } else {
    // `partial`, `unknown` or an unrecognised answer: the worktree may or may
    // not be removed. Reported as refused so the exit code says unresolved.
    refused.push({ runId: run.runId, reason: result.reason ?? 'unknown:remove-answer' });
  }
}

/** The `outcome` of an adapter answer, or null when it is not a readable plain record. */
/** The archive ref an `archived` answer names, only when it is under refs/archive/. */
function readRefOf(raw: unknown): string | null {
  try {
    const snap = snapshotPlainDataRecord(raw);
    const ref = snap === null ? null : snap['ref'];
    return typeof ref === 'string' && ref.startsWith('refs/archive/') && ref.length <= 256 && !hasControlCharacter(ref)
      ? ref
      : null;
  } catch {
    return null;
  }
}

function readOutcomeOf(raw: unknown): unknown {
  try {
    const snap = snapshotPlainDataRecord(raw);
    return snap === null ? null : snap['outcome'];
  } catch {
    return null;
  }
}

type ValidatedRemovalFacts = {
  readonly head: string | null;
  readonly branch: string | null;
  readonly status: { readonly tracked: number; readonly untracked: number; readonly unmerged: number };
  readonly locked: boolean;
  readonly inProgressOperations: readonly unknown[];
  /** Whether a live process has its working directory inside; null when that could not be told or was not answered. */
  readonly processInside: boolean | null;
  readonly lastActivity: { readonly iso: string | null; readonly unknown: boolean };
};

type InspectRead =
  | { readonly kind: 'inspected'; readonly facts: ValidatedRemovalFacts }
  | { readonly kind: 'not-a-linked-worktree' }
  | { readonly kind: 'unknown'; readonly why: InspectWhy };

/** The fixed vocabulary of an unreadable inspection; never raw port text, stderr or a path. */
type InspectWhy =
  | 'inspect-malformed'
  | 'inspect-invalid-request'
  | 'inspect-refused'
  | 'inspect-outcome'
  | 'inspect-timeout'
  | 'inspect-unanswered'
  | 'host-unresolved'
  | 'host-unreachable';

/** Maps the port's free-text unknown reason to one fixed code by keyword; the text itself is dropped. */
function inspectUnknownWhy(reason: unknown): InspectWhy {
  const text = typeof reason === 'string' ? reason.slice(0, 256).toLowerCase() : '';
  // The recorded host could not be turned into an executor (the installation is absent, invalid or no longer
  // names it): nothing was ever asked of the host, so it is not an unreachable host.
  if (/no executor|could not be resolved|changed or was removed/.test(text)) {
    return 'host-unresolved';
  }
  // The host was asked and the transport never answered.
  if (/executor|host|ssh|unreachable|connect/.test(text)) {
    return 'host-unreachable';
  }
  if (/time|never answered/.test(text)) {
    return 'inspect-timeout';
  }
  return 'inspect-unanswered';
}

/** The refusal code of an unreadable inspection. */
function unknownInspectReason(why: InspectWhy): string {
  return why === 'host-unreachable' ? 'unknown:host-unreachable' : `unknown:${why}`;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The inspection answer as validated facts. Anything but a well-formed
 * `inspected` answer, or a `not-a-linked-worktree` refusal, is `unknown`:
 * a hostile or malformed answer is never read as clean, idle or empty.
 */
function readInspectResult(raw: unknown): InspectRead {
  try {
    const snap = snapshotPlainDataRecord(raw);
    if (snap === null) {
      return { kind: 'unknown', why: 'inspect-malformed' };
    }
    if (snap['outcome'] === 'refused') {
      if (snap['reason'] === 'not-a-linked-worktree') {
        return { kind: 'not-a-linked-worktree' };
      }
      return { kind: 'unknown', why: snap['reason'] === 'invalid-request' ? 'inspect-invalid-request' : 'inspect-refused' };
    }
    if (snap['outcome'] === 'unknown') {
      return { kind: 'unknown', why: inspectUnknownWhy(snap['reason']) };
    }
    if (snap['outcome'] !== 'inspected') {
      return { kind: 'unknown', why: 'inspect-outcome' };
    }
    const facts = snapshotPlainDataRecord(snap['facts']);
    const status = facts === null ? null : snapshotPlainDataRecord(facts['status']);
    const lastActivity = facts === null ? null : snapshotPlainDataRecord(facts['lastActivity']);
    if (facts === null || status === null || lastActivity === null) {
      return { kind: 'unknown', why: 'inspect-malformed' };
    }
    const operations = readDenseArray(facts['inProgressOperations'], 4_096);
    const { head, branch, locked } = facts;
    const { tracked, untracked, unmerged } = status;
    const { iso, unknown } = lastActivity;
    if (
      operations.kind !== 'ok' ||
      typeof locked !== 'boolean' ||
      (branch !== null && typeof branch !== 'string') ||
      (head !== null && (typeof head !== 'string' || !COMMIT_HEX_RE.test(head))) ||
      !isNonNegativeSafeInteger(tracked) ||
      !isNonNegativeSafeInteger(untracked) ||
      !isNonNegativeSafeInteger(unmerged) ||
      typeof unknown !== 'boolean' ||
      (iso !== null && typeof iso !== 'string')
    ) {
      return { kind: 'unknown', why: 'inspect-malformed' };
    }
    return {
      kind: 'inspected',
      facts: {
        head: head as string | null,
        branch: branch as string | null,
        status: { tracked, untracked, unmerged },
        locked,
        inProgressOperations: operations.items,
        processInside: typeof facts['processInside'] === 'boolean' ? facts['processInside'] : null,
        lastActivity: { iso: iso as string | null, unknown },
      },
    };
  } catch {
    return { kind: 'unknown', why: 'inspect-malformed' };
  }
}

type RemoveRead =
  | { readonly kind: 'removed'; readonly branchTip: string }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason?: string };

/** The removal answer: only a declared refusal or a removal with a real tip is reported as such. */
function readRemoveResult(raw: unknown, ownLane: boolean): RemoveRead {
  try {
    const snap = snapshotPlainDataRecord(raw);
    if (snap === null) {
      return { kind: 'unknown' };
    }
    const { outcome, branchTip, reason } = snap;
    if (outcome === 'removed' && typeof branchTip === 'string' && COMMIT_HEX_RE.test(branchTip)) {
      return { kind: 'removed', branchTip };
    }
    if (outcome === 'refused' && typeof reason === 'string' && DECLARED_REMOVE_REFUSALS.has(reason)) {
      return { kind: 'refused', reason };
    }
    if (outcome === 'refused' && ownLane) {
      return { kind: 'refused', reason: ownLaneReason({ outcome, reason }) };
    }
    // The one unknown answer that says where the folder is.
    return ownLane && typeof reason === 'string' && reason.startsWith('lane-set-aside:')
      ? { kind: 'unknown', reason: ownLaneReason({ outcome, reason }) }
      : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * Ask the attempt's recorded runner what runs in its worktree. Only an
 * explicit `idle` is `idle`; `running` is `busy`; a missing runner, a missing
 * inspect method, a throw, a timeout or any other answer is `unknown`.
 */
async function worktreeRunnerLiveness(
  runnerForAttempt: RunnerForAttemptPort,
  attempt: AttemptRecord,
  recordedHost: AttemptRunnerRecord,
  budget: number,
): Promise<'idle' | 'busy' | 'unknown'> {
  let state: unknown;
  try {
    const selection: unknown = runnerForAttempt.runnerForAttempt({ runner: recordedHost });
    if (!isRecordObject(selection) || selection['ok'] !== true) {
      return 'unknown';
    }
    const runner = selection['runner'];
    if (typeof runner !== 'object' || runner === null) {
      return 'unknown';
    }
    const inspect = (runner as { inspectWorktreeRun?: unknown }).inspectWorktreeRun;
    if (typeof inspect !== 'function') {
      return 'unknown';
    }
    // Called on the runner: the production adapters read `this`.
    state = await withBudget(
      inspect.call(runner, {
        attemptId: attempt.id,
        worktreePath: attempt.worktreePath,
        runner: recordedHost,
      }) as Promise<unknown>,
      budget,
    );
  } catch {
    return 'unknown';
  }
  // A hostile runner response can be a Proxy with a throwing
  // `getPrototypeOf` trap or a throwing `state` getter, so the post-try reads
  // are guarded too: a non-plain or unreadable state is `unknown`.
  try {
    if (!isRecordObject(state)) {
      return 'unknown';
    }
    if (state['state'] === 'running') {
      return 'busy';
    }
    return state['state'] === 'idle' ? 'idle' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The manifest coordinates handed to `removeWorktree` (mirrors the port type). */
type RemoveWorktreeManifestInput = Parameters<NonNullable<WorkspacePort['removeWorktree']>>[0]['manifest'];

type UnsealedAuthorizationOutcome =
  | {
      readonly outcome: 'authorized';
      readonly manifest: RemoveWorktreeManifestInput;
      readonly approvalReference: string;
    }
  | { readonly outcome: 'refused'; readonly reason: string };

/**
 * C2': the `--force-unsealed` authorization path. Records a
 * crash-recoverable intent journal entry before asking, then consumes a
 * scoped one-way owner approval; the recorded approval reference travels into
 * the removal request (which re-runs every git and activity guard) and into
 * the completed journal entry. A blocked or unknown authorization consumes
 * nothing and removes nothing.
 */
async function authorizeUnsealedRemoval(
  params: ReapCandidateWorktreeParams,
  priorEntries: readonly ActionJournalEntryRecord[],
  expectedHeadSha: string,
): Promise<UnsealedAuthorizationOutcome> {
  const { deps, run, latestAttempt, workOrder, clone, nowIso, budget, journalIndex } = params;
  const authorize = deps.actionAuthorization?.authorizeUnsealedWorktreeRemoval;
  if (authorize === undefined) {
    return { outcome: 'refused', reason: 'not-configured' };
  }
  const intentId = unsealedIntentEntryId(latestAttempt.id, run.runId);
  const requestDigest = unsealedRemovalRequestDigest(
    {
      attemptId: latestAttempt.id,
      expectedHeadSha,
      projectId: workOrder.projectId,
      repositoryRoot: clone.path,
      runId: run.runId,
      worktreePath: latestAttempt.worktreePath,
      worktreeRoot: clone.worktreeRoot,
    },
    deps.computeDigest ?? simpleDeterministicHexDigest,
  );
  if (!/^[0-9a-f]{64}$/.test(requestDigest)) {
    return { outcome: 'refused', reason: 'unknown:authorization' };
  }
  // F129: any prior intent of this attempt must be exactly this request;
  // a retry under a changed id or coordinate is refused before any write.
  const intentPrefix = unsealedIntentPrefix(latestAttempt.id);
  const priorIntents = priorEntries.filter(
    (entry) =>
      isRecordObject(entry) &&
      ((typeof entry['id'] === 'string' && entry['id'].startsWith(intentPrefix)) ||
        (entry['action'] === 'collect' &&
          entry['status'] === 'intent-recorded' &&
          typeof entry['detail'] === 'string' &&
          entry['detail'].startsWith('Authorizing unsealed worktree removal'))),
  );
  if (priorIntents.length > 0) {
    const prior = priorIntents[0];
    const priorDetail = isRecordObject(prior) ? prior['detail'] : undefined;
    if (
      priorIntents.length !== 1 ||
      !isRecordObject(prior) ||
      prior['id'] !== intentId ||
      typeof priorDetail !== 'string' ||
      INTENT_DIGEST_RE.exec(priorDetail)?.[1] !== requestDigest
    ) {
      return { outcome: 'refused', reason: 'intent-digest-mismatch' };
    }
  } else {
    try {
      const intentEntry: ActionJournalEntryRecord = {
        id: intentId,
        attemptId: latestAttempt.id,
        workOrderId: latestAttempt.workOrderId,
        action: 'collect',
        baseCommit: latestAttempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'intent-recorded',
        sessionId: null,
        detail:
          `Authorizing unsealed worktree removal for attempt ${latestAttempt.id} ` +
          `on branch ${branchForRun(run.runId)}; requestDigest=${requestDigest}`,
      };
      try {
        await withBudget(deps.executionJournal.appendJournalEntry(intentEntry), budget);
      } catch (error) {
        journalIndex.markStale(latestAttempt.id);
        throw error;
      }
      journalIndex.recordAppended(intentEntry);
    } catch {
      return { outcome: 'refused', reason: 'unknown:authorization' };
    }
  }
  let rawAnswer: unknown;
  try {
    rawAnswer = await withBudget(
      authorize.call(deps.actionAuthorization as object, {
        projectId: workOrder.projectId,
        runId: run.runId,
        attemptId: latestAttempt.id,
        worktreePath: latestAttempt.worktreePath,
        expectedHeadSha,
        nowIso,
      }),
      budget,
    );
  } catch {
    return { outcome: 'refused', reason: 'unknown:authorization' };
  }
  let answer: Record<string, unknown> | null;
  try {
    answer = snapshotPlainDataRecord(rawAnswer);
  } catch {
    answer = null;
  }
  if (answer === null) {
    return { outcome: 'refused', reason: 'unknown:authorization' };
  }
  if (answer['outcome'] === 'blocked') {
    return { outcome: 'refused', reason: 'unapproved-force-unsealed' };
  }
  const approvalReference = answer['approvalReference'];
  if (answer['outcome'] !== 'approved' || !isSafeIdentifier(approvalReference)) {
    return { outcome: 'refused', reason: 'unknown:authorization' };
  }
  return {
    outcome: 'authorized',
    manifest: {
      kind: 'force-unsealed',
      attemptId: latestAttempt.id,
      approvalReference,
    },
    approvalReference,
  };
}

/**
 * Append one `collect` journal entry on the latest attempt recording the
 * removal, the kept branch's tip and — when the removal was force-unsealed —
 * the consumed approval reference. The worktree path is never written into
 * `detail`. On any failure the primary append is retried as a best-effort
 * `ambiguous` entry carrying the sanitised failure reason, and the reason is
 * returned so the caller can report the removal in `journalFailed`; never
 * throws.
 */
async function recordRemovalJournalEntry(
  deps: ReapLaneWorktreesDependencies,
  attempt: AttemptRecord,
  runId: string,
  nowIso: string,
  branchTip: string,
  budget: number,
  journalIndex: SweepJournalIndex,
  approvalReference?: string,
  archiveNote = '',
): Promise<string | null> {
  const detail =
    `Removed the lane worktree for attempt ${attempt.id}; ` +
    `branch ${branchForRun(runId)} kept at ${branchTip}` +
    (approvalReference !== undefined ? `; approvalRef=${approvalReference}` : '') +
    archiveNote;
  try {
    const rawEntries: unknown = await journalIndex.entriesFor(attempt.id, deps.executionJournal, budget);
    const dense = readDenseArray(rawEntries, MAX_ATTEMPT_JOURNAL_ENTRIES);
    if (dense.kind !== 'ok') {
      throw new Error('journal entries unreadable');
    }
    const listed: Record<string, unknown>[] = [];
    for (const item of dense.items) {
      const snap = snapshotPlainDataRecord(item);
      if (snap === null) {
        throw new Error('journal entries unreadable');
      }
      listed.push(snap);
    }
    const intentPrefix = unsealedIntentPrefix(attempt.id);
    // Intent entries never consume a sequence number, so the completed id
    // stays `${attempt.id}:collect:${nonIntentCount + 1}` — `1` for a plain
    // sealed removal. A retry that would collide falls back to a keyed id.
    const nonIntentCount = listed.filter(
      (entry) => !(typeof entry['id'] === 'string' && entry['id'].startsWith(intentPrefix)),
    ).length;
    let id = `${attempt.id}:collect:${nonIntentCount + 1}`;
    if (listed.some((entry) => entry['id'] === id)) {
      id = `${attempt.id}:collect:completed:${runId}`;
    }
    const entry: ActionJournalEntryRecord = {
      id,
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'collect',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: null,
      detail,
    };
    try {
      await withBudget(deps.executionJournal.appendJournalEntry(entry), budget);
    } catch (appendError) {
      // A timed-out append may still have landed: read this attempt per attempt from now on.
      journalIndex.markStale(attempt.id);
      throw appendError;
    }
    journalIndex.recordAppended(entry);
    return null;
  } catch (error) {
    const reason = sanitizeJournalFailureReason(error);
    // Best-effort fallback: record the failed append as ambiguous evidence.
    try {
      const fallback: ActionJournalEntryRecord = {
        id: `${attempt.id}:collect:reap-journal-failed:${runId}:${nowIso}`,
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'collect',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail:
          `Removed the lane worktree for attempt ${attempt.id} ` +
          `(branch ${branchForRun(runId)} kept at ${branchTip}); ` +
          `journal append failed: ${reason}`,
      };
      try {
        await withBudget(deps.executionJournal.appendJournalEntry(fallback), budget);
      } catch (fallbackError) {
        journalIndex.markStale(attempt.id);
        throw fallbackError;
      }
      journalIndex.recordAppended(fallback);
    } catch {
      // Even the fallback append failed; the failure still surfaces via `journalFailed`.
    }
    return reason;
  }
}

/**
 * A safe, non-secret reason for a failed journal append: the trimmed error
 * message, or `journal-append-failed` when there is none, redacted when it
 * matches a secret shape, a lane-diff secret pattern or carries a filesystem
 * path, and capped at 500 characters.
 */
function sanitizeJournalFailureReason(error: unknown): string {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : 'journal-append-failed';
  const carriesPath = message.includes('/') || message.includes('\\');
  if (
    containsSecretShape(message) ||
    LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(message)) ||
    carriesPath
  ) {
    return 'journal-append-failed (redacted)';
  }
  return message.slice(0, 500);
}
