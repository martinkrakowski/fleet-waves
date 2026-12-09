/**
 * Pure `parseBriefAnswer` and `lintBrief` (cutover plan CO15): the authoring
 * answer split (dispatch/notes) and the brief lint (six checklist items plus
 * the three D7 sections). Pure: no store, no clock, no randomness, no
 * network, no subprocess; neither throws; neither returns a partial result —
 * on a violation the result is a typed refusal and nothing else.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import type { WorkOrderRecord } from './execution-records.js';

const NOTES_MARKER = '===NOTES===';
const DISPATCH_MARKER = '===DISPATCH===';

export type BriefAnswerViolation =
  | 'not-a-string'
  | 'empty-answer'
  | 'missing-notes-marker'
  | 'duplicate-notes-marker'
  | 'missing-dispatch-marker'
  | 'duplicate-dispatch-marker'
  | 'text-before-notes-marker'
  | 'notes-after-dispatch'
  | 'empty-dispatch'
  | 'secret-shaped';

export type ParseBriefAnswerResult =
  | { readonly ok: true; readonly dispatch: string; readonly notes: string }
  | { readonly ok: false; readonly reason: BriefAnswerViolation };

/**
 * CO15: split one authoring answer into its dispatch text (the brief a lane
 * receives) and its notes text (candidate notes). Every way the old shell
 * script could exit 3 becomes a typed violation, never a throw and never a
 * partial answer. The notes text can never appear in the dispatch text: the
 * dispatch text is only what follows the `===DISPATCH===` marker.
 */
export function parseBriefAnswer(answer: unknown): ParseBriefAnswerResult {
  if (typeof answer !== 'string') {
    return { ok: false, reason: 'not-a-string' };
  }
  if (answer.trim().length === 0) {
    return { ok: false, reason: 'empty-answer' };
  }

  const lines = answer.split('\n');

  const notesMarkers: number[] = [];
  const dispatchMarkers: number[] = [];
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === NOTES_MARKER) {
      notesMarkers.push(index);
    }
    if (trimmed === DISPATCH_MARKER) {
      dispatchMarkers.push(index);
    }
  });

  if (notesMarkers.length === 0) {
    return { ok: false, reason: 'missing-notes-marker' };
  }
  if (notesMarkers.length > 1) {
    return { ok: false, reason: 'duplicate-notes-marker' };
  }
  if (dispatchMarkers.length === 0) {
    return { ok: false, reason: 'missing-dispatch-marker' };
  }
  if (dispatchMarkers.length > 1) {
    return { ok: false, reason: 'duplicate-dispatch-marker' };
  }

  const notesIndex = notesMarkers[0];
  const dispatchIndex = dispatchMarkers[0];

  // The first non-blank line must be the notes marker. This check runs before
  // the marker-order check, so an answer that opens with the dispatch marker
  // reports `text-before-notes-marker`.
  const firstNonBlank = lines.find((line) => line.trim().length > 0);
  if (firstNonBlank === undefined || firstNonBlank.trim() !== NOTES_MARKER) {
    return { ok: false, reason: 'text-before-notes-marker' };
  }
  if (notesIndex > dispatchIndex) {
    return { ok: false, reason: 'notes-after-dispatch' };
  }

  const notes = stripOuterBlank(lines.slice(notesIndex + 1, dispatchIndex));
  const dispatch = stripOuterBlank(lines.slice(dispatchIndex + 1));

  if (dispatch.length === 0) {
    return { ok: false, reason: 'empty-dispatch' };
  }

  if (textContainsSecretShape(answer)) {
    return { ok: false, reason: 'secret-shaped' };
  }

  // A character-count floor would reject concise but structurally valid
  // briefs; the structural check belongs to `lintBrief`, which requires the
  // checklist items and the D7 sections regardless of length.
  return { ok: true, dispatch, notes };
}

/** Join block lines after dropping leading and trailing blank lines. */
function stripOuterBlank(blockLines: readonly string[]): string {
  let start = 0;
  let end = blockLines.length;
  while (start < end) {
    const line = blockLines[start];
    if (line === undefined || line.trim().length !== 0) {
      break;
    }
    start += 1;
  }
  while (end > start) {
    const line = blockLines[end - 1];
    if (line === undefined || line.trim().length !== 0) {
      break;
    }
    end -= 1;
  }
  return blockLines.slice(start, end).join('\n');
}

/**
 * `containsSecretShape` (the contract the plan names) plus the lane-diff
 * registry, as the operator-coordination entities check: the short registry
 * misses shapes such as `github_pat_`. Refusing on either is the safe side.
 */
function textContainsSecretShape(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(text));
}

export interface BriefLintFinding {
  readonly rule: string; // the rule name below
  readonly label: string; // the required heading label; '' for 'not-a-brief' and 'secret-shaped'
}

export interface BriefLintResult {
  readonly ok: boolean;
  readonly findings: readonly BriefLintFinding[];
}

interface Heading {
  readonly line: number;
  readonly text: string;
}

interface RequiredSection {
  readonly rule: string;
  readonly label: string;
}

/** The six checklist items plus the three D7 sections, in findings order. */
const REQUIRED_SECTIONS: readonly RequiredSection[] = [
  { rule: 'missing-file-list', label: 'File list' },
  { rule: 'missing-commands', label: 'Commands' },
  { rule: 'missing-tier', label: 'Tier' },
  { rule: 'missing-size-line', label: 'Size' },
  { rule: 'missing-commit-line', label: 'Commit' },
  { rule: 'missing-validity-block', label: 'Validity' },
  { rule: 'missing-hard-to-undo', label: 'Hard to undo' },
  { rule: 'missing-assumptions', label: 'Assumptions' },
  { rule: 'missing-challenge-this', label: 'Challenge this' },
];

const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+)$/;

/** The checklist items the plan names as lines, which an inline line may satisfy. */
const INLINE_LABELS: ReadonlySet<string> = new Set(['tier', 'size', 'commit']);

/**
 * Normalise a heading's captured text: trimmed, trailing `#` characters
 * removed, internal whitespace collapsed to single spaces, lower-cased.
 */
function normalizeHeadingText(raw: string): string {
  return raw.trim().replace(/#+$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** True when some heading with the label has a non-blank line before the next heading. */
function sectionHasBody(headings: readonly Heading[], lines: readonly string[], label: string): boolean {
  const target = label.toLowerCase();
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i];
    if (heading === undefined || heading.text !== target) {
      continue;
    }
    const bodyStart = heading.line + 1;
    const bodyEnd = i + 1 < headings.length ? (headings[i + 1]?.line ?? lines.length) : lines.length;
    for (let j = bodyStart; j < bodyEnd; j += 1) {
      const line = lines[j];
      if (line !== undefined && line.trim().length > 0) {
        return true;
      }
    }
  }
  return false;
}

/** An optional list marker, then the tier value line (`Tier 1`, `Tier: 2`, `tier k`). */
const TIER_LINE = /^\s*(?:[-*]\s+)?tier\s*:?\s*[012k]\b/i;

/**
 * The inline forms that satisfy Tier, Size and Commit, anchored at the start
 * of a line: `Tier: 1`, `Size: about 45 minutes`, `Commit: one commit`, and the
 * authoring line `Tier 1. Size: about 45 minutes, one commit.` that
 * dispatch-conducted inserts. Prose that merely mentions the word (`Avoid
 * commit.`, `Do not commit changes.`) never satisfies an item.
 */
const INLINE_FORMS: ReadonlyMap<string, readonly RegExp[]> = new Map([
  ['tier', [TIER_LINE]],
  ['size', [/^\s*(?:[-*]\s+)?size\s*:\s*\S/i, /^\s*(?:[-*]\s+)?tier\s*:?\s*[012k]\.\s+size\s*:\s*\S/i]],
  ['commit', [/^\s*(?:[-*]\s+)?commit\s*:\s*\S/i, /^\s*(?:[-*]\s+)?tier\s*:?\s*[012k]\..*\bone commit\.?\s*$/i]],
]);

function lineIsInlineItem(rawLine: string, label: string): boolean {
  const forms = INLINE_FORMS.get(label.toLowerCase()) ?? [];
  return forms.some((form) => form.test(rawLine));
}

/**
 * CO15: refuse a brief that is missing a required section — the six checklist
 * items and the three D7 sections. It returns findings; it never throws. The
 * `secret-shaped` finding comes first when the brief carries a secret shape,
 * and the heading checks still run so it is never the only finding by itself.
 * Tier, Size, and Commit — the three items the plan names as lines — are also
 * satisfied by an inline line, so a brief carrying them without headings is
 * not rejected as missing those sections.
 */
export function lintBrief(brief: unknown): BriefLintResult {
  const findings: BriefLintFinding[] = [];

  if (typeof brief !== 'string') {
    return { ok: false, findings: [{ rule: 'not-a-brief', label: '' }] };
  }

  if (textContainsSecretShape(brief)) {
    findings.push({ rule: 'secret-shaped', label: '' });
  }

  const lines = brief.split('\n');
  const headings: Heading[] = [];
  lines.forEach((line, index) => {
    const match = HEADING_RE.exec(line);
    if (match) {
      headings.push({ line: index, text: normalizeHeadingText(match[1]) });
    }
  });

  for (const section of REQUIRED_SECTIONS) {
    if (sectionHasBody(headings, lines, section.label)) {
      continue;
    }
    if (INLINE_LABELS.has(section.label.toLowerCase()) && lines.some((line) => lineIsInlineItem(line, section.label))) {
      continue;
    }
    findings.push({ rule: section.rule, label: section.label });
  }

  return { ok: findings.length === 0, findings };
}

/** A brief `DEPENDS` line parsed into lowercase unit names, or one typed refusal. */
export type ParseBriefDependsResult =
  | { readonly ok: true; readonly units: readonly string[] }
  | { readonly ok: false; readonly reason: 'invalid-depends' };

/** The characters a single `DEPENDS` unit token may carry (case-insensitive match). */
const DEPENDS_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Cost bound: at most this many characters of `DEPENDS` text and at most this many unique units. */
const MAX_DEPENDS_LENGTH = 4096;
export const MAX_DEPENDS_UNITS = 128;

/**
 * Parse one untrusted brief `DEPENDS` line into lowercase unit names. Pure:
 * the raw value is read once through `snapshotPlainData` (maxStringLength
 * 4096), no Proxy trap or getter ever runs, and every refusal — a non-string,
 * a secret-shaped, an over-long or a syntactically malformed value — is the
 * typed `invalid-depends`, never a throw and never a silent drop.
 * `DEPENDS: none` and an absent value map to an empty unit list.
 */
export function parseBriefDepends(raw: unknown, isProxy: IsProxy): ParseBriefDependsResult {
  const INVALID: ParseBriefDependsResult = { ok: false, reason: 'invalid-depends' };
  // An absent `DEPENDS` field is an empty list; the snapshot refuses `undefined`
  // itself, so absence is decided before the one snapshot read.
  if (raw === undefined) {
    return { ok: true, units: [] };
  }
  const snap = snapshotPlainData(raw, isProxy, { maxStringLength: MAX_DEPENDS_LENGTH });
  if (!snap.ok) {
    return INVALID;
  }
  if (typeof snap.value !== 'string') {
    return INVALID;
  }
  const text = snap.value;
  if (textContainsSecretShape(text)) {
    return INVALID;
  }
  const stripped = text.replace(/^DEPENDS:\s*/i, '').trim();
  if (stripped === '' || /^none$/i.test(stripped)) {
    return { ok: true, units: [] };
  }
  const units: string[] = [];
  for (const token of stripped.split(',')) {
    const trimmed = token.trim();
    if (trimmed === '' || /^none$/i.test(trimmed) || !DEPENDS_TOKEN_PATTERN.test(trimmed)) {
      return INVALID;
    }
    const unit = trimmed.toLowerCase();
    if (!units.includes(unit)) {
      units.push(unit);
    }
  }
  if (units.length > MAX_DEPENDS_UNITS) {
    return INVALID;
  }
  return { ok: true, units };
}

/** One named unit resolved to a registered work-order id, or one typed refusal. */
export type ResolveBriefDependsResult =
  | { readonly ok: true; readonly prerequisiteWorkOrderIds: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: 'dependency-unresolvable' | 'ambiguous-dependency';
      readonly unresolvedUnit: string;
    };

/**
 * Resolve lowercase unit names to prerequisite work-order ids against the
 * same-project work orders (`laneId === 'lane-' + name`), state-aware: the
 * most recently updated `merged` order wins; otherwise exactly one live order
 * must match (`ambiguous-dependency` for several); a missing unit, an
 * all-`stopped` unit (a stopped id is never returned — admission would block
 * forever) or a self-dependency is `dependency-unresolvable`. Resolved ids are
 * deduplicated in order. Pure and total: never throws.
 */
export function resolveBriefDependsWorkOrderIds(
  units: readonly string[],
  existingOrders: readonly WorkOrderRecord[],
  selfWorkOrderId: string,
): ResolveBriefDependsResult {
  const resolved: string[] = [];
  for (const unit of units) {
    const name = unit.trim().toLowerCase();
    const matching = existingOrders.filter((order) => order.laneId === `lane-${name}`);
    const merged = matching.filter((order) => order.state === 'merged');
    let selected: WorkOrderRecord | undefined;
    if (merged.length > 0) {
      // Most recently updated merged order; ties broken deterministically by id descending.
      selected = merged.reduce((best, order) =>
        order.updatedAtIso > best.updatedAtIso ||
        (order.updatedAtIso === best.updatedAtIso && order.id > best.id)
          ? order
          : best,
      );
    } else {
      const live = matching.filter(
        (order) => order.state !== 'merged' && order.state !== 'stopped',
      );
      if (live.length > 1) {
        return { ok: false, reason: 'ambiguous-dependency', unresolvedUnit: name };
      }
      if (live.length === 1) {
        selected = live[0];
      }
    }
    if (selected === undefined || selected.id === selfWorkOrderId) {
      return { ok: false, reason: 'dependency-unresolvable', unresolvedUnit: name };
    }
    if (!resolved.includes(selected.id)) {
      resolved.push(selected.id);
    }
  }
  return { ok: true, prerequisiteWorkOrderIds: resolved };
}
