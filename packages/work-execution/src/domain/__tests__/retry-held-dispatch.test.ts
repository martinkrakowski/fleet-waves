import { describe, expect, it } from 'vitest';

import {
  decideRetryHeldDispatch,
  type HeldDispatchEntry,
  type RetryHeldDispatchDecision,
} from '../retry-held-dispatch.js';

const BASE_A = 'a'.repeat(40);
const BASE_B = 'b'.repeat(40);

function entry(over: Partial<HeldDispatchEntry> = {}): HeldDispatchEntry {
  return {
    requestId: 'req-001',
    workOrderId: 'wo-001',
    baseCommitSha: BASE_A,
    briefPath: '.lane/brief.md',
    projectId: 'project-1',
    holdReason: 'base-moved',
    ...over,
  };
}

function decide(
  over: {
    readonly entry?: unknown;
    readonly currentMainSha?: unknown;
    readonly activeWorkOrderIds?: unknown;
    readonly baseCheck?: unknown;
  } = {},
): RetryHeldDispatchDecision {
  const has = <K extends keyof typeof over>(key: K): boolean => Object.hasOwn(over, key);
  return decideRetryHeldDispatch({
    entry: has('entry') ? over.entry : entry(),
    currentMainSha: has('currentMainSha') ? over.currentMainSha : BASE_B,
    activeWorkOrderIds: has('activeWorkOrderIds') ? over.activeWorkOrderIds : new Set<string>(),
    baseCheck: has('baseCheck') ? over.baseCheck : 'valid',
  } as Parameters<typeof decideRetryHeldDispatch>[0]);
}

describe('decideRetryHeldDispatch', () => {
  it('leaves every hold alone that has another reason than the moved base', () => {
    for (const holdReason of ['operator', 'overlap', 'stopped', 'BASE-MOVED']) {
      for (const baseCheck of ['valid', 'mismatch', 'unknown']) {
        expect(decide({ entry: entry({ holdReason }), baseCheck })).toEqual({ action: 'skip', reason: 'other-hold' });
      }
    }
  });

  it('decides reissue, raise-attention, and skip for base match, base mismatch, already running, and unknown', () => {
    expect(decide({ baseCheck: 'valid' })).toEqual({
      action: 'reissue',
      workOrderId: 'wo-001',
      nextBaseCommitSha: BASE_B,
    });
    expect(decide({ baseCheck: 'mismatch' })).toEqual({
      action: 'raise-attention',
      reason: 'base-mismatch',
      workOrderId: 'wo-001',
    });
    expect(decide({ activeWorkOrderIds: new Set(['wo-001']), baseCheck: 'valid' })).toEqual({
      action: 'skip',
      reason: 'already-running',
    });
    expect(decide({ entry: entry({ baseCommitSha: BASE_B }), baseCheck: 'valid' })).toEqual({
      action: 'skip',
      reason: 'same-base',
    });
    expect(decide({ baseCheck: 'unknown' })).toEqual({
      action: 'skip',
      reason: 'base-check-unknown',
    });
  });

  it('treats base comparison case-insensitively and preserves the current head as the next base', () => {
    const upperMain = 'C'.repeat(40);
    expect(decide({ entry: entry({ baseCommitSha: upperMain.toLowerCase() }), currentMainSha: upperMain })).toEqual({
      action: 'skip',
      reason: 'same-base',
    });
    expect(decide({ currentMainSha: upperMain })).toEqual({
      action: 'reissue',
      workOrderId: 'wo-001',
      nextBaseCommitSha: upperMain,
    });
  });

  it('applies the fail-closed precedence order', () => {
    const active = new Set(['wo-001']);
    expect(decide({ activeWorkOrderIds: active, entry: entry({ baseCommitSha: BASE_B }), baseCheck: 'mismatch' })).toEqual({
      action: 'skip',
      reason: 'already-running',
    });
    expect(decide({ entry: entry({ baseCommitSha: BASE_B }), baseCheck: 'unknown' })).toEqual({
      action: 'skip',
      reason: 'same-base',
    });
    expect(decide({ baseCheck: 'unknown', entry: entry({ baseCommitSha: 'not-a-sha' }) })).toEqual({
      action: 'skip',
      reason: 'invalid-entry',
    });
  });

  it.each([
    ['missing fields', { requestId: 'req-001' }],
    ['extra exact keys', { ...entry(), extra: 'value' }],
    ['reserved prototype key', { ...entry(), constructor: 'polluted' }],
    ['reserved prototype key', { ...entry(), prototype: 'polluted' }],
    ['wrong field type', { ...entry(), workOrderId: 42 }],
    ['empty request id', { ...entry(), requestId: '' }],
    ['empty work order id', { ...entry(), workOrderId: '' }],
    ['empty brief path', { ...entry(), briefPath: '' }],
    ['empty project id', { ...entry(), projectId: '' }],
    ['empty hold reason', { ...entry(), holdReason: '' }],
    ['brief path is not text', { ...entry(), briefPath: null }],
    ['base commit not a 40-hex sha', { ...entry(), baseCommitSha: 'abc' }],
    ['base commit with 41 characters', { ...entry(), baseCommitSha: 'a'.repeat(41) }],
    ['base commit with non-hex characters', { ...entry(), baseCommitSha: 'g'.repeat(40) }],
  ])('refuses an entry with %s', (_name, badEntry) => {
    expect(decide({ entry: badEntry })).toEqual({ action: 'skip', reason: 'invalid-entry' });
  });

  it('refuses reserved own keys, null, arrays and array-like entries without throwing', () => {
    const withProto = Object.defineProperty({ ...entry() }, '__proto__', {
      value: { polluted: true },
      enumerable: true,
    });
    expect(decide({ entry: withProto })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ entry: null })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ entry: [] })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ entry: Object.assign([], entry()) })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ entry: { 0: entry(), length: 1 } })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ entry: 'not an object' })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    const throwing = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile');
        },
      },
    );
    expect(decide({ entry: throwing })).toEqual({ action: 'skip', reason: 'invalid-entry' });
  });

  it('refuses a hostile or malformed top-level input without throwing', () => {
    expect(decide({ currentMainSha: 'abc' })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ currentMainSha: null })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ currentMainSha: BASE_B + '0' })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ baseCheck: 'valid ' })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ baseCheck: 'bogus' })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ activeWorkOrderIds: ['wo-001'] })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decide({ activeWorkOrderIds: null })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(decideRetryHeldDispatch(null as unknown as Parameters<typeof decideRetryHeldDispatch>[0])).toEqual({
      action: 'skip',
      reason: 'invalid-entry',
    });
    expect(decideRetryHeldDispatch([] as unknown as Parameters<typeof decideRetryHeldDispatch>[0])).toEqual({
      action: 'skip',
      reason: 'invalid-entry',
    });
    expect(
      decideRetryHeldDispatch({
        entry: entry(),
        currentMainSha: BASE_B,
        activeWorkOrderIds: new Set<string>(),
        baseCheck: 'valid',
        extra: true,
      } as unknown as Parameters<typeof decideRetryHeldDispatch>[0]),
    ).toEqual({ action: 'skip', reason: 'invalid-entry' });
  });

  it('refuses an entry whose getter would throw without invoking it', () => {
    let reads = 0;
    const hostile = entry();
    Object.defineProperty(hostile, 'workOrderId', {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error('getter ran');
      },
    });
    expect(decide({ entry: hostile })).toEqual({ action: 'skip', reason: 'invalid-entry' });
    expect(reads).toBe(0);
  });
});
