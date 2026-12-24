/**
 * ListOwnerItemsUseCase implements ListOwnerItemsPort. It is a thin read over
 * the owner item repository, optionally narrowed by project, state, kind and
 * the time an item left the open list (applied before the cut at the limit),
 * one entry per item id. Gating and gated blocks are derived from the record,
 * never stored. An invalid filter, a non-object filter or an unreadable filter
 * is refused; an unreadable store is reported as unknown. Each subject is
 * listed as it is shown, without direction marks; reading writes nothing.
 */

import {
  isOwnerItemGating,
  ownerItemGatedBlocks,
  ownerItemLeftAtIso,
  readableSubject,
  timestampErrorValue,
} from '../../domain/entities/OwnerItem.js';
import { OWNER_ITEM_KINDS, type OwnerItemKindValue } from '../../domain/value-objects/OwnerItemKind.vo.js';
import { OWNER_ITEM_STATES, type OwnerItemRecord, type OwnerItemState } from '../../domain/owner-item-records.js';
import type { OwnerItemRepositoryPort, StoredOwnerItem } from '../ports/out/OwnerItemRepositoryPort.out-port.js';
import { LIST_OWNER_ITEMS_LIMIT } from '../ports/in/ListOwnerItemsPort.in-port.js';
import type {
  ListOwnerItemsEntry,
  ListOwnerItemsPort,
  ListOwnerItemsRequest,
  ListOwnerItemsResult,
} from '../ports/in/ListOwnerItemsPort.in-port.js';

/** A plain object: prototype Object.prototype or null (e.g. Object.create(null)); arrays and class instances are not filters. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The only keys a filter may carry; any other key is a malformed filter, never an unfiltered read. */
const FILTER_KEYS: ReadonlySet<string | symbol> = new Set(['projectId', 'state', 'kind', 'leftSinceIso']);

/** The refusal reason for a `leftSinceIso`, or null when it is absent or usable with this state. */
function leftSinceError(leftSinceIso: unknown, state: unknown): string | null {
  if (leftSinceIso === undefined) return null;
  if (timestampErrorValue(leftSinceIso as string) !== null) return 'ListOwnerItems a filter field is invalid';
  if (state === 'closed' || state === 'withdrawn') return null;
  return 'ListOwnerItems leftSinceIso needs the state closed or withdrawn';
}

/** True without a `leftSinceIso`; else whether the item left the open list at that instant or later. */
function leftSince(item: OwnerItemRecord, leftSinceIso: string | undefined): boolean {
  if (leftSinceIso === undefined) return true;
  const leftAtIso = ownerItemLeftAtIso(item);
  return leftAtIso !== null && Date.parse(leftAtIso) >= Date.parse(leftSinceIso);
}

/** The record as it is listed; the stored one is left as it is. */
function shownRecord(item: OwnerItemRecord): OwnerItemRecord {
  return item.subject === null ? item : { ...item, subject: readableSubject(item.subject) };
}

export interface ListOwnerItemsDependencies {
  readonly itemRepo: OwnerItemRepositoryPort;
}

export class ListOwnerItemsUseCase implements ListOwnerItemsPort {
  constructor(private readonly deps?: ListOwnerItemsDependencies) {}

  async listOwnerItems(request?: ListOwnerItemsRequest): Promise<ListOwnerItemsResult> {
    return this.execute(request);
  }

  async execute(input?: unknown): Promise<ListOwnerItemsResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: ListOwnerItemsUseCase');
    }
    let request: ListOwnerItemsRequest;
    try {
      if (input === undefined) {
        input = {};
      }
      if (input === null || typeof input !== 'object' || Array.isArray(input) || !isPlainObject(input)) {
        return {
          outcome: 'refused',
          code: 'request',
          reason: 'ListOwnerItems requires a filter object or no argument',
        };
      }
      request = input as ListOwnerItemsRequest;
    } catch {
      // A revoked proxy throws even on the shape checks above.
      return {
        outcome: 'refused',
        code: 'request',
        reason: 'ListOwnerItems requires a filter object or no argument',
      };
    }
    let projectId: unknown;
    let state: unknown;
    let kind: unknown;
    let leftSinceIso: unknown;
    let unknownKey = false;
    try {
      unknownKey = Reflect.ownKeys(request).some((key) => !FILTER_KEYS.has(key));
      projectId = request.projectId;
      state = request.state;
      kind = request.kind;
      leftSinceIso = request.leftSinceIso;
    } catch {
      return {
        outcome: 'refused',
        code: 'request',
        reason: 'ListOwnerItems the filter could not be read',
      };
    }
    if (unknownKey) {
      return {
        outcome: 'refused',
        code: 'request',
        reason: 'ListOwnerItems the filter has an unknown key',
      };
    }
    if (
      (projectId !== undefined && (typeof projectId !== 'string' || projectId.length === 0)) ||
      (state !== undefined && !OWNER_ITEM_STATES.includes(state as never)) ||
      (kind !== undefined && !OWNER_ITEM_KINDS.includes(kind as never))
    ) {
      return {
        outcome: 'refused',
        code: 'request',
        reason: 'ListOwnerItems a filter field is invalid',
      };
    }
    const sinceError = leftSinceError(leftSinceIso, state);
    if (sinceError !== null) {
      return { outcome: 'refused', code: 'request', reason: sinceError };
    }
    let stored: readonly StoredOwnerItem[];
    try {
      stored = await this.deps.itemRepo.list({
        projectId: projectId as string | undefined,
        state: state as OwnerItemState | undefined,
        kind: kind as OwnerItemKindValue | undefined,
      });
    } catch {
      return { outcome: 'unknown', reason: 'ListOwnerItems the owner item store could not be read' };
    }
    const seen = new Set<string>();
    const items: ListOwnerItemsEntry[] = [];
    for (const { item, revision } of stored) {
      if (seen.has(item.itemId)) {
        continue;
      }
      seen.add(item.itemId);
      if (!leftSince(item, leftSinceIso as string | undefined)) {
        continue;
      }
      items.push({
        item: shownRecord(item),
        revision,
        gating: isOwnerItemGating(item),
        gatedBlocks: ownerItemGatedBlocks(item),
      });
    }
    return {
      outcome: 'listed',
      items: items.slice(0, LIST_OWNER_ITEMS_LIMIT),
      truncated: items.length > LIST_OWNER_ITEMS_LIMIT,
    };
  }
}
