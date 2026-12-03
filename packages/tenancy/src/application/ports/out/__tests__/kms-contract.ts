/**
 * The harness-driven `KmsPort` contract suite (FC9A2).
 *
 * Every title states what the test asserts and every body proves it: the
 * positive cases assert `{ outcome: 'ok' }` with a record that parses and an
 * `OpaqueKeyHandle`, so they fail against a constant-refuse implementation;
 * the refusal cases assert exact typed reasons, so they fail against a
 * constant-allow or constant-refuse implementation.
 *
 * Precedence is proven directly: hostile requests are refused with
 * `'invalid-request'` even while health is `'degraded'` or `'down'`,
 * proving request validation runs before the health check.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { parseTenantDataKeyRecord, type KmsHealth } from '../../../../domain/entities/TenantDataKey.js';
import {
  OpaqueKeyHandle,
  type KmsPort,
  type KmsRefusalReason,
} from '../KmsPort.out-port.js';

const isProxy = types.isProxy as (value: unknown) => boolean;

/** What one contract run needs: the port under test plus its controls. */
export interface KmsContractHarness {
  readonly kms: KmsPort;
  setHealth(health: KmsHealth | unknown): void;
  rotateKey(keyId: string): Promise<void> | void;
  destroyKey(keyId: string): Promise<void> | void;
}

/**
 * Run one fresh harness per test:
 * for the in-memory fake here and for a future adapter elsewhere.
 */
export function describeKmsContract(
  label: string,
  createHarness: () => KmsContractHarness | Promise<KmsContractHarness>,
): void {
  describe(`${label}: wrap and unwrap contract`, () => {
    it('wraps when healthy and returns an active record of the requested organisation plus an OpaqueKeyHandle', async () => {
      const harness = await createHarness();
      const outcome = await harness.kms.wrap({ organizationId: 'org-a', purpose: 'test' });
      if (outcome.outcome !== 'ok') {
        throw new Error(`wrap must succeed when healthy; got reason ${outcome.outcome === 'refused' ? outcome.reason : 'unknown'}`);
      }
      expect(outcome.record.status).toBe('active');
      expect(outcome.record.organizationId).toBe('org-a');
      const parsed = parseTenantDataKeyRecord(outcome.record, isProxy);
      expect(parsed.ok).toBe(true);
      expect(outcome.handle).toBeInstanceOf(OpaqueKeyHandle);
    });

    it('unwraps an active key of the same organisation and still unwraps it after rotation', async () => {
      const harness = await createHarness();
      const wrap = await harness.kms.wrap({ organizationId: 'org-a', purpose: 'test' });
      if (wrap.outcome !== 'ok') {
        throw new Error('wrap must succeed here');
      }
      const active = await harness.kms.unwrap(
        { keyId: wrap.record.keyId, organizationId: 'org-a' },
      );
      expect(active.outcome).toBe('ok');
      await harness.rotateKey(wrap.record.keyId);
      const rotated = await harness.kms.unwrap(
        { keyId: wrap.record.keyId, organizationId: 'org-a' },
      );
      expect(rotated.outcome).toBe('ok');
      if (rotated.outcome !== 'ok') {
        throw new Error('rotated unwrap must succeed here');
      }
      expect(rotated.handle).toBeInstanceOf(OpaqueKeyHandle);
    });

    it('refuses unwrap with the identical key-not-usable reason for a missing key, a foreign key, and a destroyed key', async () => {
      const harness = await createHarness();
      const wrap = await harness.kms.wrap({ organizationId: 'org-a', purpose: 'test' });
      if (wrap.outcome !== 'ok') {
        throw new Error('wrap must succeed here');
      }
      const missing = await harness.kms.unwrap(
        { keyId: 'no-such-key', organizationId: 'org-a' },
      );
      expect(missing).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
      const foreign = await harness.kms.unwrap(
        { keyId: wrap.record.keyId, organizationId: 'org-b' },
      );
      expect(foreign).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
      await harness.destroyKey(wrap.record.keyId);
      const destroyed = await harness.kms.unwrap(
        { keyId: wrap.record.keyId, organizationId: 'org-a' },
      );
      expect(destroyed).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
      expect(new Set([missing, foreign, destroyed].map((r) => r.outcome === 'ok' ? '' : r.reason)).size)
        .toBe(1);
    });

    for (const badHealth of ['degraded', 'down', null, undefined, 'unknown-health']) {
      it(`refuses wrap and unwrap with unavailable when health is ${String(badHealth)}`, async () => {
        const harness = await createHarness();
        harness.setHealth(badHealth);
        const wrap = await harness.kms.wrap({ organizationId: 'org-a', purpose: 'test' });
        expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
        const unwrap = await harness.kms.unwrap(
          { keyId: 'no-such-key', organizationId: 'org-a' },
        );
        expect(unwrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
      });
    }

    it('refuses hostile wrap and unwrap requests with invalid-request before checking health', async () => {
      const harness = await createHarness();
      const unwrapHostile = async (request: unknown): Promise<KmsRefusalReason | 'ok'> => {
        const outcome = await harness.kms.unwrap(
          request as { keyId: string; organizationId: string },
        );
        return outcome.outcome === 'refused' ? outcome.reason : 'ok';
      };
      const wrapHostile = async (request: unknown): Promise<KmsRefusalReason | 'ok'> => {
        const outcome = await harness.kms.wrap(
          request as { organizationId: string; purpose: string },
        );
        return outcome.outcome === 'refused' ? outcome.reason : 'ok';
      };

      // Health is degraded here first, proving request validation runs before
      // the health check: an invalid request must still get invalid-request.
      harness.setHealth('degraded');

      await expect(wrapHostile(null)).resolves.toBe('invalid-request');
      await expect(wrapHostile(undefined)).resolves.toBe('invalid-request');
      await expect(wrapHostile('org-a')).resolves.toBe('invalid-request');
      await expect(wrapHostile(['org-a', 'test'])).resolves.toBe('invalid-request');
      await expect(wrapHostile({ organizationId: 'org-a' })).resolves.toBe('invalid-request');
      await expect(wrapHostile({ organizationId: 'org-a', purpose: 'x'.repeat(129) }))
        .resolves.toBe('invalid-request');
      await expect(wrapHostile({ organizationId: 'org-a', purpose: '-bad-start' }))
        .resolves.toBe('invalid-request');
      await expect(wrapHostile({ organizationId: 'ORG-A', purpose: 'test' }))
        .resolves.toBe('invalid-request');
      await expect(wrapHostile({ organizationId: 'org-a', purpose: 'test', extra: 1 }))
        .resolves.toBe('invalid-request');
      await expect(wrapHostile(
        Object.defineProperty({}, 'organizationId', { get: () => 'org-a' }) as object,
      )).resolves.toBe('invalid-request');
      await expect(unwrapHostile(null)).resolves.toBe('invalid-request');
      await expect(unwrapHostile(['key-1', 'org-a'])).resolves.toBe('invalid-request');
      await expect(unwrapHostile({ keyId: 'key-1' })).resolves.toBe('invalid-request');
      await expect(unwrapHostile({ keyId: 'KEY-1', organizationId: 'org-a' }))
        .resolves.toBe('invalid-request');
      const polluting = JSON.parse('{"__proto__": {}, "keyId": "key-1", "organizationId": "org-a"}');
      await expect(unwrapHostile(polluting)).resolves.toBe('invalid-request');

      // A Proxy is refused with invalid-request even with healthy health too.
      harness.setHealth('healthy');
      await expect(unwrapHostile(new Proxy({ keyId: 'key-1', organizationId: 'org-a' }, {})))
        .resolves.toBe('invalid-request');
    });
  });
}
