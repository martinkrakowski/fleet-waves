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
 * must never read as complete. Closed questions (`isClosedQuestion`) are
 * validated like every other record and then left out of the answer: nothing
 * reads them, and the store keeps every one. The free text the board renders verbatim — an
 * owner-item subject and a question title — is screened like the supplier's
 * own writers screen it. An owner-item subject is bounded single-line plain
 * text with no control code points and no secret shape; a record carrying
 * anything else reads as `unavailable`. A question title is stored under a
 * wider rule (`storedTitleFact`): one the writer accepts but that is not plain
 * shows as `FALLBACK_QUESTION_TITLE`, and the stored text goes nowhere. A
 * question id and its block refs are passed on as stored, because an answer
 * names the question by them; a surface that cannot render them safely screens
 * them itself. The question read walks the supplier's paged delegate in
 * bounded slices (`OWNER_QUESTIONS_PAGE_SIZE`) under one shared deadline and
 * the `OWNER_QUESTIONS_READ_LIMIT` total-record cap, refusing a refused,
 * malformed, non-advancing or cycling page as `unavailable`. A delegate call
 * is waited
 * for at most `OWNER_ITEMS_READ_DELEGATE_DEADLINE_MS` (overridable per
 * adapter); a call that never settles is a timed-out refusal (`unavailable`),
 * never a hang.
 */

import {
  MAX_FACT_STRING_LENGTH,
  QUESTION_TITLE_MAX_CODE_POINTS,
  isNonEmptyString,
  isOwnerItemSubject,
  isQuestionTitle,
} from '../../application/use-cases/ReadOwnerTodoUseCase.use-case.js';
import {
  LIST_OWNER_ITEMS_LIMIT,
  OWNER_ITEM_LIMITS,
  OWNER_QUESTION_MAX_BLOCKS,
  OWNER_QUESTION_TITLE_MAX_BYTES,
  type ListOwnerItemsPort,
  type ListOwnerQuestionsPort,
} from '@fleet/operator-coordination';
import { containsSecretShape, snapshotPlainData } from '@fleet/shared';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { FALLBACK_QUESTION_TITLE, isClosedQuestion } from '../../domain/owner-entries.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { BOARD_OWNER_ITEM_KINDS } from '../../domain/work-board-facts.js';
import type {
  BoardBlockFact,
  BoardOwnerItemFact,
  BoardOwnerItemKind,
  BoardOwnerItemRefFact,
  BoardQuestionFact,
} from '../../domain/work-board-facts.js';
import { OWNER_QUESTIONS_PAGE_SIZE, OWNER_QUESTIONS_READ_LIMIT } from '../../application/ports/out/OwnerItemsReadPort.out-port.js';
import type {
  AwaitedMerge,
  AwaitedMergesReader,
  AwaitedMergesReadOutcome,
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

/**
 * The owner item record's own keys (the supplier's serializable snapshot).
 * `finding`, `options` and `recommendation` are the supplier's optional tail:
 * they are allowed, never required, and are deliberately not put on the board
 * fact. Without them here, one item carrying a finding would make the whole
 * to-do list unavailable.
 */
const ITEM_RECORD_KEYS = [
  'version', 'itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso',
  'createdBy', 'state', 'resolution', 'withdrawal', 'history',
  'finding', 'options', 'recommendation',
] as const;
/** The fields a mapped item fact needs on the record; the rest are read by nobody here. */
const ITEM_RECORD_REQUIRED_KEYS = ['itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdAtIso', 'state'] as const;

/** The owner question record's own keys, including the optional tail keys. */
const QUESTION_RECORD_KEYS = [
  'questionId', 'revision', 'askedBy', 'title', 'body', 'options', 'recommendation', 'doorKind',
  'linkedRequestId', 'blocks', 'state', 'askedAt', 'expiresAt', 'answer', 'acknowledgement',
  'schemaVersion', 'audience', 'idempotencyKey', 'defaultAnswer',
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

function isBoundedString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FACT_STRING_LENGTH;
}

export { QUESTION_TITLE_MAX_CODE_POINTS };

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
  if (!isNonEmptyString(snapped.itemId) || !isBoundedString(snapped.projectId)) {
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

/**
 * The title to show for a stored one, or null when the writer cannot have
 * stored it: not a string, blank, over its byte bound or secret-shaped.
 */
function storedTitleFact(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > OWNER_QUESTION_TITLE_MAX_BYTES || value.trim() === '') {
    return null;
  }
  if (new TextEncoder().encode(value).byteLength > OWNER_QUESTION_TITLE_MAX_BYTES || containsSecretShape(value)) {
    return null;
  }
  return isQuestionTitle(value) ? value : FALLBACK_QUESTION_TITLE;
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
  const title = storedTitleFact(snapped.title);
  if (!isNonEmptyString(snapped.questionId) || title === null) {
    return null;
  }
  if (!(QUESTION_STATES as readonly string[]).includes(snapped.state as string)) {
    return null;
  }
  if (!isCanonicalIso(snapped.askedAt)) {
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
    title,
    state: snapped.state as BoardQuestionFact['state'],
    askedAtIso: snapped.askedAt,
    blocks,
    answer,
  };
}

/**
 * The most nodes one stored question may hold: the writer caps a record's JSON
 * text, so blocks of three nodes each are its densest content, plus room for the
 * record's other fields.
 */
const QUESTION_RECORD_MAX_NODES = 3 * OWNER_QUESTION_MAX_BLOCKS + 64;

/**
 * The explicit bounds one page response is snapshotted under: a page of at
 * most `OWNER_QUESTIONS_PAGE_SIZE` records, each record's own shape bounded by
 * the writer's limits.
 */
const QUESTION_PAGE_SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 16,
  maxKeys: 128,
  // The envelope's `questions` array may carry a full page of
  // `OWNER_QUESTIONS_PAGE_SIZE` records, while a record's `blocks` array has
  // its own writer cap; the snapshot must admit both, and each array is still
  // bounded separately by its own validator.
  maxArrayLength: Math.max(OWNER_QUESTIONS_PAGE_SIZE, OWNER_QUESTION_MAX_BLOCKS),
  maxNodes: OWNER_QUESTIONS_PAGE_SIZE * QUESTION_RECORD_MAX_NODES,
  maxStringLength: 16_384,
});

/** The most characters a page cursor may carry (the supplier's own cursor bound). */
const QUESTION_CURSOR_MAX_LENGTH = 256 as const;

/** A page cursor: a bounded, non-blank string, or exactly null to stop. */
function isQuestionCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= QUESTION_CURSOR_MAX_LENGTH && value.trim() !== '';
}

/** One snapshotted and validated page envelope: its records and its stop cursor. */
interface ValidatedQuestionPage {
  readonly questions: readonly unknown[];
  readonly nextBefore: string | null;
}

/**
 * Snapshots a page response ONCE through `snapshotPlainData` and validates the
 * page envelope field by field. Any `refused` page outcome, missing `page`,
 * unexpected shape or hostile value reads as untrustable (null), never as data.
 */
function validatedQuestionPage(raw: unknown, isProxy: ProxyDetector): ValidatedQuestionPage | null {
  const snapshot = snapshotPlainData(raw, isProxy, QUESTION_PAGE_SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const snapped = snap(snapshot.value, isProxy);
  if (snapped === null || !hasExactKeys(snapped, ['questions', 'page'])) {
    return null;
  }
  const page = snap(snapped.page, isProxy);
  if (page === null || !hasExactKeys(page, ['outcome', 'nextBefore']) || page.outcome !== 'page') {
    return null;
  }
  if (page.nextBefore !== null && !isQuestionCursor(page.nextBefore)) {
    return null;
  }
  const elements = denseElements(snapped.questions, OWNER_QUESTIONS_PAGE_SIZE, isProxy);
  return elements === null ? null : { questions: elements, nextBefore: page.nextBefore };
}

/** The page request for `before`: bounded first page, then the cursor page. */
function questionPageRequest(before: string | undefined): { limit: number; before?: string } {
  return before === undefined ? { limit: OWNER_QUESTIONS_PAGE_SIZE } : { limit: OWNER_QUESTIONS_PAGE_SIZE, before };
}

/** Requests one page under the remaining shared deadline and validates its envelope. */
async function readQuestionPage(
  listOwnerQuestions: NonNullable<OwnerItemsReadDelegate['listOwnerQuestions']>,
  before: string | undefined,
  remainingMs: number,
  isProxy: ProxyDetector,
): Promise<ValidatedQuestionPage | null> {
  let raw: unknown;
  try {
    raw = await withDelegateDeadline(
      () => Promise.resolve(listOwnerQuestions(questionPageRequest(before))),
      remainingMs,
    );
  } catch {
    return null;
  }
  return validatedQuestionPage(raw, isProxy);
}

/**
 * Validates every record of one page, appends the non-closed facts to
 * `questions`, and returns the new total seen (closed records included), or
 * null when any record is malformed.
 */
function collectQuestionPage(
  page: ValidatedQuestionPage,
  totalSeen: number,
  questions: BoardQuestionFact[],
  isProxy: ProxyDetector,
): number | null {
  let seen = totalSeen;
  for (const element of page.questions) {
    const fact = validatedQuestionFact(element, isProxy);
    if (fact === null) {
      return null;
    }
    seen += 1;
    if (!isClosedQuestion(fact)) {
      questions.push(fact);
    }
  }
  return seen;
}

/** True when a continuing page is non-empty, advances to a new cursor and leaves headroom. */
function continuesQuestionWalk(
  nextBefore: string,
  pageLength: number,
  totalSeen: number,
  seenCursors: ReadonlySet<string>,
): boolean {
  return totalSeen < OWNER_QUESTIONS_READ_LIMIT
    && pageLength > 0
    && !seenCursors.has(nextBefore);
}

/** The most pages of merge items one read takes; what lies past them is reported, never dropped in silence. */
const AWAITED_MERGE_PAGES = 10;

/** One listed page: each element beside its mapped fact; null when any part cannot be trusted. */
function validatedPage(
  raw: unknown,
  isProxy: ProxyDetector,
): { readonly entries: readonly { readonly fact: BoardOwnerItemFact; readonly element: unknown }[]; readonly truncated: boolean } | null {
  const snapped = snap(raw, isProxy);
  if (snapped === null || snapped.outcome !== 'listed' || !hasExactKeys(snapped, ['outcome', 'items', 'truncated'])) {
    return null;
  }
  const elements = denseElements(snapped.items, LIST_OWNER_ITEMS_LIMIT, isProxy);
  if (elements === null || typeof snapped.truncated !== 'boolean') {
    return null;
  }
  const entries: { fact: BoardOwnerItemFact; element: unknown }[] = [];
  for (const element of elements) {
    const fact = validatedEntry(element, isProxy);
    if (fact === null) {
      return null;
    }
    entries.push({ fact, element });
  }
  return { entries, truncated: snapped.truncated };
}

/** True when the listed item is closed because its pull request was closed without a merge. */
function closedWithoutMerge(element: unknown, isProxy: ProxyDetector): boolean {
  const item = snap(snap(element, isProxy)?.item, isProxy);
  return snap(item?.resolution, isProxy)?.kind === 'pr-closed';
}

export class OwnerItemsReadAdapter implements OwnerItemsReadPort, AwaitedMergesReader {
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
    let raw: unknown;
    try {
      const delegate = this.delegate;
      const listOwnerItems = delegate?.listOwnerItems;
      if (typeof listOwnerItems !== 'function') {
        return NOT_CONFIGURED_ITEMS;
      }
      raw = await withDelegateDeadline(() => Promise.resolve(listOwnerItems({ state: 'open' })), this.deadlineMs);
    } catch {
      return UNAVAILABLE_ITEMS;
    }
    const readAtIso = this.readNowIso();
    const page = validatedPage(raw, this.isProxy);
    // Strict rule: a truncated, omitted or non-boolean `truncated` never reads
    // as a complete list.
    if (page === null || page.truncated) {
      return UNAVAILABLE_ITEMS;
    }
    return { outcome: 'read', readAtIso, items: page.entries.map(({ fact }) => fact) };
  }

  async readAwaitedMerges({ closedSinceIso }: { readonly closedSinceIso: string }): Promise<AwaitedMergesReadOutcome> {
    const listOwnerItems = this.delegate?.listOwnerItems;
    if (typeof listOwnerItems !== 'function') {
      return { outcome: 'not-read', reason: 'not-configured' };
    }
    const awaited: AwaitedMerge[] = [];
    let complete = true;
    try {
      for (const filter of [{ state: 'open' }, { state: 'closed', leftSinceIso: closedSinceIso }] as const) {
        const facts: BoardOwnerItemFact[] = [];
        let more = true;
        for (let page = 0; more && page < AWAITED_MERGE_PAGES; page += 1) {
          const request = { ...filter, kind: 'merge' as const, offset: page * LIST_OWNER_ITEMS_LIMIT };
          const read = validatedPage(
            await withDelegateDeadline(() => Promise.resolve(listOwnerItems(request)), this.deadlineMs),
            this.isProxy,
          );
          if (read === null) {
            return { outcome: 'not-read', reason: 'unavailable' };
          }
          const wanted = read.entries.filter(({ element }) => filter.state === 'open' || closedWithoutMerge(element, this.isProxy));
          facts.push(...wanted.map(({ fact }) => fact));
          more = read.truncated;
        }
        complete = complete && !more;
        facts.sort((left, right) => Date.parse(left.createdAtIso) - Date.parse(right.createdAtIso));
        for (const { projectId, refs } of facts) {
          for (const ref of refs) {
            if (ref.kind === 'pr') awaited.push({ projectId, repository: ref.repository, number: ref.number });
          }
        }
      }
    } catch {
      return { outcome: 'not-read', reason: 'unavailable' };
    }
    return { outcome: 'read', awaited, complete };
  }

  async readQuestions(): Promise<OwnerQuestionsReadOutcome> {
    let listOwnerQuestions: OwnerItemsReadDelegate['listOwnerQuestions'];
    try {
      listOwnerQuestions = this.delegate?.listOwnerQuestions;
    } catch {
      // A delegate whose method accessor throws is untrustable, not unbound.
      return UNAVAILABLE_QUESTIONS;
    }
    if (typeof listOwnerQuestions !== 'function') {
      return NOT_CONFIGURED_QUESTIONS;
    }
    const readAtIso = this.readNowIso();
    // One shared deadline across every page: a slow or never-settling page
    // spends the whole budget, never extends it.
    const deadlineAt = Date.now() + this.deadlineMs;
    const seenCursors = new Set<string>();
    const questions: BoardQuestionFact[] = [];
    let totalSeen = 0;
    let before: string | undefined;
    // The supplier may answer fewer records than asked for on any page, so the
    // walk counts records, not pages: every continuing page adds at least one,
    // which ends it within `OWNER_QUESTIONS_READ_LIMIT` pages.
    for (;;) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        return UNAVAILABLE_QUESTIONS;
      }
      const validated = await readQuestionPage(listOwnerQuestions, before, remaining, this.isProxy);
      if (validated === null) {
        return UNAVAILABLE_QUESTIONS;
      }
      const seen = collectQuestionPage(validated, totalSeen, questions, this.isProxy);
      if (seen === null || seen > OWNER_QUESTIONS_READ_LIMIT) {
        return UNAVAILABLE_QUESTIONS;
      }
      totalSeen = seen;
      const nextBefore = validated.nextBefore;
      if (nextBefore === null) {
        return { outcome: 'read', readAtIso, questions };
      }
      // A continuing page must carry records, must advance past a cursor the
      // walk has not already requested, and must leave bound headroom.
      if (!continuesQuestionWalk(nextBefore, validated.questions.length, totalSeen, seenCursors)) {
        return UNAVAILABLE_QUESTIONS;
      }
      seenCursors.add(nextBefore);
      before = nextBefore;
    }
  }

  private readNowIso(): string {
    try {
      const value: unknown = this.nowIso();
      if (isCanonicalIso(value)) {
        return value;
      }
    } catch {
      // fall through to the real clock
    }
    return new Date().toISOString();
  }
}
