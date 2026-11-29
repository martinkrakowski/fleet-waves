import { describe, expect, it } from 'vitest';
import { isProxy as typesIsProxy } from 'node:util/types';

import { InMemoryInstallationTokenBroker } from './in-memory-installation-token-broker.js';
import {
  describeInstallationTokenBrokerContract,
  validBrokerRequest,
} from './installation-token-broker.contract.js';
import {
  isInstallationTokenExpired,
  validateBrokerRequest,
} from '../InstallationTokenBrokerPort.out-port.js';

describeInstallationTokenBrokerContract('in-memory', (options) => {
  return new InMemoryInstallationTokenBroker(options);
});

describe('InMemoryInstallationTokenBroker fake-specific behaviour', () => {
  it('refuses a non-function or throwing isProxy detector with invalid-request', () => {
    const request = validBrokerRequest();
    const nonFunction = validateBrokerRequest(request, undefined as unknown as (v: unknown) => boolean);
    expect(nonFunction).toEqual({ ok: false, reason: 'invalid-request' });
    const throwing = validateBrokerRequest(request, () => {
      throw new Error('detector exploded');
    });
    expect(throwing).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('snapshots the request at most once per validateBrokerRequest call', () => {
    const request = validBrokerRequest();
    const credential = request.credential;
    const counts = new Map<object, number>();
    const countingDetector = (value: unknown): boolean => {
      if (typeof value === 'object' && value !== null) {
        counts.set(value as object, (counts.get(value as object) ?? 0) + 1);
      }
      return typesIsProxy(value);
    };
    const validated = validateBrokerRequest(request, countingDetector);
    expect(validated.ok).toBe(true);
    // The root request and the nested credential were each snapshotted
    // exactly once; no object was snapshotted twice.
    expect(counts.get(request)).toBe(1);
    expect(counts.get(credential as object)).toBe(1);
  });

  it('refuses expired token on use with token-expired', async () => {
    const broker = new InMemoryInstallationTokenBroker();
    const issued = await broker.issue(validBrokerRequest({ ttlSeconds: 600 }));
    if (!issued.ok) {
      throw new Error('unreachable: issuance must succeed here');
    }
    // At the exact expiry instant the token is already expired.
    expect(broker.verifyTokenUse(issued.token, issued.expiresAtIso)).toEqual({
      ok: false,
      reason: 'token-expired',
    });
    expect(broker.verifyTokenUse(issued.token, '2026-11-28T00:09:59.999Z')).toEqual({
      ok: true,
      repository: 'octo/fleet',
      permission: 'push',
      expiresAtIso: issued.expiresAtIso,
    });
    expect(isInstallationTokenExpired(issued.expiresAtIso, '2026-11-28T00:10:00.000Z')).toBe(true);
    expect(isInstallationTokenExpired(issued.expiresAtIso, '2026-11-28T00:09:59.999Z')).toBe(false);
  });

  it('refuses token use for malformed or unissued tokens fail-closed', () => {
    const broker = new InMemoryInstallationTokenBroker();
    expect(broker.verifyTokenUse(null, '2026-11-28T00:00:00.000Z')).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(broker.verifyTokenUse('fit_notreal', '2026-11-28T00:00:00.000Z')).toEqual({
      ok: false,
      reason: 'unknown-token',
    });
    expect(broker.verifyTokenUse('fit_notreal', 'not-an-iso')).toEqual({
      ok: false,
      reason: 'unknown-token',
    });
  });

  it('serialises the fake and every result without exposing key material', async () => {
    const broker = new InMemoryInstallationTokenBroker({ seed: 'secret-seed-bytes' });
    const issued = await broker.issue(validBrokerRequest());
    if (!issued.ok) {
      throw new Error('unreachable: issuance must succeed here');
    }
    expect(JSON.stringify(broker)).not.toContain('secret-seed-bytes');
    expect(JSON.stringify(issued)).not.toContain('secret-seed-bytes');
    expect(JSON.stringify(broker.getIssuedTokens())).not.toContain('secret-seed-bytes');
    const verified = broker.verifyTokenUse(issued.token, '2026-11-28T00:09:59.999Z');
    expect(JSON.stringify(verified)).not.toContain('secret-seed-bytes');
  });
});
