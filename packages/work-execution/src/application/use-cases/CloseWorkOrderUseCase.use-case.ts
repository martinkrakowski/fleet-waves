// @generated use-case scaffold — implemented for KF-36b-1a.
/**
 * CloseWorkOrderUseCase: an operator closes a stale work order — one whose
 * run-end release failed or never ran. Fail closed: a refusal saves nothing,
 * and a failed write is re-read once and never reported as a race unless the
 * stored revision really moved.
 *
 * PREREQ-1: a stopped prerequisite may be closed `merged` when a merged pull
 * request proves it. The proof is the pull request the forge confirms: it is
 * merged in the work order's own repository and base, its merge commit is the
 * one the operator named and the base branch carries that commit and the pull
 * request's head, its body carries exactly one `Work order:` line naming this
 * work order, and at least one of its changed files lies in the owned paths.
 * Every other close is unchanged, and every refusal leaves the order as it was.
 *
 * The run-end release rule (`workOrderReleaseFor`) keeps refusing to overwrite
 * a terminal state: this transition is the operator's explicit, audited act
 * with checked evidence, not a run's end, so the use case answers `merged` for
 * a stopped order itself and leaves the domain rule alone.
 *
 * The close reads the journals of the order's own runs and of its attempts.
 * Every journal keeps its own limit, and one read keeps a total of its own:
 * four full journals of entries and of values.
 */
import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { resolveWorkOrderBaseBranch } from '../../domain/base-branch.js';
import type { WorkOrderMergeEvidence, WorkOrderRecord } from '../../domain/execution-records.js';
import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
import { parseForgeRepositoryCoordinates } from '../../domain/held-work-order.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { laneRunJournalState, LANE_RUN_JOURNAL_ENTRY_VERSION } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { workOrderReleaseFor } from '../../domain/lane-run-transitions.js';
import { RECEIPT_CARRY_MAX_PATHS } from '../../domain/receipt-carry.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import { LANE_RUN_STATES, LANE_RUN_TERMINAL_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { WorkOrderStateValue } from '../../domain/value-objects/WorkOrderState.vo.js';
import { CAPACITY_RELEASE_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ForgeAncestryPort } from '../ports/out/ForgeAncestryPort.out-port.js';
import type {
  ForgeReadPort,
  PullRequestSnapshot,
  ReadPullRequestBodyRequest,
  ReadPullRequestBodyResult,
} from '../ports/out/ForgeReadPort.out-port.js';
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
import type { WorkOrderHoldFactsDeps } from './work-order-hold-facts.js';

/** The body read of one pull request: the forge, not the caller, names the work order. */
export type CloseWorkOrderPullRequestBodyRequest = ReadPullRequestBodyRequest;

/** The body answer; an unreadable body is unavailable, never an empty body. */
export type CloseWorkOrderPullRequestBodyResult = ReadPullRequestBodyResult;

/**
 * The forge reads the close verifies against. The body read and the ancestry
 * read are optional: a forge without them refuses the stopped-to-merged
 * transition (`pr-unverifiable`) instead of pretending it proved the order.
 */
export type CloseWorkOrderForgeRead = Pick<ForgeReadPort, 'readPullRequest'> &
  Partial<Pick<ForgeReadPort, 'readPullRequestChangedFiles' | 'readBaseBranchCiState' | 'readPullRequestBody'>> &
  Partial<Pick<ForgeAncestryPort, 'containsCommit'>>;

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
  readonly forgeRead?: CloseWorkOrderForgeRead;
  /** The ancestry read that proves a commit is carried by the base branch; absent, the stopped-to-merged transition refuses. */
  readonly forgeAncestry?: Pick<ForgeAncestryPort, 'containsCommit'>;
  /**
   * The trusted Proxy detector every close decodes through. `execute` and
   * `closeWorkOrder` refuse `invalid-request` when it is missing: no close may
   * decode its caller's request with a fallback detector that cannot see a
   * Proxy. The stopped-to-merged transition reads the stored state and the
   * forge answers through it too, where an untrusted detector would let a
   * hostile answer fabricate either.
   */
  readonly isProxy: IsProxy;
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

/** The explicit approval for changed files outside the work order's owned paths. */
export interface CloseWorkOrderRequestOptions {
  readonly acceptExtraFiles?: true;
}

/** A close answer may list the changed paths outside the owned paths, names only. */
export type CloseWorkOrderOutcome = CloseWorkOrderResult & {
  readonly extraFiles?: readonly string[];
};

/** One frozen request copy: every value the caller supplied, read once. */
interface DecodedCloseRequest {
  readonly workOrderId: string;
  readonly state: CloseWorkOrderState;
  readonly nowIso?: string;
  readonly pullRequestNumber?: number;
  readonly mergeCommitSha?: string;
  readonly bindExternal: boolean;
  readonly acceptExtraFiles: boolean;
}

/** The decoded request, or the refusal it earns (with the id it named). */
type DecodedRequest =
  | { readonly ok: true; readonly request: DecodedCloseRequest }
  | { readonly ok: false; readonly workOrderId: string };

const RESERVED_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/** The detail text of an audit entry whose close reopened a stopped order. */
const PREVIOUS_STATE_STOPPED = 'previous-state-stopped';
/** The cap on the changed paths listed outside the owned paths. */
const EXTRA_FILES_MAX = 20;
/** The check name the base-branch read asks for; only the head commit is used. */
const BASE_HEAD_PROBE_CHECK = 'fleet-prereq-base-head';
/** The reads of one ancestry fact: one plus two retries for a transient forge error. */
const ANCESTRY_READS_MAX = 3;

const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 16,
  maxNodes: 64,
  maxStringLength: 4096,
});

const WORK_ORDER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 32,
  maxArrayLength: 512,
  maxNodes: 2048,
  maxStringLength: 16_384,
});

const FORGE_ANSWER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 24,
  maxArrayLength: 64,
  maxNodes: 256,
  maxStringLength: 262_144,
});

const FILES_ANSWER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 4096,
  maxNodes: 8192,
  maxStringLength: 4096,
});

const SMALL_ANSWER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 8,
  maxNodes: 32,
  maxStringLength: 4096,
});

/** The bounds of one list: what one row may hold, how many rows, and the values of all rows together. */
interface RowListBounds {
  readonly row: PlainDataLimits;
  readonly maxRows: number;
  readonly maxValues: number;
}

/**
 * The total of one read: the rows and the values it may still copy. A list is copied beside this
 * total, so the lists of one read are bounded together as well as one by one.
 */
interface RowListTotal {
  rows: number;
  values: number;
}

/**
 * The bounds of one store list. A store keeps every run, so `maxRows` is far above
 * `maxArrayLength`, which holds for the arrays inside one row.
 */
const STORE_LIST_BOUNDS: RowListBounds = Object.freeze({
  row: Object.freeze({
    maxDepth: 8,
    maxKeys: 64,
    maxArrayLength: 4096,
    maxNodes: 20_000,
    maxStringLength: 8192,
  }),
  maxRows: 20_000,
  maxValues: 2_000_000,
});

/** The fields one journal entry may have. */
const JOURNAL_ENTRY_MAX_KEYS = 32;
/** The entries the journal of one run or one attempt may hold. */
const JOURNAL_MAX_ENTRIES = 10_000;

/**
 * The bounds of one journal: entries times fields in total, so a long journal stays readable. One
 * entry may hold a carry with its full list of paths, and 64 values for its other fields.
 */
const JOURNAL_LIST_BOUNDS: RowListBounds = Object.freeze({
  row: Object.freeze({
    maxDepth: 4,
    maxKeys: JOURNAL_ENTRY_MAX_KEYS,
    maxArrayLength: RECEIPT_CARRY_MAX_PATHS,
    maxNodes: RECEIPT_CARRY_MAX_PATHS + 64,
    maxStringLength: 8192,
  }),
  maxRows: JOURNAL_MAX_ENTRIES,
  maxValues: JOURNAL_MAX_ENTRIES * JOURNAL_ENTRY_MAX_KEYS,
});

/** How many journals one read of the order's journals may copy in all: four full journals. */
const JOURNAL_READ_MAX_JOURNALS = 4;

/** The entries one read of the order's journals may copy in all. */
const JOURNAL_READ_MAX_ENTRIES = JOURNAL_READ_MAX_JOURNALS * JOURNAL_MAX_ENTRIES;

/** The values one read of the order's journals may copy in all. */
const JOURNAL_READ_MAX_VALUES = JOURNAL_READ_MAX_JOURNALS * JOURNAL_LIST_BOUNDS.maxValues;

/**
 * A fresh total for one read of the order's journals: four full journals of entries and of values.
 * The limit of one journal stays.
 *
 * One total belongs to one read. A close reads the runs again before and after the save, and each
 * of those reads has a total of its own: a total for the whole close could pass before the save
 * and fail after it, and the answer would then name a late run that does not exist.
 */
function journalReadTotal(): RowListTotal {
  return { rows: JOURNAL_READ_MAX_ENTRIES, values: JOURNAL_READ_MAX_VALUES };
}

export class CloseWorkOrderUseCase implements CloseWorkOrderPortContract {
  constructor(private readonly deps?: CloseWorkOrderDependencies) {}

  /** The same use case with the lease guard and stop recorder a command supplies at call time (they need the state directory and the clock). */
  withGuards(guards: Pick<CloseWorkOrderDependencies, 'leaseGuard' | 'recordRunStop' | 'recordCloseAudit'>): CloseWorkOrderUseCase {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    return new CloseWorkOrderUseCase({ ...this.deps, ...guards });
  }

  async execute(input: unknown): Promise<CloseWorkOrderOutcome> {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    if (typeof this.deps.isProxy !== 'function') {
      // Fails closed, always: a close without the trusted Proxy detector
      // refuses `invalid-request` before decoding the caller's request,
      // because a fallback detector cannot see a Proxy.
      return { outcome: 'refused', workOrderId: '', reason: 'invalid-request' };
    }
    const decoded = decodeCloseRequest(input, this.deps.isProxy);
    if (!decoded.ok) {
      return { outcome: 'refused', workOrderId: decoded.workOrderId, reason: 'invalid-request' };
    }
    return this.close(this.deps, decoded.request);
  }

  async closeWorkOrder(request: CloseWorkOrderRequest & CloseWorkOrderRequestOptions): Promise<CloseWorkOrderOutcome> {
    if (!this.deps) {
      throw new Error('Not implemented: CloseWorkOrderUseCase');
    }
    if (typeof this.deps.isProxy !== 'function') {
      // Fails closed, always: a close without the trusted Proxy detector
      // refuses `invalid-request` before decoding the caller's request,
      // because a fallback detector cannot see a Proxy.
      return { outcome: 'refused', workOrderId: '', reason: 'invalid-request' };
    }
    const decoded = decodeCloseRequest(request, this.deps.isProxy);
    if (!decoded.ok) {
      return { outcome: 'refused', workOrderId: decoded.workOrderId, reason: 'invalid-request' };
    }
    return this.close(this.deps, decoded.request);
  }

  private async close(deps: CloseWorkOrderDependencies,
    request: DecodedCloseRequest,
  ): Promise<CloseWorkOrderOutcome> {
    const { workOrderId, state, bindExternal } = request;
    const reference = request.pullRequestNumber !== undefined && request.mergeCommitSha !== undefined
      ? { number: request.pullRequestNumber, sha: request.mergeCommitSha }
      : null;
    if (reference !== null && bindExternal) {
      // No run may exist, so the driver never acts on this order: no driver lease is taken. The
      // revision check on the save and the hold-facts re-reads around it cover a run that appears.
      return this.closeChecked(deps, request, workOrderId, state, reference, true);
    }
    if (reference !== null) {
      // A terminal order stays terminal even when this older, non-external close
      // path has no lease guard wired.
      const terminal = await loadClosableWorkOrder(deps, workOrderId);
      if ('refusal' in terminal) {
        return terminal.refusal;
      }
      if (staysTerminal(terminal.workOrder, bindExternal, state)) {
        return alreadyTerminalRefusal(deps, workOrderId);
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
    request: DecodedCloseRequest,
    workOrderId: string,
    state: CloseWorkOrderState,
    reference: { readonly number: number; readonly sha: string } | null,
    bindExternal: boolean,
  ): Promise<CloseWorkOrderOutcome> {
    const loaded = await loadClosableWorkOrder(deps, workOrderId);
    if ('refusal' in loaded) {
      return loaded.refusal;
    }
    const { workOrder } = loaded;
    const stoppedToMerged = workOrder.state === 'stopped';
    if (staysTerminal(workOrder, bindExternal, state)) {
      return alreadyTerminalRefusal(deps, workOrderId);
    }
    if (stoppedToMerged && deps.isProxy === undefined) {
      // The stopped-to-merged proof reads the stored state and the forge
      // answers. Without the trusted detector a hostile answer could fabricate
      // either, so the transition refuses here and saves nothing. Every other
      // close keeps the behaviour it had before this transition existed.
      return { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' };
    }
    let holds: Awaited<ReturnType<typeof checkInitialHolds>>;
    try {
      holds = await checkInitialHolds(deps, workOrderId, reference, bindExternal, stoppedToMerged);
    } catch {
      return { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' };
    }
    if ('refusal' in holds) {
      return holds.refusal;
    }
    const merge = await this.resolveMergeEvidence(deps, {
      workOrderId,
      workOrder,
      state,
      reference,
      bindExternal,
      stoppedToMerged,
      acceptExtraFiles: request.acceptExtraFiles,
      parkedRunIds: holds.parkedRunIds,
      hasMergedRun: holds.hasMergedRun,
    });
    if ('refusal' in merge) {
      return merge.refusal;
    }
    const answer = stoppedToMerged
      ? 'merged'
      : workOrderReleaseFor({
        runEnds: state,
        workOrderState: workOrder.state,
        slotHeld: false,
        otherRunActive: false,
      });
    if (answer === null) {
      return alreadyTerminalRefusal(deps, workOrderId);
    }
    return writeClosedWorkOrder(deps, request.nowIso, {
      workOrderId,
      workOrder,
      answer,
      evidence: merge.evidence,
      external: bindExternal ? reference as PullRequestReference : null,
      parkedRunIds: holds.parkedRunIds,
      previousState: stoppedToMerged ? 'stopped' : null,
      extraFiles: merge.extraFiles,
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
      readonly stoppedToMerged: boolean;
      readonly acceptExtraFiles: boolean;
      readonly parkedRunIds: readonly string[];
      readonly hasMergedRun: boolean;
    },
  ): Promise<
    { readonly evidence?: WorkOrderMergeEvidence; readonly extraFiles: readonly string[] }
    | { readonly refusal: CloseWorkOrderOutcome }
  > {
    const {
      workOrderId, workOrder, state, reference, bindExternal, stoppedToMerged,
      acceptExtraFiles, parkedRunIds, hasMergedRun,
    } = input;
    if (state === 'merged' && reference === null && !hasMergedRun) {
      return { refusal: { outcome: 'refused', workOrderId, reason: 'no-merged-run' } };
    }
    // A reference is always verified, whether or not a run merged: it is what lets parked runs pass.
    if (state === 'merged' && reference !== null) {
      if (parkedRunIds.length > 0 && deps.recordRunStop === undefined) {
        return { refusal: { outcome: 'refused', workOrderId, reason: 'needs-lease-wiring' } };
      }
      const verified = await this.verifyPullRequest(
        deps, workOrderId, workOrder, reference, bindExternal, stoppedToMerged, acceptExtraFiles,
      );
      if ('refusal' in verified) {
        return {
          refusal: {
            outcome: 'refused',
            workOrderId,
            reason: verified.refusal,
            ...(verified.extraFiles === undefined ? {} : { extraFiles: verified.extraFiles }),
          },
        };
      }
      return { evidence: verified.evidence, extraFiles: verified.extraFiles };
    }
    return { extraFiles: [] };
  }

  /**
   * Check that the named pull request is this work order's merged change: read
   * from the work order's own repository, merged at the stated commit, onto its
   * base branch, after it was registered, not claimed by anything else, and
   * tied to it by a run or (with no run at all) by changed files inside its
   * owned paths. Every unreadable answer fails closed.
   */
  private async verifyPullRequest(deps: CloseWorkOrderDependencies,
    workOrderId: string,
    workOrder: WorkOrderRecord,
    reference: PullRequestReference,
    bindExternal: boolean,
    stoppedToMerged: boolean,
    acceptExtraFiles: boolean,
  ): Promise<
    { readonly evidence: WorkOrderMergeEvidence; readonly extraFiles: readonly string[] }
    | { readonly refusal: CloseWorkOrderRefusal; readonly extraFiles?: readonly string[] }
  > {
    const repository = parseForgeRepositoryCoordinates(workOrder.repository);
    if (repository === null || deps.forgeRead === undefined) {
      return { refusal: 'pr-unverifiable' };
    }
    const isProxy = deps.isProxy;
    const pr = await readSnapshot(deps.forgeRead, repository, reference.number, isProxy);
    if (typeof pr === 'string') {
      return { refusal: pr };
    }
    const snapshotRefusal = snapshotRefusalFor(pr, workOrder, reference, bindExternal);
    if (snapshotRefusal !== null) {
      return { refusal: snapshotRefusal };
    }
    const repositoryKey = canonicalRepositoryKey(repository);
    const bindings = await readBindings(deps, workOrder, reference.number, repositoryKey);
    if (typeof bindings === 'string') {
      return { refusal: bindings };
    }
    if (stoppedToMerged) {
      const proof = await stoppedBindingProof(deps, repository, workOrder, pr, reference, acceptExtraFiles);
      if (proof.refusal !== null) {
        return { refusal: proof.refusal, extraFiles: proof.extraFiles };
      }
      return { evidence: mergeEvidenceFor(repository, reference, bindExternal), extraFiles: proof.extraFiles };
    }
    const linkRefusal = await linkedPullRequestRefusal(
      deps, repository, workOrder, pr.headRef, reference, bindExternal, bindings, isProxy,
    );
    if (linkRefusal !== null) {
      return { refusal: linkRefusal };
    }
    return { evidence: mergeEvidenceFor(repository, reference, bindExternal), extraFiles: [] };
  }
}

/**
 * What ties the pull request to the work order: an external binding names the
 * lane's own token and an owned path, a run that carries the pull request ties
 * it directly, and with neither the changed files must sit inside the owned
 * paths.
 */
async function linkedPullRequestRefusal(deps: CloseWorkOrderDependencies,
  repository: ForgeCoordinates,
  workOrder: WorkOrderRecord,
  headRef: string,
  reference: PullRequestReference,
  bindExternal: boolean,
  bindings: PullRequestBindings,
  isProxy: IsProxy,
): Promise<CloseWorkOrderRefusal | null> {
  if (bindExternal) {
    return externalBindingRefusalFor(
      deps.forgeRead as ForgeReader, repository, workOrder, headRef, reference.number, isProxy,
    );
  }
  if (bindings.ownRuns.length > 0 || bindings.bound.size > 0) {
    return linkageRefusalFor(bindings, headRef, reference.number);
  }
  return changedFilesRefusalFor(
    deps.forgeRead as ForgeReader, repository, workOrder, reference.number, isProxy,
  );
}

type PullRequestReference = { readonly number: number; readonly sha: string };
type ForgeCoordinates = { readonly owner: string; readonly repo: string };
type ForgeReader = NonNullable<CloseWorkOrderDependencies['forgeRead']>;

/** The evidence of one verified pull request. */
function mergeEvidenceFor(
  repository: ForgeCoordinates,
  reference: PullRequestReference,
  bindExternal: boolean,
): WorkOrderMergeEvidence {
  return {
    pullRequestNumber: reference.number,
    mergeCommitSha: reference.sha,
    repository: `${repository.owner}/${repository.repo}`,
    source: bindExternal ? 'operator-external-binding' : 'operator-pr-reference',
  };
}

/**
 * One frozen request copy, or the refusal it earns: every malformed or hostile
 * request is `invalid-request`, never a throw.
 */
function decodeCloseRequest(input: unknown, isProxy: IsProxy): DecodedRequest {
  const snapshot = snapshotPlainData(input, isProxy, REQUEST_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return { ok: false, workOrderId: '' };
  }
  const record = snapshot.value as Record<string, unknown>;
  const workOrderId = typeof record.workOrderId === 'string' ? record.workOrderId.trim() : '';
  if (RESERVED_OWN_KEYS.some((key) => Object.hasOwn(record, key))) {
    return { ok: false, workOrderId };
  }
  const state = record.state;
  if (workOrderId.length === 0 || !(CLOSE_WORK_ORDER_STATES as readonly unknown[]).includes(state)) {
    return { ok: false, workOrderId };
  }
  if (Object.hasOwn(record, 'nowIso') && !isValidNowIso(record.nowIso)) {
    return { ok: false, workOrderId };
  }
  const hasNumber = Object.hasOwn(record, 'pullRequestNumber');
  const hasSha = Object.hasOwn(record, 'mergeCommitSha');
  const number = record.pullRequestNumber;
  const sha = record.mergeCommitSha;
  if (hasNumber !== hasSha
    || (hasNumber && (state !== 'merged' || !Number.isSafeInteger(number) || (number as number) <= 0))
    || (hasSha && (typeof sha !== 'string' || !/^[0-9a-fA-F]{40}$/.test(sha)))) {
    return { ok: false, workOrderId };
  }
  const hasBindExternal = Object.hasOwn(record, 'bindExternal');
  const bindExternal = record.bindExternal === true;
  if (hasBindExternal && (!bindExternal || !hasNumber || state !== 'merged')) {
    return { ok: false, workOrderId };
  }
  const hasAcceptExtraFiles = Object.hasOwn(record, 'acceptExtraFiles');
  const acceptExtraFiles = record.acceptExtraFiles === true;
  if (hasAcceptExtraFiles && (!acceptExtraFiles || !bindExternal)) {
    return { ok: false, workOrderId };
  }
  return {
    ok: true,
    request: {
      workOrderId,
      state: state as CloseWorkOrderState,
      ...(Object.hasOwn(record, 'nowIso') ? { nowIso: record.nowIso as string } : {}),
      ...(hasNumber ? { pullRequestNumber: number as number } : {}),
      ...(hasSha ? { mergeCommitSha: (sha as string).toLowerCase() } : {}),
      bindExternal,
      acceptExtraFiles,
    },
  };
}

/** The work order to close, unless it is absent or unreadable. */
async function loadClosableWorkOrder(deps: CloseWorkOrderDependencies, workOrderId: string):
  Promise<{ readonly workOrder: WorkOrderRecord } | { readonly refusal: CloseWorkOrderOutcome }> {
  let raw: unknown;
  try {
    raw = await deps.workOrderRepo.findWorkOrderById(workOrderId);
  } catch {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' } };
  }
  if (raw === null) {
    return { refusal: { outcome: 'not-found', workOrderId } };
  }
  const snapshot = snapshotPlainData(raw, deps.isProxy, WORK_ORDER_LIMITS);
  if (!snapshot.ok) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' } };
  }
  const workOrder = snapshot.value as WorkOrderRecord;
  if (!isReadableWorkOrder(workOrder) || workOrder.id !== workOrderId) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' } };
  }
  return { workOrder };
}

/** The stored fields the close reads: a hostile or malformed record is unreadable. */
function isReadableWorkOrder(workOrder: WorkOrderRecord): boolean {
  return typeof workOrder.id === 'string'
    && typeof workOrder.state === 'string'
    && typeof workOrder.repository === 'string'
    && typeof workOrder.laneId === 'string'
    && typeof workOrder.createdAtIso === 'string'
    && Number.isSafeInteger(workOrder.revision)
    && Array.isArray(workOrder.ownedPaths)
    && workOrder.ownedPaths.every((path) => typeof path === 'string');
}

/**
 * Whether the work order's terminal state stands: a merged order stays merged,
 * and a stopped order stays stopped unless an external binding proves it merged.
 */
function staysTerminal(workOrder: WorkOrderRecord, bindExternal: boolean, state: CloseWorkOrderState): boolean {
  if (workOrder.state === 'merged') {
    return true;
  }
  return workOrder.state === 'stopped' && (!bindExternal || state !== 'merged');
}

/** The row count of a list, or null: only a plain, dense array within the row bound has one. */
function rowListLength(value: unknown, isProxy: IsProxy, maxRows: number): number | null {
  if (isProxy(value) !== false || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    return null;
  }
  const length = value.length;
  // Every index is read later, so a key count of the rows plus `length` leaves no room for an extra key.
  return length <= maxRows && Reflect.ownKeys(value).length === length + 1 ? length : null;
}

/** The values one frozen row holds, itself included. */
function valueCountOf(value: unknown): number {
  if (typeof value !== 'object' || value === null) {
    return 1;
  }
  return Object.values(value).reduce<number>((total, child) => total + valueCountOf(child), 1);
}

/**
 * One frozen list, or null: a hostile list is never a shorter list. Each row is checked alone, so
 * the length of the list does not use up the bounds of a row; one bad row still makes the whole
 * list unreadable. A running total, when one is given, bounds the lists of one read together: the
 * rows are counted before they are looked at, the values while they are copied. Without a total
 * nothing changes, so the store lists keep their own limits.
 */
function snapshotRowList(value: unknown, isProxy: IsProxy, bounds: RowListBounds, total?: RowListTotal): readonly unknown[] | null {
  try {
    const length = rowListLength(value, isProxy, bounds.maxRows);
    if (length === null) {
      return null;
    }
    if (total !== undefined && total.rows < length) {
      return null;
    }
    const rows: unknown[] = [];
    let count = 0;
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) {
        return null;
      }
      const row = snapshotPlainData(descriptor.value, isProxy, bounds.row);
      if (!row.ok) {
        return null;
      }
      count += valueCountOf(row.value);
      if (count > bounds.maxValues) {
        return null;
      }
      if (total !== undefined && total.values < count) {
        return null;
      }
      rows.push(row.value);
    }
    if (total !== undefined) {
      total.rows -= length;
      total.values -= count;
    }
    return Object.freeze(rows);
  } catch {
    return null;
  }
}

/** A plain record without the keys a hostile prototype may carry. */
function isPlainSnapshotRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && !RESERVED_OWN_KEYS.some((key) => Object.hasOwn(value, key));
}

interface SafeAttempt {
  readonly id: string;
  readonly state: string;
}

type SafeRun = Pick<LaneRunRecord, 'runId' | 'workOrderId' | 'attemptIds' | 'prNumber' | 'branchName'>;

interface SafeReservation {
  readonly attemptId: string;
  readonly held: boolean;
}

interface SafeHoldFacts {
  readonly attempts: readonly SafeAttempt[];
  readonly heldAttemptIds: readonly string[];
  readonly nonTerminalRunIds: readonly string[];
  readonly mergedRunIds: readonly string[];
  readonly parkedRunIds: readonly string[];
}

async function readSafeAttempts(deps: CloseWorkOrderDependencies, workOrderId: string): Promise<readonly SafeAttempt[] | null> {
  let raw: unknown;
  try {
    raw = await deps.attemptRepo.listAttemptsByWorkOrder(workOrderId);
  } catch {
    return null;
  }
  const values = snapshotRowList(raw, deps.isProxy, STORE_LIST_BOUNDS);
  if (values === null) {
    return null;
  }
  const attempts: SafeAttempt[] = [];
  for (const value of values) {
    if (!isPlainSnapshotRecord(value)) {
      return null;
    }
    const id = value.id;
    const state = value.state;
    if (typeof id !== 'string' || id.length === 0 || typeof state !== 'string') {
      return null;
    }
    attempts.push({ id, state });
  }
  return attempts;
}

async function readSafeRuns(deps: CloseWorkOrderDependencies): Promise<readonly SafeRun[] | null> {
  let raw: unknown;
  try {
    raw = await deps.runRepo.list();
  } catch {
    return null;
  }
  const values = snapshotRowList(raw, deps.isProxy, STORE_LIST_BOUNDS);
  if (values === null) {
    return null;
  }
  const runs: SafeRun[] = [];
  for (const value of values) {
    if (!isPlainSnapshotRecord(value)) {
      return null;
    }
    const runId = value.runId;
    const workOrderId = value.workOrderId;
    const attemptIds = value.attemptIds;
    const prNumber = value.prNumber;
    const branchName = value.branchName;
    if (typeof runId !== 'string' || runId.length === 0
      || typeof workOrderId !== 'string' || workOrderId.length === 0
      || !Array.isArray(attemptIds) || !attemptIds.every((id) => typeof id === 'string')
      || !(prNumber === null || (Number.isSafeInteger(prNumber) && (prNumber as number) > 0))
      || !(branchName === undefined || typeof branchName === 'string')) {
      return null;
    }
    runs.push({
      runId,
      workOrderId,
      attemptIds: [...attemptIds],
      prNumber: prNumber as number | null,
      branchName: branchName as string | undefined,
    });
  }
  return runs;
}

async function readSafeReservations(deps: CloseWorkOrderDependencies): Promise<readonly SafeReservation[] | null> {
  let raw: unknown;
  try {
    raw = await deps.executionJournal.listActiveReservations();
  } catch {
    return null;
  }
  const values = snapshotRowList(raw, deps.isProxy, STORE_LIST_BOUNDS);
  if (values === null) {
    return null;
  }
  const reservations: SafeReservation[] = [];
  for (const value of values) {
    if (!isPlainSnapshotRecord(value)) {
      return null;
    }
    const attemptId = value.attemptId;
    const held = value.held;
    if (typeof attemptId !== 'string' || typeof held !== 'boolean') {
      return null;
    }
    reservations.push({ attemptId, held });
  }
  return reservations;
}

/** The state of one run from its frozen journal entries; null when the entries are malformed. */
function safeRunStateOf(values: readonly unknown[], runId: string, strict: boolean): LaneRunStateValue | null {
  const entries: LaneRunJournalEntryRecord[] = [];
  for (const value of values) {
    if (!isPlainSnapshotRecord(value)) {
      return null;
    }
    if (strict && !isWellFormedJournalEntry(value)) {
      return null;
    }
    const state = value.state;
    if (state !== null && state !== undefined && typeof state !== 'string') {
      return null;
    }
    entries.push(value as unknown as LaneRunJournalEntryRecord);
  }
  return laneRunJournalState(entries, runId);
}

/**
 * The strict journal entry: the stopped-to-merged proof reads the run journal
 * as evidence, so a malformed entry (no version, no entry id, no timestamp, an
 * unknown state) is unreadable and refuses the close.
 */
function isWellFormedJournalEntry(value: Record<string, unknown>): boolean {
  const state = value.state;
  return value.version === LANE_RUN_JOURNAL_ENTRY_VERSION
    && typeof value.entryId === 'string' && value.entryId.length > 0
    && typeof value.recordedAtIso === 'string' && !Number.isNaN(Date.parse(value.recordedAtIso))
    && (state === null || state === undefined
      || (typeof state === 'string' && (LANE_RUN_STATES as readonly string[]).includes(state)));
}

/** The state of one run journal copied beside a running total; null when the journal is unreadable. */
function readSafeRunState(entries: unknown, runId: string, strict: boolean,
  detector: IsProxy, total: RowListTotal): LaneRunStateValue | null {
  const values = snapshotRowList(entries, detector, JOURNAL_LIST_BOUNDS, total);
  if (values === null) {
    return null;
  }
  return safeRunStateOf(values, runId, strict);
}

/**
 * The state of every run of the order, read from its own journal. One read copies the journals of
 * the runs together under one total, and it stops at the first journal that breaks it: no further
 * journal is copied.
 */
async function readSafeRunStates(deps: CloseWorkOrderDependencies, runs: readonly SafeRun[], strict: boolean):
  Promise<ReadonlyMap<string, LaneRunStateValue> | null> {
  const detector = deps.isProxy;
  try {
    const total = journalReadTotal();
    const listForRuns = deps.runJournal.listForRuns;
    if (listForRuns === undefined) {
      const states = new Map<string, LaneRunStateValue>();
      for (const run of runs) {
        const entries = await deps.runJournal.listForRun(run.runId);
        const state = readSafeRunState(entries, run.runId, strict, detector, total);
        if (state === null) {
          return null;
        }
        states.set(run.runId, state);
      }
      return states;
    }
    const raw: unknown = await listForRuns.call(deps.runJournal, runs.map((run) => run.runId));
    if (typeof raw !== 'object' || raw === null || detector(raw) || !(raw instanceof Map)) {
      return null;
    }
    const receiver = raw as Map<unknown, unknown>;
    const states = new Map<string, LaneRunStateValue>();
    for (const run of runs) {
      // Read only the requested ids through Map's genuine methods. An own
      // iterator, getter or method override is never consulted, and no map
      // iteration is unbounded by the number of requested runs.
      if (Map.prototype.has.call(receiver, run.runId) !== true) {
        return null;
      }
      const entries = Map.prototype.get.call(receiver, run.runId);
      const state = readSafeRunState(entries, run.runId, strict, detector, total);
      if (state === null) {
        return null;
      }
      states.set(run.runId, state);
    }
    return states;
  } catch {
    return null;
  }
}

/**
 * What holds the work order, read from frozen store answers only. Only the journals of its own
 * runs are read: no decision uses the state of another run, so an unreadable journal elsewhere in
 * the store never holds this work order.
 */
async function readSafeHoldFacts(deps: CloseWorkOrderDependencies, workOrderId: string, strictJournal: boolean): Promise<SafeHoldFacts | null> {
  const attempts = await readSafeAttempts(deps, workOrderId);
  const runs = await readSafeRuns(deps);
  const reservations = await readSafeReservations(deps);
  if (attempts === null || runs === null || reservations === null) {
    return null;
  }
  const ownRuns = runs.filter((run) => run.workOrderId === workOrderId);
  const states = await readSafeRunStates(deps, ownRuns, strictJournal);
  if (states === null) {
    return null;
  }
  const attemptIds = attempts.map((attempt) => attempt.id);
  const heldAttemptIds = reservations
    .filter((reservation) => reservation.held && attemptIds.includes(reservation.attemptId))
    .map((reservation) => reservation.attemptId)
    .sort(compareCodeUnits);
  const nonTerminalRunIds: string[] = [];
  const mergedRunIds: string[] = [];
  const parkedRunIds: string[] = [];
  for (const run of ownRuns) {
    const state = states.get(run.runId) ?? 'ready';
    if ((LANE_RUN_TERMINAL_STATES as readonly string[]).includes(state)) {
      if (state === 'merged') {
        mergedRunIds.push(run.runId);
      }
      continue;
    }
    nonTerminalRunIds.push(run.runId);
    if (state === 'parked') {
      parkedRunIds.push(run.runId);
    }
  }
  return {
    attempts,
    heldAttemptIds,
    nonTerminalRunIds: nonTerminalRunIds.sort(compareCodeUnits),
    mergedRunIds: mergedRunIds.sort(compareCodeUnits),
    parkedRunIds: parkedRunIds.sort(compareCodeUnits),
  };
}

/** The attempts that have not ended, sorted. */
function unfinishedAttemptIdsOf(holdFacts: SafeHoldFacts): readonly string[] {
  return holdFacts.attempts
    .filter((attempt) => !(CAPACITY_RELEASE_STATES as readonly string[]).includes(attempt.state))
    .map((attempt) => attempt.id)
    .sort(compareCodeUnits);
}

/**
 * The refusal of a close whose work order is already terminal. It names what
 * still holds the order: runs not terminal, and attempts unfinished or holding a
 * slot. An unreadable store answer leaves the refusal without either list.
 * Cost: the one read of the hold facts that every close makes.
 */
async function alreadyTerminalRefusal(deps: CloseWorkOrderDependencies, workOrderId: string): Promise<CloseWorkOrderOutcome> {
  const refusal = { outcome: 'refused', workOrderId, reason: 'already-terminal' } as const;
  const holdFacts = await readSafeHoldFacts(deps, workOrderId, false);
  if (holdFacts === null) {
    return refusal;
  }
  const runIds = holdFacts.nonTerminalRunIds;
  const attemptIds = [...new Set([...unfinishedAttemptIdsOf(holdFacts), ...holdFacts.heldAttemptIds])]
    .sort(compareCodeUnits);
  return {
    ...refusal,
    ...(runIds.length > 0 ? { runIds } : {}),
    ...(attemptIds.length > 0 ? { attemptIds } : {}),
  };
}

/**
 * What holds the work order before any pull-request check: non-terminal runs, unfinished attempts
 * and held slots. A parked run passes only a verified pull-request close.
 */
async function checkInitialHolds(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  reference: { readonly number: number; readonly sha: string } | null,
  bindExternal: boolean,
  strictJournal: boolean,
): Promise<{ readonly refusal: CloseWorkOrderResult } | { readonly parkedRunIds: readonly string[]; readonly hasMergedRun: boolean }> {
  const holdFacts = await readSafeHoldFacts(deps, workOrderId, strictJournal);
  if (holdFacts === null) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'pr-unverifiable' } };
  }
  // Only a verified pull-request close may pass a parked run; every other active run still holds the work order.
  const blockingRunIds = reference === null || bindExternal
    ? holdFacts.nonTerminalRunIds
    : holdFacts.nonTerminalRunIds.filter((runId) => !holdFacts.parkedRunIds.includes(runId));
  if (blockingRunIds.length > 0) {
    return { refusal: { outcome: 'refused', workOrderId, reason: 'run-not-terminal', runIds: blockingRunIds } };
  }
  const unfinishedAttemptIds = unfinishedAttemptIdsOf(holdFacts);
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
  /** The previous terminal state when this close explicitly reopens it as merged. */
  readonly previousState: 'stopped' | null;
  /** Changed paths outside the owned paths; names only, already bounded. */
  readonly extraFiles: readonly string[];
}

/** The last check before the write, the save, and the post-save result of one close. */
async function writeClosedWorkOrder(deps: CloseWorkOrderDependencies,
  nowIso: string | undefined,
  plan: ClosePlan,
): Promise<CloseWorkOrderOutcome> {
  const {
    workOrderId, workOrder, answer, evidence, external, parkedRunIds, previousState, extraFiles,
  } = plan;
  if (external !== null) {
    const refusal = await preSaveExternalCheck(deps, workOrderId, external, previousState, extraFiles);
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
    return finishExternalBinding(
      deps, workOrderId, external, revision, answer, evidence, previousState, extraFiles,
    );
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
  previousState: 'stopped' | null,
  extraFiles: readonly string[],
): Promise<CloseWorkOrderOutcome | null> {
  const previousReason = previousState === 'stopped' ? PREVIOUS_STATE_STOPPED : undefined;
  const extra = extraFiles.length === 0 ? {} : { extraFiles };
  if (!(await auditEntry(deps, 'intent', workOrderId, external, undefined, previousReason))) {
    return { outcome: 'refused', workOrderId, reason: 'audit-unavailable', ...extra };
  }
  // Last look before the write: a run that appeared since the first read holds the order again.
  const late = await currentHolds(deps, workOrderId, previousState === 'stopped');
  if (late.runIds.length > 0) {
    await auditEntry(deps, 'result', workOrderId, external, 'refused', 'run-not-terminal');
    return { outcome: 'refused', workOrderId, reason: 'run-not-terminal', runIds: late.runIds, ...extra };
  }
  if (late.attemptIds.length > 0) {
    const reason = late.unfinished ? 'attempt-not-ended' : 'slot-held';
    await auditEntry(deps, 'result', workOrderId, external, 'refused', reason);
    return { outcome: 'refused', workOrderId, reason, attemptIds: late.attemptIds, ...extra };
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
  previousState: 'stopped' | null,
  extraFiles: readonly string[],
): Promise<CloseWorkOrderOutcome> {
  const late = await currentHolds(deps, workOrderId, previousState === 'stopped');
  const held = late.runIds.length > 0 || late.attemptIds.length > 0;
  const previousReason = previousState === 'stopped' ? PREVIOUS_STATE_STOPPED : undefined;
  const recorded = await auditEntry(
    deps, 'result', workOrderId, external, held ? 'closed-late-run' : 'closed', previousReason,
  );
  const extra = extraFiles.length === 0 ? {} : { extraFiles };
  if (held) {
    return {
      outcome: 'closed-late-run', workOrderId, state: 'merged', revision, mergeEvidence: evidence as WorkOrderMergeEvidence,
      lateRunIds: late.runIds,
      ...(late.attemptIds.length > 0 ? { lateAttemptIds: late.attemptIds } : {}),
      ...(recorded ? {} : { auditGap: true as const }),
      ...extra,
    };
  }
  return {
    outcome: 'closed', workOrderId, state, revision, mergeEvidence: evidence as WorkOrderMergeEvidence,
    ...(recorded ? {} : { auditGap: true as const }),
    ...extra,
  };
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
async function currentHolds(deps: CloseWorkOrderDependencies, workOrderId: string, strictJournal: boolean): Promise<{
  readonly runIds: readonly string[];
  readonly attemptIds: readonly string[];
  readonly unfinished: boolean;
}> {
  const facts = await readSafeHoldFacts(deps, workOrderId, strictJournal);
  if (facts === null) {
    return { runIds: ['unreadable'], attemptIds: [], unfinished: false };
  }
  const unfinished = facts.attempts
    .filter((attempt) => !(CAPACITY_RELEASE_STATES as readonly string[]).includes(attempt.state))
    .map((attempt) => attempt.id);
  const attemptIds = [...new Set([...unfinished, ...facts.heldAttemptIds])]
    .sort(compareCodeUnits);
  return { runIds: facts.nonTerminalRunIds, attemptIds, unfinished: unfinished.length > 0 };
}

interface PullRequestEvidence extends PullRequestSnapshot {
  readonly body: string | null;
}

/** One frozen pull-request answer, or a refusal: a malformed forge answer never guesses. */
async function readSnapshot(forgeRead: ForgeReader,
  repository: ForgeCoordinates,
  number: number,
  isProxy: IsProxy,
): Promise<PullRequestEvidence | CloseWorkOrderRefusal> {
  let raw: unknown;
  try {
    raw = await forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository });
  } catch {
    return 'pr-unverifiable';
  }
  const snapshot = snapshotPlainData(raw, isProxy, FORGE_ANSWER_LIMITS);
  if (!snapshot.ok || !isPlainSnapshotRecord(snapshot.value)) {
    return 'pr-unverifiable';
  }
  const record = snapshot.value;
  if (record.outcome !== 'found' || !isPlainSnapshotRecord(record.pullRequest)) {
    return 'pr-unverifiable';
  }
  const pullRequest = decodePullRequestEvidence(record.pullRequest);
  if (pullRequest === null) {
    return 'pr-unverifiable';
  }
  const body = pullRequest.body ?? await readPullRequestBody(forgeRead, repository, number, isProxy);
  return { ...pullRequest, body };
}

function decodePullRequestEvidence(value: Record<string, unknown>): PullRequestEvidence | null {
  if (!hasPullRequestIdentity(value) || !hasPullRequestRouting(value) || !hasPullRequestTimes(value)) {
    return null;
  }
  const body = value.body;
  if (body !== undefined && typeof body !== 'string') {
    return null;
  }
  return {
    number: value.number as number,
    state: value.state as PullRequestSnapshot['state'],
    mergeState: value.mergeState as PullRequestSnapshot['mergeState'],
    headSha: value.headSha as string,
    headRef: value.headRef as string,
    baseRef: value.baseRef as string,
    isCrossRepository: value.isCrossRepository as boolean,
    headRepositoryOwner: value.headRepositoryOwner as string,
    mergedAtIso: value.mergedAtIso as string | null,
    closedAtIso: value.closedAtIso as string | null,
    mergeCommitSha: value.mergeCommitSha as string | null,
    body: typeof body === 'string' ? body : null,
  };
}

function hasPullRequestIdentity(value: Record<string, unknown>): boolean {
  return Number.isSafeInteger(value.number) && (value.number as number) > 0
    && isPullRequestState(value.state) && isPullRequestMergeState(value.mergeState)
    && isSha40(value.headSha);
}

function hasPullRequestRouting(value: Record<string, unknown>): boolean {
  return typeof value.headRef === 'string' && value.headRef.length > 0
    && typeof value.baseRef === 'string' && value.baseRef.length > 0
    && typeof value.isCrossRepository === 'boolean'
    && typeof value.headRepositoryOwner === 'string' && value.headRepositoryOwner.length > 0;
}

function hasPullRequestTimes(value: Record<string, unknown>): boolean {
  return isNullableIso(value.mergedAtIso) && isNullableIso(value.closedAtIso)
    && isNullableSha40(value.mergeCommitSha);
}

function isPullRequestState(value: unknown): value is PullRequestSnapshot['state'] {
  return value === 'open' || value === 'merged' || value === 'closed';
}

function isPullRequestMergeState(value: unknown): value is PullRequestSnapshot['mergeState'] {
  return value === 'clean' || value === 'behind' || value === 'blocked' || value === 'unknown';
}

function isSha40(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{40}$/.test(value);
}

function isNullableSha40(value: unknown): value is string | null {
  return value === null || isSha40(value);
}

function isNullableIso(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
}

/** The pull request's body from the dedicated read; an unreadable body is no body. */
async function readPullRequestBody(forgeRead: ForgeReader,
  repository: ForgeCoordinates,
  number: number,
  isProxy: IsProxy,
): Promise<string | null> {
  const readBody = forgeRead.readPullRequestBody;
  if (readBody === undefined) {
    return null;
  }
  let raw: unknown;
  try {
    raw = await readBody.call(forgeRead, { pullRequestNumber: number, repository });
  } catch {
    return null;
  }
  const snapshot = snapshotPlainData(raw, isProxy, FORGE_ANSWER_LIMITS);
  if (!snapshot.ok || !isPlainSnapshotRecord(snapshot.value)
    || snapshot.value.outcome !== 'found') {
    return null;
  }
  const body = snapshot.value.body;
  return typeof body === 'string' ? body : null;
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
  readonly ownRuns: readonly SafeRun[];
  readonly bound: ReadonlySet<number>;
}

interface WorkOrderPullRequestClaim {
  readonly id: string;
  readonly pullRequestNumber: number;
  readonly repository: string;
}

/** What else claims the number, and which numbers this work order's runs and attempts carry. Unreadable is `pr-unverifiable`. */
async function readBindings(deps: CloseWorkOrderDependencies,
  workOrder: WorkOrderRecord,
  number: number,
  repositoryKey: string,
): Promise<PullRequestBindings | CloseWorkOrderRefusal> {
  const runs = await readSafeRuns(deps);
  if (runs === null) {
    return 'pr-unverifiable';
  }
  // Run records carry no repository, so a run of another work order in another repository that
  // used the same number also refuses here (a false refusal in multi-repository installations).
  if (runs.some((run) => run.workOrderId !== workOrder.id && run.prNumber === number)) {
    return 'pr-not-bound';
  }
  const claims = await readOtherPullRequestClaims(deps);
  if (claims === null) {
    return 'pr-unverifiable';
  }
  for (const claim of claims) {
    if (claim.id !== workOrder.id && claim.pullRequestNumber === number
      && canonicalRepositoryText(claim.repository) === repositoryKey) {
      return 'pr-not-bound';
    }
  }
  const ownRuns = runs.filter((run) => run.workOrderId === workOrder.id);
  const bound = new Set<number>();
  for (const run of ownRuns) {
    if (typeof run.prNumber === 'number') {
      bound.add(run.prNumber);
    }
  }
  const journalBound = await readBoundPullRequestNumbers(deps, workOrder.id, repositoryKey);
  if (journalBound === null) {
    return 'pr-unverifiable';
  }
  for (const pullRequestNumber of journalBound) {
    bound.add(pullRequestNumber);
  }
  return { ownRuns, bound };
}

/** The pull requests other work orders of the project already claim. */
async function readOtherPullRequestClaims(deps: CloseWorkOrderDependencies): Promise<readonly WorkOrderPullRequestClaim[] | null> {
  const list = deps.workOrderRepo.listWorkOrdersByProject;
  if (list === undefined) {
    return null;
  }
  let raw: unknown;
  try {
    raw = await list.call(deps.workOrderRepo);
  } catch {
    return null;
  }
  const values = snapshotRowList(raw, deps.isProxy, STORE_LIST_BOUNDS);
  if (values === null) {
    return null;
  }
  const claims: WorkOrderPullRequestClaim[] = [];
  for (const value of values) {
    if (!isPlainSnapshotRecord(value) || typeof value.id !== 'string') {
      return null;
    }
    const evidence = value.mergeEvidence;
    if (evidence === undefined || evidence === null) {
      continue;
    }
    if (!isPlainSnapshotRecord(evidence)
      || !Number.isSafeInteger(evidence.pullRequestNumber)
      || typeof evidence.repository !== 'string') {
      return null;
    }
    claims.push({
      id: value.id,
      pullRequestNumber: evidence.pullRequestNumber as number,
      repository: evidence.repository,
    });
  }
  return claims;
}

/**
 * The pull requests this work order's attempts already carry. One read copies the journals of the
 * attempts together under one total, and it stops at the first journal that breaks it.
 */
async function readBoundPullRequestNumbers(deps: CloseWorkOrderDependencies,
  workOrderId: string,
  repositoryKey: string,
): Promise<ReadonlySet<number> | null> {
  const journal = deps.attemptJournal;
  if (journal === undefined) {
    return null;
  }
  const attempts = await readSafeAttempts(deps, workOrderId);
  if (attempts === null) {
    return null;
  }
  const bound = new Set<number>();
  const total = journalReadTotal();
  for (const attempt of attempts) {
    let raw: unknown;
    try {
      raw = await journal.listJournalEntriesForAttempt(attempt.id);
    } catch {
      return null;
    }
    const entries = snapshotRowList(raw, deps.isProxy, JOURNAL_LIST_BOUNDS, total);
    if (entries === null) {
      return null;
    }
    for (const entry of entries) {
      if (!isPlainSnapshotRecord(entry)) {
        return null;
      }
      const pullRequest = entry.pullRequest;
      if (pullRequest === undefined) {
        continue;
      }
      if (!isPlainSnapshotRecord(pullRequest)
        || typeof pullRequest.repository !== 'string'
        || !Number.isSafeInteger(pullRequest.number)
        || (pullRequest.number as number) <= 0) {
        return null;
      }
      const named = entry.workOrderId === workOrderId
        ? parseForgeRepositoryCoordinates(pullRequest.repository)
        : null;
      if (named !== null && canonicalRepositoryKey(named) === repositoryKey) {
        bound.add(pullRequest.number as number);
      }
    }
  }
  return bound;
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
  isProxy: IsProxy,
): Promise<CloseWorkOrderRefusal | null> {
  const files = await readChangedFiles(forgeRead, repository, number, isProxy);
  if (files === null) {
    return 'pr-unverifiable';
  }
  return files.length > 0 && files.every((path) => isOwnedPath(workOrder, path)) ? null : 'pr-not-bound';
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
  isProxy: IsProxy,
): Promise<CloseWorkOrderRefusal | null> {
  if (!laneTokenMatches(workOrder, headRef)) {
    return 'pr-not-bound';
  }
  const files = await readChangedFiles(forgeRead, repository, number, isProxy);
  if (files === null) {
    return 'pr-unverifiable';
  }
  return files.some((path) => isOwnedPath(workOrder, path)) ? null : 'pr-not-bound';
}

/** The proof of one stopped-to-merged close: the refusal it earns, and the paths outside the owned ones. */
interface StoppedBindingProof {
  readonly refusal: CloseWorkOrderRefusal | null;
  readonly extraFiles: readonly string[];
}

/**
 * The stopped-to-merged proof: the pull request is in this repository, its body
 * names this work order exactly once, its head branch carries the lane token,
 * at least one changed file lies in the owned paths (the others are listed and
 * need the operator's approval), and the base branch carries both the merge
 * commit and the pull request's head.
 */
async function stoppedBindingProof(deps: CloseWorkOrderDependencies,
  repository: ForgeCoordinates,
  workOrder: WorkOrderRecord,
  pr: PullRequestEvidence,
  reference: PullRequestReference,
  acceptExtraFiles: boolean,
): Promise<StoppedBindingProof> {
  if (pr.headRepositoryOwner.toLowerCase() !== repository.owner.toLowerCase()) {
    return { refusal: 'pr-not-bound', extraFiles: [] };
  }
  const bodyRefusal = workOrderBodyRefusal(pr.body, workOrder.id);
  if (bodyRefusal !== null) {
    return { refusal: bodyRefusal, extraFiles: [] };
  }
  if (!laneTokenMatches(workOrder, pr.headRef)) {
    return { refusal: 'pr-not-bound', extraFiles: [] };
  }
  const files = await readChangedFiles(deps.forgeRead as ForgeReader, repository, reference.number, deps.isProxy);
  if (files === null) {
    return { refusal: 'pr-unverifiable', extraFiles: [] };
  }
  const { verdict, extraFiles } = changedFilesBinding(workOrder, files);
  if (verdict === 'no-owned-file' || (verdict === 'extra-files' && !acceptExtraFiles)) {
    return { refusal: 'pr-not-bound', extraFiles };
  }
  const baseSha = await readBaseBranchHead(deps, repository, resolveWorkOrderBaseBranch(workOrder));
  if (baseSha === null) {
    return { refusal: 'pr-unverifiable', extraFiles };
  }
  const mergeCarried = await carryOf(deps, repository, reference.sha, baseSha);
  if (mergeCarried !== true) {
    return { refusal: 'pr-unverifiable', extraFiles };
  }
  const headCarried = await carryOf(deps, repository, pr.headSha, baseSha);
  if (headCarried !== true) {
    return { refusal: 'pr-unverifiable', extraFiles };
  }
  return { refusal: null, extraFiles };
}

/** How the changed files of a pull request bind a stopped work order, and the bounded paths outside the owned ones. */
export interface ChangedFilesBinding {
  readonly verdict: 'bound' | 'no-owned-file' | 'extra-files';
  readonly extraFiles: readonly string[];
}

/** The file rule of the stopped-to-merged proof: at least one owned file, and no other without approval. */
export function changedFilesBinding(
  workOrder: Pick<WorkOrderRecord, 'ownedPaths'>,
  files: readonly string[],
): ChangedFilesBinding {
  const outside = files.filter((path) => !isOwnedPath(workOrder, path));
  const extraFiles = boundedExtraFiles(outside);
  if (outside.length === files.length) {
    return { verdict: 'no-owned-file', extraFiles };
  }
  return { verdict: outside.length > 0 ? 'extra-files' : 'bound', extraFiles };
}

/**
 * The body binding: exactly one `Work order:` line, and it names this work
 * order. Two or more such lines, another work order's line, or no line at all
 * refuse the proof.
 */
export function workOrderBodyRefusal(body: string | null, workOrderId: string): CloseWorkOrderRefusal | null {
  if (body === null) {
    return 'pr-unverifiable';
  }
  const lines = body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const bindings = lines.filter((line) => line.startsWith('Work order:'));
  if (bindings.length !== 1) {
    return 'pr-not-bound';
  }
  return bindings[0] === `Work order: ${workOrderId}` ? null : 'pr-not-bound';
}

/** The lane token on a boundary of the head branch: `lane-x` binds `helper/x-fix`. */
export function laneTokenMatches(workOrder: Pick<WorkOrderRecord, 'laneId'>, headRef: string): boolean {
  const token = workOrder.laneId.replace(/^lane-/, '').toLowerCase();
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return token.length > 0
    && new RegExp(`(^|[/_-])${escaped}($|[/_-])`).test(headRef.toLowerCase());
}

function isOwnedPath(workOrder: Pick<WorkOrderRecord, 'ownedPaths'>, path: string): boolean {
  if (hasPathTraversal(path)) return false;
  return workOrder.ownedPaths.some(
    (owned) => !hasPathTraversal(owned) && (path === owned || path.startsWith(`${owned}/`)),
  );
}

function hasPathTraversal(segment: string): boolean {
  return (
    segment === '..' ||
    segment.startsWith('../') ||
    segment.endsWith('/..') ||
    segment.includes('/../') ||
    segment.includes('\\')
  );
}

/** The changed paths outside the owned paths: names only, unique, at most twenty. */
function boundedExtraFiles(files: readonly string[]): readonly string[] {
  const unique = [...new Set(files)];
  return unique.slice(0, EXTRA_FILES_MAX);
}

/** The changed files of one pull request, or null when the forge answer is unreadable. */
async function readChangedFiles(forgeRead: ForgeReader,
  repository: ForgeCoordinates,
  number: number,
  isProxy: IsProxy,
): Promise<readonly string[] | null> {
  const readFiles = forgeRead.readPullRequestChangedFiles;
  if (readFiles === undefined) {
    return null;
  }
  let raw: unknown;
  try {
    raw = await readFiles.call(forgeRead, { pullRequestNumber: number, repository });
  } catch {
    return null;
  }
  const snapshot = snapshotPlainData(raw, isProxy, FILES_ANSWER_LIMITS);
  if (!snapshot.ok || !isPlainSnapshotRecord(snapshot.value) || snapshot.value.outcome !== 'found') {
    return null;
  }
  const files = snapshot.value.files;
  if (!Array.isArray(files) || !files.every((path) => typeof path === 'string')) {
    return null;
  }
  return files;
}

/** The base branch's current head commit, or null when the forge cannot name it. */
async function readBaseBranchHead(deps: CloseWorkOrderDependencies,
  repository: ForgeCoordinates,
  baseBranch: string,
): Promise<string | null> {
  const readBase = deps.forgeRead?.readBaseBranchCiState;
  if (readBase === undefined) {
    return null;
  }
  let raw: unknown;
  try {
    raw = await readBase.call(deps.forgeRead, {
      baseBranch,
      requiredChecks: [BASE_HEAD_PROBE_CHECK],
      repository,
    });
  } catch {
    return null;
  }
  const snapshot = snapshotPlainData(raw, deps.isProxy, SMALL_ANSWER_LIMITS);
  if (!snapshot.ok || !isPlainSnapshotRecord(snapshot.value) || snapshot.value.outcome !== 'found') {
    return null;
  }
  const answerBase = snapshot.value.baseBranch;
  const headSha = snapshot.value.headSha;
  if (answerBase !== baseBranch || !isSha40(headSha)) {
    return null;
  }
  return headSha;
}

/**
 * The three-valued ancestry of one commit in the base branch: carried,
 * answered-false or unavailable. An unavailable answer is read at most three
 * times, and only an answered `true` carries the proof.
 */
async function carryOf(deps: CloseWorkOrderDependencies,
  repository: ForgeCoordinates,
  ancestorSha: string,
  baseSha: string,
): Promise<boolean | null> {
  if (ancestorSha === baseSha) {
    return true;
  }
  const ancestry = deps.forgeAncestry ?? deps.forgeRead;
  const containsCommit = ancestry?.containsCommit;
  if (containsCommit === undefined) {
    return null;
  }
  for (let read = 0; read < ANCESTRY_READS_MAX; read += 1) {
    let raw: unknown;
    try {
      raw = await containsCommit.call(ancestry, { ancestorSha, descendantSha: baseSha, repository });
    } catch {
      continue;
    }
    const snapshot = snapshotPlainData(raw, deps.isProxy, SMALL_ANSWER_LIMITS);
    if (!snapshot.ok || !isPlainSnapshotRecord(snapshot.value) || snapshot.value.outcome !== 'answered') {
      continue;
    }
    const contains = snapshot.value.contains;
    if (typeof contains === 'boolean') {
      return contains;
    }
  }
  return null;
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

function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** An absent `nowIso` falls back to the clock; a present one must be a non-blank ISO timestamp. */
function isValidNowIso(nowIso: unknown): boolean {
  if (nowIso === undefined) return true;
  return typeof nowIso === 'string' && nowIso.trim().length > 0 && !Number.isNaN(Date.parse(nowIso));
}
