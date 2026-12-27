/**
 * The parked runs that hold up other work, for the conductor's pass line and for
 * `fleet-v2 conductor status --parked-holds`. Read-only: it names the command that closes a run and never runs it.
 * The pass line reads the stores only; the status command also asks the forge whether a run's own head is already
 * on its base branch. A store or forge answer that cannot be read is `unknown`.
 */

import {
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

export interface ParkedHoldRow extends ParkedHold {
  readonly closeCommand: string;
  /** Closes the order as merged; present when an order waits for the merge, which a stop never satisfies. */
  readonly closeAsMergedCommand?: string;
}

/** `yes`: the run's own head is on its base branch. `no`: it is not; the work may still have landed as another commit. */
export type ParkedHoldLanded = 'yes' | 'no' | 'unknown';

type Reads = Pick<FleetCliRuntime, 'execution' | 'conductor'>;

interface Gathered {
  readonly rows: readonly ParkedHoldRow[];
  readonly orders: ReadonlyMap<string, WorkOrderRecord>;
  readonly lastAttempts: ReadonlyMap<string, string | undefined>;
}

function rowOf(hold: ParkedHold): ParkedHoldRow {
  const forMerge = hold.waiting.some((wait) => wait.waitsFor === 'prerequisite');
  return {
    ...hold,
    closeCommand: `fleet-v2 conductor stop ${hold.runId}`,
    ...(forMerge
      ? { closeAsMergedCommand: `fleet-v2 conductor close-work-order --work-order-id ${hold.workOrderId} --pr <n> --merge-sha <sha> --yes` }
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
      rows: parkedHoldsOf(candidates, journals, nowIso).map(rowOf),
      orders: new Map(workOrders.map((order) => [order.id, order])),
      lastAttempts: new Map(runs.map((run) => [run.runId, run.attemptIds.at(-1)])),
    };
  } catch {
    return null;
  }
}

/** The pass line's field: absent when nothing is held up, `unknown` when a store cannot be read. Never throws. */
export async function parkedHoldsField(
  runtime: Reads,
  nowIso: string,
): Promise<{ readonly parkedHolds?: readonly ParkedHoldRow[] | 'unknown' }> {
  if (runtime.execution?.heldWorkOrderRepository === undefined || runtime.conductor?.laneRunRepository === undefined) {
    return {};
  }
  const gathered = await gather(runtime, nowIso);
  if (gathered === null) {
    return { parkedHolds: 'unknown' };
  }
  return gathered.rows.length === 0 ? {} : { parkedHolds: gathered.rows };
}

/** Whether the head of the run's last attempt is on the base branch. A head without a commit of its own proves nothing. */
async function landedOf(
  { execution }: Reads,
  order: WorkOrderRecord | undefined,
  attemptId: string | undefined,
  baseHeadOf: (order: WorkOrderRecord) => Promise<string | null>,
): Promise<ParkedHoldLanded> {
  try {
    const repository = order === undefined ? null : parseForgeRepositoryCoordinates(order.repository);
    if (order === undefined || repository === null || attemptId === undefined) {
      return 'unknown';
    }
    const artifacts = (await execution.attemptRepository.findAttemptById(attemptId))?.artifacts;
    const head = artifacts?.headCommit;
    if (!head || head === order.baseCommit || !artifacts?.commitsSinceBase?.includes(head)) {
      return 'unknown';
    }
    const descendantSha = await baseHeadOf(order);
    if (descendantSha === null) {
      return 'unknown';
    }
    const answer = await execution.forgeRead.containsCommit({ ancestorSha: head, descendantSha, repository });
    if (answer.outcome !== 'answered') {
      return 'unknown';
    }
    return answer.contains ? 'yes' : 'no';
  } catch {
    return 'unknown';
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
  const parkedHolds: (ParkedHoldRow & { readonly landed: ParkedHoldLanded })[] = [];
  for (const [index, row] of gathered.rows.entries()) {
    const landed = index < PARKED_HOLDS_MAX_LANDED_READS
      ? await landedOf(runtime, gathered.orders.get(row.workOrderId), gathered.lastAttempts.get(row.runId), baseHeadOf)
      : 'unknown';
    parkedHolds.push({ ...row, landed });
  }
  io.stdout(`${JSON.stringify({ outcome: 'listed', parkedHolds })}\n`);
  return 0;
}
