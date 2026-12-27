/**
 * Seat health: which credentials a provider keeps refusing. Pure: the caller supplies the refusals, the instant and
 * the hosts. A seat key is `<provider>|<tool>@<host>` and stands for one credential, so two seats of one provider,
 * tool and host share it.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import type { ProviderRefusalCode } from './park-causes.js';
import { byCodeUnit } from './value-objects/BriefPackage.vo.js';
import type { SeatPlanSeat } from './value-objects/SeatPlan.vo.js';

/** Counted refusals inside the window that make a key unhealthy. */
export const SEAT_HEALTH_THRESHOLD = 2;
export const SEAT_HEALTH_WINDOW_MINUTES = 30;
export const SEAT_KEY_MAX_LENGTH = 256;

const DEFAULT_TOOL = 'opencode';
const WINDOW_MS = SEAT_HEALTH_WINDOW_MINUTES * 60_000;
const DIGEST_PREFIX_LENGTH = 8;
const SEAT_KEY = /^[^|@/\s]+\|[^|@\s]+@[^|@\s]+$/;

/** A rate limit passes on its own, so it says nothing about the credential. */
const COUNTED_CODES: ReadonlySet<string> = new Set<ProviderRefusalCode>(['provider-billing', 'provider-auth']);

/** One provider refusal of a dispatch, under the key of the seat that was asked. */
export interface SeatRefusal {
  readonly key: string;
  readonly code: string;
  readonly atIso: string;
}

export interface UnhealthyKeysInput {
  readonly refusals: readonly SeatRefusal[];
  readonly nowIso: string;
  /** When each key was last cleared: refusals up to that instant no longer count. A time after `nowIso` is ignored. */
  readonly clearedAtByKey: ReadonlyMap<string, string>;
}

/** True for a text of the form `<provider>|<tool>@<host>`, each part non-empty and free of separators. */
export function isSeatKey(text: string): boolean {
  return text.length <= SEAT_KEY_MAX_LENGTH && SEAT_KEY.test(text);
}

/** The key of the credential a seat uses on a host; `null` when the seat or the host does not name one. */
export function seatCredentialKeyOf(
  seat: Pick<SeatPlanSeat, 'model' | 'tool'>,
  host: string | null | undefined,
): string | null {
  const slash = seat.model.indexOf('/');
  if (slash < 1 || seat.model.slice(slash + 1).trim() === '' || !host) {
    return null;
  }
  const key = `${seat.model.slice(0, slash)}|${seat.tool ?? DEFAULT_TOOL}@${host}`;
  return isSeatKey(key) ? key : null;
}

/** A clear time that cannot be read, or lies after now, clears nothing: it must not hide refusals still to be judged. */
function isCleared(atMs: number, nowMs: number, clearedAtIso: string | undefined): boolean {
  const clearedMs = parseIsoInstantMs(clearedAtIso);
  return clearedMs !== null && clearedMs <= nowMs && atMs <= clearedMs;
}

function countsAgainstKey(refusal: SeatRefusal, nowMs: number, clearedAtIso: string | undefined): boolean {
  const atMs = parseIsoInstantMs(refusal.atIso);
  if (atMs === null || !COUNTED_CODES.has(refusal.code)) {
    return false;
  }
  const ageMs = nowMs - atMs;
  return ageMs >= 0 && ageMs <= WINDOW_MS && !isCleared(atMs, nowMs, clearedAtIso);
}

/** The keys with enough counted refusals inside the window, sorted; none when `nowIso` cannot be read. */
export function unhealthyKeysOf(input: UnhealthyKeysInput): string[] {
  const nowMs = parseIsoInstantMs(input.nowIso);
  if (nowMs === null) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const refusal of input.refusals) {
    if (countsAgainstKey(refusal, nowMs, input.clearedAtByKey.get(refusal.key))) {
      counts.set(refusal.key, (counts.get(refusal.key) ?? 0) + 1);
    }
  }
  return [...counts]
    .filter(([, count]) => count >= SEAT_HEALTH_THRESHOLD)
    .map(([key]) => key)
    .sort(byCodeUnit);
}

/** The ids of the seats whose key is unhealthy on every host, in plan order; none for an empty host list. */
export function seatIdsMarkedOnEveryHost(
  seats: readonly Pick<SeatPlanSeat, 'id' | 'model' | 'tool'>[],
  hosts: readonly string[],
  unhealthy: ReadonlySet<string>,
): string[] {
  if (hosts.length === 0) {
    return [];
  }
  const marked = seats.filter((seat) =>
    hosts.every((host) => {
      const key = seatCredentialKeyOf(seat, host);
      return key !== null && unhealthy.has(key);
    }),
  );
  return [...new Set(marked.map((seat) => seat.id))];
}

/** The attention kind of one key's notice, from the hex digest of the key. */
export function seatHealthAttentionKind(digestHex: string): string {
  return `seat-refused-${digestHex.slice(0, DIGEST_PREFIX_LENGTH)}`;
}
