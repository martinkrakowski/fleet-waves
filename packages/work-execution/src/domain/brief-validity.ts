/**
 * BRIEFVALID-1: the pure rule of the stale brief check ("stage zero"): does a
 * brief, written against one commit, still fit the tip it is picked up at?
 *
 * The facts are read elsewhere (git, the brief parser, the brief lint) and
 * arrive here as data; this module does no I/O, reads no clock, uses no
 * randomness and never throws. It decides one of four things: still valid,
 * valid with some citation line numbers refreshed, invalid for fixed reasons,
 * or undecidable because a needed fact was not read.
 *
 * Hostile input is read exactly once through the shared `snapshotPlainData`
 * (zero Proxy traps, zero getters) and then through the descriptor-based
 * `readExactPlainRecord`, so no getter and no Proxy trap ever runs. Every
 * refusal is the fixed typed result `{ outcome: 'unknown', unreadable:
 * ['input'] }`; no input value is ever echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { readExactPlainRecord } from './plain-record-reads.js';

/** The eight reasons, in the order a result lists them. */
export const BRIEF_VALIDITY_REASONS = [
  'no-recorded-base',
  'base-missing',
  'prerequisite-unmerged',
  'file-missing',
  'file-changed',
  'range-invalid',
  'lint-failed',
  'halted',
] as const;

/** One fixed reason the brief no longer fits its base. */
export type BriefValidityReason = (typeof BRIEF_VALIDITY_REASONS)[number];

/** One cited range and where its text was found at the tip (null: not read). */
export interface BriefValidityRangeInput {
  readonly fromLine: number;
  readonly toLine: number;
  readonly foundAtLines: readonly number[] | null;
}

/** One listed file and the facts read about it at the tip. */
export interface BriefValidityFileInput {
  readonly path: string;
  readonly isNew: boolean;
  readonly existsAtTip: boolean | null;
  readonly changed: boolean | null;
  readonly lineCountAtTip: number | null;
  readonly ranges: readonly BriefValidityRangeInput[];
}

/** One prerequisite edge and its merged state (null: not read). */
export interface BriefValidityPrerequisiteInput {
  readonly id: string;
  readonly merged: boolean | null;
}

/** The facts the rule takes, all read by somebody else. */
export interface BriefValidityInput {
  readonly recordedBaseSha: string | null;
  readonly baseExists: boolean | null;
  readonly halted: boolean | null;
  readonly lintOk: boolean | null;
  readonly prerequisites: readonly BriefValidityPrerequisiteInput[];
  readonly files: readonly BriefValidityFileInput[];
}

/** One citation whose line numbers move, keeping the length of the range. */
export interface BriefValidityRefresh {
  readonly path: string;
  readonly fromLine: number;
  readonly toLine: number;
  readonly newFromLine: number;
  readonly newToLine: number;
}

/** One reason and what it is about: a path, a prerequisite id, or nothing. */
export interface BriefValidityReasonEntry {
  readonly reason: BriefValidityReason;
  readonly subject: string | null;
}

/** The rule's typed outcome. */
export type BriefValidityResult =
  | {
    readonly outcome: 'valid';
    readonly refreshed: readonly BriefValidityRefresh[];
    readonly changedElsewhere: readonly string[];
  }
  | { readonly outcome: 'invalid'; readonly reasons: readonly BriefValidityReasonEntry[] }
  | { readonly outcome: 'unknown'; readonly unreadable: readonly string[] };

/** Hard caps on the repeated input lists. */
const MAX_PREREQUISITES = 64;
const MAX_FILES = 64;
const MAX_RANGES = 32;
const MAX_FOUND_LINES = 8;
const MAX_ID_LENGTH = 256;
const MAX_PATH_LENGTH = 512;

/**
 * Snapshot limits sized to this unit's domain: the default node budget is too
 * small for the largest valid input, and 64 is the widest accepted list.
 */
const BRIEF_VALIDITY_LIMITS: Partial<PlainDataLimits> = Object.freeze({
  maxArrayLength: MAX_FILES,
  maxNodes: 40_000,
});

const INPUT_KEYS: readonly string[] = [
  'recordedBaseSha',
  'baseExists',
  'halted',
  'lintOk',
  'prerequisites',
  'files',
];
const PREREQUISITE_KEYS: readonly string[] = ['id', 'merged'];
const FILE_KEYS: readonly string[] = [
  'path',
  'isNew',
  'existsAtTip',
  'changed',
  'lineCountAtTip',
  'ranges',
];
const RANGE_KEYS: readonly string[] = ['fromLine', 'toLine', 'foundAtLines'];

/** Distinguishes a malformed field from a recorded `null` fact. */
const MALFORMED: unique symbol = Symbol('malformed');
type Malformed = typeof MALFORMED;

const MALFORMED_RESULT: BriefValidityResult = Object.freeze({
  outcome: 'unknown',
  unreadable: Object.freeze(['input']),
});

const BASE_SHA = /^[0-9a-f]{40,64}$/;

/** A Windows drive-letter prefix (`C:/...` or `C:...`), never a repo-relative path. */
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

/** A C0 control character or DEL. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** A recorded boolean fact, `null` when it was not read, malformed otherwise. */
function readNullableBoolean(value: unknown): boolean | null | Malformed {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  return MALFORMED;
}

function readRecordedBaseSha(value: unknown): string | null | Malformed {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !BASE_SHA.test(value)) {
    return MALFORMED;
  }
  return value;
}

function readNullableLineCount(value: unknown): number | null | Malformed {
  if (value === null) {
    return null;
  }
  if (!isNonNegativeSafeInteger(value)) {
    return MALFORMED;
  }
  return value;
}

/** A bounded list read item by item; malformed on a non-array or an over-long one. */
function readList<T>(
  value: unknown,
  cap: number,
  readItem: (item: unknown) => T | Malformed,
): readonly T[] | Malformed {
  if (!Array.isArray(value) || value.length > cap) {
    return MALFORMED;
  }
  const out: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = readItem(value[index]);
    if (item === MALFORMED) {
      return MALFORMED;
    }
    out.push(item);
  }
  return out;
}

/**
 * A repo-relative path: non-empty, at most 512 characters, not absolute, and
 * without a control character, a backslash or a `..` segment.
 */
function isWellFormedPath(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  if (
    value.startsWith('/')
    || WINDOWS_DRIVE_PREFIX.test(value)
    || value.includes('\\')
    || hasControlCharacter(value)
  ) {
    return false;
  }
  return !value.split('/').includes('..');
}

function readPrerequisite(value: unknown): BriefValidityPrerequisiteInput | Malformed {
  const record = readExactPlainRecord(value, PREREQUISITE_KEYS);
  if (record === null) {
    return MALFORMED;
  }
  const id = record.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) {
    return MALFORMED;
  }
  const merged = readNullableBoolean(record.merged);
  if (merged === MALFORMED) {
    return MALFORMED;
  }
  return { id, merged };
}

/** Ascending, distinct, positive start lines, at most eight; `null` when not read. */
function readFoundAtLines(value: unknown): readonly number[] | null | Malformed {
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value) || value.length > MAX_FOUND_LINES) {
    return MALFORMED;
  }
  const out: number[] = [];
  let previous = 0;
  for (let index = 0; index < value.length; index += 1) {
    const line = value[index];
    if (!isPositiveSafeInteger(line) || line <= previous) {
      return MALFORMED;
    }
    out.push(line);
    previous = line;
  }
  return out;
}

function readRange(value: unknown): BriefValidityRangeInput | Malformed {
  const record = readExactPlainRecord(value, RANGE_KEYS);
  if (record === null) {
    return MALFORMED;
  }
  const fromLine = record.fromLine;
  const toLine = record.toLine;
  if (!isPositiveSafeInteger(fromLine) || !isPositiveSafeInteger(toLine) || fromLine > toLine) {
    return MALFORMED;
  }
  const foundAtLines = readFoundAtLines(record.foundAtLines);
  if (foundAtLines === MALFORMED) {
    return MALFORMED;
  }
  return { fromLine, toLine, foundAtLines };
}

function readFile(value: unknown): BriefValidityFileInput | Malformed {
  const record = readExactPlainRecord(value, FILE_KEYS);
  if (record === null) {
    return MALFORMED;
  }
  const path = record.path;
  if (!isWellFormedPath(path)) {
    return MALFORMED;
  }
  const isNew = record.isNew;
  if (typeof isNew !== 'boolean') {
    return MALFORMED;
  }
  const existsAtTip = readNullableBoolean(record.existsAtTip);
  const changed = readNullableBoolean(record.changed);
  const lineCountAtTip = readNullableLineCount(record.lineCountAtTip);
  const ranges = readList(record.ranges, MAX_RANGES, readRange);
  if (
    existsAtTip === MALFORMED
    || changed === MALFORMED
    || lineCountAtTip === MALFORMED
    || ranges === MALFORMED
  ) {
    return MALFORMED;
  }
  return { path, isNew, existsAtTip, changed, lineCountAtTip, ranges };
}

/** Every file read, refusing a path that is listed twice. */
function readFiles(value: unknown): readonly BriefValidityFileInput[] | Malformed {
  const files = readList(value, MAX_FILES, readFile);
  if (files === MALFORMED) {
    return MALFORMED;
  }
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      return MALFORMED;
    }
    seen.add(file.path);
  }
  return files;
}

/** The exact input shape, or null when anything is malformed. */
function readInput(value: unknown): BriefValidityInput | null {
  const record = readExactPlainRecord(value, INPUT_KEYS);
  if (record === null) {
    return null;
  }
  const recordedBaseSha = readRecordedBaseSha(record.recordedBaseSha);
  const baseExists = readNullableBoolean(record.baseExists);
  const halted = readNullableBoolean(record.halted);
  const lintOk = readNullableBoolean(record.lintOk);
  const prerequisites = readList(record.prerequisites, MAX_PREREQUISITES, readPrerequisite);
  const files = readFiles(record.files);
  if (
    recordedBaseSha === MALFORMED
    || baseExists === MALFORMED
    || halted === MALFORMED
    || lintOk === MALFORMED
    || prerequisites === MALFORMED
    || files === MALFORMED
  ) {
    return null;
  }
  return { recordedBaseSha, baseExists, halted, lintOk, prerequisites, files };
}

/** The reasons, refreshes and unread facts collected during one pass. */
interface BriefValidityAssessment {
  readonly reasons: BriefValidityReasonEntry[];
  readonly reasonKeys: Set<string>;
  readonly refreshed: BriefValidityRefresh[];
  readonly changedElsewhere: string[];
  readonly changedElsewhereSeen: Set<string>;
  baseExistsUnread: boolean;
  haltedUnread: boolean;
  lintOkUnread: boolean;
  readonly prerequisiteUnread: Set<string>;
  readonly fileUnread: Set<string>;
}

function createAssessment(): BriefValidityAssessment {
  return {
    reasons: [],
    reasonKeys: new Set(),
    refreshed: [],
    changedElsewhere: [],
    changedElsewhereSeen: new Set(),
    baseExistsUnread: false,
    haltedUnread: false,
    lintOkUnread: false,
    prerequisiteUnread: new Set(),
    fileUnread: new Set(),
  };
}

/** Records one reason, never the same reason and subject twice. */
function addReason(
  assessment: BriefValidityAssessment,
  reason: BriefValidityReason,
  subject: string | null,
): void {
  const key = `${reason}\u0000${subject ?? ''}`;
  if (assessment.reasonKeys.has(key)) {
    return;
  }
  assessment.reasonKeys.add(key);
  assessment.reasons.push({ reason, subject });
}

function addChangedElsewhere(assessment: BriefValidityAssessment, path: string): void {
  if (assessment.changedElsewhereSeen.has(path)) {
    return;
  }
  assessment.changedElsewhereSeen.add(path);
  assessment.changedElsewhere.push(path);
}

/** Base rows; returns whether the file rows are still checked. */
function assessBase(facts: BriefValidityInput, assessment: BriefValidityAssessment): boolean {
  if (facts.recordedBaseSha === null) {
    addReason(assessment, 'no-recorded-base', null);
    return false;
  }
  if (facts.baseExists === false) {
    addReason(assessment, 'base-missing', null);
    return false;
  }
  if (facts.baseExists === null) {
    assessment.baseExistsUnread = true;
  }
  return true;
}

function assessPrerequisite(
  prerequisite: BriefValidityPrerequisiteInput,
  assessment: BriefValidityAssessment,
): void {
  if (prerequisite.merged === false) {
    addReason(assessment, 'prerequisite-unmerged', prerequisite.id);
  } else if (prerequisite.merged === null) {
    assessment.prerequisiteUnread.add(prerequisite.id);
  }
}

function assessLint(lintOk: boolean | null, assessment: BriefValidityAssessment): void {
  if (lintOk === false) {
    addReason(assessment, 'lint-failed', null);
  } else if (lintOk === null) {
    assessment.lintOkUnread = true;
  }
}

function assessHalt(halted: boolean | null, assessment: BriefValidityAssessment): void {
  if (halted === true) {
    addReason(assessment, 'halted', null);
  } else if (halted === null) {
    assessment.haltedUnread = true;
  }
}

/** Ranges of an unchanged file are only bounded by the line count at the tip. */
function assessUnchangedFile(file: BriefValidityFileInput, assessment: BriefValidityAssessment): void {
  if (file.ranges.length === 0) {
    return;
  }
  const lineCount = file.lineCountAtTip;
  if (lineCount === null) {
    assessment.fileUnread.add(file.path);
    return;
  }
  for (const range of file.ranges) {
    if (range.toLine > lineCount) {
      addReason(assessment, 'range-invalid', file.path);
    }
  }
}

function assessRefresh(
  file: BriefValidityFileInput,
  range: BriefValidityRangeInput,
  newFromLine: number,
  assessment: BriefValidityAssessment,
): void {
  const newToLine = newFromLine + (range.toLine - range.fromLine);
  const beyondSafeInteger = newToLine > Number.MAX_SAFE_INTEGER;
  const beyondLineCount = file.lineCountAtTip !== null && newToLine > file.lineCountAtTip;
  if (beyondSafeInteger || beyondLineCount) {
    addReason(assessment, 'range-invalid', file.path);
    return;
  }
  assessment.refreshed.push({
    path: file.path,
    fromLine: range.fromLine,
    toLine: range.toLine,
    newFromLine,
    newToLine,
  });
}

/** The text is gone from the tip: out of the file is invalid, inside it is a change. */
function assessMissingText(
  file: BriefValidityFileInput,
  range: BriefValidityRangeInput,
  assessment: BriefValidityAssessment,
): void {
  const lineCount = file.lineCountAtTip;
  if (lineCount === null) {
    assessment.fileUnread.add(file.path);
    return;
  }
  addReason(assessment, range.toLine > lineCount ? 'range-invalid' : 'file-changed', file.path);
}

function assessChangedRange(
  file: BriefValidityFileInput,
  range: BriefValidityRangeInput,
  assessment: BriefValidityAssessment,
): void {
  const found = range.foundAtLines;
  if (found === null) {
    assessment.fileUnread.add(file.path);
    return;
  }
  if (found.includes(range.fromLine)) {
    const lineCount = file.lineCountAtTip;
    if (lineCount === null) {
      assessment.fileUnread.add(file.path);
      return;
    }
    if (range.toLine > lineCount) {
      addReason(assessment, 'range-invalid', file.path);
      return;
    }
    addChangedElsewhere(assessment, file.path);
    return;
  }
  if (found.length === 1) {
    assessRefresh(file, range, found[0], assessment);
    return;
  }
  if (found.length > 1) {
    addReason(assessment, 'file-changed', file.path);
    return;
  }
  assessMissingText(file, range, assessment);
}

function assessChangedFile(file: BriefValidityFileInput, assessment: BriefValidityAssessment): void {
  if (file.ranges.length === 0) {
    addReason(assessment, 'file-changed', file.path);
    return;
  }
  for (const range of file.ranges) {
    assessChangedRange(file, range, assessment);
  }
}

function assessFile(file: BriefValidityFileInput, assessment: BriefValidityAssessment): void {
  if (!file.isNew) {
    if (file.existsAtTip === false) {
      addReason(assessment, 'file-missing', file.path);
      return;
    }
    if (file.existsAtTip === null) {
      assessment.fileUnread.add(file.path);
    }
  }
  if (file.changed === null) {
    assessment.fileUnread.add(file.path);
    return;
  }
  if (file.changed) {
    assessChangedFile(file, assessment);
  } else {
    assessUnchangedFile(file, assessment);
  }
}

function reasonRank(reason: BriefValidityReason): number {
  return BRIEF_VALIDITY_REASONS.indexOf(reason);
}

function sortedReasons(assessment: BriefValidityAssessment): BriefValidityReasonEntry[] {
  return [...assessment.reasons].sort(
    (left, right) => reasonRank(left.reason) - reasonRank(right.reason),
  );
}

/** Unread facts in the contract's order: base, halt, lint, then prerequisites and files as given. */
function unreadableLabels(assessment: BriefValidityAssessment): string[] {
  const labels: string[] = [];
  if (assessment.baseExistsUnread) {
    labels.push('baseExists');
  }
  if (assessment.haltedUnread) {
    labels.push('halted');
  }
  if (assessment.lintOkUnread) {
    labels.push('lintOk');
  }
  for (const id of assessment.prerequisiteUnread) {
    labels.push(`prerequisite:${id}`);
  }
  for (const path of assessment.fileUnread) {
    labels.push(`file:${path}`);
  }
  return labels;
}

function evaluateFacts(facts: BriefValidityInput): BriefValidityResult {
  const assessment = createAssessment();
  const filesApply = assessBase(facts, assessment);
  for (const prerequisite of facts.prerequisites) {
    assessPrerequisite(prerequisite, assessment);
  }
  if (filesApply) {
    for (const file of facts.files) {
      assessFile(file, assessment);
    }
  }
  assessLint(facts.lintOk, assessment);
  assessHalt(facts.halted, assessment);
  if (assessment.reasons.length > 0) {
    return { outcome: 'invalid', reasons: sortedReasons(assessment) };
  }
  const unreadable = unreadableLabels(assessment);
  if (unreadable.length > 0) {
    return { outcome: 'unknown', unreadable };
  }
  return {
    outcome: 'valid',
    refreshed: assessment.refreshed,
    changedElsewhere: assessment.changedElsewhere,
  };
}

/**
 * Decide whether a brief still fits its base, from facts read elsewhere.
 *
 * `isProxy` is the detector (production: `types.isProxy` from `node:util`,
 * injected because the domain may not import it). A malformed or hostile
 * input is `{ outcome: 'unknown', unreadable: ['input'] }`; a needed fact
 * that is `null` is listed in `unreadable`; any reason wins over an unread
 * fact; and otherwise the brief is valid, with the citation refreshes and the
 * files changed elsewhere that were found.
 */
export function evaluateBriefValidity(input: unknown, isProxy: IsProxy): BriefValidityResult {
  try {
    // One bounded snapshot pass: zero Proxy traps, zero getters.
    const snapshot = snapshotPlainData(input, isProxy, BRIEF_VALIDITY_LIMITS);
    if (!snapshot.ok) {
      return MALFORMED_RESULT;
    }
    const facts = readInput(snapshot.value);
    if (facts === null) {
      return MALFORMED_RESULT;
    }
    return evaluateFacts(facts);
  } catch {
    // A hostile value that throws along the read path is a typed refusal.
    return MALFORMED_RESULT;
  }
}
