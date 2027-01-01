// @generated inbound contract scaffold — refined for lane WB3a-3-1.
/**
 * ListOwnerItemsPort: list owner items, optionally by project, state, kind and
 * the time they left the open list, one entry per item id. Gating is derived, never stored; reading writes
 * nothing.
 */

import type { OwnerItemBlockRecord, OwnerItemRecord, OwnerItemState } from '../../../domain/owner-item-records.js';
import type { OwnerItemKindValue } from '../../../domain/value-objects/OwnerItemKind.vo.js';

export interface ListOwnerItemsRequest {
  readonly projectId?: string;
  readonly state?: OwnerItemState;
  readonly kind?: OwnerItemKindValue;
  /** Keeps only items that left the open list at this time or later; needs `state` closed or withdrawn. */
  readonly leftSinceIso?: string;
  /** Skips this many matching items, so that a caller can read past the limit page by page. */
  readonly offset?: number;
}

export interface ListOwnerItemsEntry {
  readonly item: OwnerItemRecord;
  readonly revision: number;
  /** isOwnerItemGating(item): open, a gating kind, and a lane or work-order block. */
  readonly gating: boolean;
  /** ownerItemGatedBlocks(item), in input order; empty when not gating. */
  readonly gatedBlocks: readonly OwnerItemBlockRecord[];
}

export const LIST_OWNER_ITEMS_LIMIT = 200;
export type ListOwnerItemsRefusalCode = 'request';
export type ListOwnerItemsResult =
  | { readonly outcome: 'listed'; readonly items: readonly ListOwnerItemsEntry[]; readonly truncated: boolean }
  | { readonly outcome: 'refused'; readonly code: ListOwnerItemsRefusalCode; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

export interface ListOwnerItemsPort {
  listOwnerItems(request?: ListOwnerItemsRequest): Promise<ListOwnerItemsResult>;
}
