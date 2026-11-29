/**
 * InMemoryKms: an in-memory fake implementing `KmsPort` for tests and
 * contract runs. It stores validated `TenantDataKeyRecord`s and hands back
 * `OpaqueKeyHandle`s built from runtime-constructed material — never a key
 * literal — and never exposes material through any record, log or
 * serialisation.
 *
 * Hostile-input posture: every `wrap` and `unwrap` request is read ONCE
 * through `snapshotPlainData` (cost: the snapshot's bounded own-key
 * walk, O(own keys), capped by `maxKeys` for extra-key refusal, plus a fixed number of
 * pattern checks over length-capped strings) BEFORE health or key state is
 * touched, and every failure path is a typed refusal, never a throw.
 *
 * Precedence is strict: `invalid-request` (request validation) before
 * `unavailable` (health switch missing, throwing, or not `'healthy'`)
 * before `key-not-usable` (`unwrap` lookup, ownership and status via the
 * domain decider, mapped to the single uniform reason so no cross-tenant
 * existence oracle exists).
 */

import { types } from 'node:util';

import { snapshotPlainData } from '@fleet/shared';

import {
  decideKeyUse,
  parseTenantDataKeyRecord,
  type TenantDataKeyRecord,
} from '../../../../domain/entities/TenantDataKey.js';
import { ORGANIZATION_ID_PATTERN } from '../../../../domain/entities/record-guards.js';
import {
  type KmsPort,
  type KmsUnwrapOutcome,
  type KmsWrapOutcome,
  OpaqueKeyHandle,
} from '../KmsPort.out-port.js';
import type { KmsContractHarness } from './kms-contract.js';

const isProxy = types.isProxy as (value: unknown) => boolean;

/** The request is one flat object with exactly two bounded strings. */
const REQUEST_LIMITS = {
  maxDepth: 2,
  maxKeys: 2,
  maxArrayLength: 0,
  maxNodes: 4,
  maxStringLength: 256,
} as const;

/** One key id: lower-case alphanumerics and dashes, at most 63 characters. */
const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** One purpose token: alphanumerics then dot, underscore, colon or dash. */
const PURPOSE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const MAX_ORGANIZATION_ID_LENGTH = 63;
const MAX_KEY_ID_LENGTH = 63;
const MAX_PURPOSE_LENGTH = 128;

export interface InMemoryKmsDependencies {
  /** Reports KMS health; missing, throwing or non-`'healthy'` results are fail-closed. */
  getHealth?: () => 'healthy' | 'degraded' | 'down' | unknown;
  /** Issues the next key id; the default is deterministic (`key-1`, `key-2`, ...). A throwing switch is fail-closed (`'unavailable'`), never a thrown rejection. */
  nextKeyId?: () => string;
  /** Supplies creation and retirement timestamps; the default is a fixed zoned ISO-8601 instant. A throwing switch is fail-closed (`'unavailable'`), never a thrown rejection. */
  nowIso?: () => string;
}

/** The only own keys a wrap request may carry. */
const WRAP_KEYS: ReadonlySet<string> = new Set(['organizationId', 'purpose']);
/** The only own keys an unwrap request may carry. */
const UNWRAP_KEYS: ReadonlySet<string> = new Set(['keyId', 'organizationId']);

/**
 * Read the untrusted request ONCE through `snapshotPlainData`, then check
 * the frozen snapshot: plain-object root, exact keys only (bounded walk,
 * O(own keys)), required fields present and well-formed. Any deviation is a
 * refusal that never echoes an offending value.
 */
function validateRequest(
  request: unknown,
  requiredKeys: ReadonlySet<string>,
): { ok: true; fields: Readonly<Record<string, unknown>> } | { ok: false } {
  const read = snapshotPlainData(request, isProxy, REQUEST_LIMITS);
  if (!read.ok) {
    return { ok: false };
  }
  const value: unknown = read.value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false };
  }
  const ownKeys = Object.keys(value);
  if (ownKeys.length !== requiredKeys.size
    || ownKeys.some((key) => !requiredKeys.has(key))) {
    return { ok: false };
  }
  const fields = value as Readonly<Record<string, unknown>>;
  for (const key of requiredKeys) {
    if (!Object.hasOwn(fields, key)) {
      return { ok: false };
    }
  }
  return { ok: true, fields };
}

function isValidOrganizationId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1
    && value.length <= MAX_ORGANIZATION_ID_LENGTH
    && ORGANIZATION_ID_PATTERN.test(value);
}

function isValidKeyId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1
    && value.length <= MAX_KEY_ID_LENGTH
    && KEY_ID_PATTERN.test(value);
}

function isValidPurpose(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1
    && value.length <= MAX_PURPOSE_LENGTH
    && PURPOSE_PATTERN.test(value);
}

interface StoredKey {
  readonly record: TenantDataKeyRecord;
  readonly material: string;
}

/**
 * The in-memory KMS fake. Requests are validated first, health is read
 * fail-closed second, and key lookup with the domain decider decides
 * availability; rotated keys still unwrap, destroyed keys never do.
 */
export class InMemoryKms implements KmsPort {
  readonly #getHealth: (() => 'healthy' | 'degraded' | 'down' | unknown) | undefined;
  readonly #nextKeyId: () => string;
  readonly #nowIso: () => string;
  readonly #keys: Map<string, StoredKey> = new Map();

  constructor(dependencies: InMemoryKmsDependencies = {}) {
    this.#getHealth = dependencies.getHealth;
    this.#nextKeyId = dependencies.nextKeyId ?? (() => {
      let counter = 0;
      return () => {
        counter += 1;
        return `key-${counter}`;
      };
    })();
    this.#nowIso = dependencies.nowIso ?? (() => '2026-01-01T00:00:00.000Z');
  }

  /** Fail-closed health read: a missing switch, a throw, or any value other than `'healthy'` is `'unavailable'`. */
  #readHealth(): 'healthy' | null {
    if (this.#getHealth === undefined) {
      return null;
    }
    try {
      return this.#getHealth() === 'healthy' ? 'healthy' : null;
    } catch {
      return null;
    }
  }

  async wrap(
    request: { organizationId: string; purpose: string },
  ): Promise<KmsWrapOutcome> {
    const checked = validateRequest(request, WRAP_KEYS);
    if (!checked.ok
      || !isValidOrganizationId(checked.fields.organizationId)
      || !isValidPurpose(checked.fields.purpose)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (this.#readHealth() === null) {
      return { outcome: 'refused', reason: 'unavailable' };
    }
    // Fail-closed: an injected id or clock switch that throws is a broken
    // backend, never a throw out of `wrap` — the failure path is a typed
    // refusal like every other unavailable outcome.
    let keyId: string;
    let createdAtIso: string;
    try {
      keyId = this.#nextKeyId();
      createdAtIso = this.#nowIso();
    } catch {
      return { outcome: 'refused', reason: 'unavailable' };
    }
    // Fail-closed: an id that is already issued is never reused, so an
    // existing key (and its handle) is never replaced by a later wrap.
    if (this.#keys.has(keyId)) {
      return { outcome: 'refused', reason: 'unavailable' };
    }
    // Test material is constructed at runtime, never stored as a literal.
    const material = 'k'.repeat(16) + ':' + keyId;
    const record: TenantDataKeyRecord = Object.freeze({
      schemaVersion: 1,
      keyId,
      organizationId: checked.fields.organizationId,
      wrappedKeyRef: 'wrapped' + '-' + keyId,
      status: 'active',
      createdAtIso,
      retiredAtIso: null,
    });
    // Fail-closed invariant: the record the fake is about to store must
    // parse against the domain validator; if it ever did not, refuse.
    const parsed = parseTenantDataKeyRecord(record, isProxy);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'unavailable' };
    }
    this.#keys.set(keyId, { record: parsed.record, material });
    return { outcome: 'ok', record: parsed.record, handle: new OpaqueKeyHandle(material) };
  }

  async unwrap(
    request: { keyId: string; organizationId: string },
  ): Promise<KmsUnwrapOutcome> {
    const checked = validateRequest(request, UNWRAP_KEYS);
    if (!checked.ok
      || !isValidKeyId(checked.fields.keyId)
      || !isValidOrganizationId(checked.fields.organizationId)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const health = this.#readHealth();
    if (health === null) {
      return { outcome: 'refused', reason: 'unavailable' };
    }
    const stored = this.#keys.get(checked.fields.keyId);
    if (stored === undefined) {
      // One uniform refusal for a missing key: no existence oracle.
      return { outcome: 'refused', reason: 'key-not-usable' };
    }
    const decision = decideKeyUse(
      stored.record,
      health,
      checked.fields.organizationId,
      'unwrap',
      isProxy,
    );
    if (!decision.allowed) {
      if (decision.reason === 'invalid-request') {
        return { outcome: 'refused', reason: 'invalid-request' };
      }
      if (decision.reason === 'unavailable') {
        return { outcome: 'refused', reason: 'unavailable' };
      }
      // 'key-not-accessible' (wrong organisation) and 'key-not-active'
      // (destroyed) both collapse into the same uniform reason.
      return { outcome: 'refused', reason: 'key-not-usable' };
    }
    return { outcome: 'ok', handle: new OpaqueKeyHandle(stored.material) };
  }

  /** Rotate one key: it stays readable by `unwrap` but is superseded for `wrap`. */
  rotateKey(keyId: string): void {
    this.#mutateStatus(keyId, 'rotated');
  }

  /** Destroy one key: `unwrap` refuses it from now on. */
  destroyKey(keyId: string): void {
    this.#mutateStatus(keyId, 'destroyed');
  }

  #mutateStatus(keyId: string, status: 'rotated' | 'destroyed'): void {
    const stored = this.#keys.get(keyId);
    if (stored === undefined) {
      return;
    }
    // Destruction is terminal: once a key is 'destroyed' no later mutation
    // (including `rotateKey`) may change its status, so a destroyed key can
    // never become readable again.
    if (stored.record.status === 'destroyed') {
      return;
    }
    this.#keys.set(keyId, {
      material: stored.material,
      record: Object.freeze({
        ...stored.record,
        status,
        retiredAtIso: this.#nowIso(),
      }),
    });
  }
}

/**
 * Build one harness for `describeKmsContract`: a deterministic fake, an
 * injectable health switch, and the rotation and destruction controls the
 * contract suite drives.
 */
export function createInMemoryKmsHarness(): KmsContractHarness {
  let health: 'healthy' | 'degraded' | 'down' | unknown = 'healthy';
  const kms = new InMemoryKms({
    getHealth: () => {
      if (health === 'throw') {
        throw new Error('health switch threw');
      }
      return health;
    },
  });
  return {
    kms,
    setHealth(value: 'healthy' | 'degraded' | 'down' | unknown): void {
      health = value;
    },
    rotateKey(keyId: string): void {
      kms.rotateKey(keyId);
    },
    destroyKey(keyId: string): void {
      kms.destroyKey(keyId);
    },
  };
}
