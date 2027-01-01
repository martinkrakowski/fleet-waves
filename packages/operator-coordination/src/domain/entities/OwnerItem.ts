// @generated entity stub — refined for lane WB3a-1.
/**
 * OwnerItem is a pure domain aggregate for one entry on the owner's to-do on
 * the work board (plan §3.3): a merge, secret, decision, backup or other
 * item with typed refs, OwnerQuestion-shaped blocks and an optional plain-text
 * subject. It is its own aggregate — never a CoordinationKind — and grants
 * nothing. Validation and transitions return a result
 * (`{ success: true, value } | { success: false, error, code }`), never
 * throw, and never echo an input value; secret-shaped text is refused.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, repositoryKey, sameRepository } from '@fleet/shared';
import { plainArrayCopy, readPlainObject, readPlainObjectWithOptional } from '../record-input.js';
import {
  OWNER_ITEM_GATING_KINDS,
  OWNER_ITEM_OWNER_CLOSABLE_KINDS,
  OwnerItemKind,
} from '../value-objects/OwnerItemKind.vo.js';
import type { OwnerItemKindValue } from '../value-objects/OwnerItemKind.vo.js';
import {
  OWNER_ITEM_DECISION_ID_PATTERN,
  OWNER_ITEM_LANE_ID_PATTERN,
  OWNER_ITEM_LIMITS,
  OWNER_ITEM_PLAN_ID_PATTERN,
  OWNER_ITEM_PROJECT_ID_PATTERN,
  OWNER_ITEM_RESOLUTION_KINDS,
  OWNER_ITEM_RESOLUTIONS_BY_KIND,
  OWNER_ITEM_STATES,
  OWNER_ITEM_WITHDRAW_REASONS,
} from '../owner-item-records.js';
import type {
  OwnerItemBlockRecord,
  OwnerItemDoneVia,
  OwnerItemHistoryEntryRecord,
  OwnerItemRecord,
  OwnerItemRefRecord,
  OwnerItemResolutionKind,
  OwnerItemResolutionRecord,
  OwnerItemState,
  OwnerItemWithdrawalRecord,
  OwnerItemWithdrawReason,
} from '../owner-item-records.js';

export type OwnerItemRefusalCode = 'invalid' | 'kind' | 'state' | 'source' | 'no-choice' | 'clock';
export type OwnerItemResult =
  | { readonly success: true; readonly value: OwnerItem }
  | { readonly success: false; readonly error: Error; readonly code: OwnerItemRefusalCode };

const RECORD_REQUIRED_KEYS: readonly string[] = [
  'version',
  'itemId',
  'projectId',
  'kind',
  'subject',
  'refs',
  'blocks',
  'createdAtIso',
  'createdBy',
  'state',
  'resolution',
  'withdrawal',
  'history',
];

/** Allowed on a record, never required, never defaulted. */
const OPTIONAL_KEYS: readonly string[] = ['finding', 'options', 'recommendation'];

const RECORD_KEYS: readonly string[] = [...RECORD_REQUIRED_KEYS, ...OPTIONAL_KEYS];

const OPEN_KEYS: readonly string[] = ['itemId', 'projectId', 'kind', 'subject', 'refs', 'blocks', 'createdBy'];

const OPEN_ALLOWED_KEYS: readonly string[] = [...OPEN_KEYS, ...OPTIONAL_KEYS];

const REF_ALLOWED_KEYS: readonly string[] = [
  'kind',
  'repository',
  'number',
  'planId',
  'laneId',
  'id',
  'decisionId',
];

const RESOLUTION_ALLOWED_KEYS: readonly string[] = [
  'kind',
  'observedAtIso',
  'questionId',
  'answeredAtIso',
  'planRevision',
  'atIso',
  'via',
  'by',
];

const PR_NUMBER_PATTERN = /^[1-9][0-9]*$/;

function fail(message: string): OwnerItemResult {
  return { success: false, error: new Error(message), code: 'invalid' };
}

function unreadableInputResult(): OwnerItemResult {
  return { success: false, error: new Error('OwnerItem input could not be read'), code: 'invalid' };
}

function isSecretShaped(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
}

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

/**
 * The direction marks and the byte order mark. A new item may not carry one in
 * its text; a stored item that does is still read and kept as it is.
 */
const TEXT_MARK_PATTERN = /[\u061c\u200e\u200f\ufeff]/u;
const UNSHOWN_TEXT = '(text not shown)';

function hasTextMark(value: unknown): boolean {
  return typeof value === 'string' && TEXT_MARK_PATTERN.test(value);
}

/**
 * A stored text as it is shown: without its marks. When nothing is left to
 * show, or what is left is secret-shaped, a fixed text stands in for it.
 */
function readableText(text: string): string {
  if (!hasTextMark(text)) {
    return text;
  }
  const stripped = text.replace(new RegExp(TEXT_MARK_PATTERN, 'gu'), '');
  return stripped.trim() === '' || isSecretShaped(stripped) ? UNSHOWN_TEXT : stripped;
}

/** The text fields of a record or of its optional fields, the absent ones included. */
function itemTexts(subject: unknown, optional: OwnerItemOptionalFields): readonly unknown[] {
  return [subject, optional.finding, optional.recommendation, ...(optional.options ?? [])];
}

/**
 * The record as it is returned or listed, every text field without its marks.
 * For output only: the stored record keeps its texts as they are. A record
 * with no mark is returned as it is.
 */
export function shownOwnerItem(record: OwnerItemRecord): OwnerItemRecord {
  if (!itemTexts(record.subject, record).some(hasTextMark)) {
    return record;
  }
  const { subject, finding, options, recommendation } = record;
  return {
    ...record,
    subject: subject === null ? null : readableText(subject),
    ...(finding === undefined ? {} : { finding: readableText(finding) }),
    ...(options === undefined ? {} : { options: options.map(readableText) }),
    ...(recommendation === undefined ? {} : { recommendation: readableText(recommendation) }),
  };
}

/** The refusal of a new item whose text carries a mark, or null. It never echoes the text. */
export function newTextMarkError(record: OwnerItemRecord): string | null {
  return itemTexts(record.subject, record).some(hasTextMark)
    ? 'OwnerItem text must not carry a direction mark or a byte order mark'
    : null;
}

function idFieldError(field: string, value: unknown): string | null {
  if (typeof value !== 'string') {
    return `OwnerItem ${field} must be a non-empty id of at most 256 bytes`;
  }
  if (isSecretShaped(value)) {
    return `OwnerItem ${field} contains a secret-shaped value and was refused`;
  }
  if (value.trim() === '') {
    return `OwnerItem ${field} must be a non-empty id of at most 256 bytes`;
  }
  if (new TextEncoder().encode(value).byteLength > OWNER_ITEM_LIMITS.idBytes) {
    return `OwnerItem ${field} must be a non-empty id of at most 256 bytes`;
  }
  for (const char of value) {
    const codePoint = char.codePointAt(0) as number;
    if (codePoint <= 0x20 || isForbiddenControlCodePoint(codePoint) || /\s/u.test(char)) {
      return `OwnerItem ${field} must be a non-empty id of at most 256 bytes`;
    }
  }
  return null;
}

/**
 * The shared check for one bounded single-line plain-text field: a string,
 * not blank, at most `maxChars` code points, with no forbidden control code
 * point and no secret shape. The refusal names the field and the bound only,
 * never the value; `field` is a fixed name chosen by the caller.
 */
function boundedTextError(field: string, value: unknown, maxChars: number): string | null {
  const message = `OwnerItem ${field} must be single-line plain text of at most ${maxChars} characters`;
  if (typeof value !== 'string') {
    return message;
  }
  if (isSecretShaped(value)) {
    return `OwnerItem ${field} contains a secret-shaped value and was refused`;
  }
  if (value.trim() === '' || [...value].length > maxChars) {
    return message;
  }
  for (const char of value) {
    if (isForbiddenControlCodePoint(char.codePointAt(0) as number)) {
      return message;
    }
  }
  return null;
}

function subjectErrorValue(subject: unknown, kind: OwnerItemKindValue): string | null {
  if (kind === 'other' && (subject === null || subject === undefined)) {
    return 'OwnerItem other requires a subject';
  }
  if (subject === null) {
    return null;
  }
  return boundedTextError('subject', subject, OWNER_ITEM_LIMITS.subjectChars);
}

/** The optional fields of a record; an absent one has no key. */
interface OwnerItemOptionalFields {
  readonly finding?: string;
  readonly options?: readonly string[];
  readonly recommendation?: string;
}

type OwnerItemOptionalRead =
  | { readonly ok: true; readonly fields: OwnerItemOptionalFields }
  | { readonly ok: false; readonly error: string };

const OPTIONS_MESSAGE = 'OwnerItem options must be 1 to 6 distinct single-line plain text entries of at most 120 characters';

type OwnerItemOptionsRead =
  | { readonly ok: true; readonly options: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * Reads `options` as a dense array of 1 to `OWNER_ITEM_LIMITS.options`
 * distinct bounded texts. The length is bounded before the copy, a hole reads
 * as `undefined` and is refused, and the result is a fresh frozen array.
 */
function readOptions(options: unknown): OwnerItemOptionsRead {
  if (!Array.isArray(options)) {
    return { ok: false, error: OPTIONS_MESSAGE };
  }
  const length = options.length;
  if (length < 1 || length > OWNER_ITEM_LIMITS.options) {
    return { ok: false, error: OPTIONS_MESSAGE };
  }
  const copy = plainArrayCopy(options, length) as unknown[];
  for (const option of copy) {
    const error = boundedTextError('option', option, OWNER_ITEM_LIMITS.optionChars);
    if (error !== null) {
      return { ok: false, error };
    }
  }
  if (new Set(copy).size !== copy.length) {
    return { ok: false, error: 'OwnerItem options must be different from each other' };
  }
  return { ok: true, options: Object.freeze(copy as string[]) };
}

/**
 * Checks each optional field only when its key is present: an absent field
 * stays absent with no default, while a present one must hold a non-blank
 * bounded text (or 1 to 6 distinct option texts). `options` is copied once.
 */
function readOptionalFields(record: Record<string, unknown>): OwnerItemOptionalRead {
  const fields: { finding?: string; options?: readonly string[]; recommendation?: string } = {};
  if (Object.hasOwn(record, 'finding')) {
    const error = boundedTextError('finding', record.finding, OWNER_ITEM_LIMITS.findingChars);
    if (error !== null) {
      return { ok: false, error };
    }
    fields.finding = record.finding as string;
  }
  if (Object.hasOwn(record, 'options')) {
    const read = readOptions(record.options);
    if (!read.ok) {
      return { ok: false, error: read.error };
    }
    fields.options = read.options;
  }
  if (Object.hasOwn(record, 'recommendation')) {
    const error = boundedTextError('recommendation', record.recommendation, OWNER_ITEM_LIMITS.recommendationChars);
    if (error !== null) {
      return { ok: false, error };
    }
    fields.recommendation = record.recommendation as string;
  }
  return { ok: true, fields };
}

/** The optional fields a record holds, as they are and only the ones present; no check, no default. */
function presentOptionalFields(record: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => OPTIONAL_KEYS.includes(key)));
}

function projectIdErrorValue(value: unknown): string | null {
  if (typeof value !== 'string') {
    return 'OwnerItem projectId is not a project id';
  }
  if (isSecretShaped(value)) {
    return 'OwnerItem projectId contains a secret-shaped value and was refused';
  }
  if (!OWNER_ITEM_PROJECT_ID_PATTERN.test(value)) {
    return 'OwnerItem projectId is not a project id';
  }
  return null;
}

function repositoryError(repository: string): string | null {
  if (new TextEncoder().encode(repository).byteLength > OWNER_ITEM_LIMITS.repositoryBytes) {
    return 'invalid';
  }
  const parts = repository.split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
    return 'invalid';
  }
  for (const char of repository) {
    const codePoint = char.codePointAt(0) as number;
    if (codePoint <= 0x20 || isForbiddenControlCodePoint(codePoint) || /\s/u.test(char)) {
      return 'invalid';
    }
  }
  return null;
}

export function timestampErrorValue(value: string): string | null {
  if (typeof value !== 'string') {
    return 'invalid';
  }
  const time = Date.parse(value);
  if (Number.isNaN(time) || time < -8.64e15 || time > 8.64e15) {
    return 'invalid';
  }
  return null;
}

/** A lane block ref: `planId/laneId` or `projectId/planId/laneId`. */
function isValidLaneBlockRef(ref: string): boolean {
  const parts = ref.split('/');
  if (parts.length === 2) {
    return OWNER_ITEM_PLAN_ID_PATTERN.test(parts[0]) && OWNER_ITEM_LANE_ID_PATTERN.test(parts[1]);
  }
  if (parts.length === 3) {
    return (
      OWNER_ITEM_PROJECT_ID_PATTERN.test(parts[0]) &&
      OWNER_ITEM_PLAN_ID_PATTERN.test(parts[1]) &&
      OWNER_ITEM_LANE_ID_PATTERN.test(parts[2])
    );
  }
  return false;
}

/** A pr block ref: `repository#number`. */
function isValidPrBlockRef(ref: string): boolean {
  const hash = ref.lastIndexOf('#');
  if (hash <= 0 || hash === ref.length - 1) {
    return false;
  }
  if (repositoryError(ref.slice(0, hash)) !== null) {
    return false;
  }
  return PR_NUMBER_PATTERN.test(ref.slice(hash + 1));
}

function blockRefError(kind: string, ref: unknown, index: number): string | null {
  const message = `OwnerItem blocks[${index}] ref is not a ${kind} reference`;
  if (typeof ref !== 'string') {
    return message;
  }
  if (isSecretShaped(ref)) {
    return `OwnerItem blocks[${index}] ref contains a secret-shaped value and was refused`;
  }
  if (kind === 'lane') {
    return isValidLaneBlockRef(ref) ? null : message;
  }
  if (kind === 'pr') {
    return isValidPrBlockRef(ref) ? null : message;
  }
  if (kind === 'plan') {
    return OWNER_ITEM_PLAN_ID_PATTERN.test(ref) ? null : message;
  }
  return idFieldError('ref', ref) === null ? null : message;
}

function blocksErrorValue(blocks: unknown): string | null {
  if (!Array.isArray(blocks) || blocks.length > OWNER_ITEM_LIMITS.blocks) {
    return 'OwnerItem blocks must be at most 16 distinct { kind, ref } entries';
  }
  const seen = new Set<string>();
  for (let index = 0; index < blocks.length; index += 1) {
    const parsed = readPlainObject(blocks[index], ['kind', 'ref']);
    if (parsed === null) {
      return 'OwnerItem blocks must be at most 16 distinct { kind, ref } entries';
    }
    const kind = parsed.kind;
    if (kind !== 'plan' && kind !== 'pr' && kind !== 'lane' && kind !== 'work-order') {
      return 'OwnerItem blocks must be at most 16 distinct { kind, ref } entries';
    }
    const refError = blockRefError(kind, parsed.ref, index);
    if (refError !== null) {
      return refError;
    }
    seen.add(kind + '\u0000' + String(parsed.ref));
    if (seen.size !== index + 1) {
      return 'OwnerItem blocks must be at most 16 distinct { kind, ref } entries';
    }
  }
  return null;
}

/** True when any string value of a parsed record is secret-shaped. */
function hasSecretShapedStringProperty(parsed: Record<string, unknown>): boolean {
  for (const key of Object.keys(parsed)) {
    const value = parsed[key];
    if (typeof value === 'string' && isSecretShaped(value)) {
      return true;
    }
  }
  return false;
}

/** The ref kinds an owner item may carry. */
function isAllowedRefKind(kind: unknown): kind is OwnerItemRefRecord['kind'] {
  return (
    kind === 'pr' ||
    kind === 'lane' ||
    kind === 'work-order' ||
    kind === 'question' ||
    kind === 'plan-decision' ||
    kind === 'run'
  );
}

/**
 * The identity of one typed ref — what makes two refs the same ref — or null
 * when the record is not a well-formed ref of its kind.
 */
function refIdentityKey(kind: OwnerItemRefRecord['kind'], parsed: Record<string, unknown>): string | null {
  if (kind === 'pr') {
    if (
      Object.keys(parsed).length !== 3 ||
      typeof parsed.repository !== 'string' ||
      repositoryError(parsed.repository) !== null ||
      typeof parsed.number !== 'number' ||
      !Number.isSafeInteger(parsed.number) ||
      parsed.number < 1
    ) {
      return null;
    }
    return JSON.stringify(['pr', parsed.repository, parsed.number]);
  }
  if (kind === 'lane') {
    if (
      Object.keys(parsed).length !== 3 ||
      typeof parsed.planId !== 'string' ||
      !OWNER_ITEM_PLAN_ID_PATTERN.test(parsed.planId) ||
      typeof parsed.laneId !== 'string' ||
      !OWNER_ITEM_LANE_ID_PATTERN.test(parsed.laneId)
    ) {
      return null;
    }
    return JSON.stringify(['lane', parsed.planId, parsed.laneId]);
  }
  if (kind === 'plan-decision') {
    if (
      Object.keys(parsed).length !== 3 ||
      typeof parsed.planId !== 'string' ||
      !OWNER_ITEM_PLAN_ID_PATTERN.test(parsed.planId) ||
      typeof parsed.decisionId !== 'string' ||
      !OWNER_ITEM_DECISION_ID_PATTERN.test(parsed.decisionId)
    ) {
      return null;
    }
    return JSON.stringify(['plan-decision', parsed.planId, parsed.decisionId]);
  }
  if (Object.keys(parsed).length !== 2 || typeof parsed.id !== 'string' || idFieldError('id', parsed.id) !== null) {
    return null;
  }
  return JSON.stringify([kind, parsed.id]);
}

/** The refusal for one typed ref, or null when it is a well-formed, distinct ref. */
function singleRefErrorValue(rawRef: unknown, index: number, seen: Set<string>): string | null {
  const parsed = readPlainObjectWithOptional(rawRef, ['kind'], REF_ALLOWED_KEYS);
  if (parsed === null) {
    return 'OwnerItem refs must be at most 16 distinct typed references';
  }
  const kind = parsed.kind;
  if (!isAllowedRefKind(kind)) {
    return 'OwnerItem refs must be at most 16 distinct typed references';
  }
  if (hasSecretShapedStringProperty(parsed)) {
    return `OwnerItem refs[${index}] contains a secret-shaped value and was refused`;
  }
  const identity = refIdentityKey(kind, parsed);
  if (identity === null) {
    return `OwnerItem refs[${index}] is not a ${kind} reference`;
  }
  seen.add(identity);
  if (seen.size !== index + 1) {
    return 'OwnerItem refs must be at most 16 distinct typed references';
  }
  return null;
}

function refsErrorValue(refs: unknown): string | null {
  if (!Array.isArray(refs) || refs.length > OWNER_ITEM_LIMITS.refs) {
    return 'OwnerItem refs must be at most 16 distinct typed references';
  }
  const seen = new Set<string>();
  for (let index = 0; index < refs.length; index += 1) {
    const error = singleRefErrorValue(refs[index], index, seen);
    if (error !== null) {
      return error;
    }
  }
  return null;
}

function kindRefsErrorValue(kind: OwnerItemKindValue, refs: unknown): string | null {
  const list = refs as OwnerItemRefRecord[];
  if (kind === 'merge') {
    const prCount = list.filter((ref) => ref.kind === 'pr').length;
    if (prCount !== 1) {
      return 'OwnerItem merge requires exactly one pr ref';
    }
  }
  if (kind === 'decision') {
    const questionCount = list.filter((ref) => ref.kind === 'question').length;
    const planDecisionCount = list.filter((ref) => ref.kind === 'plan-decision').length;
    if (questionCount + planDecisionCount < 1 || questionCount > 1 || planDecisionCount > 1) {
      return 'OwnerItem decision requires one question or plan-decision ref and at most one of each';
    }
  }
  return null;
}

/** The body of a resolution, checked against the kind of resolution it claims. */
function isValidResolutionBody(resKind: OwnerItemResolutionKind, parsed: Record<string, unknown>): boolean {
  if (resKind === 'merged' || resKind === 'pr-closed') {
    return (
      Object.keys(parsed).length === 2 &&
      typeof parsed.observedAtIso === 'string' &&
      timestampErrorValue(parsed.observedAtIso) === null
    );
  }
  if (resKind === 'answered') {
    return (
      Object.keys(parsed).length === 3 &&
      typeof parsed.questionId === 'string' &&
      idFieldError('questionId', parsed.questionId) === null &&
      typeof parsed.answeredAtIso === 'string' &&
      timestampErrorValue(parsed.answeredAtIso) === null
    );
  }
  if (resKind === 'plan-decided' || resKind === 'decision-removed') {
    return (
      Object.keys(parsed).length === 3 &&
      typeof parsed.planRevision === 'number' &&
      Number.isSafeInteger(parsed.planRevision) &&
      parsed.planRevision >= 1 &&
      typeof parsed.atIso === 'string' &&
      timestampErrorValue(parsed.atIso) === null
    );
  }
  return (
    Object.keys(parsed).length === 4 &&
    (parsed.via === 'cli' || parsed.via === 'web') &&
    typeof parsed.by === 'string' &&
    idFieldError('by', parsed.by) === null &&
    typeof parsed.atIso === 'string' &&
    timestampErrorValue(parsed.atIso) === null
  );
}

function resolutionErrorValue(resolution: unknown, kind: OwnerItemKindValue): string | null {
  const parsed = readPlainObjectWithOptional(resolution, ['kind'], RESOLUTION_ALLOWED_KEYS);
  if (parsed === null) {
    return 'invalid';
  }
  const resKind = parsed.kind;
  if (typeof resKind !== 'string' || !OWNER_ITEM_RESOLUTION_KINDS.includes(resKind as OwnerItemResolutionKind)) {
    return 'invalid';
  }
  if (!(OWNER_ITEM_RESOLUTIONS_BY_KIND[kind] as readonly OwnerItemResolutionKind[]).includes(resKind as OwnerItemResolutionKind)) {
    return 'invalid';
  }
  if (hasSecretShapedStringProperty(parsed)) {
    return 'invalid';
  }
  if (!isValidResolutionBody(resKind as OwnerItemResolutionKind, parsed)) {
    return 'invalid';
  }
  return null;
}

function withdrawalErrorValue(withdrawal: unknown): string | null {
  const parsed = readPlainObject(withdrawal, ['reason', 'by', 'atIso']);
  if (parsed === null) {
    return 'invalid';
  }
  for (const key of Object.keys(parsed)) {
    const value = parsed[key];
    if (typeof value === 'string' && isSecretShaped(value)) {
      return 'invalid';
    }
  }
  if (parsed.reason !== 'no-longer-needed' && parsed.reason !== 'duplicate' && parsed.reason !== 'superseded') {
    return 'invalid';
  }
  if (typeof parsed.by !== 'string' || idFieldError('by', parsed.by) !== null) {
    return 'invalid';
  }
  if (typeof parsed.atIso !== 'string' || timestampErrorValue(parsed.atIso) !== null) {
    return 'invalid';
  }
  return null;
}

/** The per-entry checks for history entries after the opened entry, one helper per event kind and per previous-state branch. */
type HistoryTransitionState = {
  readonly time: number;
  readonly event: OwnerItemHistoryEntryRecord['event'];
  readonly reason: string | null;
};

function closedTransitionError(entry: Record<string, unknown>, kind: OwnerItemKindValue): string | null {
  if (
    typeof entry.reason !== 'string' ||
    !(OWNER_ITEM_RESOLUTIONS_BY_KIND[kind] as readonly string[]).includes(entry.reason)
  ) {
    return 'invalid';
  }
  return null;
}

function withdrawnTransitionError(entry: Record<string, unknown>, kind: OwnerItemKindValue): string | null {
  if (!(OWNER_ITEM_OWNER_CLOSABLE_KINDS as readonly OwnerItemKindValue[]).includes(kind)) {
    return 'invalid';
  }
  if (typeof entry.reason !== 'string' || !OWNER_ITEM_WITHDRAW_REASONS.includes(entry.reason as OwnerItemWithdrawReason)) {
    return 'invalid';
  }
  return null;
}

function reopenedTransitionError(entry: Record<string, unknown>): string | null {
  if (entry.event !== 'reopened' || entry.reason !== null) {
    return 'invalid';
  }
  return null;
}

/** A transition out of an opened or reopened entry: closed or withdrawn, never reopened. */
function openedPreviousTransitionError(entry: Record<string, unknown>, kind: OwnerItemKindValue): string | null {
  if (entry.event === 'closed') {
    return closedTransitionError(entry, kind);
  }
  if (entry.event === 'withdrawn') {
    return withdrawnTransitionError(entry, kind);
  }
  return 'invalid';
}

/** One history entry (index >= 1): its shape and transition from the previous entry; 'invalid' when refused. */
function historyTransitionError(
  entry: Record<string, unknown>,
  previousEvent: OwnerItemHistoryEntryRecord['event'],
  previousReason: string | null,
  previousTime: number,
  kind: OwnerItemKindValue,
): HistoryTransitionState | 'invalid' {
  const event = entry.event;
  if (event !== 'closed' && event !== 'reopened' && event !== 'withdrawn') {
    return 'invalid';
  }
  if (typeof entry.atIso !== 'string' || timestampErrorValue(entry.atIso) !== null) {
    return 'invalid';
  }
  const time = Date.parse(entry.atIso);
  if (time < previousTime) {
    return 'invalid';
  }
  if (previousEvent === 'opened' || previousEvent === 'reopened') {
    if (openedPreviousTransitionError(entry, kind) !== null) {
      return 'invalid';
    }
  } else if (previousEvent === 'closed' && previousReason === 'pr-closed') {
    if (reopenedTransitionError(entry) !== null) {
      return 'invalid';
    }
  } else {
    return 'invalid';
  }
  return {
    time,
    event: event as OwnerItemHistoryEntryRecord['event'],
    reason: typeof entry.reason === 'string' ? entry.reason : null,
  };
}

/** The opened entry that must start every history. */
function historyStartError(history: readonly unknown[], createdAtIso: string): string | null {
  const first = readPlainObject(history[0], ['event', 'atIso', 'reason']);
  if (
    first === null ||
    first.event !== 'opened' ||
    timestampErrorValue(first.atIso as string) !== null ||
    new Date(first.atIso as string).toISOString() !== createdAtIso ||
    first.reason !== null
  ) {
    return 'invalid';
  }
  return null;
}

/** One field of an object value, or undefined when the value is not an object. */
function readObjectField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  return (value as Record<string, unknown>)[key];
}

/** The last entry must agree with the record's state, resolution and withdrawal. */
function historyFinalError(history: readonly unknown[], state: OwnerItemState, resolution: unknown, withdrawal: unknown): string | null {
  const last = readPlainObject(history[history.length - 1], ['event', 'atIso', 'reason']);
  if (last === null) {
    return 'invalid';
  }
  if (state === 'open') {
    return last.event === 'opened' || last.event === 'reopened' ? null : 'invalid';
  }
  if (state === 'closed') {
    if (last.event !== 'closed') {
      return 'invalid';
    }
    return last.reason === readObjectField(resolution, 'kind') ? null : 'invalid';
  }
  if (last.event !== 'withdrawn') {
    return 'invalid';
  }
  return last.reason === readObjectField(withdrawal, 'reason') ? null : 'invalid';
}

function historyErrorValue(
  history: unknown,
  createdAtIso: string,
  state: OwnerItemState,
  resolution: unknown,
  withdrawal: unknown,
  kind: OwnerItemKindValue,
): string | null {
  if (!Array.isArray(history) || history.length < 1 || history.length > OWNER_ITEM_LIMITS.history) {
    return 'invalid';
  }
  if (historyStartError(history, createdAtIso) !== null) {
    return 'invalid';
  }
  let previousTime = Date.parse(createdAtIso);
  let previousEvent: OwnerItemHistoryEntryRecord['event'] = 'opened';
  let previousReason: string | null = null;
  for (let index = 1; index < history.length; index += 1) {
    const entry = readPlainObject(history[index], ['event', 'atIso', 'reason']);
    if (entry === null) {
      return 'invalid';
    }
    const transition = historyTransitionError(entry, previousEvent, previousReason, previousTime, kind);
    if (transition === 'invalid') {
      return 'invalid';
    }
    previousTime = transition.time;
    previousEvent = transition.event;
    previousReason = transition.reason;
  }
  return historyFinalError(history, state, resolution, withdrawal);
}

function freezeRefs(refs: unknown): readonly OwnerItemRefRecord[] {
  return Object.freeze(
    (refs as OwnerItemRefRecord[]).map((ref: OwnerItemRefRecord): OwnerItemRefRecord => Object.freeze({ ...ref } as OwnerItemRefRecord)),
  );
}

function freezeBlocks(blocks: unknown): readonly OwnerItemBlockRecord[] {
  return Object.freeze(
    (blocks as OwnerItemBlockRecord[]).map((block: OwnerItemBlockRecord): OwnerItemBlockRecord => Object.freeze({ ...block })),
  );
}

function freezeHistory(history: unknown): readonly OwnerItemHistoryEntryRecord[] {
  return Object.freeze(
    (history as OwnerItemHistoryEntryRecord[]).map(
      (entry: OwnerItemHistoryEntryRecord): OwnerItemHistoryEntryRecord =>
        Object.freeze({
          event: entry.event,
          atIso: new Date(entry.atIso).toISOString(),
          reason: entry.reason,
        }),
    ),
  );
}

function freezeResolution(resolution: unknown): OwnerItemResolutionRecord | null {
  if (resolution === null) {
    return null;
  }
  const parsed = resolution as Record<string, unknown>;
  const kind = parsed.kind as OwnerItemResolutionKind;
  if (kind === 'merged' || kind === 'pr-closed') {
    return Object.freeze({
      kind,
      observedAtIso: new Date(parsed.observedAtIso as string).toISOString(),
    });
  }
  if (kind === 'answered') {
    return Object.freeze({
      kind,
      questionId: parsed.questionId as string,
      answeredAtIso: new Date(parsed.answeredAtIso as string).toISOString(),
    });
  }
  if (kind === 'plan-decided' || kind === 'decision-removed') {
    return Object.freeze({
      kind,
      planRevision: parsed.planRevision as number,
      atIso: new Date(parsed.atIso as string).toISOString(),
    });
  }
  return Object.freeze({
    kind,
    via: parsed.via as OwnerItemDoneVia,
    by: parsed.by as string,
    atIso: new Date(parsed.atIso as string).toISOString(),
  });
}

function freezeWithdrawal(withdrawal: unknown): OwnerItemWithdrawalRecord | null {
  if (withdrawal === null) {
    return null;
  }
  const parsed = withdrawal as Record<string, unknown>;
  return Object.freeze({
    reason: parsed.reason as OwnerItemWithdrawReason,
    by: parsed.by as string,
    atIso: new Date(parsed.atIso as string).toISOString(),
  });
}

/**
 * The item's natural keys, sorted, distinct: one per pr ref of a merge item, one per plan-decision ref, one per question ref.
 */
export function ownerItemKeys(record: OwnerItemRecord): readonly string[] {
  const keys: string[] = [];
  if (record.kind === 'merge') {
    for (const ref of record.refs) {
      if (ref.kind === 'pr') {
        keys.push(ownerItemMergeKey(record.projectId, ref.repository, ref.number));
      }
    }
  }
  for (const ref of record.refs) {
    if (ref.kind === 'plan-decision') {
      keys.push(ownerItemPlanDecisionKey(record.projectId, ref.planId, ref.decisionId));
    } else if (ref.kind === 'question') {
      keys.push(ownerItemQuestionKey(ref.id));
    }
  }
  return Array.from(new Set(keys)).sort((a, b) => a.localeCompare(b));
}

/** JSON.stringify(['merge', projectId, repositoryKey(repository), number]) — never a template literal. */
export function ownerItemMergeKey(projectId: string, repository: string, number: number): string {
  return JSON.stringify(['merge', projectId, repositoryKey(repository), number]);
}

/** JSON.stringify(['plan-decision', projectId, planId, decisionId]). */
export function ownerItemPlanDecisionKey(projectId: string, planId: string, decisionId: string): string {
  return JSON.stringify(['plan-decision', projectId, planId, decisionId]);
}

/** JSON.stringify(['question', questionId]) — a question is global, not per project. */
export function ownerItemQuestionKey(questionId: string): string {
  return JSON.stringify(['question', questionId]);
}

/** True when the item is open, of a gating kind, and names at least one `lane` or `work-order` block. */
export function isOwnerItemGating(record: OwnerItemRecord): boolean {
  if (record.state !== 'open') {
    return false;
  }
  if (!(OWNER_ITEM_GATING_KINDS as readonly OwnerItemKindValue[]).includes(record.kind)) {
    return false;
  }
  return record.blocks.some((block) => block.kind === 'lane' || block.kind === 'work-order');
}

/**
 * When a closed or withdrawn record left the open list; null for an open one.
 * A record that `OwnerItem.create` accepts always carries this time.
 */
export function ownerItemLeftAtIso(record: OwnerItemRecord): string | null {
  if (record.state === 'open') return null;
  if (record.state === 'withdrawn') return record.withdrawal?.atIso ?? null;
  const resolution = record.resolution;
  if (resolution === null) return null;
  if ('observedAtIso' in resolution) return resolution.observedAtIso;
  return 'answeredAtIso' in resolution ? resolution.answeredAtIso : resolution.atIso;
}

/** The `lane` and `work-order` blocks of a gating item (input order); empty for a non-gating or non-open item. */
export function ownerItemGatedBlocks(record: OwnerItemRecord): readonly OwnerItemBlockRecord[] {
  if (!isOwnerItemGating(record)) {
    return [];
  }
  return record.blocks.filter((block) => block.kind === 'lane' || block.kind === 'work-order');
}

/** The header of a record: its version, its ids, its kind and its subject, in the order they are checked. */
type OwnerItemHeaderResult =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly kind: OwnerItemKindValue };

function validateRecordHeader(record: Record<string, unknown>): OwnerItemHeaderResult {
  if (record.version !== 1) {
    return { ok: false, error: 'OwnerItem version must be 1' };
  }
  const itemIdError = idFieldError('itemId', record.itemId);
  if (itemIdError !== null) {
    return { ok: false, error: itemIdError };
  }
  const createdByError = idFieldError('createdBy', record.createdBy);
  if (createdByError !== null) {
    return { ok: false, error: createdByError };
  }
  const projectIdError = projectIdErrorValue(record.projectId);
  if (projectIdError !== null) {
    return { ok: false, error: projectIdError };
  }
  const kindResult = OwnerItemKind.create(record.kind);
  if (!kindResult.success) {
    return { ok: false, error: 'OwnerItem kind is not one of merge, secret, decision, backup, other' };
  }
  const kind = kindResult.value.getValue();
  const subjectError = subjectErrorValue(record.subject, kind);
  if (subjectError !== null) {
    return { ok: false, error: subjectError };
  }
  return { ok: true, kind };
}

/** A closed item that answers a question must name the item's own question ref. */
function answeredQuestionError(resolution: unknown, refs: readonly OwnerItemRefRecord[]): string | null {
  if (resolution === null || typeof resolution !== 'object') {
    return null;
  }
  const parsed = resolution as Record<string, unknown>;
  if (parsed.kind !== 'answered') {
    return null;
  }
  const questionRef = refs.find((ref) => ref.kind === 'question');
  if (questionRef === undefined || questionRef.id !== parsed.questionId) {
    return 'OwnerItem answered must name the item\'s question';
  }
  return null;
}

/** The state, its resolution and its withdrawal must agree with each other and with the kind. */
function stateConsistencyError(
  state: OwnerItemState,
  kind: OwnerItemKindValue,
  resolution: unknown,
  withdrawal: unknown,
  refs: readonly OwnerItemRefRecord[],
): string | null {
  if (state === 'open') {
    if (resolution !== null || withdrawal !== null) {
      return 'OwnerItem open carries no resolution or withdrawal';
    }
  } else if (state === 'closed') {
    if (withdrawal !== null || resolutionErrorValue(resolution, kind) !== null) {
      return 'OwnerItem closed requires a resolution its kind allows';
    }
  } else if (
    !(OWNER_ITEM_OWNER_CLOSABLE_KINDS as readonly OwnerItemKindValue[]).includes(kind) ||
    resolution !== null ||
    withdrawalErrorValue(withdrawal) !== null
  ) {
    return 'OwnerItem withdrawn requires a withdrawal and a kind the owner may close';
  }
  if (state !== 'closed') {
    return null;
  }
  return answeredQuestionError(resolution, refs);
}

export class OwnerItem {
  private constructor(private readonly record: OwnerItemRecord) {
    // Invariants are validated in create; the record is frozen on the way in.
  }

  /** The only way in; also used to read a stored record. Never throws. */
  static create(input: unknown): OwnerItemResult {
    try {
      return OwnerItem.createUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private static createUnchecked(input: unknown): OwnerItemResult {
    const record = readPlainObjectWithOptional(input, RECORD_REQUIRED_KEYS, RECORD_KEYS, {
      refuseOptionalAccessors: true,
    });
    if (record === null) {
      return fail('OwnerItem requires a record with exactly its fields');
    }
    const header = validateRecordHeader(record);
    if (!header.ok) {
      return fail(header.error);
    }
    const kind = header.kind;
    const refsCopy = plainArrayCopy(record.refs);
    const blocksCopy = plainArrayCopy(record.blocks);
    const historyCopy = plainArrayCopy(record.history);
    const refsError = refsErrorValue(refsCopy);
    if (refsError !== null) {
      return fail(refsError);
    }
    const blocksError = blocksErrorValue(blocksCopy);
    if (blocksError !== null) {
      return fail(blocksError);
    }
    const kindRefsError = kindRefsErrorValue(kind, refsCopy);
    if (kindRefsError !== null) {
      return fail(kindRefsError);
    }
    if (typeof record.createdAtIso !== 'string' || timestampErrorValue(record.createdAtIso) !== null) {
      return fail('OwnerItem createdAtIso must be a valid timestamp');
    }
    const createdAtIso = new Date(record.createdAtIso).toISOString();
    if (!OWNER_ITEM_STATES.includes(record.state as OwnerItemState)) {
      return fail('OwnerItem state is not one of open, closed, withdrawn');
    }
    const state = record.state as OwnerItemState;
    const stateError = stateConsistencyError(
      state,
      kind,
      record.resolution,
      record.withdrawal,
      refsCopy as OwnerItemRefRecord[],
    );
    if (stateError !== null) {
      return fail(stateError);
    }
    if (historyErrorValue(historyCopy, createdAtIso, state, record.resolution, record.withdrawal, kind) !== null) {
      return fail('OwnerItem history is not a valid sequence for its state');
    }
    const optional = readOptionalFields(record);
    if (!optional.ok) {
      return fail(optional.error);
    }
    const finalRecord: OwnerItemRecord = {
      version: 1,
      itemId: record.itemId as string,
      projectId: record.projectId as string,
      kind,
      subject: record.subject === null ? null : (record.subject as string),
      refs: freezeRefs(refsCopy),
      blocks: freezeBlocks(blocksCopy),
      createdAtIso,
      createdBy: record.createdBy as string,
      state,
      resolution: freezeResolution(record.resolution),
      withdrawal: freezeWithdrawal(record.withdrawal),
      history: freezeHistory(historyCopy),
      ...optional.fields,
    };
    if (JSON.stringify(finalRecord).length > OWNER_ITEM_LIMITS.recordJsonChars) {
      return fail('OwnerItem record exceeds its size limit');
    }
    return { success: true, value: new OwnerItem(Object.freeze(finalRecord)) };
  }

  /**
   * A new item from its open fields, as `draft` builds it, refused when a text
   * carries a direction mark or a byte order mark. Never throws.
   */
  static open(input: unknown, nowIso: string): OwnerItemResult {
    const drafted = OwnerItem.draft(input, nowIso);
    if (!drafted.success) {
      return drafted;
    }
    const markError = newTextMarkError(drafted.value.record);
    return markError === null ? drafted : fail(markError);
  }

  /**
   * Builds and validates a new item from its open fields and the injected
   * clock, without the mark check: for finding the item already recorded under
   * the same keys. Never throws. The optional fields are passed on as they are;
   * `create` validates them.
   */
  static draft(input: unknown, nowIso: string): OwnerItemResult {
    let parsed: Record<string, unknown> | null;
    try {
      parsed = readPlainObjectWithOptional(input, OPEN_KEYS, OPEN_ALLOWED_KEYS, {
        refuseOptionalAccessors: true,
      });
    } catch {
      return unreadableInputResult();
    }
    if (parsed === null) {
      return { success: false, error: new Error('OwnerItem open requires exactly its fields'), code: 'invalid' };
    }
    const record = {
      version: 1,
      itemId: parsed.itemId,
      projectId: parsed.projectId,
      kind: parsed.kind,
      subject: parsed.subject,
      refs: parsed.refs,
      blocks: parsed.blocks,
      createdAtIso: nowIso,
      createdBy: parsed.createdBy,
      state: 'open',
      resolution: null,
      withdrawal: null,
      history: [{ event: 'opened', atIso: nowIso, reason: null }],
      ...presentOptionalFields(parsed),
    };
    return OwnerItem.create(record);
  }

  observePullRequest(input: unknown): OwnerItemResult {
    try {
      return this.observePullRequestUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private observePullRequestUnchecked(input: unknown): OwnerItemResult {
    if (this.record.kind !== 'merge') {
      return { success: false, error: new Error('OwnerItem only a merge item observes its PR'), code: 'kind' };
    }
    const observation = readPlainObject(input, ['repository', 'number', 'state', 'source', 'observedAtIso']);
    if (observation === null) {
      return unreadableInputResult();
    }
    const prRef = this.record.refs.find((ref) => ref.kind === 'pr');
    if (
      prRef === undefined ||
      prRef.kind !== 'pr' ||
      !sameRepository(prRef.repository, observation.repository) ||
      prRef.number !== observation.number
    ) {
      return { success: false, error: new Error('OwnerItem observation names another PR'), code: 'invalid' };
    }
    const state = observation.state;
    const source = observation.source;
    if (state !== 'merged' && state !== 'closed' && state !== 'open') {
      return { success: false, error: new Error('OwnerItem observation state is unknown'), code: 'invalid' };
    }
    if (typeof observation.observedAtIso !== 'string' || timestampErrorValue(observation.observedAtIso) !== null) {
      return unreadableInputResult();
    }
    const atIso = observation.observedAtIso;
    const clockError = this.clockError(atIso);
    if (clockError !== null) {
      return { success: false, error: new Error(clockError), code: 'clock' };
    }
    if (state === 'merged') {
      return this.observeMergedPullRequest(source, atIso);
    }
    if (state === 'closed') {
      return this.observeClosedPullRequest(source, atIso);
    }
    return this.observeOpenPullRequest(source, atIso);
  }

  /** A merged pull request closes the item on a merge record; a closed one must reopen first. */
  private observeMergedPullRequest(source: unknown, atIso: string): OwnerItemResult {
    if (source !== 'merge-record') {
      return { success: false, error: new Error('OwnerItem a merge closes only on a merge record'), code: 'source' };
    }
    return this.closeOnPullRequestObservation(
      { kind: 'merged', observedAtIso: atIso },
      atIso,
      'OwnerItem a closed pull request must reopen before it merges',
    );
  }

  /** A closed pull request closes the item on a forge observation; a merged item is final. */
  private observeClosedPullRequest(source: unknown, atIso: string): OwnerItemResult {
    if (source !== 'forge-observation') {
      return { success: false, error: new Error('OwnerItem a merge closes only on a forge observation'), code: 'source' };
    }
    return this.closeOnPullRequestObservation(
      { kind: 'pr-closed', observedAtIso: atIso },
      atIso,
      'OwnerItem a merged item is final',
    );
  }

  /**
   * The shared close path of a pull request observation: an item already closed on the same
   * resolution stays as it is, an open one closes on that resolution, anything else is final.
   */
  private closeOnPullRequestObservation(
    resolution: Extract<OwnerItemResolutionRecord, { readonly kind: 'merged' | 'pr-closed' }>,
    atIso: string,
    finalMessage: string,
  ): OwnerItemResult {
    const current = this.record.state;
    const currentResolutionKind = this.record.resolution === null ? null : this.record.resolution.kind;
    if (current === 'closed' && currentResolutionKind === resolution.kind) {
      return { success: true, value: this };
    }
    if (current === 'open') {
      return this.transitionTo({
        state: 'closed',
        resolution,
        withdrawal: null,
        historyEvent: 'closed',
        historyReason: resolution.kind,
        atIso,
      });
    }
    return { success: false, error: new Error(finalMessage), code: 'state' };
  }

  /** An open pull request reopens a closed item on a forge observation; a merged item is final. */
  private observeOpenPullRequest(source: unknown, atIso: string): OwnerItemResult {
    if (source !== 'forge-observation') {
      return { success: false, error: new Error('OwnerItem a merge reopens only on a forge observation'), code: 'source' };
    }
    const current = this.record.state;
    const currentResolutionKind = this.record.resolution === null ? null : this.record.resolution.kind;
    if (current === 'open') {
      return { success: true, value: this };
    }
    if (current === 'closed' && currentResolutionKind === 'pr-closed') {
      return this.transitionTo({
        state: 'open',
        resolution: null,
        withdrawal: null,
        historyEvent: 'reopened',
        historyReason: null,
        atIso,
      });
    }
    return { success: false, error: new Error('OwnerItem a merged item is final'), code: 'state' };
  }

  recordAnswer(input: unknown): OwnerItemResult {
    try {
      return this.recordAnswerUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private recordAnswerUnchecked(input: unknown): OwnerItemResult {
    if (this.record.kind !== 'decision') {
      return { success: false, error: new Error('OwnerItem only a decision item answers a question'), code: 'kind' };
    }
    const answer = readPlainObject(input, ['questionId', 'shape', 'hasOption', 'hasText', 'answeredAtIso']);
    if (answer === null) {
      return unreadableInputResult();
    }
    const questionRef = this.record.refs.find((ref) => ref.kind === 'question');
    if (questionRef === undefined || questionRef.kind !== 'question' || questionRef.id !== answer.questionId) {
      return { success: false, error: new Error('OwnerItem answer names another question'), code: 'invalid' };
    }
    if (typeof answer.answeredAtIso !== 'string' || timestampErrorValue(answer.answeredAtIso) !== null) {
      return unreadableInputResult();
    }
    const atIso = answer.answeredAtIso;
    const clockError = this.clockError(atIso);
    if (clockError !== null) {
      return { success: false, error: new Error(clockError), code: 'clock' };
    }
    const hasChoice =
      answer.shape === 'accept' || (answer.shape === 'answer' && (answer.hasOption === true || answer.hasText === true));
    if (!hasChoice) {
      return { success: false, error: new Error('OwnerItem a decision closes only on a recorded choice'), code: 'no-choice' };
    }
    const current = this.record.state;
    const currentResolution = this.record.resolution;
    if (
      current === 'closed' &&
      currentResolution !== null &&
      currentResolution.kind === 'answered' &&
      currentResolution.questionId === answer.questionId
    ) {
      return { success: true, value: this };
    }
    if (current === 'open') {
      return this.transitionTo({
        state: 'closed',
        resolution: { kind: 'answered', questionId: answer.questionId as string, answeredAtIso: atIso },
        withdrawal: null,
        historyEvent: 'closed',
        historyReason: 'answered',
        atIso,
      });
    }
    return { success: false, error: new Error('OwnerItem a decided question is final'), code: 'state' };
  }

  recordPlanDecision(input: unknown): OwnerItemResult {
    try {
      return this.recordPlanDecisionUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private recordPlanDecisionUnchecked(input: unknown): OwnerItemResult {
    if (this.record.kind !== 'decision') {
      return { success: false, error: new Error('OwnerItem only a decision item records a plan decision'), code: 'kind' };
    }
    const decision = readPlainObject(input, ['planId', 'decisionId', 'outcome', 'planRevision', 'atIso']);
    if (decision === null) {
      return unreadableInputResult();
    }
    const decisionRef = this.record.refs.find((ref) => ref.kind === 'plan-decision');
    if (
      decisionRef === undefined ||
      decisionRef.kind !== 'plan-decision' ||
      decisionRef.planId !== decision.planId ||
      decisionRef.decisionId !== decision.decisionId
    ) {
      return { success: false, error: new Error('OwnerItem plan decision names another decision'), code: 'invalid' };
    }
    const outcome = decision.outcome;
    if (outcome !== 'decided' && outcome !== 'removed') {
      return unreadableInputResult();
    }
    const planRevision = decision.planRevision;
    if (typeof planRevision !== 'number' || !Number.isSafeInteger(planRevision) || planRevision < 1) {
      return unreadableInputResult();
    }
    if (typeof decision.atIso !== 'string' || timestampErrorValue(decision.atIso) !== null) {
      return unreadableInputResult();
    }
    const atIso = decision.atIso;
    const clockError = this.clockError(atIso);
    if (clockError !== null) {
      return { success: false, error: new Error(clockError), code: 'clock' };
    }
    const resolutionKind = outcome === 'decided' ? 'plan-decided' : 'decision-removed';
    const current = this.record.state;
    const currentResolutionKind = this.record.resolution === null ? null : this.record.resolution.kind;
    if (current === 'closed' && currentResolutionKind === resolutionKind) {
      return { success: true, value: this };
    }
    if (current === 'open') {
      return this.transitionTo({
        state: 'closed',
        resolution: { kind: resolutionKind, planRevision, atIso },
        withdrawal: null,
        historyEvent: 'closed',
        historyReason: resolutionKind,
        atIso,
      });
    }
    return { success: false, error: new Error('OwnerItem a decided decision is not reopened by a later import'), code: 'state' };
  }

  markDone(input: unknown): OwnerItemResult {
    try {
      return this.markDoneUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private markDoneUnchecked(input: unknown): OwnerItemResult {
    if (!(OWNER_ITEM_OWNER_CLOSABLE_KINDS as readonly OwnerItemKindValue[]).includes(this.record.kind)) {
      return { success: false, error: new Error('OwnerItem merge and decision items are not closed by the owner'), code: 'kind' };
    }
    const done = readPlainObject(input, ['via', 'by', 'atIso']);
    if (done === null) {
      return unreadableInputResult();
    }
    if (done.via !== 'cli' && done.via !== 'web') {
      return unreadableInputResult();
    }
    if (typeof done.by !== 'string' || idFieldError('by', done.by) !== null) {
      return unreadableInputResult();
    }
    if (typeof done.atIso !== 'string' || timestampErrorValue(done.atIso) !== null) {
      return unreadableInputResult();
    }
    const atIso = done.atIso;
    const clockError = this.clockError(atIso);
    if (clockError !== null) {
      return { success: false, error: new Error(clockError), code: 'clock' };
    }
    if (this.record.state !== 'open') {
      return { success: false, error: new Error('OwnerItem a done item is final'), code: 'state' };
    }
    return this.transitionTo({
      state: 'closed',
      resolution: { kind: 'done', via: done.via as OwnerItemDoneVia, by: done.by as string, atIso },
      withdrawal: null,
      historyEvent: 'closed',
      historyReason: 'done',
      atIso,
    });
  }

  withdraw(input: unknown): OwnerItemResult {
    try {
      return this.withdrawUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  private withdrawUnchecked(input: unknown): OwnerItemResult {
    if (!(OWNER_ITEM_OWNER_CLOSABLE_KINDS as readonly OwnerItemKindValue[]).includes(this.record.kind)) {
      return { success: false, error: new Error('OwnerItem merge and decision items cannot be withdrawn'), code: 'kind' };
    }
    const withdrawal = readPlainObject(input, ['reason', 'by', 'atIso']);
    if (withdrawal === null) {
      return unreadableInputResult();
    }
    if (withdrawal.reason !== 'no-longer-needed' && withdrawal.reason !== 'duplicate' && withdrawal.reason !== 'superseded') {
      return unreadableInputResult();
    }
    if (typeof withdrawal.by !== 'string' || idFieldError('by', withdrawal.by) !== null) {
      return unreadableInputResult();
    }
    if (typeof withdrawal.atIso !== 'string' || timestampErrorValue(withdrawal.atIso) !== null) {
      return unreadableInputResult();
    }
    const atIso = withdrawal.atIso;
    const clockError = this.clockError(atIso);
    if (clockError !== null) {
      return { success: false, error: new Error(clockError), code: 'clock' };
    }
    if (this.record.state !== 'open') {
      return { success: false, error: new Error('OwnerItem a withdrawn item is final'), code: 'state' };
    }
    return this.transitionTo({
      state: 'withdrawn',
      resolution: null,
      withdrawal: { reason: withdrawal.reason as OwnerItemWithdrawReason, by: withdrawal.by as string, atIso },
      historyEvent: 'withdrawn',
      historyReason: withdrawal.reason as OwnerItemWithdrawReason,
      atIso,
    });
  }

  private clockError(atIso: string): string | null {
    const lastAt = this.record.history[this.record.history.length - 1].atIso;
    if (Date.parse(atIso) < Date.parse(lastAt)) {
      return 'OwnerItem time must not move backwards';
    }
    return null;
  }

  private transitionTo(changes: {
    state: OwnerItemState;
    resolution: OwnerItemResolutionRecord | null;
    withdrawal: OwnerItemWithdrawalRecord | null;
    historyEvent: OwnerItemHistoryEntryRecord['event'];
    historyReason: OwnerItemHistoryEntryRecord['reason'];
    atIso: string;
  }): OwnerItemResult {
    const history = this.record.history.slice();
    history.push({ event: changes.historyEvent, atIso: changes.atIso, reason: changes.historyReason });
    if (history.length > OWNER_ITEM_LIMITS.history) {
      // Drop the oldest closed(pr-closed) + reopened pair right after entry 0,
      // so the capped history still satisfies the history state machine.
      for (let index = 1; index < history.length - 1; index += 1) {
        const entry = history[index];
        const follower = history[index + 1];
        if (entry.event === 'closed' && entry.reason === 'pr-closed' && follower !== undefined && follower.event === 'reopened') {
          history.splice(index, 2);
          break;
        }
      }
    }
    const next: OwnerItemRecord = {
      version: this.record.version,
      itemId: this.record.itemId,
      projectId: this.record.projectId,
      kind: this.record.kind,
      subject: this.record.subject,
      refs: this.record.refs,
      blocks: this.record.blocks,
      createdAtIso: this.record.createdAtIso,
      createdBy: this.record.createdBy,
      state: changes.state,
      resolution: changes.resolution,
      withdrawal: changes.withdrawal,
      history,
      ...presentOptionalFields(this.record),
    };
    return OwnerItem.create(next);
  }

  getId(): string {
    return this.record.itemId;
  }

  getProjectId(): string {
    return this.record.projectId;
  }

  getKind(): OwnerItemKindValue {
    return this.record.kind;
  }

  getState(): OwnerItemState {
    return this.record.state;
  }

  /** Fresh plain record; the record and its arrays/objects are fresh frozen copies. */
  toRecord(): OwnerItemRecord {
    return Object.freeze({
      version: this.record.version,
      itemId: this.record.itemId,
      projectId: this.record.projectId,
      kind: this.record.kind,
      subject: this.record.subject,
      refs: Object.freeze(
        this.record.refs.map((ref: OwnerItemRefRecord): OwnerItemRefRecord => Object.freeze({ ...ref } as OwnerItemRefRecord)),
      ),
      blocks: Object.freeze(
        this.record.blocks.map((block: OwnerItemBlockRecord): OwnerItemBlockRecord => Object.freeze({ ...block })),
      ),
      createdAtIso: this.record.createdAtIso,
      createdBy: this.record.createdBy,
      state: this.record.state,
      resolution: this.record.resolution === null ? null : Object.freeze({ ...this.record.resolution }),
      withdrawal: this.record.withdrawal === null ? null : Object.freeze({ ...this.record.withdrawal }),
      history: Object.freeze(
        this.record.history.map(
          (entry: OwnerItemHistoryEntryRecord): OwnerItemHistoryEntryRecord => Object.freeze({ ...entry }),
        ),
      ),
      ...(this.record.finding === undefined ? {} : { finding: this.record.finding }),
      ...(this.record.options === undefined ? {} : { options: Object.freeze([...this.record.options]) }),
      ...(this.record.recommendation === undefined ? {} : { recommendation: this.record.recommendation }),
    } as OwnerItemRecord);
  }
}
