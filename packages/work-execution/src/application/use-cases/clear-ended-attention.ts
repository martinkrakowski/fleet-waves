/**
 * Clears the attention items whose subject has ended: an attempt that has
 * ended and holds no slot, a released reservation, an ended work order. The
 * decision belongs to `planAttentionCompaction`; this helper reads the facts,
 * hands the planner the ended refs the open items need and clears what the
 * planner names. It is off by default, it never offers an item of another
 * kind to the planner, and it never throws.
 */
import { ATTENTION_COMPACTION_MAX_ITEMS, planAttentionCompaction } from '@fleet/operator-coordination';
import type { AttentionItemRecord } from '@fleet/operator-coordination';

/**
 * The attention kinds whose subject can end. Every other kind (a sign-off, a
 * merge notice, a doctor finding) is never offered to the planner, even when
 * it shares a subject with an item of these kinds.
 */
export const ENDED_ATTENTION_COMPACTION_KINDS = [
  'crashed-start',
  'dead-attempt',
  'leaked-slot',
  'work-order-waiting',
] as const;

/** One store read: the rows it holds, or a refusal to read them. */
export type EndedAttentionStoreRead<T> =
  | { readonly ok: true; readonly items: readonly T[] }
  | { readonly ok: false };

/** The attempt facts the helper reads. */
interface AttemptState {
  readonly attemptId: string;
  readonly ended: boolean;
}

/** The slot facts the helper reads; a slot names the attempt that holds it. */
interface ReservationState {
  readonly reservationId: string;
  readonly released: boolean;
  readonly attemptId?: string | null;
}

/** The work-order facts the helper reads. */
interface WorkOrderState {
  readonly workOrderId: string;
  readonly ended: boolean;
}

/** The item version the pass read; the store clears only while it still matches. */
export interface ClearEndedAttentionItemSnapshot {
  readonly itemId: string;
  readonly state: AttentionItemRecord['state'];
  readonly raisedCount: number;
  readonly lastRaisedAtIso: string;
}

/** The stores the helper reads and the one action it takes. */
export interface ClearEndedAttentionDeps {
  /** The open attention items, in store order. */
  readonly readOpenAttentionItems: () => Promise<EndedAttentionStoreRead<AttentionItemRecord>>;
  /** The known attempts and whether they have ended. */
  readonly readAttemptStates: () => Promise<EndedAttentionStoreRead<AttemptState>>;
  /** The known slots, whether they are released and which attempt holds them. */
  readonly readReservationStates: () => Promise<EndedAttentionStoreRead<ReservationState>>;
  /** The known work orders and whether they have ended. */
  readonly readWorkOrderStates: () => Promise<EndedAttentionStoreRead<WorkOrderState>>;
  /** Clears one item only while it still matches the snapshot the pass read. */
  readonly clearItem: (
    item: AttentionItemRecord,
    expected: ClearEndedAttentionItemSnapshot,
  ) => Promise<'cleared' | 'unchanged' | 'failed'>;
}

/** The switch of the helper; it is off unless it is explicitly on. */
export interface ClearEndedAttentionOptions {
  readonly enabled?: boolean;
}

/** What one pass did. */
export type ClearEndedAttentionResult =
  | { readonly outcome: 'disabled' }
  | { readonly outcome: 'unreadable'; readonly store: 'attention' }
  | { readonly outcome: 'plan-refused' }
  | {
      readonly outcome: 'completed';
      readonly cleared: number;
      readonly unchanged: number;
      readonly failed: number;
      readonly unreadableStores: readonly ('attempts' | 'reservations' | 'work-orders')[];
    };

const ENDED_KINDS: ReadonlySet<string> = new Set(ENDED_ATTENTION_COMPACTION_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttentionItemRow(row: unknown): row is AttentionItemRecord {
  if (!isRecord(row) || !isRecord(row.subject)) {
    return false;
  }
  return (
    typeof row.itemId === 'string' &&
    typeof row.kind === 'string' &&
    typeof row.state === 'string' &&
    typeof row.subject.kind === 'string' &&
    typeof row.subject.ref === 'string' &&
    typeof row.raisedCount === 'number' &&
    typeof row.lastRaisedAtIso === 'string'
  );
}

function isAttemptRow(row: unknown): row is AttemptState {
  return isRecord(row) && typeof row.attemptId === 'string' && typeof row.ended === 'boolean';
}

function isReservationRow(row: unknown): row is ReservationState {
  if (!isRecord(row) || typeof row.reservationId !== 'string' || typeof row.released !== 'boolean') {
    return false;
  }
  return row.attemptId === undefined || row.attemptId === null || typeof row.attemptId === 'string';
}

function isWorkOrderRow(row: unknown): row is WorkOrderState {
  return isRecord(row) && typeof row.workOrderId === 'string' && typeof row.ended === 'boolean';
}

/** One store read: its validated rows, or a refusal. A throw is a refusal, never a crash. */
async function readStore<T>(
  read: () => Promise<EndedAttentionStoreRead<unknown>>,
  isRow: (row: unknown) => row is T,
): Promise<EndedAttentionStoreRead<T>> {
  try {
    const answer = await read();
    if (!answer.ok || !Array.isArray(answer.items)) {
      return { ok: false };
    }
    for (let index = 0; index < answer.items.length; index += 1) {
      if (!isRow(answer.items[index])) {
        return { ok: false };
      }
    }
    return { ok: true, items: answer.items as readonly T[] };
  } catch {
    return { ok: false };
  }
}

/**
 * The ended refs of the eligible items, one list per subject kind. An attempt
 * is only known when both stores are readable: a held slot keeps its item
 * visible, and a crash that left no attempt row is ended only when every slot
 * it took is released. A slot and a work order are known when their own store
 * is readable.
 */
function endedRefs(
  items: readonly AttentionItemRecord[],
  attempts: EndedAttentionStoreRead<AttemptState>,
  reservations: EndedAttentionStoreRead<ReservationState>,
  workOrders: EndedAttentionStoreRead<WorkOrderState>,
): readonly (readonly [string, readonly string[]])[] {
  const attemptRows = attempts.ok ? attempts.items : [];
  const slotRows = reservations.ok ? reservations.items : [];
  const known = new Set(attemptRows.map((row) => row.attemptId));
  const ended = new Set(attemptRows.filter((row) => row.ended).map((row) => row.attemptId));
  const held = new Set(slotRows.flatMap((row) => (row.released || !row.attemptId ? [] : [row.attemptId])));
  const released = new Set(slotRows.flatMap((row) => (!row.released || !row.attemptId ? [] : [row.attemptId])));
  const releasedSlots = new Set(slotRows.filter((row) => row.released).map((row) => row.reservationId));
  const endedOrders = new Set(
    workOrders.ok ? workOrders.items.filter((row) => row.ended).map((row) => row.workOrderId) : [],
  );

  const attemptRefs: string[] = [];
  const slotRefs: string[] = [];
  const orderRefs: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const kind = item.subject.kind;
    const ref = item.subject.ref;
    if (kind !== 'attempt' && kind !== 'reservation' && kind !== 'work-order') {
      continue;
    }
    if (seen.has(`${kind}:${ref}`)) {
      continue;
    }
    if (kind === 'attempt') {
      if (!attempts.ok || !reservations.ok) {
        continue;
      }
      // An ended attempt that still holds a slot stays visible; a crash left
      // no attempt row and is ended only when every slot it took is released.
      const isEnded = known.has(ref)
        ? ended.has(ref) && !held.has(ref)
        : item.kind === 'crashed-start' && released.has(ref) && !held.has(ref);
      if (!isEnded) {
        continue;
      }
      attemptRefs.push(ref);
    } else if (kind === 'reservation') {
      if (!reservations.ok || !releasedSlots.has(ref)) {
        continue;
      }
      slotRefs.push(ref);
    } else {
      if (!workOrders.ok || !endedOrders.has(ref)) {
        continue;
      }
      orderRefs.push(ref);
    }
    seen.add(`${kind}:${ref}`);
  }
  return [
    ['terminalAttemptRefs', attemptRefs],
    ['releasedReservationRefs', slotRefs],
    ['terminalWorkOrderRefs', orderRefs],
  ];
}

/** The version of one item as the pass read it. */
function snapshotOf(item: AttentionItemRecord): ClearEndedAttentionItemSnapshot {
  return {
    itemId: item.itemId,
    state: item.state,
    raisedCount: item.raisedCount,
    lastRaisedAtIso: item.lastRaisedAtIso,
  };
}

/** Clears one item only while it still matches its snapshot; a throw is a failure. */
async function clearOne(
  deps: ClearEndedAttentionDeps,
  item: AttentionItemRecord,
  expected: ClearEndedAttentionItemSnapshot,
): Promise<'cleared' | 'unchanged' | 'failed'> {
  try {
    return await deps.clearItem(item, expected);
  } catch {
    return 'failed';
  }
}

/**
 * One pass of the ended-subject compaction: clear the open attention items
 * whose attempt, slot or work order has ended. The pass is off unless it is
 * switched on, it clears nothing when a store cannot be read, and a plan the
 * planner refuses is reported as a refusal instead of a finished pass.
 */
export async function clearEndedAttentionItems(
  deps: ClearEndedAttentionDeps,
  options: ClearEndedAttentionOptions,
): Promise<ClearEndedAttentionResult> {
  // Off by default: no store is read and nothing is cleared.
  if (options.enabled !== true) {
    return { outcome: 'disabled' };
  }
  const attention = await readStore(() => deps.readOpenAttentionItems(), isAttentionItemRow);
  if (!attention.ok) {
    return { outcome: 'unreadable', store: 'attention' };
  }
  const eligible = attention.items
    .filter((item) => item.state === 'open' && ENDED_KINDS.has(item.kind))
    .slice(0, ATTENTION_COMPACTION_MAX_ITEMS);
  // Capture the snapshot before any other read or clear can race with a raise.
  const snapshots = new Map<string, ClearEndedAttentionItemSnapshot>();
  for (const entry of eligible) {
    if (!snapshots.has(entry.itemId)) {
      snapshots.set(entry.itemId, snapshotOf(entry));
    }
  }

  const attempts = await readStore(() => deps.readAttemptStates(), isAttemptRow);
  const reservations = await readStore(() => deps.readReservationStates(), isReservationRow);
  const workOrders = await readStore(() => deps.readWorkOrderStates(), isWorkOrderRow);
  const unreadable: ('attempts' | 'reservations' | 'work-orders')[] = [];
  if (!attempts.ok) {
    unreadable.push('attempts');
  }
  if (!reservations.ok) {
    unreadable.push('reservations');
  }
  if (!workOrders.ok) {
    unreadable.push('work-orders');
  }

  const lists = endedRefs(eligible, attempts, reservations, workOrders);
  if (eligible.length === 0 || lists.every(([, refs]) => refs.length === 0)) {
    return { outcome: 'completed', cleared: 0, unchanged: 0, failed: 0, unreadableStores: unreadable };
  }
  const input: Record<string, unknown> = { items: eligible, terminalRunRefs: [] };
  for (const [key, refs] of lists) {
    // An empty or unknown list is left out entirely: the planner refuses an
    // explicit `undefined`, so a missing list and an empty list differ.
    if (refs.length > 0) {
      input[key] = refs;
    }
  }
  const plan = planAttentionCompaction(input);
  if (!plan.success) {
    // A refused plan clears nothing and is never reported as a finished pass.
    return { outcome: 'plan-refused' };
  }

  const byItemId = new Map<
    string,
    { readonly item: AttentionItemRecord; readonly snapshot: ClearEndedAttentionItemSnapshot }
  >();
  for (const entry of eligible) {
    if (!byItemId.has(entry.itemId)) {
      byItemId.set(entry.itemId, {
        item: entry,
        snapshot: snapshots.get(entry.itemId) ?? snapshotOf(entry),
      });
    }
  }
  let cleared = 0;
  let unchanged = 0;
  let failed = 0;
  for (const itemId of plan.value.staleItemIds) {
    const planned = byItemId.get(itemId);
    const outcome =
      planned === undefined ? 'failed' : await clearOne(deps, planned.item, planned.snapshot);
    if (outcome === 'cleared') {
      cleared += 1;
    } else if (outcome === 'unchanged') {
      unchanged += 1;
    } else {
      failed += 1;
    }
  }
  return { outcome: 'completed', cleared, unchanged, failed, unreadableStores: unreadable };
}
