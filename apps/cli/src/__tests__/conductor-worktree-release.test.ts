// GCPARK1d: `conductor worktrees release [--dry-run] [--yes] [--grace-minutes N]`. The use case has its own
// unit tests; here the flags, the dry-run default without --yes, the schedule lease, the journal-failed
// message and the exit codes are pinned with the use case stubbed.
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ReleaseParkedWorktreesResult } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import { WorktreeGcGate } from '../conductor-worktree-gc.js';
import { fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';

const NOW = '2026-12-12T00:00:00.000Z';
const RUN = 'run-01JB000000000000000000000A';
const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
function tempStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-v2-worktree-release-'));
  tempDirs.push(dir);
  return dir;
}

const completed = (extra: Partial<Extract<ReleaseParkedWorktreesResult, { outcome: 'completed' }>> = {}): ReleaseParkedWorktreesResult => ({
  outcome: 'completed',
  dryRun: true,
  released: [],
  refused: [],
  skipped: [],
  ...extra,
});

async function run(runtime: FleetCliRuntime, args: readonly string[], stateDir: string | null, extra: Record<string, unknown> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ['conductor', 'worktrees', ...args],
    { stdout: (t: string) => void stdout.push(t), stderr: (t: string) => void stderr.push(t) },
    runtime,
    undefined, undefined, undefined, undefined, undefined, undefined,
    stateDir === null ? { now: () => NOW, ...extra } : { now: () => NOW, stateDir, ...extra },
  );
  return { code, stdout, stderr };
}

function stubbed(stateDir: string | undefined, result: ReleaseParkedWorktreesResult | (() => Promise<ReleaseParkedWorktreesResult>)) {
  const runtime = createFleetCliRuntime(stateDir === undefined ? undefined : { stateDir });
  const spy = vi
    .spyOn(runtime.conductor.releaseParkedWorktrees, 'releaseParkedWorktrees')
    .mockImplementation(async () => (typeof result === 'function' ? result() : result));
  return { runtime, spy };
}

describe('conductor worktrees release (GCPARK1d)', () => {
  it('exits 2 on an unknown flag, a bad grace value or a positional, and calls nothing', async () => {
    const stateDir = tempStateDir();
    for (const args of [
      ['release', '--force'],
      ['release', '--grace-minutes'],
      ['release', '--grace-minutes', 'x'],
      ['release', '--grace-minutes', '5', '--grace-minutes', '6'],
      ['release', RUN],
    ]) {
      const { runtime, spy } = stubbed(stateDir, completed());
      const result = await run(runtime, args, stateDir);
      expect(result.code, args.join(' ')).toBe(2);
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('exits 2 without a durable state directory, even for a dry run', async () => {
    const { runtime, spy } = stubbed(undefined, completed());
    expect((await run(runtime, ['release'], null)).code).toBe(2);
    expect((await run(runtime, ['release', '--yes'], null)).code).toBe(2);
    expect(spy).not.toHaveBeenCalled();
  });

  it('behaves as a dry run without --yes and takes no lease', async () => {
    const stateDir = tempStateDir();
    const { runtime, spy } = stubbed(stateDir, completed());
    const result = await run(runtime, ['release'], stateDir);
    expect(result.code).toBe(0);
    expect(spy.mock.calls[0]![0]).toMatchObject({ dryRun: true });
    const later = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await later.claim(Date.parse(NOW), false, 1000, true)).toBeNull();
  });

  it('--yes with --dry-run is still a dry run', async () => {
    const stateDir = tempStateDir();
    const { runtime, spy } = stubbed(stateDir, completed());
    expect((await run(runtime, ['release', '--yes', '--dry-run'], stateDir)).code).toBe(0);
    expect(spy.mock.calls[0]![0]).toMatchObject({ dryRun: true });
  });

  it('--yes releases for real under the schedule lease, passes the grace and frees the lease afterwards', async () => {
    const stateDir = tempStateDir();
    let heldDuring: string | null = null;
    const { runtime, spy } = stubbed(stateDir, async () => {
      const probe = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
      heldDuring = await probe.claim(Date.parse(NOW), false, 1000, true);
      return completed({ dryRun: false });
    });
    const result = await run(runtime, ['release', '--yes', '--grace-minutes', '45'], stateDir);
    expect(result.code).toBe(0);
    expect(heldDuring).toBe('lock');
    expect(spy.mock.calls[0]![0]).toMatchObject({ dryRun: false, graceMinutes: 45 });
    const after = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await after.claim(Date.parse(NOW), false, 1000, true)).toBeNull();
  });

  it('--yes releases nothing and exits 1 when the schedule lease is held', async () => {
    const stateDir = tempStateDir();
    const holder = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await holder.claim(Date.parse(NOW), false, 60_000, true)).toBeNull();
    const { runtime, spy } = stubbed(stateDir, completed());
    const result = await run(runtime, ['release', '--yes'], stateDir);
    expect(result.code).toBe(1);
    expect(result.stderr.join('')).toContain('held or unusable');
    expect(spy).not.toHaveBeenCalled();
  });

  it('names the branch and the saved patch on stderr for a journal-failed refusal and exits 1', async () => {
    const stateDir = tempStateDir();
    const { runtime } = stubbed(
      stateDir,
      completed({ dryRun: false, refused: [{ runId: RUN, reason: 'journal-failed', branchName: 'fleet/' + RUN, patchPath: '/srv/wt/x.attempt-1.park.patch' }] }),
    );
    const result = await run(runtime, ['release', '--yes'], stateDir);
    expect(result.code).toBe(1);
    const text = result.stderr.join('');
    expect(text).toContain(RUN);
    expect(text).toContain('fleet/' + RUN);
    expect(text).toContain('/srv/wt/x.attempt-1.park.patch');
  });

  it('releases at most one run per live command, and lists freely in a dry run', async () => {
    const stateDir = tempStateDir();
    const live = stubbed(stateDir, completed());
    await run(live.runtime, ['release', '--yes'], stateDir);
    const before = Date.now();
    const liveRequest = live.spy.mock.calls[0]![0] as { dryRun: boolean; maxReleases: number; maxExamined: number; deadlineAtMs: number };
    expect(liveRequest).toMatchObject({ dryRun: false, maxReleases: 1, maxExamined: 16 });
    // No run is examined after the first 5 minutes of the command.
    expect(liveRequest.deadlineAtMs).toBeGreaterThan(before + 4 * 60_000);
    expect(liveRequest.deadlineAtMs).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    const dry = stubbed(stateDir, completed());
    await run(dry.runtime, ['release'], stateDir);
    expect(dry.spy.mock.calls[0]![0]).not.toHaveProperty('maxReleases');
    expect(dry.spy.mock.calls[0]![0]).not.toHaveProperty('deadlineAtMs');
  });

  it('on SIGINT or SIGTERM asks the use case to stop, holds the lease while it is still running, and frees it only after it settles', async () => {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
      const stateDir = tempStateDir();
      const source = new EventEmitter();
      let settle: (value: ReleaseParkedWorktreesResult) => void = () => undefined;
      const inFlight = new Promise<ReleaseParkedWorktreesResult>((resolve) => {
        settle = resolve;
      });
      // The use case starting is an event: the command has claimed the lease and registered its handlers by then.
      let started: () => void = () => undefined;
      const hasStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { runtime } = stubbed(stateDir, () => {
        started();
        return inFlight;
      });
      const useCase = runtime.conductor.releaseParkedWorktrees;
      const stop = vi.spyOn(useCase, 'requestStop').mockImplementation(() => undefined);
      // The stub does not count itself as running, so idleness follows the in-flight promise.
      vi.spyOn(useCase, 'whenIdle').mockImplementation(() => inFlight.then(() => undefined));
      const pending = run(runtime, ['release', '--yes'], stateDir, { signalSource: source });
      await hasStarted;
      expect(source.listenerCount(signal), signal).toBeGreaterThan(0);
      source.emit(signal);
      // The handler only sets a flag and calls the use case synchronously.
      expect(stop, signal).toHaveBeenCalledTimes(1);
      // The run is still in flight, so the command has not settled and the schedule lease is still held.
      const probe = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
      expect(await probe.claim(Date.parse(NOW), false, 1000, true), signal).toBe('lock');
      settle(completed({ dryRun: false, stopped: true }));
      const result = await pending;
      expect(result.code, signal).toBe(code);
      expect(result.stderr.join('')).toContain('lease is held until the run in flight ends');
      const after = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
      expect(await after.claim(Date.parse(NOW), false, 1000, true), signal).toBeNull();
      expect(source.listenerCount('SIGINT') + source.listenerCount('SIGTERM')).toBe(0);
    }
  });

  describe('lease heartbeat on a fake clock', () => {
    // Only the timer functions and Date are faked; file I/O stays real and is awaited through events, never slept on.
    const FAKE = ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] as const;
    afterEach(() => {
      vi.useRealTimers();
    });

    async function tick(renew: { mock: { results: Array<{ value: unknown }> } }, ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
      // Let every renewal the tick started finish its real file I/O before the clock moves again.
      await Promise.all(renew.mock.results.map((r) => r.value));
      await vi.advanceTimersByTimeAsync(0);
    }

    it('keeps the schedule lease alive while a slow run outlasts one lease period, and frees it afterwards', async () => {
      vi.useFakeTimers({ toFake: [...FAKE], now: Date.parse(NOW) });
      const stateDir = tempStateDir();
      let finish: (value: ReleaseParkedWorktreesResult) => void = () => undefined;
      const slow = new Promise<ReleaseParkedWorktreesResult>((resolve) => {
        finish = resolve;
      });
      let started: () => void = () => undefined;
      const hasStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { runtime } = stubbed(stateDir, () => {
        started();
        return slow;
      });
      const useCase = runtime.conductor.releaseParkedWorktrees;
      vi.spyOn(useCase, 'whenIdle').mockImplementation(() => slow.then(() => undefined));
      const renew = vi.spyOn(WorktreeGcGate.prototype, 'renew');
      try {
        // The lease lasts 250 ms and is renewed every 60 ms; the run takes 700 ms of fake time.
        const pending = run(runtime, ['release', '--yes'], stateDir, {
          now: () => new Date().toISOString(),
          releaseLeaseMs: 250,
          releaseHeartbeatMs: 60,
        });
        await hasStarted;
        for (let elapsed = 0; elapsed < 660; elapsed += 60) await tick(renew, 60);
        await tick(renew, 40);
        const probe = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
        expect(await probe.claim(Date.now(), false, 1000, true)).toBe('lock');
        // Renewals fire at 60, 120, ... 660 ms: eleven of them, each for the full lease.
        expect(renew.mock.calls.length).toBe(11);
        expect(renew.mock.calls.every((call) => call[1] === 250)).toBe(true);
        finish(completed({ dryRun: false }));
        expect((await pending).code).toBe(0);
        const after = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
        expect(await after.claim(Date.now(), false, 1000, true)).toBeNull();
        const calls = renew.mock.calls.length;
        await tick(renew, 150);
        expect(renew.mock.calls.length).toBe(calls);
      } finally {
        renew.mockRestore();
      }
    });

    it('asks the use case to stop and says so when a renewal fails mid-run, and still lets the run settle', async () => {
      vi.useFakeTimers({ toFake: [...FAKE], now: Date.parse(NOW) });
      const stateDir = tempStateDir();
      let finish: (value: ReleaseParkedWorktreesResult) => void = () => undefined;
      const slow = new Promise<ReleaseParkedWorktreesResult>((resolve) => {
        finish = resolve;
      });
      let started: () => void = () => undefined;
      const hasStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const { runtime } = stubbed(stateDir, () => {
        started();
        return slow;
      });
      const useCase = runtime.conductor.releaseParkedWorktrees;
      const stop = vi.spyOn(useCase, 'requestStop').mockImplementation(() => undefined);
      vi.spyOn(useCase, 'whenIdle').mockImplementation(() => slow.then(() => undefined));
      const renew = vi.spyOn(WorktreeGcGate.prototype, 'renew').mockResolvedValue(false);
      try {
        const pending = run(runtime, ['release', '--yes'], stateDir, { now: () => new Date().toISOString(), releaseLeaseMs: 250, releaseHeartbeatMs: 40 });
        await hasStarted;
        expect(stop).not.toHaveBeenCalled();
        await tick(renew, 40);
        expect(stop).toHaveBeenCalledTimes(1);
        await tick(renew, 150);
        expect(renew).toHaveBeenCalledTimes(1);
        finish(completed({ dryRun: false, stopped: true }));
        const result = await pending;
        expect(result.stderr.join('')).toContain('could not be renewed');
        expect(result.code).toBe(0);
      } finally {
        renew.mockRestore();
      }
    });
  });

  it('exits 1 when any run was refused or the sweep did not complete, and 0 otherwise', async () => {
    const stateDir = tempStateDir();
    for (const [result, code] of [
      [completed({ refused: [{ runId: RUN, reason: 'busy' }] }), 1],
      [{ outcome: 'unknown', reason: 'store-unreadable' } as ReleaseParkedWorktreesResult, 1],
      [{ outcome: 'refused', reason: 'invalid-input' } as ReleaseParkedWorktreesResult, 1],
      [completed({ skipped: [{ runId: RUN, reason: 'within-grace' }] }), 0],
    ] as const) {
      const { runtime } = stubbed(stateDir, result);
      const out = await run(runtime, ['release'], stateDir);
      expect(out.code).toBe(code);
      expect(out.stdout).toHaveLength(1);
    }
  });
});
