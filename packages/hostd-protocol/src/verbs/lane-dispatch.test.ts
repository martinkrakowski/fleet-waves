import { describe, expect, it, vi } from 'vitest';

import {
  LANE_DISPATCH_OUTCOMES,
  VERB_NAMES,
  decodeLaneDispatchArgs,
  decodeLaneDispatchResult,
  lookupVerb,
} from '../index.js';

const args = (): Record<string, unknown> => ({
  repository: 'org/repo',
  worktree: '/srv/wt/a',
  briefRef: '.lane/brief.md',
  attemptId: 'attempt-1',
  jobId: 'job-1',
  leaseId: 'lease-1',
  epoch: 3,
  seat: { model: 'provider/model-1', agent: 'lane', variant: 'low' },
  timeoutSeconds: 2700,
  baseCommit: 'a'.repeat(40),
});
const started = () => ({ outcome: 'started', sessionId: 'ses_1', reason: null });

type R = { ok: boolean; code?: string };
function refused(r: R, code: string): void {
  expect(r.ok).toBe(false);
  expect(r.code).toBe(code);
}

describe('lane.dispatch codec', () => {
  it('is registered as a write verb and round-trips a valid request and result', () => {
    expect(VERB_NAMES).toContain('lane.dispatch');
    const definition = lookupVerb('lane.dispatch');
    expect(definition?.verbClass).toBe('write');
    const decoded = decodeLaneDispatchArgs(args());
    expect(decoded).toEqual({ ok: true, value: args() });
    expect(definition?.decodeArgs(args()).ok).toBe(true);
    expect(decodeLaneDispatchResult(started())).toEqual({ ok: true, value: started() });
    expect(definition?.decodeResult(started()).ok).toBe(true);
    const minimal = { ...args(), seat: { model: 'm' }, baseCommit: 'b'.repeat(64) };
    expect(decodeLaneDispatchArgs(minimal)).toEqual({ ok: true, value: minimal });
    for (const outcome of LANE_DISPATCH_OUTCOMES.filter((o) => o !== 'started')) {
      expect(decodeLaneDispatchResult({ outcome, sessionId: null, reason: 'why' }).ok).toBe(true);
    }
  });

  it('refuses null, undefined, non-objects, proxies, and throwing getters', () => {
    for (const input of [null, undefined, 5, 'x', true, [], [args()]]) {
      refused(decodeLaneDispatchArgs(input), 'not-an-object');
      refused(decodeLaneDispatchResult(input), 'not-an-object');
    }
    refused(decodeLaneDispatchArgs({ length: 1, 0: 'x' }), 'not-an-object');
    const trap = vi.fn();
    refused(decodeLaneDispatchArgs(new Proxy(args(), { get: trap, ownKeys: trap })), 'not-an-object');
    expect(trap).not.toHaveBeenCalled();
    const getter = { ...args() };
    Object.defineProperty(getter, 'epoch', {
      enumerable: true,
      get() {
        throw new Error('getter invoked');
      },
    });
    expect(decodeLaneDispatchArgs(getter).ok).toBe(false);
    const nested = { ...args(), seat: new Proxy({ model: 'm' }, { get: trap, ownKeys: trap }) };
    expect(decodeLaneDispatchArgs(nested).ok).toBe(false);
    expect(trap).not.toHaveBeenCalled();
  });

  it('refuses argv, env, runnerId, tenantId, and prototype-polluting keys', () => {
    for (const key of ['argv', 'env', 'shell', 'runnerId', 'tenantId']) {
      refused(decodeLaneDispatchArgs({ ...args(), [key]: 'x' }), 'unknown-key');
      refused(decodeLaneDispatchArgs({ ...args(), seat: { model: 'm', [key]: 'x' } }), 'unknown-key');
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const root = JSON.parse(`{"${key}":{}}`) as Record<string, unknown>;
      expect(decodeLaneDispatchArgs({ ...args(), ...root }).ok).toBe(false);
      const polluted = JSON.parse(JSON.stringify({ ...args() }).replace(/}$/, `,"${key}":1}`)) as unknown;
      expect(decodeLaneDispatchArgs(polluted).ok).toBe(false);
      const seat = JSON.parse(`{"model":"m","${key}":1}`) as unknown;
      expect(decodeLaneDispatchArgs({ ...args(), seat }).ok).toBe(false);
    }
    refused(decodeLaneDispatchResult({ ...started(), runnerId: 'r' }), 'unknown-key');
  });

  it('refuses invalid primitive types, epoch zero, and out-of-range timeoutSeconds', () => {
    const bad: Record<string, unknown>[] = [
      { epoch: 0 },
      { epoch: -1 },
      { epoch: 1.5 },
      { epoch: '3' },
      { epoch: Number.MAX_SAFE_INTEGER + 1 },
      { timeoutSeconds: 0 },
      { timeoutSeconds: 86_401 },
      { timeoutSeconds: 1.5 },
      { timeoutSeconds: '60' },
      { attemptId: 5 },
      { attemptId: '-bad' },
      { jobId: '' },
      { leaseId: 'a b' },
      { baseCommit: 'A'.repeat(40) },
      { baseCommit: 'a'.repeat(41) },
      { baseCommit: 'a'.repeat(39) },
      { seat: null },
      { seat: [] },
      { seat: 'm' },
      { seat: {} },
      { seat: { model: '' } },
      { seat: { model: 'm', agent: '' } },
      { seat: { model: 'm', variant: 5 } },
      { seat: { model: 'x'.repeat(129) } },
    ];
    for (const over of bad) refused(decodeLaneDispatchArgs({ ...args(), ...over }), 'invalid-field');
    for (const key of Object.keys(args())) {
      const missing = args();
      delete missing[key];
      expect(decodeLaneDispatchArgs(missing).ok).toBe(false);
    }
    // eslint-disable-next-line no-sparse-arrays -- a hole is the case under test
    const sparse = { ...args(), seat: [, 'x'] };
    expect(decodeLaneDispatchArgs(sparse).ok).toBe(false);
  });

  it('refuses traversal and control characters in repository, worktree, and briefRef', () => {
    const bad: Record<string, unknown>[] = [
      { repository: '' },
      { repository: 'a/../b' },
      { repository: 'a\nb' },
      { repository: '__proto__' },
      { repository: 'x'.repeat(129) },
      { worktree: 'relative/wt' },
      { worktree: '/' },
      { worktree: '/a//b' },
      { worktree: '/a/./b' },
      { worktree: '/a/../b' },
      { worktree: '/a\0b' },
      { worktree: `/${'x'.repeat(1024)}` },
      { briefRef: '/abs/brief.md' },
      { briefRef: 'a\\b.md' },
      { briefRef: '../brief.md' },
      { briefRef: 'a/../b.md' },
      { briefRef: 'a//b.md' },
      { briefRef: './b.md' },
      { briefRef: 'a\nb' },
      { briefRef: '' },
      { briefRef: 'x'.repeat(513) },
    ];
    for (const over of bad) refused(decodeLaneDispatchArgs({ ...args(), ...over }), 'invalid-field');
  });

  it('refuses started result without sessionId and unknown outcomes', () => {
    refused(decodeLaneDispatchResult({ outcome: 'started', sessionId: null, reason: null }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'done', sessionId: null, reason: null }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 5, sessionId: null, reason: null }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: '', reason: null }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: null, reason: '' }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: null, reason: 'x'.repeat(513) }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: null, reason: 'a\nb' }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: undefined, reason: null }), 'invalid-field');
    refused(decodeLaneDispatchResult({ outcome: 'refused', sessionId: null }), 'invalid-field');
  });
});
