/**
 * Compares the intent fields of two notes texts byte for byte. Pure: no I/O, no clock, no store, never throws.
 *
 * Each argument is read exactly once, through `snapshotPlainData`; every later read is of that snapshot. A keyed
 * object or a non-empty array is refused by the snapshot limits. Cost: two bounded snapshots, then linear passes
 * over each text. No input text is echoed in a result. `isProxy` is injected (production: `types.isProxy`).
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataSnapshot } from '@fleet/shared';
import type { AdmissionVerdict } from './brief-admission.js';

/** The compared keys, in the order that picks the reason of a difference. */
const INTENT_FIELDS = [
  { key: 'TIER', reason: 'intent-tier' },
  { key: 'OWNED', reason: 'intent-owned' },
  { key: 'ALLOWED', reason: 'intent-allowed' },
  { key: 'GATE', reason: 'intent-gate' },
  { key: 'DEPENDS', reason: 'intent-depends' },
  { key: 'BASE', reason: 'intent-base' },
  { key: 'GOAL', reason: 'intent-goal' },
] as const;

export type BriefIntentReason =
  | (typeof INTENT_FIELDS)[number]['reason']
  | 'invalid-input'
  | 'not-text'
  | 'secret-shaped'
  | 'no-intent'
  | 'intent-equal';

export interface BriefIntentResult {
  readonly verdict: AdmissionVerdict;
  readonly reason: BriefIntentReason;
}

const INTENT_SNAPSHOT_LIMITS: Partial<PlainDataLimits> = Object.freeze({
  maxKeys: 0,
  maxArrayLength: 0,
  maxStringLength: 65_536,
});

const NEXT_FIELD = /^[A-Z][A-Z0-9_]*:/;
/** Up to three spaces, the `#` run, then blanks before some text; a trailing CR is never that text. */
const HEADING_PREFIX = /^ {0,3}#{1,6}[ \t]+(?=\S)/;

function result(verdict: AdmissionVerdict, reason: BriefIntentReason): BriefIntentResult {
  return Object.freeze({ verdict, reason });
}

/** The raw lines that start with `KEY:`; a repeated key keeps every occurrence, in order. */
function fieldLines(lines: readonly string[], key: string): string {
  return lines.filter((line) => line.startsWith(`${key}:`)).join('\n');
}

/** Each line from one that `opens` through the line before the next one that `closes`. */
function blockLines(
  lines: readonly string[],
  opens: (line: string) => boolean,
  closes: (line: string) => boolean,
): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (closes(line)) {
      inside = false;
    }
    inside = inside || opens(line);
    if (inside) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

function isHeading(line: string): boolean {
  return HEADING_PREFIX.test(line);
}

/** A `GATE` block also ends at a heading or a blank line. */
function endsGate(line: string): boolean {
  return NEXT_FIELD.test(line) || isHeading(line) || line.trim() === '';
}

/** True for a heading whose text, without trailing `#` characters, is `goal` in any case. */
function isGoalHeading(line: string): boolean {
  if (!isHeading(line)) {
    return false;
  }
  const text = line.replace(HEADING_PREFIX, '').trim();
  let end = text.length;
  while (text[end - 1] === '#') {
    end -= 1;
  }
  return text.slice(0, end).trim().toLowerCase() === 'goal';
}

function sliceOf(lines: readonly string[], key: string): string {
  if (key === 'GATE') {
    return blockLines(lines, (line) => line.startsWith('GATE:'), endsGate);
  }
  const field = fieldLines(lines, key);
  if (key === 'GOAL' && field === '') {
    return blockLines(lines, isGoalHeading, isHeading);
  }
  return field;
}

function intentSlices(text: string): readonly string[] {
  const lines = text.split('\n');
  return INTENT_FIELDS.map(({ key }) => sliceOf(lines, key));
}

function textContainsSecretShape(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(text));
}

function compareTexts(left: string, right: string): BriefIntentResult {
  if (textContainsSecretShape(left) || textContainsSecretShape(right)) {
    return result('format', 'secret-shaped');
  }
  const before = intentSlices(left);
  const after = intentSlices(right);
  if ([before, after].some((slices) => slices.every((slice) => slice === ''))) {
    return result('format', 'no-intent');
  }
  const changed = INTENT_FIELDS.find((_field, index) => before[index] !== after[index]);
  return changed === undefined ? result('ready', 'intent-equal') : result('needs-owner', changed.reason);
}

function readNotes(input: unknown, isProxy: IsProxy): PlainDataSnapshot {
  return snapshotPlainData(input, isProxy, INTENT_SNAPSHOT_LIMITS);
}

/**
 * First match wins: a refused argument is `unknown`/`invalid-input`; a non-string is `format`/`not-text`; then
 * `format` for a secret shape or a text with no intent field; then `needs-owner` for the first differing slice;
 * only then `ready`.
 */
export function compareBriefIntent(left: unknown, right: unknown, isProxy: IsProxy): BriefIntentResult {
  const first = readNotes(left, isProxy);
  const second = readNotes(right, isProxy);
  if (!first.ok || !second.ok) {
    return result('unknown', 'invalid-input');
  }
  if (typeof first.value !== 'string' || typeof second.value !== 'string') {
    return result('format', 'not-text');
  }
  return compareTexts(first.value, second.value);
}
