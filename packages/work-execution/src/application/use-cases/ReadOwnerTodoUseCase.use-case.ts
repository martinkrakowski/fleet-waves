// Implemented for lane TD2 (the owner to-do list; decisions TD-D1, TD-D2, TD-D4).
/**
 * ReadOwnerTodoUseCase: the `/todo` read model — open owner items plus owner
 * questions no item references (TD-D1), derived by TD1a's entry rule and
 * TD1b's to-do derivation. Before the full board exists (TD-D2) it reads only
 * the owner-item and question stores through OwnerItemsReadPort and reports
 * the lane sources (`plans`, `work-orders`, `runs`) as not read, so
 * `gatesLanes` stays empty and labelled "lanes not read" rather than wrong;
 * TD6 switches the sources without changing the wire shape.
 *
 * Every value crossing a port is untrusted: each request, outcome and nested
 * fact is shown to the injected `isProxy` detector and passed through
 * `snapshotPlainDataRecord` before any property is read, so no getter ever
 * runs and no hostile shape is echoed. A source that is missing, throws, or
 * answers an untrustable outcome is `not-read` with reason `unavailable`; the
 * list is then incomplete, never wrong. Only an unconfigured use case throws.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { OWNER_ITEM_LIMITS } from '@fleet/operator-coordination';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { deriveOwnerEntries } from '../../domain/owner-entries.js';
import { deriveOwnerTodo } from '../../domain/owner-todo.js';
import {
  readBoundedDenseArray,
  snapshotPlainDataRecord,
} from '../../domain/plain-record-reads.js';
import { formatLaneRef, BOARD_OWNER_ITEM_KINDS, SOURCE_READING_REASONS } from '../../domain/work-board-facts.js';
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

/** Code points refused everywhere as format controls: C0, DEL/C1 and bidi/line-separator controls. */
function isForbiddenControlCodePoint(codePoint: number): boolean {
  return (
    codePoint < 0x20 ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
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
 * The question title as the writer's `OwnerQuestion.readText` screens it:
 * bounded single-line plain text, control-free and never secret-shaped (the
 * writer's byte bound is mirrored as its code-point superset above).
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
}

const INVALID_REQUEST: ReadOwnerTodoResult = { outcome: 'refused', reason: 'invalid-request' };
const UNAVAILABLE = { outcome: 'not-read', reason: 'unavailable' } as const;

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
    if (typeof snapped.repository !== 'string' || snapped.repository.length === 0) return null;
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
  const blocks = validatedBlocks(snapped.blocks, OWNER_ITEM_BLOCKS_READ_LIMIT, isProxy);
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

    const itemsOutcome = await this.readOwnerItemsSafely(isProxy);
    const questionsOutcome = await this.readQuestionsSafely(isProxy);

    const items = itemsOutcome.outcome === 'read' ? itemsOutcome.items : [];
    const questions = questionsOutcome.outcome === 'read' ? questionsOutcome.questions : [];
    const sources: SourceReading[] = [
      readingFor('owner-items', itemsOutcome),
      readingFor('questions', questionsOutcome),
      { source: 'plans', repository: null, readAtIso: null, status: 'not-read' },
      { source: 'work-orders', repository: null, readAtIso: null, status: 'not-read' },
      { source: 'runs', repository: null, readAtIso: null, status: 'not-read' },
    ];
    const complete = itemsOutcome.outcome === 'read' && questionsOutcome.outcome === 'read';
    const entries = deriveOwnerEntries(items, questions, [], formatLaneRef);
    const todo = deriveOwnerTodo(entries, { sources, complete, parksWithoutItem: null, questions }, nowIso);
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
