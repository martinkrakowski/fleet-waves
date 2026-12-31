// Implemented for migration step 2 — durable dispatch intent before the runner.
/**
 * DispatchAttemptUseCase: start one prepared, capacity-reserved attempt after
 * the work order, the reservation, the runner's isolation capabilities and
 * the worktree state are verified. The dispatch intent is durable in the
 * journal before the runner subprocess is started. An unknown start outcome
 * keeps the reservation and enters reconciliation; it is never retried
 * blindly and never releases capacity.
 *
 * Dispatch recomputes the frozen brief digest from the worktree's prose and
 * manifest before any save or runner contact and refuses a mismatch (D3): an
 * edited brief never dispatches. The held reservation's seat tool chooses the
 * runner (opencode or the agy runner); an agy runner runs no port.
 */

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptRunnerRecord,
  AttemptSeatOverrideRecord,
  RunnerKind,
} from '../../domain/execution-records.js';
import { laneFolderFormOf, parseSeatTool } from '../../domain/execution-records.js';
import {
  readRequestedSeatOverride,
  readStoredSeatOverride,
} from '../../domain/execution-record-readers.js';
import { readAgyGuardChecks } from '../../domain/agy-guard-check.js';
import { validateWorktreeRelativePath } from '../../domain/worktree-path.js';
import {
  classifyRunnerRefusal,
  readSpendBudgetVerdict,
  seatMatchesAssignment,
  seatSelectionRecord,
} from '../../domain/seat-selection.js';
import { providerOfModel } from '../../domain/spend-ledger.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import type { StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';
import { isSameModelFamily, underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { simpleDeterministicHexDigest } from './PrepareBriefPackageUseCase.use-case.js';
import { checkFixPriorSettled } from './PrepareFixAttemptUseCase.use-case.js';
import { resumedFixHeadOf } from '../../domain/stopped-attempt.js';
import {
  FIX_NON_BLOCKING_SIBLING_STATES,
  attemptStateLabel,
} from '../../domain/value-objects/AttemptState.vo.js';
import { terminateAttemptProcessTree } from './StopAttemptUseCase.use-case.js';
import type { DispatchAttemptPort, DispatchAttemptRequest, DispatchAttemptResult } from '../ports/in/DispatchAttemptPort.in-port.js';
import type { RunnerIsolationCapabilities } from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import {
  AttemptRevisionConflictError,
  canOverwriteAfterConflict,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionObservationPort } from '../ports/out/ExecutionObservationPort.out-port.js';
import type {
  ExecutionRunnerPort,
  StartRunnerSessionResult,
  WorktreeRunRef,
} from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../ports/out/ProcessTreeTerminationPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type {
  IsStrictDescendantResult,
  WorkspacePort,
} from '../ports/out/WorkspacePort.out-port.js';
import type { RunnerSelectorPort } from '../ports/out/RunnerSelectorPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { AllowedSeatPort } from '../ports/out/AllowedSeatPort.out-port.js';
import type { SpendBudgetPort } from '../ports/out/SpendBudgetPort.out-port.js';
import type { LaneDiffCheckPort, LaneDiffCommitRangeResult } from '../ports/out/LaneDiffCheckPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import {
  isCalendarDateTime,
  readBoundedDenseArray,
  snapshotPlainDataRecord,
} from '../../domain/plain-record-reads.js';

export interface DispatchAttemptDependencies {
  readonly workOrderRepo: WorkOrderRepositoryPort;
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: ExecutionJournalPort;
  readonly workspace: WorkspacePort;
  readonly runner: ExecutionRunnerPort;
  /**
   * AG-3: the agy runner. A reservation whose seat tool is `agy` dispatches through it; without it such a
   * reservation is refused as runner-not-available before any journal entry or save.
   */
  readonly agyRunner?: ExecutionRunnerPort;
  /**
   * G1: resolve the runner of a reservation held on a second lane-runner
   * host. When wired and the reservation names a host other than the one the
   * composed runner describes, the resolved runner dispatches; without it
   * (or for a legacy null-host runner, or an agy seat) the mismatch refuses
   * with the existing H9a/H9b/H10 reason, before any journal write.
   */
  readonly runnerForHost?: (hostName: string) => ExecutionRunnerPort | null;
  readonly observation?: ExecutionObservationPort;
  readonly artifactPort?: AttemptArtifactPort;
  /**
   * Infrastructure digest for the frozen-brief recompute; when absent the
   * pure helper is used, so the application layer stays free of Node
   * built-ins.
   */
  readonly computeDigest?: (content: string) => string;
  /**
   * Optional runner-kind selection (O14c1). When wired, an attempt whose seat
   * tool has no implemented runner (e.g. `agy`) refuses before any spawn.
   */
  readonly runnerSelector?: RunnerSelectorPort;
  /** Free-seat check (plan F3): refuses a free or unknown seat when wired. */
  readonly allowedSeats?: AllowedSeatPort;
  /**
   * Provider spend cap: asked once for an attempt that is not a fix, before
   * the dispatch intent. Unwired means no budget check.
   */
  readonly spendBudget?: SpendBudgetPort;
  /**
   * CB17: the project profile read for `allowFreeSeats`. With `allowedSeats` wired, a project whose
   * profile does not say true (or cannot be read) never dispatches on a free seat; unwired reads as
   * not allowed.
   */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /**
   * Optional (PK-1b). When wired, a started session that must be stopped
   * after a second save conflict also terminates the worktree process tree
   * before the ambiguous entry is journalled. Without it the behaviour is
   * unchanged.
   */
  readonly processTreeTermination?: ProcessTreeTerminationPort;
  /**
   * SN2: the lane diff check for a clean strict-descendant head adoption.
   * Either a fixed check (legacy, single-host) or a per-recorded-host
   * resolver; with neither wired, a descendant head is never adopted and the
   * dispatch refuses with the existing head-mismatch refusal.
   */
  readonly laneDiffCheck?: LaneDiffCheckPort;
  /** SN2: resolve the diff check through the dispatching runner's host. */
  readonly laneDiffCheckFor?: (recorded: AttemptRunnerRecord | null) => LaneDiffCheckPort | null;
  /** SN2: policy additions to the fixed protected-path list, passed through. */
  readonly policyProtectedPaths?: readonly string[];
  /** Read-only lane run store; with `runJournal`, lets a normalized collect refusal excuse an `ended` sibling of a fix attempt. */
  readonly runRepo?: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal?: Pick<LaneRunJournalPort, 'listForRun'>;
}

/**
 * SN2: the bound on how many allowed path prefixes an adopted head's brief
 * manifest may declare, shared with the edit-only commit. Cost:
 * `readBoundedDenseArray` refuses a length above this cap in O(1) before any
 * traversal, then O(cap) for the element checks.
 */
const ADOPTION_PREFIX_CAP = 4096;

/** A non-empty string data value; the element check for adopted prefixes. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Entries an owned or expected list may never carry: prototype-polluting names. */
const ADOPTION_PATH_LIST_FORBIDDEN_ENTRIES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * A present owned or expected list of an adopted head's manifest: a bounded
 * dense array of non-empty strings (non-empty itself when `requireNonEmpty`),
 * or null.
 */
function readAdoptionPathList(value: unknown, requireNonEmpty: boolean): readonly string[] | null {
  const dense = readBoundedDenseArray(value, ADOPTION_PREFIX_CAP);
  if (dense === null || (requireNonEmpty && dense.length === 0)) {
    return null;
  }
  const usable = dense.array.every(
    (entry) => isNonEmptyString(entry) && !ADOPTION_PATH_LIST_FORBIDDEN_ENTRIES.includes(entry),
  );
  return usable ? (dense.array as string[]) : null;
}

/**
 * SN2: the commit-SHA shape a strict-descendant adoption accepts: 40 or 64
 * lowercase hex, never all zeros. A short or abbreviated SHA cannot prove
 * ancestry, so it keeps the existing refusal.
 */
const ADOPTION_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Sentinel: the runner's description was not plain data. */
const INVALID_RUNNER_DESCRIPTION = Symbol('invalid-runner-description');

/**
 * SN2: one fresh `describeRunner()` result as plain data before it reaches
 * the host resolver: absent and null pass through as null; anything else must
 * be a plain object of enumerable data properties (no getter ever runs), and
 * is copied. Cost: `O(K)` own keys.
 */
function snapshotRunnerDescription(
  runner: ExecutionRunnerPort,
): AttemptRunnerRecord | null | typeof INVALID_RUNNER_DESCRIPTION {
  let raw: unknown;
  try {
    raw = runner.describeRunner?.();
  } catch {
    return INVALID_RUNNER_DESCRIPTION;
  }
  if (raw === undefined || raw === null) {
    return null;
  }
  const snap = snapshotPlainDataRecord(raw);
  return snap === null ? INVALID_RUNNER_DESCRIPTION : ({ ...snap } as unknown as AttemptRunnerRecord);
}

function isAdoptableCommitSha(value: string): boolean {
  return ADOPTION_COMMIT_SHA_PATTERN.test(value) && !/^0+$/.test(value);
}

/** Boolean capabilities a dispatch may require the runner to enforce. */
const REQUIRED_BOOLEAN_CAPABILITIES: readonly (keyof RunnerIsolationCapabilities)[] = [
  'networkEgressRestricted',
  'cpuAndMemoryLimited',
  'processTreeTermination',
  'authoritativeCompletion',
  'artifactPersistence',
];

/**
 * The lane brief's runner requirements (D4): a scoped worktree with every
 * enforced isolation boolean. Requirements come from the frozen brief's lane
 * profile only — the request carries none, and an operator override is a
 * usage error at the boundaries.
 */
const BRIEF_RUNNER_REQUIREMENTS: RunnerIsolationCapabilities = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

type JournalEntryDraft = Omit<ActionJournalEntryRecord, 'id'>;

/** Outcome of the post-`startSession` `running` save. */
type RunningSaveOutcome =
  | { readonly kind: 'saved'; readonly stored: AttemptRecord }
  | { readonly kind: 'conflict'; readonly result: DispatchAttemptResult };

/** A conflict showed that the record no longer holds the started session; `record` is what the store held. */
type MovedRecord = { readonly kind: 'moved'; readonly record: AttemptRecord | null };

/**
 * Owner decision references as frozen in the brief package. An absent field is
 * an empty list; anything present that is not an array of non-empty strings is
 * malformed and returns null so the dispatch refuses.
 */
function readOwnerDecisionReferences(
  manifest: Record<string, unknown>,
): readonly string[] | null {
  const recorded = manifest.ownerDecisionReferences;
  if (recorded === undefined || recorded === null) {
    return [];
  }
  if (!Array.isArray(recorded)) {
    return null;
  }
  const references: string[] = [];
  for (const entry of recorded) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return null;
    }
    references.push(entry.trim());
  }
  return references;
}

/** The manifest's seat plan: absent, invalid (refuse), or a validated plan. */
function readManifestSeatPlan(
  manifest: Record<string, unknown>,
): { readonly kind: 'absent' } | { readonly kind: 'invalid'; readonly reason: string } | { readonly kind: 'plan'; readonly plan: SeatPlan } {
  if (manifest.seatPlan === undefined) {
    return { kind: 'absent' };
  }
  const created = SeatPlan.create(manifest.seatPlan);
  if (!created.success || created.value === undefined) {
    return { kind: 'invalid', reason: created.error?.message ?? 'unknown error' };
  }
  return { kind: 'plan', plan: created.value };
}

/** The seat fields a dispatch writes on the attempt, or a refusal. */
type SeatBinding =
  | { readonly ok: true; readonly fields: Pick<AttemptRecord, 'seatPlan' | 'seatSelection'> }
  | { readonly ok: false; readonly reason: string };

/**
 * Append one journal entry with a deterministic identity derived from the
 * attempt's append-only history. Intent must be durable before the runner
 * subprocess runs, so every lifecycle use case appends through here.
 */
async function appendJournalEntry(
  journal: ExecutionJournalPort,
  draft: JournalEntryDraft,
): Promise<ActionJournalEntryRecord> {
  const priorEntries = await journal.listJournalEntriesForAttempt(draft.attemptId);
  const entry: ActionJournalEntryRecord = {
    ...draft,
    id: `${draft.attemptId}:${draft.action}:${priorEntries.length + 1}`,
  };
  await journal.appendJournalEntry(entry);
  return entry;
}

/**
 * `record` with the agy-run numbers of the start it now records, and never the
 * ones it held before. A start that returned none leaves the key absent.
 */
export function withStartUsage(
  record: AttemptRecord,
  usage: AttemptRecord['agyRunUsage'],
): AttemptRecord {
  const { agyRunUsage: _earlierUsage, ...rest } = record;
  void _earlierUsage;
  return usage ? { ...rest, agyRunUsage: usage } : rest;
}

/** Drop the dispatch-owned fields from a base record before re-applying this start's. */
function dropDispatchOwnedFields(record: AttemptRecord): AttemptRecord {
  const {
    dispatchedTimeLimitSeconds: _staleLimit,
    adoptedHeadCommit: _staleHead,
    seatPlan: _stalePlan,
    seatSelection: _staleSelection,
    seatOverride: _staleOverride,
    ...withoutSeat
  } = record;
  void _staleLimit;
  void _staleHead;
  void _stalePlan;
  void _staleSelection;
  void _staleOverride;
  return withoutSeat;
}

/** Re-apply this start's optional dispatch fields from the running record. */
function withDispatchOwnedFields(base: AttemptRecord, runningAttempt: AttemptRecord): AttemptRecord {
  return {
    ...base,
    ...(runningAttempt.dispatchedTimeLimitSeconds !== undefined
      ? { dispatchedTimeLimitSeconds: runningAttempt.dispatchedTimeLimitSeconds }
      : {}),
    ...(runningAttempt.adoptedHeadCommit !== undefined
      ? { adoptedHeadCommit: runningAttempt.adoptedHeadCommit }
      : {}),
    ...seatFieldsOf(runningAttempt),
  };
}

/** The seat fields of one start, each only when defined. */
function seatFieldsOf(runningAttempt: AttemptRecord): Partial<AttemptRecord> {
  return {
    ...(runningAttempt.seatPlan !== undefined ? { seatPlan: runningAttempt.seatPlan } : {}),
    ...(runningAttempt.seatSelection !== undefined
      ? { seatSelection: runningAttempt.seatSelection }
      : {}),
    ...(runningAttempt.seatOverride !== undefined
      ? { seatOverride: runningAttempt.seatOverride }
      : {}),
  };
}

/** The guard checks the runner made for this start; reporting them never changes what the start answered. */
function startGuardChecks(
  runner: ExecutionRunnerPort,
  attemptId: string,
  hostName: string | null,
): Pick<AttemptRecord, 'agyGuardChecks'> {
  try {
    const checks = readAgyGuardChecks(runner.takeAgyGuardChecks?.(attemptId));
    const agyGuardChecks = readAgyGuardChecks(checks?.map((check) => ({ ...check, hostName }))) ?? checks;
    return agyGuardChecks === undefined ? {} : { agyGuardChecks };
  } catch {
    return {};
  }
}

/**
 * A round-0 resumed fix has no prior; live siblings on the work order and ended siblings on the
 * same worktree still block, while ended siblings of an earlier stopped run on another worktree do not.
 */
async function checkResumedFixSiblings(
  attemptRepo: AttemptRepositoryPort,
  fix: AttemptRecord,
): Promise<string | null> {
  const siblings = await attemptRepo.listAttemptsByWorkOrder(fix.workOrderId);
  if (!Array.isArray(siblings)) {
    return 'Failed to list attempts for work order';
  }
  for (const a of siblings) {
    if (
      a.id === fix.id ||
      FIX_NON_BLOCKING_SIBLING_STATES.includes(a.state) ||
      (a.state === 'ended' && fix.worktreePath !== '' && a.worktreePath !== fix.worktreePath)
    ) {
      continue;
    }
    return `Attempt ${a.id} on the same work order is ${attemptStateLabel(a.state)}; a fix attempt starts only after it is collected or cancelled`;
  }
  return null;
}

/** agy takes no agent and no variant; `default` names no variant. */
function agyOverrideRefusal(
  effectiveSeatTool: RunnerKind,
  override: AttemptSeatOverrideRecord | undefined,
): string | null {
  if (effectiveSeatTool !== 'agy' || override === undefined) {
    return null;
  }
  if (override.agent !== undefined) {
    return 'agy seat override must not specify an agent';
  }
  return override.variant !== undefined && override.variant !== 'default'
    ? 'agy seat override must not specify a variant'
    : null;
}

/**
 * The agent and variant to run with. Without an override the brief's are used.
 * With one, the brief's are inherited only between two opencode seats, and an
 * agy seat takes none.
 */
function effectiveSeatFields(
  override: AttemptSeatOverrideRecord | undefined,
  assignment: { readonly agent?: string; readonly variant?: string },
  tools: { readonly effective: RunnerKind; readonly brief: RunnerKind },
): { readonly agent: string | undefined; readonly variant: string | undefined } {
  if (override === undefined) {
    return { agent: assignment.agent, variant: assignment.variant };
  }
  if (tools.effective === 'agy') {
    return { agent: undefined, variant: undefined };
  }
  const inherited = tools.brief === 'opencode' ? assignment : {};
  return { agent: override.agent ?? inherited.agent, variant: override.variant ?? inherited.variant };
}

/** The longest expiry text accepted; the pattern's longest match is 35 characters. */
const SEAT_OVERRIDE_EXPIRY_MAX_LENGTH = 40;
const SEAT_OVERRIDE_EXPIRY_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A bounded, zoned ISO-8601 text that names a real calendar instant. */
function isValidSeatOverrideExpiry(value: string): boolean {
  return (
    value.length <= SEAT_OVERRIDE_EXPIRY_MAX_LENGTH
    && SEAT_OVERRIDE_EXPIRY_PATTERN.test(value)
    && isCalendarDateTime(value)
    && !Number.isNaN(Date.parse(value))
  );
}

/** The two start outcomes a failed dispatch records: refused or runner-unavailable. */
type FailedStartResult = Extract<
  StartRunnerSessionResult,
  { readonly outcome: 'refused' | 'runner-unavailable' }
>;

/** The stop reason a failed start records: the runner's own typed reason first. */
function stopReasonForFailedStart(startResult: FailedStartResult): StopReasonValue {
  if (startResult.outcome === 'runner-unavailable') {
    return startResult.reason === 'model-missing' ? 'model-missing' : 'runner-unavailable';
  }
  return startResult.reasonClass ?? classifyRunnerRefusal(startResult.reason);
}

export class DispatchAttemptUseCase implements DispatchAttemptPort {
  constructor(private readonly deps?: DispatchAttemptDependencies) {}

  async dispatchAttempt(request: DispatchAttemptRequest): Promise<DispatchAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: DispatchAttemptUseCase');
    }

    const rawReq = request as unknown as Record<string, unknown>;
    for (const field of [
      'model',
      'agent',
      'variant',
      'modelAssignment',
      'runnerPort',
      'remotePort',
      'runnerHost',
      'host',
    ]) {
      if (rawReq[field] !== undefined) {
        return {
          outcome: 'refused',
          reason: `'${field}' must not be specified; the seat is determined by the frozen brief manifest`,
        };
      }
    }

    // The override is read once, before the first await: only this new record is used from here on.
    const requestedOverride = readRequestedSeatOverride(request.seatOverride);
    if (!requestedOverride.ok) {
      return { outcome: 'refused', reason: requestedOverride.reason };
    }
    const seatOverride = requestedOverride.override;

    // D3: a dispatch must carry the digest the frozen brief package was
    // prepared with; without it nothing can prove the brief did not change
    // between preparation and dispatch (for example a fix attempt whose
    // record has no digest).
    if (typeof request.briefDigest !== 'string' || request.briefDigest.trim() === '') {
      return {
        outcome: 'refused',
        reason: "briefDigest is required: dispatch only a brief prepared by 'brief prepare'",
      };
    }

    if (typeof request.briefPackagePath !== 'string' || !request.briefPackagePath.endsWith('.md')) {
      return {
        outcome: 'refused',
        reason: `briefPackagePath must name the frozen prose (.md), got ${String(request.briefPackagePath)}`,
      };
    }

    // Request-validation entry check: every expected-artifact path must be a
    // contained worktree-relative path, refused here before any inspection.
    for (const artifact of request.expectedArtifacts ?? []) {
      const refusedReason = validateWorktreeRelativePath(artifact);
      if (refusedReason !== null) {
        return {
          outcome: 'refused',
          reason: `expectedArtifacts entry '${String(artifact)}' is refused: ${refusedReason}`,
        };
      }
    }

    const workOrder = await this.deps.workOrderRepo.findWorkOrderById(request.workOrderId);
    if (!workOrder) {
      return { outcome: 'refused', reason: `Work order not found: ${request.workOrderId}` };
    }
    if (workOrder.state === 'merged' || workOrder.state === 'stopped') {
      return {
        outcome: 'refused',
        reason: `Work order ${workOrder.id} is ${workOrder.state} and accepts no further dispatch`,
      };
    }

    // C1b: a fix attempt shares the lane's worktree with its prior attempt. It
    // dispatches only after the prior attempt is collected (manifest sealed) or
    // cancelled and nothing else on the work order can still touch the worktree.
    // Refused before any reservation read, workspace inspection, journal entry,
    // save or runner call.
    const recordedAttempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);
    // KF-16: a fix attempt shares the lane's worktree with its prior attempt,
    // so the worktree's HEAD is the prior attempt's sealed head commit, not
    // the lane's base commit. The inspection below compares against what the
    // worktree actually holds; `request.baseCommit` still names the lane's
    // base everywhere else (the brief manifest check, the record, the journal).
    let expectedCheckout = request.baseCommit;
    let dispatchedOnPriorHead = false;
    if (recordedAttempt?.kind === 'fix') {
      const fixHead = await this.fixDispatchHead(recordedAttempt, request);
      if ('refusal' in fixHead) {
        return { outcome: 'refused', reason: fixHead.refusal };
      }
      expectedCheckout = fixHead.expectedCheckout;
      dispatchedOnPriorHead = fixHead.dispatchedOnPriorHead;
    }

    const activeReservations = await this.deps.journal.listActiveReservations();
    const heldReservation = activeReservations.find(
      (reservation) => reservation.attemptId === request.attemptId && reservation.held,
    );
    if (!heldReservation) {
      return { outcome: 'refused', reason: 'No active capacity reservation for attempt' };
    }

    // AG-3: the reservation's seat tool names the runner; a legacy reservation (null) is opencode.
    const reservedTool = heldReservation.seatTool ?? 'opencode';
    const composedRunner = reservedTool === 'agy' ? this.deps.agyRunner : this.deps.runner;
    if (composedRunner === undefined) {
      return { outcome: 'refused', reason: 'runner-not-available' };
    }

    // H9a fix (review): a reservation recorded for another host must never
    // dispatch here. The runner's own host name comes from the installation
    // (v2); it is null for v1 or absent installations, so legacy and pre-H9a
    // records with a null hostName pass through untouched. This refuses
    // before any start call and before any journal write.
    // G1: when the reservation names a second lane-runner host, a wired
    // `runnerForHost` resolves that host's own runner and it dispatches;
    // never a fallback to the composed runner. The lookup is one O(1)
    // callback call, reached only when the reservation host differs from the
    // composed runner's, and every refusal below fires before any journal
    // write or `inspectWorktree` call.
    const runnerHostName = composedRunner.describeRunner?.()?.hostName ?? null;
    const reservationHostName = heldReservation.hostName ?? null;
    let runner = composedRunner;
    if (reservationHostName !== null && reservationHostName !== runnerHostName) {
      const mismatchReason = `Reservation host ${reservationHostName} is not the configured runner host ${runnerHostName}; several lane-runner hosts need H9b/H10`;
      if (
        // A legacy (v1) composed runner describes no host: it is never
        // routed through `runnerForHost`.
        runnerHostName === null ||
        // An agy seat never routes through `runnerForHost`.
        reservedTool === 'agy' ||
        // Without a resolver the single-host refusal stands unchanged.
        this.deps.runnerForHost === undefined
      ) {
        return { outcome: 'refused', reason: mismatchReason };
      }
      // The callback and the resolved runner's own description are read
      // together: either throwing is the refusal, never a partial dispatch.
      let resolvedRunner: ExecutionRunnerPort | null | undefined;
      let resolvedHostName: string | null = null;
      try {
        resolvedRunner = this.deps.runnerForHost(reservationHostName);
        resolvedHostName = resolvedRunner?.describeRunner?.()?.hostName ?? null;
      } catch {
        return { outcome: 'refused', reason: mismatchReason };
      }
      if (
        resolvedRunner === null ||
        resolvedRunner === undefined ||
        resolvedHostName !== reservationHostName
      ) {
        return { outcome: 'refused', reason: mismatchReason };
      }
      runner = resolvedRunner;
    }
    // The reservation's allocated worktree is the only one this attempt may
    // dispatch into (review of #125): a v2 reserve allocates the path under
    // its lock, and the busy-worktree check only ever saw that path. A null
    // path is a legacy or pre-H9a2 record and passes as before. The reason
    // names neither path.
    const reservedWorktreePath = heldReservation.worktreePath ?? null;
    if (reservedWorktreePath !== null && reservedWorktreePath !== request.worktreePath) {
      return {
        outcome: 'refused',
        reason: 'Worktree path does not match the path allocated by the capacity reservation',
      };
    }

    const runnerCapabilities = runner.describeCapabilities();
    // Requirements come from the frozen brief's lane profile only; the
    // request carries no requirements field.
    const requiredCapabilities = BRIEF_RUNNER_REQUIREMENTS;
    const capabilitiesMissing =
      runnerCapabilities.filesystemScope !== 'scoped-worktree' ||
      REQUIRED_BOOLEAN_CAPABILITIES.some(
        (capability) => requiredCapabilities[capability] && !runnerCapabilities[capability],
      );
    if (capabilitiesMissing) {
      return { outcome: 'refused', reason: 'Runner capabilities do not satisfy required isolation' };
    }

    const inspection = await this.deps.workspace.inspectWorktree({
      worktreePath: request.worktreePath,
      baseCommit: expectedCheckout,
      expectedArtifactPaths: request.expectedArtifacts ?? [],
      // H9b2: the inspection runs where the dispatching runner's host lives;
      // a legacy runner describes no host and keeps the configured executor.
      recordedHost: runner.describeRunner?.() ?? null,
    });
    // SN2: a head that is not the expected checkout may still be adopted
    // when it is a clean strict descendant of it and the lane diff check
    // proves the change set clean. Every other case keeps the existing
    // head-mismatch refusal, so prepare-dispatch never parks step-refused
    // for a legitimate descendant commit.
    let adoptedHead: string | null = null;
    if (!inspection.matchesBaseCommit) {
      const checkedOutCommit = inspection.checkedOutCommit;
      const recordedRunner = runner.describeRunner?.() ?? null;
      const adoptable =
        // A dirty worktree (even a handover) is never a clean adoption.
        inspection.uncommittedPaths.length === 0 &&
        inspection.untrackedPaths.length === 0 &&
        this.deps.workspace.isStrictDescendant !== undefined &&
        recordedRunner?.kind !== 'agy' &&
        isAdoptableCommitSha(expectedCheckout) &&
        isAdoptableCommitSha(checkedOutCommit) &&
        expectedCheckout !== checkedOutCommit;
      if (adoptable) {
        let verdict: IsStrictDescendantResult;
        try {
          verdict = await this.deps.workspace.isStrictDescendant!({
            worktreePath: request.worktreePath,
            ancestorCommit: expectedCheckout,
            descendantCommit: checkedOutCommit,
            recordedHost: recordedRunner,
          });
        } catch (error) {
          verdict = { outcome: 'unknown', reason: `isStrictDescendant threw: ${String(error)}` };
        }
        if (verdict.outcome === 'strict-descendant') {
          adoptedHead = checkedOutCommit;
        }
      }
      if (adoptedHead === null) {
        return {
          outcome: 'refused',
          reason: dispatchedOnPriorHead
            ? `Worktree ${request.worktreePath} does not match the prior attempt's head (checked out ${inspection.checkedOutCommit})`
            : `Worktree ${request.worktreePath} does not match the base commit (checked out ${inspection.checkedOutCommit})`,
        };
      }
    }
    // GB3a: a handed-over worktree is accepted as-is — the previous fix seat's
    // uncommitted or untracked work is intended, not a refusal. The head-match
    // check above and the residue check below stay unconditional.
    if (request.allowUncommittedHandover !== true) {
      if (inspection.uncommittedPaths.length > 0) {
        return {
          outcome: 'refused',
          reason: `Worktree ${request.worktreePath} has uncommitted changes: ${inspection.uncommittedPaths.join(', ')}`,
        };
      }
      if (inspection.untrackedPaths.length > 0) {
        return {
          outcome: 'refused',
          reason: `Worktree ${request.worktreePath} has untracked files: ${inspection.untrackedPaths.join(', ')}`,
        };
      }
    }
    const preparedBriefInWorktree =
      request.briefPackagePath === '.lane/brief.md' ||
      request.briefPackagePath === `${request.worktreePath.replace(/\/+$/, '')}/.lane/brief.md`;
    const activeBriefFiles = preparedBriefInWorktree
      ? new Set(['.lane/brief.md', '.lane/brief-manifest.json'])
      : new Set<string>();
    const unexpectedResidue = inspection.residueFromEarlierAttempts.filter(
      (entry) => !activeBriefFiles.has(entry),
    );
    if (unexpectedResidue.length > 0) {
      return {
        outcome: 'refused',
        reason: `Worktree ${request.worktreePath} contains residue from earlier attempts: ${unexpectedResidue.join(', ')}`,
      };
    }

    const runnerInfo = runner.describeRunner?.();
    if (!runnerInfo || (runnerInfo.kind !== 'agy' && runnerInfo.remotePort === null)) {
      return { outcome: 'refused', reason: 'No runner port can be described for dispatch' };
    }
    const runnerPort = runnerInfo.remotePort;
    const runnerHost = runnerInfo.host ?? null;

    let manifestRaw: string | null = null;
    let parsedManifest: Record<string, unknown> | null = null;
    const manifestCandidates = [
      request.briefPackagePath.replace(/\.md$/, '-manifest.json'),
      '.lane/brief-manifest.json',
    ];
    try {
      for (const candidate of manifestCandidates) {
        let raw: string | null = null;
        if (this.deps.artifactPort?.readBriefManifest) {
          raw = await this.deps.artifactPort.readBriefManifest(
            request.worktreePath,
            candidate,
            runner.describeRunner?.() ?? null,
          );
        } else if (this.deps.workspace.readWorktreeFile) {
          raw = await this.deps.workspace.readWorktreeFile(
            request.worktreePath,
            candidate,
          );
        }
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
              manifestRaw = raw;
              parsedManifest = parsed as Record<string, unknown>;
              break;
            }
          } catch {
            // Candidate was not JSON, try next candidate
          }
        }
      }
    } catch (error) {
      return {
        outcome: 'refused',
        reason: `Failed to read brief manifest: ${String(error)}`,
      };
    }

    if (!manifestRaw || !parsedManifest) {
      return {
        outcome: 'refused',
        reason: `Unable to read frozen brief manifest for attempt ${request.attemptId}`,
      };
    }

    // D3: recompute the frozen brief digest from the exact bytes the worktree
    // still holds — the prose at the brief package path plus the chosen
    // manifest — and refuse when it differs from the request's digest. This
    // runs before any attempt save, journal write, capacity change or runner
    // contact, so an edited brief never dispatches.
    let proseRaw: string | null = null;
    try {
      if (this.deps.artifactPort?.readBriefFile) {
        proseRaw = await this.deps.artifactPort.readBriefFile(
          request.worktreePath,
          request.briefPackagePath,
          runner.describeRunner?.() ?? null,
        );
      } else if (this.deps.workspace.readWorktreeFile) {
        proseRaw = await this.deps.workspace.readWorktreeFile(
          request.worktreePath,
          request.briefPackagePath,
        );
      }
    } catch (error) {
      return {
        outcome: 'refused',
        reason: `Failed to read the frozen brief: ${String(error)}`,
      };
    }
    if (proseRaw === null) {
      return {
        outcome: 'refused',
        reason: `Unable to read the frozen brief at ${request.briefPackagePath} to check its digest`,
      };
    }
    const computeDigest = this.deps.computeDigest ?? simpleDeterministicHexDigest;
    if (computeDigest(proseRaw + '\n' + manifestRaw) !== request.briefDigest) {
      return {
        outcome: 'refused',
        reason: `Frozen brief digest mismatch for attempt ${request.attemptId}: the brief or its manifest changed after it was prepared; run 'brief prepare' again`,
      };
    }

    // SN2: an adopted head dispatches only on a brief whose manifest proves
    // the change set's allowed paths, a lane diff check that reports the
    // expected-checkout..adopted-head change set clean, and a per-commit scan
    // of every commit in the range. All run before any journal write, save or
    // runner contact.
    if (adoptedHead !== null) {
      const adoptionRefusal = await this.verifyAdoption(
        request,
        runner,
        expectedCheckout,
        adoptedHead,
        parsedManifest,
        recordedAttempt,
      );
      if (adoptionRefusal !== null) {
        return adoptionRefusal;
      }
    }

    const manifestModelAssignment = parsedManifest.modelAssignment as
      | { readonly model?: string; readonly agent?: string; readonly variant?: string; readonly seatTool?: unknown }
      | undefined;

    if (!manifestModelAssignment || !manifestModelAssignment.model || manifestModelAssignment.model.trim() === '') {
      return {
        outcome: 'refused',
        reason: 'Frozen brief manifest contains no model assignment',
      };
    }

    // The one-way doors this attempt must clear come from the frozen brief
    // package the product prepared. An absent field means there are none; a
    // malformed one refuses dispatch rather than dispatching a lane whose
    // doors cannot be read later.
    const ownerDecisionReferences = readOwnerDecisionReferences(parsedManifest);
    if (ownerDecisionReferences === null) {
      return {
        outcome: 'refused',
        reason:
          "Frozen brief manifest 'ownerDecisionReferences' must be an array of non-empty strings when present",
      };
    }

    const manifestSeatPlan = readManifestSeatPlan(parsedManifest);
    if (manifestSeatPlan.kind === 'invalid') {
      return {
        outcome: 'refused',
        reason: "Frozen brief manifest 'seatPlan' is invalid: " + manifestSeatPlan.reason,
      };
    }

    const nowIso = request.nowIso ?? new Date().toISOString();

    // The reservation alone chooses the runner, so an override naming another tool is refused
    // before the selector is asked. A legacy reservation without a tool is opencode.
    if (seatOverride?.seatTool !== undefined && seatOverride.seatTool !== reservedTool) {
      return { outcome: 'refused', reason: 'Seat override tool does not match the reservation seat tool' };
    }
    // The override's tool, when it names one, replaces the brief's.
    const briefSeatTool = parseSeatTool(manifestModelAssignment.seatTool);
    const effectiveSeatTool = seatOverride?.seatTool ?? briefSeatTool ?? 'opencode';

    // O14c1: the seat's tool decides which runner kind runs the lane. The
    // frozen brief records the seat tool; a brief from before it did carries
    // an opencode seat. A selection without an implemented runner refuses
    // before the dispatch intent is recorded and before anything spawns.
    if (this.deps.runnerSelector) {
      // H8: the seat tool lives on the manifest's model assignment — the
      // shape PrepareBriefPackageUseCase writes. Only a model assignment
      // written before the field existed (legacy manifests) reads as the
      // opencode seat. A present but undeclared tool is a named refusal, not
      // a fallback.
      const rawSeatTool = manifestModelAssignment.seatTool;
      const manifestSeatTool = parseSeatTool(rawSeatTool);
      if (rawSeatTool !== undefined && manifestSeatTool === undefined) {
        return {
          outcome: 'refused',
          reason: `Frozen brief manifest model assignment declares an unknown seat tool: ${JSON.stringify(rawSeatTool)}`,
        };
      }
      // H9a2: a v2 installation never defaults the seat tool. A manifest
      // whose model assignment predates the field refuses with a named
      // reason; v1 and absent installations keep the legacy opencode seat.
      if (manifestSeatTool === undefined && request.installationSchemaVersion === 2) {
        return {
          outcome: 'refused',
          reason: 'Frozen brief manifest model assignment declares no seat tool; a v2 installation never defaults to opencode',
        };
      }
      const selection = this.deps.runnerSelector.selectRunner({ seatTool: effectiveSeatTool });
      if (!selection.ok) {
        return { outcome: 'refused', reason: selection.reason };
      }
    }

    // AG-3: the seat tool that will run must match the seat tool the held
    // reservation was taken for; a mismatch refuses before anything is
    // written, whether or not a selector is wired. Any reservation that names
    // a seat tool (agy or opencode) refuses a dispatch running another tool.
    if (
      heldReservation.seatTool !== null &&
      heldReservation.seatTool !== undefined &&
      effectiveSeatTool !== heldReservation.seatTool
    ) {
      return {
        outcome: 'refused',
        reason: 'Frozen brief seat tool does not match the reservation seat tool',
      };
    }
    const agyRefusal = agyOverrideRefusal(effectiveSeatTool, seatOverride);
    if (agyRefusal !== null) {
      return { outcome: 'refused', reason: agyRefusal };
    }

    const existingAttempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);

    // A claim-state attempt is live: dispatching it again would start a second
    // session in the same worktree. Refuse before any journal entry or save;
    // an `intent-recorded` prepared attempt still dispatches. A `cancelled`
    // record never dispatches again (§3.9.1, the record-only cancel).
    if (existingAttempt && existingAttempt.state === 'cancelled') {
      return {
        outcome: 'refused',
        reason: 'Attempt ' + existingAttempt.id + ' is cancelled and is never dispatched again; prepare a new attempt',
      };
    }
    if (
      existingAttempt &&
      (existingAttempt.state === 'dispatching' ||
        existingAttempt.state === 'running' ||
        existingAttempt.state === 'reconciling' ||
        existingAttempt.state === 'blocked')
    ) {
      return {
        outcome: 'refused',
        reason: `Attempt ${existingAttempt.id} is ${existingAttempt.state}; run 'attempt reconcile' (it resolves an attempt with no recorded session by inspecting its worktree) or 'attempt stop' before dispatching again`,
      };
    }

    const manifestReviewer = typeof parsedManifest.independentReviewer === 'string'
      ? parsedManifest.independentReviewer
      : (parsedManifest.reviewerSeat as string | undefined);
    const fallbackReviewer =
      typeof manifestReviewer === 'string' && manifestReviewer.trim().length > 0
        ? manifestReviewer.trim()
        : null;

    // Validate seat override if provided
    if (seatOverride) {
      if (!seatOverride.reason || seatOverride.reason.trim() === '') {
        return { outcome: 'refused', reason: 'Seat override requires an explicit reason' };
      }
      if (!seatOverride.setBy || seatOverride.setBy.trim() === '') {
        return { outcome: 'refused', reason: 'Seat override requires an explicit setBy operator' };
      }
      if (!seatOverride.expiresAtIso || seatOverride.expiresAtIso.trim() === '') {
        return { outcome: 'refused', reason: 'Seat override requires an explicit expiresAtIso timestamp' };
      }
      if (!isValidSeatOverrideExpiry(seatOverride.expiresAtIso)) {
        return {
          outcome: 'refused',
          reason: 'Seat override expiresAtIso must be a calendar-valid zoned ISO-8601 instant',
        };
      }
      const expiresMs = Date.parse(seatOverride.expiresAtIso);
      const nowMs = Date.parse(nowIso);
      if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
        return {
          outcome: 'refused',
          reason: `Seat override expired at ${seatOverride.expiresAtIso}`,
        };
      }
      const candidateReviewers = [
        existingAttempt?.reviewerSeat,
        request.reviewerSeat,
        fallbackReviewer,
      ].filter((seat): seat is string => typeof seat === 'string' && seat.trim().length > 0);

      for (const recordedReviewer of candidateReviewers) {
        if (
          isSameModelFamily(
            underlyingModelFamily(seatOverride.model),
            underlyingModelFamily(recordedReviewer),
          )
        ) {
          return {
            outcome: 'refused',
            reason: `Seat override model '${seatOverride.model}' shares underlying model family with recorded reviewer seat '${recordedReviewer}'`,
          };
        }
      }
    }

    // A stored override that this dispatch takes over is read again, which keeps its declared fields only.
    const carried = readStoredSeatOverride(seatOverride ?? existingAttempt?.seatOverride ?? null);
    if (!carried.ok) {
      return {
        outcome: 'refused',
        reason: 'The seat override stored with this attempt cannot be read; dispatch with a new seat override',
      };
    }
    // The reservation alone chooses the runner, so an override naming another tool is refused.
    if (carried.override?.seatTool !== undefined && carried.override.seatTool !== reservedTool) {
      return { outcome: 'refused', reason: 'Seat override tool does not match the reservation seat tool' };
    }

    const rawBindTool = manifestModelAssignment.seatTool;
    const seatBinding = this.bindSeat(
      existingAttempt,
      manifestSeatPlan,
      {
        model: manifestModelAssignment.model,
        tool: typeof rawBindTool === 'string' && rawBindTool.trim() !== '' ? rawBindTool.trim() : 'opencode',
        variant: manifestModelAssignment.variant,
        agent: manifestModelAssignment.agent,
      },
      seatOverride !== undefined,
    );
    if (!seatBinding.ok) {
      return { outcome: 'refused', reason: seatBinding.reason };
    }

    const effectiveModel = seatOverride?.model ?? manifestModelAssignment.model;
    const { agent: effectiveAgent, variant: effectiveVariant } = effectiveSeatFields(seatOverride, manifestModelAssignment, {
      effective: effectiveSeatTool,
      brief: briefSeatTool ?? 'opencode',
    });

    if (!effectiveModel || effectiveModel.trim() === '') {
      return { outcome: 'refused', reason: 'No model specified for dispatch' };
    }

    // Free-seat policy (plan F3): with the flag off, only a catalogue seat
    // that is not free may run. A refusal is durable (F7): it appends a
    // `refused` journal entry before returning, keeps the reservation and
    // saves no attempt.
    let seatPolicyFlag: boolean | undefined;
    if (this.deps.allowedSeats) {
      const rawCheckTool = manifestModelAssignment.seatTool;
      const checkTool =
        seatOverride?.seatTool ??
        (typeof rawCheckTool === 'string' && rawCheckTool.trim() !== '' ? rawCheckTool.trim() : 'opencode');
      let projectAllowsFreeSeats = false;
      try {
        projectAllowsFreeSeats =
          (await this.deps.profileRead?.readProjectProfile(workOrder.projectId))?.allowFreeSeats === true;
      } catch {
        projectAllowsFreeSeats = false;
      }
      const verdict = this.deps.allowedSeats.checkDispatchSeat({
        tool: checkTool,
        model: effectiveModel.trim(),
        variant: effectiveVariant ?? null,
        projectAllowsFreeSeats,
      });
      if (!verdict.allowed) {
        await appendJournalEntry(this.deps.journal, {
          attemptId: request.attemptId,
          workOrderId: request.workOrderId,
          action: 'dispatch',
          baseCommit: request.baseCommit,
          recordedAtIso: nowIso,
          status: 'refused',
          sessionId: null,
          detail: `Free-seat policy refused dispatch: tool ${checkTool}, model ${effectiveModel}, variant ${effectiveVariant ?? 'none'}, useFreeSeats false: ${verdict.reason}`,
        });
        return { outcome: 'refused', reason: verdict.reason };
      }
      seatPolicyFlag = verdict.useFreeSeats;
    }

    if (existingAttempt?.kind !== 'fix') {
      const overBudget = await this.refuseOverBudget(request, effectiveModel.trim(), nowIso);
      if (overBudget !== null) {
        return overBudget;
      }
    }

    // Durable intent first: the journal records the dispatch before the
    // runner subprocess is contacted.
    await appendJournalEntry(this.deps.journal, {
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      action: 'dispatch',
      baseCommit: request.baseCommit,
      recordedAtIso: nowIso,
      status: 'intent-recorded',
      sessionId: null,
      detail: 'Dispatch intent recorded before runner start',
    });

    // SN2: an adopted head is journalled by name, next to the intent entry.
    if (adoptedHead !== null) {
      await appendJournalEntry(this.deps.journal, {
        attemptId: request.attemptId,
        workOrderId: request.workOrderId,
        action: 'dispatch',
        baseCommit: request.baseCommit,
        recordedAtIso: nowIso,
        status: 'intent-recorded',
        sessionId: null,
        detail: `Clean strict-descendant head adopted: expected checkout ${expectedCheckout}, adopted head ${adoptedHead}`,
      });
    }

    if (seatOverride) {
      await appendJournalEntry(this.deps.journal, {
        attemptId: request.attemptId,
        workOrderId: request.workOrderId,
        action: 'dispatch',
        baseCommit: request.baseCommit,
        recordedAtIso: nowIso,
        status: 'intent-recorded',
        sessionId: null,
        detail: `Seat override recorded: ${seatOverride.model} (by ${seatOverride.setBy}, reason: ${seatOverride.reason}, expires: ${seatOverride.expiresAtIso})`,
      });
    }

    const initialRunner: AttemptRunnerRecord = {
      kind: runnerInfo.kind,
      remotePort: runnerPort,
      host: runnerHost,
      // The installation host name travels with the record so a host's running
      // work can be found later. Legacy mode records null, as do records
      // written before the field existed.
      hostName: runnerInfo.hostName ?? null,
      agent: effectiveAgent ?? null,
      model: effectiveModel,
      variant: effectiveVariant ?? null,
      ...(seatPolicyFlag !== undefined ? { useFreeSeats: seatPolicyFlag } : {}),
    };

    // SEC-5c: dispatch records the time limit it started the session with
    // (`dispatchedTimeLimitSeconds`). A stale value from an earlier dispatch
    // must not survive a re-dispatch, so the field is removed from the prior
    // record first; it is added back only when the new request carries a
    // positive safe integer.
    const {
      dispatchedTimeLimitSeconds: _staleDispatchedTimeLimitSeconds,
      adoptedHeadCommit: _staleAdoptedHeadCommit,
      agyRunUsage: _staleAgyRunUsage,
      agyGuardChecks: _staleAgyGuardChecks,
      ...previousAttemptBase
    } = existingAttempt ?? ({} as AttemptRecord);
    void _staleDispatchedTimeLimitSeconds;
    void _staleAdoptedHeadCommit;
    // The agy-run numbers and the guard checks belong to one start, so an
    // earlier start's never reach this one's record, whatever its outcome.
    void _staleAgyRunUsage;
    void _staleAgyGuardChecks;
    // SN2: the adopted head is recorded so collection treats it as the
    // expected head; a re-dispatch that adopts nothing leaves it absent.
    const adoptedHeadField = adoptedHead !== null ? { adoptedHeadCommit: adoptedHead } : {};
    const dispatchedTimeLimitField =
      Number.isSafeInteger(request.timeLimitSeconds) && request.timeLimitSeconds > 0
        ? { dispatchedTimeLimitSeconds: request.timeLimitSeconds }
        : {};

    const dispatchingAttempt: AttemptRecord = existingAttempt
      ? {
          ...previousAttemptBase,
          revision: nextAttemptRevision(existingAttempt),
          dispatchRevision: nextAttemptRevision(existingAttempt),
          worktreePath: request.worktreePath,
          baseCommit: request.baseCommit,
          state: 'dispatching',
          briefDigest: request.briefDigest,
          briefPackagePath: request.briefPackagePath,
          sessionId: null,
          runner: initialRunner,
          seatOverride: carried.override,
          reviewerSeat: request.reviewerSeat ?? existingAttempt.reviewerSeat ?? fallbackReviewer,
          ownerDecisionReferences,
          ...seatBinding.fields,
          ...dispatchedTimeLimitField,
          ...adoptedHeadField,
          updatedAtIso: nowIso,
        }
      : {
          id: request.attemptId,
          workOrderId: request.workOrderId,
          kind: 'initial',
          fixNumber: 0,
          priorAttemptId: null,
          worktreePath: request.worktreePath,
          baseCommit: request.baseCommit,
          state: 'dispatching',
          outcome: null,
          revision: 0,
          dispatchRevision: 0,
          briefDigest: request.briefDigest,
          briefPackagePath: request.briefPackagePath,
          sessionId: null,
          completionReceipt: null,
          artifacts: null,
          runner: initialRunner,
          seatOverride: carried.override,
          reviewerSeat: request.reviewerSeat ?? fallbackReviewer,
          ownerDecisionReferences,
          ...seatBinding.fields,
          ...dispatchedTimeLimitField,
          ...adoptedHeadField,
          createdAtIso: nowIso,
          updatedAtIso: nowIso,
        };
    const dispatchingConflict = await this.saveAttemptOrConflict(dispatchingAttempt, false);
    if (dispatchingConflict) {
      return dispatchingConflict;
    }

    let startResult: Awaited<ReturnType<ExecutionRunnerPort['startSession']>>;
    try {
      startResult = await runner.startSession({
        attemptId: request.attemptId,
        ...(dispatchingAttempt.dispatchRevision === undefined ? {} : { dispatchRevision: dispatchingAttempt.dispatchRevision }),
        worktreePath: request.worktreePath,
        briefPackagePath: request.briefPackagePath,
        baseCommit: request.baseCommit,
        stepLimit: request.stepLimit,
        timeLimitSeconds: request.timeLimitSeconds,
        requiredCapabilities,
        model: effectiveModel,
        agent: effectiveAgent,
        variant: effectiveVariant,
        seatOverride,
      });
    } catch (error) {
      // A thrown start has an unknown outcome: a session may exist.
      const reason = `Runner startSession threw: ${error instanceof Error ? error.message : String(error)}`;
      const thrownGuardChecks = startGuardChecks(runner, request.attemptId, reservationHostName);
      return this.enterReconcilingAfterUnknownStart(request, dispatchingAttempt, nowIso, reason, thrownGuardChecks);
    }
    const guardChecks = startGuardChecks(runner, request.attemptId, reservationHostName);

    if (startResult.outcome === 'started') {
      const runnerValue = startResult.runner
        ? { ...startResult.runner, ...(seatPolicyFlag !== undefined ? { useFreeSeats: seatPolicyFlag } : {}) }
        : dispatchingAttempt.runner ?? null;
      const runningAttempt = withStartUsage(
        {
          ...dispatchingAttempt,
          revision: nextAttemptRevision(dispatchingAttempt),
          state: 'running',
          sessionId: startResult.sessionId,
          runner: runnerValue,
          ...guardChecks,
          updatedAtIso: nowIso,
        },
        startResult.usage,
      );
      // The started session must never be lost: journal the completed start
      // BEFORE the running save so a conflict or crash still records the id.
      // If that journal write fails, the running save still proceeds, so the
      // attempt record carries the id.
      let completedEntry: ActionJournalEntryRecord | null = null;
      try {
        completedEntry = await appendJournalEntry(this.deps.journal, {
          attemptId: request.attemptId,
          workOrderId: request.workOrderId,
          action: 'dispatch',
          baseCommit: request.baseCommit,
          recordedAtIso: nowIso,
          status: 'completed',
          sessionId: startResult.sessionId,
          detail: `Session started: ${startResult.sessionId}`,
          ...guardChecks,
        });
      } catch {
        completedEntry = null;
      }
      const runningSave = await this.saveRunningOrConflict(
        runningAttempt,
        startResult.sessionId,
        runnerValue,
        nowIso,
        runner,
        dispatchingAttempt,
      );
      if (runningSave.kind === 'conflict') {
        return runningSave.result;
      }
      if (this.deps.observation && completedEntry !== null) {
        // A delivery gap is preserved and visible; it never fails the lane.
        await this.deps.observation.publishExecutionObservation({
          entry: completedEntry,
          projectId: workOrder.projectId,
        });
      }
      return { outcome: 'started', attempt: runningSave.stored, sessionId: startResult.sessionId };
    }

    if (startResult.outcome === 'unknown') {
      return this.enterReconcilingAfterUnknownStart(request, dispatchingAttempt, nowIso, startResult.reason, guardChecks);
    }

    if (startResult.outcome === 'blocked') {
      // Blocked keeps the reservation; reconcile or stop resolves the worktree.
      const blockedAttempt: AttemptRecord = {
        ...dispatchingAttempt,
        revision: nextAttemptRevision(dispatchingAttempt),
        state: 'blocked',
        sessionId: null,
        runner: startResult.runner ?? dispatchingAttempt.runner ?? null,
        ...guardChecks,
        updatedAtIso: nowIso,
      };
      // Record what ran at block time (brief-fix2 item 2a): session ids seen
      // running in the worktree are evidence only, never proof of ownership.
      // An unknown answer, a look that throws or a runner without
      // inspectWorktreeRun omits the field; the ids stay out of the entry's detail.
      const observedSessionIds = await this.observeSessionIds(runner, {
        attemptId: request.attemptId,
        worktreePath: request.worktreePath,
        runner: blockedAttempt.runner,
      });
      // Journal the ambiguous start first: the worktree may hold a live lane,
      // and the evidence must survive a conflicting save. Capacity is never
      // released.
      await appendJournalEntry(this.deps.journal, {
        attemptId: request.attemptId,
        workOrderId: request.workOrderId,
        action: 'dispatch',
        baseCommit: request.baseCommit,
        recordedAtIso: nowIso,
        status: 'ambiguous',
        sessionId: null,
        detail: `Blocked: ${startResult.reason}; reservation kept until 'attempt reconcile' or 'attempt stop' resolves the worktree`,
        ...(observedSessionIds !== undefined ? { observedSessionIds } : {}),
        ...guardChecks,
      });
      const blockedConflict = await this.saveAttemptOrConflict(blockedAttempt, true);
      if (blockedConflict) {
        return blockedConflict;
      }
      return { outcome: 'blocked', attempt: blockedAttempt, reason: startResult.reason };
    }

    const stopReason: StopReasonValue = stopReasonForFailedStart(startResult);
    const cancelledAttempt: AttemptRecord = {
      ...dispatchingAttempt,
      revision: nextAttemptRevision(dispatchingAttempt),
      state: 'cancelled',
      stopReason,
      ...guardChecks,
      updatedAtIso: nowIso,
    };
    const refusedSave = await this.saveRefusedCancelledOrSkip(cancelledAttempt, nowIso, dispatchingAttempt);
    if (refusedSave) {
      // Someone else moved the attempt on: no save happened, so the
      // reservation is never released and the fresh state is reported.
      return refusedSave;
    }
    await appendJournalEntry(this.deps.journal, {
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      action: 'dispatch',
      baseCommit: request.baseCommit,
      recordedAtIso: nowIso,
      status: 'refused',
      sessionId: null,
      detail: startResult.reason,
      stopReason,
      ...guardChecks,
    });
    await this.deps.journal.releaseCapacityReservation(request.attemptId, nowIso);
    return startResult.outcome === 'runner-unavailable'
      ? { outcome: 'runner-unavailable', reason: startResult.reason }
      : { outcome: 'refused', reason: startResult.reason };
  }

  /** The session ids seen running in the worktree; `undefined` when that cannot be told. */
  private async observeSessionIds(
    runner: ExecutionRunnerPort,
    ref: WorktreeRunRef,
  ): Promise<readonly string[] | undefined> {
    if (!runner.inspectWorktreeRun) {
      return undefined;
    }
    try {
      const observed = await runner.inspectWorktreeRun(ref);
      if (observed.state === 'running') {
        return [observed.sessionId];
      }
      return observed.state === 'idle' ? [] : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * An unknown start keeps the reservation and enters `reconciling`, but only
   * once the `uncertain` entry is written: reconciliation relies on that entry
   * to keep a session-less `reconciling` attempt. Without it the stored record
   * stays `dispatching`.
   */
  private async enterReconcilingAfterUnknownStart(
    request: DispatchAttemptRequest,
    dispatchingAttempt: AttemptRecord,
    nowIso: string,
    reason: string,
    guardChecks: Pick<AttemptRecord, 'agyGuardChecks'>,
  ): Promise<DispatchAttemptResult> {
    const reconcilingAttempt: AttemptRecord = {
      ...dispatchingAttempt,
      revision: nextAttemptRevision(dispatchingAttempt),
      state: 'reconciling',
      ...guardChecks,
      updatedAtIso: nowIso,
    };
    // Journal the uncertain start first: a session may exist on the runner,
    // and the evidence must survive a conflicting save. UN2: an unknown
    // start is `uncertain`, not `ambiguous` — the runner call was made and
    // its outcome is unknown, so the step is never retried blindly.
    // (UN2) An unknown start carries no session id, so `sessionId` stays
    // null; reconciliation adopts the id when the worktree is seen running.
    try {
      await appendJournalEntry(this.deps!.journal, {
        attemptId: request.attemptId,
        workOrderId: request.workOrderId,
        action: 'dispatch',
        baseCommit: request.baseCommit,
        recordedAtIso: nowIso,
        status: 'uncertain',
        sessionId: null,
        detail: reason,
        ...guardChecks,
      });
    } catch {
      return { outcome: 'unknown', attempt: dispatchingAttempt, reason };
    }
    const reconcilingConflict = await this.saveAttemptOrConflict(reconcilingAttempt, true);
    if (reconcilingConflict) {
      return reconcilingConflict;
    }
    return { outcome: 'unknown', attempt: reconcilingAttempt, reason };
  }

  /**
   * The provider budget refusal of a first pass, or null when it may run. A
   * check that throws or answers anything else is `budget-unknown`. A refusal
   * is durable and saves no attempt, as the free-seat refusal does.
   */
  private async refuseOverBudget(
    request: DispatchAttemptRequest,
    model: string,
    nowIso: string,
  ): Promise<DispatchAttemptResult | null> {
    const port = this.deps?.spendBudget;
    const journal = this.deps?.journal;
    if (port === undefined || journal === undefined) {
      return null;
    }
    // The port reads the month from a canonical instant; a caller may give another spelling.
    const instant = Date.parse(nowIso);
    let answer: unknown;
    try {
      answer = await port.checkProvider({
        provider: providerOfModel(model),
        nowIso: Number.isNaN(instant) ? nowIso : new Date(instant).toISOString(),
      });
    } catch {
      answer = undefined;
    }
    const verdict = readSpendBudgetVerdict(answer);
    if (verdict.allowed) {
      return null;
    }
    await appendJournalEntry(journal, {
      attemptId: request.attemptId,
      workOrderId: request.workOrderId,
      action: 'dispatch',
      baseCommit: request.baseCommit,
      recordedAtIso: nowIso,
      status: 'refused',
      sessionId: null,
      detail: `Provider spend budget refused dispatch: model ${model}: ${verdict.reason}`,
    });
    return { outcome: 'refused', reason: verdict.reason };
  }

  /** The checkout a fix attempt dispatches on, or the refusal that stops it before any runner call. */
  private async fixDispatchHead(
    recordedAttempt: AttemptRecord,
    request: DispatchAttemptRequest,
  ): Promise<
    | { readonly expectedCheckout: string; readonly dispatchedOnPriorHead: boolean }
    | { readonly refusal: string }
  > {
    const deps = this.deps!;
    const resumedHead = resumedFixHeadOf(recordedAttempt);
    if (recordedAttempt.priorAttemptId === null && resumedHead !== null) {
      const siblingRefusal = await checkResumedFixSiblings(deps.attemptRepo, recordedAttempt);
      if (siblingRefusal !== null) {
        return { refusal: siblingRefusal };
      }
      return { expectedCheckout: resumedHead, dispatchedOnPriorHead: true };
    }
    const priorCheck = await checkFixPriorSettled(
      deps.attemptRepo,
      {
        fixAttemptId: recordedAttempt.id,
        workOrderId: recordedAttempt.workOrderId,
        priorAttemptId: recordedAttempt.priorAttemptId,
        worktreePath: recordedAttempt.worktreePath,
      },
      { runRepo: deps.runRepo, runJournal: deps.runJournal },
    );
    if (priorCheck.refusal !== null) {
      return { refusal: priorCheck.refusal };
    }
    const prior = priorCheck.prior;
    // Stored records are not schema-validated on read: anything but a
    // non-empty string is no sealed head.
    const rawHead: unknown = prior?.artifacts?.headCommit ?? null;
    const priorHead = typeof rawHead === 'string' && rawHead.trim() !== '' ? rawHead.trim() : null;
    if (prior?.state === 'collected' && priorHead === null) {
      return { refusal: `Prior attempt ${prior.id} is collected but has no sealed head commit` };
    }
    const sealedPrior = prior?.state === 'collected' || prior?.state === 'cancelled';
    const head = priorHead === null ? resumedHead : priorHead;
    if (head !== null && (sealedPrior || priorHead === null)) {
      return { expectedCheckout: head, dispatchedOnPriorHead: true };
    }
    return { expectedCheckout: request.baseCommit, dispatchedOnPriorHead: false };
  }

  /**
   * S1: bind the attempt to its seat-plan entry. A fix attempt prepared with
   * a selection must dispatch exactly that seat (an operator seat override
   * is the one exception and is family-checked above). An initial attempt
   * with a manifest plan binds to the first-pass seat its assignment names.
   * No plan anywhere: no fields (D1).
   */
  private bindSeat(
    existingAttempt: AttemptRecord | null,
    manifestSeatPlan: ReturnType<typeof readManifestSeatPlan>,
    assignment: { readonly model: string; readonly tool: string; readonly variant?: string; readonly agent?: string },
    hasSeatOverride: boolean,
  ): SeatBinding {
    const selection = existingAttempt?.seatSelection ?? null;
    if (selection !== null) {
      if (
        !hasSeatOverride &&
        !seatMatchesAssignment(
          {
            model: selection.model,
            tool: selection.tool ?? undefined,
            variant: selection.variant ?? undefined,
            agent: selection.agent ?? undefined,
          },
          assignment,
        )
      ) {
        return {
          ok: false,
          reason:
            'Frozen brief model assignment ' + assignment.model + ' does not match seat ' +
            selection.seatId + ' (' + selection.model + ') selected for attempt ' + existingAttempt!.id,
        };
      }
      return { ok: true, fields: {} };
    }
    if (existingAttempt?.seatPlan) {
      return { ok: true, fields: {} };
    }
    if (manifestSeatPlan.kind !== 'plan') {
      return { ok: true, fields: {} };
    }
    const plan = manifestSeatPlan.plan;
    // A fix attempt with no recorded selection carries the frozen plan only: binding it as a first-pass
    // seat would mislead fix-seat rotation, which reads seatSelection.role and seatIndex (S1c).
    if (existingAttempt?.kind === 'fix') {
      return { ok: true, fields: { seatPlan: plan.toJSON() } };
    }
    const seatIndex = plan.getSeats('first-pass').findIndex((seat) => seatMatchesAssignment(seat, assignment));
    if (seatIndex === -1) {
      return { ok: false, reason: 'Frozen brief model assignment matches no first-pass seat of its seat plan' };
    }
    return {
      ok: true,
      fields: {
        seatPlan: plan.toJSON(),
        seatSelection: seatSelectionRecord('first-pass', seatIndex, plan.getSeats('first-pass')[seatIndex]),
      },
    };
  }

  /**
   * SN2: the adoption checks that need the frozen manifest: the allowed path
   * prefixes, the final-tree lane diff check and the per-commit range scan.
   * Returns a refusal, or null when the adopted head may dispatch. Findings
   * carry path, line and rule only; a matched value is never echoed.
   */
  private async verifyAdoption(
    request: DispatchAttemptRequest,
    runner: ExecutionRunnerPort,
    expectedCheckout: string,
    adoptedHead: string,
    parsedManifest: Record<string, unknown>,
    recordedAttempt: AttemptRecord | null,
  ): Promise<DispatchAttemptResult | null> {
    const densePrefixes = readBoundedDenseArray(parsedManifest['allowedPathPrefixes'], ADOPTION_PREFIX_CAP);
    if (
      densePrefixes === null ||
      densePrefixes.length === 0 ||
      !densePrefixes.array.every((entry) => isNonEmptyString(entry))
    ) {
      return {
        outcome: 'refused',
        reason:
          "Frozen brief manifest 'allowedPathPrefixes' must be a non-empty bounded array of non-empty strings when a strict-descendant head is adopted",
      };
    }
    // `parsedManifest` is fresh JSON.parse output of the manifest file text: plain data, never a getter or Proxy.
    const ownedPathsField = parsedManifest['ownedPaths'];
    const ownedPaths = ownedPathsField === undefined ? undefined : readAdoptionPathList(ownedPathsField, true);
    if (ownedPaths === null) {
      return {
        outcome: 'refused',
        reason:
          "Frozen brief manifest 'ownedPaths' must be a non-empty bounded array of non-empty strings when a strict-descendant head is adopted",
      };
    }
    const expectedArtifactsField = parsedManifest['expectedArtifacts'];
    const expectedArtifacts =
      expectedArtifactsField === undefined ? undefined : readAdoptionPathList(expectedArtifactsField, false);
    if (expectedArtifacts === null) {
      return {
        outcome: 'refused',
        reason:
          "Frozen brief manifest 'expectedArtifacts' must be a bounded array of non-empty strings when a strict-descendant head is adopted",
      };
    }
    const recorded = snapshotRunnerDescription(runner);
    if (recorded === INVALID_RUNNER_DESCRIPTION) {
      return { outcome: 'refused', reason: `The runner description for attempt ${request.attemptId} is not plain data; the strict-descendant head was not adopted` };
    }
    const deps = this.deps!;
    const resolvedCheck = deps.laneDiffCheckFor?.(recorded) ?? deps.laneDiffCheck ?? null;
    if (resolvedCheck === null) {
      return {
        outcome: 'refused',
        reason: `No lane diff check is wired for attempt ${request.attemptId}; a clean strict-descendant head cannot be adopted`,
      };
    }
    const diffCheck: LaneDiffCheckPort = resolvedCheck;
    const notAdopted = `The lane diff check could not run for attempt ${request.attemptId}; the strict-descendant head was not adopted`;
    const scanRequest = {
      worktreePath: request.worktreePath,
      ...(recordedAttempt === null ? {} : { laneFolder: laneFolderFormOf(recordedAttempt) }),
      baseCommit: expectedCheckout,
      allowedPathPrefixes: densePrefixes.array as readonly string[],
      ...(ownedPaths !== undefined ? { ownedPaths } : {}),
      ...(expectedArtifacts !== undefined ? { expectedArtifacts } : {}),
      ...(deps.policyProtectedPaths !== undefined ? { policyProtectedPaths: deps.policyProtectedPaths } : {}),
    };
    const finalTree = await this.runAdoptionScan(() => diffCheck.checkLaneDiff(scanRequest), notAdopted);
    if (finalTree !== null) {
      return finalTree;
    }
    if (diffCheck.checkLaneDiffCommitRange === undefined) {
      return { outcome: 'refused', reason: `${notAdopted}: the lane diff check cannot scan the commit range` };
    }
    const rangeCheck = diffCheck.checkLaneDiffCommitRange.bind(diffCheck);
    return this.runAdoptionScan(() => rangeCheck({ ...scanRequest, headCommit: adoptedHead }), notAdopted);
  }

  /** Run one scan; any verdict but `clean`, or a throw, is a refusal. */
  private async runAdoptionScan(
    scan: () => Promise<LaneDiffCommitRangeResult>,
    notAdopted: string,
  ): Promise<DispatchAttemptResult | null> {
    let verdict: LaneDiffCommitRangeResult;
    try {
      verdict = await scan();
    } catch {
      return { outcome: 'refused', reason: notAdopted };
    }
    if (verdict.outcome === 'clean') {
      return null;
    }
    if (verdict.outcome === 'findings') {
      return {
        outcome: 'refused',
        reason: `The lane diff check reported ${verdict.findings.length} finding(s) against the adopted head; the strict-descendant head was not adopted`,
      };
    }
    if (verdict.outcome === 'range-too-large') {
      return {
        outcome: 'refused',
        reason: `The adopted range exceeds the ${verdict.limit} budget; the strict-descendant head was not adopted`,
      };
    }
    return { outcome: 'refused', reason: notAdopted };
  }

  /**
   * Save one attempt record, catching `AttemptRevisionConflictError`. A
   * conflict re-reads once and returns a refused or unknown result naming the
   * conflicting state instead of redoing any work: dispatch must never start a
   * second session.
   */
  private async saveAttemptOrConflict(
    record: AttemptRecord,
    unknownOnConflict: boolean,
  ): Promise<DispatchAttemptResult | null> {
    try {
      await this.deps!.attemptRepo.saveAttempt(record);
      return null;
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        throw error;
      }
      const fresh = await this.deps!.attemptRepo.findAttemptById(record.id);
      const state = fresh?.state ?? 'unknown';
      if (unknownOnConflict) {
        return {
          outcome: 'unknown',
          attempt: fresh ?? record,
          reason: `Attempt ${record.id} changed to ${state} while dispatching`,
        };
      }
      return {
        outcome: 'refused',
        reason: `Attempt ${record.id} changed to ${state} while dispatching`,
      };
    }
  }

  /**
   * Save the `running` transition after `startSession` succeeded. A conflict
   * never re-runs the start: the fresh record is re-read once. The `running`
   * transition is rebuilt only when the fresh record is still `dispatching`,
   * or `reconciling` with no session; a vanished record rebuilds from the
   * pre-conflict record. Anything else is someone else's move: the state is
   * never overwritten — with a null session id the session is recorded on
   * the fresh record so reconcile can find it, and with another session's id
   * present nothing is saved. Either foreign-state case returns an `unknown`
   * result naming the session id, with a journal entry carrying it so the
   * session is never lost; a non-authoritative `ended` is never written
   * back to `running`. A second conflict is never allowed to leave a live,
   * unrecorded session: the started session is stopped once, the stop
   * outcome and the id are journalled as `ambiguous`, and an `unknown`
   * result naming the reason is returned instead of rethrowing.
   */
  private async saveRunningOrConflict(
    runningAttempt: AttemptRecord,
    sessionId: string,
    runnerValue: AttemptRecord['runner'],
    nowIso: string,
    runner: ExecutionRunnerPort,
    dispatchingAttempt: AttemptRecord,
  ): Promise<RunningSaveOutcome> {
    const deps = this.deps!;
    // A stop that throws is an unknown stop: what follows it still runs.
    const stopStarted = async (): Promise<string> => {
      try {
        const stopResult = await runner.stopSession({
          attemptId: runningAttempt.id,
          sessionId,
          gracePeriodSeconds: 10,
          worktreePath: runningAttempt.worktreePath,
          runner: runnerValue,
        });
        return stopResult.outcome;
      } catch {
        return 'unknown';
      }
    };
    // Stop the started session, which is on no record, and journal why. An
    // `undefined` winner is a record that could not be read.
    const stopUnrecorded = async (
      winner: AttemptRecord | null | undefined,
      describe: (stopOutcome: string) => string,
    ): Promise<string> => {
      const stopOutcome = await stopStarted();
      // The worktree's process tree is killed only when the winning record
      // holds no other live session: a foreign session there is not ours.
      if (winner === null || winner?.sessionId === null) {
        try {
          await terminateAttemptProcessTree(
            deps.processTreeTermination,
            deps.journal,
            runningAttempt,
            'dispatch',
            10,
            nowIso,
          );
        } catch {
          // The session is already stopped; a journal failure never escapes.
        }
      }
      const reason = describe(stopOutcome);
      // UN2: the session ran before it was stopped, so what it did is unknown:
      // the post-start conflict entry is `uncertain`, never retried blindly.
      try {
        await appendJournalEntry(deps.journal, {
          attemptId: runningAttempt.id,
          workOrderId: runningAttempt.workOrderId,
          action: 'dispatch',
          baseCommit: runningAttempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'uncertain',
          sessionId,
          detail: reason,
        });
      } catch {
        // The stop already happened; its journal failure never escapes.
      }
      return reason;
    };
    // The stored record, or `undefined` when the store cannot be read.
    const readStored = async (): Promise<AttemptRecord | null | undefined> => {
      try {
        return await deps.attemptRepo.findAttemptById(runningAttempt.id);
      } catch {
        return undefined;
      }
    };
    const stopAfterSecondConflict = async (
      winner: AttemptRecord | null | undefined,
    ): Promise<RunningSaveOutcome> => {
      const reason = await stopUnrecorded(
        winner,
        (outcome) => `second revision conflict; started session ${sessionId} stopped (${outcome})`,
      );
      const freshAgain = await readStored();
      return { kind: 'conflict', result: { outcome: 'unknown', attempt: freshAgain ?? dispatchingAttempt, reason } };
    };
    const alreadyRecorded = async (record: AttemptRecord): Promise<RunningSaveOutcome> => {
      const added = await this.saveUsageOnRecordedSession(
        record,
        sessionId,
        runningAttempt.agyRunUsage,
        nowIso,
        dispatchingAttempt,
      );
      // The record may have moved off this session while the numbers were added.
      return added.kind === 'moved' ? stopAfterSecondConflict(added.record) : added;
    };
    const stopUnrecordedSession = async (): Promise<RunningSaveOutcome> => {
      const stored = await readStored();
      if (stored && stored.sessionId === sessionId) {
        return alreadyRecorded(stored);
      }
      const reason = await stopUnrecorded(
        stored,
        (outcome) => `the started session could not be recorded; session ${sessionId} stopped (${outcome})`,
      );
      const freshAgain = await readStored();
      return {
        kind: 'conflict',
        result: { outcome: 'unknown', attempt: freshAgain ?? dispatchingAttempt, reason },
      };
    };
    const handleSecondConflict = async (): Promise<RunningSaveOutcome> => {
      // A second revision conflict while a started session is live must not
      // leave it running and unrecorded: stop it once and journal the id,
      // unless the winning write already recorded this very session.
      const winner = await readStored();
      if (winner && winner.sessionId === sessionId) {
        return alreadyRecorded(winner);
      }
      return stopAfterSecondConflict(winner);
    };
    const saveRebuiltOrHandleConflict = async (rebuilt: AttemptRecord): Promise<RunningSaveOutcome> => {
      try {
        await deps.attemptRepo.saveAttempt(rebuilt);
        return { kind: 'saved', stored: rebuilt };
      } catch (error) {
        if (!(error instanceof AttemptRevisionConflictError)) {
          return stopUnrecordedSession();
        }
        return handleSecondConflict();
      }
    };
    const savePreservedOrHandleConflict = async (
      preserved: AttemptRecord,
      reason: string,
    ): Promise<RunningSaveOutcome> => {
      try {
        await deps.attemptRepo.saveAttempt(preserved);
        // The session is recorded on someone else's state, so the dispatch
        // is reported as unknown (reconcile decides), never as started.
        return { kind: 'conflict', result: { outcome: 'unknown', attempt: preserved, reason } };
      } catch (error) {
        if (!(error instanceof AttemptRevisionConflictError)) {
          return stopUnrecordedSession();
        }
        return handleSecondConflict();
      }
    };
    try {
      await deps.attemptRepo.saveAttempt(runningAttempt);
      return { kind: 'saved', stored: runningAttempt };
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        return stopUnrecordedSession();
      }
      const fresh = await readStored();
      if (fresh === undefined) {
        return stopUnrecordedSession();
      }
      if (
        fresh === null ||
        canOverwriteAfterConflict(fresh, ['dispatching'], runningAttempt) ||
        (fresh.state === 'reconciling' && fresh.sessionId === null)
      ) {
        const base = fresh ?? runningAttempt;
        const rebuilt = withStartUsage(
          withDispatchOwnedFields(
            {
              ...dropDispatchOwnedFields(base),
              revision: nextAttemptRevision(base),
              state: 'running',
              sessionId,
              runner: runnerValue,
              updatedAtIso: nowIso,
            },
            runningAttempt,
          ),
          runningAttempt.agyRunUsage,
        );
        return saveRebuiltOrHandleConflict(rebuilt);
      }
      if (fresh.sessionId === sessionId) {
        return alreadyRecorded(fresh);
      }
      const freshIsTerminal =
        fresh.state === 'cancelled' || fresh.state === 'collected' || fresh.state === 'ended';
      if (freshIsTerminal || fresh.sessionId !== null) {
        // Someone else ended the attempt or recorded another session while
        // this call started one. The new session is never attached to that
        // record (reconcile would demote a terminal state or release capacity
        // twice); it is stopped instead, once, and the outcome journalled.
        const reason = await stopUnrecorded(
          fresh,
          (outcome) =>
            `Attempt ${runningAttempt.id} is in state ${fresh.state}` +
            (fresh.sessionId !== null ? ` with session ${fresh.sessionId}` : '') +
            `; started session ${sessionId} was not recorded and its stop was ${outcome}`,
        );
        return { kind: 'conflict', result: { outcome: 'unknown', attempt: fresh, reason } };
      }
      {
        // A non-terminal record without a session: the state stays whatever
        // someone else set it to; only the session is recorded so reconcile
        // can find it. SEC-5c-2: the same `dispatchedTimeLimitSeconds` the
        // `dispatching` save applied is re-applied here — a stale value from
        // `fresh` is dropped, and the new one is added only when it is a
        // positive safe integer — so the recorded session and the recorded
        // limit cannot disagree on this save.
        const preserved = withStartUsage(
          withDispatchOwnedFields(
            {
              ...dropDispatchOwnedFields(fresh),
              sessionId,
              runner: runnerValue,
              revision: nextAttemptRevision(fresh),
              updatedAtIso: nowIso,
            },
            runningAttempt,
          ),
          runningAttempt.agyRunUsage,
        );
        const reason = `Attempt ${runningAttempt.id} is in state ${fresh.state} while dispatching; session ${sessionId} recorded on it`;
        try {
          await appendJournalEntry(deps.journal, {
            attemptId: runningAttempt.id,
            workOrderId: runningAttempt.workOrderId,
            action: 'dispatch',
            baseCommit: runningAttempt.baseCommit,
            recordedAtIso: nowIso,
            status: 'ambiguous',
            sessionId,
            detail: reason,
          });
        } catch {
          // The preserved save still records the session when the journal fails.
        }
        return savePreservedOrHandleConflict(preserved, reason);
      }
    }
  }

  /**
   * The outcome for a record that already carries the session this dispatch
   * started: there is nothing to stop. A non-terminal record is the started
   * attempt and gets this start's agy-run numbers, when there are any; a
   * terminal one is reported as unknown, never as started, and is not written.
   * The numbers never cost the start: a conflict while adding them is retried
   * once on the fresh record, a second one leaves that record as it is, and any
   * other store error answers with the record as it is stored. A record that
   * cannot be read after a conflict is stale — the store moved on — so the
   * answer carries the pre-start record instead of the stale one, and it is
   * reported as unknown.
   * `moved` means a conflict showed that the record no longer holds this
   * session, so the caller must not report it as started.
   */
  private async saveUsageOnRecordedSession(
    record: AttemptRecord,
    sessionId: string,
    usage: AttemptRecord['agyRunUsage'],
    nowIso: string,
    dispatchingAttempt: AttemptRecord,
    retryOnConflict = true,
  ): Promise<RunningSaveOutcome | MovedRecord> {
    if (record.state === 'cancelled' || record.state === 'collected' || record.state === 'ended') {
      return {
        kind: 'conflict',
        result: {
          outcome: 'unknown',
          attempt: record,
          reason: `Attempt ${record.id} is in state ${record.state} with session ${sessionId} already recorded`,
        },
      };
    }
    if (!usage) {
      return { kind: 'saved', stored: record };
    }
    const measured = withStartUsage(
      { ...record, revision: nextAttemptRevision(record), updatedAtIso: nowIso },
      usage,
    );
    try {
      await this.deps!.attemptRepo.saveAttempt(measured);
      return { kind: 'saved', stored: measured };
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        // The session is recorded already: only the numbers are lost.
        return { kind: 'saved', stored: record };
      }
      let latest: AttemptRecord | null;
      try {
        latest = await this.deps!.attemptRepo.findAttemptById(record.id);
      } catch {
        return {
          kind: 'conflict',
          result: {
            outcome: 'unknown',
            attempt: dispatchingAttempt,
            reason: `Attempt ${record.id} could not be read after a conflict; session ${sessionId} was not stopped`,
          },
        };
      }
      if (latest?.sessionId !== sessionId) {
        return { kind: 'moved', record: latest };
      }
      const usageToRetry = retryOnConflict ? usage : undefined;
      return this.saveUsageOnRecordedSession(latest, sessionId, usageToRetry, nowIso, dispatchingAttempt, false);
    }
  }

  /**
   * Save the `cancelled` transition after a refused start. On a conflict the
   * fresh record is re-read once: `cancelled` is rebuilt and the caller may
   * release capacity only when the fresh record is still `dispatching` with
   * no session (a vanished record rebuilds from the pre-conflict record).
   * A `dispatching` fresh record is overwritten only when it is the same
   * dispatch — same `dispatchRevision` as the `base` dispatching record; a
   * foreign re-dispatch is never overwritten. Anything else is someone
   * else's move: no save, no capacity release, and a refused result naming
   * the fresh state, with a journal entry recording that the refused start
   * found the attempt in that state. A second conflict propagates.
   */
  private async saveRefusedCancelledOrSkip(
    cancelledAttempt: AttemptRecord,
    nowIso: string,
    base: AttemptRecord,
  ): Promise<DispatchAttemptResult | null> {
    const deps = this.deps!;
    const build = (base: AttemptRecord): AttemptRecord => ({
      ...base,
      revision: nextAttemptRevision(base),
      state: 'cancelled',
      stopReason: cancelledAttempt.stopReason,
      ...(cancelledAttempt.agyGuardChecks === undefined
        ? {}
        : { agyGuardChecks: cancelledAttempt.agyGuardChecks }),
      updatedAtIso: nowIso,
    });
    try {
      await deps.attemptRepo.saveAttempt(cancelledAttempt);
      return null;
    } catch (error) {
      if (!(error instanceof AttemptRevisionConflictError)) {
        throw error;
      }
      const fresh = await deps.attemptRepo.findAttemptById(cancelledAttempt.id);
      if (
        fresh === null ||
        (canOverwriteAfterConflict(fresh, ['dispatching'], base) && fresh.sessionId === null)
      ) {
        await deps.attemptRepo.saveAttempt(build(fresh ?? cancelledAttempt));
        return null;
      }
      const reason =
        fresh.state === 'dispatching'
          ? `Attempt ${cancelledAttempt.id} was re-dispatched concurrently while refusing dispatch; capacity not released`
          : `Attempt ${cancelledAttempt.id} changed to ${fresh.state} while refusing dispatch; capacity not released`;
      await appendJournalEntry(deps.journal, {
        attemptId: cancelledAttempt.id,
        workOrderId: cancelledAttempt.workOrderId,
        action: 'dispatch',
        baseCommit: cancelledAttempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'refused',
        sessionId: null,
        detail:
          fresh.state === 'dispatching'
            ? `Refused dispatch start found attempt ${cancelledAttempt.id} re-dispatched concurrently`
            : `Refused dispatch start found attempt ${cancelledAttempt.id} in state ${fresh.state}`,
      });
      return { outcome: 'refused', reason };
    }
  }

  async execute(input?: unknown): Promise<DispatchAttemptResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: DispatchAttemptUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a refusal.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: DispatchAttemptUseCase');
    }
    return this.dispatchAttempt(input as DispatchAttemptRequest);
  }
}
