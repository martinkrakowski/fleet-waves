/**
 * Read-only seat error counts (402 and 429 stops) and provider credit for the sentinel invariants.
 *
 * Seat counts come from the attempt store: within the window, each attempt with a recorded seat selection
 * counts one toward its seat's total, and one toward errors when it stopped `payment` or `rate-limited`.
 * Credit comes from an injected read-only transport that returns the balance in dollars; it never sees or
 * returns a key, and a non-finite, negative, oversized or missing balance is unavailable.
 *
 * Hostile-input rule: own data properties only; dense arrays only. Any store error, malformed record,
 * non-finite number, timeout or oversized answer is `{ unavailable: true }`, never zero.
 */

import { types } from 'node:util';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type { AttemptRepositoryPort } from '../../application/ports/out/AttemptRepositoryPort.out-port.js';

const UNAVAILABLE = Object.freeze({ unavailable: true as const });
export const INVARIANT_SEAT_ATTEMPTS_MAX = 20_000;
export const INVARIANT_SEATS_MAX = 256;
const SEAT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type InvariantSeatStatsReading =
  | readonly { readonly seat: string; readonly errors: number; readonly total: number }[]
  | { readonly unavailable: true };

function ownValue(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/** Counts attempts per seat inside the window ending at `nowMs`. Never throws. */
export async function readInvariantSeatStats(
  attemptRepo: Pick<AttemptRepositoryPort, 'listAllAttempts'>,
  nowMs: number,
  windowMinutes: number,
  deadlineMs: number,
): Promise<InvariantSeatStatsReading> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!(deadlineMs > 0) || !Number.isFinite(nowMs) || !(windowMinutes > 0)) return UNAVAILABLE;
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => resolve(UNAVAILABLE), deadlineMs);
    });
    const work = (async (): Promise<InvariantSeatStatsReading> => {
      const listed: unknown = await attemptRepo.listAllAttempts();
      if (!Array.isArray(listed) || types.isProxy(listed) || listed.length > INVARIANT_SEAT_ATTEMPTS_MAX) return UNAVAILABLE;
      const from = nowMs - windowMinutes * 60_000;
      const stats = new Map<string, { errors: number; total: number }>();
      for (let i = 0; i < listed.length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(listed, i);
        if (descriptor === undefined || !('value' in descriptor)) return UNAVAILABLE;
        const attempt: unknown = descriptor.value;
        const updatedAt = ownValue(attempt, 'updatedAtIso');
        if (!isZonedIsoDateTime(updatedAt)) return UNAVAILABLE;
        const at = Date.parse(updatedAt);
        if (at < from || at > nowMs) continue;
        const selection = ownValue(attempt, 'seatSelection');
        if (selection === null || selection === undefined) continue;
        const seat = ownValue(selection, 'seatId');
        if (typeof seat !== 'string' || !SEAT_ID.test(seat)) return UNAVAILABLE;
        const stop = ownValue(attempt, 'stopReason');
        const entry = stats.get(seat) ?? { errors: 0, total: 0 };
        entry.total += 1;
        if (stop === 'payment' || stop === 'rate-limited') entry.errors += 1;
        stats.set(seat, entry);
        if (stats.size > INVARIANT_SEATS_MAX) return UNAVAILABLE;
      }
      return [...stats].map(([seat, s]) => ({ seat, errors: s.errors, total: s.total }));
    })().catch(() => UNAVAILABLE);
    return await Promise.race([work, timeout]);
  } catch {
    return UNAVAILABLE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The injected credit transport: the remaining balance in dollars, or anything else when it could not be read. */
export type InvariantCreditTransport = (timeoutMs: number) => Promise<unknown>;

const CREDIT_BODY_MAX_BYTES = 64 * 1024;

/** The provider credit in dollars through the key proxy; the key is added by the proxy, never read here. */
export function proxyCreditTransport(baseUrl: string): InvariantCreditTransport {
  return async (timeoutMs) => {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/credits`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > CREDIT_BODY_MAX_BYTES) return undefined;
    const text = await response.text();
    if (text.length > CREDIT_BODY_MAX_BYTES) return undefined;
    const data = (JSON.parse(text) as { data?: { total_credits?: unknown; total_usage?: unknown } }).data;
    const total = data?.total_credits;
    const used = data?.total_usage;
    return typeof total === 'number' && typeof used === 'number' ? total - used : undefined;
  };
}

export const INVARIANT_CREDIT_MAX_USD = 1_000_000_000;

/**
 * Reads the credit through the transport within the deadline. Never throws; nothing but the number is kept.
 * A negative balance is a real reading: the account is overdrawn.
 */
export async function readInvariantCredit(
  transport: InvariantCreditTransport | undefined,
  deadlineMs: number,
): Promise<{ readonly usd: number } | { readonly unavailable: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof transport !== 'function' || !(deadlineMs > 0)) return UNAVAILABLE;
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => resolve(UNAVAILABLE), deadlineMs);
    });
    const work = Promise.resolve(transport(deadlineMs)).catch(() => UNAVAILABLE);
    const answer: unknown = await Promise.race([work, timeout]);
    if (typeof answer !== 'number' || !Number.isFinite(answer) || Math.abs(answer) > INVARIANT_CREDIT_MAX_USD) {
      return UNAVAILABLE;
    }
    return { usd: answer };
  } catch {
    return UNAVAILABLE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
