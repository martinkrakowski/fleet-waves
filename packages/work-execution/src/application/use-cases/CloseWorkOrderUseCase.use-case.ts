// @generated use-case scaffold — implemented for KF-36b-1a.
/**
 * CloseWorkOrderUseCase: an operator closes a stale work order — one whose
 * run-end release failed or never ran. Fail closed: a refusal saves nothing,
 * and a failed write is re-read once and never reported as a race unless the
 * stored revision really moved.
 */
import { resolveWorkOrderBaseBranch } from '../../domain/base-branch.js';
import type { WorkOrderMergeEvidence, WorkOrderRecord } from '../../domain/execution-records.js';
import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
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
  /**
   * Appends one audit entry (`intent` before the save, `result` after it); `true` only when the
   * entry is on record. Absent or false at `intent`, an external binding refuses `audit-unavailable`.
   */
  readonly recordCloseAudit?: (entry: CloseWorkOrderAuditEntry) => Promise<boolean>;
}

/** One audit line of an external-binding close: ids, numbers and reason codes only. */
export interface CloseWorkOrderAuditEntry {
  readonly phase: 'intent' | 'result';
  readonly workOrderId: string;
  readonly pullRequestNumber: number;
  readonly mergeCommitSha: string;
  readonly binding: 'external';
  readonly outcome?: string;
  readonly reason?: string;
}

type CloseWorkOrderRequestRecord = {
  workOrderId?: unknown;
  state?: unknown;
  nowIso?: unknown;
  pullRequestNumber?: unknown;
  mergeCommitSha?: unknown;
  bindExternal?: unknown;
};

export class CloseWorkOrderUseCase implements CloseWorkOrderPortContract {
  constructor(private readonly deps?: CloseWorkOrderDependencies) {}

  /** The same use case with the lease guard and stop recorder a command supplies at call time (they need the state directory and the clock). */
  withGuards(guards: Pick<CloseWorkOrderDependencies, 'leaseGuard' | 'recordRunStop' | 'recordCloseAudit'>): CloseWorkOrderUseCase {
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
      ...(Object.hasOwn(record, 'bindExternal') ? { bindExternal: record.bindExternal as true } : {}),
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
    const bindExternal = request.bindExternal === true;
    if (Object.hasOwn(request, 'bindExternal') && (request.bindExternal !== true || !hasPrReference)) {
      return { outcome: 'refused', workOrderId, reason: 'invalid-request' };
    }
    let reference: { readonly number: number; readonly sha: string } | null = null;
    if (hasPrReference) {
      const number = request.pullRequestNumber;
      const sha = request.mergeCommitSha;
      if (state !== 'merged' || !Number.isSafeInteger(number) || (number as number) <= 0
        || typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)) {
        return { outcome: 'refused', workOrderId, reason: 'invalid-request' };
      }
      reference = { number: number as number, sha: sha.toLowerCase() };
      if (bindExternal) {
        // No run may exist, so the driver never acts on this order: no driver lease is taken. The
        // revision check on the save and the hold-facts re-reads around it cover a run that appears.
        return this.closeChecked(deps, request, workOrderId, state, reference, true);
      }
      if (deps.leaseGuard === undefined) {
        return { outcome: 'refused', workOrderId, reason: 'needs-lease-wiring' };
      }
      const guarded = await deps.leaseGuard(() => this.closeChecked(deps, request, workOrderId, state, reference, false));
      return guarded.refused ? { outcome: 'refused', workOrderId, reason: 'driver-lease-live' } : guarded.result;
    }
    return this.closeChecked(deps, request, workOrderId, state, null, false);
  }

  private async closeChecked(deps: CloseWorkOrderDependencies,
    request: CloseWorkOrderRequest,
    workOrderId: string,
    state: CloseWorkOrderState,
    reference: { readonly number: number; readonly sha: string } | null,
    bindExternal: boolean,
  ): Promise<CloseWorkOrderResult> {
    const loaded = await loadClosableWorkOrder(deps, workOrderId);
    if ('refusal' in loaded) {
      return loaded.refusal;
    }
    const { workOrder } = loaded;
    const holds = await checkInitialHolds(deps, workOrderId, reference, bindExternal);
    if ('refusal' in holds) {
      return holds.refusal;
    }
    const merge = await this.resolveMergeEvidence(deps, {
      workOrderId,
      workOrder,
      state,
      reference,
      bindExternal,
      parkedRunIds: holds.parkedRunIds,
      hasMergedRun: holds.hasMergedRun,
    });
    if ('refusal' in merge) {
      return merge.refusal;
    }
    const evidence = merge.evidence;
    const answer = workOrderReleaseFor({
      runEnds: state,
      workOrderState: workOrder.state,
      slotHeld: false,
      otherRunActive: false,
    });
    if (answer === null) {
      return { outcome: 'refused', workOrderId, reason: 'already-terminal' };
    }
    return writeClosedWorkOrder(deps, request.nowIso, {
      workOrderId,
      workOrder,
      answer,
      evidence,
      external: bindExternal ? reference as PullRequestReference : null,
      parkedRunIds: holds.parkedRunIds,
    });
  }

  /**
   * `merged` needs evidence: some run naming the work order reached `merged`, or a verified pull
   * request. A hand-carried work order has no run at all and closes as `stopped`.
   */
  private async resolveMergeEvidence(deps: CloseWorkOrderDependencies,
    input: {
      readonly workOrderId: string;
      readonly workOrder: WorkOrderRecord;
      readonly state: CloseWorkOrderState;
      readonly reference: PullRequestReference | null;
      readonly bindExternal: boolean;
      readonly parkedRunIds: readonly string[];
      readonly hasMergedRun: boolean;
    },
  ): Promise<{ readonly evidence?: WorkOrderMergeEvidence } | { readonly refusal: CloseWorkOrderResult }> {
    const { workOrderId, workOrder, state, reference, bindExternal, parkedRunIds, hasMergedRun } = input;
    if (state === 'merged' && reference === null && !hasMergedRun) {
      return { refusal: { outcome: 'refused', workOrderId, reason: 'no-merged-run' } };
    }
    // A reference is always verified, whether or not a run merged: it is what lets parked runs pass.
    if (state === 'merged' && reference !== null) {
      if (parkedRunIds.length > 0 && deps.recordRunStop === undefined) {
        return { refusal: { outcome: 'refused', workOrderId, reason: 'needs-lease-wiring' } };
      }
      const verified = await this.verifyPullRequest(deps, workOrder, reference, bindExternal);
      if (typeof verified === 'string') {
        return { refusal: { outcome: 'refused', workOrderId, reason: verified } };
      }
      return { evidence: verified };
    }
    return {};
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
    bindExternal: boolean,
  ): Promise<WorkOrderMergeEvidence | CloseWorkOrderRefusal> {
    const repository = parseForgeRepositoryCoordinates(workOrder.repository);
    if (repository === null || deps.forgeRead === undefined) {
      return 'pr-unverifiable';
    }
    const pr = await readSnapshot(deps.forgeRead, repository, reference.number);
    if (typeof pr === 'string') {
      return pr;
    }
    const snapshotRefusal = snapshotRefusalFor(pr, workOrder, reference, bindExternal);
    if (snapshotRefusal !== null) {
      return snapshotRefusal;
    }
    const repositoryKey = canonicalRepositoryKey(repository);
    const bindings = await readBindings(deps, workOrder, reference.number, repositoryKey);
    if (typeof bindings === 'string') {
      return bindings;
    }
    const linkRefusal = bindExternal
      ? await externalBindingRefusalFor(deps.forgeRead, repository, workOrder, pr.headRef, reference.number)
      : bindings.ownRuns.length > 0 || bindings.bound.size > 0
      ? linkageRefusalFor(bindings, pr.headRef, reference.number)
      : await changedFilesRefusalFor(deps.forgeRead, repository, workOrder, reference.number);
    if (linkRefusal !== null) {
      return linkRefusal;
    }
    return {
      pullRequestNumber: reference.number,
      mergeCommitSha: reference.sha,
      repository: `${repository.owner}/${repository.repo}`,
      source: bindExternal ? 'operator-external-binding' : 'operator-pr-reference',
    };
  }
}

type PullRequestReference = { readonly number: number; readonly sha: string };
type ForgeCoordinates = { readonly owner: string; readonly repo: string };
type ForgeReader = NonNullable<CloseWorkOrderDependencies['forgeRead']>;

/** The work order to close, unless it is absent or already terminal. */
async function loadClosableWorkOrder(deps: CloseWorkOrderDependencies, workOrderId: string):
  Promise<{ readonly workOrder: WorkOrderRecord } | { readonly refusal: CloseWorkOrderResult }> {
  const workOrder = await deps.workOrderRepo.findWorkOrderById(workOrderId);
  if (workOrder === null) {
    return { refusal: { outcome: 'not-found', workOrderId } };
  }
  if (workOrder.state === 'merged' || workOrder.state === 'stopped') {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'already-terminal' } };
  }
  return { workOrder };
}

/**
 * What holds the work order before any pull-request check: non-terminal runs, unfinished attempts
 * and held slots. A parked run passes only a verified pull-request close.
 */
async function checkInitialHolds(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  reference: { readonly number: number; readonly sha: string } | null,
  bindExternal: boolean,
): Promise<{ readonly refusal: CloseWorkOrderResult } | { readonly parkedRunIds: readonly string[]; readonly hasMergedRun: boolean }> {
  const attempts = await deps.attemptRepo.listAttemptsByWorkOrder(workOrderId);
  const holdFacts = await workOrderHoldFacts(deps, workOrderId,
    attempts.map((attempt) => attempt.id),
    null,
  );
  // Only a verified pull-request close may pass a parked run; every other active run still holds the work order.
  const blockingRunIds = reference === null || bindExternal
    ? holdFacts.nonTerminalRunIds
    : holdFacts.nonTerminalRunIds.filter((runId) => !holdFacts.parkedRunIds.includes(runId));
  if (blockingRunIds.length > 0) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'run-not-terminal', runIds: blockingRunIds } };
  }
  const unfinishedAttemptIds = attempts
    .filter((attempt) => !(CAPACITY_RELEASE_STATES as readonly string[]).includes(attempt.state))
    .map((attempt) => attempt.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unfinishedAttemptIds.length > 0) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'attempt-not-ended', attemptIds: unfinishedAttemptIds } };
  }
  // An operator close is stricter than the run-end release: a held slot
  // blocks `merged` too (the paths' content is on main, but the slot is
  // still somebody's).
  if (holdFacts.heldAttemptIds.length > 0) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'slot-held', attemptIds: holdFacts.heldAttemptIds } };
  }
  return {
    parkedRunIds: reference === null || bindExternal ? [] : holdFacts.parkedRunIds,
    hasMergedRun: holdFacts.mergedRunIds.length > 0,
  };
}

/** What the close decided: the stored record's next state and the evidence and parked runs it carries. */
interface ClosePlan {
  readonly workOrderId: string;
  readonly workOrder: WorkOrderRecord;
  readonly answer: 'merged' | 'stopped';
  readonly evidence: WorkOrderMergeEvidence | undefined;
  /** The verified pull request of an external binding; `null` for every other close. */
  readonly external: PullRequestReference | null;
  readonly parkedRunIds: readonly string[];
}

/** The last check before the write, the save, and the post-save result of one close. */
async function writeClosedWorkOrder(deps: CloseWorkOrderDependencies,
  nowIso: string | undefined,
  plan: ClosePlan,
): Promise<CloseWorkOrderResult> {
  const { workOrderId, workOrder, answer, evidence, external, parkedRunIds } = plan;
  if (external !== null) {
    const refusal = await preSaveExternalCheck(deps, workOrderId, external);
    if (refusal !== null) {
      return refusal;
    }
  }
  const now = deps.now ?? (() => new Date().toISOString());
  const revision = workOrder.revision + 1;
  const failure = await saveClosedWorkOrder(deps, workOrderId, workOrder.revision, external, () => ({
    ...workOrder,
    state: answer as WorkOrderStateValue,
    ...(evidence === undefined ? {} : { mergeEvidence: evidence }),
    revision,
    updatedAtIso: nowIso ?? now(),
  }));
  if (failure !== null) {
    return failure;
  }
  if (external !== null) {
    return finishExternalBinding(deps, workOrderId, external, revision, answer, evidence);
  }
  if (evidence === undefined) {
    return { outcome: 'closed', workOrderId, state: answer, revision };
  }
  // The work order is merged on record first, so a driver stop that lands later
  // finds nothing to release and cannot overwrite `merged` with `stopped`.
  const { stopped, unrecorded } = await recordParkedRunStops(deps, parkedRunIds);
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
 * The last look before an external binding's write: the intent audit must be on record, and a run,
 * unfinished attempt or held slot that appeared since the first read refuses the close.
 */
async function preSaveExternalCheck(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  external: PullRequestReference,
): Promise<CloseWorkOrderResult | null> {
  if (!(await auditEntry(deps, 'intent', workOrderId, external))) {
    return { outcome: 'refused', workOrderId, reason: 'audit-unavailable' };
  }
  // Last look before the write: a run that appeared since the first read holds the order again.
  const late = await currentHolds(deps, workOrderId);
  if (late.runIds.length > 0) {
    await auditEntry(deps, 'result', workOrderId, external, 'refused', 'run-not-terminal');
    return { outcome: 'refused', workOrderId, reason: 'run-not-terminal', runIds: late.runIds };
  }
  if (late.attemptIds.length > 0) {
    const reason = late.unfinished ? 'attempt-not-ended' : 'slot-held';
    await auditEntry(deps, 'result', workOrderId, external, 'refused', reason);
    return { outcome: 'refused', workOrderId, reason, attemptIds: late.attemptIds };
  }
  return null;
}

/**
 * Saves the closed work order. A failed write is re-read once: a stale revision is a race only when
 * the stored revision really moved; otherwise the write itself failed, and that failure is never
 * dressed up as a race (the original error is rethrown).
 */
async function saveClosedWorkOrder(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  expectedRevision: number,
  external: PullRequestReference | null,
  buildRecord: () => WorkOrderRecord,
): Promise<CloseWorkOrderResult | null> {
  try {
    await deps.workOrderRepo.saveWorkOrder(buildRecord());
    return null;
  } catch (error) {
    const fresh = await deps.workOrderRepo.findWorkOrderById(workOrderId);
    if (fresh === null || fresh.revision !== expectedRevision) {
      if (external !== null) {
        await auditEntry(deps, 'result', workOrderId, external, 'refused', 'stale-revision');
      }
      return { outcome: 'refused', workOrderId, reason: 'stale-revision' };
    }
    if (external !== null) {
      await auditEntry(deps, 'result', workOrderId, external, 'refused', 'save-failed');
    }
    throw error;
  }
}

/**
 * The post-save check of an external binding: a run created between the re-read and the save is
 * reported as `closed-late-run`, never hidden; the result audit entry is written either way.
 */
async function finishExternalBinding(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  external: PullRequestReference,
  revision: number,
  state: CloseWorkOrderState,
  evidence: WorkOrderMergeEvidence | undefined,
): Promise<CloseWorkOrderResult> {
  const late = await currentHolds(deps, workOrderId);
  const held = late.runIds.length > 0 || late.attemptIds.length > 0;
  const recorded = await auditEntry(deps, 'result', workOrderId, external, held ? 'closed-late-run' : 'closed');
  if (held) {
    return {
      outcome: 'closed-late-run', workOrderId, state: 'merged', revision, mergeEvidence: evidence as WorkOrderMergeEvidence,
      lateRunIds: late.runIds,
      ...(late.attemptIds.length > 0 ? { lateAttemptIds: late.attemptIds } : {}),
      ...(recorded ? {} : { auditGap: true as const }),
    };
  }
  return { outcome: 'closed', workOrderId, state, revision, mergeEvidence: evidence as WorkOrderMergeEvidence, ...(recorded ? {} : { auditGap: true as const }) };
}

/** Records a graceful stop for each parked run; a stop that is not on record (or throws) is unrecorded. */
async function recordParkedRunStops(deps: CloseWorkOrderDependencies, parkedRunIds: readonly string[]):
  Promise<{ readonly stopped: readonly string[]; readonly unrecorded: readonly string[] }> {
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
  return { stopped, unrecorded };
}

/**
 * What holds the work order right now, from fresh reads: non-terminal runs, and attempts that
 * are unfinished or hold a slot (a start with no run record yet). Unreadable counts as holding.
 */
async function currentHolds(deps: CloseWorkOrderDependencies, workOrderId: string): Promise<{
  readonly runIds: readonly string[];
  readonly attemptIds: readonly string[];
  readonly unfinished: boolean;
}> {
  try {
    const attempts = await deps.attemptRepo.listAttemptsByWorkOrder(workOrderId);
    const facts = await workOrderHoldFacts(deps, workOrderId, attempts.map((attempt) => attempt.id), null);
    const unfinished = attempts
      .filter((attempt) => !(CAPACITY_RELEASE_STATES as readonly string[]).includes(attempt.state))
      .map((attempt) => attempt.id);
    const attemptIds = [...new Set([...unfinished, ...facts.heldAttemptIds])]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { runIds: facts.nonTerminalRunIds, attemptIds, unfinished: unfinished.length > 0 };
  } catch {
    return { runIds: ['unreadable'], attemptIds: [], unfinished: false };
  }
}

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
function snapshotRefusalFor(pr: PullRequestSnapshot, workOrder: WorkOrderRecord, reference: PullRequestReference, bindExternal: boolean):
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
  if (bindExternal) {
    // An externally merged change predates the order's registration; the lane-token and path checks bind it instead.
    return pr.baseRef !== resolveWorkOrderBaseBranch(workOrder) ? 'pr-not-bound' : null;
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
        && canonicalRepositoryText(claimed.repository) === repositoryKey) {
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
          && canonicalRepositoryKey(named) === repositoryKey) {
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

/**
 * The comparison key of a repository: lower-cased `owner/repo`, with the platform's two slugs
 * (fleet-v2 and fleet-waves, which stored work orders mix) as one repository.
 */
function canonicalRepositoryKey(repository: ForgeCoordinates): string {
  const key = `${repository.owner}/${repository.repo}`.toLowerCase();
  return isPlatformRepository(`https://github.com/${key}`) ? 'martinkrakowski/fleet-v2' : key;
}

function canonicalRepositoryText(raw: string): string {
  const parsed = parseForgeRepositoryCoordinates(raw);
  return parsed === null ? raw.toLowerCase() : canonicalRepositoryKey(parsed);
}

/**
 * The operator's explicit binding, backed by two forge facts: the head branch carries the lane's
 * token (its lane id without the `lane-` prefix) and at least one changed file lies in the owned paths.
 */
async function externalBindingRefusalFor(forgeRead: ForgeReader,
  repository: ForgeCoordinates,
  workOrder: WorkOrderRecord,
  headRef: string,
  number: number,
): Promise<CloseWorkOrderRefusal | null> {
  const token = workOrder.laneId.replace(/^lane-/, '').toLowerCase();
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (token.length === 0 || !new RegExp(`(^|[/_-])${escaped}($|[/_-])`).test(headRef.toLowerCase())) {
    return 'pr-not-bound';
  }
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
  return files.files.some(inside) ? null : 'pr-not-bound';
}

/** One audit line of an external binding; `false` when it is not on record, a write that throws included. */
async function auditEntry(deps: CloseWorkOrderDependencies,
  phase: 'intent' | 'result',
  workOrderId: string,
  reference: PullRequestReference,
  outcome?: string,
  reason?: string,
): Promise<boolean> {
  try {
    return (await deps.recordCloseAudit?.({
      phase,
      workOrderId,
      pullRequestNumber: reference.number,
      mergeCommitSha: reference.sha,
      binding: 'external',
      ...(outcome === undefined ? {} : { outcome }),
      ...(reason === undefined ? {} : { reason }),
    })) === true;
  } catch {
    return false;
  }
}

/** An absent `nowIso` falls back to the clock; a present one must be a non-blank ISO timestamp. */
function isValidNowIso(nowIso: unknown): boolean {
  if (nowIso === undefined) return true;
  return typeof nowIso === 'string' && nowIso.trim().length > 0 && !Number.isNaN(Date.parse(nowIso));
}
