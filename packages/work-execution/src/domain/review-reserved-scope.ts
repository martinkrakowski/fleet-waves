/**
 * What a code review or a pre-merge review is told about the brief: the parts
 * the brief reserves for other units, the files it owns, its one input
 * boundary line, its one bounded bytes line, its goal and the decisions in its
 * `## Not a finding` section. Nothing else of the brief is passed on, so the
 * review stays independent of it.
 *
 * The brief marks the parts with one section, `## Deferred`, holding one list
 * item per part (`- <part> -> <unit>`). A brief may also leave work out in a
 * sentence of its `## Goal`, or accept gaps in its `## Not a finding` section,
 * so those sections are carried too. A brief with none of these yields no
 * extract and the review runs without one. The caller passes the digest-verified frozen brief, never lane output.
 */

import { isTruncatedOriginalBrief } from './lane-run-handover.js';

export interface ReviewReservedScope {
  /** One line per part the brief leaves to another unit. */
  readonly reservedParts: readonly string[];
  /** The files and folders the brief owns. */
  readonly ownedPaths: readonly string[];
  /**
   * The single line of the brief that starts `Input-boundary:` (older:
   * `Hostile-input-override:`), outside code fences. Absent when the brief
   * carries no such line, more than one, or one over `MAX_RESERVED_LINE_LENGTH`
   * characters; it is never truncated.
   */
  readonly inputBoundary?: string;
  /**
   * The one `- Bounded bytes: …` bullet of the `## Hostile input` section, on
   * one line and without its list marker, outside code fences. Absent when the
   * brief has no such bullet, an empty one, one that goes on below its first
   * line, one with an invisible character, or one over
   * `MAX_REVIEW_BOUNDED_BYTES_LENGTH` characters, and when a second line of the
   * brief, in any section, names bounded bytes in any form. It is never truncated, and like
   * the goal it is absent when a fix-round handover cut the brief.
   */
  readonly boundedBytes?: string;
  /**
   * The `## Goal` section on one line, outside code fences. Absent when the
   * brief has no such section, more than one, or one over
   * `MAX_REVIEW_GOAL_LENGTH` characters; it is never truncated, because a cut
   * could drop the words that limit what a sentence leaves out. For the same
   * reason it is absent when a fix-round handover cut the brief itself.
   */
  readonly goal?: string;
  /**
   * The list items of the one `## Not a finding` section, outside code fences,
   * on one line each and in brief order. An item over `MAX_ACCEPTED_GAP_LENGTH`
   * characters or holding an invisible character is left out whole, never cut.
   * Absent when no item is left, when the section occurs more than once, or
   * when a fix-round handover cut the brief itself.
   */
  readonly acceptedGaps?: readonly string[];
}

/** The heading that opens the reserved parts; the section ends at the next heading of its level or above. */
export const RESERVED_PARTS_HEADING = '## Deferred';
/** The heading that opens the decisions a brief has already made. */
export const ACCEPTED_GAPS_HEADING = '## Not a finding';
/** The heading that opens the goal; the section ends at the next heading of its level or above. */
export const GOAL_HEADING = '## Goal';
/** The heading that opens the hostile-input rules; the section ends at the next heading of its level or above. */
export const HOSTILE_INPUT_HEADING = '## Hostile input';
/** Characters of the bounded bytes line; a longer one is not carried. */
export const MAX_REVIEW_BOUNDED_BYTES_LENGTH = 500;
/** Characters that do not show in a text; a bounded bytes line that holds one is not carried. */
export const INVISIBLE_CHARACTER = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/**
 * Characters of the goal on one line; a longer goal is not carried. A goal that states its fix points and decisions in
 * full runs to about 10,000 characters. A prompt that does not fit with it is sent without the extract.
 */
export const MAX_REVIEW_GOAL_LENGTH = 12_000;
export const MAX_RESERVED_PARTS = 10;
export const MAX_RESERVED_OWNED_PATHS = 20;
/** Decisions carried to the review. A longer list loses its end, so the limit stands well above the longest list in use (32). */
export const MAX_ACCEPTED_GAPS = 40;
export const MAX_ACCEPTED_GAP_LENGTH = 500;
/** Characters of one line of the extract; a longer one is cut. */
export const MAX_RESERVED_LINE_LENGTH = 200;

/** A CommonMark code fence line: at most three spaces, the run of markers, and what follows it. */
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})([^]*)$/;
const SECTION_HEADING = /^#{1,2} /;
const LIST_ITEM = /^[-*] +(\S.*)$/;
const NO_PART = /^(?:nothing|none|n\/a)\.?$/i;
/** The line of a brief that declares what hostile input the change handles. */
const INPUT_BOUNDARY_LINE = /^(?:Input-boundary|Hostile-input-override):/;

const BOUNDED_BYTES_LABEL = 'Bounded bytes:';
const BOUNDED_BYTES_ITEM = /^[-*] +(Bounded bytes:[^]*)$/;
const ANY_ITEM_OR_HEADING = /^(?:[-*] |#{1,6} )/;

/** At most `max` one-line entries of at most `MAX_RESERVED_LINE_LENGTH` characters; a last entry counts the rest. */
function bounded(entries: readonly string[], max: number): readonly string[] {
  const lines = entries.slice(0, max).map((entry) => {
    const line = entry.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    return line.length > MAX_RESERVED_LINE_LENGTH ? `${line.slice(0, MAX_RESERVED_LINE_LENGTH - 1)}…` : line;
  });
  return entries.length > max ? [...lines, `(${entries.length - max} more not shown)`] : lines;
}

/**
 * The marker run of the code fence that is open after `line`, or null. Only a
 * run of the same character, at least as long and with nothing after it,
 * closes a fence; one that is never closed runs to the end of the text.
 */
function openFenceAfter(open: string | null, line: string): string | null {
  const [, run, rest] = CODE_FENCE.exec(line) ?? [];
  if (run === undefined || rest === undefined) {
    return open;
  }
  if (open === null) {
    // A backtick after a backtick run makes the line inline code, not a fence.
    return run.startsWith('`') && rest.includes('`') ? null : run;
  }
  return run.startsWith(open) && rest.trim() === '' ? null : open;
}

/**
 * Every line of the prose outside code fences, with the one fence tracking the
 * brief readers share: a line inside a fence is never seen as brief content.
 */
function linesOutsideFences(prose: string, visit: (line: string) => void): void {
  let openFence: string | null = null;
  for (const line of prose.split('\n')) {
    const wasOpen = openFence !== null;
    openFence = openFenceAfter(openFence, line);
    if (!wasOpen && openFence === null) {
      visit(line);
    }
  }
}

/** The list items of one headed section, outside code fences; an indented line continues its item. */
function sectionItemsOf(prose: string, heading: string): { readonly items: readonly string[]; readonly sections: number } {
  const items: string[] = [];
  let sections = 0;
  let inSection = false;
  linesOutsideFences(prose, (line) => {
    if (SECTION_HEADING.test(line)) {
      inSection = line.trimEnd() === heading;
      sections += inSection ? 1 : 0;
    } else if (inSection) {
      const item = LIST_ITEM.exec(line)?.[1];
      if (item !== undefined) {
        items.push(item);
      } else if (/^\s+\S/.test(line) && items.length > 0) {
        items.push(`${items.pop()} ${line.trim()}`);
      }
    }
  });
  return { items, sections };
}

/** The list items of the `## Deferred` section. */
function reservedPartsOf(prose: string): readonly string[] {
  return sectionItemsOf(prose, RESERVED_PARTS_HEADING).items.filter((part) => !NO_PART.test(part.trim()));
}

/** The accepted gaps of the one `## Not a finding` section, or undefined (see `ReviewReservedScope.acceptedGaps`). */
function acceptedGapsOf(prose: string): readonly string[] | undefined {
  if (isTruncatedOriginalBrief(prose)) {
    return undefined;
  }
  const { items, sections } = sectionItemsOf(prose, ACCEPTED_GAPS_HEADING);
  if (sections !== 1) {
    return undefined;
  }
  const gaps: string[] = [];
  for (const item of items) {
    const gap = item.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    if (gap === '' || NO_PART.test(gap) || gap.length > MAX_ACCEPTED_GAP_LENGTH || INVISIBLE_CHARACTER.test(gap)) {
      continue;
    }
    gaps.push(gap);
    if (gaps.length === MAX_ACCEPTED_GAPS) {
      break;
    }
  }
  return gaps.length > 0 ? gaps : undefined;
}

/**
 * The one line of the brief that declares the input boundary, outside code
 * fences. A trailing `\r` belongs to the line ending and is dropped before the
 * length check and the copy. Two or more such lines, or one over
 * `MAX_RESERVED_LINE_LENGTH` characters, yield undefined: the line is never
 * truncated, and a repeated or over-long declaration excuses nothing.
 */
function inputBoundaryOf(prose: string): string | undefined {
  let found: string | undefined;
  let repeated = false;
  linesOutsideFences(prose, (line) => {
    if (!INPUT_BOUNDARY_LINE.test(line)) {
      return;
    }
    if (found !== undefined) {
      repeated = true;
      return;
    }
    found = line.endsWith('\r') ? line.slice(0, -1) : line;
  });
  return repeated || found === undefined || found.length > MAX_RESERVED_LINE_LENGTH ? undefined : found;
}

/** Whether `line` still belongs to the list item above it: an indented line, or one with no empty line in between. */
function continuesItem(line: string, previous: string): boolean {
  return line.trim() !== '' && (/^\s/.test(line) || previous.trim() !== '');
}

/** Whether the letters of `line` hold the words "bounded bytes" anywhere, in any markup, spacing or letter case. */
function namesBoundedBytes(line: string): boolean {
  return line.toLowerCase().replace(/[^a-z]/g, '').includes('boundedbytes');
}

/**
 * The one bounded bytes bullet of the brief, or undefined (see
 * `ReviewReservedScope.boundedBytes`). A bullet that goes on below its first
 * line is not carried: its first line alone could lack the words that limit it.
 */
function boundedBytesOf(prose: string): string | undefined {
  if (isTruncatedOriginalBrief(prose)) {
    return undefined;
  }
  let found = '';
  let count = 0;
  let inSection = false;
  let inItem = false;
  let continued = false;
  let previous = '';
  linesOutsideFences(prose, (line) => {
    if (SECTION_HEADING.test(line)) {
      inSection = line.trimEnd() === HOSTILE_INPUT_HEADING;
    }
    if (namesBoundedBytes(line)) {
      count += 1;
    }
    if (ANY_ITEM_OR_HEADING.test(line)) {
      const item = inSection ? BOUNDED_BYTES_ITEM.exec(line)?.[1] : undefined;
      inItem = item !== undefined;
      found = item ?? found;
    } else if (inItem) {
      continued ||= continuesItem(line, previous);
    }
    previous = line;
  });
  const text = found.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  const usable = found !== '' && count === 1 && !continued && !INVISIBLE_CHARACTER.test(found) && text !== BOUNDED_BYTES_LABEL;
  return usable && text.length <= MAX_REVIEW_BOUNDED_BYTES_LENGTH ? text : undefined;
}

/** The text of the brief's one `## Goal` section on one line, or undefined (see `ReviewReservedScope.goal`). */
function goalOf(prose: string): string | undefined {
  if (isTruncatedOriginalBrief(prose)) {
    return undefined;
  }
  const lines: string[] = [];
  let sections = 0;
  let inSection = false;
  linesOutsideFences(prose, (line) => {
    if (SECTION_HEADING.test(line)) {
      inSection = line.trimEnd() === GOAL_HEADING;
      sections += inSection ? 1 : 0;
    } else if (inSection) {
      lines.push(line);
    }
  });
  const goal = lines.join(' ').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return sections !== 1 || goal === '' || goal.length > MAX_REVIEW_GOAL_LENGTH ? undefined : goal;
}

/**
 * The extract of a verified brief, or undefined when the brief has no reserved
 * part, boundary line, bounded bytes line, goal or accepted gap.
 */
export function reviewReservedScopeOf(
  prose: string,
  manifest: Readonly<Record<string, unknown>>,
): ReviewReservedScope | undefined {
  const parts = reservedPartsOf(prose);
  const inputBoundary = inputBoundaryOf(prose);
  const boundedBytes = boundedBytesOf(prose);
  const goal = goalOf(prose);
  const acceptedGaps = acceptedGapsOf(prose);
  if (
    parts.length === 0 &&
    inputBoundary === undefined &&
    boundedBytes === undefined &&
    goal === undefined &&
    acceptedGaps === undefined
  ) {
    return undefined;
  }
  const declared = manifest.ownedPaths;
  const owned = Array.isArray(declared) ? declared.filter((path): path is string => typeof path === 'string') : [];
  return {
    reservedParts: bounded(parts, MAX_RESERVED_PARTS),
    ownedPaths: bounded(owned, MAX_RESERVED_OWNED_PATHS),
    ...(inputBoundary !== undefined ? { inputBoundary } : {}),
    ...(boundedBytes !== undefined ? { boundedBytes } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(acceptedGaps !== undefined ? { acceptedGaps } : {}),
  };
}
