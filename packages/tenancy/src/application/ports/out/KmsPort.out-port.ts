// @generated outbound contract scaffold — refined for FC9A2.
/**
 * KmsPort is the outbound contract for key management: wrap one
 * per-organisation data key and unwrap it again. No method ever exposes key
 * material — every handle is an `OpaqueKeyHandle` whose private material is
 * redacted from `toJSON`, `toString`, `inspect` and property enumeration.
 *
 * Rotated-key semantics: `wrap` always issues `'active'` keys;
 * `unwrap` allows both `'active'` and `'rotated'` keys (existing data
 * wrapped under a rotated key remains readable) and refuses `'destroyed'`
 * keys with `'key-not-usable'`.
 *
 * Reason precedence is strict and identical for both operations:
 *
 * 1. `invalid-request` — request validation: the untrusted request is read
 *    ONCE through `snapshotPlainData` (O(own keys), one enumeration, bounded
 *    strings) before health or key state is touched; an absent or invalid
 *    `organizationId` is never defaulted to a default organisation.
 * 2. `unavailable` — fail-closed: health is anything other than
 *    `'healthy'` or the health check throws.
 * 3. `key-not-usable` (`unwrap` only) — the single uniform reason for a
 *    missing key, a key belonging to another organisation, or a
 *    `'destroyed'` key, preventing any cross-tenant existence oracle.
 */

import type { KmsHealth, TenantDataKeyRecord } from '../../../domain/entities/TenantDataKey.js';

/** Why a key-management operation was refused; never carries key or tenant detail. */
export type KmsRefusalReason = 'unavailable' | 'key-not-usable' | 'invalid-request';

/** A health switch: reports domain `KmsHealth`, or anything else when misconfigured. */
export type KmsHealthSwitch = () => KmsHealth | unknown;

/**
 * An opaque handle on key material. The material lives behind a `#private`
 * field with no enumerable or public accessor, and the instance is frozen;
 * every string-shaped view reports `[REDACTED]`.
 */
export class OpaqueKeyHandle {
  readonly #material: string;

  constructor(material: string) {
    this.#material = material;
    Object.freeze(this);
  }

  /**
   * Compare two handles without revealing either's material: the private
   * read stays inside the class, and every serialisation stays redacted.
   */
  sameMaterialAs(other: OpaqueKeyHandle): boolean {
    return this === other || this.#material === other.#material;
  }

  toJSON(): string {
    return '[REDACTED]';
  }

  toString(): string {
    return 'OpaqueKeyHandle([REDACTED])';
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'OpaqueKeyHandle([REDACTED])';
  }
}

/** The result of one wrap: a new active record plus its handle, or a typed refusal. */
export type KmsWrapOutcome =
  | { readonly outcome: 'ok'; readonly record: TenantDataKeyRecord; readonly handle: OpaqueKeyHandle }
  | { readonly outcome: 'refused'; readonly reason: KmsRefusalReason };

/** The result of one unwrap: a handle, or a typed refusal. */
export type KmsUnwrapOutcome =
  | { readonly outcome: 'ok'; readonly handle: OpaqueKeyHandle }
  | { readonly outcome: 'refused'; readonly reason: KmsRefusalReason };

/**
 * The outbound key-management contract. No method throws for a refusal:
 * every failure path is a typed result, and unknown state is never treated
 * as success.
 */
export interface KmsPort {
  /**
   * Wrap a fresh data key for one organisation. Issues `'active'` keys only.
   * Precedence: `invalid-request` (request validation) before `unavailable`
   * (health) before anything else.
   */
  wrap(request: { organizationId: string; purpose: string }): Promise<KmsWrapOutcome>;

  /**
   * Unwrap an existing key's handle. Allows `'active'` and `'rotated'`
   * keys of the same organisation; refuses `'destroyed'` keys with
   * `'key-not-usable'`. Precedence: `invalid-request` before `unavailable`
   * before `key-not-usable`.
   */
  unwrap(request: { keyId: string; organizationId: string }): Promise<KmsUnwrapOutcome>;
}
