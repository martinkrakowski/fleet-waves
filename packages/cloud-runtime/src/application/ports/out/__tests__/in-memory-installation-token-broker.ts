/**
 * Shared in-memory fake of InstallationTokenBrokerPort for contract tests
 * (FC7B). It is the only implementation of the port: a real adapter does not
 * exist yet. It mirrors the semantics the later adapter must honour —
 * single-snapshot request validation through `validateBrokerRequest`, scope
 * enforcement, the 3600-second TTL ceiling, credential expiry, the year-9999
 * `MAX_ISO_INSTANT_MS` cap on `expiresAtIso`, deterministic tokens (no
 * randomness, no ambient clock), and token-use verification through
 * `verifyTokenUse`. This file holds no `describe`/`it`: vitest only collects
 * `*.test.ts`.
 *
 * The fake signing seed lives in ES `#private` fields, so `JSON.stringify`
 * of the fake and of every result never contains key bytes.
 */

import { isProxy } from 'node:util/types';
import {
  MAX_ISO_INSTANT_MS,
  validateBrokerRequest,
  isInstallationTokenExpired,
} from '../InstallationTokenBrokerPort.out-port.js';
import type {
  ForgeCredentialPermission,
  InstallationToken,
  InstallationTokenBrokerPort,
  IssueInstallationTokenRequest,
  BrokerResult,
} from '../InstallationTokenBrokerPort.out-port.js';

export interface InMemoryInstallationTokenBrokerOptions {
  /** Deterministic seed for token derivation; defaults to a fixed lane constant. */
  readonly seed?: string;
}

/** The public facts recorded for one issued token, with no key material. */
export interface IssuedInstallationTokenRecord {
  readonly token: InstallationToken;
  readonly repository: string;
  readonly permission: ForgeCredentialPermission;
  readonly expiresAtIso: string;
}

export type VerifyTokenUseResult =
  | {
      readonly ok: true;
      readonly repository: string;
      readonly permission: ForgeCredentialPermission;
      readonly expiresAtIso: string;
    }
  | { readonly ok: false; readonly reason: 'invalid-request' | 'unknown-token' | 'token-expired' };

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

export class InMemoryInstallationTokenBroker implements InstallationTokenBrokerPort {
  #seed: string;
  #issued: Map<string, IssuedInstallationTokenRecord> = new Map();

  constructor(options?: InMemoryInstallationTokenBrokerOptions) {
    this.#seed = options?.seed ?? 'fc7b-in-memory-broker-seed';
  }

  /** Fake-specific introspection: every issued token's public record. */
  getIssuedTokens(): readonly IssuedInstallationTokenRecord[] {
    return [...this.#issued.values()];
  }

  async issue(request: IssueInstallationTokenRequest): Promise<BrokerResult> {
    const validated = validateBrokerRequest(request, isProxy);
    if (!validated.ok) {
      return validated;
    }
    const valid = validated.request;
    // Cap before formatting so the emitted ISO instant always keeps a
    // 4-digit year and `verifyTokenUse` never treats a newly issued token as
    // expired on a malformed expanded-year string.
    const nowMs = Date.parse(valid.nowIso);
    const expiresAtMs = Math.min(nowMs + valid.ttlSeconds * 1000, MAX_ISO_INSTANT_MS);
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const token = `fit_${digestHex(
      [
        valid.organization,
        valid.repository,
        valid.permission,
        String(valid.ttlSeconds),
        valid.nowIso,
        valid.credential.expiresAtIso,
        this.#seed,
      ].join('\u0000'),
      32,
    )}t${digestHex(valid.repository, 8)}` as InstallationToken;
    const record: IssuedInstallationTokenRecord = {
      token,
      repository: valid.repository,
      permission: valid.permission,
      expiresAtIso,
    };
    this.#issued.set(token, record);
    return {
      ok: true,
      token,
      expiresAtIso,
      repository: valid.repository,
      permission: valid.permission,
    };
  }

  /**
   * Fail-closed token-use verification: a malformed or unissued token
   * refuses, an issued token whose `expiresAtIso` has passed at `nowIso`
   * refuses with `token-expired`. O(1): bounded string checks and one map
   * lookup over a bounded token length.
   */
  verifyTokenUse(token: unknown, nowIso: unknown): VerifyTokenUseResult {
    if (typeof token !== 'string' || token.length === 0 || token.length > 300) {
      return { ok: false, reason: 'invalid-request' };
    }
    const record = this.#issued.get(token);
    if (record === undefined) {
      return { ok: false, reason: 'unknown-token' };
    }
    if (isInstallationTokenExpired(record.expiresAtIso, nowIso)) {
      return { ok: false, reason: 'token-expired' };
    }
    return {
      ok: true,
      repository: record.repository,
      permission: record.permission,
      expiresAtIso: record.expiresAtIso,
    };
  }
}
