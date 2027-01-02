/**
 * Decides which side may merge a change during the cutover (plan §3.4 / §3.7).
 * Pure: no store, no clock, no side effects. Both the cutover record and the
 * shell train's stop mark must agree before the platform may merge; neither is
 * enough alone because either can be old, lost or restored from a backup.
 */

import { isZonedIsoDateTime } from './conductor-halt.js';
import type { CutoverRecord } from './cutover-records.js';

export type MergeOwner = 'shell' | 'platform' | 'none';

export type MergeOwnerRecordRead =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly record: Pick<CutoverRecord, 'state' | 'revision'> }
  | { readonly status: 'unknown-version' }
  | { readonly status: 'unreadable' };

/** What the stop mark says. `stopped` needs no side: only the exact answer to a platform mark gives it. */
export type ShellStopRead =
  | { readonly status: 'running'; readonly revision: number | null }
  | { readonly status: 'stopping'; readonly revision: number }
  | { readonly status: 'stopped'; readonly revision: number; readonly atIso?: string }
  | { readonly status: 'unreadable' };

export type ShellStopMark = {
  readonly side: 'platform' | 'shell';
  readonly revision: number;
  readonly atIso: string;
};

const MAX_REVISION = 1_000_000_000;
const MAX_MARK_TEXT_LENGTH = 128;
const NORMALIZED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MARK_PATTERN = /^(platform|shell) ([1-9][0-9]{0,9}) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\n$/;

/**
 * Which side may merge now. The stop-mark read is required so no caller can
 * leave it out. `missing`/`shadow`/`rolled-back` => shell. `switched`/`retired`
 * => platform only when the shell has answered the mark of the switch itself.
 * Anything unreadable, unknown, or mismatched => none.
 *
 * A switch writes its mark at the revision its own record then has. A retire
 * follows a switched record only, raises the revision by one and writes no mark,
 * so the mark of the switch is exactly one below a retired record.
 */
export function mergeOwnerOf(read: MergeOwnerRecordRead, stop: ShellStopRead): MergeOwner {
  switch (read.status) {
    case 'missing':
      return 'shell';
    case 'ok': {
      switch (read.record.state) {
        case 'shadow':
        case 'rolled-back':
          return 'shell';
        case 'switched':
          return ownerAfterSwitchAt(read.record.revision, stop);
        case 'retired':
          return ownerAfterSwitchAt(read.record.revision - 1, stop);
        default:
          return 'none';
      }
    }
    case 'unknown-version':
    case 'unreadable':
      return 'none';
    default:
      return 'none';
  }
}

/** The platform, once the shell has answered the mark of the switch at this revision; else nobody. */
function ownerAfterSwitchAt(switchRevision: number, stop: ShellStopRead): MergeOwner {
  return stop.status === 'stopped' && stop.revision === switchRevision ? 'platform' : 'none';
}

/** Formats a stop mark as the exact one-line text the shell train reads, or null for invalid input. */
export function formatShellStopMark(mark: ShellStopMark): string | null {
  if (!Number.isSafeInteger(mark.revision) || mark.revision < 1 || mark.revision > MAX_REVISION) {
    return null;
  }
  if (!isZonedIsoDateTime(mark.atIso)) {
    return null;
  }
  const atIso = new Date(Date.parse(mark.atIso)).toISOString();
  if (!NORMALIZED_AT_PATTERN.test(atIso)) {
    return null;
  }
  return `${mark.side} ${mark.revision} ${atIso}\n`;
}

/** Parses only the exact text that `formatShellStopMark` writes; anything else is null. */
export function parseShellStopMark(text: string): ShellStopMark | null {
  if (text.length > MAX_MARK_TEXT_LENGTH) {
    return null;
  }
  const match = MARK_PATTERN.exec(text);
  if (match === null) {
    return null;
  }
  const side = match[1] as ShellStopMark['side'];
  const revision = Number(match[2]);
  const atIso = match[3];
  if (atIso === undefined) {
    return null;
  }
  const mark: ShellStopMark = { side, revision, atIso };
  return formatShellStopMark(mark) === text ? mark : null;
}

/** True only when the mark is a parsed platform mark and the answer text is exactly that mark. */
export function isShellStopAcknowledged(markText: string, ackText: string): boolean {
  const mark = parseShellStopMark(markText);
  if (mark === null || mark.side !== 'platform') {
    return false;
  }
  return markText === ackText;
}
