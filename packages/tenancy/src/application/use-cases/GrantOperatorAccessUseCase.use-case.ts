/**
 * GrantOperatorAccessUseCase evaluates one request for a time-bounded
 * operator access grant to a target organisation and answers with the
 * decision plus one frozen audit row, whether the request was allowed or
 * refused. Pure application code: no filesystem, subprocess, network or
 * vendor import; no clock and no randomness, because the caller supplies
 * `nowIso`. It keeps no state: every call builds a fresh frozen grant and
 * nothing is cached or left standing.
 *
 * Hostile-input rule: the whole request is read once through the shared
 * plain-data snapshot, so no getter and no Proxy trap runs here. Null,
 * undefined, primitives, arrays, array-likes, holes, non-plain prototypes,
 * accessors, Proxies, symbol keys, prototype-polluting keys, unknown keys and
 * oversized values are each a typed refusal, never a throw and never a pass.
 * A refusal or an audit row never echoes a rejected value: a row carries a
 * field only when that field passed its own validation.
 *
 * Cost bounds: the snapshot limits are fixed (at most 128 nodes), the scope
 * list holds at most 64 short strings, and every pattern runs after a length
 * check, so each method is `O(1)` apart from the one repository lookup.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  DEFAULT_ORGANIZATION_ID,
  acceptsNewWork,
} from '../../domain/entities/Organization.js';
import {
  ORGANIZATION_ID_PATTERN,
  hasControlCharacter,
  isZonedIsoDateTime,
} from '../../domain/entities/record-guards.js';
import {
  MAX_OPERATOR_REASON_LENGTH,
  OPERATOR_ACCESS_MAX_DURATION_MS,
  parseOperatorAccessGrant,
  type OperatorAccessGrant,
} from '../../domain/operator-access.js';
import { HOSTED_SCOPES } from '../../domain/role-scopes.js';
import { ACTOR_PATTERN } from '../../domain/sign-in-link.js';
import type { OrganizationRepositoryPort } from '../ports/out/OrganizationRepositoryPort.out-port.js';

/** The default grant lifetime: one hour. */
export const DEFAULT_OPERATOR_ACCESS_TTL_MS = 3_600_000;

/** The organisation whose operators may reach other organisations. */
export const PLATFORM_ORGANIZATION_ID: string = DEFAULT_ORGANIZATION_ID;

export type PrincipalKind = 'operator' | 'org-admin' | 'viewer';

const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(['operator', 'org-admin', 'viewer']);

/** The scope an operator must hold to be granted access. */
const REQUIRED_SCOPE: string = HOSTED_SCOPES[5];

export type GrantOperatorAccessRefusalReason =
  | 'detector-threw'
  | 'invalid-input'
  | 'invalid-requester'
  | 'invalid-organization-id'
  | 'invalid-reason'
  | 'invalid-now-iso'
  | 'invalid-ttl'
  | 'not-permitted'
  | 'organization-not-found'
  | 'organization-retired'
  | 'repository-unavailable'
  | 'invalid-grant';

/** One audit row per call. A refused row carries only fields that passed validation. */
export type GrantOperatorAccessAuditRow =
  | {
      readonly decision: 'allowed';
      readonly actor: string;
      readonly organizationId: string;
      readonly grantedAtIso: string;
      readonly expiresAtIso: string;
      readonly reason: string;
    }
  | {
      readonly decision: 'refused';
      readonly reason: GrantOperatorAccessRefusalReason;
      readonly actor: string | null;
      readonly organizationId: string | null;
      readonly nowIso: string | null;
    };

export type GrantOperatorAccessResult =
  | {
      readonly outcome: 'granted';
      readonly grant: OperatorAccessGrant;
      readonly auditRow: GrantOperatorAccessAuditRow;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: GrantOperatorAccessRefusalReason;
      readonly auditRow: GrantOperatorAccessAuditRow;
    };

const ROOT_KEYS: ReadonlySet<string> = new Set([
  'requester',
  'organizationId',
  'reason',
  'nowIso',
  'ttlMs',
]);
const REQUESTER_KEYS: ReadonlySet<string> = new Set(['actor', 'kind', 'organizationId', 'scopes']);

/** 1 root + 5 input keys + 4 requester keys + up to 64 scope strings = 74 <= 128. */
const INPUT_LIMITS = {
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 64,
  maxNodes: 128,
  maxStringLength: 4096,
} as const;

/** A detector that detects nothing, used when the caller supplies none. */
const NO_DETECTOR: IsProxy = () => false;

/**
 * Resolve the optional proxy detector: absent means no detection, a
 * non-function is refused. Cost bound: O(1).
 */
function resolveDetector(
  isProxy: unknown,
): { ok: true; detector: IsProxy } | { ok: false; reason: string } {
  if (isProxy === undefined) {
    return { ok: true, detector: NO_DETECTOR };
  }
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'proxy-detector-required' };
  }
  return { ok: true, detector: isProxy as IsProxy };
}

type Known = {
  actor: string | null;
  organizationId: string | null;
  nowIso: string | null;
};

function refuse(reason: GrantOperatorAccessRefusalReason, known: Known): GrantOperatorAccessResult {
  return Object.freeze({
    outcome: 'refused',
    reason,
    auditRow: Object.freeze({
      decision: 'refused',
      reason,
      actor: known.actor,
      organizationId: known.organizationId,
      nowIso: known.nowIso,
    }),
  });
}

function boundedMatch(value: unknown, pattern: RegExp, maxLength: number): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= maxLength && pattern.test(value)
  );
}

/** Map a snapshot refusal path to the typed refusal reason. Cost bound: O(1). */
function reasonForPath(path: string | null): GrantOperatorAccessRefusalReason {
  if (path === null) {
    return 'invalid-input';
  }
  if (path === 'requester' || path.startsWith('requester.')) {
    return 'invalid-requester';
  }
  switch (path) {
    case 'organizationId':
      return 'invalid-organization-id';
    case 'reason':
      return 'invalid-reason';
    case 'nowIso':
      return 'invalid-now-iso';
    case 'ttlMs':
      return 'invalid-ttl';
    default:
      return 'invalid-input';
  }
}

/** True when `record` owns exactly keys from `allowed` and none of the polluting names. */
function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return false;
    }
  }
  return true;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

type Requester = { actor: string; kind: PrincipalKind; organizationId: string; scopes: string[] };

/** Validate the snapshotted requester. Cost bound: O(1), at most 64 scopes. */
function readRequester(value: unknown): Requester | null {
  const record = asPlainRecord(value);
  if (record === null || !hasOnlyKeys(record, REQUESTER_KEYS)) {
    return null;
  }
  for (const key of REQUESTER_KEYS) {
    if (!Object.hasOwn(record, key)) {
      return null;
    }
  }
  const { actor, kind, organizationId, scopes } = record;
  if (
    !boundedMatch(actor, ACTOR_PATTERN, 128) ||
    typeof kind !== 'string' ||
    !PRINCIPAL_KINDS.has(kind) ||
    !boundedMatch(organizationId, ORGANIZATION_ID_PATTERN, 63) ||
    !Array.isArray(scopes)
  ) {
    return null;
  }
  const checked: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== 'string' || scope.length < 1 || scope.length > 128) {
      return null;
    }
    checked.push(scope);
  }
  return { actor, kind: kind as PrincipalKind, organizationId, scopes: checked };
}

/** A non-empty, trimmed-non-empty reason without control characters. O(1). */
function readReason(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_OPERATOR_REASON_LENGTH ||
    value.trim().length === 0 ||
    hasControlCharacter(value)
  ) {
    return null;
  }
  return value.trim();
}

export class GrantOperatorAccessUseCase {
  constructor(
    private readonly organizationRepo: OrganizationRepositoryPort,
    private readonly isProxy?: IsProxy,
  ) {}

  /**
   * Evaluate one grant request. Never throws: every failure is a typed
   * refusal with an audit row. Cost bound: O(1) plus one repository lookup.
   */
  async execute(input: unknown): Promise<GrantOperatorAccessResult> {
    const known: Known = { actor: null, organizationId: null, nowIso: null };
    try {
      return await this.evaluate(input, known);
    } catch {
      return refuse('invalid-input', known);
    }
  }

  private async evaluate(input: unknown, known: Known): Promise<GrantOperatorAccessResult> {
    const resolved = resolveDetector(this.isProxy);
    if (!resolved.ok) {
      return refuse('detector-threw', known);
    }
    const detector = resolved.detector;
    const snapshot = snapshotPlainData(input, detector, INPUT_LIMITS);
    if (!snapshot.ok) {
      if (snapshot.reason === 'detector-threw' || snapshot.reason === 'invalid-limits') {
        return refuse('detector-threw', known);
      }
      return refuse(reasonForPath(snapshot.path), known);
    }
    const root = asPlainRecord(snapshot.value);
    if (root === null || !hasOnlyKeys(root, ROOT_KEYS)) {
      return refuse('invalid-input', known);
    }

    // Each field is validated on its own so a refusal row names only valid fields.
    const requester = Object.hasOwn(root, 'requester') ? readRequester(root.requester) : null;
    if (requester !== null) {
      known.actor = requester.actor;
    }
    const organizationId = boundedMatch(root.organizationId, ORGANIZATION_ID_PATTERN, 63)
      ? root.organizationId
      : null;
    known.organizationId = organizationId;
    const nowIso =
      Object.hasOwn(root, 'nowIso') && isZonedIsoDateTime(root.nowIso) ? root.nowIso : null;
    known.nowIso = nowIso;

    if (requester === null) {
      return refuse('invalid-requester', known);
    }
    if (organizationId === null || !Object.hasOwn(root, 'organizationId')) {
      return refuse('invalid-organization-id', known);
    }
    const reason = Object.hasOwn(root, 'reason') ? readReason(root.reason) : null;
    if (reason === null) {
      return refuse('invalid-reason', known);
    }
    if (nowIso === null) {
      return refuse('invalid-now-iso', known);
    }
    let ttlMs = DEFAULT_OPERATOR_ACCESS_TTL_MS;
    if (Object.hasOwn(root, 'ttlMs')) {
      const raw = root.ttlMs;
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
        return refuse('invalid-ttl', known);
      }
      ttlMs = Math.min(raw, DEFAULT_OPERATOR_ACCESS_TTL_MS, OPERATOR_ACCESS_MAX_DURATION_MS);
    }

    if (
      requester.kind !== 'operator' ||
      requester.organizationId !== PLATFORM_ORGANIZATION_ID ||
      !requester.scopes.includes(REQUIRED_SCOPE)
    ) {
      return refuse('not-permitted', known);
    }

    let stored: Awaited<ReturnType<OrganizationRepositoryPort['findOrganization']>>;
    try {
      const repo = this.organizationRepo as unknown;
      const find =
        typeof repo === 'object' && repo !== null
          ? (repo as { findOrganization?: unknown }).findOrganization
          : undefined;
      if (typeof find !== 'function') {
        return refuse('repository-unavailable', known);
      }
      stored = (await Reflect.apply(find, repo, [organizationId])) as typeof stored;
    } catch {
      return refuse('repository-unavailable', known);
    }
    if (stored === null || stored === undefined) {
      return refuse('organization-not-found', known);
    }
    if (!acceptsNewWork(stored.record, detector)) {
      return refuse('organization-retired', known);
    }

    const expiresMillis = Date.parse(nowIso) + ttlMs;
    if (!Number.isFinite(expiresMillis) || Math.abs(expiresMillis) > 8.64e15) {
      return refuse('invalid-now-iso', known);
    }
    const expiresAtIso = new Date(expiresMillis).toISOString();
    const parsed = parseOperatorAccessGrant(
      { actor: requester.actor, organizationId, reason, grantedAtIso: nowIso, expiresAtIso },
      detector,
    );
    if (parsed.outcome !== 'parsed') {
      return refuse('invalid-grant', known);
    }
    const grant = parsed.grant;
    return Object.freeze({
      outcome: 'granted',
      grant,
      auditRow: Object.freeze({
        decision: 'allowed',
        actor: grant.actor,
        organizationId: grant.organizationId,
        grantedAtIso: grant.grantedAtIso,
        expiresAtIso: grant.expiresAtIso,
        reason: grant.reason,
      }),
    });
  }
}
