/**
 * FC8H hostile-input and behaviour tests for the pure receipt mint and the
 * attempt-token negative scope guards: every function takes `unknown`, never
 * throws, and every refusal is the typed reason — an attempt's own report is
 * never trusted and an unknown target is never an implicit allow.
 *
 * The detectors are `node:util`'s `types.isProxy`, the same predicate
 * infrastructure callers pass in production.
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import { types } from 'node:util';
import type { EvidenceResultValue } from '@fleet/evidence-and-acceptance';

import {
  authorizeAttemptTokenAppend,
  mintGateReceiptFromVmExit,
  type AttemptScopedToken,
  type MintedVmGateReceipt,
} from '../gate-receipt-mint.js';

/**
 * Parity pin: the minted receipt's `result` is the mirror of
 * `Extract<EvidenceResultValue, 'pass' | 'fail'>` declared in
 * `gate-receipt-mint.ts` (the domain layer may only import `@fleet/shared`,
 * so the reuse is enforced here instead). The alias is bidirectional: if
 * either side drifts, this file stops compiling and every test fails.
 */
type MintedReceiptResult = MintedVmGateReceipt['result'];
type ExpectedReceiptResult = Extract<EvidenceResultValue, 'pass' | 'fail'>;
// Both directions must hold.
const _mintedIsExpected: readonly ExpectedReceiptResult[] = ['pass', 'fail'] as const satisfies readonly MintedReceiptResult[];
const _expectedIsMinted: readonly MintedReceiptResult[] = ['pass', 'fail'] as const satisfies readonly ExpectedReceiptResult[];
void _mintedIsExpected;
void _expectedIsMinted;

describe('MintedVmGateReceipt.result parity', () => {
  it('pins the minted receipt result to Extract<EvidenceResultValue, "pass" | "fail"> from evidence-and-acceptance', () => {
    expectTypeOf<MintedReceiptResult>().toEqualTypeOf<ExpectedReceiptResult>();
    expectTypeOf<ExpectedReceiptResult>().toEqualTypeOf<MintedReceiptResult>();
    // Runtime sanity: the mirrored member is the receipt's result value.
    expect(mintGateReceiptFromVmExit(mintInput(), isProxy)).toMatchObject({
      ok: true,
      receipt: { result: 'pass' satisfies ExpectedReceiptResult },
    });
  });
});

const isProxy = types.isProxy as (value: unknown) => boolean;

const SEALED_DIGEST = 'a'.repeat(64);
const OTHER_SEALED_DIGEST = 'b'.repeat(64);
const VM_ID = 'vm-20261126-0001';
const ATTEMPT_ID = 'attempt-9a2f';

/** A valid receipt-mint input; each test mutates a copy to isolate its claim. */
function mintInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sealedDigest: SEALED_DIGEST, gateExit: 0, vmId: VM_ID, attemptId: ATTEMPT_ID, ...overrides };
}

/** A valid attempt-scoped token. */
function attemptToken(overrides: Partial<AttemptScopedToken> = {}, scopes: readonly string[] = ['candidate-note']): AttemptScopedToken {
  return {
    kind: 'attempt-scoped',
    attemptId: ATTEMPT_ID,
    vmId: VM_ID,
    scopes: [...scopes],
    ...overrides,
  };
}

/** A revoked Proxy throws on every trap, including [[GetPrototypeOf]]. */
function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

describe('mintGateReceiptFromVmExit', () => {
  it('mints a pass receipt bound to sealedDigest, vmId and attemptId when fresh vm gateExit is 0', () => {
    const minted = mintGateReceiptFromVmExit(mintInput(), isProxy);
    expect(minted).toEqual({
      ok: true,
      receipt: {
        attemptId: ATTEMPT_ID,
        vmId: VM_ID,
        sealedDigest: SEALED_DIGEST,
        exitCode: 0,
        result: 'pass',
        source: 'fresh-vm-exit',
        authoritative: true,
      },
    });
  });

  it('mints a fail receipt bound to sealedDigest when fresh vm gateExit is nonzero (1, 2, 137), carrying the exact exitCode', () => {
    for (const exitCode of [1, 2, 137]) {
      const minted = mintGateReceiptFromVmExit(mintInput({ gateExit: exitCode }), isProxy);
      expect(minted).toEqual({
        ok: true,
        receipt: {
          attemptId: ATTEMPT_ID,
          vmId: VM_ID,
          sealedDigest: SEALED_DIGEST,
          exitCode,
          result: 'fail',
          source: 'fresh-vm-exit',
          authoritative: true,
        },
      });
    }
  });

  it('accepts a matching expectedSealedDigest and refuses when expectedSealedDigest does not match sealedDigest with digest-mismatch', () => {
    expect(mintGateReceiptFromVmExit(mintInput({ expectedSealedDigest: SEALED_DIGEST }), isProxy)).toMatchObject({
      ok: true,
    });
    expect(mintGateReceiptFromVmExit(mintInput({ expectedSealedDigest: OTHER_SEALED_DIGEST }), isProxy)).toEqual({
      ok: false,
      reason: 'digest-mismatch',
    });
  });

  it('refuses missing, malformed or non-hex sealedDigest values with invalid-sealed-digest', () => {
    for (const sealedDigest of [
      undefined,
      null,
      7,
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      `${'a'.repeat(63)}A`,
    ]) {
      expect(mintGateReceiptFromVmExit(mintInput({ sealedDigest }), isProxy)).toEqual({
        ok: false,
        reason: 'invalid-sealed-digest',
      });
    }
    const withoutSealedDigest = { ...mintInput() };
    delete withoutSealedDigest.sealedDigest;
    expect(mintGateReceiptFromVmExit(withoutSealedDigest, isProxy)).toEqual({ ok: false, reason: 'invalid-sealed-digest' });
  });

  it('refuses missing, non-integer, negative, out-of-range, NaN, Infinity, -0, undefined and non-number gateExit values with invalid-gate-exit', () => {
    for (const gateExit of [
      undefined,
      null,
      '0',
      true,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      -1,
      256,
      0.5,
      3.14,
      [0],
      { exit: 0 },
    ]) {
      expect(mintGateReceiptFromVmExit(mintInput({ gateExit }), isProxy)).toEqual({
        ok: false,
        reason: 'invalid-gate-exit',
      });
    }
    const withoutGateExit = { ...mintInput() };
    delete withoutGateExit.gateExit;
    expect(mintGateReceiptFromVmExit(withoutGateExit, isProxy)).toEqual({ ok: false, reason: 'invalid-gate-exit' });
  });

  it('refuses missing, empty, 129-char, overlong, control-character and secret-shaped vmId and attemptId with their own field reasons', () => {
    for (const reason of ['invalid-vm-id', 'invalid-attempt-id'] as const) {
      const field = reason === 'invalid-vm-id' ? 'vmId' : 'attemptId';
      for (const value of [
        undefined,
        null,
        '',
        'a'.repeat(129),
        'a'.repeat(1000),
        'vm\u0000id',
        'vm\nid',
        `${VM_ID}\u0000`,
        'ghp_' + 'a'.repeat(36),
      ]) {
        expect(mintGateReceiptFromVmExit(mintInput({ [field]: value }), isProxy)).toEqual({ ok: false, reason });
      }
      const rest = mintInput();
      delete rest[field];
      expect(mintGateReceiptFromVmExit(rest, isProxy)).toEqual({ ok: false, reason });
    }
  });
  it('refuses extra keys, prototype-polluting keys, arrays, sparse array holes, array-likes, enormous lengths, primitives and null roots with invalid-input, mapping nested snapshot refusals by path and never running a Proxy get trap', () => {
    for (const input of [
      null,
      undefined,
      7,
      'x',
      true,
      [],
      [mintInput()],
      { ...mintInput(), extra: 1 },
      { [Symbol('s')]: 1 },
    ]) {
      expect(mintGateReceiptFromVmExit(input, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = mintInput();
      Object.defineProperty(polluted, key, { value: 1, enumerable: true, configurable: true, writable: true });
      expect(mintGateReceiptFromVmExit(polluted, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    // Nested snapshot refusals map by path, not to invalid-input.
    // A proxy at a field position is refused with that field's reason.
    const withProxyVm = { ...mintInput(), vmId: revokedProxy() };
    expect(mintGateReceiptFromVmExit(withProxyVm, isProxy)).toEqual({ ok: false, reason: 'invalid-vm-id' });
    // A getter at a field position is never invoked and maps by path.
    let getterRuns = 0;
    const withGetter: Record<string, unknown> = { ...mintInput() };
    Object.defineProperty(withGetter, 'vmId', {
      get() {
        getterRuns += 1;
        return VM_ID;
      },
      enumerable: true,
      configurable: true,
    });
    expect(mintGateReceiptFromVmExit(withGetter, isProxy)).toEqual({ ok: false, reason: 'invalid-vm-id' });
    expect(getterRuns).toBe(0);
    // A sparse array at the root is refused with a hole: the snapshot's
    // sparse-array refusal, mapped by the null path.
    const sparse: unknown[] = [];
    sparse[2] = mintInput();
    expect(mintGateReceiptFromVmExit(sparse, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    // An enormous real array (not an array-like) is refused by the snapshot's
    // array-length guard (`too-many-items`) before any key or hole is walked.
    expect(mintGateReceiptFromVmExit(new Array(4294967294), isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // An array-like object (a real `length` and index entries, not an array)
    // is not a plain receipt input.
    expect(mintGateReceiptFromVmExit({ length: 1, 0: mintInput() }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // An enormous array-like length is refused without materialising it.
    expect(mintGateReceiptFromVmExit({ length: 4294967295, 0: 1 }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A Proxy at the root never runs a get trap: the trap counter stays 0.
    let getTrapRuns = 0;
    const trappingProxy = new Proxy(mintInput(), {
      get(target, key, receiver) {
        getTrapRuns += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(mintGateReceiptFromVmExit(trappingProxy, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getTrapRuns).toBe(0);
  });

  it('refuses oversized inputs (too many keys, too-deep, enormous strings) with invalid-input and never echoes a value', () => {
    const manyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 10; i += 1) {
      manyKeys[`k${i}`] = i;
    }
    Object.assign(manyKeys, mintInput());
    expect(mintGateReceiptFromVmExit(manyKeys, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    const deep = mintInput({ gateExit: { nested: { deeper: 0 } } });
    expect(mintGateReceiptFromVmExit(deep, isProxy)).toEqual({ ok: false, reason: 'invalid-gate-exit' });
    // A 257-character vmId is refused by the snapshot and mapped by path.
    expect(mintGateReceiptFromVmExit(mintInput({ vmId: 'a'.repeat(257) }), isProxy)).toEqual({
      ok: false,
      reason: 'invalid-vm-id',
    });
  });

  it('refuses a missing or throwing isProxy detector with invalid-input without throwing', () => {
    expect(mintGateReceiptFromVmExit(mintInput(), undefined as unknown as typeof isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(mintGateReceiptFromVmExit(mintInput(), 7 as unknown as typeof isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      mintGateReceiptFromVmExit(mintInput(), () => {
        throw new Error('detector must never be trusted');
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('authorizeAttemptTokenAppend', () => {
  it('allows candidate-note for an attempt-scoped token whose scopes include candidate-note, echoing the bound attemptId and vmId', () => {
    expect(authorizeAttemptTokenAppend(attemptToken(), 'candidate-note', isProxy)).toEqual({
      ok: true,
      allowed: true,
      targetKind: 'candidate-note',
      attemptId: ATTEMPT_ID,
      vmId: VM_ID,
    });
  });

  it('refuses candidate-note with missing-candidate-note-scope when candidate-note is absent from scopes', () => {
    expect(authorizeAttemptTokenAppend(attemptToken({}, ['candidate-note:read']), 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'missing-candidate-note-scope',
    });
    expect(authorizeAttemptTokenAppend(attemptToken({}, []), 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'missing-candidate-note-scope',
    });
  });

  it('refuses attempt-scoped token append for receipt even when scopes claim receipt, wildcard or authorized action kinds', () => {
    for (const scopes of [
      ['receipt'],
      ['candidate-note', 'receipt'],
      ['*'],
      ['forge:post-status'],
      ['release:install'],
      ['push-and-open-pr', 'read', 'push', 'status', 'merge'],
    ]) {
      expect(authorizeAttemptTokenAppend(attemptToken({}, scopes), 'receipt', isProxy)).toEqual({
        ok: false,
        reason: 'attempt-token-cannot-append-receipt',
      });
    }
  });

  it('refuses attempt-scoped token append for usage-row even when scopes claim usage-row', () => {
    for (const scopes of [['usage-row'], ['candidate-note', 'usage-row'], ['*']]) {
      expect(authorizeAttemptTokenAppend(attemptToken({}, scopes), 'usage-row', isProxy)).toEqual({
        ok: false,
        reason: 'attempt-token-cannot-append-usage-row',
      });
    }
  });

  it('refuses attempt-scoped token append for grant even when scopes claim grant or forge permissions', () => {
    for (const scopes of [['grant'], ['candidate-note', 'grant'], ['*'], ['forge:merge-pr'], ['release:swap'], ['merge']]) {
      expect(authorizeAttemptTokenAppend(attemptToken({}, scopes), 'grant', isProxy)).toEqual({
        ok: false,
        reason: 'attempt-token-cannot-append-grant',
      });
    }
  });

  it('refuses unknown targetKind values on token append check with invalid-input', () => {
    for (const targetKind of ['candidate-notes', 'RECEIPT', '', 'note', 7, null, undefined, true, ['candidate-note']]) {
      expect(authorizeAttemptTokenAppend(attemptToken(), targetKind, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('refuses null, undefined, primitives, arrays, sparse holes, array-likes, getters without invoking them, Proxies, oversized inputs and prototype-polluting keys with invalid-input', () => {
    const valid = attemptToken();
    for (const token of [
      null,
      undefined,
      7,
      'x',
      true,
      [],
      [valid],
      { length: 1, 0: 'kind' },
      { kind: 'attempt-scoped' },
      { ...valid, extra: 1 },
      { ...valid, kind: 'session-scoped' },
    ]) {
      expect(authorizeAttemptTokenAppend(token, 'candidate-note', isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted: Record<string, unknown> = { ...valid };
      Object.defineProperty(polluted, key, { value: 1, enumerable: true, configurable: true, writable: true });
      expect(authorizeAttemptTokenAppend(polluted, 'candidate-note', isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    // A sparse scopes array is refused (the snapshot's hole refusal).
    const sparseToken = attemptToken();
    const sparseScopes = ['candidate-note'] as unknown as string[];
    delete sparseScopes[0];
    expect(authorizeAttemptTokenAppend({ ...sparseToken, scopes: sparseScopes }, 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // An enormous scopes array exceeds maxArrayLength without reading entries.
    expect(
      authorizeAttemptTokenAppend(
        attemptToken({}, Array.from({ length: 10000 }, () => 's')),
        'candidate-note',
        isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    // An oversized own-key set (more than maxKeys: 8) is refused.
    const manyKeys: Record<string, unknown> = { ...valid };
    for (let i = 0; i < 10; i += 1) {
      manyKeys[`extra${i}`] = i;
    }
    expect(authorizeAttemptTokenAppend(manyKeys, 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A getter on a token field is never invoked.
    let getterRuns = 0;
    const withGetter: Record<string, unknown> = { ...valid };
    Object.defineProperty(withGetter, 'attemptId', {
      get() {
        getterRuns += 1;
        return ATTEMPT_ID;
      },
      enumerable: true,
      configurable: true,
    });
    expect(authorizeAttemptTokenAppend(withGetter, 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(getterRuns).toBe(0);
    // A revoked Proxy never runs a trap.
    expect(authorizeAttemptTokenAppend(revokedProxy(), 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A Proxy lying as the token is refused before any reflection may run:
    // the trap counter below proves the `get` trap was never invoked.
    let lyingTrapRuns = 0;
    const lyingProxy = new Proxy(valid, {
      get() {
        lyingTrapRuns += 1;
        throw new Error('get trap must never run');
      },
    });
    expect(authorizeAttemptTokenAppend(lyingProxy, 'candidate-note', isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(lyingTrapRuns).toBe(0);
    // Over-limit scopes (17 entries) exceed the snapshot bound.
    expect(
      authorizeAttemptTokenAppend(
        attemptToken({}, Array.from({ length: 17 }, () => 's')),
        'candidate-note',
        isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses non-string, empty, overlong, control-character and secret-shaped scope entries with invalid-input', () => {
    for (const scopes of [
      [7],
      [null],
      [''],
      ['s'.repeat(129)],
      ['a\u0000b'],
      ['candidate\u0000-note'],
      [{}],
      [[]],
      // Secret-shaped scope entries: an API-key or token-shaped string is
      // refused by `containsSecretShape`, never accepted as a scope.
      ['sk-' + 'a'.repeat(32)],
      ['ghp_' + 'a'.repeat(36)],
      ['xoxp-' + 'a'.repeat(20)],
      ['eyJhbGciOiJIUzI1NiJ9.' + 'b'.repeat(30) + '.' + 'c'.repeat(30)],
    ]) {
      expect(authorizeAttemptTokenAppend(attemptToken({}, scopes as readonly string[]), 'candidate-note', isProxy)).toEqual(
        { ok: false, reason: 'invalid-input' },
      );
    }
  });

  it('refuses a missing or throwing isProxy detector with invalid-input without throwing', () => {
    expect(
      authorizeAttemptTokenAppend(attemptToken(), 'candidate-note', undefined as unknown as typeof isProxy),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      authorizeAttemptTokenAppend(attemptToken(), 'candidate-note', () => {
        throw new Error('detector must never be trusted');
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });
});
