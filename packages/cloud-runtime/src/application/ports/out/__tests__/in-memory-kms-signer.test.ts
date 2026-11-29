import { describe, expect, it } from 'vitest';
import { isProxy as typesIsProxy } from 'node:util/types';

import { InMemoryKmsSigner } from './in-memory-kms-signer.js';
import { describeKmsSignerContract, validKeyHandle, validPayload } from './kms-signer.contract.js';
import type { KmsHealth } from '../KmsSignerPort.out-port.js';
import { validateSignInputs } from '../KmsSignerPort.out-port.js';

describeKmsSignerContract('in-memory', (options) => {
  return new InMemoryKmsSigner({
    health: options?.health as KmsHealth | undefined,
    keys: options?.keys,
  });
});

describe('InMemoryKmsSigner fake-specific behaviour', () => {
  it('refuses a non-function or throwing isProxy detector with invalid-request', () => {
    const keyHandle = validKeyHandle();
    const payload = validPayload();
    const nonFunction = validateSignInputs(
      keyHandle,
      payload,
      undefined as unknown as (v: unknown) => boolean,
    );
    expect(nonFunction).toEqual({ ok: false, reason: 'invalid-request' });
    const throwing = validateSignInputs(keyHandle, payload, () => {
      throw new Error('detector exploded');
    });
    expect(throwing).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('snapshots keyHandle and payload at most once per validateSignInputs call', () => {
    const keyHandle = validKeyHandle();
    const payload = validPayload();
    const counts = new Map<object, number>();
    const countingDetector = (value: unknown): boolean => {
      if (typeof value === 'object' && value !== null) {
        counts.set(value as object, (counts.get(value as object) ?? 0) + 1);
      }
      return typesIsProxy(value);
    };
    const validated = validateSignInputs(keyHandle, payload, countingDetector);
    expect(validated.ok).toBe(true);
    // Each input object was snapshotted exactly once: keyHandle once (its
    // health, keyId and algorithm all read from the one snapshot) and payload
    // once. (The shared limits object is visited by both snapshot calls and
    // is not an input.)
    expect(counts.get(keyHandle)).toBe(1);
    expect(counts.get(payload as object)).toBe(1);
  });

  it('records accepted sign requests with the key public identity, never the seed', async () => {
    const signer = new InMemoryKmsSigner({
      keys: [{ keyId: 'kms-key-1', algorithm: 'Ed25519', seed: 'seed-abc' }],
    });
    const signed = await signer.sign(validKeyHandle(), validPayload());
    if (!signed.ok) {
      throw new Error('unreachable: sign must succeed here');
    }
    expect(signer.getRecordedSignRequests()).toEqual([
      { keyId: 'kms-key-1', algorithm: 'Ed25519', content: 'payload-bytes' },
    ]);
    // Different payloads produce different signatures from the same key.
    const other = await signer.sign(validKeyHandle(), validPayload({ content: 'other-bytes' }));
    if (!other.ok) {
      throw new Error('unreachable: second sign must succeed here');
    }
    expect(other.signature).not.toBe(signed.signature);
  });

  it('serialises the fake and every result without exposing key material', async () => {
    const signer = new InMemoryKmsSigner({
      keys: [{ keyId: 'kms-key-1', algorithm: 'Ed25519', seed: 'secret-seed-bytes' }],
    });
    const signed = await signer.sign(validKeyHandle(), validPayload());
    if (!signed.ok) {
      throw new Error('unreachable: sign must succeed here');
    }
    expect(JSON.stringify(signer)).not.toContain('secret-seed-bytes');
    expect(JSON.stringify(signed)).not.toContain('secret-seed-bytes');
    expect(JSON.stringify(signer.getRecordedSignRequests())).not.toContain('secret-seed-bytes');
  });
});
