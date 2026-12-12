// @generated use-case scaffold — implemented for KF-36b-1a.
/**
 * CloseWorkOrderUseCase: an operator closes a stale work order — one whose
 * run-end release failed or never ran. Fail closed: a refusal saves nothing,
 * and a failed write is re-read once and never reported as a race unless the
 * stored revision really moved.
 */
import { resolveWorkOrderBaseBranch } from '../../domain/base-branch.js';
import type { WorkOrderMergeEvidence, WorkOrderRecord } from '../../domain/execution-records.js';
import { parseForgeRepositoryCoordinates } from '../../domain/held-work-order.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { workOrderReleaseFor } from '../../domain/lane-run-transitions.js';
import type { WorkOrderStateValue } from '../../domain/value-objects/WorkOrderState.vo.js';
import { CAPACITY_RELEASE_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ForgeReadPort, PullRequestSnapshot } from '../ports/out/ForgeReadPort.out-port.js';
import type {
  CloseWorkOrderRefusal,
} from '../ports/in/CloseWorkOrderPort.in-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  CloseWorkOrderRequest,
  CloseWorkOrderResult,
  CloseWorkOrderState,
} from '../ports/in/CloseWorkOrderPort.in-port.js';
import { CLOSE_WORK_ORDER_STATES } from '../ports/in/CloseWorkOrderPort.in-port.js';
import type { CloseWorkOrderPort as CloseWorkOrderPortContract } from '../ports/in/CloseWorkOrderPort.in-port.js';
import { workOrderHoldFacts } from './work-order-hold-facts.js';
import type { WorkOrderHoldFactsDeps } from './work-order-hold-facts.js';

/** The reads and writes the close needs; narrowed so composition supplies only what it has. */
export interface CloseWorkOrderDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'saveWorkOrder'> &
    Partial<Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  readonly runRepo: WorkOrderHoldFactsDeps['runRepo'];
  readonly runJournal: WorkOrderHoldFactsDeps['runJournal'];
  readonly executionJournal: WorkOrderHoldFactsDeps['executionJournal'];
  readonly now?: () => string;
  /** The read-only forge reads the pull-request path verifies against; absent, that path refuses `pr-unverifiable`. */
  readonly forgeRead?: Pick<ForgeReadPort, 'readPullRequest'> & Partial<Pick<ForgeReadPort, 'readPullRequestChangedFiles'>>;
  /** Journal reads that tell which pull requests this work order's attempts already carry. */
  readonly attemptJournal?: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt'>;
  /**
   * Runs `work` under the driver-lease lock, refusing while a live driver lease
   * is held. The pull-request path (forge read, save, stop records) runs wholly
   * inside it; absent, that path refuses `needs-lease-wiring` and saves nothing.
   */
  readonly leaseGuard?: <T>(work: () => Promise<T>) => Promise<{ readonly refused: true } | { readonly refused: false; readonly result: T }>;
  /** Records a graceful stop for one parked run; `true` only when the stop is on record. */
  readonly recordRunStop?: (runId: string) => Promise<boolean>;
}

type CloseWorkOrderRequestRecord = {
  workOrderId?: unknown;
  state?: unknown;
  nowIso?: unknown;
  pullRequestNumber?: unknown;
  mergeCommitSha?: unknown;
};

export class CloseWorkOrderUseCase implements CloseWorkOrderPortContract {
  constructor(private readonly deps?: CloseWorkOrderDependencies) {}

  /** The same use case with the lease guard and stop recorder a command supplies at call time (they need the state directory and the clock). */
  withGuards(guards: Pick<CloseWorkOrderDependencies, 'leaseGuard' | 'recordRunStop'>): CloseWorkOrderUseCase {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    return new CloseWorkOrderUseCase({ ...this.deps, ...guards });
  }

  async execute(input: unknown): Promise<CloseWorkOrderResult> {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    if (input === null || typeof input !== 'object') {
      return { outcome: 'refused', workOrderId: '', reason: 'invalid-request' };
    }
    const record = input as CloseWorkOrderRequestRecord;
    return this.closeWorkOrder({
      workOrderId: record.workOrderId as string,
      state: record.state as CloseWorkOrderState,
      nowIso: record.nowIso as string | undefined,
      ...(Object.hasOwn(record, 'pullRequestNumber') ? { pullRequestNumber: record.pullRequestNumber as number } : {}),
      ...(Object.hasOwn(record, 'mergeCommitSha') ? { mergeCommitSha: record.mergeCommitSha as string } : {}),
    });
  }

  async closeWorkOrder(request: CloseWorkOrderRequest): Promise<CloseWorkOrderResult> {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    return this.close(this.deps, request);
  }

  private async close(deps: CloseWorkOrderDependencies,
    request: CloseWorkOrderRequest,
  ): Promise<CloseWorkOrderResult> {
    const workOrderId = typeof request.workOrderId === 'string' ? request.workOrderId.trim() : '';
    const state = request.state;
    if (workOrderId.length === 0
      || !(CLOSE_WORK_ORDER_STATES as readonly unknown[]).includes(state)
      || !isValidNowIso(request.nowIso)) {
      return { outcome: 'refused', workOrderId, reason: 'invalid-request' };
    }
    const hasPrReference = Object.hasOwn(request, 'pullRequestNumber') || Object.hasOwn(request, 'mergeCommitSha');
    let reference: { readonly number: number; readonly sha: string } | null = null;
    if (hasPrReference) {
      const number = request.pullRequestNumber;
      const sha = request.mergeCommitSha;
      if (state !== 'merged' || !Number.isSafeInteger(number) || (number as number) <= 0
        || typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)) {
        return { outcome: 'refused', workOrderId, reason: 'invalid-request' };
      }
      reference = { number: number as number, sha: sha.toLowerCase() };
      if (deps.leaseGuard === undefined) {
        return { outcome: 'refused', workOrderId, reason: 'needs-lease-wiring' };
      }
      const guarded = await deps.leaseGuard(() => this.closeChecked(deps, request, workOrderId, state, reference));
      return guarded.refused ? { outcome: 'refused', workOrderId, reason: 'driver-lease-live' } : guarded.result;
    }
    return this.closeChecked(deps, request, workOrderId, state, null);
  }

  private async closeChecked(deps: CloseWorkOrderDependencies,
    request: CloseWorkOrderRequest,
    workOrderId: string,
    state: CloseWorkOrderState,
    reference: { readonly number: number; readonly sha: string } | null,
  ): Promise<CloseWorkOrderResult> {
    const workOrder = await deps.workOrderRepo.findWorkOrderById(workOrderId);
    if (workOrder === null) {
      return { outcome: 'not-found', workOrderId };
    }
    if (workOrder.state === 'merged' || workOrder.state === 'stopped') {
      return { outcome: 'refused', workOrderId, reason: 'already-terminal' };
    }
    const attempts = await deps.attemptRepo.listAttemptsByWorkOrder(workOrderId);
    const holdFacts = await workOrderHoldFacts(deps, workOrderId,
      attempts.map((attempt) => attempt.id),
      null,
    );
    // Only a verified pull-request close may pass a parked run; every other active run still holds the work order.
    const blockingRunIds = reference === null
      ? holdFacts.nonTerminalRunIds
      : holdFacts.nonTerminalRunIds.filter((runId) => !holdFacts.parkedRunIds.includes(runId));
    if (blockingRunIds.length > 0) {
      return {
        outcome: 'refused',
        workOrderId,
        reason: 'run-not-terminal',
        runIds: blockingRunIds,
      };
    }
    const unfinishedAttemptIds = attempts
      .filter((attempt) => !(CAPACITY_RELEASE_STATES as readonly string[]).includes(attempt.state))
      .map((attempt) => attempt.id)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (unfinishedAttemptIds.length > 0) {
      return { outcome: 'refused', workOrderId, reason: 'attempt-not-ended', attemptIds: unfinishedAttemptIds };
    }
    // An operator close is stricter than the run-end release: a held slot
    // blocks `merged` too (the paths' content is on main, but the slot is
    // still somebody's).
    if (holdFacts.heldAttemptIds.length > 0) {
      return { outcome: 'refused', workOrderId, reason: 'slot-held', attemptIds: holdFacts.heldAttemptIds };
    }
    // `merged` needs evidence: some run naming the work order reached `merged`.
    // A hand-carried work order has no run at all and closes as `stopped`.
    let evidence: WorkOrderMergeEvidence | undefined;
    const parkedRunIds = reference === null ? [] : holdFacts.parkedRunIds;
    if (state === 'merged' && reference === null && holdFacts.mergedRunIds.length === 0) {
      return { outcome: 'refused', workOrderId, reason: 'no-merged-run' };
    }
    // A reference is always verified, whether or not a run merged: it is what lets parked runs pass.
    if (state === 'merged' && reference !== null) {
      if (parkedRunIds.length > 0 && deps.recordRunStop === undefined) {
        return { outcome: 'refused', workOrderId, reason: 'needs-lease-wiring' };
      }
      const verified = await this.verifyPullRequest(deps, workOrder, reference);
      if (typeof verified === 'string') {
        return { outcome: 'refused', workOrderId, reason: verified };
      }
      evidence = verified;
    }
    const answer = workOrderReleaseFor({
      runEnds: state,
      workOrderState: workOrder.state,
      slotHeld: false,
      otherRunActive: false,
    });
    if (answer === null) {
      return { outcome: 'refused', workOrderId, reason: 'already-terminal' };
    }
    const now = deps.now ?? (() => new Date().toISOString());
    const revision = workOrder.revision + 1;
    try {
      await deps.workOrderRepo.saveWorkOrder({
        ...workOrder,
        state: answer as WorkOrderStateValue,
        ...(evidence === undefined ? {} : { mergeEvidence: evidence }),
        revision,
        updatedAtIso: request.nowIso ?? now(),
      });
    } catch (error) {
      // Re-read once: a stale revision is a race only when the stored revision
      // really moved; otherwise the write itself failed, and that failure is
      // never dressed up as a race.
      const fresh = await deps.workOrderRepo.findWorkOrderById(workOrderId);
      if (fresh === null || fresh.revision !== workOrder.revision) {
        return { outcome: 'refused', workOrderId, reason: 'stale-revision' };
      }
      throw error;
    }
    if (evidence === undefined) {
      return { outcome: 'closed', workOrderId, state: answer, revision };
    }
    // The work order is merged on record first, so a driver stop that lands later
    // finds nothing to release and cannot overwrite `merged` with `stopped`.
    const stopped: string[] = [];
    const unrecorded: string[] = [];
    for (const runId of parkedRunIds) {
      let recorded = false;
      try {
        recorded = (await deps.recordRunStop?.(runId)) === true;
      } catch {
        recorded = false;
      }
      (recorded ? stopped : unrecorded).push(runId);
    }
    if (unrecorded.length > 0) {
      return {
        outcome: 'closed-stop-unrecorded',
        workOrderId,
        state: 'merged',
        revision,
        mergeEvidence: evidence,
        unrecordedRunIds: unrecorded,
      };
    }
    return {
      outcome: 'closed',
      workOrderId,
      state: answer,
      revision,
      mergeEvidence: evidence,
      ...(stopped.length > 0 ? { stoppedParkedRunIds: stopped } : {}),
    };
  }

  /**
   * Check that the named pull request is this work order's merged change: read
   * from the work order's own repository, merged at the stated commit, onto its
   * base branch, after it was registered, not claimed by anything else, and
   * tied to it by a run or (with no run at all) by changed files inside its
   * owned paths. Every unreadable answer fails closed.
   */
  private async verifyPullRequest(deps: CloseWorkOrderDependencies,
    workOrder: WorkOrderRecord,
    reference: PullRequestReference,
  ): Promise<WorkOrderMergeEvidence | CloseWorkOrderRefusal> {
    const repository = parseForgeRepositoryCoordinates(workOrder.repository);
    if (repository === null || deps.forgeRead === undefined) {
      return 'pr-unverifiable';
    }
    const pr = await readSnapshot(deps.forgeRead, repository, reference.number);
    if (typeof pr === 'string') {
      return pr;
    }
    const snapshotRefusal = snapshotRefusalFor(pr, workOrder, reference);
    if (snapshotRefusal !== null) {
      return snapshotRefusal;
    }
    const repositoryKey = `${repository.owner}/${repository.repo}`.toLowerCase();
    const bindings = await readBindings(deps, workOrder, reference.number, repositoryKey);
    if (typeof bindings === 'string') {
      return bindings;
    }
    const linkRefusal = bindings.ownRuns.length > 0 || bindings.bound.size > 0
      ? linkageRefusalFor(bindings, pr.headRef, reference.number)
      : await changedFilesRefusalFor(deps.forgeRead, repository, workOrder, reference.number);
    if (linkRefusal !== null) {
      return linkRefusal;
    }
    return {
      pullRequestNumber: reference.number,
      mergeCommitSha: reference.sha,
      repository: `${repository.owner}/${repository.repo}`,
      source: 'operator-pr-reference',
    };
  }
}

type PullRequestReference = { readonly number: number; readonly sha: string };
type ForgeCoordinates = { readonly owner: string; readonly repo: string };
type ForgeReader = NonNullable<CloseWorkOrderDependencies['forgeRead']>;

async function readSnapshot(forgeRead: ForgeReader, repository: ForgeCoordinates, number: number):
  Promise<PullRequestSnapshot | CloseWorkOrderRefusal> {
  try {
    const read = await forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository });
    return read.outcome === 'found' ? read.pullRequest : 'pr-unverifiable';
  } catch {
    return 'pr-unverifiable';
  }
}

/** The checks on the forge's own answer: same pull request, same repository, merged at the stated commit onto the base, after registration. */
function snapshotRefusalFor(pr: PullRequestSnapshot, workOrder: WorkOrderRecord, reference: PullRequestReference):
  CloseWorkOrderRefusal | null {
  if (pr.number !== reference.number || pr.isCrossRepository !== false) {
    return 'pr-not-bound';
  }
  if (pr.state !== 'merged') {
    return 'pr-not-merged';
  }
  if (pr.mergeCommitSha === null || pr.mergeCommitSha === undefined) {
    return 'pr-unverifiable';
  }
  if (pr.mergeCommitSha.toLowerCase() !== reference.sha) {
    return 'pr-sha-mismatch';
  }
  const mergedAt = pr.mergedAtIso === null ? Number.NaN : Date.parse(pr.mergedAtIso);
  const createdAt = Date.parse(workOrder.createdAtIso);
  if (Number.isNaN(mergedAt) || Number.isNaN(createdAt)) {
    return 'pr-unverifiable';
  }
  return pr.baseRef !== resolveWorkOrderBaseBranch(workOrder) || mergedAt < createdAt ? 'pr-not-bound' : null;
}

interface PullRequestBindings {
  readonly ownRuns: readonly LaneRunRecord[];
  readonly bound: ReadonlySet<number>;
}

/** What else claims the number, and which numbers this work order's runs and attempts carry. Unreadable is `pr-unverifiable`. */
async function readBindings(deps: CloseWorkOrderDependencies,
  workOrder: WorkOrderRecord,
  number: number,
  repositoryKey: string,
): Promise<PullRequestBindings | CloseWorkOrderRefusal> {
  if (deps.attemptJournal === undefined || deps.workOrderRepo.listWorkOrdersByProject === undefined) {
    return 'pr-unverifiable';
  }
  try {
    const runs = await deps.runRepo.list();
    // Run records carry no repository, so a run of another work order in another repository that
    // used the same number also refuses here (a false refusal in multi-repository installations).
    if (runs.some((run) => run.workOrderId !== workOrder.id && run.prNumber === number)) {
      return 'pr-not-bound';
    }
    for (const other of await deps.workOrderRepo.listWorkOrdersByProject()) {
      const claimed = other.mergeEvidence;
      if (other.id !== workOrder.id && claimed?.pullRequestNumber === number
        && claimed.repository.toLowerCase() === repositoryKey) {
        return 'pr-not-bound';
      }
    }
    const ownRuns = runs.filter((run) => run.workOrderId === workOrder.id);
    const bound = new Set<number>();
    for (const run of ownRuns) {
      if (typeof run.prNumber === 'number') bound.add(run.prNumber);
    }
    for (const attempt of await deps.attemptRepo.listAttemptsByWorkOrder(workOrder.id)) {
      for (const entry of await deps.attemptJournal.listJournalEntriesForAttempt(attempt.id)) {
        const named = entry.workOrderId === workOrder.id && entry.pullRequest !== undefined
          ? parseForgeRepositoryCoordinates(entry.pullRequest.repository)
          : null;
        if (named !== null && entry.pullRequest !== undefined
          && `${named.owner}/${named.repo}`.toLowerCase() === repositoryKey) {
          bound.add(entry.pullRequest.number);
        }
      }
    }
    return { ownRuns, bound };
  } catch {
    return 'pr-unverifiable';
  }
}

function linkageRefusalFor(bindings: PullRequestBindings, headRef: string, number: number): CloseWorkOrderRefusal | null {
  const linked = bindings.bound.has(number)
    || bindings.ownRuns.some((run) => run.branchName !== undefined && run.branchName === headRef);
  return linked ? null : 'pr-not-bound';
}

/** With nothing carrying the work order to a pull request, the changed files must sit inside what it owns. */
async function changedFilesRefusalFor(forgeRead: ForgeReader,
  repository: ForgeCoordinates,
  workOrder: WorkOrderRecord,
  number: number,
): Promise<CloseWorkOrderRefusal | null> {
  if (forgeRead.readPullRequestChangedFiles === undefined) {
    return 'pr-unverifiable';
  }
  let files;
  try {
    files = await forgeRead.readPullRequestChangedFiles({ pullRequestNumber: number, repository });
  } catch {
    return 'pr-unverifiable';
  }
  if (files.outcome !== 'found') {
    return 'pr-unverifiable';
  }
  const inside = (path: string): boolean =>
    workOrder.ownedPaths.some((owned) => path === owned || path.startsWith(`${owned}/`));
  return files.files.length > 0 && files.files.every(inside) ? null : 'pr-not-bound';
}

/** An absent `nowIso` falls back to the clock; a present one must be a non-blank ISO timestamp. */
function isValidNowIso(nowIso: unknown): boolean {
  if (nowIso === undefined) return true;
  return typeof nowIso === 'string' && nowIso.trim().length > 0 && !Number.isNaN(Date.parse(nowIso));
}
