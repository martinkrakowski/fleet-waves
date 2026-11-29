/**
 * FC8I hostile-input and behaviour tests for the pure run-claim domain:
 * every reader takes `unknown`, never throws, refuses every hostile shape
 * with a typed reason (no getter or Proxy `get` trap ever runs), and
 * `selectNextClaimableRun` implements the deterministic `SKIP LOCKED`
 * ordering and expiry semantics.
 */

import { types } from 'node:util';
import { containsSecretShape } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import {
  MAX_CLAIM_QUEUE_RUNS,
  MAX_CLAIM_TTL_MS,
  readQueuedRun as readQueuedRunWith,
  readQueuedRuns as readQueuedRunsWith,
  readReleaseClaimRequest as readReleaseClaimRequestWith,
  readRunClaimRequest as readRunClaimRequestWith,
  selectNextClaimableRun,
  type ActiveRunClaim,
  type QueuedRunCandidate,
} from '../run-claim.js';

// The domain readers require the trusted detector as an explicit argument;
// the tests default it to the runtime's own Proxy detector.
type Detector = (value: unknown) => boolean;
const readRunClaimRequest = (request: unknown, isProxy: Detector = types.isProxy) =>
  readRunClaimRequestWith(request, isProxy);
const readReleaseClaimRequest = (request: unknown, isProxy: Detector = types.isProxy) =>
  readReleaseClaimRequestWith(request, isProxy);
const readQueuedRun = (run: unknown, isProxy: Detector = types.isProxy) => readQueuedRunWith(run, isProxy);
const readQueuedRuns = (runs: unknown, isProxy: Detector = types.isProxy) => readQueuedRunsWith(runs, isProxy);

/** A revoked Proxy throws on every trap, including [[GetPrototypeOf]]. */
function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/** A Proxy whose `ownKeys` trap throws (and records that it was reached). */
function throwingOwnKeysProxy(target: object, length?: number): unknown {
  return new Proxy(target, {
    getOwnPropertyDescriptor(t, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(t, prop);
      if (prop === 'length' && descriptor !== undefined && length !== undefined) {
        return { ...descriptor, value: length };
      }
      return descriptor;
    },
    ownKeys() {
      throw new Error('ownKeys must never be reached');
    },
  });
}

const NOW = '2026-11-26T10:00:00.000Z';
const VALID_REQUEST = {
  claimerId: 'claimer-a',
  claimId: 'claim-1',
  nowIso: NOW,
  ttlMs: 60_000,
};
const VALID_RUN: QueuedRunCandidate = { runId: 'run-1', queuePosition: 3 };

/** A copy of the record without the one key, for missing-key refusals. */
function withoutKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  delete copy[key];
  return copy;
}

function claim(id: string, runId: string, expiresAtMs: number): ActiveRunClaim {
  return { claimId: id, runId, expiresAtMs };
}

describe('readRunClaimRequest', () => {
  it('accepts a valid plain claim request', () => {
    expect(readRunClaimRequest(VALID_REQUEST)).toEqual({ ok: true, request: VALID_REQUEST });
  });

  it('refuses null, undefined, primitives, non-plain objects, Proxies, and array roots with invalid-request', () => {
    for (const bad of [
      null,
      undefined,
      7,
      'x',
      true,
      [],
      [VALID_REQUEST],
      new (class {})(),
      Object.create({ kept: 1 }),
      revokedProxy(),
      throwingOwnKeysProxy({ ...VALID_REQUEST }),
    ]) {
      expect(readRunClaimRequest(bad)).toEqual({ ok: false, reason: 'invalid-request' });
    }
  });

  it('refuses a getter on any request key without invoking it', () => {
    const counter = { runs: 0 };
    const hostile = Object.defineProperty({ ...VALID_REQUEST }, 'claimerId', {
      get() {
        counter.runs += 1;
        return 'leaked';
      },
      enumerable: true,
      configurable: true,
    });
    expect(readRunClaimRequest(hostile)).toEqual({ ok: false, reason: 'invalid-request' });
    expect(counter.runs).toBe(0);
  });

  it('refuses prototype-polluting keys with invalid-request', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluting: Record<string, unknown> = { ...VALID_REQUEST };
      Object.defineProperty(polluting, key, {
        value: 'x',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(readRunClaimRequest(polluting)).toEqual({ ok: false, reason: 'invalid-request' });
    }
    expect(readRunClaimRequest({ ...VALID_REQUEST, __proto__: { ttlMs: 1 } })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
  });

  it('refuses extra and missing keys, naming nowIso and ttlMs field-specifically', () => {
    expect(readRunClaimRequest({ ...VALID_REQUEST, extra: 1 })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(readRunClaimRequest(withoutKey(VALID_REQUEST, 'nowIso'))).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });
    expect(readRunClaimRequest(withoutKey(VALID_REQUEST, 'ttlMs'))).toEqual({
      ok: false,
      reason: 'invalid-ttl',
    });
    expect(readRunClaimRequest(withoutKey(VALID_REQUEST, 'claimerId'))).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(readRunClaimRequest(withoutKey(VALID_REQUEST, 'claimId'))).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
  });

  it('refuses malformed nowIso (non-string, non-ISO, impossible calendar date) with invalid-timestamp', () => {
    for (const now of [undefined, null, 7, 'not-iso', '2026-02-31T00:00:00Z', '2026-11-26 10:00:00Z', '2026-11-26T25:00:00Z']) {
      expect(readRunClaimRequest({ ...VALID_REQUEST, nowIso: now })).toEqual({
        ok: false,
        reason: 'invalid-timestamp',
      });
    }
  });

  it('refuses zero, negative, non-finite, -0, non-integer and over-cap ttlMs with invalid-ttl', () => {
    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 1.5, '60000', null, MAX_CLAIM_TTL_MS + 1]) {
      expect(readRunClaimRequest({ ...VALID_REQUEST, ttlMs: ttl })).toEqual({
        ok: false,
        reason: 'invalid-ttl',
      });
    }
  });

  it('refuses empty, untrimmed, oversized and secret-shaped ids with invalid-request', () => {
    // Assembled at runtime so no credential-shaped literal appears in source;
    // each piece alone is inert, the joined value matches containsSecretShape.
    const githubTokenShaped = ['ghp_', 'secretshapevalu', 'e123456'].join('');
    const openaiKeyShaped = ['sk-live-', 'abcdefgh01234', '567890'].join('');
    expect(containsSecretShape(githubTokenShaped)).toBe(true);
    expect(containsSecretShape(openaiKeyShaped)).toBe(true);
    for (const claimerId of ['', ' spaced ', 'x'.repeat(257), githubTokenShaped]) {
      expect(readRunClaimRequest({ ...VALID_REQUEST, claimerId })).toEqual({
        ok: false,
        reason: 'invalid-request',
      });
    }
    for (const claimId of ['', ' spaced ', 'x'.repeat(257), openaiKeyShaped]) {
      expect(readRunClaimRequest({ ...VALID_REQUEST, claimId })).toEqual({
        ok: false,
        reason: 'invalid-request',
      });
    }
  });

  it('refuses a Proxy detected by the injected isProxy detector without touching reflection', () => {
    let detectorRuns = 0;
    const hostile = new Proxy({ ...VALID_REQUEST }, {});
    const read = readRunClaimRequest(hostile, (value) => {
      detectorRuns += 1;
      return value === hostile;
    });
    expect(read).toEqual({ ok: false, reason: 'invalid-request' });
    // The injected detector is the first read of the hostile value (it runs
    // on the hostile value itself, before any reflection consults it).
    expect(detectorRuns).toBeGreaterThanOrEqual(1);
  });
});

describe('readReleaseClaimRequest', () => {
  it('accepts a valid plain release request', () => {
    expect(readReleaseClaimRequest({ claimId: 'claim-1', claimerId: 'claimer-a', nowIso: NOW })).toEqual({
      ok: true,
      request: { claimId: 'claim-1', claimerId: 'claimer-a', nowIso: NOW },
    });
  });

  it('refuses null, primitives, arrays, Proxies, getters (never invoked) and polluting keys with invalid-request', () => {
    const counter = { runs: 0 };
    const getter = Object.defineProperty({ claimId: 'c', claimerId: 'k', nowIso: NOW }, 'claimId', {
      get() {
        counter.runs += 1;
        return 'leaked';
      },
      enumerable: true,
      configurable: true,
    });
    for (const bad of [null, undefined, 7, 'x', [], new (class {})(), revokedProxy(), getter]) {
      expect(readReleaseClaimRequest(bad)).toEqual({ ok: false, reason: 'invalid-request' });
    }
    expect(counter.runs).toBe(0);
    const polluting: Record<string, unknown> = { claimId: 'c', claimerId: 'k', nowIso: NOW };
    Object.defineProperty(polluting, 'prototype', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(readReleaseClaimRequest(polluting)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses extra, missing and invalid keys field-specifically', () => {
    expect(readReleaseClaimRequest({ claimId: 'c', claimerId: 'k', nowIso: NOW, ttlMs: 1 })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(
      readReleaseClaimRequest({ claimerId: 'k', nowIso: NOW }),
    ).toEqual({ ok: false, reason: 'invalid-request' });
    expect(readReleaseClaimRequest({ claimId: 'c', claimerId: 'k', nowIso: 'nope' })).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });
  });
});

describe('readQueuedRuns', () => {
  it('accepts a valid dense list of run records', () => {
    expect(readQueuedRuns([VALID_RUN, { runId: 'run-2', queuePosition: 0 }])).toEqual({
      ok: true,
      runs: [VALID_RUN, { runId: 'run-2', queuePosition: 0 }],
    });
    expect(readQueuedRuns([])).toEqual({ ok: true, runs: [] });
  });

  it('refuses null, non-arrays, array-likes, sparse holes, getters, Proxies, and invalid run fields with invalid-run', () => {
    for (const bad of [
      null,
      undefined,
      7,
      'x',
      { length: 1, 0: VALID_RUN },
      new (class {})(),
      revokedProxy(),
    ]) {
      expect(readQueuedRuns(bad)).toEqual({ ok: false, reason: 'invalid-run' });
    }
    const sparse: unknown[] = [VALID_RUN];
    delete sparse[0];
    expect(readQueuedRuns(sparse)).toEqual({ ok: false, reason: 'invalid-run' });
    const counter = { runs: 0 };
    const elementGetter = Object.defineProperty([], '0', {
      get() {
        counter.runs += 1;
        return VALID_RUN;
      },
      enumerable: true,
      configurable: true,
    });
    expect(readQueuedRuns(elementGetter)).toEqual({ ok: false, reason: 'invalid-run' });
    expect(counter.runs).toBe(0);
    expect(readQueuedRuns(throwingOwnKeysProxy([VALID_RUN]))).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
    expect(readQueuedRuns([{ runId: '', queuePosition: 0 }])).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
    expect(readQueuedRuns([{ runId: 'r', queuePosition: -1 }])).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
    expect(readQueuedRuns([{ runId: 'r', queuePosition: 1.5 }])).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
    expect(readQueuedRuns([{ runId: 'r' }])).toEqual({ ok: false, reason: 'invalid-run' });
    expect(readQueuedRuns([{ runId: 'r', queuePosition: 0, extra: 1 }])).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
  });

  it('refuses lengths over MAX_CLAIM_QUEUE_RUNS or >= 2**32-1 in O(1) before ownKeys with too-many-runs', () => {
    // Real sparse arrays carry the length without any element to traverse.
    expect(readQueuedRuns(new Array(MAX_CLAIM_QUEUE_RUNS + 1))).toEqual({
      ok: false,
      reason: 'too-many-runs',
    });
    expect(readQueuedRuns(new Array(2 ** 32 - 1))).toEqual({ ok: false, reason: 'too-many-runs' });
  });

  it('refuses a Proxy list as invalid-run without reaching ownKeys', () => {
    let ownKeysReached = false;
    const proxied = new Proxy([VALID_RUN], {
      ownKeys() {
        ownKeysReached = true;
        throw new Error('ownKeys must never be reached');
      },
    });
    expect(readQueuedRuns(proxied)).toEqual({ ok: false, reason: 'invalid-run' });
    expect(ownKeysReached).toBe(false);
  });
});

describe('readQueuedRun', () => {
  it('accepts a valid run record and refuses hostile ones with invalid-run', () => {
    expect(readQueuedRun(VALID_RUN)).toEqual({ ok: true, run: VALID_RUN });
    const counter = { runs: 0 };
    const hostileRun: Record<string, unknown> = { runId: 'r', queuePosition: 0 };
    Object.defineProperty(hostileRun, 'runId', {
      get() {
        counter.runs += 1;
        return 'leaked';
      },
      enumerable: true,
      configurable: true,
    });
    expect(readQueuedRun(hostileRun)).toEqual({
      ok: false,
      reason: 'invalid-run',
    });
    expect(counter.runs).toBe(0);
    expect(readQueuedRun(revokedProxy())).toEqual({ ok: false, reason: 'invalid-run' });
  });
});

describe('selectNextClaimableRun', () => {
  it('orders by queuePosition ascending, then runId in code-unit order, and never mutates its inputs', () => {
    const runs: QueuedRunCandidate[] = [
      { runId: 'b', queuePosition: 1 },
      { runId: 'a', queuePosition: 2 },
      { runId: 'a', queuePosition: 1 },
      { runId: 'c', queuePosition: 0 },
    ];
    const snapshot = [...runs];
    expect(selectNextClaimableRun(runs, [], 1000)).toEqual({ runId: 'c', queuePosition: 0 });
    expect(runs).toEqual(snapshot);
  });

  it('skips runs holding unexpired claims (expiresAtMs > nowMs) and picks the next claimable one', () => {
    const runs: QueuedRunCandidate[] = [
      { runId: 'r1', queuePosition: 0 },
      { runId: 'r2', queuePosition: 1 },
      { runId: 'r3', queuePosition: 2 },
    ];
    expect(selectNextClaimableRun(runs, [claim('c1', 'r1', 1000)], 999)).toEqual({
      runId: 'r2',
      queuePosition: 1,
    });
    expect(
      selectNextClaimableRun(runs, [claim('c1', 'r1', 1000), claim('c2', 'r2', 1000)], 999),
    ).toEqual({ runId: 'r3', queuePosition: 2 });
  });

  it('treats expiresAtMs <= nowMs as expired and claimable again', () => {
    const runs: QueuedRunCandidate[] = [{ runId: 'r1', queuePosition: 0 }];
    expect(selectNextClaimableRun(runs, [claim('c1', 'r1', 1000)], 1000)).toEqual({
      runId: 'r1',
      queuePosition: 0,
    });
    expect(selectNextClaimableRun(runs, [claim('c1', 'r1', 1001)], 1000)).toEqual(null);
  });

  it('returns null on an empty queue or when every run holds an unexpired claim', () => {
    expect(selectNextClaimableRun([], [], 0)).toBe(null);
    const runs: QueuedRunCandidate[] = [
      { runId: 'r1', queuePosition: 0 },
      { runId: 'r2', queuePosition: 1 },
    ];
    expect(
      selectNextClaimableRun(runs, [claim('c1', 'r1', 500), claim('c2', 'r2', 500)], 499),
    ).toBe(null);
  });
});
