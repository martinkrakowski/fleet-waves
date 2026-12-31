/**
 * Pure standing-grant expiry evaluation: what the operator's standing grants
 * say about the clock, and which owner items that deserves.
 *
 * The evaluator reads no clock of its own: the time comes in through `nowIso`,
 * so the same inputs always give the same rows and the same notice keys. A
 * notice key names the kind, the grant and the expiry, so a renewed grant
 * raises a new notice while a repeated run of one tick raises none.
 *
 * A record that is not a grant is left out of the rows and counted in
 * `unreadableCount`, so a list of damaged records never reads as "no grants".
 *
 * Nothing here reads or names a private key: a row and a notice carry the
 * grant id, its scope, its project and its expiry, nothing else.
 */

import { parseIsoInstantMs } from '@fleet/shared';

import { readPlainObjectLoose } from './record-input.js';

/** Days before an expiry at which a grant starts to warn. */
export const DEFAULT_GRANT_WARN_DAYS = 7;

/** The longest warning window a caller may ask for. */
export const MAX_GRANT_WARN_DAYS = 90;

const MILLISECONDS_PER_DAY = 86_400_000;

/** One standing grant, as its record says. */
export interface StandingGrantSummary {
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
  readonly revoked: boolean;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** The plain fields of a record, or none when it is no plain object. */
function readFields(raw: unknown): Readonly<Record<string, unknown>> {
  try {
    return readPlainObjectLoose(raw) ?? {};
  } catch {
    return {};
  }
}

/**
 * The grant a record holds, or null when it is not one. Accessors are never
 * run. An expiry that is no time stays a grant and is classified `invalid`.
 */
function readSummary(record: Readonly<Record<string, unknown>>): StandingGrantSummary | null {
  const { grantId, scope, projectId, expiresAtIso, revoked } = record;
  if (!isNonEmptyText(grantId) || !isNonEmptyText(scope)) return null;
  if (projectId !== null && !isNonEmptyText(projectId)) return null;
  if (typeof expiresAtIso !== 'string' || typeof revoked !== 'boolean') return null;
  return { grantId, scope, projectId, expiresAtIso, revoked };
}

/** What one grant says about the clock. */
export type GrantExpiryStatus = 'active' | 'expiring' | 'expired' | 'revoked' | 'invalid';

/** One grant, classified. */
export interface GrantStatusRow {
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
  readonly status: GrantExpiryStatus;
  readonly daysRemaining: number | null;
}

/** One owner item the grants deserve. */
export interface GrantExpiryNotice {
  /** Stable key: kind, grant id and expiry, so a renewed grant can give a new notice. */
  readonly key: string;
  readonly kind: 'grant-expiring' | 'grant-expired';
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
}

/** What the evaluation says; `problem` is set when nothing could be judged. */
export interface GrantExpiryEvaluation {
  /** Set when nothing could be judged; empty rows alone would read as "no grants". */
  readonly problem: 'invalid-clock' | 'invalid-warn-days' | 'invalid-grants' | null;
  /** How many records were no grant and have no row. */
  readonly unreadableCount: number;
  readonly rows: readonly GrantStatusRow[];
  readonly notices: readonly GrantExpiryNotice[];
}

/**
 * How strong a status is when the same grant id arrives twice: a revoked grant
 * must never read as active, so the strongest status of the duplicates wins.
 */
const STATUS_STRENGTH: Readonly<Record<GrantExpiryStatus, number>> = {
  revoked: 4,
  invalid: 3,
  expired: 2,
  expiring: 1,
  active: 0,
};

/** What one grant says about the clock, before duplicates are merged. */
interface GrantReading {
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
  readonly status: GrantExpiryStatus;
  readonly daysRemaining: number | null;
  readonly notice: GrantExpiryNotice | null;
}

/** The notice of one grant: its key names the kind, the grant and the expiry. */
function noticeOf(kind: GrantExpiryNotice['kind'], grant: StandingGrantSummary): GrantExpiryNotice {
  return {
    key: `${kind}:${grant.grantId}:${grant.expiresAtIso}`,
    kind,
    grantId: grant.grantId,
    scope: grant.scope,
    projectId: grant.projectId,
    expiresAtIso: grant.expiresAtIso,
  };
}

/**
 * The notice of a grant that lapsed: one that lapsed long ago stays a row and
 * raises nothing, or the first run would raise one item for every grant that
 * ever lapsed.
 */
function expiredNotice(
  grant: StandingGrantSummary,
  warnDays: number,
  ageMs: number,
): GrantExpiryNotice | null {
  if (ageMs > warnDays * MILLISECONDS_PER_DAY) {
    return null;
  }
  return noticeOf('grant-expired', grant);
}

function readingOf(
  grant: Omit<StandingGrantSummary, 'revoked'>,
  status: GrantExpiryStatus,
  daysRemaining: number | null,
  notice: GrantExpiryNotice | null,
): GrantReading {
  return {
    grantId: grant.grantId,
    scope: grant.scope,
    projectId: grant.projectId,
    expiresAtIso: grant.expiresAtIso,
    status,
    daysRemaining,
    notice,
  };
}

/** What one grant says about the clock. */
function readGrant(
  grant: StandingGrantSummary,
  nowMs: number,
  warnDays: number,
): GrantReading {
  if (grant.revoked) {
    return readingOf(grant, 'revoked', null, null);
  }
  const expiresMs = parseIsoInstantMs(grant.expiresAtIso);
  if (expiresMs === null) {
    return readingOf(grant, 'invalid', null, null);
  }
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return readingOf(grant, 'expired', 0, expiredNotice(grant, warnDays, -remainingMs));
  }
  const daysRemaining = Math.ceil(remainingMs / MILLISECONDS_PER_DAY);
  if (remainingMs <= warnDays * MILLISECONDS_PER_DAY) {
    return readingOf(grant, 'expiring', daysRemaining, noticeOf('grant-expiring', grant));
  }
  return readingOf(grant, 'active', daysRemaining, null);
}

function orderText(reading: GrantReading): string {
  const expiresMs = parseIsoInstantMs(reading.expiresAtIso);
  const instant = expiresMs === null ? '' : new Date(expiresMs).toISOString();
  return JSON.stringify([instant, reading.expiresAtIso, reading.scope, reading.projectId]);
}

/**
 * Whether a reading replaces another one of the same grant: the stronger status
 * wins, and of two readings of the same status the one that carries a notice
 * wins, so a recent lapse is not silenced by an older copy of the same grant.
 * What is left is decided by the texts themselves, the earlier expiry first, so
 * the order of the records never changes a row or a notice key.
 */
function strongerReading(candidate: GrantReading, current: GrantReading): boolean {
  const candidateStrength = STATUS_STRENGTH[candidate.status];
  const currentStrength = STATUS_STRENGTH[current.status];
  if (candidateStrength !== currentStrength) {
    return candidateStrength > currentStrength;
  }
  if ((candidate.notice === null) !== (current.notice === null)) {
    return candidate.notice !== null;
  }
  return orderText(candidate) < orderText(current);
}

function refused(problem: NonNullable<GrantExpiryEvaluation['problem']>): GrantExpiryEvaluation {
  return { problem, unreadableCount: 0, rows: [], notices: [] };
}

function rowOf(reading: GrantReading): GrantStatusRow {
  const { grantId, scope, projectId, expiresAtIso, status, daysRemaining } = reading;
  return { grantId, scope, projectId, expiresAtIso, status, daysRemaining };
}

/** One reading per grant id, in the order of the ids, and how many records were no grant. */
function collectReadings(
  grants: readonly unknown[],
  nowMs: number,
  warnDays: number,
): { readonly readings: readonly GrantReading[]; readonly unreadableCount: number } {
  const held = new Map<string, GrantReading>();
  // An id that a damaged record names too: its intact copy may be the outdated one.
  const damagedIds = new Set<string>();
  let unreadableCount = 0;
  for (const raw of grants) {
    const fields = readFields(raw);
    const summary = readSummary(fields);
    if (summary === null) {
      unreadableCount += 1;
      if (isNonEmptyText(fields.grantId)) damagedIds.add(fields.grantId);
      continue;
    }
    const reading = readGrant(summary, nowMs, warnDays);
    const current = held.get(reading.grantId);
    if (current === undefined || strongerReading(reading, current)) {
      held.set(reading.grantId, reading);
    }
  }
  const readings = [...held.values()]
    .map((reading) =>
      damagedIds.has(reading.grantId) && reading.status !== 'revoked'
        ? readingOf(reading, 'invalid', null, null)
        : reading,
    )
    .sort((left, right) => (left.grantId < right.grantId ? -1 : 1));
  return { readings, unreadableCount };
}

/**
 * Classify standing grants against a clock and name the owner items they
 * deserve. Pure: no I/O, no clock reads of its own and never throws.
 *
 * A record that is no grant is counted, not judged. When it names the id of an
 * intact grant, that grant reads `invalid` unless it is revoked.
 */
export function evaluateGrantExpiries(
  grants: readonly StandingGrantSummary[],
  nowIso: string,
  warnDays: number = DEFAULT_GRANT_WARN_DAYS,
): GrantExpiryEvaluation {
  const nowMs = parseIsoInstantMs(nowIso);
  if (nowMs === null) {
    return refused('invalid-clock');
  }
  if (!Number.isSafeInteger(warnDays) || warnDays < 1 || warnDays > MAX_GRANT_WARN_DAYS) {
    return refused('invalid-warn-days');
  }
  if (!Array.isArray(grants)) {
    return refused('invalid-grants');
  }

  const { readings, unreadableCount } = collectReadings(grants, nowMs, warnDays);
  const rows = readings.map(rowOf);
  const notices = readings.flatMap((reading) => (reading.notice === null ? [] : [reading.notice]));
  return { problem: null, unreadableCount, rows, notices };
}
