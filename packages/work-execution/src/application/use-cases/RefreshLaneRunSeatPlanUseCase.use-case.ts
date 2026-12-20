/**
 * RefreshLaneRunSeatPlanUseCase: the operator's explicit refresh of a parked run's remaining seats.
 * Every read happens before any write. The writes are one journal intent, one guarded save of the
 * latest attempt (its stored revision plus one) and one journal result, all on a park-label key (a
 * key kind every build reads) with the reason code `seat-plan-refreshed`. The run record, its
 * `seatPlanRef`, the frozen brief and the earlier attempts are never written. A crash between the
 * save and the result is completed by a retry; an intent without a result is inert.
 */

import type { AttemptRecord } from '../../domain/execution-records.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { head12Of, laneRunParkLabelKey, parseLaneRunKey, REQUEST_ID_PATTERN } from '../../domain/lane-run-keys.js';
import { LANE_RUN_ID_PATTERN, LANE_RUN_MAX_ATTEMPTS } from '../../domain/lane-run-records.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../domain/lane-run-step-facts.js';
import type { LaneRunReviewKind } from '../../domain/lane-run-review-facts.js';
import { latestParkedConductId } from '../../domain/park-label.js';
import { planSeatPlanRefresh } from '../../domain/seat-plan-refresh.js';
import { seatPlanFromCatalog, type SameModelFamily } from '../../domain/seat-selection.js';
import { SeatPlan, type SeatPlanProps } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  RefreshLaneRunSeatPlanPort,
  RefreshLaneRunSeatPlanRequest,
  RefreshLaneRunSeatPlanResult,
} from '../ports/in/RefreshLaneRunSeatPlanPort.in-port.js';
import { AttemptRevisionConflictError, nextAttemptRevision, type AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import { implementerModelsOfRecords, pinnedReviewSeatIndex } from './gather-seat-selection-facts.js';
import type { FreeSeatBarResolver } from './free-seat-eligibility.js';

export interface RefreshLaneRunSeatPlanDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'append' | 'listForRun'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById' | 'saveAttempt'>;
  readonly seatCatalog: Pick<SeatCatalogPort, 'readSeatCatalog'>;
  readonly freeSeatBar: FreeSeatBarResolver;
  readonly sameModelFamily: SameModelFamily;
  /** Lowercase hex SHA-256 of the text; the same construction as the run's `seatPlanRef`. */
  readonly computeDigest: (text: string) => string;
  /** A fresh ULID per journal entry id. */
  readonly newUlid: () => string;
}

const REVIEW_KINDS: readonly LaneRunReviewKind[] = ['brief-check', 'code-review', 'pre-merge'];
const VERDICT_REASONS: readonly string[] = ['review-passed', 'review-failed'];
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

type Refused = Extract<RefreshLaneRunSeatPlanResult, { outcome: 'refused' }>;

function refused(reason: Refused['reason']): Refused {
  return { outcome: 'refused', reason };
}

function detailOf(fromRef: string, toRef: string): string {
  return 'from-' + fromRef.slice(0, 12) + '-to-' + toRef.slice(0, 12);
}

/** The review seat indexes the journal binds: a verdict at the run's current head, or a recorded failure pin. */
export function lockedReviewSeatIndexesOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  head: string | null,
): number[] {
  const locked = new Set<number>();
  const head12 = head === null ? null : head12Of(head);
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.key === null || !VERDICT_REASONS.includes(entry.reasonCode ?? '')) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'step' && REVIEW_KINDS.includes(parsed.step as LaneRunReviewKind) && head12 !== null && parsed.head12 === head12) {
      locked.add(parsed.seatIndex);
    }
  }
  for (const kind of REVIEW_KINDS) {
    const pinned = pinnedReviewSeatIndex(entries, runId, kind);
    if (pinned !== null) {
      locked.add(pinned);
    }
  }
  return [...locked];
}

/** A result for THIS refresh: the same plan digests and the time the attempt's own refresh record carries. */
function resultExists(entries: readonly LaneRunJournalEntryRecord[], runId: string, suffix: string, atIso: string): boolean {
  return entries.some(
    (entry) =>
      entry.kind === 'result' &&
      entry.runId === runId &&
      entry.recordedAtIso === atIso &&
      entry.reasonCode === 'seat-plan-refreshed' &&
      typeof entry.detail === 'string' &&
      entry.detail.endsWith(suffix),
  );
}

export class RefreshLaneRunSeatPlanUseCase implements RefreshLaneRunSeatPlanPort {
  constructor(private readonly deps: RefreshLaneRunSeatPlanDependencies) {}

  async refresh(request: RefreshLaneRunSeatPlanRequest): Promise<RefreshLaneRunSeatPlanResult> {
    try {
      return await this.run(request);
    } catch {
      // A port that throws is an unknown, never a success. Every write below catches its own failure, so
      // nothing has been written when this is reached.
      return refused('port-failed');
    }
  }

  private async run(request: RefreshLaneRunSeatPlanRequest): Promise<RefreshLaneRunSeatPlanResult> {
    if (
      typeof request !== 'object' || request === null ||
      typeof request.runId !== 'string' || !LANE_RUN_ID_PATTERN.test(request.runId) ||
      typeof request.refreshId !== 'string' || !REQUEST_ID_PATTERN.test(request.refreshId) ||
      typeof request.nowIso !== 'string' || !isZonedIsoDateTime(request.nowIso)
    ) {
      return refused('invalid-request');
    }
    const key = laneRunParkLabelKey(request.runId, request.refreshId);
    if (!key.ok) {
      return refused('invalid-request');
    }
    const record = await this.deps.runRepo.get(request.runId);
    if (record === null) {
      return { outcome: 'not-found', runId: request.runId };
    }
    if (record.parked === null) {
      return refused('not-parked');
    }
    const attempts = await this.readAttempts(record.attemptIds);
    if (attempts === null) {
      return refused('attempt-unreadable');
    }
    const latest = attempts[attempts.length - 1]!;
    if (latest.state !== 'collected' && latest.state !== 'cancelled') {
      return refused('attempt-not-settled');
    }
    const current = SeatPlan.create(latest.seatPlan);
    if (!current.success || current.value === undefined) {
      return refused('no-seat-plan');
    }
    const installation = this.readInstallationPlan(record.workOrderId, request.nowIso);
    if (!('plan' in installation)) {
      return refused(installation.reason);
    }
    const barred = await this.readBar(record.workOrderId);
    if (barred === null) {
      return refused('free-seat-bar-unreadable');
    }
    const entries = await this.deps.runJournal.listForRun(request.runId);
    const parkId = latestParkedConductId(entries, request.runId);
    if (parkId === null) {
      // The run's latest conduct entry is not a park: there is nothing for the appends to bind to.
      return refused('park-changed');
    }
    const planned = planSeatPlanRefresh({
      current: current.value.toJSON(),
      catalogPlan: installation.plan,
      implementerModels: implementerModelsOfRecords(attempts),
      barredSeatIds: barred,
      lockedReviewSeatIndexes: lockedReviewSeatIndexesOf(entries, request.runId, latest.artifacts?.headCommit ?? null),
      sameFamily: this.deps.sameModelFamily,
    });
    if (!planned.ok) {
      return refused(planned.reason);
    }
    const target = this.digestOf(planned.plan);
    const now = this.digestOf(current.value.toJSON());
    if (!planned.changed) {
      return this.settleUnchanged(request, latest, entries, now, parkId);
    }
    return this.write({ request, latest, attempts, key: key.key, planned, entries, parkId, target, now });
  }

  private digestOf(plan: SeatPlanProps): string {
    return this.deps.computeDigest(JSON.stringify(plan));
  }

  private async readAttempts(ids: readonly string[]): Promise<AttemptRecord[] | null> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > LANE_RUN_MAX_ATTEMPTS) {
      return null;
    }
    const attempts: AttemptRecord[] = [];
    for (const id of ids) {
      const found = await this.deps.attemptRepo.findAttemptById(id);
      if (found === null) {
        return null;
      }
      attempts.push(found);
    }
    return attempts;
  }

  private readInstallationPlan(workOrderId: string, nowIso: string): { readonly plan: SeatPlanProps } | { readonly reason: 'installation-unreadable' | 'installation-plan-unavailable' } {
    const read = this.deps.seatCatalog.readSeatCatalog();
    if (read.outcome !== 'ok') {
      return { reason: 'installation-unreadable' };
    }
    const built = seatPlanFromCatalog(read.catalog, { nowIso, seed: workOrderId });
    return 'plan' in built ? { plan: built.plan } : { reason: 'installation-plan-unavailable' };
  }

  private async readBar(workOrderId: string): Promise<string[] | null> {
    try {
      const bar: unknown = await this.deps.freeSeatBar(workOrderId);
      return Array.isArray(bar) && bar.every((id) => typeof id === 'string') ? [...(bar as string[])] : null;
    } catch {
      return null;
    }
  }

  /** Nothing to change: complete a refresh whose save landed but whose result did not, else report unchanged. */
  private async settleUnchanged(
    request: RefreshLaneRunSeatPlanRequest,
    latest: AttemptRecord,
    entries: readonly LaneRunJournalEntryRecord[],
    currentRef: string,
    parkId: string,
  ): Promise<RefreshLaneRunSeatPlanResult> {
    const refresh = latest.seatPlanRefresh;
    if (refresh === undefined || refresh === null || refresh.toRef !== currentRef || resultExists(entries, request.runId, '-to-' + currentRef.slice(0, 12), refresh.refreshedAtIso)) {
      return { outcome: 'unchanged', runId: request.runId };
    }
    const key = laneRunParkLabelKey(request.runId, request.refreshId);
    if (!key.ok) {
      return refused('invalid-request');
    }
    const written = await this.appendPair(request, key.key, detailOf(refresh.fromRef, refresh.toRef), parkId, refresh.refreshedAtIso);
    if (written !== null) {
      return written;
    }
    return { outcome: 'refreshed', runId: request.runId, key: key.key, fromRef: refresh.fromRef, toRef: refresh.toRef, added: [], dropped: [] };
  }

  private async write(input: {
    readonly request: RefreshLaneRunSeatPlanRequest;
    readonly latest: AttemptRecord;
    readonly attempts: readonly AttemptRecord[];
    readonly key: string;
    readonly planned: Extract<ReturnType<typeof planSeatPlanRefresh>, { ok: true }>;
    readonly entries: readonly LaneRunJournalEntryRecord[];
    readonly parkId: string;
    readonly target: string;
    readonly now: string;
  }): Promise<RefreshLaneRunSeatPlanResult> {
    const { request, latest, planned } = input;
    // A second refresh keeps the earliest replaced plan and its digest.
    // A fix attempt copies the plan but not the refresh record, so the earliest one is found along the run's attempts.
    const earliest = input.attempts.find((attempt) => attempt.seatPlanRefresh !== undefined && attempt.seatPlanRefresh !== null)?.seatPlanRefresh ?? null;
    const from = earliest !== null ? earliest.from : (latest.seatPlan as SeatPlanProps);
    const fromRef = earliest !== null ? earliest.fromRef : input.now;
    if (!DIGEST_PATTERN.test(fromRef) || !DIGEST_PATTERN.test(input.target)) {
      return refused('journal-refused');
    }
    const detail = detailOf(fromRef, input.target);
    let intent: Awaited<ReturnType<LaneRunJournalPort['append']>>;
    try {
      intent = await this.deps.runJournal.append(
        laneRunIntentEntry(this.deps.newUlid(), request.runId, input.key, null, request.nowIso),
        undefined,
        { precondition: (entries) => latestParkedConductId(entries, request.runId) === input.parkId },
      );
    } catch {
      return refused('journal-refused');
    }
    if (intent.outcome === 'refused' && intent.reason === 'precondition-failed') {
      return refused('park-changed');
    }
    if (intent.outcome !== 'appended') {
      return refused('journal-refused');
    }
    try {
      await this.deps.attemptRepo.saveAttempt({
        ...latest,
        seatPlan: planned.plan,
        seatPlanRefresh: { refreshedAtIso: request.nowIso, fromRef, toRef: input.target, from },
        revision: nextAttemptRevision(latest),
        // The attempt's own stamp is kept: the seat cooldown and the dispatch stagger read it. The refresh
        // record carries its own time.
        updatedAtIso: latest.updatedAtIso,
      });
    } catch (error) {
      return refused(error instanceof AttemptRevisionConflictError ? 'attempt-changed' : 'attempt-unreadable');
    }
    let result: Awaited<ReturnType<LaneRunJournalPort['append']>>;
    try {
      result = await this.deps.runJournal.append(
        laneRunResultEntry(this.deps.newUlid(), request.runId, input.key, 'completed', 'seat-plan-refreshed', request.nowIso, detail),
        undefined,
        { precondition: (entries) => latestParkedConductId(entries, request.runId) === input.parkId },
      );
    } catch {
      return refused('plan-changed-result-missing');
    }
    if (result.outcome !== 'appended') {
      // The save landed; a retry completes the missing result.
      return refused('plan-changed-result-missing');
    }
    return { outcome: 'refreshed', runId: request.runId, key: input.key, fromRef, toRef: input.target, added: planned.added, dropped: planned.dropped };
  }

  private async appendPair(
    request: RefreshLaneRunSeatPlanRequest,
    key: string,
    detail: string,
    parkId: string,
    atIso: string,
  ): Promise<Refused | null> {
    const options = { precondition: (entries: readonly LaneRunJournalEntryRecord[]) => latestParkedConductId(entries, request.runId) === parkId };
    const intent = await this.deps.runJournal.append(laneRunIntentEntry(this.deps.newUlid(), request.runId, key, null, atIso), undefined, options);
    if (intent.outcome !== 'appended') {
      return refused(intent.outcome === 'refused' && intent.reason === 'precondition-failed' ? 'park-changed' : 'journal-refused');
    }
    // The plan was changed by an earlier call; only this result is missing.
    try {
      const result = await this.deps.runJournal.append(
        laneRunResultEntry(this.deps.newUlid(), request.runId, key, 'completed', 'seat-plan-refreshed', atIso, detail),
        undefined,
        options,
      );
      return result.outcome === 'appended' ? null : refused('plan-changed-result-missing');
    } catch {
      return refused('plan-changed-result-missing');
    }
  }
}
