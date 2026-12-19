import { afterEach, describe, expect, test, vi } from 'vitest';

import { callBudgetMs, leaseScratchDirectory, runWithinDeadline, scratchDirectoryRefusal } from './OrchestratorModelDeadline.helper.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('callBudgetMs', () => {
  test('uses the seat budget only for an absent bound, and keeps the shorter of the two', () => {
    expect(callBudgetMs(undefined, 600)).toBe(600);
    expect(callBudgetMs(100, 600)).toBe(100);
    expect(callBudgetMs(9_000, 600)).toBe(600);
    for (const unusable of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      expect(callBudgetMs(unusable, 600)).toBeNull();
    }
  });
});

describe('runWithinDeadline', () => {
  test('does not start a step when no time is left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const step = vi.fn(async () => 'x');
    expect(await runWithinDeadline(Date.now(), step)).toEqual({ kind: 'expired' });
    expect(await runWithinDeadline(Date.now() - 5, step)).toEqual({ kind: 'expired' });
    expect(step).not.toHaveBeenCalled();
  });

  test('returns the value tagged, even when the value is the word expired', async () => {
    expect(await runWithinDeadline(Date.now() + 1_000, async () => 'expired')).toEqual({
      kind: 'done',
      value: 'expired',
    });
  });

  test('passes a rejection and a synchronous throw on unchanged', async () => {
    await expect(runWithinDeadline(Date.now() + 1_000, async () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await expect(
      runWithinDeadline(Date.now() + 1_000, () => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
  });

  test('abandons a step that never settles at the end time', async () => {
    vi.useFakeTimers();
    const pending = runWithinDeadline(Date.now() + 5_000, () => new Promise<void>(() => undefined));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await pending).toEqual({ kind: 'expired' });
  });

  test('a step that blocks the clock gets no fresh budget, and the next step sees the true time left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const endAt = Date.now() + 30_000;
    // The step moves the clock by 20 s before it returns: it cannot be interrupted, and it is done.
    const first = await runWithinDeadline(endAt, () => {
      vi.setSystemTime(Date.now() + 20_000);
      return 'late but done';
    });
    expect(first).toEqual({ kind: 'done', value: 'late but done' });
    // The next step has 10 s left, not a fresh 30 s.
    let secondSawMs = 0;
    const second = await runWithinDeadline(endAt, () => {
      secondSawMs = endAt - Date.now();
      return 'ok';
    });
    expect(second.kind).toBe('done');
    expect(secondSawMs).toBe(10_000);
    // A step that moves the clock past the end time is expired when it returns.
    const third = await runWithinDeadline(endAt, () => {
      vi.setSystemTime(Date.now() + 20_000);
      return 'too late';
    });
    expect(third).toEqual({ kind: 'expired' });
    // And nothing more starts.
    const fourth = vi.fn(async () => 'x');
    expect(await runWithinDeadline(endAt, fourth)).toEqual({ kind: 'expired' });
    expect(fourth).not.toHaveBeenCalled();
  });
});

describe('scratch directory spelling and lease scope', () => {
  test('refuses every alias of a directory and accepts only the normalised form', () => {
    expect(scratchDirectoryRefusal('/lane/scratch/job')).toBeNull();
    for (const alias of ['/lane/scratch/./job', '/lane/scratch//job', '/lane/scratch/job/', '/lane/scratch/x/../job']) {
      expect(scratchDirectoryRefusal(alias)).not.toBeNull();
    }
    expect(scratchDirectoryRefusal(42)).not.toBeNull();
  });

  test('holds a directory per scope until the call has finished and every step has settled', async () => {
    const first = leaseScratchDirectory('tool-a:host-1', '/lane/scratch/lease-1');
    expect(first).not.toBeNull();
    // The same path under another tool or host is another directory.
    const elsewhere = leaseScratchDirectory('tool-a:host-2', '/lane/scratch/lease-1');
    expect(elsewhere).not.toBeNull();
    elsewhere?.finish();
    expect(leaseScratchDirectory('tool-a:host-1', '/lane/scratch/lease-1')).toBeNull();
    let settle: () => void = () => undefined;
    first?.track(new Promise<void>((resolve) => { settle = resolve; }));
    first?.finish();
    expect(leaseScratchDirectory('tool-a:host-1', '/lane/scratch/lease-1')).toBeNull();
    settle();
    await Promise.resolve();
    await Promise.resolve();
    const again = leaseScratchDirectory('tool-a:host-1', '/lane/scratch/lease-1');
    expect(again).not.toBeNull();
    again?.finish();
  });
});

