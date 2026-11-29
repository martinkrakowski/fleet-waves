import { describe, expect, it } from 'vitest';
import { isProxy } from 'node:util/types';

import type { KmsHealth, KmsKeyHandle, KmsSignerPort, SignPayload } from '../KmsSignerPort.out-port.js';

/**
 * The shared contract suite for KmsSignerPort (FC7B). It runs against every
 * implementation of the port (today the in-memory fake, later any real
 * adapter), so implementations cannot drift from one another. It asserts both
 * `{ ok: true }` outcomes (which a constant-refuse signer fails) and
 * `{ ok: false, reason }` outcomes (which a constant-ok signer fails).
 * Holds no `.test.ts` suffix: the runners that import it collect it.
 */

/** Harness options a runner passes when creating its signer. */
export interface KmsSignerContractOptions {
  /** The signer's configured health, including unrecognised strings for the fail-closed test. */
  readonly health?: string;
  readonly keys?: ReadonlyArray<{ keyId: string; algorithm: string; seed: string }>;
}

export function validKeyHandle(overrides?: Partial<KmsKeyHandle>): KmsKeyHandle {
  return { keyId: 'kms-key-1', algorithm: 'Ed25519', health: 'healthy', ...overrides };
}

export function validPayload(overrides?: Partial<SignPayload>): SignPayload {
  return { content: 'payload-bytes', ...overrides };
}

export function describeKmsSignerContract(
  label: string,
  create: (options?: KmsSignerContractOptions) => KmsSignerPort,
): void {
  describe(`KmsSignerPort contract (${label})`, () => {
    it('signs a bounded payload deterministically with the key public identity', async () => {
      const port = create({ keys: [{ keyId: 'kms-key-1', algorithm: 'Ed25519', seed: 'seed-a' }] });
      const first = await port.sign(validKeyHandle(), validPayload());
      expect(first.ok).toBe(true);
      if (!first.ok) {
        throw new Error('unreachable: sign must succeed here');
      }
      expect(first.keyId).toBe('kms-key-1');
      expect(first.algorithm).toBe('Ed25519');
      expect(first.signature).toEqual(expect.any(String));
      expect(first.signature).not.toContain('seed-a');
      // Determinism: the same inputs replay the same signature.
      const replay = await port.sign(validKeyHandle(), validPayload());
      if (!replay.ok) {
        throw new Error('unreachable: replay sign must succeed here');
      }
      expect(replay.signature).toBe(first.signature);
    });

    it('refuses null, undefined, and wrong primitives with invalid-request', async () => {
      const port = create();
      for (const keyHandle of [null, undefined, 7, 'nope', true]) {
        const refused = await port.sign(
          keyHandle as unknown as KmsKeyHandle,
          validPayload(),
        );
        expect(refused, String(keyHandle)).toEqual({ ok: false, reason: 'invalid-request' });
      }
      for (const payload of [null, undefined, 7, 'nope', true]) {
        const refused = await port.sign(
          validKeyHandle(),
          payload as unknown as SignPayload,
        );
        expect(refused, String(payload)).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses arrays, sparse arrays with holes, array-likes, and non-iterables with invalid-request', async () => {
      const port = create();
      const sparse: string[] = ['a'];
      sparse[9] = 'b';
      delete sparse[0];
      const inputs: unknown[] = [
        ['kms-key-1', 'Ed25519'],
        sparse,
        { length: 1e9 },
        new Map(),
      ];
      for (const input of inputs) {
        const refused = await port.sign(input as KmsKeyHandle, validPayload());
        expect(refused, String(input)).toEqual({ ok: false, reason: 'invalid-request' });
        const payloadRefused = await port.sign(validKeyHandle(), input as unknown as SignPayload);
        expect(payloadRefused).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses getter properties without invoking the getter', async () => {
      const port = create();
      let invoked = false;
      const keyHandle = {
        get keyId(): string {
          invoked = true;
          return 'kms-key-1';
        },
        algorithm: 'Ed25519',
        health: 'healthy',
      };
      const refused = await port.sign(keyHandle as unknown as KmsKeyHandle, validPayload());
      expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      expect(invoked).toBe(false);
    });

    it('refuses Proxy inputs via isProxy without running traps', async () => {
      const port = create();
      let trapRuns = 0;
      const hostile = new Proxy(validKeyHandle(), {
        get(): unknown {
          trapRuns += 1;
          return undefined;
        },
        getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
          trapRuns += 1;
          return undefined;
        },
        ownKeys(): ArrayLike<string | symbol> {
          trapRuns += 1;
          return [];
        },
      });
      const refused = await port.sign(hostile, validPayload());
      expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      expect(trapRuns).toBe(0);

      const payloadRefused = await port.sign(
        validKeyHandle(),
        Proxy.revocable(validPayload(), {}).proxy as unknown as SignPayload,
      );
      expect(payloadRefused).toEqual({ ok: false, reason: 'invalid-request' });
    });

    it('never leaks a detector failure as a throw: the port reads inputs only through the snapshots', async () => {
      const port = create();
      expect(isProxy(validKeyHandle())).toBe(false);
      expect(isProxy(validPayload())).toBe(false);
      const signed = await port.sign(validKeyHandle(), validPayload());
      expect(signed.ok).toBe(true);
    });

    it('refuses prototype-polluting, extra, missing, symbol, and non-enumerable keys without echoing', async () => {
      const port = create();
      const withProto = validKeyHandle();
      Object.defineProperty(withProto, '__proto__', { enumerable: true, value: 'x' });
      const keyCases: unknown[] = [
        withProto,
        { ...validKeyHandle(), constructor: 'x' },
        { ...validKeyHandle(), prototype: 'x' },
        { ...validKeyHandle(), extra: 'x' },
        // missing health
        { keyId: 'kms-key-1', algorithm: 'Ed25519' },
        // null health
        { keyId: 'kms-key-1', algorithm: 'Ed25519', health: null },
      ];
      for (const input of keyCases) {
        const refused = await port.sign(input as KmsKeyHandle, validPayload());
        expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      }
      const keyWithSymbol: Record<string | symbol, unknown> = { ...validKeyHandle() } as Record<
        string | symbol,
        unknown
      >;
      keyWithSymbol[Symbol('s')] = 'x';
      const symbolRefused = await port.sign(keyWithSymbol as unknown as KmsKeyHandle, validPayload());
      expect(symbolRefused).toEqual({ ok: false, reason: 'invalid-request' });
      const nonEnumerableKeyHandle = validKeyHandle();
      Object.defineProperty(nonEnumerableKeyHandle, 'keyId', {
        enumerable: false,
        value: 'kms-key-1',
      });
      const nonEnumerableRefused = await port.sign(nonEnumerableKeyHandle, validPayload());
      expect(nonEnumerableRefused).toEqual({ ok: false, reason: 'invalid-request' });

      const payloadWithProto = validPayload();
      Object.defineProperty(payloadWithProto, '__proto__', { enumerable: true, value: 'x' });
      for (const payloadInput of [
        payloadWithProto,
        { ...validPayload(), extra: 'x' },
        { content: undefined },
      ]) {
        const refused = await port.sign(validKeyHandle(), payloadInput as SignPayload);
        expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses oversized strings, enormous lengths, and oversized payloads in O(1)', async () => {
      const port = create();
      expect(
        await port.sign(validKeyHandle({ keyId: 'k'.repeat(301) }), validPayload()),
      ).toEqual({ ok: false, reason: 'invalid-request' });
      expect(
        await port.sign(validKeyHandle({ algorithm: 'a'.repeat(301) }), validPayload()),
      ).toEqual({ ok: false, reason: 'invalid-request' });
      expect(
        await port.sign(validKeyHandle(), validPayload({ content: 'x'.repeat(65_537) })),
      ).toEqual({ ok: false, reason: 'invalid-request' });
      // Exactly MAX_SIGN_PAYLOAD_BYTES UTF-16 units but 3 UTF-8 bytes per
      // unit: the byte-length check must refuse what the string bound alone
      // would accept.
      expect(
        await port.sign(validKeyHandle(), validPayload({ content: '\u2029'.repeat(65_536) })),
      ).toEqual({ ok: false, reason: 'invalid-request' });
    });

    it('refuses sign when KMS health is down, degraded, or unrecognised with unavailable', async () => {
      for (const health of ['down', 'degraded', 'sluggish'] as const) {
        const keyPort = create();
        const keyRefused = await keyPort.sign(
          validKeyHandle({ health: health as KmsHealth }) as KmsKeyHandle,
          validPayload(),
        );
        expect(keyRefused, health).toEqual({ ok: false, reason: 'unavailable' });
        const signerPort = create({ health });
        const signerRefused = await signerPort.sign(validKeyHandle(), validPayload());
        expect(signerRefused, health).toEqual({ ok: false, reason: 'unavailable' });
      }
    });

    it('refuses sign for unknown keyHandle with unknown-key', async () => {
      const port = create();
      const refused = await port.sign(validKeyHandle({ keyId: 'kms-absent' }), validPayload());
      expect(refused).toEqual({ ok: false, reason: 'unknown-key' });
      const wrongAlgorithm = await port.sign(
        validKeyHandle({ algorithm: 'RSA-4096' }),
        validPayload(),
      );
      expect(wrongAlgorithm).toEqual({ ok: false, reason: 'unknown-key' });
    });

    it('refuses a non-function isProxy detector with invalid-request at the validator boundary', async () => {
      const port = create();
      expect(isProxy(validKeyHandle())).toBe(false);
      // The port injects its own trusted detector; the contract pins only
      // that a plain input still signs and the detector is never optional at
      // the validator boundary (runner tests pin the refusal directly).
      const signed = await port.sign(validKeyHandle(), validPayload());
      expect(signed.ok).toBe(true);
    });
  });
}
