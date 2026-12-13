// GCPARK1d: a signalled `conductor worktrees gc` asks the parked-worktree release to stop and frees the schedule lease
// only after a release in flight has settled.
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import { WorktreeGcGate } from '../conductor-worktree-gc.js';
import { fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';

const NOW = '2026-12-12T00:00:00.000Z';
const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('conductor worktrees gc signal and the parked-worktree release (GCPARK1d)', () => {
  it('asks the release to stop and holds the lease until the release in flight has settled', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-v2-gc-release-signal-'));
    tempDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    // The terminal reap never answers, so the command is mid-sweep when the signal arrives.
    vi.spyOn(runtime.conductor.reapLaneWorktrees, 'reapLaneWorktrees').mockImplementation(() => new Promise(() => undefined));
    const useCase = runtime.conductor.releaseParkedWorktrees;
    const stop = vi.spyOn(useCase, 'requestStop').mockImplementation(() => undefined);
    let finish: () => void = () => undefined;
    const releaseInFlight = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(useCase, 'whenIdle').mockImplementation(() => releaseInFlight);
    const source = new EventEmitter();
    const stderr: string[] = [];
    const pending = runCli(
      ['conductor', 'worktrees', 'gc'],
      { stdout: () => undefined, stderr: (t: string) => void stderr.push(t) },
      runtime,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { now: () => NOW, stateDir, signalSource: source as never, signalGraceMs: 20 },
    );
    for (let i = 0; i < 300 && source.listenerCount('SIGTERM') === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    source.emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stop).toHaveBeenCalledTimes(1);
    const probe = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await probe.claim(Date.parse(NOW), false, 1000, true)).toBe('lock');
    finish();
    expect(await pending).toBe(143);
    expect(stderr.join('')).toContain('the lease was released');
    const after = new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(stateDir));
    expect(await after.claim(Date.parse(NOW), false, 1000, true)).toBeNull();
  });
});
