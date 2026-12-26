import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { runSpawnOutcome, type SpawnRunOutcome } from '../spawn-run.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const KILL_DRAIN_MS = 500;
const FAKE_PID = 424_242;

class FakeStream extends EventEmitter {
  destroyed = false;
  setEncoding(): void {}
  destroy(): void {
    this.destroyed = true;
  }
}

/** A child that never emits 'close'. `process.kill` is stubbed, so no real process is signalled. */
class FakeChild extends EventEmitter {
  readonly pid = FAKE_PID;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdin = null;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly kill = vi.fn((_signal?: NodeJS.Signals) => true);

  exitWith(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

let child: FakeChild;
let signalled: MockInstance<typeof process.kill>;

beforeEach(() => {
  vi.useFakeTimers();
  // The fake group has no member: a probe (signal 0) finds nothing.
  signalled = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 0) throw Object.assign(new Error('no such process group'), { code: 'ESRCH' });
    return true;
  });
  child = new FakeChild();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
});

afterEach(() => {
  vi.useRealTimers();
  signalled.mockRestore();
});

function track(run: Promise<SpawnRunOutcome>): { outcome: SpawnRunOutcome | undefined } {
  const tracked: { outcome: SpawnRunOutcome | undefined } = { outcome: undefined };
  void run.then((outcome) => {
    tracked.outcome = outcome;
  });
  return tracked;
}

describe('runSpawnOutcome drain deadline', () => {
  it('settles on the drain deadline after a killed child exits with open pipes', async () => {
    // A grace far beyond the drain keeps the SIGKILL escalation out of this path.
    const run = track(runSpawnOutcome('tool', [], { timeoutMs: 100, killGraceMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(signalled).toHaveBeenCalledWith(-FAKE_PID, 'SIGTERM');
    child.exitWith(null, 'SIGTERM');

    await vi.advanceTimersByTimeAsync(KILL_DRAIN_MS - 1);
    expect(run.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(run.outcome).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
    expect(run.outcome?.error).toContain('timeout');
    expect(run.outcome?.error).not.toContain('had not exited');
    expect(run.outcome).not.toHaveProperty('errorCode');
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  });

  it('settles with a not-exited message when a killed child never exits before the drain deadline', async () => {
    const run = track(runSpawnOutcome('tool', [], { timeoutMs: 100, killGraceMs: 100 }));

    await vi.advanceTimersByTimeAsync(200 + KILL_DRAIN_MS - 1);
    expect(signalled).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL');
    expect(run.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(run.outcome).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
    expect(run.outcome?.error).toContain('; the child had not exited');
    expect(run.outcome).not.toHaveProperty('errorCode');
  });

  it('settles on the drain deadline after a maxBufferBytes overrun when stdio never closes', async () => {
    const run = track(runSpawnOutcome('tool', [], { maxBufferBytes: 4 }));
    child.stdout.emit('data', 'more than four bytes');
    expect(signalled).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL');

    await vi.advanceTimersByTimeAsync(KILL_DRAIN_MS);

    expect(run.outcome).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
    expect(run.outcome?.error).toContain('maxBufferBytes');
    expect(run.outcome).not.toHaveProperty('errorCode');
  });

  it('sends no signal once the group was seen gone, even if its number answers again', async () => {
    let probes = 0;
    signalled.mockImplementation((_pid, signal) => {
      if (signal !== 0) return true;
      probes += 1;
      if (probes === 1) throw Object.assign(new Error('no such process group'), { code: 'ESRCH' });
      return true;
    });
    const run = track(runSpawnOutcome('tool', [], { timeoutMs: 100, killGraceMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    child.exitWith(null, 'SIGTERM');

    await vi.advanceTimersByTimeAsync(100 + KILL_DRAIN_MS);

    expect(signalled.mock.calls).toEqual([
      [-FAKE_PID, 'SIGTERM'],
      [-FAKE_PID, 0],
    ]);
    expect(run.outcome).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
  });

  it('settles on the drain deadline when the child exited before the timeout but stdio never closed', async () => {
    const run = track(runSpawnOutcome('tool', [], { timeoutMs: 100, killGraceMs: 60_000 }));
    child.exitWith(0, null);

    await vi.advanceTimersByTimeAsync(100 + KILL_DRAIN_MS);

    expect(run.outcome).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
    expect(run.outcome?.error).toContain('timeout');
  });
});

describe('runSpawnOutcome synchronous spawn failure', () => {
  it('resolves a typed spawn-error outcome when spawn throws synchronously', async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('spawn refused');
    });

    await expect(runSpawnOutcome('tool', [])).resolves.toEqual({
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: 'spawn refused',
      errorCode: 'spawn-error',
    });
  });
});
