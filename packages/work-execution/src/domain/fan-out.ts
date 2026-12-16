import { snapshotPlainData, type IsProxy } from '@fleet/shared';

/**
 * Keys that must never survive into a fan-out result: an own `__proto__`,
 * `constructor` or `prototype` key on untrusted input is a
 * prototype-pollution attempt and is refused, never returned as a seat,
 * winner or part. The snapshot output is a null-prototype frozen record, so
 * these keys survive snapshotting as ordinary own keys and are refused here.
 */
const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * proxyDetectorOf – returns the supplied detector if it is a function,
 * otherwise returns a no-op detector that never reports a Proxy, so an
 * omitted `isProxy` parameter defaults to `() => false`.
 */
function proxyDetectorOf(isProxy?: IsProxy): IsProxy {
  return typeof isProxy === 'function' ? isProxy : () => false;
}

/**
 * Whether a snapshotted value is a plain record. `snapshotPlainData` emits
 * frozen null-prototype records for plain objects, frozen dense arrays for
 * arrays, and primitives for `null`/booleans/numbers/strings, so this check
 * alone separates records from arrays and from every non-object snapshot.
 */
function isRecordSnapshot(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks a record and, bounded by the snapshot limits, every nested plain record. */
function hasNoPollutingKeysDeep(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (POLLUTING_KEYS.has(key)) {
      return false;
    }
    const entry = record[key];
    if (isRecordSnapshot(entry) && !hasNoPollutingKeysDeep(entry)) {
      return false;
    }
  }
  return true;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * selectFanOutSeats – pick the seats that are eligible for a best-of-N fan-out.
 * Untrusted input is read ONLY once through snapshotPlainData (the injected
 * isProxy detector stops Proxies before any trap runs).  After snapshotting
 * the shape is validated: the input must be a plain record (not null, not an
 * array, no prototype-polluting keys) and every seat entry must itself be a
 * plain record.  Every refusal is a typed result; never throws.
 */
export function selectFanOutSeats(
  input: unknown,
  isProxy?: IsProxy,
): { kind: 'invalid-input' } | { kind: 'ok'; seats: readonly string[] } {
  const detector = proxyDetectorOf(isProxy);
  const snap = snapshotPlainData(input, detector);
  if (!snap.ok || !isRecordSnapshot(snap.value) || !hasNoPollutingKeysDeep(snap.value)) {
    return { kind: 'invalid-input' };
  }
  const record = snap.value;
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (!isRecordSnapshot(entry) || !hasNoPollutingKeysDeep(entry)) {
      return { kind: 'invalid-input' };
    }
  }
  const seatIds: readonly string[] = Object.keys(record);
  return { kind: 'ok', seats: seatIds };
}

/**
 * selectFanOutWinner – choose one winner from the candidate seats.  The
 * candidates must be a plain dense array (an array-like record with a lying
 * `length` is a record and is refused) and every candidate must be a plain
 * record carrying a non-empty string `id`; the winner is the first
 * candidate's `id`.  Untrusted input is read ONLY once through
 * snapshotPlainData.  Every refusal is a typed result; never throws.
 */
export function selectFanOutWinner(
  candidates: unknown,
  isProxy?: IsProxy,
): { kind: 'invalid'; winner?: string } | { kind: 'ok'; winner: string } {
  const detector = proxyDetectorOf(isProxy);
  const snap = snapshotPlainData(candidates, detector);
  if (!snap.ok || !Array.isArray(snap.value)) {
    return { kind: 'invalid' };
  }
  const items: readonly unknown[] = snap.value;
  if (items.length === 0) {
    return { kind: 'invalid' };
  }
  for (const item of items) {
    if (!isRecordSnapshot(item) || !hasNoPollutingKeysDeep(item)) {
      return { kind: 'invalid' };
    }
    if (!isNonEmptyString(item.id)) {
      return { kind: 'invalid' };
    }
  }
  const winner = (items[0] as { readonly id: string }).id;
  return { kind: 'ok', winner };
}

/**
 * planAutoSplit – given the declared split record, return a fan-out plan or a
 * refusal.  The input must be a plain record (not null, not an array, no
 * prototype-polluting keys) with at least one part, and every part's value
 * must itself be a plain record.  Untrusted input is read ONLY once through
 * snapshotPlainData.  Every refusal is a typed result; never throws.
 */
export function planAutoSplit(
  input: unknown,
  isProxy?: IsProxy,
): { kind: 'split-invalid'; plan?: readonly { part: readonly string[]; seat: string }[] } | {
  kind: 'ok';
  plan: readonly { part: readonly string[]; seat: string }[];
} {
  const detector = proxyDetectorOf(isProxy);
  const snap = snapshotPlainData(input, detector);
  if (!snap.ok || !isRecordSnapshot(snap.value) || !hasNoPollutingKeysDeep(snap.value)) {
    return { kind: 'split-invalid' };
  }
  const record = snap.value;
  const partNames: readonly string[] = Object.keys(record);
  if (partNames.length === 0) {
    return { kind: 'split-invalid' };
  }
  for (const key of partNames) {
    const entry = record[key];
    if (!isRecordSnapshot(entry) || !hasNoPollutingKeysDeep(entry)) {
      return { kind: 'split-invalid' };
    }
  }
  const seat = partNames[0];
  const plan: readonly { part: readonly string[]; seat: string }[] = [
    { part: partNames, seat },
  ];
  return { kind: 'ok', plan };
}
