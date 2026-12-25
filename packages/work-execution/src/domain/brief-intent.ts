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
  | 'open-fence'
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
const HEADING_PREFIX = /^ {0,3}(#{1,6})[ \t]+(?=\S)/;
/** The fence marker is captured; a backtick fence takes no backtick after it. */
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;
const INDENTED = /^[ \t]/;

/** A line of a text; `code` covers a fence's delimiters and everything between them. */
interface Line {
  readonly text: string;
  readonly code: boolean;
  readonly opensFence: boolean;
}

function result(verdict: AdmissionVerdict, reason: BriefIntentReason): BriefIntentResult {
  return Object.freeze({ verdict, reason });
}

/** `unclosed` is true when a fence runs to the end of the text, hiding whatever follows it. */
function readLines(text: string): { readonly lines: readonly Line[]; readonly unclosed: boolean } {
  let fence = '';
  const lines = text.split('\n').map((raw): Line => {
    if (fence === '') {
      fence = FENCE_OPEN.exec(raw)?.[1] ?? '';
      return { text: raw, code: fence !== '', opensFence: fence !== '' };
    }
    if (FENCE_CLOSE.exec(raw)?.[1]?.startsWith(fence) === true) {
      fence = '';
    }
    return { text: raw, code: true, opensFence: false };
  });
  return { lines, unclosed: fence !== '' };
}

function isField(line: Line, key: string): boolean {
  return !line.code && line.text.startsWith(`${key}:`);
}

/** The raw field lines of a key; a repeated key keeps every occurrence, in order. */
function fieldLines(lines: readonly Line[], key: string): string {
  return lines.filter((line) => isField(line, key)).map((line) => line.text).join('\n');
}

/** The level of a markdown heading outside a fence, else 0. */
function headingLevel(line: Line): number {
  return line.code ? 0 : (HEADING_PREFIX.exec(line.text)?.[1]?.length ?? 0);
}

/** True for heading text that, without trailing `#` characters, is `goal` in any case. */
function isGoalText(heading: string): boolean {
  const text = heading.replace(HEADING_PREFIX, '').trim();
  let end = text.length;
  while (text[end - 1] === '#') {
    end -= 1;
  }
  return text.slice(0, end).trim().toLowerCase() === 'goal';
}

/** Each goal heading through the line before the next heading of the same or a higher level. */
function goalSection(lines: readonly Line[]): string {
  const kept: string[] = [];
  let open = 0;
  for (const line of lines) {
    const level = headingLevel(line);
    if (level > 0 && level <= open) {
      open = 0;
    }
    if (open === 0 && level > 0 && isGoalText(line.text)) {
      open = level;
    }
    if (open > 0) {
      kept.push(line.text);
    }
  }
  return kept.join('\n');
}

function isBlank(line: Line): boolean {
  return !line.code && line.text.trim() === '';
}

/** A field or a heading at column 0; an indented `#` line is a continuation. */
function startsNextPart(line: Line): boolean {
  return !line.code && (NEXT_FIELD.test(line.text) || (line.text.startsWith('#') && headingLevel(line) > 0));
}

/** Unindented prose, as opposed to a fence or an indented continuation. */
function isProse(line: Line): boolean {
  return !line.code && !INDENTED.test(line.text);
}

/**
 * Each `GATE:` line with its continuation. It ends at a field or heading, or at unindented prose after a blank
 * line. A blank line before any command, a fence or an indented line does not end it.
 */
function gateBlocks(lines: readonly Line[]): string {
  const kept: string[] = [];
  let blanks: string[] = [];
  let inside = false;
  let hasCommand = false;
  for (const line of lines) {
    if (isField(line, 'GATE')) {
      inside = true;
      blanks = [];
      hasCommand = line.text.slice('GATE:'.length).trim() !== '';
      kept.push(line.text);
    } else if (!inside || startsNextPart(line)) {
      inside = false;
    } else if (isBlank(line)) {
      blanks.push(line.text);
    } else if (blanks.length > 0 && hasCommand && isProse(line)) {
      inside = false;
    } else {
      kept.push(...blanks, line.text);
      blanks = [];
      hasCommand = true;
    }
  }
  return kept.join('\n');
}

function sliceOf(lines: readonly Line[], key: string): string {
  if (key === 'GATE') {
    return gateBlocks(lines);
  }
  const field = fieldLines(lines, key);
  return key === 'GOAL' && field === '' ? goalSection(lines) : field;
}

function intentSlices(lines: readonly Line[]): readonly string[] {
  return INTENT_FIELDS.map(({ key }) => sliceOf(lines, key));
}

function textContainsSecretShape(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(text));
}

function compareTexts(left: string, right: string): BriefIntentResult {
  if (textContainsSecretShape(left) || textContainsSecretShape(right)) {
    return result('format', 'secret-shaped');
  }
  const first = readLines(left);
  const second = readLines(right);
  if (first.unclosed || second.unclosed) {
    return result('format', 'open-fence');
  }
  const before = intentSlices(first.lines);
  const after = intentSlices(second.lines);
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
 * `format` for a secret shape, an unclosed fence or a text with no intent field; then `needs-owner` for the first differing slice;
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
