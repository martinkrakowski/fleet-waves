/**
 * Shared in-memory fake of KmsSignerPort for contract tests (FC7B). It is the
 * only implementation of the port: a real adapter does not exist yet. It
 * mirrors the semantics the later adapter must honour — single-snapshot input
 * validation through `validateSignInputs`, fail-closed signer health, the
 * `MAX_SIGN_PAYLOAD_BYTES` payload bound, unknown-key refusal, deterministic
 * signatures (no randomness, no ambient clock), and no key material in any
 * result. This file holds no `describe`/`it`: vitest only collects
 * `*.test.ts`.
 *
 * Each registered key's secret seed lives in ES `#private` fields, so
 * `JSON.stringify` of the fake and of every result never contains key bytes.
 */

import { isProxy } from 'node:util/types';
import { validateSignInputs } from '../KmsSignerPort.out-port.js';
import type {
  KmsHealth,
  KmsKeyHandle,
  KmsSignerPort,
  OpaqueSignature,
  SignPayload,
  SignResult,
} from '../KmsSignerPort.out-port.js';

/** One registered fake key: the seed is private to the fake, never a result field. */
export interface InMemoryKmsKey {
  readonly keyId: string;
  readonly algorithm: string;
  readonly seed: string;
}

export interface InMemoryKmsSignerOptions {
  /** Configured signer health; anything other than `'healthy'` fails every sign closed. Defaults to `'healthy'`. */
  readonly health?: KmsHealth;
  /** Registered keys; defaults to one fixed lane key. */
  readonly keys?: readonly InMemoryKmsKey[];
}

/** The public facts recorded for one accepted sign request, with no key material. */
export interface RecordedKmsSignRequest {
  readonly keyId: string;
  readonly algorithm: string;
  readonly content: string;
}

/**
 * FNV-1a-derived deterministic hex digest. Pure and seed-stable: the same
 * input always yields the same output, no randomness and no ambient state.
 * O(n) over a bounded, length-capped input string.
 */
function digestHex(input: string, length: number): string {
  let out = '';
  for (let round = 0; out.length < length; round += 1) {
    let hash = 0x811c9dc5 ^ Math.imul(round + 1, 0x9e3779b9);
    for (let index = 0; index < input.length; index += 1) {
      hash ^= input.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out += hash.toString(16).padStart(8, '0');
  }
  return out.slice(0, length);
}

export class InMemoryKmsSigner implements KmsSignerPort {
  #health: KmsHealth;
  #keys: Map<string, InMemoryKmsKey> = new Map();
  #recorded: RecordedKmsSignRequest[] = [];

  constructor(options?: InMemoryKmsSignerOptions) {
    this.#health = options?.health ?? 'healthy';
    const keys = options?.keys ?? [
      { keyId: 'kms-key-1', algorithm: 'Ed25519', seed: 'fc7b-in-memory-kms-seed' },
    ];
    for (const key of keys) {
      this.#keys.set(key.keyId, key);
    }
  }

  /** Fake-specific introspection: every accepted sign request, without key material. */
  getRecordedSignRequests(): readonly RecordedKmsSignRequest[] {
    return [...this.#recorded];
  }

  async sign(keyHandle: KmsKeyHandle, payload: SignPayload): Promise<SignResult> {
    const validated = validateSignInputs(keyHandle, payload, isProxy);
    if (!validated.ok) {
      return validated;
    }
    if (this.#health !== 'healthy') {
      return { ok: false, reason: 'unavailable' };
    }
    const key = this.#keys.get(validated.keyHandle.keyId);
    if (key === undefined || key.algorithm !== validated.keyHandle.algorithm) {
      return { ok: false, reason: 'unknown-key' };
    }
    const signature = `sig_${digestHex(
      [validated.keyHandle.keyId, validated.keyHandle.algorithm, validated.payload.content, key.seed].join(
        '\u0000',
      ),
      64,
    )}` as OpaqueSignature;
    this.#recorded.push({
      keyId: validated.keyHandle.keyId,
      algorithm: validated.keyHandle.algorithm,
      content: validated.payload.content,
    });
    return {
      ok: true,
      signature,
      keyId: validated.keyHandle.keyId,
      algorithm: validated.keyHandle.algorithm,
    };
  }
}
