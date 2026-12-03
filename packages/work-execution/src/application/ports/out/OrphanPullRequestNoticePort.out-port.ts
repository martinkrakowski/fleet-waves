/**
 * OrphanPullRequestNoticePort (H21): raise, clear and list the attention item
 * of one orphan pull request, keyed by its repository and number (subject kind
 * `pr`). A repeat refreshes the open item and never adds a second. The item
 * grants and blocks nothing; the summary is fixed text from ids and codes.
 * A failed call is a value, never a throw.
 */

import type { OrphanCause } from '../../../domain/orphan-pull-requests.js';

export interface RaiseOrphanPullRequestNoticeCommand {
  readonly number: number;
  readonly cause: OrphanCause;
  readonly runId: string | null;
  readonly workOrderId: string | null;
}

export type OrphanPullRequestNoticeResult =
  | { readonly outcome: 'raised' | 'refreshed' | 'reopened' | 'cleared' | 'unchanged' | 'not-found' }
  | { readonly outcome: 'refused'; readonly reason: string };

export type ListOpenOrphanPullRequestNoticesResult =
  | { readonly outcome: 'found'; readonly numbers: readonly number[] }
  | { readonly outcome: 'unavailable' };

export interface OrphanPullRequestNoticePort {
  raiseOrphanPullRequestNotice(command: RaiseOrphanPullRequestNoticeCommand): Promise<OrphanPullRequestNoticeResult>;
  clearOrphanPullRequestNotice(number: number): Promise<OrphanPullRequestNoticeResult>;
  listOpenOrphanPullRequestNotices(): Promise<ListOpenOrphanPullRequestNoticesResult>;
}
