/**
 * Pure decision rule for re-issuing a held run start request after the main
 * branch head moves. The rule validates its entire input through one exact
 * plain-record read, never throws, and fails closed to `skip / invalid-entry`
 * for any malformed or hostile shape.
 */

import { readExactPlainRecord } from './plain-record-reads.js';

export interface HeldDispatchEntry {
  readonly requestId: string;
  readonly workOrderId: string;
  readonly baseCommitSha: string;
  readonly briefPath: string;
  readonly projectId: string;
  /**
   * Why the store holds the request, as recorded there. Only `base-moved` is started again here: an
   * operator's hold, a stopped unit or an overlap hold ends in its own way.
   */
  readonly holdReason: string;
}

export type HeldDispatchBaseCheck = 'valid' | 'mismatch' | 'unknown';

export type RetryHeldDispatchDecision =
  | { readonly action: 'reissue'; readonly workOrderId: string; readonly nextBaseCommitSha: string }
  | { readonly action: 'raise-attention'; readonly reason: 'base-mismatch'; readonly workOrderId: string }
  | { readonly action: 'skip'; readonly reason: 'already-running' | 'same-base' | 'base-check-unknown' | 'other-hold' | 'invalid-entry' };

/** The one hold this rule ends. */
export const BASE_MOVED_HOLD = 'base-moved';

const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const INPUT_KEYS = ['entry', 'currentMainSha', 'activeWorkOrderIds', 'baseCheck'] as const;
const ENTRY_KEYS = ['requestId', 'workOrderId', 'baseCommitSha', 'briefPath', 'projectId', 'holdReason'] as const;

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

function isBaseCheck(value: unknown): value is HeldDispatchBaseCheck {
  return value === 'valid' || value === 'mismatch' || value === 'unknown';
}

function invalid(): RetryHeldDispatchDecision {
  return { action: 'skip', reason: 'invalid-entry' };
}

function readEntry(value: unknown): HeldDispatchEntry | null {
  const record = readExactPlainRecord(value, ENTRY_KEYS);
  if (record === null) return null;
  const { requestId, workOrderId, baseCommitSha, briefPath, projectId, holdReason } = record;
  if (!isNonEmptyText(requestId) || !isNonEmptyText(workOrderId)) return null;
  if (!isNonEmptyText(briefPath) || !isNonEmptyText(projectId)) return null;
  if (!isNonEmptyText(holdReason) || !isCommitSha(baseCommitSha)) return null;
  return { requestId, workOrderId, baseCommitSha, briefPath, projectId, holdReason };
}

function decideValidated(
  entry: HeldDispatchEntry,
  currentMainSha: string,
  activeWorkOrderIds: ReadonlySet<string>,
  baseCheck: HeldDispatchBaseCheck,
): RetryHeldDispatchDecision {
  if (entry.holdReason !== BASE_MOVED_HOLD) {
    return { action: 'skip', reason: 'other-hold' };
  }
  if (activeWorkOrderIds.has(entry.workOrderId)) {
    return { action: 'skip', reason: 'already-running' };
  }
  if (entry.baseCommitSha.toLowerCase() === currentMainSha.toLowerCase()) {
    return { action: 'skip', reason: 'same-base' };
  }
  if (baseCheck === 'unknown') {
    return { action: 'skip', reason: 'base-check-unknown' };
  }
  if (baseCheck === 'mismatch') {
    return { action: 'raise-attention', reason: 'base-mismatch', workOrderId: entry.workOrderId };
  }
  return { action: 'reissue', workOrderId: entry.workOrderId, nextBaseCommitSha: currentMainSha };
}

export function decideRetryHeldDispatch(input: {
  readonly entry: HeldDispatchEntry;
  readonly currentMainSha: string;
  readonly activeWorkOrderIds: ReadonlySet<string>;
  readonly baseCheck: HeldDispatchBaseCheck;
}): RetryHeldDispatchDecision {
  try {
    const record = readExactPlainRecord(input, INPUT_KEYS);
    if (record === null) return invalid();
    const entry = readEntry(record.entry);
    if (entry === null) return invalid();
    if (!isCommitSha(record.currentMainSha)) return invalid();
    if (!(record.activeWorkOrderIds instanceof Set)) return invalid();
    if (!isBaseCheck(record.baseCheck)) return invalid();
    return decideValidated(entry, record.currentMainSha, record.activeWorkOrderIds, record.baseCheck);
  } catch {
    return invalid();
  }
}
