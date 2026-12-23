/**
 * `questions digest`: one short read-only list of the open owner questions
 * that still need the owner.
 *
 * A question that blocks a lane belongs to that lane run and so to the run's
 * work order. An order that ended (merged or stopped) ends the question's
 * claim on the owner; a run or order with no record leaves the question
 * unresolved, so it is counted and never listed. The selection is one pure
 * function over the three lists and a clock value; the handler reads each
 * store once through its repository and prints nothing when a read fails.
 */

import type {
  OwnerQuestionDefaultAnswerAtExpiry,
  OwnerQuestionDoorKind,
  OwnerQuestionRecord,
} from '@fleet/operator-coordination';
import {
  WORK_ORDER_STATES,
  type LaneRunRecord,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import { CliUsageError, type CommandHandler, type Payload } from './payload.js';

/** At most this many questions are listed; the rest are only counted. */
export const MAX_DIGEST_ITEMS = 5;

/** Work-order states after which a question blocked on the order's run no longer matters. */
const ENDED_WORK_ORDER_STATES: ReadonlySet<string> = new Set(['merged', 'stopped']);

/**
 * A digest input the command refuses to summarize: a stored work order whose
 * state is missing or not one of `WORK_ORDER_STATES`. The work-order
 * repository checks only the id and the revision, so the digest checks the
 * one further field it reads.
 */
export class QuestionsDigestError extends Error {}

/** One question of the digest, reduced to what a notice needs. */
export interface QuestionsDigestItem {
  readonly questionId: string;
  readonly revision: number;
  readonly title: string;
  readonly doorKind: OwnerQuestionDoorKind;
  readonly askedAt: string;
  readonly expiresAt: string | null;
  readonly overdue: boolean;
  readonly recommendedOptionId: string;
  /** What the record's default answer does at expiry; null when it has none. */
  readonly atExpiry: OwnerQuestionDefaultAnswerAtExpiry | null;
}

/** The digest: at most `MAX_DIGEST_ITEMS` items, the counts of the rest and the notice text. */
export interface QuestionsDigestResult {
  readonly outcome: 'listed';
  readonly items: readonly QuestionsDigestItem[];
  /** How many of the questions that still matter are past their expiry. */
  readonly overdue: number;
  /** The questions that still matter and are not among the items. */
  readonly waiting: number;
  /** The questions whose blocked lanes all ended. */
  readonly endedWork: number;
  /** The questions whose blocked lane or work order has no record. */
  readonly unknownWork: number;
  /** Short plain lines for a notice: titles only, never a question body. */
  readonly text: readonly string[];
}

/** How one question's blocked lanes bear on whether it still needs the owner. */
type WorkVerdict = 'active' | 'ended' | 'unknown';

/**
 * Whether one question still matters, given the stored runs and work orders:
 * a question that blocks no lane always matters; one is ended only when every
 * lane it blocks has ended; one whose lane or work order has no record is
 * unknown and never listed.
 */
function workVerdictOf(
  question: OwnerQuestionRecord,
  runsById: ReadonlyMap<string, LaneRunRecord>,
  ordersById: ReadonlyMap<string, WorkOrderRecord>,
): WorkVerdict {
  let blockedLanes = 0;
  let endedLanes = 0;
  let unknownLanes = 0;
  for (const block of question.blocks) {
    if (block.kind !== 'lane') continue;
    blockedLanes += 1;
    const run = runsById.get(block.ref);
    const order = run === undefined ? undefined : ordersById.get(run.workOrderId);
    if (order === undefined) {
      unknownLanes += 1;
    } else if (ENDED_WORK_ORDER_STATES.has(order.state)) {
      endedLanes += 1;
    }
  }
  if (blockedLanes === 0) return 'active';
  if (endedLanes === blockedLanes) return 'ended';
  if (unknownLanes > 0) return 'unknown';
  return 'active';
}

/** One stored work order's state must be a declared state, or the digest refuses to run. */
function assertKnownWorkOrderState(order: WorkOrderRecord): void {
  const state: unknown = order.state;
  if (typeof state === 'string' && (WORK_ORDER_STATES as readonly string[]).includes(state)) {
    return;
  }
  throw new QuestionsDigestError(
    `questions digest cannot read work order '${String(order.id)}': its state is missing or unknown`,
  );
}

/**
 * Whether the question is past its expiry at the clock: an expires-at that is
 * missing, unparseable or still in the future is never read as overdue.
 */
function isOverdue(question: OwnerQuestionRecord, nowMs: number): boolean {
  if (question.expiresAt === null) return false;
  const expiresMs = Date.parse(question.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/** The listing group: overdue first, then one-way, then every other question. */
function digestRankOf(question: OwnerQuestionRecord, nowMs: number): number {
  if (isOverdue(question, nowMs)) return 0;
  return question.doorKind === 'one-way' ? 1 : 2;
}

/** The moment a group is ordered by: an overdue question's expiry, else when it was asked. */
function digestMomentOf(question: OwnerQuestionRecord, rank: number): number {
  const iso = rank === 0 ? question.expiresAt : question.askedAt;
  const momentMs = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(momentMs) ? momentMs : Number.POSITIVE_INFINITY;
}

/** UTF-16 code-unit order, so the tie-break never depends on the locale. */
function compareQuestionIds(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Overdue first (oldest expiry first), then one-way, then the rest (oldest first); ties by id. */
function compareForDigest(
  left: OwnerQuestionRecord,
  right: OwnerQuestionRecord,
  nowMs: number,
): number {
  const leftRank = digestRankOf(left, nowMs);
  const rightRank = digestRankOf(right, nowMs);
  if (leftRank !== rightRank) return leftRank - rightRank;
  const leftMoment = digestMomentOf(left, leftRank);
  const rightMoment = digestMomentOf(right, rightRank);
  if (leftMoment !== rightMoment) return leftMoment < rightMoment ? -1 : 1;
  return compareQuestionIds(left.questionId, right.questionId);
}

/** One question as the digest lists it. */
function digestItemOf(question: OwnerQuestionRecord, nowMs: number): QuestionsDigestItem {
  return {
    questionId: question.questionId,
    revision: question.revision,
    title: question.title,
    doorKind: question.doorKind,
    askedAt: question.askedAt,
    expiresAt: question.expiresAt,
    overdue: isOverdue(question, nowMs),
    recommendedOptionId: question.recommendation.optionId,
    atExpiry: question.defaultAnswer?.atExpiry ?? null,
  };
}

/** `3 questions`, `1 question`. */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The `[overdue]` / `[one-way]` marker of one listed title, or nothing. */
function itemTag(item: QuestionsDigestItem): string {
  if (item.overdue) return ' [overdue]';
  if (item.doorKind === 'one-way') return ' [one-way]';
  return '';
}

/** The headline of the notice: how many questions need the owner and how many are overdue. */
function summaryLine(total: number, overdue: number): string {
  if (total === 0) return 'No question needs the owner.';
  const overduePart = overdue > 0 ? `, ${overdue} overdue` : '';
  const verb = total === 1 ? 'needs' : 'need';
  return `${plural(total, 'question')} ${verb} the owner${overduePart}.`;
}

/** Short plain lines for a notice: the headline, the listed titles and the counts left out. */
function digestText(
  items: readonly QuestionsDigestItem[],
  waiting: number,
  overdue: number,
  unknownWork: number,
): string[] {
  const text: string[] = [summaryLine(items.length + waiting, overdue)];
  for (const item of items) {
    text.push(`- ${item.title}${itemTag(item)}`);
  }
  if (waiting > 0) {
    text.push(`... and ${plural(waiting, 'more question')}`);
  }
  if (unknownWork > 0) {
    text.push(`${plural(unknownWork, 'question')} left out: their work is unknown.`);
  }
  return text;
}

/**
 * The one pure selection: the open questions, the stored lane runs, the
 * stored work orders and the clock decide the digest. A work order whose
 * state is missing or unknown throws `QuestionsDigestError`; ids are looked
 * up in `Map`s so a reserved key never matches an inherited record.
 */
export function selectQuestionsDigest(
  questions: readonly OwnerQuestionRecord[],
  runs: readonly LaneRunRecord[],
  workOrders: readonly WorkOrderRecord[],
  nowMs: number,
): QuestionsDigestResult {
  const runsById = new Map<string, LaneRunRecord>();
  for (const run of runs) {
    runsById.set(run.runId, run);
  }
  const ordersById = new Map<string, WorkOrderRecord>();
  for (const order of workOrders) {
    assertKnownWorkOrderState(order);
    ordersById.set(order.id, order);
  }
  const matters: OwnerQuestionRecord[] = [];
  let endedWork = 0;
  let unknownWork = 0;
  for (const question of questions) {
    const verdict = workVerdictOf(question, runsById, ordersById);
    if (verdict === 'ended') {
      endedWork += 1;
    } else if (verdict === 'unknown') {
      unknownWork += 1;
    } else {
      matters.push(question);
    }
  }
  const ordered = [...matters].sort((left, right) => compareForDigest(left, right, nowMs));
  const items = ordered.slice(0, MAX_DIGEST_ITEMS).map((question) => digestItemOf(question, nowMs));
  const overdue = matters.filter((question) => isOverdue(question, nowMs)).length;
  const waiting = matters.length - items.length;
  return {
    outcome: 'listed',
    items,
    overdue,
    waiting,
    endedWork,
    unknownWork,
    text: digestText(items, waiting, overdue, unknownWork),
  };
}

/** Refuse every flag: the digest is read-only and takes none (the global `--state-dir` is stripped before this). */
function rejectDigestFlags(payload: Payload): void {
  const keys = Object.keys(payload);
  if (keys.length > 0) {
    throw new CliUsageError(`questions digest takes no flags: '${keys[0]}'`);
  }
}

/**
 * `questions digest` reads the open questions, the lane runs and the work
 * orders once each through their repositories; a store that cannot be read
 * ends the command with exit 1 instead of a partial digest.
 */
export const digestCommand: CommandHandler = async (payload, runtime) => {
  rejectDigestFlags(payload);
  const questions = await runtime.coordination.ownerQuestionRepository.list({ state: 'open' });
  const runs = await runtime.conductor.laneRunRepository.list();
  const workOrders = await runtime.execution.workOrderRepository.listWorkOrdersByProject();
  return selectQuestionsDigest(questions, runs, workOrders, Date.now());
};
