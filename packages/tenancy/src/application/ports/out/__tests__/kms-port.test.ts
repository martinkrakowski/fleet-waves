/**
 * `InMemoryKms` and `OpaqueKeyHandle` unit tests (FC9A2).
 *
 * The contract suite runs first, proving wrap/unwrap behaviour; the unit
 * cases below prove the redaction guarantees and the fail-closed health,
 * key-id and clock paths. Each title states what the test asserts and its body proves it: the
 * redaction assertions would fail against an implementation that stored its
 * material in an enumerable property or echoed it in any string view.
 */

import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  createInMemoryKmsHarness,
  InMemoryKms,
} from './in-memory-kms.js';
import { describeKmsContract } from './kms-contract.js';
import { OpaqueKeyHandle } from '../KmsPort.out-port.js';

describeKmsContract('InMemoryKms', createInMemoryKmsHarness);

describe('OpaqueKeyHandle redaction', () => {
  // Runtime-built material, never a literal secret.
  const material = 'k'.repeat(16) + ':test-material';
  const handle = new OpaqueKeyHandle(material);

  it('redacts private key material in toJSON, toString, inspect, and property enumeration', () => {
    expect(handle.toJSON()).toBe('[REDACTED]');
    expect(handle.toString()).toBe('OpaqueKeyHandle([REDACTED])');
    expect(
      (handle as unknown as Record<symbol, () => string>)[
        Symbol.for('nodejs.util.inspect.custom')
      ](),
    ).toBe('OpaqueKeyHandle([REDACTED])');
    expect(String(handle)).toBe('OpaqueKeyHandle([REDACTED])');
    expect(inspect(handle)).toBe('OpaqueKeyHandle([REDACTED])');
    expect(JSON.stringify(handle)).toBe('"[REDACTED]"');
    expect(JSON.stringify({ handle })).toBe('{"handle":"[REDACTED]"}');
    expect(Object.keys(handle)).toEqual([]);
    expect(Object.getOwnPropertyNames(handle)).toEqual([]);
    expect({ ...handle }).toEqual({});
    expect(Object.entries(handle)).toEqual([]);
  });

  it('never reveals the material through any own property or template read', () => {
    const flattened = JSON.stringify(Object.assign({}, handle, { seen: true }));
    expect(flattened).toBe('{"seen":true}');
    expect(`${handle}`).toBe('OpaqueKeyHandle([REDACTED])');
    // The material cannot be recovered by poking the instance: every own
    // property list is empty and no enumerable value mentions the material.
    for (const key of Reflect.ownKeys(handle)) {
      const descriptor = Object.getOwnPropertyDescriptor(handle, key);
      if (descriptor && typeof descriptor.value === 'string') {
        expect(descriptor.value).not.toContain(material);
      }
    }
  });

  it('freezes the instance so the handle cannot be mutated after issue', () => {
    expect(Object.isFrozen(handle)).toBe(true);
  });
});

describe('InMemoryKms fail-closed health', () => {
  it('refuses with unavailable when the health switch throws', async () => {
    const kms = new InMemoryKms({
      getHealth: () => {
        throw new Error('health switch exploded');
      },
    });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
    const unwrap = await kms.unwrap({ keyId: 'key-1', organizationId: 'org-a' });
    expect(unwrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
  });

  it('refuses with unavailable when no health switch is injected', async () => {
    const kms = new InMemoryKms();
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
  });

  it('refuses requests with invalid-request before reading a throwing health switch', async () => {
    let healthReads = 0;
    const kms = new InMemoryKms({
      getHealth: () => {
        healthReads += 1;
        throw new Error('health switch exploded');
      },
    });
    const wrap = await kms.wrap(undefined as unknown as { organizationId: string; purpose: string });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(healthReads).toBe(0);
  });
});

describe('InMemoryKms key lifecycle', () => {
  it('keeps destruction terminal: rotateKey after destroyKey never makes unwrap succeed again', async () => {
    const kms = new InMemoryKms({ getHealth: () => 'healthy' });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap.outcome).toBe('ok');
    if (wrap.outcome !== 'ok') {
      return;
    }
    const keyId = wrap.record.keyId;
    kms.destroyKey(keyId);
    kms.rotateKey(keyId);
    // The destroyed key stays destroyed: unwrap still refuses uniformly.
    const unwrap = await kms.unwrap({ keyId, organizationId: 'org-a' });
    expect(unwrap).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
  });

  it('still allows unwrap for a rotated key that was never destroyed', async () => {
    const kms = new InMemoryKms({ getHealth: () => 'healthy' });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap.outcome).toBe('ok');
    if (wrap.outcome !== 'ok') {
      return;
    }
    kms.rotateKey(wrap.record.keyId);
    const unwrap = await kms.unwrap({ keyId: wrap.record.keyId, organizationId: 'org-a' });
    expect(unwrap.outcome).toBe('ok');
  });
});

describe('InMemoryKms fail-closed injected id and clock switches', () => {
  it('refuses wrap with unavailable when the injected nextKeyId switch throws', async () => {
    const kms = new InMemoryKms({
      getHealth: () => 'healthy',
      nextKeyId: () => {
        throw new Error('key-id switch exploded');
      },
    });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
    // Nothing was stored: the same key id still reads as missing.
    const unwrap = await kms.unwrap({ keyId: 'key-1', organizationId: 'org-a' });
    expect(unwrap).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
  });

  it('refuses wrap with unavailable when the injected nowIso switch throws', async () => {
    const kms = new InMemoryKms({
      getHealth: () => 'healthy',
      nowIso: () => {
        throw new Error('clock switch exploded');
      },
    });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
    // Nothing was stored: the same key id still reads as missing.
    const unwrap = await kms.unwrap({ keyId: 'key-1', organizationId: 'org-a' });
    expect(unwrap).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
  });

  it('refuses the throwing switches with unavailable only after validation and health pass', async () => {
    let healthReads = 0;
    const kms = new InMemoryKms({
      getHealth: () => {
        healthReads += 1;
        return 'healthy';
      },
      nextKeyId: () => {
        throw new Error('key-id switch exploded');
      },
    });
    // A malformed request is still refused with invalid-request first.
    const hostile = await kms.wrap({ organizationId: 'org-a', extra: true } as unknown as { organizationId: string; purpose: string });
    expect(hostile).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    const wrap = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(wrap).toEqual({ outcome: 'refused', reason: 'unavailable' });
    expect(healthReads).toBe(1);
  });
});

describe('InMemoryKms issued key ids are never reused', () => {
  it('refuses a wrap whose injected key id is already issued and leaves the first key intact', async () => {
    const kms = new InMemoryKms({ getHealth: () => 'healthy', nextKeyId: () => 'key-x' });
    const first = await kms.wrap({ organizationId: 'org-a', purpose: 'test' });
    expect(first.outcome).toBe('ok');
    const second = await kms.wrap({ organizationId: 'org-b', purpose: 'test' });
    expect(second).toEqual({ outcome: 'refused', reason: 'unavailable' });
    // The first organisation's key still unwraps; the second never gained it.
    const ownUnwrap = await kms.unwrap({ keyId: 'key-x', organizationId: 'org-a' });
    expect(ownUnwrap.outcome).toBe('ok');
    const otherUnwrap = await kms.unwrap({ keyId: 'key-x', organizationId: 'org-b' });
    expect(otherUnwrap).toEqual({ outcome: 'refused', reason: 'key-not-usable' });
  });
});

describe('OpaqueKeyHandle exposes no comparison of its material', () => {
  it('offers no public method that reports whether two handles hold equal material', () => {
    const one = new OpaqueKeyHandle('k'.repeat(16) + ':same');
    const two = new OpaqueKeyHandle('k'.repeat(16) + ':same');
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(one)).sort();
    expect(methods).toEqual(['constructor', 'toJSON', 'toString']);
    expect(Object.getOwnPropertySymbols(Object.getPrototypeOf(one)).map(String))
      .toEqual(['Symbol(nodejs.util.inspect.custom)']);
    expect(two).not.toBe(one);
  });
});
