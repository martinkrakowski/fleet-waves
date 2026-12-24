// Implemented for lane TD2 (the owner to-do list; decisions TD-D1, TD-D2, TD-D4)
// and lane TD6 (the board-backed sources).
/**
 * ReadOwnerTodoUseCase: the `/todo` read model — open owner items plus owner
 * questions no item references (TD-D1), derived by TD1a's entry rule and
 * TD1b's to-do derivation. When a `readWorkBoard` dependency is wired (TD6)
 * the entry list and the lane sources come from the full work board through
 * ReadWorkBoardPort, so `gatesLanes` is populated and `parksWithoutItem`
 * counts parked runs no owner item records; otherwise it reads only the
 * owner-item and question stores through OwnerItemsReadPort and reports the
 * lane sources (`plans`, `work-orders`, `runs`) as not read, so `gatesLanes`
 * stays empty and labelled "lanes not read" rather than wrong. The wire
 * shape never changes.
 *
 * Every value crossing a port is untrusted: each request, outcome and nested
 * fact is shown to the injected `isProxy` detector and passed through
 * `snapshotPlainDataRecord` before any property is read, so no getter ever
 * runs and no hostile shape is echoed. A source that is missing, throws, or
 * answers an untrustable outcome is `not-read` with reason `unavailable`; the
 * list is then incomplete, never wrong. A board that is refused, hostile or
 * ambiguous falls back to the owner-item path with its lane sources `not-read`
 * (a duplicated source reading is ambiguous and reads as `not-read`, never as
 * the first one). Only an unconfigured use case throws.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { OWNER_ITEM_LIMITS, OWNER_QUESTION_MAX_BLOCKS } from '@fleet/operator-coordination';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { MAX_LANE_WAITS_BOARD_LANES } from '../../domain/lane-waits.js';
import { LANE_RUN_PARK_REASONS } from '../../domain/lane-run-records.js';
import type { LaneRunParkReason } from '../../domain/lane-run-records.js';
import { deriveOwnerEntries, type BoardOwnerEntry } from '../../domain/owner-entries.js';
import { deriveOwnerTodo } from '../../domain/owner-todo.js';
import {
  readBoundedDenseArray,
  snapshotPlainDataRecord,
} from '../../domain/plain-record-reads.js';
import { formatLaneRef, BOARD_OWNER_ITEM_KINDS, BOARD_SOURCES, SOURCE_READING_REASONS } from '../../domain/work-board-facts.js';
import { BOARD_BADGE_KINDS } from '../../domain/work-board-steps.js';
import { LANE_RUN_STATES } from '../../domain/value-objects/LaneRunState.vo.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';
import type {
  BoardBlockFact,
  BoardOwnerItemFact,
  BoardOwnerItemKind,
  BoardOwnerItemRefFact,
  BoardQuestionFact,
  BoardSource,
  SourceReading,
  SourceReadingReason,
} from '../../domain/work-board-facts.js';
import type { ReadOwnerTodoPort, ReadOwnerTodoRequest, ReadOwnerTodoResult } from '../ports/in/ReadOwnerTodoPort.in-port.js';
import type { ReadWorkBoardPort } from '../ports/in/ReadWorkBoardPort.in-port.js';
import {
  OWNER_ITEMS_READ_LIMIT,
  OWNER_ITEM_BLOCKS_READ_LIMIT,
  OWNER_ITEM_REFS_READ_LIMIT,
  OWNER_QUESTIONS_READ_LIMIT,
} from '../ports/out/OwnerItemsReadPort.out-port.js';
import type {
  OwnerItemsReadOutcome,
  OwnerItemsReadPort,
  OwnerQuestionsReadOutcome,
} from '../ports/out/OwnerItemsReadPort.out-port.js';

/**
 * The question title's bound, matching `OwnerQuestion`'s `TITLE_MAX_CHARS`
 * (200) on the writer side. The adapter bounds code points — never tighter
 * than the writer's UTF-8 byte cap, so nothing the supplier may legitimately
 * hold is refused for size.
 */
export const QUESTION_TITLE_MAX_CODE_POINTS = 200 as const;

/**
 * Code points refused everywhere as format controls: C0, DEL/C1, the direction
 * marks, the bidi and line-separator controls and the byte order mark.
 */
function isForbiddenControlCodePoint(codePoint: number): boolean {
  return (
    codePoint < 0x20 ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0xfeff ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/** True when text matches `containsSecretShape` or any lane-diff secret pattern. */
function isSecretShaped(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
}

/**
 * True when already-typed text is bounded single-line plain text: at most
 * `maxCodePoints` code points, no control code point and no secret shape.
 */
function isPlainBoundedText(text: string, maxCodePoints: number): boolean {
  // A code point is at most two UTF-16 units, so this constant-time bound runs
  // before any code-point materialisation of an enormous supplier string.
  if (text.length > maxCodePoints * 2 || [...text].length > maxCodePoints) {
    return false;
  }
  for (const char of text) {
    if (isForbiddenControlCodePoint(char.codePointAt(0) as number)) {
      return false;
    }
  }
  return !isSecretShaped(text);
}

/**
 * The owner-item subject as the writer's `OwnerItem.subjectErrorValue` screens
 * it: non-blank single-line plain text of at most `OWNER_ITEM_LIMITS.subjectChars`
 * code points, control-free and never secret-shaped. Every board surface
 * renders it verbatim, so anything else is a malformed record, never a fact.
 */
export function isOwnerItemSubject(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && isPlainBoundedText(value, OWNER_ITEM_LIMITS.subjectChars);
}

/**
 * A question title a reader may show: bounded single-line plain text,
 * control-free and never secret-shaped. This is narrower than what the writer's
 * `OwnerQuestion.readText` accepts, so `OwnerItemsReadAdapter` shows a fixed
 * title in place of a stored one that fails it (the writer's byte bound is
 * mirrored as its code-point superset above).
 */
export function isQuestionTitle(value: unknown): value is string {
  return typeof value === 'string' && isPlainBoundedText(value, QUESTION_TITLE_MAX_CODE_POINTS);
}

/** Detects a Proxy before any property read; tests inject `util.types.isProxy`. */
export type ProxyDetector = (value: unknown) => boolean;

export interface ReadOwnerTodoDependencies {
  readonly ownerItemsRead: OwnerItemsReadPort;
  readonly nowIso?: () => string;
  readonly isProxy?: ProxyDetector;
  /**
   * The full board read (TD6). Optional so composition roots wired before the
   * board keep typechecking: when it is omitted the use case preserves its
   * owner-item-only behaviour, and when it is wired but refuses, throws or
   * answers an untrustable outcome the use case falls back to that behaviour
   * with the lane sources `not-read` (`reason: 'unavailable'`).
   */
  readonly readWorkBoard?: Pick<ReadWorkBoardPort, 'readWorkBoard'>;
}

const INVALID_REQUEST: ReadOwnerTodoResult = { outcome: 'refused', reason: 'invalid-request' };
const UNAVAILABLE = { outcome: 'not-read', reason: 'unavailable' } as const;

/** The lane-source readings of a refused or unreadable board (TD6's fallback). */
const UNAVAILABLE_LANE_READINGS: readonly SourceReading[] = [
  { source: 'plans', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
  { source: 'work-orders', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
  { source: 'runs', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
] as const;

/** The lane-source readings before the board exists (TD2, preserved verbatim). */
const UNREAD_LANE_READINGS: readonly SourceReading[] = [
  { source: 'plans', repository: null, readAtIso: null, status: 'not-read' },
  { source: 'work-orders', repository: null, readAtIso: null, status: 'not-read' },
  { source: 'runs', repository: null, readAtIso: null, status: 'not-read' },
] as const;

/**
 * The most lanes one board read may carry: the same order the board's own
 * lane bound (the waits reader's `MAX_LANE_WAITS_BOARD_LANES`) works in.
 */
const BOARD_LANES_READ_LIMIT = 10_000 as const;

/**
 * The most owner entries one board may carry, owner items and questions
 * together: the two read limits, capped at the bound the waits reader puts on
 * the same list, so that both readers take the same number of entries.
 */
const BOARD_OWNER_ENTRIES_READ_LIMIT = Math.min(
  OWNER_ITEMS_READ_LIMIT + OWNER_QUESTIONS_READ_LIMIT,
  MAX_LANE_WAITS_BOARD_LANES,
);

/** The most badges one lane card may carry: attempts, runs, PRs and declarations across rounds. */
const BOARD_BADGES_READ_LIMIT = 256 as const;

/** The most source readings one board may report (one per source, plus per-repository forge rows). */
const BOARD_SOURCES_READ_LIMIT = 64 as const;

const ITEM_FACT_KEYS = ['itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso', 'state'] as const;
const QUESTION_FACT_KEYS = ['questionId', 'title', 'state', 'askedAtIso', 'blocks', 'answer'] as const;
const ANSWER_FACT_KEYS = ['shape', 'hasOption', 'hasText'] as const;

const OWNER_ITEM_STATES = ['open', 'closed', 'withdrawn'] as const;
const QUESTION_STATES = ['open', 'answered', 'rejected', 'expired', 'acknowledged'] as const;
const BLOCK_KINDS = ['plan', 'pr', 'lane', 'work-order'] as const;
const ANSWER_SHAPES = ['accept', 'reject', 'answer'] as const;

/** Shows `value` to the detector and snapshots it as plain data; null when it cannot be trusted. */
function snap(value: unknown, isProxy: ProxyDetector): Record<string, unknown> | null {
  try {
    if (isProxy(value)) {
      return null;
    }
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/** The elements of `value` when it is a bounded dense array of plain data; null otherwise. */
function denseElements(value: unknown, cap: number, isProxy: ProxyDetector): readonly unknown[] | null {
  try {
    if (isProxy(value)) {
      return null;
    }
    const read = readBoundedDenseArray(value, cap);
    return read === null ? null : read.array;
  } catch {
    return null;
  }
}

/** True when the snapshot's own keys are exactly `keys`. */
function hasExactKeys(snapped: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(snapped);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(snapped, key));
}

function isOwnerItemKind(value: unknown): value is BoardOwnerItemKind {
  return (BOARD_OWNER_ITEM_KINDS as readonly string[]).includes(value as string);
}

function isSourceReadingReason(value: unknown): value is SourceReadingReason {
  return (SOURCE_READING_REASONS as readonly string[]).includes(value as string);
}

/** The longest identifier or reference string accepted across the port (UTF-16 units). */
export const MAX_FACT_STRING_LENGTH = 512 as const;

/** A string within the fact-string bound (may be empty). */
function isBoundedString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FACT_STRING_LENGTH;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FACT_STRING_LENGTH;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** One validated ref of an owner item, rebuilt as plain data. */
function validatedRef(value: unknown, isProxy: ProxyDetector): BoardOwnerItemRefFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.kind === 'pr') {
    if (!hasExactKeys(snapped, ['kind', 'repository', 'number'])) return null;
    if (!isNonEmptyString(snapped.repository)) return null;
    if (!isNonNegativeSafeInteger(snapped.number)) return null;
    return { kind: 'pr', repository: snapped.repository, number: snapped.number };
  }
  if (snapped.kind === 'lane') {
    if (!hasExactKeys(snapped, ['kind', 'planId', 'laneId'])) return null;
    if (!isNonEmptyString(snapped.planId) || !isNonEmptyString(snapped.laneId)) return null;
    return { kind: 'lane', planId: snapped.planId, laneId: snapped.laneId };
  }
  if (snapped.kind === 'plan-decision') {
    if (!hasExactKeys(snapped, ['kind', 'planId', 'decisionId'])) return null;
    if (!isNonEmptyString(snapped.planId) || !isNonEmptyString(snapped.decisionId)) return null;
    return { kind: 'plan-decision', planId: snapped.planId, decisionId: snapped.decisionId };
  }
  if (snapped.kind === 'work-order' || snapped.kind === 'question' || snapped.kind === 'run') {
    if (!hasExactKeys(snapped, ['kind', 'id'])) return null;
    if (!isNonEmptyString(snapped.id)) return null;
    return { kind: snapped.kind, id: snapped.id };
  }
  return null;
}

/** One validated block of an owner item or question, rebuilt as plain data. */
function validatedBlock(value: unknown, isProxy: ProxyDetector): BoardBlockFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ['kind', 'ref'])) {
    return null;
  }
  if (!(BLOCK_KINDS as readonly string[]).includes(snapped.kind as string)) {
    return null;
  }
  if (!isNonEmptyString(snapped.ref)) {
    return null;
  }
  return { kind: snapped.kind as BoardBlockFact['kind'], ref: snapped.ref };
}

function validatedBlocks(value: unknown, cap: number, isProxy: ProxyDetector): readonly BoardBlockFact[] | null {
  const elements = denseElements(value, cap, isProxy);
  if (elements === null) {
    return null;
  }
  const blocks: BoardBlockFact[] = [];
  for (const element of elements) {
    const block = validatedBlock(element, isProxy);
    if (block === null) {
      return null;
    }
    blocks.push(block);
  }
  return blocks;
}

function validatedRefs(value: unknown, isProxy: ProxyDetector): readonly BoardOwnerItemRefFact[] | null {
  const elements = denseElements(value, OWNER_ITEM_REFS_READ_LIMIT, isProxy);
  if (elements === null) {
    return null;
  }
  const refs: BoardOwnerItemRefFact[] = [];
  for (const element of elements) {
    const ref = validatedRef(element, isProxy);
    if (ref === null) {
      return null;
    }
    refs.push(ref);
  }
  return refs;
}

/** One validated owner item fact, rebuilt as plain data. */
function validatedItemFact(value: unknown, isProxy: ProxyDetector): BoardOwnerItemFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ITEM_FACT_KEYS)) {
    return null;
  }
  if (!isNonEmptyString(snapped.itemId) || !isBoundedString(snapped.projectId)) {
    return null;
  }
  if (!isOwnerItemKind(snapped.kind)) {
    return null;
  }
  if (snapped.subject !== null && !isOwnerItemSubject(snapped.subject)) {
    return null;
  }
  if (!isCanonicalIso(snapped.createdAtIso)) {
    return null;
  }
  if (!(OWNER_ITEM_STATES as readonly string[]).includes(snapped.state as string)) {
    return null;
  }
  const refs = validatedRefs(snapped.refs, isProxy);
  const blocks = validatedBlocks(snapped.blocks, OWNER_ITEM_BLOCKS_READ_LIMIT, isProxy);
  if (refs === null || blocks === null) {
    return null;
  }
  return {
    itemId: snapped.itemId,
    projectId: snapped.projectId,
    kind: snapped.kind,
    subject: snapped.subject as string | null,
    refs,
    blocks,
    createdAtIso: snapped.createdAtIso,
    state: snapped.state as BoardOwnerItemFact['state'],
  };
}

/** One validated answer fact: the shape and whether it carries an option or text, never the text. */
function validatedAnswerFact(value: unknown, isProxy: ProxyDetector): BoardQuestionFact['answer'] | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ANSWER_FACT_KEYS)) {
    return null;
  }
  if (!(ANSWER_SHAPES as readonly string[]).includes(snapped.shape as string)) {
    return null;
  }
  if (typeof snapped.hasOption !== 'boolean' || typeof snapped.hasText !== 'boolean') {
    return null;
  }
  return {
    shape: snapped.shape as 'accept' | 'reject' | 'answer',
    hasOption: snapped.hasOption,
    hasText: snapped.hasText,
  };
}

/** One validated question fact, rebuilt as plain data. */
function validatedQuestionFact(value: unknown, isProxy: ProxyDetector): BoardQuestionFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, QUESTION_FACT_KEYS)) {
    return null;
  }
  if (!isNonEmptyString(snapped.questionId) || !isQuestionTitle(snapped.title)) {
    return null;
  }
  if (!(QUESTION_STATES as readonly string[]).includes(snapped.state as string)) {
    return null;
  }
  if (!isCanonicalIso(snapped.askedAtIso)) {
    return null;
  }
  const blocks = validatedBlocks(snapped.blocks, OWNER_QUESTION_MAX_BLOCKS, isProxy);
  if (blocks === null) {
    return null;
  }
  let answer: BoardQuestionFact['answer'] = null;
  if (snapped.answer !== null) {
    answer = validatedAnswerFact(snapped.answer, isProxy);
    if (answer === null) {
      return null;
    }
  }
  return {
    questionId: snapped.questionId,
    title: snapped.title,
    state: snapped.state as BoardQuestionFact['state'],
    askedAtIso: snapped.askedAtIso,
    blocks,
    answer,
  };
}

/** The outcome as the port declares it, or null when it cannot be trusted. */
function validatedItemsOutcome(value: unknown, isProxy: ProxyDetector): OwnerItemsReadOutcome | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.outcome === 'read') {
    if (!hasExactKeys(snapped, ['outcome', 'readAtIso', 'items'])) {
      return null;
    }
    if (!isCanonicalIso(snapped.readAtIso)) {
      return null;
    }
    const elements = denseElements(snapped.items, OWNER_ITEMS_READ_LIMIT, isProxy);
    if (elements === null) {
      return null;
    }
    const items: BoardOwnerItemFact[] = [];
    for (const element of elements) {
      const fact = validatedItemFact(element, isProxy);
      if (fact === null) {
        return null;
      }
      items.push(fact);
    }
    return { outcome: 'read', readAtIso: snapped.readAtIso, items };
  }
  if (snapped.outcome === 'not-read') {
    if (!hasExactKeys(snapped, ['outcome', 'reason']) || !isSourceReadingReason(snapped.reason)) {
      return null;
    }
    return { outcome: 'not-read', reason: snapped.reason };
  }
  return null;
}

/** The outcome as the port declares it, or null when it cannot be trusted. */
function validatedQuestionsOutcome(value: unknown, isProxy: ProxyDetector): OwnerQuestionsReadOutcome | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.outcome === 'read') {
    if (!hasExactKeys(snapped, ['outcome', 'readAtIso', 'questions'])) {
      return null;
    }
    if (!isCanonicalIso(snapped.readAtIso)) {
      return null;
    }
    const elements = denseElements(snapped.questions, OWNER_QUESTIONS_READ_LIMIT, isProxy);
    if (elements === null) {
      return null;
    }
    const questions: BoardQuestionFact[] = [];
    for (const element of elements) {
      const fact = validatedQuestionFact(element, isProxy);
      if (fact === null) {
        return null;
      }
      questions.push(fact);
    }
    return { outcome: 'read', readAtIso: snapped.readAtIso, questions };
  }
  if (snapped.outcome === 'not-read') {
    if (!hasExactKeys(snapped, ['outcome', 'reason']) || !isSourceReadingReason(snapped.reason)) {
      return null;
    }
    return { outcome: 'not-read', reason: snapped.reason };
  }
  return null;
}

/** The SourceReading row one outcome produces, in the board's source order. */
function readingFor(source: BoardSource, outcome: OwnerItemsReadOutcome | OwnerQuestionsReadOutcome): SourceReading {
  if (outcome.outcome === 'read') {
    return { source, repository: null, readAtIso: outcome.readAtIso, status: 'read' };
  }
  return { source, repository: null, readAtIso: null, status: 'not-read', reason: outcome.reason };
}

/**
 * The pieces of a read board this use case consumes (TD6), all rebuilt as
 * plain data: the source readings, the parked-run evidence on every lane
 * card and the board's owner entries. Nothing else on the board is read.
 */
interface BoardView {
  readonly sources: readonly SourceReading[];
  readonly lanes: readonly { readonly key: string; readonly badges: readonly LaneBadgeView[] }[];
  readonly ownerEntries: readonly BoardOwnerEntry[];
  readonly complete: boolean;
}

/**
 * The one badge fact this use case needs from a card: a run's park state, or
 * the board's own "no owner item records this park" marker. Every other badge
 * kind is inert here and is validated only for its declared kind.
 */
type LaneBadgeView =
  | { readonly kind: 'run'; readonly state: LaneRunStateValue; readonly parkReason: LaneRunParkReason | null }
  | { readonly kind: 'owner-item-not-recorded' }
  | { readonly kind: 'other' };

/** One validated source reading, rebuilt as plain data. */
function validatedSourceReading(value: unknown, isProxy: ProxyDetector): SourceReading | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  const required: readonly string[] = ['source', 'repository', 'readAtIso', 'status'];
  if (!required.every((key) => Object.hasOwn(snapped, key))) {
    return null;
  }
  if (Object.keys(snapped).some((key) => key !== 'reason' && !required.includes(key))) {
    return null;
  }
  if (!(BOARD_SOURCES as readonly string[]).includes(snapped.source as string)) {
    return null;
  }
  if (snapped.repository !== null && !isBoundedString(snapped.repository)) {
    return null;
  }
  if (snapped.readAtIso !== null && !isCanonicalIso(snapped.readAtIso)) {
    return null;
  }
  if (snapped.status !== 'read' && snapped.status !== 'not-read') {
    return null;
  }
  if (snapped.reason !== undefined && !isSourceReadingReason(snapped.reason)) {
    return null;
  }
  return {
    source: snapped.source as BoardSource,
    repository: snapped.repository as string | null,
    readAtIso: snapped.readAtIso as string | null,
    status: snapped.status as SourceReading['status'],
    ...(snapped.reason !== undefined ? { reason: snapped.reason as SourceReadingReason } : {}),
  };
}

/** The validated source readings of one board, rebuilt as plain data. */
function validatedSourceReadings(value: unknown, isProxy: ProxyDetector): readonly SourceReading[] | null {
  const elements = denseElements(value, BOARD_SOURCES_READ_LIMIT, isProxy);
  if (elements === null) {
    return null;
  }
  const readings: SourceReading[] = [];
  for (const element of elements) {
    const reading = validatedSourceReading(element, isProxy);
    if (reading === null) {
      return null;
    }
    readings.push(reading);
  }
  return readings;
}

/** One validated lane badge, narrowed to what the parked-run count reads. */
function validatedLaneBadge(value: unknown, isProxy: ProxyDetector): LaneBadgeView | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.kind === 'run') {
    if (!isNonEmptyString(snapped.runId)) {
      return null;
    }
    if (!(LANE_RUN_STATES as readonly string[]).includes(snapped.state as string)) {
      return null;
    }
    if (
      snapped.parkReason !== null &&
      !(LANE_RUN_PARK_REASONS as readonly string[]).includes(snapped.parkReason as string)
    ) {
      return null;
    }
    return {
      kind: 'run',
      state: snapped.state as LaneRunStateValue,
      parkReason: snapped.parkReason as LaneRunParkReason | null,
    };
  }
  if (snapped.kind === 'owner-item-not-recorded') {
    if (!isNonEmptyString(snapped.runId)) {
      return null;
    }
    return { kind: 'owner-item-not-recorded' };
  }
  if ((BOARD_BADGE_KINDS as readonly string[]).includes(snapped.kind as string)) {
    return { kind: 'other' };
  }
  return null;
}

/** One validated lane card, narrowed to its key and badge facts. */
function validatedLane(value: unknown, isProxy: ProxyDetector): { key: string; badges: LaneBadgeView[] } | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !isNonEmptyString(snapped.key)) {
    return null;
  }
  const badges = denseElements(snapped.badges, BOARD_BADGES_READ_LIMIT, isProxy);
  if (badges === null) {
    return null;
  }
  const views: LaneBadgeView[] = [];
  for (const badge of badges) {
    const view = validatedLaneBadge(badge, isProxy);
    if (view === null) {
      return null;
    }
    views.push(view);
  }
  const stepView = validatedStepRun(snapped.step, isProxy);
  if (stepView === false) {
    return null;
  }
  if (stepView !== null) {
    views.push(stepView);
  }
  return { key: snapped.key, badges: views };
}

/**
 * The run a card's `step` carries, as the same view a run badge gives. The
 * board omits the run badge when `card.step` is that run (In flight), so the
 * step is the park's only evidence there; a `dropped-after-start` step wraps
 * its run in `underlying`. Null when the step is absent or not a run; false
 * when the step cannot be trusted. A lane with both a step and a badge still
 * counts once: the count asks whether the lane has a park, not how many views.
 */
function validatedStepRun(value: unknown, isProxy: ProxyDetector): LaneBadgeView | null | false {
  if (value === null || value === undefined) {
    return null;
  }
  let step = snap(value, isProxy);
  if (step === null) {
    return false;
  }
  if (step.kind === 'dropped-after-start') {
    step = snap(step.underlying, isProxy);
    if (step === null) {
      return false;
    }
  }
  if (step.kind !== 'run') {
    return null;
  }
  const view = validatedLaneBadge(step, isProxy);
  return view === null ? false : view;
}

/** A bounded list of card keys (a lane entry's `gatesLanes`, `namesLanes` or `questionIds`). */
function validatedKeyList(value: unknown, isProxy: ProxyDetector): readonly string[] | null {
  const elements = denseElements(value, BOARD_LANES_READ_LIMIT, isProxy);
  if (elements === null) {
    return null;
  }
  const keys: string[] = [];
  for (const element of elements) {
    if (!isNonEmptyString(element)) {
      return null;
    }
    keys.push(element);
  }
  return keys;
}

const OWNER_ENTRY_KEYS = [
  'origin', 'id', 'projectId', 'kind', 'subject', 'sinceIso',
  'gating', 'gatesLanes', 'namesLanes', 'placement', 'questionIds',
] as const;

/** One validated owner entry of the board, rebuilt as plain data. */
function validatedOwnerEntry(value: unknown, isProxy: ProxyDetector): BoardOwnerEntry | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, OWNER_ENTRY_KEYS)) {
    return null;
  }
  if (snapped.origin !== 'owner-item' && snapped.origin !== 'question') {
    return null;
  }
  if (!isNonEmptyString(snapped.id)) {
    return null;
  }
  if (snapped.projectId !== null && !isBoundedString(snapped.projectId)) {
    return null;
  }
  if (!isOwnerItemKind(snapped.kind)) {
    return null;
  }
  if (snapped.subject !== null && !isBoundedString(snapped.subject)) {
    return null;
  }
  if (!isCanonicalIso(snapped.sinceIso)) {
    return null;
  }
  if (typeof snapped.gating !== 'boolean') {
    return null;
  }
  if (snapped.placement !== 'lane-reason' && snapped.placement !== 'own-card') {
    return null;
  }
  const gatesLanes = validatedKeyList(snapped.gatesLanes, isProxy);
  const namesLanes = validatedKeyList(snapped.namesLanes, isProxy);
  const questionIds = validatedKeyList(snapped.questionIds, isProxy);
  if (gatesLanes === null || namesLanes === null || questionIds === null) {
    return null;
  }
  return {
    origin: snapped.origin as BoardOwnerEntry['origin'],
    id: snapped.id,
    projectId: snapped.projectId as string | null,
    kind: snapped.kind as BoardOwnerItemKind,
    subject: snapped.subject as string | null,
    sinceIso: snapped.sinceIso,
    gating: snapped.gating,
    gatesLanes,
    namesLanes,
    placement: snapped.placement as BoardOwnerEntry['placement'],
    questionIds,
  };
}

/** The board outcome as this use case consumes it; null when it is refused or cannot be trusted. */
function validatedBoardOutcome(value: unknown, isProxy: ProxyDetector): BoardView | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.outcome !== 'read' || !hasExactKeys(snapped, ['outcome', 'board'])) {
    return null;
  }
  const board = snap(snapped.board, isProxy);
  if (board === null) {
    return null;
  }
  if (
    !Object.hasOwn(board, 'sources') ||
    !Object.hasOwn(board, 'lanes') ||
    !Object.hasOwn(board, 'ownerItems') ||
    !Object.hasOwn(board, 'complete') ||
    typeof board.complete !== 'boolean'
  ) {
    return null;
  }
  const sources = validatedSourceReadings(board.sources, isProxy);
  if (sources === null) {
    return null;
  }
  const laneElements = denseElements(board.lanes, BOARD_LANES_READ_LIMIT, isProxy);
  if (laneElements === null) {
    return null;
  }
  const lanes: { key: string; badges: LaneBadgeView[] }[] = [];
  for (const element of laneElements) {
    const lane = validatedLane(element, isProxy);
    if (lane === null) {
      return null;
    }
    lanes.push(lane);
  }
  const entryElements = denseElements(board.ownerItems, BOARD_OWNER_ENTRIES_READ_LIMIT, isProxy);
  if (entryElements === null) {
    return null;
  }
  const ownerEntries: BoardOwnerEntry[] = [];
  for (const element of entryElements) {
    const entry = validatedOwnerEntry(element, isProxy);
    if (entry === null) {
      return null;
    }
    ownerEntries.push(entry);
  }
  return { sources, lanes, ownerEntries, complete: board.complete };
}

/**
 * The one reading of `source` on the board. A missing reading is as unread as
 * an ambiguous one: duplicates (an earlier review found `runs` read followed
 * by `runs` not-read claiming a complete list) read as `not-read` with reason
 * `unavailable`, never as the first row.
 */
function singleReading(readings: readonly SourceReading[], source: BoardSource): SourceReading {
  const matches = readings.filter((reading) => reading.source === source);
  if (matches.length === 1) {
    return matches[0] as SourceReading;
  }
  return { source, repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' };
}

/** True when a badge is a parked run parked behind a one-way door. */
function isOneWayDoorPark(badge: LaneBadgeView): boolean {
  return badge.kind === 'run' && badge.state === 'parked' && badge.parkReason === 'one-way-door';
}

/**
 * The lanes whose parked run no owner item records: the board's own
 * `owner-item-not-recorded` marker (an `owner-merge` park without a `merge`
 * item), or a `one-way-door` park with no `decision` entry naming the card.
 * The park is read from `card.badges` and, because the board omits the run
 * badge when `card.step` is that run (In flight), from the step too; both are
 * folded into the lane's badge views.
 */
function countParksWithoutItem(
  lanes: readonly { readonly key: string; readonly badges: readonly LaneBadgeView[] }[],
  decisionLaneKeys: ReadonlySet<string>,
): number {
  let count = 0;
  for (const lane of lanes) {
    if (lane.badges.some((badge) => badge.kind === 'owner-item-not-recorded')) {
      count += 1;
      continue;
    }
    if (lane.badges.some(isOneWayDoorPark) && !decisionLaneKeys.has(lane.key)) {
      count += 1;
    }
  }
  return count;
}

export class ReadOwnerTodoUseCase implements ReadOwnerTodoPort {
  constructor(private readonly deps?: ReadOwnerTodoDependencies) {}

  async execute(input?: unknown): Promise<ReadOwnerTodoResult> {
    return this.readOwnerTodo(input as ReadOwnerTodoRequest | undefined);
  }

  async readOwnerTodo(request?: ReadOwnerTodoRequest): Promise<ReadOwnerTodoResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReadOwnerTodoUseCase');
    }
    const isProxy = this.proxyDetector();
    let nowIso = this.readNowIso();
    if (request !== undefined) {
      const snapped = snap(request, isProxy);
      if (snapped === null) {
        return INVALID_REQUEST;
      }
      const ownKeys = Object.keys(snapped);
      if (ownKeys.some((key) => key !== 'nowIso')) {
        return INVALID_REQUEST;
      }
      if (Object.hasOwn(snapped, 'nowIso') && snapped.nowIso !== undefined) {
        if (!isCanonicalIso(snapped.nowIso)) {
          return INVALID_REQUEST;
        }
        nowIso = snapped.nowIso;
      }
    }

    // TD6: when the board port is wired, the entries and the lane sources come
    // from the full board; a refused, hostile or ambiguous board falls back to
    // the owner-item path below with its lane sources `not-read`.
    const boardProvided = this.deps.readWorkBoard !== undefined;
    if (boardProvided) {
      const board = await this.readBoardViewSafely(nowIso, isProxy);
      if (board !== null) {
        return this.todoFromBoard(board, isProxy, nowIso);
      }
    }

    const itemsOutcome = await this.readOwnerItemsSafely(isProxy);
    const questionsOutcome = await this.readQuestionsSafely(isProxy);

    const items = itemsOutcome.outcome === 'read' ? itemsOutcome.items : [];
    const questions = questionsOutcome.outcome === 'read' ? questionsOutcome.questions : [];
    const sources: SourceReading[] = [
      readingFor('owner-items', itemsOutcome),
      readingFor('questions', questionsOutcome),
      ...(boardProvided ? UNAVAILABLE_LANE_READINGS : UNREAD_LANE_READINGS),
    ];
    // A wired board port that answered nothing readable leaves the list
    // incomplete even when the owner-item store answered: the lanes were not
    // read, so the list is not the full picture (TD6).
    const complete = !boardProvided && itemsOutcome.outcome === 'read' && questionsOutcome.outcome === 'read';
    const entries = deriveOwnerEntries(items, questions, [], formatLaneRef);
    const todo = deriveOwnerTodo(entries, { sources, complete, parksWithoutItem: null, questions }, nowIso);
    return { outcome: 'read', todo };
  }

  /**
   * The board read, guarded: a missing method, a throw, a rejection, a
   * refusal or an untrustable board all read as "no board" (the caller falls
   * back), never as an empty board and never as a throw.
   */
  private async readBoardViewSafely(nowIso: string, isProxy: ProxyDetector): Promise<BoardView | null> {
    try {
      const reader = this.deps?.readWorkBoard;
      const method = reader?.readWorkBoard;
      if (typeof method !== 'function') {
        return null;
      }
      const raw = await method.call(reader, { nowIso });
      return validatedBoardOutcome(raw, isProxy);
    } catch {
      return null;
    }
  }

  /**
   * The board-backed list (TD6): the entries are the board's owner entries
   * (so `gatesLanes` is already populated), the lane sources are the board's
   * own readings (a missing or duplicated reading of one is `not-read`), the
   * questions still come from the owner-item store, and `parksWithoutItem`
   * counts parked runs only when the board's `runs` source was read.
   */
  private async todoFromBoard(board: BoardView, isProxy: ProxyDetector, nowIso: string): Promise<ReadOwnerTodoResult> {
    const questionsOutcome = await this.readQuestionsSafely(isProxy);
    const ownerItemsReading = singleReading(board.sources, 'owner-items');
    const questionsReading = readingFor('questions', questionsOutcome);
    const plansReading = singleReading(board.sources, 'plans');
    const workOrdersReading = singleReading(board.sources, 'work-orders');
    const runsReading = singleReading(board.sources, 'runs');
    const sources: SourceReading[] = [
      ownerItemsReading,
      questionsReading,
      plansReading,
      workOrdersReading,
      runsReading,
    ];
    const complete =
      board.complete &&
      ownerItemsReading.status === 'read' &&
      plansReading.status === 'read' &&
      workOrdersReading.status === 'read' &&
      runsReading.status === 'read' &&
      questionsOutcome.outcome === 'read';
    let parksWithoutItem: number | null = null;
    if (runsReading.status === 'read') {
      const openQuestionIds = new Set(
        (questionsOutcome.outcome === 'read' ? questionsOutcome.questions : [])
          .filter((q) => q.state === 'open')
          .map((q) => q.questionId),
      );
      const decisionLaneKeys = new Set(
        board.ownerEntries
          .filter((entry) => entry.kind === 'decision')
          .filter((entry) => entry.origin !== 'question' || openQuestionIds.has(entry.id))
          .flatMap((entry) => entry.namesLanes),
      );
      parksWithoutItem = countParksWithoutItem(board.lanes, decisionLaneKeys);
    }
    const questions = questionsOutcome.outcome === 'read' ? questionsOutcome.questions : [];
    const todo = deriveOwnerTodo(board.ownerEntries, { sources, complete, parksWithoutItem, questions }, nowIso);
    return { outcome: 'read', todo };
  }

  /** The injected detector, hardened: a non-function or throwing detector refuses everything. */
  private proxyDetector(): ProxyDetector {
    const injected = this.deps?.isProxy;
    if (typeof injected !== 'function') {
      return () => false;
    }
    return (value: unknown): boolean => {
      try {
        return injected(value) === true;
      } catch {
        return true;
      }
    };
  }

  /** The clock, guarded: a broken injected clock falls back to the real one rather than throwing. */
  private readNowIso(): string {
    try {
      const clock = this.deps?.nowIso;
      if (typeof clock === 'function') {
        const value: unknown = clock();
        if (isCanonicalIso(value)) {
          return value;
        }
      }
    } catch {
      // fall through to the real clock
    }
    return new Date().toISOString();
  }

  private async readOwnerItemsSafely(isProxy: ProxyDetector): Promise<OwnerItemsReadOutcome> {
    try {
      const reader = this.deps?.ownerItemsRead;
      const method = reader?.readOwnerItems;
      if (typeof method !== 'function') {
        return UNAVAILABLE;
      }
      const raw = await method.call(reader);
      return validatedItemsOutcome(raw, isProxy) ?? UNAVAILABLE;
    } catch {
      return UNAVAILABLE;
    }
  }

  private async readQuestionsSafely(isProxy: ProxyDetector): Promise<OwnerQuestionsReadOutcome> {
    try {
      const reader = this.deps?.ownerItemsRead;
      const method = reader?.readQuestions;
      if (typeof method !== 'function') {
        return UNAVAILABLE;
      }
      const raw = await method.call(reader);
      return validatedQuestionsOutcome(raw, isProxy) ?? UNAVAILABLE;
    } catch {
      return UNAVAILABLE;
    }
  }
}
