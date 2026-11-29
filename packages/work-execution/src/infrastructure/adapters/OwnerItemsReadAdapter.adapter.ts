// Implemented for lane TD2 (consumer-side read delegation to operator-coordination).
/**
 * OwnerItemsReadAdapter implements OwnerItemsReadPort by delegating
 * in-process to operator-coordination's ListOwnerItemsPort and
 * ListOwnerQuestionsPort, bound by the composition root (the same delegate
 * pattern as OwnerItemsWriteAdapter). The delegate's answer is untrusted: it
 * is shown to the `isProxy` detector, snapshotted through
 * `snapshotPlainDataRecord`, and validated field by field before it is mapped
 * to the board's facts — so no getter ever runs and no hostile shape reaches
 * the use case. A missing delegate refuses `not-configured`; an untrustable
 * answer is `unavailable` — never a guess, never a throw. A `listed` answer
 * whose `truncated` is not exactly `false` is unavailable: a truncated list
 * must never read as complete. The free text the board renders verbatim — an
 * owner-item subject and a question title — is screened like the supplier's
 * own writers screen it: bounded single-line plain text with no control code
 * points and no secret shape; a record carrying such a value is malformed and
 * reads as `unavailable`, never as a fact to emit. A delegate call is waited
 * for at most `OWNER_ITEMS_READ_DELEGATE_DEADLINE_MS` (overridable per
 * adapter); a call that never settles is a timed-out refusal (`unavailable`),
 * never a hang.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

import {
  LIST_OWNER_ITEMS_LIMIT,
  OWNER_ITEM_LIMITS,
  type ListOwnerItemsPort,
  type ListOwnerQuestionsPort,
} from '@fleet/operator-coordination';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { BOARD_OWNER_ITEM_KINDS } from '../../domain/work-board-facts.js';
import type {
  BoardBlockFact,
  BoardOwnerItemFact,
  BoardOwnerItemKind,
  BoardOwnerItemRefFact,
  BoardQuestionFact,
} from '../../domain/work-board-facts.js';
import { OWNER_QUESTIONS_READ_LIMIT } from '../../application/ports/out/OwnerItemsReadPort.out-port.js';
import type {
  OwnerItemsReadOutcome,
  OwnerItemsReadPort,
  OwnerQuestionsReadOutcome,
} from '../../application/ports/out/OwnerItemsReadPort.out-port.js';

/** Supplier-side delegates; the composition root binds the real use cases. */
export interface OwnerItemsReadDelegate {
  readonly listOwnerItems?: ListOwnerItemsPort['listOwnerItems'];
  readonly listOwnerQuestions?: ListOwnerQuestionsPort['listOwnerQuestions'];
}

export interface OwnerItemsReadOptions {
  /** Detects a Proxy before any property read; tests inject `util.types.isProxy`. */
  readonly isProxy?: (value: unknown) => boolean;
  /**
   * The delegate call's deadline in milliseconds. Overrides
   * `OWNER_ITEMS_READ_DELEGATE_DEADLINE_MS` only with a positive safe integer;
   * anything else falls back to the default, never to an unbounded wait.
   */
  readonly delegateDeadlineMs?: number;
}

/**
 * A delegate call is waited for at most this long; past it the call is a
 * timed-out `unavailable` refusal, never a hang.
 */
export const OWNER_ITEMS_READ_DELEGATE_DEADLINE_MS = 15_000 as const;

const NOT_CONFIGURED_ITEMS: OwnerItemsReadOutcome = { outcome: 'not-read', reason: 'not-configured' };
const NOT_CONFIGURED_QUESTIONS: OwnerQuestionsReadOutcome = { outcome: 'not-read', reason: 'not-configured' };
const UNAVAILABLE_ITEMS: OwnerItemsReadOutcome = { outcome: 'not-read', reason: 'unavailable' };
const UNAVAILABLE_QUESTIONS: OwnerQuestionsReadOutcome = { outcome: 'not-read', reason: 'unavailable' };

const OWNER_ITEM_STATES = ['open', 'closed', 'withdrawn'] as const;
const QUESTION_STATES = ['open', 'answered', 'rejected', 'expired', 'acknowledged'] as const;
const BLOCK_KINDS = ['plan', 'pr', 'lane', 'work-order'] as const;
const ANSWER_SHAPES = ['accept', 'reject', 'answer'] as const;

/** The owner item record's own keys (the supplier's serializable snapshot). */
const ITEM_RECORD_KEYS = [
  'version', 'itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso',
  'createdBy', 'state', 'resolution', 'withdrawal', 'history',
] as const;
/** The fields a mapped item fact needs on the record; the rest are read by nobody here. */
const ITEM_RECORD_REQUIRED_KEYS = ['itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso', 'state'] as const;

/** The owner question record's own keys, including the optional tail keys. */
const QUESTION_RECORD_KEYS = [
  'questionId', 'revision', 'askedBy', 'title', 'body', 'options', 'recommendation', 'doorKind',
  'linkedRequestId', 'blocks', 'state', 'askedAt', 'expiresAt', 'answer', 'acknowledgement',
  'schemaVersion', 'audience', 'idempotencyKey',
] as const;
/** The fields a mapped question fact needs on the record. */
const QUESTION_RECORD_REQUIRED_KEYS = ['questionId', 'title', 'state', 'askedAt', 'blocks', 'answer'] as const;

/** The answer record's own keys, including the optional `actor` tail key. */
const ANSWER_RECORD_KEYS = [
  'shape', 'optionId', 'text', 'reason', 'questionRevision', 'answeredVia', 'answeredAt', 'sessionId', 'actor',
] as const;

type ProxyDetector = (value: unknown) => boolean;

/**
 * The deadline guard, the `withDelegateDeadline` pattern of
 * `ActionAuthorizationAdapter`: the call's own answer, or a rejection once it
 * runs past `deadlineMs`, so a delegate whose promise never settles cannot
 * hang the adapter. The timer is always cleared, and the losing promise's
 * later rejection is handled by the race, so nothing is left dangling.
 */
async function withDelegateDeadline<T>(call: () => Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('delegate call exceeded its deadline')), deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The delegate deadline, defaulted the same bounded way as the authorization adapter. */
function delegateDeadlineMs(options: OwnerItemsReadOptions | undefined): number {
  const value = options?.delegateDeadlineMs;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : OWNER_ITEMS_READ_DELEGATE_DEADLINE_MS;
}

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

/** True when the snapshot's own keys all sit in `allowed`. */
function hasAllowedKeys(snapped: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(snapped).every((key) => allowed.includes(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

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
  if ([...text].length > maxCodePoints) {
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
function isOwnerItemSubject(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && isPlainBoundedText(value, OWNER_ITEM_LIMITS.subjectChars);
}

/**
 * The question title as the writer's `OwnerQuestion.readText` screens it:
 * bounded single-line plain text, control-free and never secret-shaped (the
 * writer's byte bound is mirrored as its code-point superset above).
 */
function isQuestionTitle(value: unknown): value is string {
  return typeof value === 'string' && isPlainBoundedText(value, QUESTION_TITLE_MAX_CODE_POINTS);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** One validated block record, rebuilt as plain data. */
function validatedBlock(value: unknown, isProxy: ProxyDetector): BoardBlockFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ['kind', 'ref'])) {
    return null;
  }
  if (!(BLOCK_KINDS as readonly string[]).includes(snapped.kind as string)) {
    return null;
  }
  if (typeof snapped.ref !== 'string' || snapped.ref.length === 0) {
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

/** One validated ref record, rebuilt as the board's ref fact. */
function validatedRef(value: unknown, isProxy: ProxyDetector): BoardOwnerItemRefFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null) {
    return null;
  }
  if (snapped.kind === 'pr') {
    if (!hasExactKeys(snapped, ['kind', 'repository', 'number'])) return null;
    if (!isNonEmptyString(snapped.repository) || !isNonNegativeSafeInteger(snapped.number)) return null;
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

function validatedRefs(value: unknown, isProxy: ProxyDetector): readonly BoardOwnerItemRefFact[] | null {
  const elements = denseElements(value, OWNER_ITEM_LIMITS.refs, isProxy);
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

/** One validated owner-item record, mapped to the board's fact. */
function validatedItemFact(value: unknown, isProxy: ProxyDetector): BoardOwnerItemFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasAllowedKeys(snapped, ITEM_RECORD_KEYS)) {
    return null;
  }
  if (!ITEM_RECORD_REQUIRED_KEYS.every((key) => Object.hasOwn(snapped, key))) {
    return null;
  }
  if (!isNonEmptyString(snapped.itemId) || typeof snapped.projectId !== 'string') {
    return null;
  }
  if (!(BOARD_OWNER_ITEM_KINDS as readonly string[]).includes(snapped.kind as string)) {
    return null;
  }
  // The subject is rendered verbatim by every board surface: a value the
  // supplier's own writers refuse (secret-shaped, control-bearing, over-long
  // or blank) is a malformed record, never a fact to emit.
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
  const blocks = validatedBlocks(snapped.blocks, OWNER_ITEM_LIMITS.blocks, isProxy);
  if (refs === null || blocks === null) {
    return null;
  }
  return {
    itemId: snapped.itemId,
    projectId: snapped.projectId,
    kind: snapped.kind as BoardOwnerItemKind,
    subject: snapped.subject as string | null,
    refs,
    blocks,
    createdAtIso: snapped.createdAtIso,
    state: snapped.state as BoardOwnerItemFact['state'],
  };
}

/** One validated entry of a `listed` answer, mapped to the board's fact. */
function validatedEntry(value: unknown, isProxy: ProxyDetector): BoardOwnerItemFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ['item', 'revision', 'gating', 'gatedBlocks'])) {
    return null;
  }
  if (!isNonNegativeSafeInteger(snapped.revision) || typeof snapped.gating !== 'boolean') {
    return null;
  }
  const gatedBlocks = validatedBlocks(snapped.gatedBlocks, OWNER_ITEM_LIMITS.blocks, isProxy);
  if (gatedBlocks === null) {
    return null;
  }
  return validatedItemFact(snapped.item, isProxy);
}

/** One validated answer record, mapped to the board's shape-and-presence fact. */
function validatedAnswerFact(value: unknown, isProxy: ProxyDetector): BoardQuestionFact['answer'] | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasAllowedKeys(snapped, ANSWER_RECORD_KEYS)) {
    return null;
  }
  if (!['shape', 'optionId', 'text'].every((key) => Object.hasOwn(snapped, key))) {
    return null;
  }
  if (!(ANSWER_SHAPES as readonly string[]).includes(snapped.shape as string)) {
    return null;
  }
  if (snapped.optionId !== null && typeof snapped.optionId !== 'string') {
    return null;
  }
  if (snapped.text !== null && typeof snapped.text !== 'string') {
    return null;
  }
  return {
    shape: snapped.shape as 'accept' | 'reject' | 'answer',
    hasOption: typeof snapped.optionId === 'string',
    hasText: typeof snapped.text === 'string',
  };
}

/** One validated owner-question record, mapped to the board's fact. */
function validatedQuestionFact(value: unknown, isProxy: ProxyDetector): BoardQuestionFact | null {
  const snapped = snap(value, isProxy);
  if (snapped === null || !hasAllowedKeys(snapped, QUESTION_RECORD_KEYS)) {
    return null;
  }
  if (!QUESTION_RECORD_REQUIRED_KEYS.every((key) => Object.hasOwn(snapped, key))) {
    return null;
  }
  if (!isNonEmptyString(snapped.questionId) || !isQuestionTitle(snapped.title)) {
    return null;
  }
  if (!(QUESTION_STATES as readonly string[]).includes(snapped.state as string)) {
    return null;
  }
  if (!isCanonicalIso(snapped.askedAt)) {
    return null;
  }
  const blocks = validatedBlocks(snapped.blocks, OWNER_ITEM_LIMITS.blocks, isProxy);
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
    askedAtIso: snapped.askedAt,
    blocks,
    answer,
  };
}

export class OwnerItemsReadAdapter implements OwnerItemsReadPort {
  private readonly delegate: OwnerItemsReadDelegate | undefined;
  private readonly nowIso: () => string;
  private readonly isProxy: ProxyDetector;
  private readonly deadlineMs: number;

  constructor(
    delegate?: OwnerItemsReadDelegate,
    nowIso: () => string = () => new Date().toISOString(),
    options?: OwnerItemsReadOptions,
  ) {
    this.delegate = delegate;
    this.nowIso = nowIso;
    const injected = options?.isProxy;
    this.isProxy =
      typeof injected === 'function'
        ? (value: unknown): boolean => {
            try {
              return injected(value) === true;
            } catch {
              return true;
            }
          }
        : () => false;
    this.deadlineMs = delegateDeadlineMs(options);
  }

  async readOwnerItems(): Promise<OwnerItemsReadOutcome> {
    const listOwnerItems = this.delegate?.listOwnerItems;
    if (typeof listOwnerItems !== 'function') {
      return NOT_CONFIGURED_ITEMS;
    }
    const readAtIso = this.readNowIso();
    let raw: unknown;
    try {
      raw = await withDelegateDeadline(() => Promise.resolve(listOwnerItems({ state: 'open' })), this.deadlineMs);
    } catch {
      return UNAVAILABLE_ITEMS;
    }
    const snapped = snap(raw, this.isProxy);
    if (snapped === null || snapped.outcome !== 'listed') {
      return UNAVAILABLE_ITEMS;
    }
    if (!hasExactKeys(snapped, ['outcome', 'items', 'truncated'])) {
      return UNAVAILABLE_ITEMS;
    }
    // Strict rule: a truncated, omitted or non-boolean `truncated` never reads
    // as a complete list.
    if (snapped.truncated !== false) {
      return UNAVAILABLE_ITEMS;
    }
    const elements = denseElements(snapped.items, LIST_OWNER_ITEMS_LIMIT, this.isProxy);
    if (elements === null) {
      return UNAVAILABLE_ITEMS;
    }
    const items: BoardOwnerItemFact[] = [];
    for (const element of elements) {
      const fact = validatedEntry(element, this.isProxy);
      if (fact === null) {
        return UNAVAILABLE_ITEMS;
      }
      items.push(fact);
    }
    return { outcome: 'read', readAtIso, items };
  }

  async readQuestions(): Promise<OwnerQuestionsReadOutcome> {
    const listOwnerQuestions = this.delegate?.listOwnerQuestions;
    if (typeof listOwnerQuestions !== 'function') {
      return NOT_CONFIGURED_QUESTIONS;
    }
    const readAtIso = this.readNowIso();
    let raw: unknown;
    try {
      raw = await withDelegateDeadline(() => Promise.resolve(listOwnerQuestions({})), this.deadlineMs);
    } catch {
      return UNAVAILABLE_QUESTIONS;
    }
    const snapped = snap(raw, this.isProxy);
    if (snapped === null || !hasExactKeys(snapped, ['questions'])) {
      return UNAVAILABLE_QUESTIONS;
    }
    const elements = denseElements(snapped.questions, OWNER_QUESTIONS_READ_LIMIT, this.isProxy);
    if (elements === null) {
      return UNAVAILABLE_QUESTIONS;
    }
    const questions: BoardQuestionFact[] = [];
    for (const element of elements) {
      const fact = validatedQuestionFact(element, this.isProxy);
      if (fact === null) {
        return UNAVAILABLE_QUESTIONS;
      }
      questions.push(fact);
    }
    return { outcome: 'read', readAtIso, questions };
  }

  private readNowIso(): string {
    try {
      return this.nowIso();
    } catch {
      return new Date().toISOString();
    }
  }
}
