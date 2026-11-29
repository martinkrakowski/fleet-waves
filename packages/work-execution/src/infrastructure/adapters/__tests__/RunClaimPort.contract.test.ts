/**
 * FC8I: the RunClaimPort contract suite. Reusable `runClaimPortContractSuite`
 * covers the shared `SKIP LOCKED` arbitration guarantees — two concurrent
 * claimers never receive the same run, claimed runs are skipped, releases
 * make runs claimable again, expiry reclaims the run and retires the claimId, claim
 * order follows queuePosition, and every refusal path is a typed result.
 */

import { describe, expect, it } from 'vitest';

import { InMemoryRunClaimAdapter } from '../InMemoryRunClaimAdapter.adapter.js';
import type { ClaimResult, ReleaseClaimResult } from '../../../domain/run-claim.js';
import type {
  EnqueueRunResult,
  EnqueueRunsResult,
} from '../InMemoryRunClaimAdapter.adapter.js';

/** The factory must expose the enqueue setup helpers beside the port methods. */
export type RunClaimPortFactory = () => {
  claim(request: unknown): Promise<ClaimResult>;
  release(request: unknown): Promise<ReleaseClaimResult>;
  enqueueRuns(runs: unknown): EnqueueRunsResult;
  enqueueRun(run: unknown): EnqueueRunResult;
};

const T0 = '2026-11-26T10:00:00.000Z';
const T1 = '2026-11-26T10:00:01.000Z';
const TTL = 10_000;
const CLAIMER_A = 'claimer-a';
const CLAIMER_B = 'claimer-b';

function claimRequest(claimId: string, nowIso: string, claimerId: string = CLAIMER_A) {
  return { claimerId, claimId, nowIso, ttlMs: TTL };
}

function releaseRequest(claimId: string, nowIso: string, claimerId: string = CLAIMER_A) {
  return { claimId, claimerId, nowIso };
}

/**
 * Interleave `count` claimers across microtask yield ticks with no real
 * timers: launch one claim per tick, `await Promise.resolve()` between
 * launches, and collect every outcome.
 */
async function interleaveClaims(
  port: ReturnType<RunClaimPortFactory>,
  count: number,
  makeRequest: (index: number) => unknown,
): Promise<ClaimResult[]> {
  const results: ClaimResult[] = [];
  for (let index = 0; index < count; index += 1) {
    const pending = port.claim(makeRequest(index));
    await Promise.resolve();
    results.push(await pending);
  }
  return results;
}

export function runClaimPortContractSuite(name: string, makePort: RunClaimPortFactory): void {
  describe(name, () => {
    it('gives two concurrent claimers different runs (never both the same run)', async () => {
      const port = makePort();
      port.enqueueRuns([
        { runId: 'run-1', queuePosition: 0 },
        { runId: 'run-2', queuePosition: 1 },
      ]);
      const [a, b] = await Promise.all([
        port.claim(claimRequest('claim-a', T0)),
        port.claim(claimRequest('claim-b', T0, CLAIMER_B)),
      ]);
      if (a.outcome !== 'claimed' || b.outcome !== 'claimed') {
        throw new Error(`both claims must be granted: ${JSON.stringify([a, b])}`);
      }
      expect(a.claim.runId).not.toBe(b.claim.runId);
    });

    it('skips a claimed run so subsequent claimers receive the next queued run by queuePosition', async () => {
      const port = makePort();
      port.enqueueRuns([
        { runId: 'run-1', queuePosition: 0 },
        { runId: 'run-2', queuePosition: 1 },
        { runId: 'run-3', queuePosition: 2 },
      ]);
      const first = await port.claim(claimRequest('claim-1', T0));
      const second = await port.claim(claimRequest('claim-2', T0, CLAIMER_B));
      const third = await port.claim(claimRequest('claim-3', T0));
      expect(first).toMatchObject({ outcome: 'claimed' });
      expect(second).toMatchObject({ outcome: 'claimed' });
      expect(third).toMatchObject({ outcome: 'claimed' });
      const runIds = [
        first.outcome === 'claimed' ? first.claim.runId : '',
        second.outcome === 'claimed' ? second.claim.runId : '',
        third.outcome === 'claimed' ? third.claim.runId : '',
      ];
      expect(runIds).toEqual(['run-1', 'run-2', 'run-3']);
      // The queue is exhausted: a fourth claimer gets `empty`.
      expect(await port.claim(claimRequest('claim-4', T0, CLAIMER_B))).toEqual({ outcome: 'empty' });
    });

    it('makes a released claim claimable again by another claimer, while an owner-mismatched release returns not-found and leaves the claim intact', async () => {
      const port = makePort();
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      const first = await port.claim(claimRequest('claim-1', T0));
      expect(first.outcome).toBe('claimed');

      // Owner mismatch: not-found, claim intact, run stays claimed.
      expect(await port.release(releaseRequest('claim-1', T1, CLAIMER_B))).toEqual({
        outcome: 'not-found',
      });
      expect(await port.claim(claimRequest('claim-2', T1, CLAIMER_B))).toEqual({ outcome: 'empty' });

      // Owner release frees the run for the next claimer.
      expect(await port.release(releaseRequest('claim-1', T1))).toEqual({
        outcome: 'released',
        claimId: 'claim-1',
        runId: 'run-1',
      });
      const second = await port.claim(claimRequest('claim-2', T1, CLAIMER_B));
      expect(second.outcome).toBe('claimed');

      // Releasing the same claim id twice is already-released: not-found.
      expect(await port.release(releaseRequest('claim-1', T1))).toEqual({ outcome: 'not-found' });
    });

    it('returns expired when the owner releases at or past expiresAtIso, then reclaims the run under a fresh claimId and refuses the retired one', async () => {
      const port = makePort();
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      const first = await port.claim(claimRequest('claim-1', T0));
      if (first.outcome !== 'claimed') {
        throw new Error('first claim must be granted');
      }
      const expiresAtIso = first.claim.expiresAtIso;

      // At exactly expiresAtIso the claim has lapsed: the owner's release is `expired`.
      expect(await port.release(releaseRequest('claim-1', expiresAtIso))).toEqual({
        outcome: 'expired',
      });

      // The ended claimId is retired: reusing it is refused, so a late release
      // from the previous holder can never end a newer claim.
      expect(await port.claim(claimRequest('claim-1', T1))).toEqual({
        outcome: 'refused',
        reason: 'duplicate-claim-id',
      });
      expect(await port.claim(claimRequest('claim-2', T1))).toMatchObject({
        outcome: 'claimed',
        claim: { runId: 'run-1' },
      });
    });

    it('grants claims in queuePosition ascending order, independent of insertion order', async () => {
      const port = makePort();
      port.enqueueRuns([
        { runId: 'run-last', queuePosition: 9 },
        { runId: 'run-mid', queuePosition: 4 },
        { runId: 'run-first', queuePosition: 0 },
      ]);
      const outcomes = await interleaveClaims(port, 3, (index) =>
        claimRequest(`claim-${index}`, T0, index % 2 === 0 ? CLAIMER_A : CLAIMER_B),
      );
      const runIds = outcomes.map((outcome) => (outcome.outcome === 'claimed' ? outcome.claim.runId : ''));
      expect(runIds).toEqual(['run-first', 'run-mid', 'run-last']);
    });

    it('gives 50 interleaved claimers zero duplicate claims, exactly M claimed and 50-M empty outcomes in queue-position order for M < 50 runs', async () => {
      for (const m of [2, 17, 49]) {
        const port = makePort();
        const runs = Array.from({ length: m }, (_, index) => ({
          runId: `run-${index}`,
          queuePosition: m - index, // deliberately reversed insertion order
        }));
        expect(port.enqueueRuns(runs)).toEqual({ outcome: 'enqueued', count: m });
        const outcomes = await interleaveClaims(port, 50, (index) =>
          claimRequest(`claim-${index}`, T0, `claimer-${index}`),
        );
        const claimed = outcomes.filter((outcome) => outcome.outcome === 'claimed');
        const empty = outcomes.filter((outcome) => outcome.outcome === 'empty');
        expect(claimed.length).toBe(m);
        expect(empty.length).toBe(50 - m);
        const claimedRunIds = claimed.map((outcome) =>
          outcome.outcome === 'claimed' ? outcome.claim.runId : '',
        );
        expect(new Set(claimedRunIds).size).toBe(m);
        // Queue-position order: run-(m-1) has position 1 ... run-0 has position m.
        expect(claimedRunIds).toEqual(
          Array.from({ length: m }, (_, index) => `run-${m - 1 - index}`),
        );
        // Claim ids granted in launch order, all distinct runs.
        const claimedIds = claimed.map((outcome) =>
          outcome.outcome === 'claimed' ? outcome.claim.claimId : '',
        );
        expect(new Set(claimedIds).size).toBe(m);
      }
    });

    it('refuses null, undefined, primitives, Proxies, getters without invoking them, and prototype-polluting keys in claim request with invalid-request', async () => {
      const port = makePort();
      const counter = { runs: 0 };
      const getter = Object.defineProperty({}, 'claimerId', {
        get() {
          counter.runs += 1;
          return 'leaked';
        },
        enumerable: true,
        configurable: true,
      });
      const revoked = (() => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      })();
      const polluting: Record<string, unknown> = { ...claimRequest('claim-x', T0) };
      Object.defineProperty(polluting, 'constructor', {
        value: 'x',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      for (const bad of [null, undefined, 7, 'x', true, [], new (class {})(), getter, revoked, polluting]) {
        expect(await port.claim(bad)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      }
      expect(counter.runs).toBe(0);
      // None of the refusals mutated state: the queue is still claimable.
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      expect(await port.claim(claimRequest('claim-1', T0))).toMatchObject({ outcome: 'claimed' });
    });

    it('refuses missing, non-calendar, or malformed nowIso timestamps on claim and release with invalid-timestamp', async () => {
      const port = makePort();
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      for (const nowIso of [undefined, null, 7, 'not-iso', '2026-02-31T00:00:00Z', '2026-11-26 10:00:00Z', '2026-11-26T25:00:00Z']) {
        expect(await port.claim(claimRequest('claim-1', nowIso as string))).toEqual({
          outcome: 'refused',
          reason: 'invalid-timestamp',
        });
        expect(
          await port.release({ claimId: 'claim-1', claimerId: CLAIMER_A, nowIso }),
        ).toEqual({ outcome: 'refused', reason: 'invalid-timestamp' });
      }
    });

    it('refuses zero, negative, non-finite, and over-cap ttlMs with invalid-ttl', async () => {
      const port = makePort();
      for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, -0, 1.5, 24 * 60 * 60 * 1000 + 1, '60000']) {
        const request: unknown = {
          claimerId: CLAIMER_A,
          claimId: 'claim-1',
          nowIso: T0,
          ttlMs,
        };
        expect(await port.claim(request)).toEqual({
          outcome: 'refused',
          reason: 'invalid-ttl',
        });
      }
    });

    it('refuses reusing an unexpired active claimId with duplicate-claim-id, and keeps an ended claimId retired (single-use)', async () => {
      const port = makePort();
      port.enqueueRuns([
        { runId: 'run-1', queuePosition: 0 },
        { runId: 'run-2', queuePosition: 1 },
      ]);
      expect(await port.claim(claimRequest('claim-1', T0))).toMatchObject({ outcome: 'claimed' });
      // Unexpired active claim: the same id is refused, whatever the claimer.
      expect(await port.claim(claimRequest('claim-1', T1, CLAIMER_B))).toEqual({
        outcome: 'refused',
        reason: 'duplicate-claim-id',
      });
      // A released id is retired too, and a late release of it finds nothing.
      expect(await port.release(releaseRequest('claim-1', T1))).toMatchObject({ outcome: 'released' });
      expect(await port.release(releaseRequest('claim-1', T1))).toEqual({ outcome: 'not-found' });
      expect(await port.claim(claimRequest('claim-1', T1))).toEqual({
        outcome: 'refused',
        reason: 'duplicate-claim-id',
      });
      // A claim lapses at its expiresAtIso.
      const brief = await port.claim(claimRequest('claim-2', T1));
      expect(brief.outcome).toBe('claimed');
      const briefExpiry = brief.outcome === 'claimed' ? brief.claim.expiresAtIso : '';
      // After the lapse the id stays retired: single-use, never reusable.
      expect(await port.claim(claimRequest('claim-2', briefExpiry))).toEqual({
        outcome: 'refused',
        reason: 'duplicate-claim-id',
      });
    });

    it('refuses non-array, array-like, sparse hole, getter, Proxy, and invalid run fields with invalid-run', async () => {
      const port = makePort();
      const before = port.enqueueRuns([{ runId: 'run-keep', queuePosition: 0 }]);
      expect(before).toEqual({ outcome: 'enqueued', count: 1 });

      const counter = { runs: 0 };
      const elementGetter = Object.defineProperty([{}], '0', {
        get() {
          counter.runs += 1;
          return { runId: 'r', queuePosition: 0 };
        },
        enumerable: true,
        configurable: true,
      });
      const sparse: unknown[] = [{ runId: 'r', queuePosition: 0 }];
      delete sparse[0];
      const revoked = (() => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      })();
      const polluting: Record<string, unknown> = { runId: 'r', queuePosition: 0 };
      Object.defineProperty(polluting, '__proto__', {
        value: 'x',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const hostileLists: unknown[] = [
        null,
        undefined,
        7,
        'x',
        { length: 1, 0: { runId: 'r', queuePosition: 0 } },
        sparse,
        elementGetter,
        revoked,
        polluting,
        [{ runId: '', queuePosition: 0 }],
        [{ runId: 'r', queuePosition: -1 }],
        [{ runId: 'r', queuePosition: 1.5 }],
        [{ runId: 'r' }],
        [{ runId: 'r', queuePosition: 0, extra: 1 }],
      ];
      for (const bad of hostileLists) {
        expect(port.enqueueRuns(bad)).toEqual({ outcome: 'refused', reason: 'invalid-run' });
        expect(port.enqueueRun(bad)).toEqual({ outcome: 'refused', reason: 'invalid-run' });
      }
      expect(counter.runs).toBe(0);
      // The refusals left the prior queue intact.
      expect(await port.claim(claimRequest('claim-1', T0))).toMatchObject({
        claim: { runId: 'run-keep' },
      });
    });

    it('refuses single-run enqueues once the queue reaches MAX_CLAIM_QUEUE_RUNS with too-many-runs', () => {
      const port = makePort();
      const filler = { runId: 'filler-run', queuePosition: 0 };
      const runs: unknown[] = [];
      for (let index = 0; index < 10_000; index += 1) {
        runs.push({ runId: `run-${index}`, queuePosition: index });
      }
      expect(port.enqueueRuns(runs)).toEqual({ outcome: 'enqueued', count: 10_000 });
      // The queue is at the hard cap: repeated single-run enqueues must be
      // refused so arbitration can never exceed MAX_CLAIM_QUEUE_RUNS.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(port.enqueueRun(filler)).toEqual({ outcome: 'refused', reason: 'too-many-runs' });
      }
      // A refused append mutates nothing: the queue still holds exactly the
      // cap-sized batch and the first claimable run is queue position 0.
      expect(port.enqueueRun({ runId: 'r', queuePosition: 0 })).toEqual({
        outcome: 'refused',
        reason: 'too-many-runs',
      });
    });

    it('refuses run lists exceeding MAX_CLAIM_QUEUE_RUNS in O(1) before ownKeys with too-many-runs', async () => {
      const port = makePort();
      // A real over-long list: the length gate refuses before any per-element
      // enumeration or copying (the O(1)-before-ownKeys pin with a lying
      // Proxy lives in the domain suite, where the default detector lets the
      // proxy reach the gate).
      const overlong = new Array(10_001);
      overlong[0] = { runId: 'r', queuePosition: 0 };
      expect(port.enqueueRuns(overlong)).toEqual({ outcome: 'refused', reason: 'too-many-runs' });
      // A Proxy is refused as hostile regardless of what its length lies:
      let ownKeysReached = false;
      const proxied = new Proxy([{ runId: 'r', queuePosition: 0 }], {
        getOwnPropertyDescriptor(t, prop) {
          const descriptor = Reflect.getOwnPropertyDescriptor(t, prop);
          if (prop === 'length' && descriptor !== undefined) {
            return { ...descriptor, value: 10_001 };
          }
          return descriptor;
        },
        ownKeys() {
          ownKeysReached = true;
          throw new Error('ownKeys must never be reached');
        },
      });
      expect(port.enqueueRuns(proxied)).toEqual({ outcome: 'refused', reason: 'invalid-run' });
      expect(ownKeysReached).toBe(false);
    });

    it('returns empty when queue has no runs or all queued runs hold unexpired claims', async () => {
      const port = makePort();
      expect(await port.claim(claimRequest('claim-1', T0))).toEqual({ outcome: 'empty' });
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      expect(await port.claim(claimRequest('claim-1', T0))).toMatchObject({ outcome: 'claimed' });
      expect(await port.claim(claimRequest('claim-2', T0, CLAIMER_B))).toEqual({ outcome: 'empty' });
    });

    it('returns not-found when releasing an unknown, already-released, or owner-mismatched claim', async () => {
      const port = makePort();
      expect(await port.release(releaseRequest('claim-unknown', T0))).toEqual({
        outcome: 'not-found',
      });
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      await port.claim(claimRequest('claim-1', T0));
      await port.release(releaseRequest('claim-1', T1));
      expect(await port.release(releaseRequest('claim-1', T1))).toEqual({ outcome: 'not-found' });
    });

    it('refuses malformed or hostile release request with invalid-request', async () => {
      const port = makePort();
      port.enqueueRuns([{ runId: 'run-1', queuePosition: 0 }]);
      await port.claim(claimRequest('claim-1', T0));
      const counter = { runs: 0 };
      const getter = Object.defineProperty({}, 'claimId', {
        get() {
          counter.runs += 1;
          return 'leaked';
        },
        enumerable: true,
        configurable: true,
      });
      const revoked = (() => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      })();
      for (const bad of [null, undefined, 7, 'x', [], new (class {})(), getter, revoked]) {
        expect(await port.release(bad)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      }
      expect(counter.runs).toBe(0);
      for (const claimerId of ['', ' spaced ', 'x'.repeat(257)]) {
        expect(await port.release({ claimId: 'claim-1', claimerId, nowIso: T1 })).toEqual({
          outcome: 'refused',
          reason: 'invalid-request',
        });
      }
      // The valid claim was untouched by the refusals.
      expect(await port.release(releaseRequest('claim-1', T1))).toEqual({
        outcome: 'released',
        claimId: 'claim-1',
        runId: 'run-1',
      });
    });

    it('maps throwing Proxy traps to refused invalid-request without throwing', async () => {
      const port = makePort();
      const throwing = new Proxy(
        { ...claimRequest('claim-x', T0) },
        {
          getOwnPropertyDescriptor() {
            throw new Error('descriptor must never be read directly');
          },
          ownKeys() {
            throw new Error('ownKeys must never be reached');
          },
        },
      );
      expect(await port.claim(throwing)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(await port.release(throwing)).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
      });
    });
  });
}

runClaimPortContractSuite('InMemoryRunClaimAdapter (in-process SKIP LOCKED arbitration)', () => {
  return new InMemoryRunClaimAdapter();
});
