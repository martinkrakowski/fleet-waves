/**
 * StoreTenantKeyUseCase stores one per-organisation data key: it validates
 * the untrusted request once, wraps a fresh data key through `KmsPort`,
 * verifies the wrapped record and persists it through
 * `TenantDataKeyRepositoryPort`. Pure application code: no Node built-ins,
 * no network, no clock reads and no randomness — the instant arrives as
 * `nowIso` and the KMS owns all key material.
 *
 * Plaintext rule: no stored record, result, refusal or error ever carries
 * key material. The `OpaqueKeyHandle` the KMS issues is dropped here and
 * never returned; a stored record holds only the opaque `wrappedKeyRef`.
 *
 * Hostile-input posture: the whole request is read once through
 * `readRecord` (the shared bounded snapshot), so no getter and no Proxy
 * trap runs here. Null, undefined, primitives, arrays, array-likes, holes,
 * accessors, Proxies, symbol keys, prototype-polluting keys, unknown keys,
 * missing keys and oversized values are each a typed refusal, never a
 * throw and never a pass, and no refused value is ever echoed.
 *
 * Cost bounds: the snapshot runs O(k) over at most 4 own keys (depth 1,
 * strings capped at 4096 characters) and refuses an oversized input before
 * any regex runs; every field check is O(1) over bounded strings.
 */

import type { IsProxy } from '@fleet/shared';

import {
  parseTenantDataKeyRecord,
  type TenantDataKeyRecord,
} from '../../domain/entities/TenantDataKey.js';
import {
  ORGANIZATION_ID_PATTERN,
  hasControlCharacter,
  isZonedIsoDateTime,
  readRecord,
} from '../../domain/entities/record-guards.js';
import type {
  StoreTenantKeyOutcome,
  StoreTenantKeyPort,
  StoreTenantKeyRefusalReason,
} from '../ports/in/StoreTenantKeyPort.in-port.js';
import type { KmsPort } from '../ports/out/KmsPort.out-port.js';
import type { TenantDataKeyRepositoryPort } from '../ports/out/TenantDataKeyRepositoryPort.out-port.js';

/** The exact own keys one store request may carry. */
const ALLOWED_KEYS: ReadonlySet<string> = new Set(['organizationId', 'purpose', 'nowIso']);

/** The pattern allows at most 63 characters, so anything longer is refused before the regex runs. */
const MAX_ORGANIZATION_ID_LENGTH = 63;
/** Longest purpose string. */
const MAX_PURPOSE_LENGTH = 120;

function refused(reason: StoreTenantKeyRefusalReason): StoreTenantKeyOutcome {
  return Object.freeze({ status: 'refused', reason });
}

export class StoreTenantKeyUseCase implements StoreTenantKeyPort {
  constructor(
    private readonly kmsPort: KmsPort,
    private readonly keyRepository: TenantDataKeyRepositoryPort,
  ) {}

  /**
   * Validate one store request, wrap a fresh data key and persist the
   * record. Never throws: every failure path is a typed refusal, and a
   * refusal never echoes the rejected input or any key material. Cost
   * bound: O(1) over bounded strings, plus one KMS call and one store
   * write.
   */
  async execute(input: unknown, isProxy?: IsProxy): Promise<StoreTenantKeyOutcome> {
    const read = readRecord(input, isProxy, ALLOWED_KEYS);
    if (!read.ok) {
      return refused('invalid-input');
    }
    const request = read.value;
    const organizationId = request.organizationId;
    if (
      typeof organizationId !== 'string'
      || organizationId.length === 0
      || organizationId.length > MAX_ORGANIZATION_ID_LENGTH
      || !ORGANIZATION_ID_PATTERN.test(organizationId)
    ) {
      return refused('invalid-input');
    }
    const purpose = request.purpose;
    if (
      typeof purpose !== 'string'
      || purpose.length < 1
      || purpose.length > MAX_PURPOSE_LENGTH
      || hasControlCharacter(purpose)
    ) {
      return refused('invalid-input');
    }
    if (!isZonedIsoDateTime(request.nowIso)) {
      return refused('invalid-input');
    }

    let wrapped: Awaited<ReturnType<KmsPort['wrap']>>;
    try {
      wrapped = await this.kmsPort.wrap({ organizationId, purpose });
    } catch {
      return refused('kms-unavailable');
    }
    let wrappedRecord: unknown;
    try {
      if (typeof wrapped !== 'object' || wrapped === null || wrapped.outcome !== 'ok') {
        return refused('kms-unavailable');
      }
      wrappedRecord = wrapped.record;
    } catch {
      return refused('kms-unavailable');
    }
    const parsed = parseTenantDataKeyRecord(wrappedRecord, isProxy);
    if (!parsed.ok || parsed.record.organizationId !== organizationId) {
      return refused('kms-unavailable');
    }

    const storedRecord: TenantDataKeyRecord = parsed.record;
    let saved: Awaited<ReturnType<TenantDataKeyRepositoryPort['saveNewTenantDataKey']>>;
    try {
      saved = await this.keyRepository.saveNewTenantDataKey(storedRecord);
    } catch {
      return refused('kms-unavailable');
    }
    let savedRecord: unknown;
    try {
      if (typeof saved !== 'object' || saved === null) {
        return refused('kms-unavailable');
      }
      if (saved.status === 'refused') {
        return refused(saved.reason === 'already-exists' ? 'already-exists' : 'invalid-input');
      }
      savedRecord = saved.record;
    } catch {
      return refused('kms-unavailable');
    }
    // The repository's response is untrusted too: the stored record is
    // re-validated *and* compared field-by-field against the record this
    // use case sent. Parsing alone would accept any parse-valid record —
    // including one whose `wrappedKeyRef` holds plaintext — so a malformed
    // response can never be echoed out as a success. Failing closed maps
    // any mismatch to `kms-unavailable` without echoing any value.
    const savedParse = parseTenantDataKeyRecord(savedRecord, isProxy);
    if (!savedParse.ok || !isSameTenantDataKeyRecord(savedParse.record, storedRecord)) {
      return refused('kms-unavailable');
    }
    return Object.freeze({ status: 'stored', record: savedParse.record });
  }
}

/** Field-by-field equality of two tenant data key records. O(1) over bounded strings. */
function isSameTenantDataKeyRecord(
  left: TenantDataKeyRecord,
  right: TenantDataKeyRecord,
): boolean {
  return (
    left.keyId === right.keyId
    && left.organizationId === right.organizationId
    && left.wrappedKeyRef === right.wrappedKeyRef
    && left.status === right.status
    && left.createdAtIso === right.createdAtIso
    && left.retiredAtIso === right.retiredAtIso
  );
}
