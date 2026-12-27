/**
 * What a code review or a pre-merge review is told about the brief: the parts
 * the brief reserves for other units, the files it owns, its one input
 * boundary line and its goal. Nothing else of the brief is passed on, so the review stays
 * independent of it.
 *
 * The brief marks the parts with one section, `## Deferred`, holding one list
 * item per part (`- <part> -> <unit>`). A brief may also leave work out in a
 * sentence of its `## Goal`, so that section is carried too. A brief with none
 * of the three yields no extract and the review runs without one. The caller passes the digest-verified frozen brief, never lane output.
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
   * The `## Goal` section on one line, outside code fences. Absent when the
   * brief has no such section, more than one, or one over
   * `MAX_REVIEW_GOAL_LENGTH` characters; it is never truncated, because a cut
   * could drop the words that limit what a sentence leaves out. For the same
   * reason it is absent when a fix-round handover cut the brief itself.
   */
  readonly goal?: string;
}

/** The heading that opens the reserved parts; the section ends at the next heading of its level or above. */
export const RESERVED_PARTS_HEADING = '## Deferred';
/** The heading that opens the goal; the section ends at the next heading of its level or above. */
export const GOAL_HEADING = '## Goal';
/** Characters of the goal on one line; a longer goal is not carried. */
export const MAX_REVIEW_GOAL_LENGTH = 2000;
export const MAX_RESERVED_PARTS = 10;
export const MAX_RESERVED_OWNED_PATHS = 20;
/** Characters of one line of the extract; a longer one is cut. */
export const MAX_RESERVED_LINE_LENGTH = 200;

/** A CommonMark code fence line: at most three spaces, the run of markers, and what follows it. */
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})([^]*)$/;
const SECTION_HEADING = /^#{1,2} /;
const LIST_ITEM = /^[-*] +(\S.*)$/;
const NO_PART = /^(?:nothing|none|n\/a)\.?$/i;
/** The line of a brief that declares what hostile input the change handles. */
const INPUT_BOUNDARY_LINE = /^(?:Input-boundary|Hostile-input-override):/;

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

/** The list items of the `## Deferred` section, outside code fences; an indented line continues its item. */
function reservedPartsOf(prose: string): readonly string[] {
  const parts: string[] = [];
  let inSection = false;
  linesOutsideFences(prose, (line) => {
    if (SECTION_HEADING.test(line)) {
      inSection = line.trimEnd() === RESERVED_PARTS_HEADING;
    } else if (inSection) {
      const item = LIST_ITEM.exec(line)?.[1];
      if (item !== undefined) {
        parts.push(item);
      } else if (/^\s+\S/.test(line) && parts.length > 0) {
        parts.push(`${parts.pop()} ${line.trim()}`);
      }
    }
  });
  return parts.filter((part) => !NO_PART.test(part.trim()));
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

/** The extract of a verified brief, or undefined when the brief has no reserved part, boundary line or goal. */
export function reviewReservedScopeOf(
  prose: string,
  manifest: Readonly<Record<string, unknown>>,
): ReviewReservedScope | undefined {
  const parts = reservedPartsOf(prose);
  const inputBoundary = inputBoundaryOf(prose);
  const goal = goalOf(prose);
  if (parts.length === 0 && inputBoundary === undefined && goal === undefined) {
    return undefined;
  }
  const declared = manifest.ownedPaths;
  const owned = Array.isArray(declared) ? declared.filter((path): path is string => typeof path === 'string') : [];
  return {
    reservedParts: bounded(parts, MAX_RESERVED_PARTS),
    ownedPaths: bounded(owned, MAX_RESERVED_OWNED_PATHS),
    ...(inputBoundary !== undefined ? { inputBoundary } : {}),
    ...(goal !== undefined ? { goal } : {}),
  };
}
