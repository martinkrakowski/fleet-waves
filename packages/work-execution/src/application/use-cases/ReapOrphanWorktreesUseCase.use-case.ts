// @generated use-case scaffold — refined for GCU3.
/**
 * ReapOrphanWorktreesUseCase: on the operator's explicit request, report and
 * (with `dryRun: false`) remove the registered worktrees no run owns, so a
 * backlog of legacy and leftover worktrees stops filling the lane host's disk.
 *
 * Per configured active project clone it lists the clone's registered
 * worktrees and the entries under its worktree root, then classifies each
 * worktree directly under the root, in this order, and touches only the last
 * class:
 *  1. helper-prefixed names (`hand-`, `review-`, `h<n>-`, ...): never touched;
 *  2. a name a live run, attempt or held reservation owns: never touched;
 *  3. detached HEAD, a locked entry, a dirty (tracked, untracked or unmerged),
 *     busy or mid-operation worktree: never touched;
 *  4. activity inside the retention window, or unknown: never touched;
 *  5. an eligible registered orphan: its HEAD is archived under
 *     `refs/archive/*` (written and read back) unless already on the default
 *     branch, and only then removed with `git worktree remove` (no force, no
 *     branch command, no prune).
 * Unregistered directories and plain files under the root are only counted.
 *
 * Folders that are git repositories of their own (`kept-own-lanes.ts`) join at step 2 once their record is closed. Their
 * work is received into the clone before step 5, and the removal is the guarded one of the lane reaper. While no attempt
 * has such a folder, nothing about them is asked.
 *
 * Every answer from a store or the workspace is read once, through a bounded
 * dense-array or plain-record snapshot, and every outbound call runs under a
 * deadline: an unreadable, malformed or late answer is a typed outcome or a
 * per-worktree `unknown`, and never a removal.
 */

import type { AttemptRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import { listClonesOnce } from '../../domain/homed-clones.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import { isCalendarDateTime, readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';
import type {
  OwnLaneFolderView,
  OwnLaneOrphans,
  ReapOrphanWorktreesCounts,
  ReapOrphanWorktreesPort,
  ReapOrphanWorktreesRequest,
  ReapOrphanWorktreesResult,
} from '../ports/in/ReapOrphanWorktreesPort.in-port.js';
import type { LaneRepositoryPort, RemoveStaleReceivesRequest } from '../ports/out/LaneRepositoryPort.out-port.js';
import { keptOwnLanes, ownLaneRecords, type KeptOwnLane, type KeptOwnLanesPort } from './kept-own-lanes.js';
import { OWN_LANE_CALL_TIMEOUT_MS, ownLaneReason, releaseOwnLane, secureOwnLane } from './own-lane-cleanup.js';

/** The reads and workspace calls the sweep needs; narrowed so composition supplies only what it has. */
export interface ReapOrphanWorktreesDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations'>;
  /**
   * When present, a released attempt (ended, collected or cancelled) whose work order is merged or stopped no
   * longer owns its worktree: no further dispatch can reuse it. Absent: every attempt owns its worktree, as before.
   * A work order that is missing, unreadable or in any other state keeps its attempts' worktrees owned.
   */
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  /** Absent (or without `listActiveProfiles`): the sweep answers `not-configured`. */
  readonly profileRead?: ProjectProfileReadPort;
  readonly workspace?: Pick<
    WorkspacePort,
    | 'listWorktrees'
    | 'listWorktreeRootEntries'
    | 'inspectWorktreeForRemoval'
    | 'archiveWorktreeHead'
    | 'removeOrphanWorktree'
  > &
    Partial<Pick<WorkspacePort, 'removeWorktree'>>;
  /** Absent: folders that are lane repositories are left alone and counted as unregistered. */
  readonly laneRepository?: KeptOwnLanesPort & Pick<LaneRepositoryPort, 'removeStaleReceives'>;
  /**
   * The routing block that names a clone's host for the workspace's calls. The
   * composition root fills in the alias and runner port the installation
   * confirms; absent, a bare block that names only the host is used.
   */
  readonly recordedHostFor?: (hostName: string) => AttemptRunnerRecord;
  /**
   * The host holding a homed host's worktrees, undefined for every other host. A homed host's clone entry is
   * never scanned under its own name. Absent: every entry is scanned.
   */
  readonly worktreeHostOf?: (hostName: string) => string | undefined;
  /** Clock override; production uses the system clock. */
  readonly now?: () => string;
  /** The deadline of one outbound call. Default 15 s. */
  readonly storeCallTimeoutMs?: number;
}

const DEFAULT_STORE_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_RETENTION_HOURS = 168;
const DEFAULT_MAX_REMOVALS = 20;
/** Worktrees inspected at once; removals are always one at a time. */
const INSPECT_CONCURRENCY = 4;
const MAX_PROFILES = 256;
const MAX_CLONES_PER_PROFILE = 64;
const MAX_RUNS = 20_000;
const MAX_RUN_ATTEMPT_IDS = 1_024;
const MAX_ATTEMPTS = 100_000;
const MAX_RESERVATIONS = 10_000;
const MAX_WORK_ORDERS = 100_000;
const MAX_WORKTREES_PER_CLONE = 20_000;
const MAX_ROOT_ENTRIES_PER_CLONE = 50_000;
const MAX_IN_PROGRESS = 64;
const MAX_PATH_CHARS = 4_096;
/** Stands for the archive ref or the default branch that was proven to hold the head just before. */
const ARCHIVE_REF_APPROVAL = 'archive-ref';
const COMMIT_HEX_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Names that mark a helper's worktree or a fleet-internal one: never touched. */
const HELPER_PREFIX_RE = /^(?:brief-main|hand-|salv|review-|h[0-9]+-|doc-|pf|aa|rem|inv|gc)/;


/** True when a live run, unfinished attempt or held reservation owns the worktree, by path, name or branch. */
function ownedByLive(live: LiveSet, worktree: { readonly path: string; readonly name: string; readonly branch: string | null }): boolean {
  return (
    live.paths.has(worktree.path) ||
    live.names.has(worktree.name) ||
    (worktree.branch !== null && live.names.has(worktree.branch.replace(/^fleet\//, '')))
  );
}

class CallTimeoutError extends Error {}

async function withBudget<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimeoutError('call exceeded its budget')), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** A thrown outbound call, as the failure it is: a late answer or any other error. */
type StoreFailure = 'timeout' | 'unreadable';

/** The parts of the request the sweep reads, validated once. */
interface ValidRequest {
  readonly dryRun: boolean;
  readonly retentionMs: number;
  readonly maxRemovals: number;
  readonly deadlineAtMs: number | null;
  readonly nowIso: string | null;
  readonly renew: (() => Promise<boolean>) | null;
  readonly hostNames: readonly string[] | null;
}

/**
 * The strict runtime-input guard: a null, a primitive, an unreadable
 * (throwing-getter) request or any out-of-bounds field is refused before any
 * port is called. The single validated snapshot is read once and the original
 * object is never read again.
 */
function validateRequest(input: unknown): ValidRequest | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(input);
  } catch {
    return null;
  }
  if (snap === null || typeof snap['dryRun'] !== 'boolean') {
    return null;
  }
  const retentionHours = snap['retentionHours'] === undefined ? DEFAULT_RETENTION_HOURS : snap['retentionHours'];
  if (
    typeof retentionHours !== 'number' ||
    !Number.isSafeInteger(retentionHours) ||
    retentionHours < 1 ||
    retentionHours > 8760
  ) {
    return null;
  }
  const maxRemovals = snap['maxRemovals'] === undefined ? DEFAULT_MAX_REMOVALS : snap['maxRemovals'];
  if (typeof maxRemovals !== 'number' || !Number.isSafeInteger(maxRemovals) || maxRemovals < 1 || maxRemovals > 1000) {
    return null;
  }
  const deadlineAtMs = snap['deadlineAtMs'];
  if (deadlineAtMs !== undefined && (typeof deadlineAtMs !== 'number' || !Number.isFinite(deadlineAtMs))) {
    return null;
  }
  const nowIso = snap['nowIso'];
  if (nowIso !== undefined && (typeof nowIso !== 'string' || nowIso.length > 64 || !isCalendarDateTime(nowIso))) {
    return null;
  }
  const renew = snap['renew'];
  if (renew !== undefined && typeof renew !== 'function') {
    return null;
  }
  const hostNames = readBoundedDenseArray(snap['hostNames'], 64);
  if (
    snap['hostNames'] !== undefined &&
    (hostNames === null || hostNames.array.some((name) => typeof name !== 'string' || name === ''))
  ) {
    return null;
  }
  return {
    hostNames: hostNames === null ? null : (hostNames.array as readonly string[]),
    dryRun: snap['dryRun'],
    retentionMs: retentionHours * 3_600_000,
    maxRemovals,
    deadlineAtMs: deadlineAtMs === undefined ? null : deadlineAtMs,
    nowIso: nowIso === undefined ? null : nowIso,
    renew: renew === undefined ? null : (renew as () => Promise<boolean>),
  };
}

/** A helper's branch (`helper/...`), whatever the worktree directory is called: never touched. */
function isHelperBranch(branch: string | null): boolean {
  return branch !== null && /^(?:refs\/heads\/)?helper\//.test(branch);
}

/** What live runs, attempts and reservations own: worktree paths and names. */
interface LiveSet {
  readonly paths: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  /** Every attempt, when one of them has a lane repository; otherwise none. */
  readonly attempts: readonly AttemptRecord[];
  /** Paths that an attempt still open, or a reservation, names. Unlike `paths` without those of ended runs. */
  readonly openPaths: ReadonlySet<string>;
}

type LaneRepositorySweepPort = NonNullable<ReapOrphanWorktreesDependencies['laneRepository']>;
type MutableOwn = { folders: OwnLaneFolderView[]; basesReleased: number; basesKept: OwnLaneOrphans['basesKept'][number][]; staleReceives: number; problems: string[] };

/** One clone's lane repositories: the folders by path, and which of them are candidates for a removal. */
interface CloneOwnLanes {
  readonly folders: ReadonlySet<string>;
  readonly candidates: readonly RegisteredWorktree[];
}

type ReadFailure = 'store-unreadable' | 'record-malformed' | 'timeout';

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ReadFailure };

function lastSegment(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? path : path.slice(index + 1);
}

function isSafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PATH_CHARS &&
    value.startsWith('/') &&
    !value.includes('\0')
  );
}

/** A clone the sweep scans. */
interface Clone {
  readonly path: string;
  readonly worktreeRoot: string;
  readonly hostName: string;
  readonly defaultRef: string;
  readonly projectId: string;
  readonly repositoryAddress: unknown;
}

/** One worktree directly under a root, as the workspace lists it. */
interface RegisteredWorktree {
  readonly path: string;
  readonly name: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly locked: boolean;
  readonly prunable: boolean;
  /** Set for a lane repository, which git does not list. */
  readonly own?: KeptOwnLane;
}

/** One worktree's removal facts, read once. */
interface Facts {
  readonly head: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly activityIso: string | null;
  readonly activityUnknown: boolean;
}

function newCounts(): { -readonly [K in keyof ReapOrphanWorktreesCounts]: number } {
  return {
    clones: 0,
    registered: 0,
    helperPrefixed: 0,
    unregisteredDirs: 0,
    nonDirFiles: 0,
    liveReferenced: 0,
    detachedHead: 0,
    dirtyOrBusy: 0,
    recentOrActive: 0,
    prunable: 0,
    eligible: 0,
    removed: 0,
    refused: 0,
    unknown: 0,
  };
}

/** A ref-safe archive id for an orphan: `orphan-<name>`, at most 128 characters. */
function archiveIdFor(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/\.{2,}/g, '.-');
  const id = `orphan-${safe}`.slice(0, 120);
  return id.endsWith('.lock') ? `${id}-` : id;
}

function readFacts(raw: unknown): Facts | null {
  const answer = snapshotPlainDataRecord(raw);
  if (answer === null || answer['outcome'] !== 'inspected') {
    return null;
  }
  const facts = snapshotPlainDataRecord(answer['facts']);
  if (facts === null) {
    return null;
  }
  const status = snapshotPlainDataRecord(facts['status']);
  const activity = snapshotPlainDataRecord(facts['lastActivity']);
  const operations = readBoundedDenseArray(facts['inProgressOperations'], MAX_IN_PROGRESS);
  if (status === null || activity === null || operations === null) {
    return null;
  }
  const count = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const tracked = count(status['tracked']);
  const untracked = count(status['untracked']);
  const unmerged = count(status['unmerged']);
  const head = facts['head'];
  const branch = facts['branch'];
  const iso = activity['iso'];
  if (
    tracked === null ||
    untracked === null ||
    unmerged === null ||
    typeof head !== 'string' ||
    !COMMIT_HEX_RE.test(head) ||
    (branch !== null && typeof branch !== 'string') ||
    typeof facts['detached'] !== 'boolean' ||
    typeof facts['locked'] !== 'boolean' ||
    typeof activity['unknown'] !== 'boolean' ||
    (iso !== null && (typeof iso !== 'string' || iso.length > 64))
  ) {
    return null;
  }
  return {
    head,
    branch,
    detached: facts['detached'] === true || branch === null,
    dirty: tracked > 0 || untracked > 0 || unmerged > 0,
    // An unanswered process probe (null) is busy; a probe the adapter does not run (absent) is not.
    busy: facts['locked'] === true || operations.length > 0 || facts['processInside'] === true || facts['processInside'] === null,
    activityIso: iso,
    activityUnknown: activity['unknown'] === true || iso === null,
  };
}

/** The archive answer's outcome, and the written ref when it archived. */
function readArchive(raw: unknown): { readonly outcome: string; readonly ref: string | null } {
  const answer = snapshotPlainDataRecord(raw);
  if (answer === null || typeof answer['outcome'] !== 'string') {
    return { outcome: 'unknown', ref: null };
  }
  const ref = answer['ref'];
  return { outcome: answer['outcome'], ref: typeof ref === 'string' && ref.startsWith('refs/archive/') ? ref : null };
}

export class ReapOrphanWorktreesUseCase implements ReapOrphanWorktreesPort {
  constructor(private readonly deps: ReapOrphanWorktreesDependencies) {}

  async reapOrphanWorktrees(request: ReapOrphanWorktreesRequest): Promise<ReapOrphanWorktreesResult> {
    const req = validateRequest(request);
    if (req === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const { profileRead, workspace } = this.deps;
    if (
      profileRead?.listActiveProfiles === undefined ||
      workspace?.listWorktrees === undefined ||
      workspace.listWorktreeRootEntries === undefined ||
      workspace.inspectWorktreeForRemoval === undefined ||
      workspace.archiveWorktreeHead === undefined ||
      (!req.dryRun && workspace.removeOrphanWorktree === undefined)
    ) {
      return { outcome: 'unknown', reason: 'not-configured', removedPaths: [] };
    }
    const budget = this.deps.storeCallTimeoutMs ?? DEFAULT_STORE_CALL_TIMEOUT_MS;
    const nowIso = req.nowIso ?? (this.deps.now ?? (() => new Date().toISOString()))();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }

    const expired = (): boolean => req.deadlineAtMs !== null && Date.now() >= req.deadlineAtMs;
    let capped = false;
    if (expired()) {
      return { outcome: 'completed', dryRun: req.dryRun, capped: true, counts: newCounts(), wouldRemove: [], removedPaths: [] };
    }

    const profiles = await this.readClones(budget);
    if (!profiles.ok) {
      return { outcome: 'unknown', reason: profiles.reason, removedPaths: [] };
    }
    const hostFilter = req.hostNames;
    const wanted = (hostName: string): boolean => hostFilter === null || hostFilter.includes(hostName);
    const clonesToScan = profiles.value.clones.filter((clone) => wanted(clone.hostName));
    const hostsFailed = new Set(profiles.value.unmatched.filter(wanted)).size;
    const live = await this.readLive(budget);
    if (!live.ok) {
      return { outcome: 'unknown', reason: live.reason, removedPaths: [] };
    }

    // Read every clone's listings first: a clone that cannot be read stops the pass before any removal.
    const listings: { readonly clone: Clone; readonly worktrees: readonly RegisteredWorktree[]; readonly entries: readonly { readonly name: string; readonly kind: 'dir' | 'file' }[] }[] = [];
    for (const clone of clonesToScan) {
      if (expired()) {
        capped = true;
        break;
      }
      const listed = await this.readListing(clone, budget);
      if (!listed.ok) {
        return { outcome: 'unknown', reason: listed.reason, removedPaths: [] };
      }
      listings.push({ clone, ...listed.value });
    }

    const counts = newCounts();
    const wouldRemove: string[] = [];
    const removedPaths: string[] = [];
    const own: MutableOwn = { folders: [], basesReleased: 0, basesKept: [], staleReceives: 0, problems: [] };
    const { laneRepository } = this.deps;
    const asksForOwn = laneRepository !== undefined && live.value.attempts.length > 0;

    for (const { clone, worktrees, entries } of listings) {
      counts.clones += 1;
      const registeredPaths = new Set(worktrees.map((w) => w.path));
      let ownLanes: CloneOwnLanes = { folders: new Set(), candidates: [] };
      if (asksForOwn) {
        const dirs = entries.filter(({ kind }) => kind === 'dir').map(({ name }) => `${clone.worktreeRoot}/${name}`);
        const unlisted = dirs.filter((path) => !registeredPaths.has(path));
        const renewed = req.dryRun || req.renew === null ? null : await this.guarded(req.renew, budget);
        const leaseHeld = renewed === null || (renewed.ok && renewed.value === true);
        ownLanes = await this.sweepOwnLanes(laneRepository, clone, live.value, unlisted, own, nowMs - req.retentionMs, req.dryRun || !leaseHeld);
      }
      for (const entry of entries) {
        const path = `${clone.worktreeRoot}/${entry.name}`;
        if (registeredPaths.has(path) || ownLanes.folders.has(path)) {
          continue;
        }
        if (entry.kind === 'dir') {
          counts.unregisteredDirs += 1;
        } else {
          counts.nonDirFiles += 1;
        }
      }
      const candidates: RegisteredWorktree[] = [];
      for (const worktree of worktrees) {
        counts.registered += 1;
        if (HELPER_PREFIX_RE.test(worktree.name) || isHelperBranch(worktree.branch)) {
          counts.helperPrefixed += 1;
        } else if (ownedByLive(live.value, worktree)) {
          counts.liveReferenced += 1;
        } else if (worktree.prunable) {
          counts.prunable += 1;
        } else if (worktree.branch === null) {
          counts.detachedHead += 1;
        } else if (worktree.locked) {
          counts.dirtyOrBusy += 1;
        } else {
          candidates.push(worktree);
        }
      }
      candidates.push(...ownLanes.candidates);

      for (let offset = 0; offset < candidates.length; offset += INSPECT_CONCURRENCY) {
        if (expired()) {
          capped = true;
          break;
        }
        const chunk = candidates.slice(offset, offset + INSPECT_CONCURRENCY);
        const inspected = await Promise.all(chunk.map((worktree) => this.inspect(clone, worktree, budget)));
        for (let index = 0; index < chunk.length; index += 1) {
          const worktree = chunk[index] as RegisteredWorktree;
          const facts = inspected[index] as Facts | null;
          if (facts === null) {
            counts.unknown += 1;
            continue;
          }
          if (facts.detached) {
            counts.detachedHead += 1;
            continue;
          }
          if (isHelperBranch(facts.branch)) {
            counts.helperPrefixed += 1;
            continue;
          }
          if (facts.dirty || facts.busy) {
            counts.dirtyOrBusy += 1;
            continue;
          }
          const activityMs = facts.activityIso === null ? Number.NaN : Date.parse(facts.activityIso);
          if (facts.activityUnknown || !Number.isFinite(activityMs) || nowMs - activityMs < req.retentionMs) {
            counts.recentOrActive += 1;
            continue;
          }
          if (!req.dryRun && counts.removed >= req.maxRemovals) {
            capped = true;
            continue;
          }
          if (expired()) {
            capped = true;
            continue;
          }
          if (!req.dryRun && req.renew !== null) {
            let leaseHeld = false;
            try {
              leaseHeld = (await withBudget(req.renew(), budget)) === true;
            } catch {
              leaseHeld = false;
            }
            if (!leaseHeld) {
              return { outcome: 'unknown', reason: 'lease-lost', removedPaths };
            }
          }
          if (!req.dryRun) {
            // A run, attempt or reservation may have started naming this path since the first read.
            const again = await this.readLive(budget);
            if (!again.ok) {
              counts.unknown += 1;
              continue;
            }
            if (ownedByLive(again.value, worktree)) {
              counts.liveReferenced += 1;
              continue;
            }
          }
          const decided = await this.archiveAndRemove(clone, worktree, facts, req.dryRun, budget, expired, own);
          if (decided === 'timeout') {
            // An unanswered destructive call may still be running: nothing further is started.
            return { outcome: 'unknown', reason: 'removal-timeout', removedPaths };
          }
          if (decided === 'deferred') {
            capped = true;
          } else if (decided === 'eligible') {
            counts.eligible += 1;
            wouldRemove.push(worktree.path);
          } else if (decided === 'removed') {
            counts.eligible += 1;
            counts.removed += 1;
            removedPaths.push(worktree.path);
          } else if (decided === 'refused') {
            counts.refused += 1;
          } else {
            counts.unknown += 1;
          }
        }
      }
      if (capped && expired()) {
        break;
      }
    }

    return {
      outcome: 'completed',
      dryRun: req.dryRun,
      capped,
      counts: hostsFailed === 0 ? counts : { ...counts, hostsFailed },
      wouldRemove,
      removedPaths,
      ...(asksForOwn ? { own } : {}),
    };
  }

  /** One call that works on a lane repository, under its own deadline. */
  private readonly ownLaneCall = <T>(work: () => Promise<T>): Promise<T> =>
    withBudget(work(), this.deps.storeCallTimeoutMs ?? OWN_LANE_CALL_TIMEOUT_MS);

  /**
   * One clone's lane repositories: names the folders, releases the bases whose folder is gone and whose record closed
   * before `closedBeforeMs`, and deletes what stopped receives left. Folders are only named here; `candidates` are judged
   * together with the clone's worktrees.
   */
  private async sweepOwnLanes(
    port: LaneRepositorySweepPort,
    clone: Clone,
    live: LiveSet,
    unlisted: readonly string[],
    own: MutableOwn,
    closedBeforeMs: number,
    readOnly: boolean,
  ): Promise<CloneOwnLanes> {
    const { projectId, repositoryAddress } = clone;
    const recordedHost = this.hostBlock(clone.hostName);
    const records = ownLaneRecords(live.attempts, clone, this.deps.worktreeHostOf);
    const kept = await keptOwnLanes(port, { ...clone, clonePath: clone.path, recordedHost }, records, unlisted, this.ownLaneCall);
    const folders = new Set<string>();
    const candidates: RegisteredWorktree[] = [];
    const name = (path: string, state: OwnLaneFolderView['state']): void => {
      folders.add(path);
      own.folders.push({ projectId, path, state });
    };
    if (kept.kind === 'unknown') {
      own.problems.push(kept.reason);
      unlisted.filter((path) => records.has(path)).forEach((path) => name(path, 'unread'));
      return { folders, candidates };
    }
    const lanes = new Map(kept.lanes.map((lane) => [lane.attempt.worktreePath, lane]));
    const withoutRecord = new Set(kept.unrecorded.map(({ worktreePath }) => worktreePath));
    for (const path of unlisted) {
      const lane = lanes.get(path);
      const folder = { path, name: lastSegment(path), branch: lane?.branchName ?? null };
      if (lane !== undefined) {
        const owned = HELPER_PREFIX_RE.test(folder.name) || ownedByLive(live, folder);
        name(path, owned ? 'owned' : 'ended');
        if (!owned) candidates.push({ ...folder, head: null, locked: false, prunable: false, own: lane });
      } else if (withoutRecord.has(path)) {
        name(path, 'no-record');
      } else if (records.has(path)) {
        name(path, 'no-base');
      }
    }
    for (const { branchName, worktreePath } of kept.unrecorded) {
      if (worktreePath === null || !folders.has(worktreePath)) {
        own.basesKept.push({ projectId, branchName, reason: 'no-record' });
      }
    }
    if (!readOnly) {
      // An open lane keeps its base, folder or not: a resume makes the folder again from it.
      const gone = kept.lanes.filter(({ attempt: { worktreePath, updatedAtIso } }) =>
        !folders.has(worktreePath) && !live.openPaths.has(worktreePath) && Date.parse(updatedAtIso) <= closedBeforeMs);
      await this.releaseGoneBases(gone, projectId, own);
    }
    await this.removeStaleReceives(port, { clonePath: clone.path, repositoryAddress, recordedHost, dryRun: readOnly }, own);
    return { folders, candidates };
  }

  /** Refused while anything is at the path, so a folder that the listing does not reach is safe here. */
  private async releaseGoneBases(lanes: readonly KeptOwnLane[], projectId: string, own: MutableOwn): Promise<void> {
    for (const { branchName, lane } of lanes) {
      const reason = await releaseOwnLane(lane, this.ownLaneCall);
      if (reason === null) {
        own.basesReleased += 1;
      } else {
        own.basesKept.push({ projectId, branchName, reason });
      }
    }
  }

  private async removeStaleReceives(
    port: LaneRepositorySweepPort,
    request: Omit<RemoveStaleReceivesRequest, 'repositoryAddress'> & { readonly repositoryAddress: unknown },
    own: MutableOwn,
  ): Promise<void> {
    const { repositoryAddress } = request;
    if (typeof repositoryAddress !== 'string') {
      return;
    }
    try {
      const swept = await this.ownLaneCall(() => port.removeStaleReceives({ ...request, repositoryAddress }));
      if (swept.outcome === 'removed') own.staleReceives += swept.count;
      else own.problems.push(ownLaneReason(swept));
    } catch {
      own.problems.push('unknown:stale-receives');
    }
  }

  private hostBlock(hostName: string): AttemptRunnerRecord {
    return this.deps.recordedHostFor !== undefined ? this.deps.recordedHostFor(hostName) : bareHostBlock(hostName);
  }

  /** One call under the deadline: its answer, or the way it failed. */
  private async guarded<T>(call: () => Promise<T>, budget: number): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: StoreFailure }> {
    try {
      return { ok: true, value: await withBudget(call(), budget) };
    } catch (error) {
      return { ok: false, failure: error instanceof CallTimeoutError ? 'timeout' : 'unreadable' };
    }
  }

  /** The active profiles' clones, validated once. */
  private async readClones(
    budget: number,
  ): Promise<Read<{ readonly clones: readonly Clone[]; readonly unmatched: readonly string[] }>> {
    const profileRead = this.deps.profileRead as ProjectProfileReadPort;
    const listed = await this.guarded(() => (profileRead.listActiveProfiles as NonNullable<ProjectProfileReadPort['listActiveProfiles']>)(), budget);
    if (!listed.ok) {
      return { ok: false, reason: listed.failure === 'timeout' ? 'timeout' : 'store-unreadable' };
    }
    const profiles = readBoundedDenseArray(listed.value, MAX_PROFILES);
    if (profiles === null) {
      return { ok: false, reason: 'store-unreadable' };
    }
    const clones: Clone[] = [];
    const unmatched: string[] = [];
    const seen = new Set<string>();
    for (const item of profiles.array) {
      const profile = snapshotPlainDataRecord(item);
      if (profile === null || typeof profile['projectId'] !== 'string' || profile['projectId'] === '') {
        return { ok: false, reason: 'record-malformed' };
      }
      if (profile['status'] !== 'active') {
        continue;
      }
      const cloneRecords = snapshotPlainDataRecord(profile['clones']);
      if (cloneRecords === null) {
        return { ok: false, reason: 'record-malformed' };
      }
      const defaultBranch = profile['defaultBranch'];
      if (defaultBranch !== undefined && defaultBranch !== null && typeof defaultBranch !== 'string') {
        return { ok: false, reason: 'record-malformed' };
      }
      const hostNames = Object.keys(cloneRecords);
      if (hostNames.length > MAX_CLONES_PER_PROFILE) {
        return { ok: false, reason: 'record-malformed' };
      }
      const entries: [string, { readonly path: string; readonly worktreeRoot: string }][] = [];
      for (const hostName of hostNames) {
        const clone = snapshotPlainDataRecord(cloneRecords[hostName]);
        if (clone === null || !isSafePath(clone['path']) || !isSafePath(clone['worktreeRoot'])) {
          return { ok: false, reason: 'record-malformed' };
        }
        entries.push([hostName, { path: clone['path'], worktreeRoot: clone['worktreeRoot'] }]);
      }
      const listing = listClonesOnce(Object.fromEntries(entries), (name) => this.deps.worktreeHostOf?.(name));
      unmatched.push(...listing.unmatched);
      for (const [hostName, clone] of listing.listed) {
        const key = `${hostName}\u0000${clone.path}\u0000${clone.worktreeRoot}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const branch = typeof defaultBranch === 'string' && defaultBranch !== '' ? defaultBranch : 'main';
        clones.push({
          projectId: profile['projectId'],
          repositoryAddress: profile['repository'],
          path: clone.path,
          worktreeRoot: clone.worktreeRoot,
          hostName,
          defaultRef: branch === 'main' ? 'refs/remotes/origin/main' : `refs/remotes/origin/${branch}`,
        });
      }
    }
    return { ok: true, value: { clones, unmatched } };
  }

  /** Every worktree a non-terminal run, an unfinished attempt or a held reservation owns. */
  private async readLive(budget: number): Promise<Read<LiveSet>> {
    const paths = new Set<string>();
    const names = new Set<string>();

    const runsCall = await this.guarded(() => this.deps.runRepo.list(), budget);
    if (!runsCall.ok) {
      return { ok: false, reason: runsCall.failure === 'timeout' ? 'timeout' : 'store-unreadable' };
    }
    const runs = readBoundedDenseArray(runsCall.value, MAX_RUNS);
    if (runs === null) {
      return { ok: false, reason: 'store-unreadable' };
    }
    const runEntries: { readonly runId: string; readonly attemptIds: readonly string[]; readonly branchName: string | null }[] = [];
    for (const item of runs.array) {
      const run = snapshotPlainDataRecord(item);
      const attemptIds = run === null ? null : readBoundedDenseArray(run['attemptIds'], MAX_RUN_ATTEMPT_IDS);
      const branchName = run === null ? null : run['branchName'];
      if (
        run === null ||
        typeof run['runId'] !== 'string' ||
        !LANE_RUN_ID_PATTERN.test(run['runId']) ||
        attemptIds === null ||
        attemptIds.array.some((id) => typeof id !== 'string') ||
        (branchName !== undefined && typeof branchName !== 'string')
      ) {
        return { ok: false, reason: 'record-malformed' };
      }
      runEntries.push({
        runId: run['runId'],
        attemptIds: attemptIds.array as readonly string[],
        branchName: typeof branchName === 'string' ? branchName : null,
      });
    }

    const runAttemptIds = new Set<string>();
    for (const run of runEntries) {
      for (const id of run.attemptIds) runAttemptIds.add(id);
    }
    // A worktree that belongs to ANY lane run, terminal or not, is the run GC's to remove (it holds the
    // artifact-collection gate); only a worktree no run or attempt names is a candidate here.
    for (const run of runEntries) {
      names.add(run.runId);
      if (run.branchName !== null) {
        names.add(run.branchName.replace(/^fleet\//, ''));
      }
    }

    // Work orders that accept no further dispatch (merged or stopped): their released attempts own nothing.
    const closedWorkOrders = new Set<string>();
    if (this.deps.workOrderRepo !== undefined) {
      const ordersCall = await this.guarded(() => (this.deps.workOrderRepo as NonNullable<ReapOrphanWorktreesDependencies['workOrderRepo']>).listWorkOrdersByProject(), budget);
      if (!ordersCall.ok) {
        return { ok: false, reason: ordersCall.failure === 'timeout' ? 'timeout' : 'store-unreadable' };
      }
      const orders = readBoundedDenseArray(ordersCall.value, MAX_WORK_ORDERS);
      if (orders === null) {
        return { ok: false, reason: 'store-unreadable' };
      }
      for (const item of orders.array) {
        const order = snapshotPlainDataRecord(item);
        if (order === null || typeof order['id'] !== 'string') {
          return { ok: false, reason: 'record-malformed' };
        }
        if (order['state'] === 'merged' || order['state'] === 'stopped') {
          closedWorkOrders.add(order['id']);
        }
      }
    }

    const attemptsCall = await this.guarded(() => this.deps.attemptRepo.listAllAttempts(), budget);
    if (!attemptsCall.ok) {
      return { ok: false, reason: attemptsCall.failure === 'timeout' ? 'timeout' : 'store-unreadable' };
    }
    const attempts = readBoundedDenseArray(attemptsCall.value, MAX_ATTEMPTS);
    if (attempts === null) {
      return { ok: false, reason: 'store-unreadable' };
    }
    const openPaths = new Set<string>();
    let someOwn = false;
    for (const item of attempts.array) {
      const attempt = snapshotPlainDataRecord(item);
      if (
        attempt === null ||
        typeof attempt['id'] !== 'string' ||
        !isSafePath(attempt['worktreePath'])
      ) {
        return { ok: false, reason: 'record-malformed' };
      }
      someOwn ||= snapshotPlainDataRecord(attempt['laneFolder'])?.['form'] === 'own';
      const closed =
        typeof attempt['workOrderId'] === 'string' &&
        closedWorkOrders.has(attempt['workOrderId']) &&
        (attempt['state'] === 'collected' || attempt['state'] === 'cancelled');
      if (!closed) {
        openPaths.add(attempt['worktreePath']);
      }
      if (!runAttemptIds.has(attempt['id']) && closed) {
        // Collected or cancelled (an `ended` attempt's artifacts are not sealed yet), its work order takes no
        // further dispatch, and no run lists it: nothing owns this worktree through it.
        continue;
      }
      paths.add(attempt['worktreePath']);
      names.add(lastSegment(attempt['worktreePath']));
    }

    const reservationsCall = await this.guarded(() => this.deps.executionJournal.listActiveReservations(), budget);
    if (!reservationsCall.ok) {
      return { ok: false, reason: reservationsCall.failure === 'timeout' ? 'timeout' : 'store-unreadable' };
    }
    const reservations = readBoundedDenseArray(reservationsCall.value, MAX_RESERVATIONS);
    if (reservations === null) {
      return { ok: false, reason: 'store-unreadable' };
    }
    for (const item of reservations.array) {
      const reservation = snapshotPlainDataRecord(item);
      if (reservation === null) {
        return { ok: false, reason: 'record-malformed' };
      }
      const worktreePath = reservation['worktreePath'];
      if (worktreePath === undefined || worktreePath === null) {
        continue;
      }
      if (!isSafePath(worktreePath)) {
        return { ok: false, reason: 'record-malformed' };
      }
      paths.add(worktreePath);
      openPaths.add(worktreePath);
      names.add(lastSegment(worktreePath));
    }
    return { ok: true, value: { paths, names, openPaths, attempts: someOwn ? (attempts.array as readonly AttemptRecord[]) : [] } };
  }

  /** One clone's registered worktrees directly under its root, and the entries under that root. */
  private async readListing(
    clone: Clone,
    budget: number,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly worktrees: readonly RegisteredWorktree[]; readonly entries: readonly { readonly name: string; readonly kind: 'dir' | 'file' }[] } }
    | { readonly ok: false; readonly reason: 'listing-unreadable' | 'timeout' | 'record-malformed' }
  > {
    const workspace = this.deps.workspace as NonNullable<ReapOrphanWorktreesDependencies['workspace']>;
    const recordedHost = this.hostBlock(clone.hostName);
    const listCall = await this.guarded(
      () =>
        (workspace.listWorktrees as NonNullable<WorkspacePort['listWorktrees']>).call(workspace, {
          repositoryRoot: clone.path,
          recordedHost,
        }),
      budget,
    );
    if (!listCall.ok) {
      return { ok: false, reason: listCall.failure === 'timeout' ? 'timeout' : 'listing-unreadable' };
    }
    const listed = snapshotPlainDataRecord(listCall.value);
    const listedWorktrees = listed === null || listed['outcome'] !== 'listed' ? null : readBoundedDenseArray(listed['worktrees'], MAX_WORKTREES_PER_CLONE);
    if (listedWorktrees === null) {
      return { ok: false, reason: 'listing-unreadable' };
    }
    const prefix = `${clone.worktreeRoot}/`;
    const worktrees: RegisteredWorktree[] = [];
    for (const item of listedWorktrees.array) {
      const entry = snapshotPlainDataRecord(item);
      if (
        entry === null ||
        !isSafePath(entry['path']) ||
        typeof entry['locked'] !== 'boolean' ||
        typeof entry['prunable'] !== 'boolean' ||
        (entry['branch'] !== null && typeof entry['branch'] !== 'string') ||
        (entry['head'] !== null && typeof entry['head'] !== 'string')
      ) {
        return { ok: false, reason: 'record-malformed' };
      }
      const path = entry['path'];
      if (path === clone.path || !path.startsWith(prefix)) {
        continue; // the main checkout or another root's worktree: not this root's
      }
      const name = path.slice(prefix.length);
      if (name === '' || name.includes('/')) {
        continue; // only a direct child of the root is an orphan candidate
      }
      worktrees.push({
        path,
        name,
        head: entry['head'],
        branch: entry['branch'],
        locked: entry['locked'],
        prunable: entry['prunable'],
      });
    }

    const rootCall = await this.guarded(
      () =>
        (workspace.listWorktreeRootEntries as NonNullable<WorkspacePort['listWorktreeRootEntries']>).call(workspace, {
          worktreeRoot: clone.worktreeRoot,
          recordedHost,
        }),
      budget,
    );
    if (!rootCall.ok) {
      return { ok: false, reason: rootCall.failure === 'timeout' ? 'timeout' : 'listing-unreadable' };
    }
    const rooted = snapshotPlainDataRecord(rootCall.value);
    const rootEntries = rooted === null || rooted['outcome'] !== 'listed' ? null : readBoundedDenseArray(rooted['entries'], MAX_ROOT_ENTRIES_PER_CLONE);
    if (rootEntries === null) {
      return { ok: false, reason: 'listing-unreadable' };
    }
    const entries: { readonly name: string; readonly kind: 'dir' | 'file' }[] = [];
    for (const item of rootEntries.array) {
      const entry = snapshotPlainDataRecord(item);
      if (
        entry === null ||
        typeof entry['name'] !== 'string' ||
        entry['name'] === '' ||
        entry['name'].includes('/') ||
        (entry['kind'] !== 'dir' && entry['kind'] !== 'file')
      ) {
        return { ok: false, reason: 'record-malformed' };
      }
      entries.push({ name: entry['name'], kind: entry['kind'] });
    }
    return { ok: true, value: { worktrees, entries } };
  }

  /** One worktree's facts, or null when they could not be read (never a guess). */
  private async inspect(clone: Clone, worktree: RegisteredWorktree, budget: number): Promise<Facts | null> {
    const workspace = this.deps.workspace as NonNullable<ReapOrphanWorktreesDependencies['workspace']>;
    const call = await this.guarded(
      () =>
        (workspace.inspectWorktreeForRemoval as NonNullable<WorkspacePort['inspectWorktreeForRemoval']>).call(workspace, {
          repositoryRoot: clone.path,
          worktreePath: worktree.path,
          defaultRef: 'origin/main',
          recordedHost: this.hostBlock(clone.hostName),
          ...laneRepositoryOf(worktree),
        }),
      budget,
    );
    if (!call.ok) {
      return null;
    }
    try {
      return readFacts(call.value);
    } catch {
      return null;
    }
  }

  /**
   * Archive the HEAD, then (live run only) remove. A dry run writes no ref and
   * lists the worktree when its HEAD is published, patch-equivalent or
   * unpublished-but-archivable.
   */
  private async archiveAndRemove(
    clone: Clone,
    worktree: RegisteredWorktree,
    facts: Facts,
    dryRun: boolean,
    budget: number,
    expired: () => boolean,
    own: MutableOwn,
  ): Promise<'eligible' | 'removed' | 'refused' | 'unknown' | 'deferred' | 'timeout'> {
    const workspace = this.deps.workspace as NonNullable<ReapOrphanWorktreesDependencies['workspace']>;
    const recordedHost = this.hostBlock(clone.hostName);
    const lane = worktree.own;
    if (lane !== undefined) {
      // Everything below reads the lane's commits in the clone.
      const unsecured = await secureOwnLane(lane.lane, facts.head, dryRun, this.ownLaneCall);
      if (unsecured !== null) {
        own.problems.push(unsecured);
        return unsecured.startsWith('unknown:') ? 'unknown' : 'refused';
      }
    }
    const archiveCall = await this.guarded(
      () =>
        (workspace.archiveWorktreeHead as NonNullable<WorkspacePort['archiveWorktreeHead']>).call(workspace, {
          repositoryRoot: clone.path,
          runId: archiveIdFor(worktree.name),
          head: facts.head,
          defaultRef: clone.defaultRef,
          writeRef: !dryRun,
          recordedHost,
        }),
      budget,
    );
    if (!archiveCall.ok) {
      return 'unknown';
    }
    const archive = readArchive(archiveCall.value);
    if (archive.outcome === 'refused' || archive.outcome === 'patch-equivalent') {
      // patch-equivalent leaves no archive ref, so it is never removed here.
      return 'refused';
    }
    const archived =
      archive.outcome === 'published' ||
      (archive.outcome === 'archived' && archive.ref !== null);
    if (dryRun) {
      return archived || archive.outcome === 'unpublished' ? 'eligible' : 'unknown';
    }
    if (!archived || facts.branch === null) {
      return archive.outcome === 'unpublished' ? 'refused' : 'unknown';
    }
    // The archive may have run past the deadline: no removal starts after it.
    if (expired()) {
      return 'deferred';
    }
    const removal = {
      repositoryRoot: clone.path,
      worktreeRoot: clone.worktreeRoot,
      worktreePath: worktree.path,
      expectedHead: facts.head,
      expectedBranch: facts.branch,
      expectedLastActivityIso: facts.activityIso,
      recordedHost,
    };
    const removeCall = await this.guarded(
      (): Promise<unknown> =>
        lane === undefined
          ? (workspace.removeOrphanWorktree as NonNullable<WorkspacePort['removeOrphanWorktree']>).call(workspace, removal)
          : (workspace.removeWorktree as NonNullable<WorkspacePort['removeWorktree']>).call(workspace, {
              ...removal,
              manifest: { kind: 'force-unsealed', attemptId: lane.attempt.id, approvalReference: ARCHIVE_REF_APPROVAL },
              ...laneRepositoryOf(worktree),
            }),
      // A removal runs git over ssh and may legitimately outlast an ordinary read.
      lane === undefined ? budget * 6 : (this.deps.storeCallTimeoutMs ?? OWN_LANE_CALL_TIMEOUT_MS),
    );
    if (!removeCall.ok) {
      return removeCall.failure === 'timeout' ? 'timeout' : 'unknown';
    }
    const result = snapshotPlainDataRecord(removeCall.value);
    if (result === null) {
      return 'unknown';
    }
    if (result['outcome'] === 'removed') {
      const kept = lane === undefined ? null : await releaseOwnLane(lane.lane, this.ownLaneCall);
      if (lane !== undefined && kept !== null) {
        // The next pass finds the folder gone and asks again.
        own.basesKept.push({ projectId: clone.projectId, branchName: lane.branchName, reason: kept });
      }
      return 'removed';
    }
    if (lane !== undefined) {
      own.problems.push(ownLaneReason({ outcome: result['outcome'], reason: result['reason'] }));
    }
    return result['outcome'] === 'refused' ? 'refused' : 'unknown';
  }
}

/** The request field that names a lane repository; empty for a worktree, so its requests stay as they are. */
function laneRepositoryOf({ own }: RegisteredWorktree): { readonly laneRepository?: KeptOwnLane['lane']['target'] } {
  return own === undefined ? {} : { laneRepository: own.lane.target };
}

/** The routing block for a registered clone's calls: it names the clone's host, never a local fallback. */
function bareHostBlock(hostName: string): AttemptRunnerRecord {
  return { kind: 'opencode', remotePort: null, host: null, hostName, agent: null, model: null, variant: null };
}
