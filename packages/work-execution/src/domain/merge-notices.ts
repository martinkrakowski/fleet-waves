/**
 * What the merge queue has to tell about its entries, read from the stored entries alone. The queue
 * is the truth; an attention item only follows from it. No clock, no I/O.
 */

import { sameRepositoryRef } from '@fleet/shared';
import {
  dropNotificationEvent,
  mergeNotificationKey,
  parkNotificationEvent,
  type MergeNotificationEvent,
} from './merge-pass-transitions.js';
import type { MergeDropReason, MergeParkReason, MergeQueueEntryRecord } from './merge-queue-records.js';

/** `merge-held` waits for a person; `merge-entry` goes on by itself or has ended. */
export const MERGE_NOTICE_KINDS = ['merge-entry', 'merge-held'] as const;
export type MergeNoticeKind = (typeof MERGE_NOTICE_KINDS)[number];

export type MergeNotice =
  | { readonly action: 'raise'; readonly kind: MergeNoticeKind; readonly summary: string }
  | { readonly action: 'resolve' }
  | { readonly action: 'none' };

/**
 * `seen`: it ended before the first live pass, so nothing was opened. `unsettled`: the item is being
 * changed and may be open or closed. `told`: the item is open and says what the key stands for.
 */
export const MERGE_NOTICE_ITEM_STATES = ['seen', 'unsettled', 'told'] as const;
export type MergeNoticeItemState = (typeof MERGE_NOTICE_ITEM_STATES)[number];

/** What is remembered about the attention item of one pull request. */
export interface MergeNoticeItem {
  readonly projectId: string;
  /** `<owner>/<repo>#<number>`. */
  readonly ref: string;
  /** `<event>:<entry id>`. */
  readonly key: string;
  readonly state: MergeNoticeItemState;
}

export type MergeNoticeStep =
  | {
      readonly action: 'raise';
      readonly item: MergeNoticeItem;
      readonly kind: MergeNoticeKind;
      readonly summary: string;
      readonly workOrderId: string | null;
    }
  | { readonly action: 'close'; readonly item: MergeNoticeItem };

/** A drop that somebody chose needs nobody's attention. */
const CHOSEN_DROP_REASONS: readonly (string | null)[] = ['closed', 'operator-dropped'];

export function mergeNoticeRef(entry: MergeQueueEntryRecord): string {
  return `${entry.repository.owner}/${entry.repository.repo}#${entry.pullRequest}`;
}

/** One item for each project and pull request; the attention store ignores the letter case of the reference. */
export function mergeNoticeItemId(item: Pick<MergeNoticeItem, 'projectId' | 'ref'>): string {
  return `${item.projectId} ${item.ref.toLowerCase()}`;
}

/** The event the stored entry stands for now, or null while it is on its way or was replaced. */
export function dueMergeNotification(entry: MergeQueueEntryRecord): MergeNotificationEvent | null {
  if (entry.state === 'merged') {
    return 'merged';
  }
  if (entry.state === 'dropped') {
    return dropNotificationEvent(entry.reason as MergeDropReason);
  }
  return entry.state === 'parked' ? parkNotificationEvent(entry.reason as MergeParkReason) : null;
}

/** Whether `entry` is the newest entry of its pull request; an older one has nothing more to say. */
export function isNewestEntryOfPull(
  entry: MergeQueueEntryRecord,
  entries: readonly MergeQueueEntryRecord[],
): boolean {
  const at = Date.parse(entry.enqueuedAtIso);
  return !entries.some((other) => {
    if (
      other.pullRequest !== entry.pullRequest ||
      other.entryId === entry.entryId ||
      !sameRepositoryRef(other.repository, entry.repository)
    ) {
      return false;
    }
    const otherAt = Date.parse(other.enqueuedAtIso);
    return otherAt > at || (otherAt === at && other.entryId > entry.entryId);
  });
}

/** What to do with the attention item of the pull request. The text is fixed for each event. */
export function mergeNotice(entry: MergeQueueEntryRecord): MergeNotice {
  const event = dueMergeNotification(entry);
  if (event === null) {
    return { action: 'none' };
  }
  const ref = mergeNoticeRef(entry);
  if (entry.state === 'merged') {
    return { action: 'resolve' };
  }
  if (entry.state === 'dropped') {
    return entry.runId !== null || CHOSEN_DROP_REASONS.includes(entry.reason)
      ? { action: 'resolve' }
      : {
          action: 'raise',
          kind: 'merge-entry',
          summary: `${ref} left the merge queue without a merge (entry ${entry.entryId}).`,
        };
  }
  if (event === 'forge-error-exhausted') {
    return {
      action: 'raise',
      kind: 'merge-held',
      summary:
        `${ref} is held because the forge did not accept the merge (entry ${entry.entryId}). ` +
        `To try again: fleet-v2 merge retry ${entry.entryId}`,
    };
  }
  return event === 'veto-hold'
    ? {
        action: 'raise',
        kind: 'merge-held',
        summary: `${ref} is held for an operator in the merge queue (entry ${entry.entryId}).`,
      }
    : { action: 'raise', kind: 'merge-entry', summary: `${ref} is parked in the merge queue (entry ${entry.entryId}).` };
}

function itemOf(entry: MergeQueueEntryRecord, projectId: string, state: MergeNoticeItemState): MergeNoticeItem | null {
  const event = dueMergeNotification(entry);
  return event === null
    ? null
    : { projectId, ref: mergeNoticeRef(entry), key: mergeNotificationKey(event, entry.entryId), state };
}

/** The memory of the first live pass: a drop from before it is old and is not announced. */
export function firstMergeNoticeItems(
  entries: readonly MergeQueueEntryRecord[],
  projectId: string,
): readonly MergeNoticeItem[] {
  return entries
    .filter((entry) => entry.state === 'dropped' && mergeNotice(entry).action === 'raise' && isNewestEntryOfPull(entry, entries))
    .map((entry) => itemOf(entry, projectId, 'seen'))
    .filter((item) => item !== null);
}

/**
 * The steps that bring the attention items to what the entries of one repository stand for: raises
 * first, the parked entries before the dropped ones and then the newest, and after them the closes.
 * An item whose entry was replaced stays until the new entry has something to tell.
 */
export function mergeNoticeSteps(
  entries: readonly MergeQueueEntryRecord[],
  items: readonly MergeNoticeItem[],
  projectId: string,
): readonly MergeNoticeStep[] {
  const left = new Map(items.map((item) => [mergeNoticeItemId(item), item]));
  const raises: { readonly parked: boolean; readonly entryId: string; readonly step: MergeNoticeStep }[] = [];
  const closes: MergeNoticeStep[] = [];
  for (const entry of entries.filter((candidate) => isNewestEntryOfPull(candidate, entries))) {
    const id = mergeNoticeItemId({ projectId, ref: mergeNoticeRef(entry) });
    const known = left.get(id);
    left.delete(id);
    const notice = mergeNotice(entry);
    const item = itemOf(entry, projectId, 'told');
    if (notice.action === 'raise' && item !== null) {
      if (known?.key !== item.key || known.state === 'unsettled') {
        const step = { ...notice, item, workOrderId: entry.workOrderId };
        raises.push({ parked: entry.state === 'parked', entryId: entry.entryId, step });
      }
    } else if (known !== undefined && (notice.action === 'resolve' || known.key.endsWith(`:${entry.entryId}`))) {
      closes.push({ action: 'close', item: known });
    }
  }
  left.forEach((item) => closes.push({ action: 'close', item }));
  raises.sort((a, b) => Number(b.parked) - Number(a.parked) || (a.entryId > b.entryId ? -1 : 1));
  return [...raises.map(({ step }) => step), ...closes];
}
