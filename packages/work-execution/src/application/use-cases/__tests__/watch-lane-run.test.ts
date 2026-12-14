/**
 * AW4 use-case tests for WatchLaneRunUseCase: every refusal row of the brief,
 * the bounded per-run call budget, and the fail-closed interpretation of every
 * LaneStreamTailPort answer. Fixtures are canned ports; no network, no
 * filesystem, no real clock — ids and results are runtime-built inputs.
 */

import { types } from 'node:util';

import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import { WATCH_BUFFER_LIMITS } from '../../../domain/watch-stream.js';
import type {
  LaneStreamTailPort,
  LaneStreamTailRequest,
  LaneStreamTailResult,
} from '../../ports/out/LaneStreamTailPort.out-port.js';
import {
  DEFAULT_WATCH_MAX_CALLS_PER_WINDOW,
  DEFAULT_WATCH_WINDOW_MS,
  MAX_WATCH_BUDGET_RUNS,
  WatchLaneRunUseCase,
  type WatchLaneRunDependencies,
} from '../WatchLaneRunUseCase.use-case.js';

const IS_PROXY = types.isProxy;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A valid lane run id: `run-` + `[0-7]` + 25 Crockford base-32 characters. */
function runIdOf(index: number): string {
  let suffix = '';
  let value = index;
  for (let step = 0; step < 25; step += 1) {
    suffix = ALPHABET[value % 32]! + suffix;
    value = Math.floor(value / 32);
  }
  return `run-0${suffix}`;
}

const RUN_A = runIdOf(0);

/** An in-memory tail fixture recording every request for assertions. */
class StreamTailFixture implements LaneStreamTailPort {
  readonly calls: unknown[] = [];
  result: unknown = { outcome: 'ok', lines: [], nextCursor: 0, eof: true };
  throwOnCall = false;

  async tailLaneStream(request: LaneStreamTailRequest): Promise<LaneStreamTailResult> {
    this.calls.push(request);
    if (this.throwOnCall) {
      throw new Error('tail transport exploded');
    }
    return this.result as LaneStreamTailResult;
  }
}

/** A secret-shaped fixture string the canonical registry actually matches. */
const SECRET_CANDIDATES: readonly string[] = [
  `sk-or-v1-${'a'.repeat(64)}`,
  `sk-${'a'.repeat(51)}`,
  `ghp_${'A'.repeat(36)}`,
  `AKIA${'A'.repeat(16)}`,
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
];

function fixtureSecret(): string {
  const match = SECRET_CANDIDATES.find((candidate) =>
    LANE_DIFF_SECRET_PATTERNS.some((entry) => entry.regex.test(candidate)),
  );
  if (match === undefined) {
    throw new Error('test fixture: no candidate matched a registry pattern');
  }
  return match;
}

/** `useCase(...)` shorthand bound to a fixture with default knobs. */
function useCaseWith(overrides: Partial<WatchLaneRunDependencies> & { streamTail: LaneStreamTailPort }): WatchLaneRunUseCase {
  return new WatchLaneRunUseCase({
    isProxy: IS_PROXY,
    ...overrides,
  });
}

describe('WatchLaneRunUseCase', () => {
  describe('ok results', () => {
    it('tails redacted lines with nextCursor, eof, and redactedCount', async () => {
      const secret = fixtureSecret();
      const tail = new StreamTailFixture();
      tail.result = {
        outcome: 'ok',
        lines: [`before ${secret} after`, 'plain line'],
        nextCursor: 42,
        eof: true,
      };
      const useCase = useCaseWith({ streamTail: tail });

      const result = await useCase.watchLaneRun({ runId: RUN_A, cursor: 0 });

      expect(result.outcome).toBe('ok');
      if (result.outcome !== 'ok') {
        return;
      }
      expect(result.exitCode).toBe(0);
      expect(result.nextCursor).toBe(42);
      expect(result.eof).toBe(true);
      expect(result.lines[1]).toBe('plain line');
      expect(result.lines[0]).not.toContain(secret);
      expect(result.lines[0]).toMatch(/^\S*.*\[REDACTED:[A-Za-z0-9-]+\].*$/);
      expect(result.redactedCount).toBe(1);
      expect(tail.calls).toEqual([{ runId: RUN_A, cursor: 0 }]);
    });

    it('counts pre-redacted marker lines into redactedCount', async () => {
      const markerName = LANE_DIFF_SECRET_PATTERNS[0]!.name;
      const tail = new StreamTailFixture();
      tail.result = {
        outcome: 'ok',
        lines: [`[REDACTED:${markerName}] already redacted`, 'plain line'],
        nextCursor: 8,
        eof: false,
      };
      const useCase = useCaseWith({ streamTail: tail });

      const result = await useCase.watchLaneRun({ runId: RUN_A });

      expect(result.outcome).toBe('ok');
      if (result.outcome === 'ok') {
        expect(result.redactedCount).toBe(1);
        expect(result.eof).toBe(false);
      }
    });
  });

  describe('typed tail answers', () => {
    it('maps not-found, cursor-expired, and unavailable tail results without treating unknown as success', async () => {
      const tail = new StreamTailFixture();
      const useCase = useCaseWith({ streamTail: tail });

      tail.result = { outcome: 'not-found' };
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'not-found',
        exitCode: 1,
      });

      tail.result = { outcome: 'cursor-expired', earliestCursor: 7 };
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'cursor-expired',
        exitCode: 1,
        earliestCursor: 7,
      });

      tail.result = { outcome: 'unavailable', reason: 'timeout' };
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'timeout',
      });

      tail.result = { outcome: 'mystery', lines: [] };
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'unreadable',
      });

      tail.throwOnCall = true;
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'transport-error',
      });
      tail.throwOnCall = false;

      tail.result = Promise.reject(new Error('no'));
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'transport-error',
      });
    });
  });

  describe('call budget', () => {
    it('enforces call budget and returns budget-exhausted without invoking streamTail', async () => {
      const tail = new StreamTailFixture();
      let now = 0;
      const useCase = useCaseWith({
        streamTail: tail,
        maxCallsPerWindow: 2,
        windowMs: 1000,
        nowMs: () => now,
      });

      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toMatchObject({ outcome: 'ok' });
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toMatchObject({ outcome: 'ok' });
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
        outcome: 'budget-exhausted',
        exitCode: 1,
      });
      expect(tail.calls).toHaveLength(2);

      // A new window admits the run again.
      now = 1000;
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toMatchObject({ outcome: 'ok' });
      expect(tail.calls).toHaveLength(3);
    });

    it('never calls streamTail on a broken or invalid budget configuration', async () => {
      const cases: WatchLaneRunDependencies[] = [
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, maxCallsPerWindow: 0 },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, maxCallsPerWindow: -1 },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, maxCallsPerWindow: 1.5 },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, windowMs: 0 },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, windowMs: -5 },
        {
          streamTail: new StreamTailFixture(),
          isProxy: IS_PROXY,
          nowMs: () => {
            throw new Error('clock exploded');
          },
        },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, nowMs: () => Number.NaN },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, nowMs: () => Number.POSITIVE_INFINITY },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, nowMs: () => -1 },
        { streamTail: new StreamTailFixture(), isProxy: IS_PROXY, nowMs: () => -0 },
      ];

      for (const deps of cases) {
        const useCase = new WatchLaneRunUseCase(deps);
        await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
          outcome: 'budget-exhausted',
          exitCode: 1,
        });
        const tail = deps.streamTail as StreamTailFixture;
        expect(tail.calls).toHaveLength(0);
      }
    });

    it('evicts the oldest tracked run beyond the budget map bound', async () => {
      const tail = new StreamTailFixture();
      const useCase = useCaseWith({
        streamTail: tail,
        maxCallsPerWindow: 1,
        windowMs: DEFAULT_WATCH_WINDOW_MS,
        nowMs: () => 0,
      });

      // Fill the bounded map: RUN_A plus MAX_WATCH_BUDGET_RUNS more runs, so
      // RUN_A is the oldest entry and is evicted on the last insertion.
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toMatchObject({ outcome: 'ok' });
      for (let index = 1; index <= MAX_WATCH_BUDGET_RUNS; index += 1) {
        await expect(useCase.watchLaneRun({ runId: runIdOf(index) })).resolves.toMatchObject({
          outcome: 'ok',
        });
      }

      // RUN_A was evicted, so it is served again as a fresh entry.
      await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toMatchObject({ outcome: 'ok' });
      expect(tail.calls).toHaveLength(MAX_WATCH_BUDGET_RUNS + 2);
    });
  });

  describe('request refusals', () => {
    it('refuses null, undefined, wrong primitives, Proxies, throwing getters, prototype-polluting keys, extra path or host fields, and invalid detectors', async () => {
      const tail = new StreamTailFixture();
      const useCase = useCaseWith({ streamTail: tail });

      const hostileRequests: readonly unknown[] = [
        null,
        undefined,
        123,
        'watch me',
        true,
        [],
        new Proxy({}, {}),
        new Proxy({ runId: RUN_A }, {}),
        {
          get runId() {
            throw new Error('getter exploded');
          },
        },
        JSON.parse(`{"runId":"${RUN_A}","__proto__":{"polluted":1}}`),
        { runId: RUN_A, path: '/etc/passwd' },
        { runId: RUN_A, host: 'evil.example' },
        { runId: RUN_A, rootDir: '/var/tmp' },
        { runId: RUN_A, cursor: 0, runIdd: RUN_A },
      ];
      for (const request of hostileRequests) {
        await expect(useCase.watchLaneRun(request)).resolves.toEqual({
          outcome: 'refused',
          exitCode: 1,
          reasonCode: 'invalid-request',
        });
        expect(JSON.stringify(await useCase.watchLaneRun(request))).not.toMatch(
          /\/etc\/passwd|evil\.example|\/var\/tmp/,
        );
      }
      expect(tail.calls).toHaveLength(0);

      // Value refusals sit on their own field.
      const runIdRefusals: readonly unknown[] = [
        { runId: '' },
        { runId: 42 },
        { runId: 'nope' },
        { runId: `run-${'X'.repeat(26)}` },
        { runId: `x${'a'.repeat(300)}` },
        { runId: RUN_A, cursor: -1 },
        { runId: RUN_A, cursor: -0 },
        { runId: RUN_A, cursor: 1.5 },
        { runId: RUN_A, cursor: '0' },
        { runId: RUN_A, cursor: Number.MAX_SAFE_INTEGER + 1 },
      ];
      for (const request of runIdRefusals.slice(0, 5)) {
        await expect(useCase.watchLaneRun(request)).resolves.toEqual({
          outcome: 'refused',
          exitCode: 1,
          reasonCode: 'invalid-run-id',
        });
      }
      for (const request of runIdRefusals.slice(5)) {
        await expect(useCase.watchLaneRun(request)).resolves.toEqual({
          outcome: 'refused',
          exitCode: 1,
          reasonCode: 'invalid-cursor',
        });
      }

      // A missing or non-function detector refuses before any inspection.
      const detectorCases: WatchLaneRunUseCase[] = [
        new WatchLaneRunUseCase({
          streamTail: tail,
          isProxy: undefined as unknown as () => boolean,
        }),
        new WatchLaneRunUseCase({
          streamTail: tail,
          isProxy: null as unknown as () => boolean,
        }),
        new WatchLaneRunUseCase({
          streamTail: tail,
          isProxy: 42 as unknown as () => boolean,
        }),
      ];
      for (const withBrokenDetector of detectorCases) {
        await expect(withBrokenDetector.watchLaneRun({ runId: RUN_A })).resolves.toEqual({
          outcome: 'refused',
          exitCode: 1,
          reasonCode: 'invalid-detector',
        });
      }
      expect(tail.calls).toHaveLength(0);
    });

    it('throws Not implemented when constructed without dependencies', async () => {
      const useCase = new WatchLaneRunUseCase();
      await expect(useCase.watchLaneRun({ runId: RUN_A })).rejects.toThrow(
        'Not implemented: WatchLaneRunUseCase',
      );
      await expect(useCase.execute({ runId: RUN_A })).rejects.toThrow(
        'Not implemented: WatchLaneRunUseCase',
      );
    });
  });

  describe('hostile tail results', () => {
    it('refuses hostile or oversized streamTail results including Proxies, sparse arrays, lying length, and invalid cursors as unavailable unreadable', async () => {
      const tail = new StreamTailFixture();
      const useCase = useCaseWith({ streamTail: tail });
      const unreadable = {
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'unreadable',
      };

      const sparse: string[] = ['first'];
      sparse[3] = 'fourth';

      const oversized = Array.from(
        { length: WATCH_BUFFER_LIMITS.maxLines + 1 },
        () => 'x',
      );

      const oversizedLine = 'y'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 1);

      const hostileResults: readonly unknown[] = [
        new Proxy({ outcome: 'ok', lines: [], nextCursor: 0, eof: true }, {}),
        {
          outcome: 'ok',
          lines: [],
          nextCursor: 0,
          get eof() {
            throw new Error('eof getter exploded');
          },
        },
        { outcome: 'ok', lines: sparse, nextCursor: 0, eof: true },
        { outcome: 'ok', lines: { length: 2, 0: 'a', 1: 'b' }, nextCursor: 0, eof: true },
        { outcome: 'ok', lines: oversized, nextCursor: 0, eof: true },
        { outcome: 'ok', lines: [oversizedLine], nextCursor: 0, eof: true },
        { outcome: 'ok', lines: ['ok', 5], nextCursor: 0, eof: true },
        { outcome: 'ok', lines: [], nextCursor: -1, eof: true },
        { outcome: 'ok', lines: [], nextCursor: Number.MAX_SAFE_INTEGER + 1, eof: true },
        { outcome: 'ok', lines: [], nextCursor: 0, eof: 1 },
        { outcome: 'ok', lines: [], nextCursor: 0, eof: true, extra: 'key' },
        { outcome: 'cursor-expired', earliestCursor: -1 },
        { outcome: 'cursor-expired', earliestCursor: 1.5 },
        { outcome: 'unavailable', reason: 'mystery' },
        { outcome: 'unavailable', reason: 7 },
        { outcome: 'not-found', extra: 'key' },
      ];
      for (const result of hostileResults) {
        tail.result = result;
        await expect(useCase.watchLaneRun({ runId: RUN_A })).resolves.toEqual(unreadable);
      }
      expect(tail.calls.length).toBe(hostileResults.length);
    });
  });

  describe('defaults', () => {
    it('exposes the documented budget defaults', () => {
      expect(DEFAULT_WATCH_MAX_CALLS_PER_WINDOW).toBe(120);
      expect(DEFAULT_WATCH_WINDOW_MS).toBe(60_000);
      expect(MAX_WATCH_BUDGET_RUNS).toBe(256);
    });
  });
});
