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
  resolveWorkOrderBaseBranch,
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

/**
 * `yes`: a pull request with exactly the run's last commit is merged, that commit is on the base branch, and the run's
 * worktree has nothing newer. `no`: some of the run's work is not on the base branch as the run made it.
 */
export type ParkedHoldLanded = 'yes' | 'no' | 'unknown';

export interface ParkedHoldRow extends ParkedHold {
  readonly landed: ParkedHoldLanded;
  /** Only with `landed: yes`: nothing else may lead an operator to close a run. */
  readonly closeCommand?: string;
  /** Closes the order as merged; given when an order waits for the merge, which a stop never satisfies. */
  readonly closeAsMergedCommand?: string;
}

type Reads = Pick<FleetCliRuntime, 'execution' | 'conductor'>;

interface Gathered {
  readonly holds: readonly ParkedHold[];
  readonly orders: ReadonlyMap<string, WorkOrderRecord>;
  readonly lastAttempts: ReadonlyMap<string, string | undefined>;
}

function rowOf(hold: ParkedHold, { landed, pullRequest }: LandedRead): ParkedHoldRow {
  if (landed !== 'yes') {
    return { ...hold, landed };
  }
  const forMerge = hold.waiting.some((wait) => wait.waitsFor === 'prerequisite');
  return {
    ...hold,
    landed,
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
    const candidates = parkedHoldCandidates({ runs, workOrders, held: records, reservations }, nowIso);
    const runIds = candidates.map((candidate) => candidate.run.runId);
    // The journal is the largest store: it is read only when a run may be holding something.
    const journals = runIds.length === 0 ? new Map() : await conductor.laneRunJournal.listForRuns(runIds);
    return {
      holds: parkedHoldsOf(candidates, journals, nowIso),
      orders: new Map(workOrders.map((order) => [order.id, order])),
      lastAttempts: new Map(runs.map((run) => [run.runId, run.attemptIds.at(-1)])),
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
): Promise<number | null> {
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
  return own ? carrier.number : null;
}

/** Whether all of the run's own work is on the base branch; every doubt is `unknown`. */
async function landedOf(
  runtime: Reads,
  order: WorkOrderRecord | undefined,
  attemptId: string | undefined,
  baseHeadOf: (order: WorkOrderRecord) => Promise<string | null>,
): Promise<LandedRead> {
  const { attemptRepository, forgeRead, workspace } = runtime.execution;
  try {
    const repository = order === undefined ? null : parseForgeRepositoryCoordinates(order.repository);
    const attempt = attemptId === undefined ? null : await attemptRepository.findAttemptById(attemptId);
    const head = attempt?.artifacts?.headCommit;
    if (order === undefined || repository === null || !attempt || !head) {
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
    // The collected head can be behind the worktree: a later commit or edit is work that has not landed.
    const seen = await workspace.inspectWorktree({
      worktreePath: attempt.worktreePath,
      baseCommit: attempt.baseCommit,
      expectedArtifactPaths: [],
      recordedHost: attempt.runner ?? null,
    });
    if (seen.checkedOutCommit !== head || seen.uncommittedPaths.length > 0 || seen.untrackedPaths.length > 0) {
      return NO;
    }
    const pullRequest = await carryingPullRequest(runtime, order, head, repository);
    return pullRequest === null ? UNKNOWN : { landed: 'yes', pullRequest };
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
  for (const [index, hold] of gathered.holds.entries()) {
    const read = index < PARKED_HOLDS_MAX_LANDED_READS
      ? await landedOf(runtime, gathered.orders.get(hold.workOrderId), gathered.lastAttempts.get(hold.runId), baseHeadOf)
      : UNKNOWN;
    parkedHolds.push(rowOf(hold, read));
  }
  io.stdout(`${JSON.stringify({ outcome: 'listed', parkedHolds })}\n`);
  return 0;
}
