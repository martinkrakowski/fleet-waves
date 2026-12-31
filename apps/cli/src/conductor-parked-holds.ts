/**
 * `fleet-v2 conductor status --parked-holds`: the parked runs that hold up other work, and whether a run's own work is
 * already on its base branch. Read-only: it names the command that closes a landed run and never runs it. A store,
 * worktree or forge answer that cannot be read is `unknown`.
 */

import {
  MAX_MERGED_PULL_REQUESTS_SINCE,
  parkedHoldCandidates,
  parkedHoldsOf,
  parseForgeRepositoryCoordinates,
  recordedOwnLane,
  resolveWorkOrderBaseBranch,
  type AttemptRecord,
  type LaneRunRecord,
  type MergedPullRequestSinceSummary,
  type ParkedHold,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** The base-branch read wants a check name; only the head commit of the answer is used. */
const BASE_HEAD_PROBE_CHECK = 'fleet-parked-holds-base-head';
/** The most runs one command asks the forge about; the others stay `unknown`. */
export const PARKED_HOLDS_MAX_LANDED_READS = 20;

/** The most journals one command reads and the most rows and waiting orders it prints; it says how many more there are. */
export const PARKED_HOLDS_MAX_JOURNAL_READS = 200;
export const PARKED_HOLDS_MAX_ROWS = 50;
export const PARKED_HOLDS_MAX_WAITING = 20;

const moreThan = (count: number, max: number): string | undefined => (count > max ? `${count - max} more not shown` : undefined);

/**
 * `yes`: a pull request with exactly the run's last commit is merged, that commit is on the base branch, it is the tip
 * of the run's branch both locally and on the remote, and the run's worktree has no edits. `no`: the commit is not on
 * the base branch, or the worktree has edits.
 */
export type ParkedHoldLanded = 'yes' | 'no' | 'unknown';

export interface ParkedHoldRow extends ParkedHold {
  readonly landed: ParkedHoldLanded;
  /** Set when more orders wait than `waiting` names. */
  readonly waitingMore?: string;
  /** Only with `landed: yes`: nothing else may lead an operator to close a run. */
  readonly closeCommand?: string;
  /** Closes the order as merged; given when an order waits for the merge, which a stop never satisfies. */
  readonly closeAsMergedCommand?: string;
}

type Reads = Pick<FleetCliRuntime, 'execution' | 'conductor'>;

interface Gathered {
  readonly holds: readonly ParkedHold[];
  readonly orders: ReadonlyMap<string, WorkOrderRecord>;
  readonly runs: ReadonlyMap<string, LaneRunRecord>;
  /** Runs whose journal was not read. */
  readonly unread: number;
}

function rowOf(hold: ParkedHold, { landed, pullRequest }: LandedRead): ParkedHoldRow {
  const waitingMore = moreThan(hold.waiting.length, PARKED_HOLDS_MAX_WAITING);
  const row = {
    ...hold,
    waiting: hold.waiting.slice(0, PARKED_HOLDS_MAX_WAITING),
    ...(waitingMore === undefined ? {} : { waitingMore }),
    landed,
  };
  if (landed !== 'yes') {
    return row;
  }
  const forMerge = hold.waiting.some((wait) => wait.waitsFor === 'prerequisite');
  return {
    ...row,
    closeCommand: `fleet-v2 conductor stop ${hold.runId}`,
    ...(forMerge
      ? { closeAsMergedCommand: `fleet-v2 conductor close-work-order --work-order-id ${hold.workOrderId} --pr ${pullRequest} --merge-sha <sha> --yes` }
      : {}),
  };
}

/** One read of the stores, or null when one of them cannot be read. */
async function gather({ execution, conductor }: Reads, nowIso: string): Promise<Gathered | null> {
  try {
    const [runs, workOrders, held, reservations] = await Promise.all([
      conductor.laneRunRepository.list(),
      execution.workOrderRepository.listWorkOrdersByProject(),
      execution.heldWorkOrderRepository.listHeldWorkOrders(),
      execution.executionJournal.listActiveReservations(),
    ]);
    if (held.outcome !== 'ok') {
      return null;
    }
    const records = held.records.filter((record) => record.stage === 'held');
    const found = parkedHoldCandidates({ runs, workOrders, held: records, reservations }, nowIso);
    // A run whose record says parked is read first, so a limit drops the less likely ones.
    const isParked = ({ run }: (typeof found)[number]): boolean => run.parked !== null;
    const candidates = [...found.filter(isParked), ...found.filter((candidate) => !isParked(candidate))]
      .slice(0, PARKED_HOLDS_MAX_JOURNAL_READS);
    const runIds = candidates.map((candidate) => candidate.run.runId);
    // The journal is the largest store: it is read only when a run may be holding something.
    const journals = runIds.length === 0 ? new Map() : await conductor.laneRunJournal.listForRuns(runIds);
    return {
      holds: parkedHoldsOf(candidates, journals, nowIso),
      orders: new Map(workOrders.map((order) => [order.id, order])),
      runs: new Map(runs.map((run) => [run.runId, run])),
      unread: found.length - candidates.length,
    };
  } catch {
    return null;
  }
}

type LandedRead =
  | { readonly landed: 'yes'; readonly pullRequest: number }
  | { readonly landed: 'no' | 'unknown'; readonly pullRequest?: undefined };

const NO: LandedRead = { landed: 'no' };
const UNKNOWN: LandedRead = { landed: 'unknown' };

/**
 * The merged pull request that carried exactly `head` onto the order's base and changed one of its files. A head the
 * run only fast-forwarded to is a commit of the base branch, never such a pull request's head.
 */
async function carryingPullRequest(
  { execution: { forgeRead } }: Reads,
  order: WorkOrderRecord,
  head: string,
  repository: { readonly owner: string; readonly repo: string },
): Promise<MergedPullRequestSinceSummary | null> {
  const listed = await forgeRead.listMergedPullRequestsSince({
    sinceIso: order.createdAtIso,
    repository,
    limit: MAX_MERGED_PULL_REQUESTS_SINCE,
  });
  if (listed.outcome !== 'listed') {
    return null;
  }
  const baseBranch = resolveWorkOrderBaseBranch(order);
  const carrier = listed.pullRequests.find((pr) => pr.headRefOid === head && pr.baseRefName === baseBranch);
  if (carrier === undefined) {
    return null;
  }
  const changed = await forgeRead.readPullRequestChangedFiles({ pullRequestNumber: carrier.number, repository });
  const own = changed.outcome === 'found'
    && changed.files.some((file) => order.ownedPaths.some((owned) => file === owned || file.startsWith(`${owned}/`)));
  return own ? carrier : null;
}

/**
 * Whether `head` is the tip of the run's branch, locally and on the remote. The local tip is the head of the worktree
 * that has the branch checked out, so a detached worktree leaves it unknown. The remote tip is read from the remote:
 * a merged pull request's head does not show a later push. Only when the remote branch is gone does the head of the
 * merged pull request made from that same branch stand for its last tip. git lists no lane repository, so for one its
 * own folder is the local side.
 */
async function isBranchTip(
  { execution, conductor }: Reads,
  run: LaneRunRecord,
  order: WorkOrderRecord,
  attempt: AttemptRecord,
  head: string,
  carrier: MergedPullRequestSinceSummary,
  own: LaneRepositoryNow | null,
): Promise<boolean> {
  const recordedHost = attempt.runner;
  const hostName = recordedHost?.hostName;
  if (!recordedHost || !hostName) {
    return false;
  }
  const profile = await conductor.profileRead.readProjectProfile(order.projectId);
  const repositoryRoot = profile?.clones?.[hostName]?.path;
  if (repositoryRoot === undefined) {
    return false;
  }
  const branchName = run.branchName ?? `fleet/${run.runId}`;
  if (own === null) {
    const local = await execution.workspace.listWorktrees({ repositoryRoot, recordedHost });
    if (local.outcome !== 'listed' || local.worktrees.find((entry) => entry.branch === branchName)?.head !== head) {
      return false;
    }
  } else if (own.branch !== branchName || own.head !== head) {
    return false;
  }
  const remote = await conductor.readRemoteBranchHead({ repositoryRoot, branchName, projectId: order.projectId, recordedHost });
  if (remote.outcome !== 'read') {
    return false;
  }
  return remote.headSha === null ? carrier.headRef === branchName : remote.headSha === head;
}

/** What a worktree has checked out, and whether it has no edits. */
async function inspected(
  workspace: Reads['execution']['workspace'],
  attempt: AttemptRecord,
): Promise<{ readonly head: string | null; readonly clean: boolean }> {
  const seen = await workspace.inspectWorktree({
    worktreePath: attempt.worktreePath,
    baseCommit: attempt.baseCommit,
    expectedArtifactPaths: [],
    recordedHost: attempt.runner ?? null,
  });
  return { head: seen.checkedOutCommit, clean: seen.uncommittedPaths.length === 0 && seen.untrackedPaths.length === 0 };
}

interface LaneRepositoryNow {
  readonly head: string;
  readonly branch: string | null;
  readonly clean: boolean;
}

/** The lane's folder when its record calls it a repository of its own, null for a worktree. Throws when it is not there to read. */
async function laneRepositoryNow({ execution, conductor }: Reads, attempt: AttemptRecord): Promise<LaneRepositoryNow | null> {
  if (attempt.laneFolder?.form !== 'own') {
    return null;
  }
  const recorded = await recordedOwnLane(
    {
      attemptRepo: execution.attemptRepository, runRepo: conductor.laneRunRepository,
      workOrderRepo: execution.workOrderRepository, profileRead: conductor.profileRead,
    },
    attempt.id,
  );
  const now = recorded.kind === 'own' ? await execution.laneRepository.readLaneFolder(recorded.target) : null;
  if (now?.outcome !== 'present') {
    throw new Error('lane repository not read');
  }
  return now;
}

/** Whether all of the run's own work is on the base branch; every doubt is `unknown`. */
async function landedOf(
  runtime: Reads,
  order: WorkOrderRecord | undefined,
  run: LaneRunRecord | undefined,
  baseHeadOf: (order: WorkOrderRecord) => Promise<string | null>,
): Promise<LandedRead> {
  const { attemptRepository, forgeRead, workspace } = runtime.execution;
  try {
    const repository = order === undefined ? null : parseForgeRepositoryCoordinates(order.repository);
    const attemptId = run?.attemptIds.at(-1);
    const attempt = attemptId === undefined ? null : await attemptRepository.findAttemptById(attemptId);
    const head = attempt?.artifacts?.headCommit;
    if (run === undefined || order === undefined || repository === null || !attempt || !head) {
      return UNKNOWN;
    }
    if (head === order.baseCommit || !attempt.artifacts?.commitsSinceBase.includes(head)) {
      return UNKNOWN;
    }
    const descendantSha = await baseHeadOf(order);
    if (descendantSha === null) {
      return UNKNOWN;
    }
    const answer = await forgeRead.containsCommit({ ancestorSha: head, descendantSha, repository });
    if (answer.outcome !== 'answered') {
      return UNKNOWN;
    }
    if (!answer.contains) {
      return NO;
    }
    // The collected head can be behind the worktree: a later edit is work that has not landed.
    const own = await laneRepositoryNow(runtime, attempt);
    const seen = own ?? (await inspected(workspace, attempt));
    if (!seen.clean) {
      return NO;
    }
    if (seen.head !== head) {
      return UNKNOWN;
    }
    const carrier = await carryingPullRequest(runtime, order, head, repository);
    return carrier !== null && (await isBranchTip(runtime, run, order, attempt, head, carrier, own))
      ? { landed: 'yes', pullRequest: carrier.number }
      : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

/** Reads each base branch's head once; null when the forge cannot name it. */
function baseHeadReader({ execution }: Reads): (order: WorkOrderRecord) => Promise<string | null> {
  const heads = new Map<string, Promise<string | null>>();
  return (order) => {
    const baseBranch = resolveWorkOrderBaseBranch(order);
    const key = `${order.repository} ${baseBranch}`;
    const known = heads.get(key);
    if (known !== undefined) {
      return known;
    }
    const repository = parseForgeRepositoryCoordinates(order.repository) ?? undefined;
    const read = execution.forgeRead
      .readBaseBranchCiState({ baseBranch, requiredChecks: [BASE_HEAD_PROBE_CHECK], repository })
      .then((answer) => (answer.outcome === 'found' && answer.baseBranch === baseBranch ? answer.headSha : null));
    heads.set(key, read);
    return read;
  };
}

/** `conductor status --parked-holds`: one JSON document; exit 0 when read, 1 when a store is unreadable, 2 on usage. */
export async function parkedHoldsCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.length !== 1) {
    io.stderr(`conductor status --parked-holds takes no other argument\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const gathered = await gather(runtime, nowIso);
  if (gathered === null) {
    io.stdout(`${JSON.stringify({ outcome: 'unknown', reason: 'store-unreadable' })}\n`);
    return 1;
  }
  const baseHeadOf = baseHeadReader(runtime);
  const parkedHolds: ParkedHoldRow[] = [];
  for (const [index, hold] of gathered.holds.slice(0, PARKED_HOLDS_MAX_ROWS).entries()) {
    const read = index < PARKED_HOLDS_MAX_LANDED_READS
      ? await landedOf(runtime, gathered.orders.get(hold.workOrderId), gathered.runs.get(hold.runId), baseHeadOf)
      : UNKNOWN;
    parkedHolds.push(rowOf(hold, read));
  }
  const more = moreThan(gathered.holds.length, PARKED_HOLDS_MAX_ROWS);
  const unread = gathered.unread > 0 ? `${gathered.unread} more not read, some may be parked` : undefined;
  io.stdout(`${JSON.stringify({ outcome: 'listed', parkedHolds, more, unread })}\n`);
  return 0;
}
