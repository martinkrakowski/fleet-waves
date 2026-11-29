/**
 * AttemptKeyLease is the in-memory, attempt-scoped key lease (FR-R64): one
 * attempt leases one key's unwrapped handle for a bounded instant window,
 * and only the exact attempt the lease was issued to can resolve it. The
 * lease table lives only in this instance's memory — it is never persisted,
 * never announced and dies with the instance.
 *
 * Plaintext rule: no lease record, result, refusal or error ever carries key
 * material. The `OpaqueKeyHandle` is held in the private table, never
 * returned from `issueLease`, and handed only to the owning attempt through
 * `resolveKey`.
 *
 * Hostile-input posture: every method reads its untrusted input once
 * through `readRecord` (the shared bounded snapshot), so no getter and no
 * Proxy trap runs here. Null, undefined, primitives, arrays, array-likes,
 * holes, accessors, Proxies, symbol keys, prototype-polluting keys, unknown
 * keys, missing keys and oversized values are each a typed refusal, never a
 * throw and never a pass, and no refused value is ever echoed.
 *
 * Lease binding: a lease resolves only for its own attempt id (any other
 * attempt is an `attempt-mismatch`), only before its expiry instant (a
 * reached expiry deletes the lease and answers `lease-expired`), and a
 * duplicate or capacity-overflowing `leaseId` is refused. A missing key
 * record, a foreign key, a destroyed key, a refused KMS unwrap and every
 * KMS failure fail closed without leaking key state.
 *
 * Cost bounds: each snapshot runs O(k) over at most `allowedKeys.size + 1`
 * own keys (depth 1, strings capped at 4096 characters) and refuses an
 * oversized input before any regex runs; the field, duplicate, capacity and
 * expiry checks are O(1) over bounded strings; the lease table holds at
 * most `maxLeases` entries.
 */

import type { IsProxy } from '@fleet/shared';

import {
  decideKeyUse,
  type KeyUseRefusalReason,
  type TenantDataKeyRecord,
} from '../../domain/entities/TenantDataKey.js';
import {
  ORGANIZATION_ID_PATTERN,
  compareZonedIsoInstants,
  hasControlCharacter,
  isZonedIsoDateTime,
  readRecord,
} from '../../domain/entities/record-guards.js';
import { OpaqueKeyHandle, type KmsPort } from '../ports/out/KmsPort.out-port.js';
import type { TenantDataKeyRepositoryPort } from '../ports/out/TenantDataKeyRepositoryPort.out-port.js';

/** The default active-lease capacity. */
export const DEFAULT_MAX_LEASES = 1024;

/**
 * The exact own keys one lease-issuance request may carry.
 */
const ISSUE_KEYS: ReadonlySet<string> = new Set([
  'leaseId',
  'attemptId',
  'organizationId',
  'keyId',
  'nowIso',
  'expiresAtIso',
]);

/** The exact own keys one resolve request may carry. */
const RESOLVE_KEYS: ReadonlySet<string> = new Set(['leaseId', 'attemptId', 'nowIso']);

/** The exact own key one revoke request may carry. */
const REVOKE_KEYS: ReadonlySet<string> = new Set(['leaseId']);

/** The pattern allows at most 63 characters, so anything longer is refused before the regex runs. */
const MAX_ORGANIZATION_ID_LENGTH = 63;
/** Longest lease or attempt id. */
const MAX_LEASE_ID_LENGTH = 120;

/** Why an issuance, resolution or revocation was refused; never carries key or tenant detail. */
export type AttemptKeyLeaseRefusalReason =
  | 'invalid-input'
  | 'duplicate-lease'
  | 'lease-limit-reached'
  | 'key-not-accessible'
  | 'key-not-active'
  | 'kms-unavailable'
  | 'lease-not-found'
  | 'attempt-mismatch'
  | 'lease-expired';

export type IssueLeaseResult =
  | {
      readonly status: 'issued';
      readonly leaseId: string;
      readonly attemptId: string;
      readonly organizationId: string;
      readonly keyId: string;
      readonly expiresAtIso: string;
    }
  | { readonly status: 'refused'; readonly reason: AttemptKeyLeaseRefusalReason };

export type ResolveKeyRefusalReason =
  | 'invalid-input'
  | 'lease-not-found'
  | 'attempt-mismatch'
  | 'lease-expired';

export type ResolveKeyResult =
  | { readonly status: 'resolved'; readonly handle: OpaqueKeyHandle }
  | { readonly status: 'refused'; readonly reason: ResolveKeyRefusalReason };

export type RevokeLeaseResult =
  | { readonly status: 'revoked' }
  | { readonly status: 'refused'; readonly reason: 'invalid-input' };

/** One active lease; the handle stays inside this instance only. */
interface StoredLease {
  readonly leaseId: string;
  readonly attemptId: string;
  readonly organizationId: string;
  readonly keyId: string;
  readonly handle: OpaqueKeyHandle;
  readonly expiresAtIso: string;
}

/**
 * Thrown by the constructor for a lease capacity that is not a positive
 * integer: a composition-root bug, never an answer to untrusted input. The
 * message never echoes the offending value.
 */
export class InvalidLeaseCapacityError extends Error {
  constructor() {
    super('maxLeases must be a positive integer');
    this.name = 'InvalidLeaseCapacityError';
  }
}

/** A non-empty lease or attempt id without control characters. O(1). */
function isLeaseId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length >= 1
    && value.length <= MAX_LEASE_ID_LENGTH
    && !hasControlCharacter(value)
  );
}

/** One organisation or key id: lower-case alphanumerics and dashes. O(1). */
function isResourceId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length >= 1
    && value.length <= MAX_ORGANIZATION_ID_LENGTH
    && ORGANIZATION_ID_PATTERN.test(value)
  );
}

function issueRefused(reason: AttemptKeyLeaseRefusalReason): IssueLeaseResult {
  return Object.freeze({ status: 'refused', reason });
}

function resolveRefused(reason: ResolveKeyRefusalReason): ResolveKeyResult {
  return Object.freeze({ status: 'refused', reason });
}

/** Map one `decideKeyUse` refusal to a lease refusal without leaking key state. O(1). */
function mapKeyUseRefusal(reason: KeyUseRefusalReason): AttemptKeyLeaseRefusalReason {
  switch (reason) {
    case 'invalid-request':
      return 'invalid-input';
    case 'unavailable':
      return 'kms-unavailable';
    case 'key-not-accessible':
      return 'key-not-accessible';
    case 'key-not-active':
      return 'key-not-active';
  }
}

/** Map one `KmsPort.unwrap` refusal to a lease refusal. O(1). */
function mapUnwrapRefusal(reason: string): AttemptKeyLeaseRefusalReason {
  switch (reason) {
    case 'key-not-usable':
      return 'key-not-active';
    case 'invalid-request':
      return 'invalid-input';
    default:
      return 'kms-unavailable';
  }
}

export class AttemptKeyLease {
  private readonly leases: Map<string, StoredLease> = new Map();
  /**
   * Lease ids reserved by in-flight issuances. A reservation is created and
   * checked synchronously around the awaited calls, holds the lease id and
   * one unit of capacity, and never appears in `resolveKey` or `revokeLease`.
   */
  private readonly reservations: Set<string> = new Set();
  private readonly maxLeases: number;

  constructor(
    private readonly kmsPort: KmsPort,
    private readonly keyRepository: TenantDataKeyRepositoryPort,
    maxLeases: number = DEFAULT_MAX_LEASES,
  ) {
    if (!Number.isSafeInteger(maxLeases) || maxLeases < 1) {
      throw new InvalidLeaseCapacityError();
    }
    this.maxLeases = maxLeases;
  }

  /**
   * Issue one attempt-scoped lease: validate the request, load and check
   * the key record, unwrap through the KMS and hold the handle in memory.
   * Never throws for a refusal, and the issued result never carries the
   * handle or any key material. Cost bound: O(1) over bounded strings,
   * plus one store lookup and one KMS call.
   */
  async issueLease(input: unknown, isProxy?: IsProxy): Promise<IssueLeaseResult> {
    const read = readRecord(input, isProxy, ISSUE_KEYS);
    if (!read.ok) {
      return issueRefused('invalid-input');
    }
    const request = read.value;
    const leaseId = request.leaseId;
    const attemptId = request.attemptId;
    const organizationId = request.organizationId;
    const keyId = request.keyId;
    const nowIso = request.nowIso;
    const expiresAtIso = request.expiresAtIso;
    if (
      !isLeaseId(leaseId)
      || !isLeaseId(attemptId)
      || !isResourceId(organizationId)
      || !isResourceId(keyId)
      || !isZonedIsoDateTime(nowIso)
      || !isZonedIsoDateTime(expiresAtIso)
    ) {
      return issueRefused('invalid-input');
    }
    if (compareZonedIsoInstants(expiresAtIso, nowIso) <= 0) {
      return issueRefused('invalid-input');
    }
    // Reservation point: the duplicate and capacity checks run here and the
    // lease id is reserved synchronously, before any awaited call, so two
    // concurrent issuances cannot both pass the checks and both store under
    // the same lease id, and neither can squeeze past `maxLeases`. The
    // reservation counts toward the cap and blocks duplicates while the
    // awaited repository/KMS calls run; it is neither visible to `resolveKey`
    // nor returned to anyone, and every failure path below rolls it back.
    if (this.leases.has(leaseId) || this.reservations.has(leaseId)) {
      return issueRefused('duplicate-lease');
    }
    // Expired leases free their slot here, so abandoned leases cannot hold the
    // cap forever; the sweep is bounded by `maxLeases` entries.
    for (const [id, held] of this.leases) {
      if (compareZonedIsoInstants(nowIso, held.expiresAtIso) >= 0) {
        this.leases.delete(id);
      }
    }
    if (this.leases.size + this.reservations.size >= this.maxLeases) {
      return issueRefused('lease-limit-reached');
    }
    this.reservations.add(leaseId);

    let found: TenantDataKeyRecord | null;
    try {
      found = await this.keyRepository.findTenantDataKey(organizationId, keyId);
    } catch {
      this.reservations.delete(leaseId);
      return issueRefused('kms-unavailable');
    }
    if (found === null) {
      this.reservations.delete(leaseId);
      return issueRefused('key-not-accessible');
    }
    // Permits `active` and `rotated` keys to unwrap; a destroyed or foreign
    // key is refused without distinguishing them to the caller beyond the
    // typed reason.
    const decision = decideKeyUse(found, 'healthy', organizationId, 'unwrap', isProxy);
    if (!decision.allowed) {
      this.reservations.delete(leaseId);
      return issueRefused(mapKeyUseRefusal(decision.reason));
    }

    let unwrapped: Awaited<ReturnType<KmsPort['unwrap']>>;
    try {
      unwrapped = await this.kmsPort.unwrap({ keyId, organizationId });
    } catch {
      this.reservations.delete(leaseId);
      return issueRefused('kms-unavailable');
    }
    if (typeof unwrapped !== 'object' || unwrapped === null) {
      this.reservations.delete(leaseId);
      return issueRefused('kms-unavailable');
    }
    // Each field is read exactly once, inside a guard: a throwing accessor on
    // a malformed result is a typed failure and still releases the reservation.
    let outcome: unknown;
    let refusalReason: unknown;
    let handle: unknown;
    try {
      outcome = unwrapped.outcome;
      if (outcome === 'ok') {
        handle = (unwrapped as { handle?: unknown }).handle;
      } else {
        refusalReason = (unwrapped as { reason?: unknown }).reason;
      }
    } catch {
      this.reservations.delete(leaseId);
      return issueRefused('kms-unavailable');
    }
    if (outcome !== 'ok') {
      this.reservations.delete(leaseId);
      return issueRefused(mapUnwrapRefusal(refusalReason as Parameters<typeof mapUnwrapRefusal>[0]));
    }
    if (!(handle instanceof OpaqueKeyHandle)) {
      this.reservations.delete(leaseId);
      return issueRefused('kms-unavailable');
    }

    this.reservations.delete(leaseId);
    this.leases.set(leaseId, {
      leaseId,
      attemptId,
      organizationId,
      keyId,
      handle,
      expiresAtIso,
    });
    return Object.freeze({
      status: 'issued',
      leaseId,
      attemptId,
      organizationId,
      keyId,
      expiresAtIso,
    });
  }

  /**
   * Resolve one lease's handle for its owning attempt. Never throws for a
   * refusal; an expired lease is deleted before it is refused. Cost bound:
   * O(1) over bounded strings plus one map lookup.
   */
  resolveKey(input: unknown, isProxy?: IsProxy): ResolveKeyResult {
    const read = readRecord(input, isProxy, RESOLVE_KEYS);
    if (!read.ok) {
      return resolveRefused('invalid-input');
    }
    const request = read.value;
    const leaseId = request.leaseId;
    const attemptId = request.attemptId;
    const nowIso = request.nowIso;
    if (!isLeaseId(leaseId) || !isLeaseId(attemptId) || !isZonedIsoDateTime(nowIso)) {
      return resolveRefused('invalid-input');
    }
    const lease = this.leases.get(leaseId);
    if (lease === undefined) {
      return resolveRefused('lease-not-found');
    }
    if (lease.attemptId !== attemptId) {
      return resolveRefused('attempt-mismatch');
    }
    if (compareZonedIsoInstants(nowIso, lease.expiresAtIso) >= 0) {
      this.leases.delete(leaseId);
      return resolveRefused('lease-expired');
    }
    return Object.freeze({ status: 'resolved', handle: lease.handle });
  }

  /**
   * Revoke one lease by id, idempotently: an unknown or already-revoked id
   * is still a revocation, never an error. Cost bound: O(1).
   */
  revokeLease(input: unknown, isProxy?: IsProxy): RevokeLeaseResult {
    const read = readRecord(input, isProxy, REVOKE_KEYS);
    if (!read.ok) {
      return Object.freeze({ status: 'refused', reason: 'invalid-input' });
    }
    const leaseId = read.value.leaseId;
    if (!isLeaseId(leaseId)) {
      return Object.freeze({ status: 'refused', reason: 'invalid-input' });
    }
    // Revocation removes a committed lease only. It must never clear a
    // reservation: while an issuance is awaiting the repository or the KMS,
    // its lease id is protected by the reservation, so revoking that id
    // cannot lift the duplicate/capacity guard and let a second issuance
    // pass the same checks and store under the same lease id.
    this.leases.delete(leaseId);
    return Object.freeze({ status: 'revoked' });
  }
}
