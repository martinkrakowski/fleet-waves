/**
 * The pure decision half of stale-attention cleaning. Given stored
 * attention items and subject-scoped sets of ended run, attempt, reservation
 * and work-order refs, names the items that should be cleared as stale. Pure
 * domain code: no clock, no filesystem, no I/O, no mutation of the input. It
 * only decides; wiring it into a use case and into the compaction path is a
 * later unit.
 */
import { readPlainRecord, type PlainRecordSchema } from '@fleet/shared';
import type { AttentionItemRecord } from './attention-item-records.js';
import { isSecretShaped } from './entities/AttentionItem.js';
import {
  ATTENTION_ITEM_ID_PATTERN,
  ATTENTION_ITEM_STATES,
  ATTENTION_ITEM_SUBJECT_KINDS,
  ATTENTION_ITEM_SLUG_REF_PATTERN,
  ATTENTION_ITEM_WORKTREE_REF_PATTERN,
  ATTENTION_ITEM_PR_REF_PATTERN,
  ATTENTION_ITEM_PROJECT_ID_PATTERN,
} from './attention-item-records.js';
import type { AttentionItemState, AttentionItemSubjectKind } from './attention-item-records.js';

export interface AttentionCompactionInput {
  /** Stored attention items, in store order. */
  readonly items: readonly AttentionItemRecord[];
  /** The `run` subject refs whose run has reached a terminal state. */
  readonly terminalRunRefs: readonly string[];
  /**
   * The `attempt` subject refs whose attempt has ended AND no longer holds a
   * reservation: an ended attempt whose slot is still held must stay visible.
   * This planner cannot check slot ownership and does not claim to.
   */
  readonly terminalAttemptRefs?: readonly string[];
  /** The `reservation` subject refs whose slot has been released. */
  readonly releasedReservationRefs?: readonly string[];
  /** The `work-order` subject refs whose work order reached a terminal state. */
  readonly terminalWorkOrderRefs?: readonly string[];
}

export interface AttentionCompactionPlan {
  /** Item ids to clear as stale, in the order the items appeared in `items`. */
  readonly staleItemIds: readonly string[];
}

export const ATTENTION_COMPACTION_MAX_ITEMS = 1024;
export const ATTENTION_COMPACTION_MAX_REFS = 1024;
export const ATTENTION_COMPACTION_MAX_STRING = 256;

export type AttentionCompactionRefusalCode = 'invalid';

export type AttentionCompactionResult =
  | { readonly success: true; readonly value: AttentionCompactionPlan }
  | { readonly success: false; readonly error: Error; readonly code: AttentionCompactionRefusalCode };

interface AttentionCompactionSnapshot {
  items: ReadonlyArray<{
    itemId: string;
    state: AttentionItemState;
    subject: { readonly kind: AttentionItemSubjectKind; readonly ref: string };
  }>;
  terminalRunRefs: readonly string[];
  terminalAttemptRefs?: readonly string[];
  releasedReservationRefs?: readonly string[];
  terminalWorkOrderRefs?: readonly string[];
}

function subjectRefError(kind: AttentionItemSubjectKind, ref: string): string | null {
  if (kind === 'worktree' && !ATTENTION_ITEM_WORKTREE_REF_PATTERN.test(ref)) {
    return 'AttentionItem worktree subject ref must be a wt-<12 hex> digest, never a path';
  }
  if (kind === 'pr' && !ATTENTION_ITEM_PR_REF_PATTERN.test(ref)) {
    return 'AttentionItem pr subject ref must be <owner>/<repo>#<number>';
  }
  if (kind === 'project' && !ATTENTION_ITEM_PROJECT_ID_PATTERN.test(ref)) {
    return 'AttentionItem project subject ref must be a project id';
  }
  if (kind !== 'worktree' && kind !== 'pr' && kind !== 'project' && !ATTENTION_ITEM_SLUG_REF_PATTERN.test(ref)) {
    return 'AttentionItem subject ref must be an id slug, never a path';
  }
  return null;
}

function slugRefError(ref: string, label: string): string | null {
  if (!ATTENTION_ITEM_SLUG_REF_PATTERN.test(ref)) {
    return `AttentionItem ${label} ref must be an id slug, never a path`;
  }
  return null;
}

function itemIdError(value: string): string | null {
  if (!ATTENTION_ITEM_ID_PATTERN.test(value)) {
    return 'AttentionItem itemId must be printable ASCII without space, 1-256 characters';
  }
  if (isSecretShaped(value)) {
    return 'AttentionItem itemId contains a secret-shaped value and was refused';
  }
  return null;
}

const REF_LIST_SCHEMA = {
  kind: 'array' as const,
  maxLength: ATTENTION_COMPACTION_MAX_REFS,
  items: { kind: 'string' as const, maxLength: ATTENTION_COMPACTION_MAX_STRING },
};

const OPTIONAL_REF_LIST_SCHEMA = { ...REF_LIST_SCHEMA, optional: true as const };

const ATTENTION_COMPACTION_SCHEMA = {
  items: {
    kind: 'array' as const,
    maxLength: ATTENTION_COMPACTION_MAX_ITEMS,
    items: {
      kind: 'record' as const,
      schema: {
        itemId: { kind: 'string' as const, maxLength: ATTENTION_COMPACTION_MAX_STRING },
        state: { kind: 'literal' as const, values: ATTENTION_ITEM_STATES },
        subject: {
          kind: 'record' as const,
          schema: {
            kind: { kind: 'literal' as const, values: ATTENTION_ITEM_SUBJECT_KINDS },
            ref: { kind: 'string' as const, maxLength: ATTENTION_COMPACTION_MAX_STRING },
          },
        },
      },
    },
  },
  terminalRunRefs: REF_LIST_SCHEMA,
  terminalAttemptRefs: OPTIONAL_REF_LIST_SCHEMA,
  releasedReservationRefs: OPTIONAL_REF_LIST_SCHEMA,
  terminalWorkOrderRefs: OPTIONAL_REF_LIST_SCHEMA,
} satisfies PlainRecordSchema;

function refusal(): AttentionCompactionResult {
  return { success: false, error: new Error('AttentionCompaction input could not be read'), code: 'invalid' };
}

function invalidItems(items: AttentionCompactionSnapshot['items']): boolean {
  for (const item of items) {
    if (itemIdError(item.itemId) !== null) {
      return true;
    }
    if (subjectRefError(item.subject.kind, item.subject.ref) !== null) {
      return true;
    }
  }
  return false;
}

function invalidRefLists(snapshot: AttentionCompactionSnapshot): boolean {
  const refLists: ReadonlyArray<readonly [readonly string[] | undefined, string]> = [
    [snapshot.terminalRunRefs, 'run'],
    [snapshot.terminalAttemptRefs, 'attempt'],
    [snapshot.releasedReservationRefs, 'reservation'],
    [snapshot.terminalWorkOrderRefs, 'work order'],
  ];
  for (const [refs, label] of refLists) {
    if (refs === undefined) {
      continue;
    }
    for (const ref of refs) {
      if (slugRefError(ref, label) !== null) {
        return true;
      }
    }
  }
  return false;
}

export function planAttentionCompaction(input: unknown): AttentionCompactionResult {
  try {
    const read = readPlainRecord(input, ATTENTION_COMPACTION_SCHEMA);
    if (!read.ok) {
      return refusal();
    }
    const snapshot = read.value as unknown as AttentionCompactionSnapshot;
    if (invalidItems(snapshot.items) || invalidRefLists(snapshot)) {
      return refusal();
    }

    // Rule 3: each subject kind consults only its own ended-ref set, so a ref
    // in one set never clears an item of another kind; worktree, pr and project
    // have no set and are never stale.
    const endedRefsByKind: Partial<Record<AttentionItemSubjectKind, ReadonlySet<string>>> = {
      run: new Set(snapshot.terminalRunRefs),
      attempt: new Set(snapshot.terminalAttemptRefs ?? []),
      reservation: new Set(snapshot.releasedReservationRefs ?? []),
      'work-order': new Set(snapshot.terminalWorkOrderRefs ?? []),
    };
    const seenItemIds = new Set<string>();
    const staleItemIds: string[] = [];

    for (const item of snapshot.items) {
      // Rule 2: a cleared item is never stale.
      if (item.state !== 'open') {
        continue;
      }
      // Rule 1 & 4: ref comparison is exact string equality within the subject kind.
      const endedRefs = endedRefsByKind[item.subject.kind];
      if (endedRefs === undefined || !endedRefs.has(item.subject.ref)) {
        continue;
      }
      // Rule 5: each id appears at most once, preserving the order of `items`.
      if (seenItemIds.has(item.itemId)) {
        continue;
      }
      seenItemIds.add(item.itemId);
      staleItemIds.push(item.itemId);
    }

    return { success: true, value: Object.freeze({ staleItemIds: Object.freeze(staleItemIds) }) };
  } catch {
    return refusal();
  }
}
