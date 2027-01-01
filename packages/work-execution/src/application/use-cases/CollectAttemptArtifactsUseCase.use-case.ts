// Implemented for migration step 2 — collect only after authoritative completion.
/**
 * CollectAttemptArtifactsUseCase: after a matching runner completion, inspect
 * the commit delta and collect identity-bound artifacts, recording missing
 * notes explicitly. Only an ended (or already collected) attempt with a
 * matching completion receipt may be collected. No-commit is recorded as a
 * fact, never as success; a first pass whose commits change nothing is one.
 */

import type { ActionJournalEntryRecord, AttemptRecord, CollectedAttemptArtifacts } from '../../domain/execution-records.js';
import { isStoppedWithReceipt } from '../../domain/stopped-attempt.js';
import { validateWorktreeRelativePath } from '../../domain/worktree-path.js';
import type { AttemptOutcomeValue } from '../../domain/value-objects/AttemptOutcome.vo.js';
import type { StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';
import type {
  CollectAttemptArtifactsPort,
  CollectAttemptArtifactsRequest,
  CollectAttemptArtifactsResult,
  CollectStoppedAttemptArtifactsRequest,
} from '../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import {
  AttemptRevisionConflictError,
  nextAttemptRevision,
  type AttemptRepositoryPort,
} from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { BriefKnowledgePort } from '../ports/out/BriefKnowledgePort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { RunnerForAttemptPort } from '../ports/out/RunnerForAttemptPort.out-port.js';
import type { ProcessTreeTerminationPort } from '../ports/out/ProcessTreeTerminationPort.out-port.js';
import type { ReadUsageResult, UsagePort } from '../ports/out/UsagePort.out-port.js';
import type { LaneUsageLogPort } from '../ports/out/LaneUsageLogPort.out-port.js';
import type { SpendLedgerPort } from '../ports/out/SpendLedgerPort.out-port.js';
import type { IsProxy } from '@fleet/shared';
import {
  appendAttemptUsageRowsBestEffort,
  attemptUsageToSave,
  ownSessionRead,
  readAttemptUsageBestEffort,
  recordAttemptUsageBestEffort,
  usageSessionGap,
} from './record-attempt-usage.js';
import { terminateAttemptProcessTree } from './StopAttemptUseCase.use-case.js';

export interface CollectAttemptArtifactsDependencies {
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: ExecutionJournalPort;
  readonly artifactPort: AttemptArtifactPort;
  readonly briefKnowledge?: BriefKnowledgePort;
  /**
   * Optional (H9b1). When given, an attempt whose recorded host changed or
   * was removed is refused, naming the recorded host. Without it the
   * behaviour is unchanged.
   */
  readonly runnerForAttempt?: RunnerForAttemptPort;
  /**
   * Optional (S3). When given, the attempt's opencode session usage is read
   * and stored on the collected record, and a session that ended on a
   * provider's rate limit is recorded as refused. A usage failure never
   * fails the collection.
   */
  readonly usage?: UsagePort;
  /**
   * Optional (PK-1b). When wired, a collected attempt's worktree process
   * tree is terminated and the count is journalled before the collect entry.
   * Without it the behaviour is unchanged.
   */
  readonly processTreeTermination?: ProcessTreeTerminationPort;
  /**
   * Optional (OG14). When wired with an `append`, one lane usage log row is
   * written after the collected attempt is saved. A failing or throwing
   * usage log never changes the collection outcome.
   */
  readonly usageLog?: Partial<Pick<LaneUsageLogPort, 'append'>>;
  /**
   * Optional (CL2). When wired with an `append`, one spend ledger row is
   * written after the collected attempt is saved. A failing or throwing
   * spend ledger never changes the collection outcome, but it is never
   * dropped silently: the collect journal entry names the gap.
   */
  readonly spendLedger?: Partial<Pick<SpendLedgerPort, 'append'>>;
  /**
   * The trusted Proxy detector (`types.isProxy`, bound in infrastructure).
   * Required for the spend ledger row: when it is absent the row is not
   * built (fail closed), so a Proxy attempt record can never be read.
   */
  readonly isProxy?: IsProxy;
}

type JournalEntryDraft = Omit<ActionJournalEntryRecord, 'id'>;

/** Append one journal entry with an identity derived from the attempt's history. */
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

export class CollectAttemptArtifactsUseCase implements CollectAttemptArtifactsPort {
  constructor(private readonly deps?: CollectAttemptArtifactsDependencies) {}

  /**
   * Record the usage of an ended attempt that is not collected, and journal a
   * recording gap. Never throws: the refusal it accompanies stands as it is.
   */
  async recordEndedAttemptUsage(attemptId: string): Promise<void> {
    const deps = this.deps;
    if (!deps) {
      return;
    }
    try {
      const attempt = await deps.attemptRepo.findAttemptById(attemptId);
      if (attempt?.state !== 'ended') {
        return;
      }
      const nowIso = new Date().toISOString();
      const { gap } = await recordAttemptUsageBestEffort({
        attempt,
        nowIso,
        attemptRepo: deps.attemptRepo,
        deps,
      });
      if (gap !== undefined) {
        await appendJournalEntry(deps.journal, {
          attemptId: attempt.id,
          workOrderId: attempt.workOrderId,
          action: 'collect',
          baseCommit: attempt.baseCommit,
          recordedAtIso: nowIso,
          status: 'refused',
          sessionId: attempt.sessionId,
          detail: gap,
        });
      }
    } catch {
      // A throwing store or journal never replaces the original refusal.
    }
  }

  /** Collect the attempt; whatever refuses it, an ended attempt's usage is still recorded. */
  async collectAttemptArtifacts(request: CollectAttemptArtifactsRequest): Promise<CollectAttemptArtifactsResult> {
    const result = await this.collectOrRefuse(request);
    if (result.outcome === 'refused') {
      await this.recordEndedAttemptUsage(request.attemptId);
    }
    return result;
  }

  /** Collect a stopped attempt's own commit; its usage was already recorded by the stop. */
  async collectStoppedAttemptArtifacts(
    request: CollectStoppedAttemptArtifactsRequest,
  ): Promise<CollectAttemptArtifactsResult> {
    return this.collectOrRefuse(request, request.expectedHeadCommit);
  }

  /** `stoppedHead` is set only for a stopped attempt: the one commit its collection may record. */
  private async collectOrRefuse(
    request: CollectAttemptArtifactsRequest,
    stoppedHead?: string,
  ): Promise<CollectAttemptArtifactsResult> {
    if (!this.deps) {
      throw new Error('Not implemented: CollectAttemptArtifactsUseCase');
    }

    // Request-validation entry check: every expected-artifact path must be a
    // contained worktree-relative path, refused here before any collection.
    for (const artifact of request.expectedArtifacts ?? []) {
      const refusedReason = validateWorktreeRelativePath(artifact);
      if (refusedReason !== null) {
        return {
          outcome: 'refused',
          reason: `expectedArtifacts entry '${String(artifact)}' is refused: ${refusedReason}`,
        };
      }
    }

    const attempt = await this.deps.attemptRepo.findAttemptById(request.attemptId);
    if (!attempt) {
      return { outcome: 'refused', reason: 'Attempt not found' };
    }

    const receiptMatchesSession =
      !attempt.sessionId || request.completionReceipt.sessionId === attempt.sessionId;
    const hasEnded =
      stoppedHead === undefined
        ? attempt.state === 'ended' || attempt.state === 'collected'
        : isStoppedWithReceipt(attempt);
    if (!hasEnded || request.completionReceipt.attemptId !== attempt.id || !receiptMatchesSession) {
      return { outcome: 'refused', reason: 'Attempt has not ended with a matching completion receipt' };
    }

    if (request.worktreePath !== undefined && request.worktreePath !== attempt.worktreePath) {
      return { outcome: 'refused', reason: 'worktreePath differs from recorded attempt' };
    }
    if (request.baseCommit !== undefined && request.baseCommit !== attempt.baseCommit) {
      return { outcome: 'refused', reason: 'baseCommit differs from recorded attempt' };
    }

    if (this.deps.runnerForAttempt) {
      // The recorded host is the truth: a recorded host that changed or was
      // removed refuses, naming the recorded host.
      const selection = this.deps.runnerForAttempt.runnerForAttempt({
        runner: attempt.runner ?? null,
      });
      if (!selection.ok) {
        return { outcome: 'refused', reason: selection.reason };
      }
    }

    const collected = await this.deps.artifactPort.collectCompletedAttemptArtifacts({
      attemptId: request.attemptId,
      worktreePath: attempt.worktreePath,
      baseCommit: attempt.baseCommit,
      expectedArtifactPaths: request.expectedArtifacts,
      completionReceipt: request.completionReceipt,
      // H9b2: the artifact read runs on the attempt's recorded host.
      recordedHost: attempt.runner ?? null,
    });
    if (collected.outcome === 'refused') {
      return { outcome: 'refused', reason: collected.reason };
    }
    if (stoppedHead !== undefined && collected.artifacts.headCommit !== stoppedHead) {
      return { outcome: 'refused', reason: 'The worktree head changed after the stopped attempt was verified' };
    }

    // C1: seal the collected files in an atomically written, content-addressed
    // manifest before the attempt is recorded as collected. A port that cannot
    // seal leaves the record without `manifestPath` and `manifestSha256`
    // (older records that lack `manifestPath` are read as "artifacts not
    // collected" for C2); a refused seal refuses collection.
    let artifacts = collected.artifacts;
    if (this.deps.artifactPort.sealArtifactManifest) {
      const sealed = await this.deps.artifactPort.sealArtifactManifest({
        attemptId: attempt.id,
        worktreePath: attempt.worktreePath,
        artifactPaths: collected.artifacts.collectedArtifactPaths,
        recordedHost: attempt.runner ?? null,
      });
      if (sealed.outcome === 'refused') {
        return { outcome: 'refused', reason: 'Artifact manifest not sealed: ' + sealed.reason };
      }
      artifacts = {
        ...collected.artifacts,
        manifestPath: sealed.manifestPath,
        manifestSha256: sealed.manifestSha256,
      };
    }

    const hasResult =
      collected.artifacts.commitsSinceBase.length > 0 &&
      !(await changedNothingSinceBase(this.deps.artifactPort, attempt, collected.artifacts.headCommit));

    const nowIso = new Date().toISOString();
    // S3: read the attempt's opencode session usage when a usage port is
    // wired. A usage failure never fails the collection. Both arms
    // carry a usage record; absent `deps.usage` leaves the record untouched.
    const usageResult = await readAttemptUsageBestEffort(attempt, nowIso, this.deps.usage);

    // A lane that added no commit and ended on a provider's rate limit or billing refusal was refused: its seat may
    // rest, and a fix round goes to its next seat instead of counting as a round without progress. Uncommitted edits do
    // not change that: a conducted lane's edits are committed before it is collected, and the collection leaves any
    // others where they are.
    const refusal = request.completionReceipt.stoppedByRequest
      ? null
      : await refusedWithoutCommit(this.deps.attemptRepo, attempt, collected.artifacts, usageResult);
    const outcome: AttemptOutcomeValue = hasResult && refusal === null ? 'done' : 'no-commit';
    // S1: no commit is a stop reason a fallback seat may wait for. A specific reason already
    // recorded (a refusal or a limit such as length or step-cap) is kept, never replaced.
    const withoutResult: StopReasonValue = refusal ?? 'no-commit';
    const collectedStopReason: StopReasonValue = outcome === 'no-commit' ? withoutResult : 'none';
    const stopReason = keptStopReason(attempt.stopReason, collectedStopReason);

    const collectedAttempt: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'collected',
      outcome,
      stopReason,
      artifacts,
      ...(usageResult !== undefined ? { usage: attemptUsageToSave(attempt, attempt.sessionId, usageResult) } : {}),
      updatedAtIso: nowIso,
    };
    // OG14: the attempt record the store accepted; the usage log row is
    // built from it after the save and cleanup below.
    let savedAttempt: AttemptRecord = collectedAttempt;
    try {
      await this.deps.attemptRepo.saveAttempt(collectedAttempt);
    } catch (error) {
      if (error instanceof AttemptRevisionConflictError) {
        // Never redo collection: re-read once. If the fresh record is still
        // `ended` (or still the stopped attempt being collected), rebuild the same `collected` transition on top of it with
        // the artifacts and usage already gathered and save once (a second
        // conflict propagates); release and the journal entry still run.
        // Any other fresh state keeps the refusal naming that state; a losing
        // concurrent collection's content-addressed manifest file in `.lane/`
        // is harmless and never overwrites the winner's manifest.
        const fresh = await this.deps.attemptRepo.findAttemptById(attempt.id);
        const collectable =
          stoppedHead === undefined ? fresh?.state === 'ended' : fresh !== null && isStoppedWithReceipt(fresh);
        if (fresh === null || !collectable) {
          return {
            outcome: 'refused',
            reason: `Attempt ${attempt.id} changed to ${fresh?.state ?? 'unknown'} while collecting artifacts`,
          };
        }
        const rebuilt: AttemptRecord = {
          ...fresh,
          revision: nextAttemptRevision(fresh),
          state: 'collected',
          outcome,
          stopReason: keptStopReason(fresh.stopReason, collectedStopReason),
          artifacts,
          ...(usageResult !== undefined ? { usage: attemptUsageToSave(fresh, attempt.sessionId, usageResult) } : {}),
          updatedAtIso: nowIso,
        };
        await this.deps.attemptRepo.saveAttempt(rebuilt);
        savedAttempt = rebuilt;
      } else {
        throw error;
      }
    }
    // Release is idempotent: false simply means no reservation was held.
    await this.deps.journal.releaseCapacityReservation(attempt.id, nowIso);
    await terminateAttemptProcessTree(
      this.deps.processTreeTermination,
      this.deps.journal,
      attempt,
      'collect',
      10,
      nowIso,
    );
    // OG14 and CL2: one usage row and one spend ledger row per collected
    // attempt, built from the record the store accepted after the save and
    // the capacity/process-tree cleanup. A failing or throwing append never
    // changes or fails collection. A spend-ledger gap is never dropped
    // silently: the collect journal entry names it so a later cap check cannot
    // read an apparently valid but understated month without anyone knowing.
    const rowGap = await appendAttemptUsageRowsBestEffort(savedAttempt, nowIso, this.deps);
    const gaps = [...new Set([rowGap, usageSessionGap(usageResult, attempt.sessionId)])].filter((gap) => gap !== undefined);
    const usageDetail = usageDetailOf(usageResult === undefined ? undefined : savedAttempt.usage, outcome);
    await appendJournalEntry(this.deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'collect',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: request.completionReceipt.sessionId,
      detail: [usageDetail, ...gaps].join('; '),
      ...(savedAttempt.stopReason === 'payment' ? { stopReason: 'payment' as const } : {}),
    });
    return { outcome: 'collected', artifacts };
  }

  async execute(input?: unknown): Promise<CollectAttemptArtifactsResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: CollectAttemptArtifactsUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a refusal.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: CollectAttemptArtifactsUseCase');
    }
    return this.collectAttemptArtifacts(input as CollectAttemptArtifactsRequest);
  }
}

/**
 * Whether a first-pass attempt's commits leave the tree of its base unchanged (an empty commit, or a change and its
 * revert): there is nothing to gate or review, so it is a no-commit result. The recorded commit list stays as read.
 * A fix attempt is judged against its prior's head by the conductor instead. A port that cannot compare, a failed
 * read and a throw are never "nothing changed".
 * For a lane that works in a repository of its own the receive step asks again, once the clone has the head.
 */
export async function changedNothingSinceBase(
  port: Pick<AttemptArtifactPort, 'readChangedPaths'>,
  attempt: AttemptRecord,
  headCommit: string,
): Promise<boolean> {
  if (attempt.kind === 'fix') {
    return false;
  }
  try {
    const changed = await port.readChangedPaths?.(attempt.worktreePath, attempt.baseCommit, headCommit, attempt.runner ?? null);
    return Array.isArray(changed) && changed.length === 0;
  } catch {
    return false;
  }
}

/** Whether the lane stands where the attempt found it: at the base, or for a fix at the head its prior was collected at. */
async function addedNoCommit(
  attempts: Pick<AttemptRepositoryPort, 'findAttemptById'>,
  attempt: AttemptRecord,
  artifacts: Pick<CollectedAttemptArtifacts, 'commitsSinceBase' | 'headCommit'>,
): Promise<boolean> {
  if (artifacts.commitsSinceBase.length === 0) {
    return true;
  }
  if (attempt.kind !== 'fix' || attempt.priorAttemptId === null) {
    return false;
  }
  const prior = await attempts.findAttemptById(attempt.priorAttemptId);
  return prior?.artifacts?.headCommit === artifacts.headCommit;
}

type ProviderRefusal = Extract<StopReasonValue, 'payment' | 'rate-limited'>;

/**
 * Whether the server that ran the session says that its newest answer failed on a provider's rate limit or billing
 * refusal. Only a read made now, for exactly this session, counts; without one the answer is nothing. A 402 or the
 * `payment` class means `payment` (asked first, because a 402 can carry the class `rate-limit`).
 */
function endedOnProviderRefusal(read: ReadUsageResult | undefined, sessionId: string | null): ProviderRefusal | null {
  if (read === undefined || sessionId === null) {
    return null;
  }
  const { outcome, usage } = ownSessionRead(read, sessionId);
  if (outcome !== 'read' || usage.finishReason !== 'error') {
    return null;
  }
  if (usage.terminalStatusCode === 402 || usage.terminalErrorClass === 'payment') {
    return 'payment';
  }
  return usage.terminalErrorClass === 'rate-limit' ? 'rate-limited' : null;
}

/** Whether no other attempt of the work order names this attempt's session: its newest answer is then this attempt's. */
async function hasSessionOfItsOwn(
  attempts: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>,
  attempt: AttemptRecord,
): Promise<boolean> {
  const listed = await attempts.listAttemptsByWorkOrder(attempt.workOrderId);
  return listed.every((other) => other.id === attempt.id || other.sessionId !== attempt.sessionId);
}

/**
 * The provider refusal that ended a lane without a commit, in a session of its own. A store read that fails gives no
 * answer, so the collection goes on as for any other end.
 */
async function refusedWithoutCommit(
  attempts: Pick<AttemptRepositoryPort, 'findAttemptById' | 'listAttemptsByWorkOrder'>,
  attempt: AttemptRecord,
  artifacts: Pick<CollectedAttemptArtifacts, 'commitsSinceBase' | 'headCommit'>,
  read: ReadUsageResult | undefined,
): Promise<ProviderRefusal | null> {
  const refusal = endedOnProviderRefusal(read, attempt.sessionId);
  if (refusal === null) {
    return null;
  }
  try {
    const own = (await addedNoCommit(attempts, attempt, artifacts)) && (await hasSessionOfItsOwn(attempts, attempt));
    return own ? refusal : null;
  } catch {
    return null;
  }
}

/** A recorded reason other than `none` wins over the one collection computes. */
export function keptStopReason(recorded: StopReasonValue | null | undefined, computed: StopReasonValue): StopReasonValue {
  return recorded !== undefined && recorded !== null && recorded !== 'none' ? recorded : computed;
}

/** The collect journal's neutral description of the usage the saved record holds; `undefined` when none was read. */
function usageDetailOf(
  usage: AttemptRecord['usage'],
  outcome: AttemptOutcomeValue,
): string {
  if (usage === undefined || usage === null) {
    return `Artifacts collected with outcome ${outcome}`;
  }
  return usage.source === 'unavailable' ? `usage unavailable: ${usage.reason}` : 'usage read';
}
