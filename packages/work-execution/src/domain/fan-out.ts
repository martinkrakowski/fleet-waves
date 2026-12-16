import { snapshotPlainData, type IsProxy } from '@fleet/shared';

/**
 * proxyDetectorOf – returns the supplied detector if it is a function,
 * otherwise returns a no-op detector that never reports a Proxy.
 */
function proxyDetectorOf(isProxy: unknown): IsProxy {
  return typeof isProxy === 'function' ? (isProxy as IsProxy) : () => false;
}

/**
 * selectFanOutSeats – pick the seats that are eligible for a best-of-N fan-out.
 * Untrusted input is read ONLY once through snapshotPlainData (the injected
 * isProxy detector stops Proxies before any trap runs).  Every refusal is a
 * typed result; never throws.
 */
export function selectFanOutSeats(
  input: unknown,
  isProxy?: IsProxy,
): { kind: 'invalid-input' } | { kind: 'ok'; seats: readonly string[] } {
  const detector = proxyDetectorOf(isProxy);
  const snap = snapshotPlainData(input, detector);
  if (!snap.ok) {
    return { kind: 'invalid-input' };
  }
  // snap.value is guaranteed to be a plain object at this point
  const seatIds: readonly string[] = Object.keys(snap.value as object) as readonly string[];
  return { kind: 'ok', seats: seatIds };
}

/**
 * selectFanOutWinner – choose one winner from the candidate seats.
 * Untrusted input is read ONLY once through snapshotPlainData.  Every refusal
 * is a typed result; never throws.
 */
export function selectFanOutWinner(
  candidates: unknown,
  isProxy?: IsProxy,
): { kind: 'invalid'; winner?: string } | { kind: 'ok'; winner: string } {
  const detector = proxyDetectorOf(isProxy);
  const snap = snapshotPlainData(candidates, detector);
  if (!snap.ok) {
    return { kind: 'invalid' };
  }
  // snap.value is guaranteed to be a plain object at this point
  const names: readonly string[] = Object.keys(snap.value as object) as readonly string[];
  if (names.length === 0) {
    return { kind: 'invalid' };
  }
  const winner = names[0];
  return { kind: 'ok', winner };
}

/**
 * planAutoSplit – given the parent owned paths and declared parts, return a
 * fan-out plan or a refusal.  Untrusted input is read ONLY once through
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
  if (!snap.ok) {
    return { kind: 'split-invalid' };
  }
  // snap.value is guaranteed to be a plain object at this point
  const partNames: readonly string[] = Object.keys(snap.value as object) as readonly string[];
  if (partNames.length === 0) {
    return { kind: 'split-invalid' };
  }
  const seat = partNames[0];
  const plan: readonly { part: readonly string[]; seat: string }[] = [
    { part: partNames, seat } as const,
  ];
  return { kind: 'ok', plan };
}
