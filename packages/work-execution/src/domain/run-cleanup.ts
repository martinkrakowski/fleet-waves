/**
 * The final clean-up of a merged run, recorded as facts and never as a run state: `merged` stays the last state, so a
 * failed clean-up can never look like an unfinished merge. A clean-up is an intent, written before anything is removed,
 * and a result. Both are `collect` entries of the run's latest attempt, beside the entry that records the removal: a new
 * run-journal key would make that journal unreadable to an older build, a new detail here is skipped by one.
 *
 * An intent without a result never blocks: whoever looks at the run next, the hourly job included, finishes the
 * clean-up and writes the result. Pure: no store, no clock.
 */

import type { ActionJournalEntryRecord } from './execution-records.js';

const RUN_CLEANUP_DETAIL_VERSION = 'run-cleanup/v1';
/** `removed`, `already-removed`, or `refused:<why>`; the code is one of the clean-up's own fixed reasons. */
export type RunCleanupOutcome = 'removed' | 'already-removed' | `refused:${string}`;

interface RunCleanupSubject {
  readonly runId: string;
  readonly attempt: { readonly id: string; readonly workOrderId: string; readonly baseCommit: string };
  /** Which clean-up of the run this is, from 1. */
  readonly ordinal: number;
  readonly nowIso: string;
}

/** The intent (`outcome` null) or the result of a clean-up. Its id is fixed by the run and ordinal, so it is written once. */
export function runCleanupEntry(subject: RunCleanupSubject, outcome: RunCleanupOutcome | null): ActionJournalEntryRecord {
  const { runId, attempt, ordinal, nowIso } = subject;
  const refused = outcome?.startsWith('refused:') === true;
  return {
    id: [attempt.id, 'collect', 'run-cleanup', runId, String(ordinal), outcome === null ? 'intent' : 'result'].join(':'),
    attemptId: attempt.id,
    workOrderId: attempt.workOrderId,
    action: 'collect',
    baseCommit: attempt.baseCommit,
    recordedAtIso: nowIso,
    status: outcome === null ? 'intent-recorded' : refused ? 'refused' : 'completed',
    sessionId: null,
    detail: `${RUN_CLEANUP_DETAIL_VERSION} run=${runId} n=${String(ordinal)} ${outcome === null ? 'intent' : `result=${encodeURIComponent(outcome)}`}`,
  };
}

/** The run's clean-up without a result, if any, and the ordinal a new one takes. */
export function runCleanupState(
  entries: readonly ActionJournalEntryRecord[],
  runId: string,
): { readonly open: number | null; readonly next: number } {
  const begun = new Set<number>();
  const ended = new Set<number>();
  for (const entry of entries) {
    const match = /^run-cleanup\/v1 run=(\S+) n=([1-9][0-9]{0,5}) (intent|result=\S+)$/.exec(entry.detail ?? '');
    if (entry.action === 'collect' && match?.[1] === runId) {
      (match[3] === 'intent' ? begun : ended).add(Number(match[2]));
    }
  }
  const open = [...begun].filter((ordinal) => !ended.has(ordinal));
  return { open: open.length === 0 ? null : Math.max(...open), next: Math.max(0, ...begun, ...ended) + 1 };
}
