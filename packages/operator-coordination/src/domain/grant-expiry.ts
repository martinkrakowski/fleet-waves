/**
 * Pure standing-grant expiry evaluation: what the operator's standing grants
 * say about the clock, and which owner items that deserves.
 *
 * The evaluator reads no clock of its own: the time comes in through `nowIso`,
 * so the same inputs always give the same rows and the same notice keys. A
 * notice key names the kind, the grant and the expiry, so a renewed grant
 * raises a new notice while a repeated run of one tick raises none.
 *
 * Nothing here reads or names a private key: a row and a notice carry the
 * grant id, its scope, its project and its expiry, nothing else.
 */

/** Days before an expiry at which a grant starts to warn. */
export const DEFAULT_GRANT_WARN_DAYS = 7;

/** The longest warning window a caller may ask for. */
export const MAX_GRANT_WARN_DAYS = 90;

const MILLISECONDS_PER_DAY = 86_400_000;

/** The longest timestamp a caller may hand in; a longer one is not a timestamp. */
const MAX_TIMESTAMP_LENGTH = 64;

/** An ISO time that names its zone; without one it would be read in the zone of the host. */
const ZONED_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** One standing grant, as the repository hands it over. */
export interface StandingGrantSummary {
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
  readonly revoked: boolean;
}

/** Why a value is not a standing-grant summary. */
export type StandingGrantSummaryErrorCode =
  | 'standing-grant-not-object'
  | 'standing-grant-invalid-grant-id'
  | 'standing-grant-invalid-scope'
  | 'standing-grant-invalid-project-id'
  | 'standing-grant-invalid-expires-at'
  | 'standing-grant-invalid-revoked';

/** The outcome of validating one standing-grant summary. */
export type StandingGrantSummaryValidation =
  | { readonly ok: true; readonly value: StandingGrantSummary }
  | { readonly ok: false; readonly code: StandingGrantSummaryErrorCode };

function invalidSummary(code: StandingGrantSummaryErrorCode): StandingGrantSummaryValidation {
  return { ok: false, code };
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Validate a standing-grant summary before it reaches the evaluator: a plain
 * record with the declared field types, never throwing on malformed input.
 * The expiry stays a string here so an unparsable one can still be classified
 * as `invalid` by the evaluator.
 */
export function validateStandingGrantSummary(raw: unknown): StandingGrantSummaryValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalidSummary('standing-grant-not-object');
  }
  try {
    const record = raw as Record<string, unknown>;
    const { grantId, scope, projectId, expiresAtIso, revoked } = record;
    if (!isNonEmptyText(grantId)) {
      return invalidSummary('standing-grant-invalid-grant-id');
    }
    if (!isNonEmptyText(scope)) {
      return invalidSummary('standing-grant-invalid-scope');
    }
    if (projectId !== null && !isNonEmptyText(projectId)) {
      return invalidSummary('standing-grant-invalid-project-id');
    }
    if (typeof expiresAtIso !== 'string') {
      return invalidSummary('standing-grant-invalid-expires-at');
    }
    if (typeof revoked !== 'boolean') {
      return invalidSummary('standing-grant-invalid-revoked');
    }
    return { ok: true, value: { grantId, scope, projectId, expiresAtIso, revoked } };
  } catch {
    return invalidSummary('standing-grant-not-object');
  }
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
  readonly problem: 'invalid-clock' | 'invalid-warn-days' | null;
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

/** The fields of one grant, read defensively so a malformed record cannot throw. */
interface GrantFacts {
  readonly grantId: string;
  readonly scope: string;
  readonly projectId: string | null;
  readonly expiresAtIso: string;
  readonly revoked: boolean;
}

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

/** The milliseconds of a timestamp that names its zone, or null when it is not one. */
function parseTimestampMs(value: unknown): number | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TIMESTAMP_LENGTH ||
    !ZONED_TIMESTAMP_PATTERN.test(value)
  ) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalTextOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The fields of one grant, as the evaluation reads them. */
function factsOf(grant: StandingGrantSummary): GrantFacts {
  return {
    grantId: textOf(grant.grantId),
    scope: textOf(grant.scope),
    projectId: optionalTextOf(grant.projectId),
    expiresAtIso: textOf(grant.expiresAtIso),
    revoked: grant.revoked === true,
  };
}

/** The notice of one grant: its key names the kind, the grant and the expiry. */
function noticeOf(kind: GrantExpiryNotice['kind'], facts: GrantFacts): GrantExpiryNotice {
  return {
    key: `${kind}:${facts.grantId}:${facts.expiresAtIso}`,
    kind,
    grantId: facts.grantId,
    scope: facts.scope,
    projectId: facts.projectId,
    expiresAtIso: facts.expiresAtIso,
  };
}

/**
 * The notice of a grant that lapsed: one that lapsed long ago stays a row and
 * raises nothing, or the first run would raise one item for every grant that
 * ever lapsed.
 */
function expiredNotice(facts: GrantFacts, warnDays: number, ageMs: number): GrantExpiryNotice | null {
  if (ageMs > warnDays * MILLISECONDS_PER_DAY) {
    return null;
  }
  return noticeOf('grant-expired', facts);
}

function readingOf(
  facts: GrantFacts,
  status: GrantExpiryStatus,
  daysRemaining: number | null,
  notice: GrantExpiryNotice | null,
): GrantReading {
  return {
    grantId: facts.grantId,
    scope: facts.scope,
    projectId: facts.projectId,
    expiresAtIso: facts.expiresAtIso,
    status,
    daysRemaining,
    notice,
  };
}

/** What one grant says about the clock. */
function readGrant(facts: GrantFacts, nowMs: number, warnDays: number): GrantReading {
  if (facts.revoked) {
    return readingOf(facts, 'revoked', null, null);
  }
  const expiresMs = parseTimestampMs(facts.expiresAtIso);
  if (expiresMs === null) {
    return readingOf(facts, 'invalid', null, null);
  }
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return readingOf(facts, 'expired', 0, expiredNotice(facts, warnDays, -remainingMs));
  }
  const daysRemaining = Math.ceil(remainingMs / MILLISECONDS_PER_DAY);
  if (remainingMs <= warnDays * MILLISECONDS_PER_DAY) {
    return readingOf(facts, 'expiring', daysRemaining, noticeOf('grant-expiring', facts));
  }
  return readingOf(facts, 'active', daysRemaining, null);
}

/**
 * Whether a reading replaces another one of the same grant: the stronger status
 * wins, and of two readings of the same status the one that carries a notice
 * wins, so a recent lapse is not silenced by an older copy of the same grant.
 */
function strongerReading(candidate: GrantReading, current: GrantReading): boolean {
  const candidateStrength = STATUS_STRENGTH[candidate.status];
  const currentStrength = STATUS_STRENGTH[current.status];
  if (candidateStrength !== currentStrength) {
    return candidateStrength > currentStrength;
  }
  return candidate.notice !== null && current.notice === null;
}

/**
 * Classify standing grants against a clock and name the owner items they
 * deserve. Pure: no I/O, no clock reads of its own and never throws.
 */
export function evaluateGrantExpiries(
  grants: readonly StandingGrantSummary[],
  nowIso: string,
  warnDays: number = DEFAULT_GRANT_WARN_DAYS,
): GrantExpiryEvaluation {
  const nowMs = parseTimestampMs(nowIso);
  if (nowMs === null) {
    return { problem: 'invalid-clock', rows: [], notices: [] };
  }
  if (!Number.isSafeInteger(warnDays) || warnDays < 1 || warnDays > MAX_GRANT_WARN_DAYS) {
    return { problem: 'invalid-warn-days', rows: [], notices: [] };
  }

  const readings = new Map<string, GrantReading>();
  const candidates: readonly StandingGrantSummary[] = Array.isArray(grants) ? grants : [];
  for (const grant of candidates) {
    const validated = validateStandingGrantSummary(grant);
    if (!validated.ok) {
      continue;
    }
    const reading = readGrant(factsOf(validated.value), nowMs, warnDays);
    const current = readings.get(reading.grantId);
    if (current === undefined || strongerReading(reading, current)) {
      readings.set(reading.grantId, reading);
    }
  }

  const rows: GrantStatusRow[] = [];
  const notices: GrantExpiryNotice[] = [];
  for (const grantId of [...readings.keys()].sort()) {
    const reading = readings.get(grantId);
    if (reading === undefined) {
      continue;
    }
    rows.push({
      grantId: reading.grantId,
      scope: reading.scope,
      projectId: reading.projectId,
      expiresAtIso: reading.expiresAtIso,
      status: reading.status,
      daysRemaining: reading.daysRemaining,
    });
    if (reading.notice !== null) {
      notices.push(reading.notice);
    }
  }
  return { problem: null, rows, notices };
}
