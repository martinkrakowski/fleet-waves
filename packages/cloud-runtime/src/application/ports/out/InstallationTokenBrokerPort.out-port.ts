/**
 * InstallationTokenBrokerPort (FC7B): outbound port for issuing a short-lived
 * forge installation token from a scoped credential. The port is defined
 * before any adapter exists: the shared in-memory fake under `__tests__` is
 * the only implementation, and the shared contract suite pins its semantics so
 * a later real adapter cannot drift from the fake.
 *
 * The App private key never appears in any request, result or exported type;
 * the token is a branded opaque string. Every request is untrusted input: it
 * is read exactly once through `snapshotPlainData` from `@fleet/shared`, so no
 * getter and no Proxy `get` trap ever runs, and every failure is a typed
 * `{ ok: false, reason }` result, never a throw and never a guessed state.
 *
 * Cost bounds: `snapshotPlainData` with the fixed broker limits is O(1)
 * (bounded by `maxNodes`, `maxKeys`, `maxArrayLength`, `maxDepth`,
 * `maxStringLength`); the repository, permission and ISO-8601 checks are O(1)
 * (length-capped before any regex or calendar scan); the TTL check is O(1).
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

/** The longest TTL an installation token may request (60 minutes). */
export const MAX_INSTALLATION_TOKEN_TTL_SECONDS = 3600 as const;

/**
 * The largest instant a computed `expiresAtIso` may name: `Math.min` against
 * this cap keeps every emitted ISO string a 4-digit-year instant, so no
 * expanded-year `+010000-...` value is ever produced.
 */
export const MAX_ISO_INSTANT_MS: number = Date.parse('9999-12-31T23:59:59.999Z');

/** The exact permission set a forge credential may carry. */
export const FORGE_CREDENTIAL_PERMISSIONS = ['read', 'push', 'status', 'merge'] as const;

export type ForgeCredentialPermission = (typeof FORGE_CREDENTIAL_PERMISSIONS)[number];

/** The secret-free view of a scoped credential; `repository` is `owner/name`. */
export interface ScopedCredentialScope {
  readonly repository: string;
  readonly permission: ForgeCredentialPermission;
  readonly expiresAtIso: string;
}

/** An opaque, branded installation token; its bytes are never inspected here. */
export type InstallationToken = string & { readonly __brand: 'InstallationToken' };

/** Why an issuance was refused; never carries request detail. */
export type BrokerRefusalReason =
  | 'invalid-request'
  | 'ttl-too-long'
  | 'scope-denied'
  | 'credential-expired';

export interface IssueInstallationTokenRequest {
  /** The organisation that owns the repository; must match the credential's owner segment. */
  readonly organization: string;
  /** The repository the token is scoped to; must equal the credential's repository. */
  readonly repository: string;
  /** The requested permission; must equal the credential's permission. */
  readonly permission: ForgeCredentialPermission;
  /** Requested lifetime in seconds: a finite integer in `(0, 3600]`. */
  readonly ttlSeconds: number;
  /** The caller-supplied instant issuance happens at; no ambient clock is read. */
  readonly nowIso: string;
  /** The scoped credential the token is minted from. */
  readonly credential: ScopedCredentialScope;
}

export type BrokerResult =
  | {
      readonly ok: true;
      readonly token: InstallationToken;
      readonly expiresAtIso: string;
      readonly repository: string;
      readonly permission: ForgeCredentialPermission;
    }
  | { readonly ok: false; readonly reason: BrokerRefusalReason };

export interface InstallationTokenBrokerPort {
  issue(request: IssueInstallationTokenRequest): Promise<BrokerResult>;
}

/** Domain-sized snapshot limits for one issuance request (6 top-level keys, 3 nested credential keys, no arrays, strings ≤ 1024 chars). */
const BROKER_LIMITS = {
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 1,
  maxNodes: 32,
  maxStringLength: 1024,
} as const;

/** The longest any single request string field may be. */
const MAX_STRING_LENGTH = 300;

/** One repository segment: `owner` or `name`. */
const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** ISO-8601 calendar date-time with an explicit offset (`Z` or ±HH:MM). */
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const REQUEST_KEYS = [
  'organization',
  'repository',
  'permission',
  'ttlSeconds',
  'nowIso',
  'credential',
] as const;

const CREDENTIAL_KEYS = ['repository', 'permission', 'expiresAtIso'] as const;

const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function invalidRequest(): { readonly ok: false; readonly reason: 'invalid-request' } {
  return { ok: false, reason: 'invalid-request' };
}

/**
 * True when the frozen snapshot value is a plain non-array object carrying
 * exactly the given own keys and no prototype-polluting key. The snapshot
 * already refused accessors, Proxies, symbol keys, non-enumerable keys,
 * sparse arrays and cycles, so this is one enumeration of at most
 * `maxKeys` bounded keys. O(1).
 */
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const ownKeys = Object.keys(value);
  if (ownKeys.length !== keys.length) {
    return false;
  }
  for (const key of ownKeys) {
    if (!keys.includes(key) || PROTOTYPE_POLLUTING_KEYS.includes(key)) {
      return false;
    }
  }
  return true;
}

/** O(1): length is capped before the regex runs; `.` and `..` segments, `*` and `://` are refused. */
function isValidRepository(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || value.length > MAX_STRING_LENGTH) {
    return false;
  }
  if (value.includes('*') || value.includes('://')) {
    return false;
  }
  const slash = value.indexOf('/');
  if (slash === -1 || value.indexOf('/', slash + 1) !== -1) {
    return false;
  }
  const owner = value.slice(0, slash);
  const name = value.slice(slash + 1);
  if (!REPOSITORY_SEGMENT_PATTERN.test(owner) || !REPOSITORY_SEGMENT_PATTERN.test(name)) {
    return false;
  }
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

/** O(1): a non-empty owner-segment-shaped string (length capped before the regex). */
function isValidOrganization(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_STRING_LENGTH &&
    REPOSITORY_SEGMENT_PATTERN.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

/** O(1): a bounded, well-formed ISO-8601 instant that names a real calendar date-time. */
function isBoundedIsoInstant(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) {
    return false;
  }
  if (!ISO_INSTANT_PATTERN.test(value)) {
    return false;
  }
  return isCalendarDateTime(value);
}

/**
 * True when the date and time fields of an ISO-8601 string name a real calendar
 * instant. `Date.parse` rolls an impossible date such as 02-31 over into the
 * next month instead of refusing it, so the fields are checked here. O(1).
 */
function isCalendarDateTime(iso: string): boolean {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const hour = Number(iso.slice(11, 13));
  const minute = Number(iso.slice(14, 16));
  const second = Number(iso.slice(17, 19));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

export type ValidateBrokerRequestResult =
  | { readonly ok: true; readonly request: IssueInstallationTokenRequest }
  | { readonly ok: false; readonly reason: BrokerRefusalReason };

/**
 * Validate an untrusted issuance request shape. `isProxy` is a required
 * positional parameter with no default: production call sites pass
 * `types.isProxy` from `node:util`. `input` is snapshotted exactly once per
 * call; every field below is read from the single frozen snapshot, so no
 * getter and no Proxy `get` trap ever runs and no value can change between
 * check and use.
 *
 * Refusal order: shape violations (`invalid-request`), then a TTL above
 * `MAX_INSTALLATION_TOKEN_TTL_SECONDS` (`ttl-too-long`), then scope
 * (`scope-denied`), then an already-expired credential
 * (`credential-expired`). A refused value is never echoed.
 *
 * Cost bound: O(1) — one bounded snapshot, one bounded key enumeration and
 * length-capped per-field checks.
 */
export function validateBrokerRequest(
  input: unknown,
  isProxy: IsProxy,
): ValidateBrokerRequestResult {
  const snapshot = snapshotPlainData(input, isProxy, BROKER_LIMITS);
  if (!snapshot.ok) {
    return invalidRequest();
  }
  const root = snapshot.value;
  if (!hasExactKeys(root, REQUEST_KEYS)) {
    return invalidRequest();
  }
  const record = root as Record<string, unknown>;
  const organization = record.organization;
  if (!isValidOrganization(organization)) {
    return invalidRequest();
  }
  const repository = record.repository;
  if (!isValidRepository(repository)) {
    return invalidRequest();
  }
  const permission = record.permission;
  if (
    typeof permission !== 'string' ||
    !FORGE_CREDENTIAL_PERMISSIONS.includes(permission as ForgeCredentialPermission)
  ) {
    return invalidRequest();
  }
  const nowIso = record.nowIso;
  if (!isBoundedIsoInstant(nowIso)) {
    return invalidRequest();
  }
  const ttlSeconds = record.ttlSeconds;
  if (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    return invalidRequest();
  }
  if (ttlSeconds > MAX_INSTALLATION_TOKEN_TTL_SECONDS) {
    return { ok: false, reason: 'ttl-too-long' };
  }
  const credentialValue = record.credential;
  if (!hasExactKeys(credentialValue, CREDENTIAL_KEYS)) {
    return invalidRequest();
  }
  const credential = credentialValue as Record<string, unknown>;
  const credentialRepository = credential.repository;
  if (!isValidRepository(credentialRepository)) {
    return invalidRequest();
  }
  const credentialPermission = credential.permission;
  if (
    typeof credentialPermission !== 'string' ||
    !FORGE_CREDENTIAL_PERMISSIONS.includes(credentialPermission as ForgeCredentialPermission)
  ) {
    return invalidRequest();
  }
  const credentialExpiresAtIso = credential.expiresAtIso;
  if (!isBoundedIsoInstant(credentialExpiresAtIso)) {
    return invalidRequest();
  }
  // Scope enforcement: the organization must be the credential's owner
  // segment, the repository must equal the credential's repository, and the
  // requested permission must equal the credential's permission.
  if (
    !repository.startsWith(`${organization}/`) ||
    repository !== credentialRepository ||
    permission !== credentialPermission
  ) {
    return { ok: false, reason: 'scope-denied' };
  }
  if (isInstallationTokenExpired(credentialExpiresAtIso, nowIso)) {
    return { ok: false, reason: 'credential-expired' };
  }
  return {
    ok: true,
    request: {
      organization,
      repository,
      permission: permission as ForgeCredentialPermission,
      ttlSeconds,
      nowIso,
      credential: {
        repository: credentialRepository,
        permission: credentialPermission as ForgeCredentialPermission,
        expiresAtIso: credentialExpiresAtIso,
      },
    },
  };
}

/**
 * Fail-closed expiry check: `true` (expired) unless both `expiresAtIso` and
 * `nowIso` are well-formed bounded ISO instants that name a real calendar
 * instant and parse to a finite number, in which case expiry is
 * `nowMs >= expiresAtMs`. Cost bound: O(1) — two length-capped string
 * validations and two parses.
 */
export function isInstallationTokenExpired(expiresAtIso: unknown, nowIso: unknown): boolean {
  if (!isBoundedIsoInstant(expiresAtIso) || !isBoundedIsoInstant(nowIso)) {
    return true;
  }
  try {
    const expiresAtMs = Date.parse(expiresAtIso);
    const nowMs = Date.parse(nowIso);
    if (Number.isNaN(expiresAtMs) || Number.isNaN(nowMs)) {
      return true;
    }
    return nowMs >= expiresAtMs;
  } catch {
    return true;
  }
}
