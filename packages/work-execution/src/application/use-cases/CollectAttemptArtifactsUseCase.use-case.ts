// Implemented for migration step 2 — collect only after authoritative completion.
/**
 * CollectAttemptArtifactsUseCase: after a matching runner completion, inspect
 * the commit delta and collect identity-bound artifacts, recording missing
 * notes explicitly. Only an ended (or already collected) attempt with a
 * matching completion receipt may be collected. No-commit is recorded as a
 * fact, never as success.
 */

import type { ActionJournalEntryRecord, AttemptRecord } from '../../domain/execution-records.js';
import { validateWorktreeRelativePath } from '../../domain/worktree-path.js';
import type { AttemptOutcomeValue } from '../../domain/value-objects/AttemptOutcome.vo.js';
import type { StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';
import type {
  CollectAttemptArtifactsPort,
  CollectAttemptArtifactsRequest,
  CollectAttemptArtifactsResult,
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
import { recordAttemptUsageBestEffort } from './record-attempt-usage.js';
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
   * and stored on the collected record. A usage failure never changes the
   * collection outcome.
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
   * Record the usage of an attempt whose collection was refused and attach it
   * to the stored attempt record. The metadata-only save is best effort: a
   * failed read, save, or append never changes the collection refusal.
   */
  private async recordRefusedAttemptUsage(
    attempt: AttemptRecord,
    nowIso: string,
  ): Promise<string | undefined> {
    if (!attempt.sessionId) {
      return undefined;
    }
    let recording: Awaited<ReturnType<typeof recordAttemptUsageBestEffort>>;
    try {
      recording = await recordAttemptUsageBestEffort({
        attempt,
        nowIso,
        deps: {
          usage: this.deps?.usage,
          usageLog: this.deps?.usageLog,
          spendLedger: this.deps?.spendLedger,
          isProxy: this.deps?.isProxy,
        },
      });
    } catch {
      return undefined;
    }
    if (recording.usageResult !== undefined) {
      await this.saveRefusedAttemptUsage(
        attempt,
        recording.usageResult.usage,
        nowIso,
      );
    }
    return recording.spendLedgerGap;
  }

  /**
   * Save the measured usage on a refused attempt as a metadata-only revision.
   * A concurrent writer that already advanced the record is not overwritten;
   * the original refusal stands either way.
   */
  private async saveRefusedAttemptUsage(
    attempt: AttemptRecord,
    usage: NonNullable<AttemptRecord['usage']>,
    nowIso: string,
  ): Promise<void> {
    const recorded: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      usage,
      updatedAtIso: nowIso,
    };
    try {
      await this.deps!.attemptRepo.saveAttempt(recorded);
    } catch {
      // A failed metadata save never changes the collection refusal.
    }
  }

  /** Journal a spend-ledger gap found while collection was refused. */
  private async journalRefusedCollectionGap(
    attempt: AttemptRecord,
    nowIso: string,
    spendLedgerGap: string | undefined,
  ): Promise<void> {
    if (spendLedgerGap === undefined) {
      return;
    }
    try {
      await appendJournalEntry(this.deps!.journal, {
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'collect',
        baseCommit: attempt.baseCommit,
        recordedAtIso: nowIso,
        status: 'refused',
        sessionId: attempt.sessionId,
        detail: `spend ledger gap: ${spendLedgerGap}`,
      });
    } catch {
      // Best effort: a throwing journal read or append must never replace
      // the original collection refusal with an error.
    }
  }

  /** Read the usage that belongs on the record collection is about to save. */
  private async readCollectedAttemptUsage(
    attempt: AttemptRecord,
    nowIso: string,
  ): Promise<ReadUsageResult | undefined> {
    const recording = await recordAttemptUsageBestEffort({
      attempt,
      nowIso,
      deps: { usage: this.deps?.usage },
    });
    return recording.usageResult;
  }

  /** Append the rows built from the attempt the store accepted. */
  private async appendCollectedAttemptUsage(
    attempt: AttemptRecord,
    nowIso: string,
  ): Promise<string | undefined> {
    const recording = await recordAttemptUsageBestEffort({
      attempt,
      nowIso,
      deps: {
        usageLog: this.deps?.usageLog,
        spendLedger: this.deps?.spendLedger,
        isProxy: this.deps?.isProxy,
      },
    });
    return recording.spendLedgerGap;
  }

  async collectAttemptArtifacts(request: CollectAttemptArtifactsRequest): Promise<CollectAttemptArtifactsResult> {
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
    const hasEnded = attempt.state === 'ended' || attempt.state === 'collected';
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
      const nowIso = new Date().toISOString();
      const spendLedgerGap = await this.recordRefusedAttemptUsage(attempt, nowIso);
      await this.journalRefusedCollectionGap(
        attempt,
        nowIso,
        spendLedgerGap,
      );
      return { outcome: 'refused', reason: collected.reason };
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
        const nowIso = new Date().toISOString();
        const spendLedgerGap = await this.recordRefusedAttemptUsage(attempt, nowIso);
        await this.journalRefusedCollectionGap(
          attempt,
          nowIso,
          spendLedgerGap,
        );
        return { outcome: 'refused', reason: 'Artifact manifest not sealed: ' + sealed.reason };
      }
      artifacts = {
        ...collected.artifacts,
        manifestPath: sealed.manifestPath,
        manifestSha256: sealed.manifestSha256,
      };
    }

    const outcome: AttemptOutcomeValue = collected.artifacts.commitsSinceBase.length > 0 ? 'done' : 'no-commit';
    // S1: no commit is a stop reason a fallback seat may wait for. A specific reason already
    // recorded (a refusal or a limit such as length or step-cap) is kept, never replaced.
    const collectedStopReason: StopReasonValue = outcome === 'no-commit' ? 'no-commit' : 'none';
    const stopReason = keptStopReason(attempt.stopReason, collectedStopReason);

    const nowIso = new Date().toISOString();
    const collectedAttemptWithoutUsage: AttemptRecord = {
      ...attempt,
      revision: nextAttemptRevision(attempt),
      state: 'collected',
      outcome,
      stopReason,
      artifacts,
      updatedAtIso: nowIso,
    };
    // S3: read the attempt's opencode session usage when a usage port is
    // wired. A usage failure never changes the collection outcome. Both arms
    // carry a usage record; absent `deps.usage` leaves the record untouched.
    const usageResult = await this.readCollectedAttemptUsage(collectedAttemptWithoutUsage, nowIso);
    const collectedAttempt: AttemptRecord = {
      ...collectedAttemptWithoutUsage,
      ...(usageResult !== undefined ? { usage: usageResult.usage } : {}),
    };
    // OG14: the attempt record the store accepted; the usage log row is
    // built from it after the save and cleanup below.
    let savedAttempt: AttemptRecord = collectedAttempt;
    try {
      await this.deps.attemptRepo.saveAttempt(collectedAttempt);
    } catch (error) {
      if (error instanceof AttemptRevisionConflictError) {
        // Never redo collection: re-read once. If the fresh record is still
        // `ended`, rebuild the same `collected` transition on top of it with
        // the artifacts and usage already gathered and save once (a second
        // conflict propagates); release and the journal entry still run.
        // Any other fresh state keeps the refusal naming that state; a losing
        // concurrent collection's content-addressed manifest file in `.lane/`
        // is harmless and never overwrites the winner's manifest.
        const fresh = await this.deps.attemptRepo.findAttemptById(attempt.id);
        if (fresh?.state !== 'ended') {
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
          ...(usageResult !== undefined ? { usage: usageResult.usage } : {}),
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
    const spendLedgerGap = await this.appendCollectedAttemptUsage(savedAttempt, nowIso);
    const usageDetail = usageDetailOf(usageResult, outcome);
    await appendJournalEntry(this.deps.journal, {
      attemptId: attempt.id,
      workOrderId: attempt.workOrderId,
      action: 'collect',
      baseCommit: attempt.baseCommit,
      recordedAtIso: nowIso,
      status: 'completed',
      sessionId: request.completionReceipt.sessionId,
      detail:
        usageDetail + (spendLedgerGap !== undefined ? `; spend ledger gap: ${spendLedgerGap}` : ''),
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

/** A recorded reason other than `none` wins over the one collection computes. */
function keptStopReason(recorded: StopReasonValue | null | undefined, computed: StopReasonValue): StopReasonValue {
  return recorded !== undefined && recorded !== null && recorded !== 'none' ? recorded : computed;
}

/** The collect journal's neutral description of the usage read. */
function usageDetailOf(
  usageResult: ReadUsageResult | undefined,
  outcome: AttemptOutcomeValue,
): string {
  if (usageResult === undefined) {
    return `Artifacts collected with outcome ${outcome}`;
  }
  if (usageResult.outcome === 'read') {
    return 'usage read';
  }
  return `usage unavailable: ${usageResult.usage.reason}`;
}
