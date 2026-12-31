// A check whose worktree `.git` folder changed has no result. The step result that says so carries a detail token made
// of the check wrapper's own reason line, for the park, its label and the status view.

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';

const TOKEN_PREFIX = 'git-folder-';
/** The longest detail a run journal result takes. */
const MAX_TOKEN_LENGTH = 64;
/** The forms of the wrapper's line. Any other text is not copied. */
const WRAPPER_REASON = /^the \.git folder of the worktree ((?:changed|could not be compared)[a-z0-9 ,.-]*)$/;

/** The detail token of a reason line: its words joined by `-`, cut to the journal's bound. */
export function gitFolderChangeDetail(reason: string): string {
  const words = WRAPPER_REASON.exec(reason)?.[1] ?? 'changed';
  return (TOKEN_PREFIX + words.replace(/[^a-z0-9]+/g, '-')).slice(0, MAX_TOKEN_LENGTH).replace(/-+$/, '');
}

export function isGitFolderChangeDetail(detail: unknown): detail is string {
  return typeof detail === 'string' && detail.startsWith(TOKEN_PREFIX);
}

/** The token when the run's latest completed gate or accept result says that the folder changed, else null. */
export function gitFolderChangeOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const parsed = entry.kind === 'result' && entry.runId === runId && entry.outcome === 'completed' ? parseLaneRunKey(entry.key) : null;
    if (parsed?.kind === 'step' && (parsed.step === 'gate' || parsed.step === 'accept')) {
      return isGitFolderChangeDetail(entry.detail) ? entry.detail : null;
    }
  }
  return null;
}
