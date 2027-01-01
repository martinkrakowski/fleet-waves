/**
 * Clears the attention items whose subject has ended: an attempt that has
 * ended and holds no slot, a released reservation, an ended work order. The
 * decision belongs to `planAttentionCompaction`; this helper reads the facts,
 * hands the planner the ended refs the open items need and clears what the
 * planner names. It is off by default, it never offers an item of another
 * kind to the planner, and it never throws.
 *
 * A crash that left no attempt row is planned on its own, so the missing
 * attempt never clears another item that names the same attempt. An id counts
 * as ended or released only when every row the store holds for it agrees.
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
  'start-refused',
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
 * The ids whose rows all agree on `flag`, with at least one row each. Row
 * order does not matter, equal rows count as one, and an id with contradicting
 * rows is left out.
 */
function agreedTrueIds<T>(
  rows: readonly T[],
  idOf: (row: T) => string,
  flagOf: (row: T) => boolean,
): ReadonlySet<string> {
  const agreed = new Set<string>();
  const contradicted = new Set<string>();
  for (const row of rows) {
    const id = idOf(row);
    if (contradicted.has(id)) {
      continue;
    }
    if (flagOf(row)) {
      agreed.add(id);
    } else {
      agreed.delete(id);
      contradicted.add(id);
    }
  }
  return agreed;
}

/** The attempts named by any row of a slot whose own rows disagree about `released`. */
function contradictedSlotAttempts(slotRows: readonly ReservationState[]): ReadonlySet<string> {
  const released = new Set<string>();
  const unreleased = new Set<string>();
  for (const row of slotRows) {
    (row.released ? released : unreleased).add(row.reservationId);
  }
  const contradicted = new Set<string>();
  for (const id of released) {
    if (unreleased.has(id)) {
      contradicted.add(id);
    }
  }
  const attempts = new Set<string>();
  for (const row of slotRows) {
    if (contradicted.has(row.reservationId) && row.attemptId) {
      attempts.add(row.attemptId);
    }
  }
  return attempts;
}

/** The ended refs of the eligible items, one list per subject kind. */
interface EndedRefLists {
  /** The attempts the store knows to have ended and to hold no slot. */
  readonly terminalAttemptRefs: readonly string[];
  /** The slots the store knows to be released. */
  readonly releasedReservationRefs: readonly string[];
  /** The work orders the store knows to have ended. */
  readonly terminalWorkOrderRefs: readonly string[];
  /**
   * The crashed starts whose attempt row is missing. The evidence that such an
   * attempt ended is the crashed start itself, so these items are planned on
   * their own and never through the attempt list above.
   */
  readonly crashedStartItems: readonly AttentionItemRecord[];
}

/**
 * The ended refs of the eligible items, one list per subject kind, and the
 * crashed starts whose attempt row is missing. An attempt is only known when
 * both stores are readable: a held slot keeps its item visible, and a crash
 * that left no attempt row is ended only when every slot it took is released.
 * A slot and a work order are known when their own store is readable. Rows
 * that disagree about an id leave it neither ended nor released; a slot whose
 * own rows disagree holds every attempt its rows name.
 */
function endedRefs(
  items: readonly AttentionItemRecord[],
  attempts: EndedAttentionStoreRead<AttemptState>,
  reservations: EndedAttentionStoreRead<ReservationState>,
  workOrders: EndedAttentionStoreRead<WorkOrderState>,
): EndedRefLists {
  const attemptRows = attempts.ok ? attempts.items : [];
  const slotRows = reservations.ok ? reservations.items : [];
  const known = new Set(attemptRows.map((row) => row.attemptId));
  const ended = agreedTrueIds(attemptRows, (row) => row.attemptId, (row) => row.ended);
  const held = new Set([
    ...slotRows.flatMap((row) => (row.released || !row.attemptId ? [] : [row.attemptId])),
    ...contradictedSlotAttempts(slotRows),
  ]);
  const released = new Set(slotRows.flatMap((row) => (!row.released || !row.attemptId ? [] : [row.attemptId])));
  const releasedSlots = agreedTrueIds(slotRows, (row) => row.reservationId, (row) => row.released);
  const endedOrders = agreedTrueIds(
    workOrders.ok ? workOrders.items : [],
    (row) => row.workOrderId,
    (row) => row.ended,
  );

  const attemptRefs: string[] = [];
  const slotRefs: string[] = [];
  const orderRefs: string[] = [];
  const crashedStartItems: AttentionItemRecord[] = [];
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
      if (known.has(ref)) {
        // An ended attempt that still holds a slot stays visible.
        if (ended.has(ref) && !held.has(ref)) {
          attemptRefs.push(ref);
          seen.add(`${kind}:${ref}`);
        }
      } else if (item.kind === 'crashed-start' && released.has(ref) && !held.has(ref)) {
        // A crash left no attempt row: the crashed start is ended because
        // every slot it took is released. That evidence is the crashed start's
        // own, so the ref never reaches the attempt list: another item on the
        // same ref keeps the evidence its own kind gives it.
        crashedStartItems.push(item);
      }
    } else if (kind === 'reservation') {
      if (reservations.ok && releasedSlots.has(ref)) {
        slotRefs.push(ref);
        seen.add(`${kind}:${ref}`);
      }
    } else if (workOrders.ok && endedOrders.has(ref)) {
      orderRefs.push(ref);
      seen.add(`${kind}:${ref}`);
    }
  }
  return {
    terminalAttemptRefs: attemptRefs,
    releasedReservationRefs: slotRefs,
    terminalWorkOrderRefs: orderRefs,
    crashedStartItems,
  };
}

/**
 * The plan input of the subjects the stores know. An empty or unknown list is
 * left out entirely: the planner refuses an explicit `undefined`, so a missing
 * list and an empty list differ.
 */
function knownPlanInput(
  items: readonly AttentionItemRecord[],
  refs: EndedRefLists,
): Record<string, unknown> {
  const input: Record<string, unknown> = { items, terminalRunRefs: [] };
  if (refs.terminalAttemptRefs.length > 0) {
    input.terminalAttemptRefs = refs.terminalAttemptRefs;
  }
  if (refs.releasedReservationRefs.length > 0) {
    input.releasedReservationRefs = refs.releasedReservationRefs;
  }
  if (refs.terminalWorkOrderRefs.length > 0) {
    input.terminalWorkOrderRefs = refs.terminalWorkOrderRefs;
  }
  return input;
}

/**
 * The plan input of the crashed starts. Only the crashed starts themselves are
 * offered, so the missing attempt they name is never cleared through them:
 * another item on the same ref is not evidence that it ended.
 */
function crashedStartPlanInput(items: readonly AttentionItemRecord[]): Record<string, unknown> {
  const refs = new Set<string>();
  for (const item of items) {
    refs.add(item.subject.ref);
  }
  return { items, terminalRunRefs: [], terminalAttemptRefs: [...refs] };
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
  options?: ClearEndedAttentionOptions | null,
): Promise<ClearEndedAttentionResult> {
  // Off by default: no store is read and nothing is cleared.
  if (options?.enabled !== true) {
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

  const refs = endedRefs(eligible, attempts, reservations, workOrders);
  const knownRefs =
    refs.terminalAttemptRefs.length +
    refs.releasedReservationRefs.length +
    refs.terminalWorkOrderRefs.length;
  if (eligible.length === 0 || (knownRefs === 0 && refs.crashedStartItems.length === 0)) {
    return { outcome: 'completed', cleared: 0, unchanged: 0, failed: 0, unreadableStores: unreadable };
  }
  const knownPlan = planAttentionCompaction(knownPlanInput(eligible, refs));
  if (!knownPlan.success) {
    // A refused plan clears nothing and is never reported as a finished pass.
    return { outcome: 'plan-refused' };
  }
  const stale = new Set(knownPlan.value.staleItemIds);
  if (refs.crashedStartItems.length > 0) {
    // The crashed starts are planned on their own: the attempt they name has
    // no row, so only the crashed start itself is ended by that evidence.
    const crashPlan = planAttentionCompaction(crashedStartPlanInput(refs.crashedStartItems));
    if (!crashPlan.success) {
      return { outcome: 'plan-refused' };
    }
    for (const itemId of crashPlan.value.staleItemIds) {
      stale.add(itemId);
    }
  }

  let cleared = 0;
  let unchanged = 0;
  let failed = 0;
  const done = new Set<string>();
  for (const entry of eligible) {
    if (!stale.has(entry.itemId) || done.has(entry.itemId)) {
      continue;
    }
    done.add(entry.itemId);
    const outcome = await clearOne(deps, entry, snapshots.get(entry.itemId) ?? snapshotOf(entry));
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
