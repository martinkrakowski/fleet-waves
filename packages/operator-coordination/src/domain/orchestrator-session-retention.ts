/**
 * Which retired orchestrator sessions a store keeps. Every conductor process
 * registers one session and retires it at exit, so without a bound the store
 * grows for ever and each write rewrites all of it.
 *
 * A retired id is never reused. A stored row proves that while it exists; once
 * a row is dropped, the id itself has to prove it. An id of the form
 * `orch-<ULID>` carries the time it was minted, so only rows with such an id
 * are ever dropped, and only when that time is past the retention window; a
 * NEW session under such an id is then refused by the same comparison. An id
 * without a readable time is kept for ever.
 */

import type { OrchestratorSessionRecord } from './orchestrator-session-records.js';

/** A retired session stays for this many days after the latest time its record carries. */
export const ORCHESTRATOR_SESSION_RETENTION_DAYS = 3;
/** The newest retired sessions always kept, however old they are. */
export const ORCHESTRATOR_SESSION_RETAINED_NEWEST = 200;

const RETENTION_MS = ORCHESTRATOR_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIMED_ID = /^orch-([0-7][0-9A-HJKMNP-TV-Z]{9})[0-9A-HJKMNP-TV-Z]{16}$/;

/** The time an `orch-<ULID>` id was minted, or null when the id carries none. */
function mintedAtMs(orchestratorId: string): number | null {
  const time = TIMED_ID.exec(orchestratorId)?.[1];
  if (time === undefined) {
    return null;
  }
  return [...time].reduce((total, character) => total * 32 + ULID_ALPHABET.indexOf(character), 0);
}

/**
 * True when the id was minted before the retention window: a row under it may
 * have been dropped, so its absence from the store does not prove it is new.
 */
export function isOrchestratorIdPastRetention(orchestratorId: string, nowIso: string): boolean {
  const minted = mintedAtMs(orchestratorId);
  return minted !== null && minted < Date.parse(nowIso) - RETENTION_MS;
}

/**
 * The latest time a retired session is known to have existed. The record has
 * no time of retirement, and an older build refuses a file with a field it
 * does not know, so none is added. A session retired after its lease lapsed
 * keeps the old lease end; a later mailbox poll counts too.
 */
function lastKnownMs(session: OrchestratorSessionRecord): number {
  const leaseEndMs = Date.parse(session.leaseUntilIso);
  return session.lastPolledRequestsAtIso === null
    ? leaseEndMs
    : Math.max(leaseEndMs, Date.parse(session.lastPolledRequestsAtIso));
}

/**
 * The entries to keep, in their given order: every session that is not
 * retired, every one whose id is in `written` (this write saves it, and may be
 * what retires it), every retired one last known inside the window or whose id
 * is not provably past it, and the newest retired ones. An unreadable `nowIso`
 * keeps everything.
 */
export function retainOrchestratorSessions<T extends { readonly session: OrchestratorSessionRecord }>(
  entries: readonly T[],
  nowIso: string,
  written: ReadonlySet<string>,
): readonly T[] {
  const cutoffMs = Date.parse(nowIso) - RETENTION_MS;
  const newest = new Set(
    entries
      .filter((entry) => entry.session.status === 'retired')
      .sort((left, right) => lastKnownMs(right.session) - lastKnownMs(left.session))
      .slice(0, ORCHESTRATOR_SESSION_RETAINED_NEWEST),
  );
  return entries.filter(
    (entry) =>
      entry.session.status !== 'retired' ||
      written.has(entry.session.orchestratorId) ||
      newest.has(entry) ||
      !(lastKnownMs(entry.session) < cutoffMs) ||
      !isOrchestratorIdPastRetention(entry.session.orchestratorId, nowIso),
  );
}
