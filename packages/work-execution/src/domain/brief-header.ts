// Settings a developer writes for one work order in the brief's header: the lines before its first `## ` heading.
import { parseLaneRunFixRoundLimit } from './lane-run-records.js';
import type { LaneRunFixRoundLimit } from './lane-run-records.js';

/** The brief's lines before the first `## ` heading; a line ends at LF, CRLF or a bare CR. */
export function briefHeaderLines(proseMarkdown: string): readonly string[] {
  const lines = proseMarkdown.split(/\r\n|\r|\n/u);
  const heading = lines.findIndex((line) => line.startsWith('## '));
  return heading === -1 ? lines : lines.slice(0, heading);
}

/**
 * The header lines that mean to set `<first>-<second>:`, whatever stands before the first letter (a list marker, bold,
 * a quote) or between and after the two words. The caller refuses each one it cannot read, so none is silently ignored.
 */
export function briefDirectiveLines(proseMarkdown: string, first: string, second: string): readonly string[] {
  const directive = new RegExp(`^[^\\p{L}]*${first}[^\\p{L}\\p{N}:]+${second}[^\\p{L}\\p{N}:]*:`, 'iu');
  return briefHeaderLines(proseMarkdown).filter((line) => directive.test(line));
}

export const BRIEF_FIX_ROUNDS_INVALID = "the brief header must hold at most one line 'Fix-rounds: 1' or 'Fix-rounds: 2'";

/**
 * The header line `Fix-rounds: 1|2`, with an optional reason after the number. No line answers `undefined`
 * (the installation's setting applies); a repeated or unreadable line is refused, never ignored.
 */
export function readBriefFixRounds(
  proseMarkdown: string,
): { readonly ok: true; readonly limit: LaneRunFixRoundLimit | undefined } | { readonly ok: false; readonly reason: string } {
  const lines = briefDirectiveLines(proseMarkdown, 'fix', 'rounds');
  if (lines.length === 0) {
    return { ok: true, limit: undefined };
  }
  const value = /^Fix-rounds: ([12])(?: |$)/u.exec(lines[0]!)?.[1];
  const limit = parseLaneRunFixRoundLimit(Number(value));
  return lines.length > 1 || limit === undefined
    ? { ok: false, reason: BRIEF_FIX_ROUNDS_INVALID }
    : { ok: true, limit };
}
