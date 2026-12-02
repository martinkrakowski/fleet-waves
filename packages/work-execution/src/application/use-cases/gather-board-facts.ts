// Implemented for lane WB6 (the one board fact gathering; work-board plan §3.7, §3.9).
/**
 * gatherBoardFacts: the one application-layer fact gathering behind
 * `ReadWorkBoardUseCase` and the future `ReadBoardLaneUseCase` (WB6w). It
 * reads — never writes — every `BOARD_SOURCES` source through the read ports,
 * passes every store record through its `board-fact-mappers.ts` mapper and
 * answers a `BoardFacts` with one `SourceReading` per source, in the one
 * order used everywhere:
 *
 * - a store that throws is `not-read`: `quarantined` for a `StateFile*Error`,
 *   `unavailable` for anything else — one unreadable store never hides the
 *   others;
 * - a record that fails its mapping is skipped and marks its whole source
 *   `not-read` with `unavailable`, never an empty `read`;
 * - a missing optional port or method is `not-read` with `not-configured`;
 * - the forge is never read: `forge-observation` comes only from the optional
 *   WB5c reader, and no `ForgeReadPort` is accepted or called.
 *
 * Plain inputs (`slotBudget`, the policy) arrive validated from the use case.
 * Nothing here logs.
 */

import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { AcceptanceReceiptReadPort } from '../ports/out/AcceptanceReceiptReadPort.out-port.js';
import type { BriefReadRepositoryPort } from '../ports/out/BriefReadRepositoryPort.out-port.js';
import type { DeclarationRepositoryPort } from '../ports/out/DeclarationRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { MergeRecordRepositoryPort } from '../ports/out/MergeRecordRepositoryPort.out-port.js';
import type { OwnerItemsReadPort } from '../ports/out/OwnerItemsReadPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { WorkOrderStateValue } from '../../domain/value-objects/WorkOrderState.vo.js';
import type { SeatPlanRole } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  BoardAttemptFact,
  BoardBriefReadFact,
  BoardDeclarationFact,
  BoardForgeObservationFact,
  BoardFacts,
  BoardLinkConflictFact,
  BoardPullRequestLinkFact,
  LaneRef,
  BoardOwnerItemFact,
  BoardProjectFact,
  BoardQuestionFact,
  BoardReviewCountsFact,
  BoardRunFact,
  BoardSource,
  BoardWorkOrderFact,
  SourceReading,
  SourceReadingReason,
} from '../../domain/work-board-facts.js';
import { SOURCE_READING_REASONS } from '../../domain/work-board-facts.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import {
  mapAttemptToFact,
  mapBriefReadToFact,
  mapDeclarationToFact,
  mapForgeObservationToFact,
  mapOwnerItemToFact,
  mapQuestionToFact,
  mapLanePlanToFact,
  mapLaneRunToFact,
  mapLinkConflictToFact,
  mapMergeRecordToFact,
  mapProjectProfileToFact,
  mapPullRequestLinkToFact,
  mapReservationToFact,
  mapReviewReceiptsToFact,
  mapWorkOrderToFact,
  type BoardRunProjectionContext,
  type FactMapping,
} from './board-fact-mappers.js';

/** The runs' projected state and update instant, keyed by run id (K3). */
export type BoardRunStateResolver = (
  runId: string,
) => Promise<{ readonly state: unknown; readonly updatedAtIso: unknown } | null>;

/** The optional WB5c forge-observation reader; the board itself never calls a forge. */
export type BoardForgeObservationReader = () => Promise<readonly BoardForgeObservationFact[]>;

/** The optional attention stub; wired for real by a later lane. */
export type BoardAttentionReader = () => Promise<unknown>;

export interface GatherBoardFactsDependencies {
  readonly plans: Pick<
    LanePlanRepositoryPort,
    'listLanePlans' | 'listPullRequestLinks' | 'listPullRequestLinkConflicts'
  >;
  readonly workOrders: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  readonly attempts: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations'>;
  readonly merges: Pick<MergeRecordRepositoryPort, 'listMergeRecords'>;
  readonly profiles: ProjectProfileReadPort;
  readonly runs?: Pick<LaneRunRepositoryPort, 'list'>;
  /** The run projections; when absent, `runs` is `not-read` with `not-configured`. */
  readonly runStates?: BoardRunStateResolver;
  readonly declarations?: Pick<DeclarationRepositoryPort, 'list'>;
  readonly briefReads?: Pick<BriefReadRepositoryPort, 'list'>;
  readonly ownerItems?: OwnerItemsReadPort;
  readonly receipts?: Pick<AcceptanceReceiptReadPort, 'readReceiptsForHead'>;
  readonly attention?: BoardAttentionReader;
  readonly forgeObservations?: BoardForgeObservationReader;
}

export interface GatherBoardFactsContext {
  /** The validated read instant; the `readAtIso` of every plain `read` row. */
  readonly nowIso: string;
  /** The validated slot budget; null when the installation was not read. */
  readonly slotBudget: number | null;
}

const STATE_FILE_ERROR_NAMES = [
  'StateFileUnreadableError',
  'StateFileUnknownVersionError',
  'StateFileUnreadableReadOnlyError',
] as const;

/** `quarantined` for a StateFile error, `unavailable` for anything else. */
function errorReason(error: unknown): SourceReadingReason {
  try {
    if (error instanceof Error && (STATE_FILE_ERROR_NAMES as readonly string[]).includes(error.name)) {
      return 'quarantined';
    }
  } catch {
    // fall through to unavailable
  }
  return 'unavailable';
}

/** A supplier's `not-read` reason, or `unavailable` when the answer is not a known not-read outcome. */
function refusalReason(outcome: unknown): SourceReadingReason {
  try {
    const record = outcome as { readonly outcome?: unknown; readonly reason?: unknown };
    if (
      record.outcome === 'not-read' &&
      typeof record.reason === 'string' &&
      (SOURCE_READING_REASONS as readonly string[]).includes(record.reason)
    ) {
      return record.reason as SourceReadingReason;
    }
  } catch {
    // fall through to unavailable
  }
  return 'unavailable';
}

/**
 * A planless link or conflict names the work order's own laneId in its project;
 * the board resolves by work-order id, so map it to the real id, and leave the
 * record unlinked (dropped) when no readable work order has that lane or when
 * more than one does (ambiguous: attaching by list order would guess).
 */
function resolveLane(lane: LaneRef, workOrders: readonly BoardWorkOrderFact[]): LaneRef | null {
  if (lane.kind !== 'work-order') return lane;
  const matches = workOrders.filter((wo) => wo.projectId === lane.projectId && wo.laneId === lane.workOrderId);
  // Fail closed: no work order, or several sharing the lane (never pick by list order), leaves the record unlinked.
  const only = matches.length === 1 ? matches[0] : undefined;
  return only === undefined ? null : { kind: 'work-order', projectId: lane.projectId, workOrderId: only.id };
}

function resolveLinks(
  links: readonly BoardPullRequestLinkFact[],
  workOrders: readonly BoardWorkOrderFact[],
): BoardPullRequestLinkFact[] {
  const out: BoardPullRequestLinkFact[] = [];
  for (const link of links) {
    const lane = resolveLane(link.lane, workOrders);
    if (lane !== null) out.push({ ...link, lane });
  }
  return out;
}

function resolveConflicts(
  conflicts: readonly BoardLinkConflictFact[],
  workOrders: readonly BoardWorkOrderFact[],
): BoardLinkConflictFact[] {
  const out: BoardLinkConflictFact[] = [];
  for (const conflict of conflicts) {
    const linkedLane = resolveLane(conflict.linkedLane, workOrders);
    const refusedLane = resolveLane(conflict.refusedLane, workOrders);
    if (linkedLane !== null && refusedLane !== null) out.push({ ...conflict, linkedLane, refusedLane });
  }
  return out;
}

function readingOf(source: BoardSource, nowIso: string): SourceReading {
  return { source, repository: null, readAtIso: nowIso, status: 'read' };
}

function notRead(source: BoardSource, reason: SourceReadingReason): SourceReading {
  return { source, repository: null, readAtIso: null, status: 'not-read', reason };
}

/** The per-source read outcomes one gather pass produces. */
interface SourceOutcome<T> {
  readonly reading: SourceReading;
  readonly facts: readonly T[];
}

/**
 * Reads one store, maps every record, and never lets one source hide the
 * others: an unreadable store is `not-read` with its error's reason, a
 * non-array answer or a record that fails its mapping marks the whole source
 * `not-read` with `unavailable` (never a partial list), and a mapper's
 * `null` fact is a legitimate skip (a receipt read with no review).
 */
async function readSource<T>(
  source: BoardSource,
  nowIso: string,
  read: () => Promise<readonly unknown[]>,
  map: (record: unknown) => FactMapping<T | null>,
): Promise<SourceOutcome<T>> {
  try {
    const records = await read();
    if (!Array.isArray(records)) {
      return { reading: notRead(source, 'unavailable'), facts: [] };
    }
    const facts: T[] = [];
    for (const record of records) {
      const mapped = map(record);
      if (!mapped.ok) {
        return { reading: notRead(source, 'unavailable'), facts: [] };
      }
      if (mapped.fact !== null) {
        facts.push(mapped.fact);
      }
    }
    return { reading: readingOf(source, nowIso), facts };
  } catch (error: unknown) {
    return { reading: notRead(source, errorReason(error)), facts: [] };
  }
}

/** The work-order states whose review evidence the board still reads. */
const REVIEW_EVIDENCE_READABLE_STATES: readonly WorkOrderStateValue[] = [
  'approved', 'prepared', 'implementing', 'verifying', 'reviewing', 'fixing', 'ready-to-merge',
];

/**
 * Gather every board source in one pass. Every failure path is a
 * `not-read` reading with its typed reason; the caller derives the board.
 */
export async function gatherBoardFacts(
  deps: GatherBoardFactsDependencies,
  context: GatherBoardFactsContext,
): Promise<BoardFacts> {
  const { nowIso, slotBudget } = context;

  const plansOutcome = await readSource('plans', nowIso, () => deps.plans.listLanePlans(), mapLanePlanToFact);
  const workOrdersOutcome = await readSource(
    'work-orders', nowIso, () => deps.workOrders.listWorkOrdersByProject(), mapWorkOrderToFact,
  );
  const attemptsOutcome = await readSource('attempts', nowIso, () => deps.attempts.listAllAttempts(), mapAttemptToFact);
  const prLinksOutcome = await readSource(
    'pr-links', nowIso, () => deps.plans.listPullRequestLinks(), mapPullRequestLinkToFact,
  );
  const mergeRecordsOutcome = await readSource(
    'merge-records', nowIso, () => deps.merges.listMergeRecords(), mapMergeRecordToFact,
  );
  const reservationsOutcome = await readSource(
    'reservations', nowIso, () => deps.executionJournal.listActiveReservations(), mapReservationToFact,
  );

  // link-conflicts: only when the store declares the conflict list.
  const conflictsRead = deps.plans.listPullRequestLinkConflicts;
  const linkConflictsOutcome = conflictsRead === undefined
    ? { reading: notRead('link-conflicts', 'not-configured'), facts: [] as BoardLinkConflictFact[] }
    : await readSource('link-conflicts', nowIso, () => conflictsRead.call(deps.plans), mapLinkConflictToFact);

  // runs: optional store plus optional projections.
  const runsOutcome = await readRuns(deps, nowIso, attemptsOutcome.facts);

  // declarations and brief reads: optional stores.
  const declarationsStore = deps.declarations;
  const declarationsOutcome = declarationsStore === undefined
    ? { reading: notRead('declarations', 'not-configured'), facts: [] as BoardDeclarationFact[] }
    : await readSource('declarations', nowIso, () => declarationsStore.list(), mapDeclarationToFact);
  const briefReadsList = deps.briefReads?.list;
  const briefReadsOutcome = briefReadsList === undefined
    ? { reading: notRead('brief-reads', 'not-configured'), facts: [] as BoardBriefReadFact[] }
    : await readSource('brief-reads', nowIso, () => briefReadsList.call(deps.briefReads!), mapBriefReadToFact);

  // owner items and questions: TD2's consumer-side read port.
  const ownerItemsOutcome = await readOwnerItems(deps, nowIso);
  const questionsOutcome = await readQuestions(deps, nowIso);

  // attention: an optional stub in this lane.
  const attentionOutcome = await readAttention(deps, nowIso);

  // forge observations: the optional WB5c reader; the forge is never called here.
  const forgeObservationsOutcome = await readForgeObservations(deps, nowIso);

  // review evidence: receipts at every readable attempt's head.
  // Review evidence is keyed by attempt heads: with the attempt inventory unreadable it is unknown, never an empty read.
  const reviewOutcome: SourceOutcome<BoardReviewCountsFact> =
    attemptsOutcome.reading.status === 'read'
      ? await readReviewEvidence(deps, nowIso, attemptsOutcome.facts, workOrdersOutcome.facts)
      : { reading: notRead('review-evidence', 'unavailable'), facts: [] };

  // project profiles: the adapter's optional active list.
  const profilesOutcome = await readProjectProfiles(deps, nowIso);

  // installation: the validated slot budget the use case passed in.
  const installationReading: SourceReading = slotBudget === null
    ? notRead('installation', 'not-configured')
    : readingOf('installation', nowIso);

  const readings: SourceReading[] = [
    plansOutcome.reading,
    workOrdersOutcome.reading,
    attemptsOutcome.reading,
    runsOutcome.reading,
    declarationsOutcome.reading,
    prLinksOutcome.reading,
    linkConflictsOutcome.reading,
    mergeRecordsOutcome.reading,
    ...forgeObservationsOutcome.readings,
    ownerItemsOutcome.reading,
    questionsOutcome.reading,
    attentionOutcome.reading,
    reviewOutcome.reading,
    reservationsOutcome.reading,
    profilesOutcome.reading,
    briefReadsOutcome.reading,
    installationReading,
  ];

  return {
    sources: readings,
    projects: profilesOutcome.facts,
    plans: plansOutcome.facts,
    workOrders: workOrdersOutcome.facts,
    attempts: attemptsOutcome.facts,
    runs: runsOutcome.facts,
    declarations: declarationsOutcome.facts,
    links: resolveLinks(prLinksOutcome.facts, workOrdersOutcome.facts),
    linkConflicts: resolveConflicts(linkConflictsOutcome.facts, workOrdersOutcome.facts),
    merges: mergeRecordsOutcome.facts,
    // No merge-integrity store exists yet; the board receives none until one does.
    mergeIntegrity: [],
    forgeObservations: forgeObservationsOutcome.facts,
    ownerItems: ownerItemsOutcome.facts,
    questions: questionsOutcome.facts,
    reviewCounts: reviewOutcome.facts,
    reservations: reservationsOutcome.facts,
    briefReads: briefReadsOutcome.facts,
    slotBudget: installationReading.status === 'read' ? slotBudget : null,
  };
}

/** Reads the runs and projects each through its run-state resolver. */
async function readRuns(
  deps: GatherBoardFactsDependencies,
  nowIso: string,
  attemptFacts: readonly BoardAttemptFact[],
): Promise<SourceOutcome<BoardRunFact>> {
  const list = deps.runs?.list;
  const runStates = deps.runStates;
  if (list === undefined || runStates === undefined) {
    return { reading: notRead('runs', 'not-configured'), facts: [] };
  }
  try {
    const records = await list.call(deps.runs);
    if (!Array.isArray(records)) {
      return { reading: notRead('runs', 'unavailable'), facts: [] };
    }
    // The latest attempt per work order (the gather pass' own attempt facts)
    // is each run's seat and model, oldest last in record order.
    const latestByWorkOrder = new Map<string, { seatRole: SeatPlanRole | null; model: string | null }>();
    // Explicitly the newest by creation instant, then fix number, never by list order.
    const newest = new Map<string, BoardAttemptFact>();
    for (const attempt of attemptFacts) {
      const held = newest.get(attempt.workOrderId);
      if (
        held === undefined ||
        attempt.createdAtIso > held.createdAtIso ||
        (attempt.createdAtIso === held.createdAtIso && attempt.fixNumber > held.fixNumber)
      ) {
        newest.set(attempt.workOrderId, attempt);
      }
    }
    for (const [workOrderId, attempt] of newest) {
      latestByWorkOrder.set(workOrderId, { seatRole: attempt.seatRole, model: attempt.model });
    }
    const facts: BoardRunFact[] = [];
    for (const record of records) {
      let runId: string;
      let workOrderId: unknown;
      try {
        const candidate = (record as { runId?: unknown }).runId;
        if (typeof candidate !== 'string') {
          return { reading: notRead('runs', 'unavailable'), facts: [] };
        }
        runId = candidate;
        workOrderId = (record as { workOrderId?: unknown }).workOrderId;
      } catch {
        return { reading: notRead('runs', 'unavailable'), facts: [] };
      }
      let projection: Awaited<ReturnType<BoardRunStateResolver>> = null;
      try {
        projection = await runStates(runId);
      } catch (error: unknown) {
        return { reading: notRead('runs', errorReason(error)), facts: [] };
      }
      if (projection === null) {
        return { reading: notRead('runs', 'unavailable'), facts: [] };
      }
      const latestAttempt =
        typeof workOrderId === 'string' ? latestByWorkOrder.get(workOrderId) ?? null : null;
      const projectionContext: BoardRunProjectionContext = {
        state: projection.state,
        updatedAtIso: projection.updatedAtIso,
        latestAttempt,
      };
      const mapped = mapLaneRunToFact(record, projectionContext);
      if (!mapped.ok) {
        return { reading: notRead('runs', 'unavailable'), facts: [] };
      }
      facts.push(mapped.fact);
    }
    return { reading: readingOf('runs', nowIso), facts };
  } catch (error: unknown) {
    return { reading: notRead('runs', errorReason(error)), facts: [] };
  }
}

/** Reads the owner items through TD2's port; its `not-read` outcome is the reading. */
async function readOwnerItems(
  deps: GatherBoardFactsDependencies,
  _nowIso: string,
): Promise<SourceOutcome<BoardOwnerItemFact>> {
  const port = deps.ownerItems;
  if (port === undefined) {
    return { reading: notRead('owner-items', 'not-configured'), facts: [] };
  }
  try {
    const outcome = await port.readOwnerItems();
    if (outcome.outcome === 'read') {
      const facts: BoardOwnerItemFact[] = [];
      const items: unknown = outcome.items;
      const list = Array.isArray(items) ? (items as unknown[]) : null;
      if (list === null || !isCanonicalIso(outcome.readAtIso)) {
        return { reading: notRead('owner-items', 'unavailable'), facts: [] };
      }
      for (let index = 0; index < list.length; index += 1) {
        const mapped = mapOwnerItemToFact(list[index]);
        if (!mapped.ok) {
          return { reading: notRead('owner-items', 'unavailable'), facts: [] };
        }
        facts.push(mapped.fact);
      }
      return {
        reading: { source: 'owner-items', repository: null, readAtIso: outcome.readAtIso, status: 'read' },
        facts,
      };
    }
    return { reading: notRead('owner-items', refusalReason(outcome)), facts: [] };
  } catch (error: unknown) {
    return { reading: notRead('owner-items', errorReason(error)), facts: [] };
  }
}

/** Reads the owner questions through TD2's port; its `not-read` outcome is the reading. */
async function readQuestions(
  deps: GatherBoardFactsDependencies,
  _nowIso: string,
): Promise<SourceOutcome<BoardQuestionFact>> {
  const port = deps.ownerItems;
  if (port === undefined) {
    return { reading: notRead('questions', 'not-configured'), facts: [] };
  }
  try {
    const outcome = await port.readQuestions();
    if (outcome.outcome === 'read') {
      const facts: BoardQuestionFact[] = [];
      const questions: unknown = outcome.questions;
      const list = Array.isArray(questions) ? (questions as unknown[]) : null;
      if (list === null || !isCanonicalIso(outcome.readAtIso)) {
        return { reading: notRead('questions', 'unavailable'), facts: [] };
      }
      for (let index = 0; index < list.length; index += 1) {
        const mapped = mapQuestionToFact(list[index]);
        if (!mapped.ok) {
          return { reading: notRead('questions', 'unavailable'), facts: [] };
        }
        facts.push(mapped.fact);
      }
      return {
        reading: { source: 'questions', repository: null, readAtIso: outcome.readAtIso, status: 'read' },
        facts,
      };
    }
    return { reading: notRead('questions', refusalReason(outcome)), facts: [] };
  } catch (error: unknown) {
    return { reading: notRead('questions', errorReason(error)), facts: [] };
  }
}

/** The attention stub: it has no contract yet, so it is never a read; throwing is typed. */
async function readAttention(
  deps: GatherBoardFactsDependencies,
  _nowIso: string,
): Promise<SourceOutcome<never>> {
  const attention = deps.attention;
  if (attention === undefined) {
    return { reading: notRead('attention', 'not-configured'), facts: [] };
  }
  try {
    // No attention contract exists yet: an answer is never a read. The reader still runs so a throw is typed.
    await attention();
    return { reading: notRead('attention', 'not-configured'), facts: [] };
  } catch (error: unknown) {
    return { reading: notRead('attention', errorReason(error)), facts: [] };
  }
}

/**
 * The optional WB5c forge-observation reader; the board itself never calls a
 * forge. One reading per observed repository (SourceReading.repository), so a
 * linked repository with an observation is not reported as unread.
 */
async function readForgeObservations(
  deps: GatherBoardFactsDependencies,
  nowIso: string,
): Promise<{ readonly readings: readonly SourceReading[]; readonly facts: readonly BoardForgeObservationFact[] }> {
  const reader = deps.forgeObservations;
  if (reader === undefined) {
    return { readings: [notRead('forge-observation', 'not-configured')], facts: [] };
  }
  try {
    const observations = await reader();
    if (!Array.isArray(observations)) {
      return { readings: [notRead('forge-observation', 'unavailable')], facts: [] };
    }
    if (observations.length === 0) {
      return { readings: [readingOf('forge-observation', nowIso)], facts: [] };
    }
    const readings: SourceReading[] = [];
    const facts: BoardForgeObservationFact[] = [];
    for (let index = 0; index < observations.length; index += 1) {
      const mapped = mapForgeObservationToFact((observations as unknown[])[index]);
      if (!mapped.ok) {
        return { readings: [notRead('forge-observation', 'unavailable')], facts: [] };
      }
      const observation = mapped.fact;
      readings.push(
        observation.outcome === 'read'
          ? { source: 'forge-observation', repository: observation.repository, readAtIso: observation.readAtIso, status: 'read' }
          : { source: 'forge-observation', repository: observation.repository, readAtIso: null, status: 'not-read', reason: 'unavailable' },
      );
      facts.push(observation);
    }
    return { readings, facts };
  } catch (error: unknown) {
    return { readings: [notRead('forge-observation', errorReason(error))], facts: [] };
  }
}

/** The active profiles through the optional list; a malformed answer is unavailable. */
async function readProjectProfiles(
  deps: GatherBoardFactsDependencies,
  nowIso: string,
): Promise<SourceOutcome<BoardProjectFact>> {
  const listActiveProfiles = deps.profiles.listActiveProfiles;
  if (listActiveProfiles === undefined) {
    return { reading: notRead('project-profiles', 'not-configured'), facts: [] };
  }
  try {
    const views = await listActiveProfiles.call(deps.profiles);
    if (!Array.isArray(views)) {
      return { reading: notRead('project-profiles', 'unavailable'), facts: [] };
    }
    const facts: BoardProjectFact[] = [];
    for (const view of views) {
      const mapped = mapProjectProfileToFact(view);
      if (!mapped.ok) {
        return { reading: notRead('project-profiles', 'unavailable'), facts: [] };
      }
      facts.push(mapped.fact);
    }
    return { reading: readingOf('project-profiles', nowIso), facts };
  } catch (error: unknown) {
    return { reading: notRead('project-profiles', errorReason(error)), facts: [] };
  }
}

/** Review receipts at every readable attempt's head; `none` emits no fact. */
async function readReviewEvidence(
  deps: GatherBoardFactsDependencies,
  nowIso: string,
  attemptFacts: readonly BoardAttemptFact[],
  workOrderFacts: readonly BoardWorkOrderFact[],
): Promise<SourceOutcome<BoardReviewCountsFact>> {
  const receipts = deps.receipts?.readReceiptsForHead;
  if (receipts === undefined) {
    return { reading: notRead('review-evidence', 'not-configured'), facts: [] };
  }
  const statesByWorkOrder = new Map(workOrderFacts.map((workOrder) => [workOrder.id, workOrder.state] as const));
  try {
    const facts: BoardReviewCountsFact[] = [];
    for (const attempt of attemptFacts) {
      if (attempt.headCommit === null) {
        continue;
      }
      const state = statesByWorkOrder.get(attempt.workOrderId);
      if (state !== undefined && !REVIEW_EVIDENCE_READABLE_STATES.includes(state)) {
        continue;
      }
      const answer = await receipts.call(deps.receipts!, attempt.id, attempt.headCommit);
      if (answer.outcome === 'none') {
        continue;
      }
      if (answer.outcome === 'unavailable') {
        return { reading: notRead('review-evidence', 'unavailable'), facts: [] };
      }
      const mapped = mapReviewReceiptsToFact(answer, attempt.headCommit);
      if (!mapped.ok) {
        return { reading: notRead('review-evidence', 'unavailable'), facts: [] };
      }
      if (mapped.fact !== null) {
        facts.push(mapped.fact);
      }
    }
    return { reading: readingOf('review-evidence', nowIso), facts };
  } catch (error: unknown) {
    return { reading: notRead('review-evidence', errorReason(error)), facts: [] };
  }
}
