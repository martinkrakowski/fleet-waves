import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { conductorPassTimingOf } from '../../../domain/conductor-pass-timing.js';
import { PassMetrics, PASS_METRICS_FILE_NAME } from '../PassMetrics.helper.js';
import { PassPhaseRecorder, inCurrentPhase, instrumentPort, noteRemoteCall, noteShadowMismatch, noteStateRead, noteVerbCall, noteVerbFallback } from '../PassPhaseRecorder.adapter.js';

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let t = 0;
  return { now: () => t, advance: (ms) => void (t += ms) };
}

describe('PassPhaseRecorder', () => {
  it('attributes time and remote calls to the active phase, rest to decide', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      clock.advance(1000);
      await recorder.inPhase('gate-poll', async () => {
        clock.advance(4000);
        noteRemoteCall();
        noteRemoteCall();
      });
      noteRemoteCall();
      clock.advance(500);
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(timing?.durationMs).toBe(5500);
    expect(by['gate-poll']).toMatchObject({ ms: 4000, remoteCalls: 2 });
    expect(by['decide']).toMatchObject({ ms: 1500, remoteCalls: 1 });
  });

  it('takes a nested phase out of its parent, not twice', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        clock.advance(1000);
        await inCurrentPhase('diff-check', async () => {
          clock.advance(3000);
          noteRemoteCall();
        });
      });
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['gate-poll']?.ms).toBe(1000);
    expect(by['diff-check']).toMatchObject({ ms: 3000, remoteCalls: 1 });
  });

  it('records nothing outside a pass and never changes a result or error', async () => {
    expect(() => noteRemoteCall()).not.toThrow();
    const recorder = new PassPhaseRecorder();
    await expect(inCurrentPhase('collect', async () => 7)).resolves.toBe(7);
    await expect(recorder.inPhase('collect', async () => 8)).resolves.toBe(8);
    await expect(
      recorder.measure(() => recorder.inPhase('collect', async () => Promise.reject(new Error('boom')))),
    ).rejects.toThrow('boom');
  });

  it('keeps concurrent runs apart', async () => {
    const recorder = new PassPhaseRecorder();
    const { timing } = await recorder.measure(async () => {
      await Promise.all([
        recorder.inPhase('collect', async () => {
          await Promise.resolve();
          noteRemoteCall();
        }),
        recorder.inPhase('pr-ops', async () => {
          await Promise.resolve();
          noteRemoteCall();
          noteRemoteCall();
        }),
      ]);
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['collect']?.remoteCalls).toBe(1);
    expect(by['pr-ops']?.remoteCalls).toBe(2);
  });

  it('summarises per-call durations exactly: sum, p50 and max per phase', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('collect', async () => {
        for (const duration of [100, 300, 200, 50]) {
          const finish = noteRemoteCall();
          clock.advance(duration);
          finish();
        }
      });
    });
    const collect = timing?.phases.find((p) => p.phase === 'collect');
    expect(collect?.remoteCallMs).toEqual({ sumMs: 650, p50Ms: 150, maxMs: 300 });
  });

  it('sequential calls: sumMs stays within phase ms', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      clock.advance(500);
      await recorder.inPhase('pr-ops', async () => {
        const finish = noteRemoteCall();
        clock.advance(700);
        finish();
        clock.advance(200);
      });
    });
    const prOps = timing?.phases.find((p) => p.phase === 'pr-ops');
    expect(prOps?.ms).toBe(900);
    expect(prOps?.remoteCallMs?.sumMs).toBe(700);
    expect(prOps?.remoteCallMs?.sumMs ?? 0).toBeLessThanOrEqual(prOps?.ms ?? 0);
  });

  it('omits remoteCallMs when no finished call duration was recorded', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        noteRemoteCall();
      });
    });
    const gatePoll = timing?.phases.find((p) => p.phase === 'gate-poll');
    expect(gatePoll?.remoteCalls).toBe(1);
    expect('remoteCallMs' in (gatePoll ?? {})).toBe(false);
  });

  it('returns a no-op callback outside a pass that records nothing', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const outside = noteRemoteCall();
    expect(typeof outside).toBe('function');
    expect(() => outside()).not.toThrow();
    const { timing } = await recorder.measure(async () => {
      clock.advance(123);
      outside();
      return null;
    });
    // The callback was taken outside any pass, so firing it inside records nothing.
    expect(timing).not.toBeNull();
    for (const phase of timing?.phases ?? []) {
      expect(phase.remoteCalls).toBe(0);
      expect('remoteCallMs' in phase).toBe(false);
    }
  });

  it('returns a no-op and records nothing when the clock throws on the start read', async () => {
    const clock = fakeClock();
    let calls = 0;
    const recorder = new PassPhaseRecorder(() => {
      calls += 1;
      if (calls === 3) {
        throw new Error('clock');
      }
      return clock.now();
    });
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('collect', async () => {
        const finish = noteRemoteCall();
        expect(() => finish()).not.toThrow();
      });
    });
    const collect = timing?.phases.find((p) => p.phase === 'collect');
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(collect?.remoteCalls).toBe(0);
    expect('remoteCallMs' in (collect ?? {})).toBe(false);
  });

  it('does not double-count when the finish callback fires twice', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('diff-check', async () => {
        const finish = noteRemoteCall();
        clock.advance(120);
        finish();
        clock.advance(80);
        finish();
      });
    });
    const diffCheck = timing?.phases.find((p) => p.phase === 'diff-check');
    expect(diffCheck?.remoteCallMs).toEqual({ sumMs: 120, p50Ms: 120, maxMs: 120 });
  });

  it('bounds the stored samples at MAX_REMOTE_CALL_SAMPLES_PER_PHASE without losing the summary', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('remote-probe', async () => {
        for (let i = 1; i <= 300; i += 1) {
          const finish = noteRemoteCall();
          clock.advance(i);
          finish();
        }
      });
    });
    const probe = timing?.phases.find((p) => p.phase === 'remote-probe');
    // sum and max cover all 300 calls (1..300 => 45150, max 300); the p50 is the
    // median of the first 256 samples (1..256 => 128.5), the bounded set.
    expect(probe?.remoteCallMs?.sumMs).toBe(45_150);
    expect(probe?.remoteCallMs?.maxMs).toBe(300);
    expect(probe?.remoteCallMs?.p50Ms).toBe(129); // round((128 + 129) / 2)
  });

  it('rethrows the original error from a throwing spawn wrapped in try/finally, still recording the duration', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const original = new Error('boom');
    let caught: unknown;
    const { timing } = await recorder.measure(async () => {
      try {
        await recorder.inPhase('pr-ops', async () => {
          const finishRemoteCall = noteRemoteCall();
          try {
            clock.advance(90);
            throw original;
          } finally {
            finishRemoteCall();
          }
        });
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBe(original);
    const prOps = timing?.phases.find((p) => p.phase === 'pr-ops');
    expect(prOps?.remoteCalls).toBe(1);
    expect(prOps?.remoteCallMs).toEqual({ sumMs: 90, p50Ms: 90, maxMs: 90 });
  });
});

describe('noteStateRead', () => {
  it('counts reads and sums their wall time per file, in token order, with other timing intact', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      for (const [file, duration] of [
        ['lane-runs', 40],
        ['attempts', 5],
        ['attempts', 7],
        ['lane-runs', 2],
        ['attempts', 3],
      ] as const) {
        const finish = noteStateRead(file);
        clock.advance(duration);
        finish();
      }
    });
    expect(timing?.stateReads).toEqual([
      { file: 'attempts', count: 3, totalMs: 15 },
      { file: 'lane-runs', count: 2, totalMs: 42 },
    ]);
    expect(timing?.durationMs).toBe(57);
    expect(timing?.phases.find((p) => p.phase === 'decide')?.ms).toBe(57);
  });

  it('records a run-journal read and omits files never read', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      const finish = noteStateRead('run-journal');
      clock.advance(9);
      finish();
    });
    expect(timing?.stateReads).toEqual([{ file: 'run-journal', count: 1, totalMs: 9 }]);
  });

  it('omits stateReads when a pass made no state read', async () => {
    const recorder = new PassPhaseRecorder(fakeClock().now);
    const { timing } = await recorder.measure(async () => undefined);
    expect(timing).not.toBeNull();
    expect('stateReads' in (timing ?? {})).toBe(false);
  });

  it('noteStateRead is a no-op outside a pass and never throws', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    let outside: () => void = () => {};
    expect(() => {
      outside = noteStateRead('attempts');
    }).not.toThrow();
    expect(() => outside()).not.toThrow();
    const { timing } = await recorder.measure(async () => {
      clock.advance(10);
      outside();
    });
    expect(timing).not.toBeNull();
    expect('stateReads' in (timing ?? {})).toBe(false);
  });

  it('does not double-count when the finish callback fires twice', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      const finish = noteStateRead('attempts');
      clock.advance(30);
      finish();
      clock.advance(70);
      finish();
    });
    expect(timing?.stateReads).toEqual([{ file: 'attempts', count: 1, totalMs: 30 }]);
  });

  it('never throws and records nothing when the clock throws on the start read', async () => {
    const clock = fakeClock();
    let calls = 0;
    let failAt = Number.POSITIVE_INFINITY;
    const recorder = new PassPhaseRecorder(() => {
      calls += 1;
      if (calls === failAt) {
        throw new Error('clock');
      }
      return clock.now();
    });
    const { timing } = await recorder.measure(async () => {
      failAt = calls + 1;
      let finish: () => void = () => {};
      expect(() => {
        finish = noteStateRead('lane-runs');
      }).not.toThrow();
      expect(() => finish()).not.toThrow();
    });
    expect('stateReads' in (timing ?? {})).toBe(false);
  });

  it('never throws and records nothing when the clock throws on the finish read', async () => {
    const clock = fakeClock();
    let calls = 0;
    let failAt = Number.POSITIVE_INFINITY;
    const recorder = new PassPhaseRecorder(() => {
      calls += 1;
      if (calls === failAt) {
        throw new Error('clock');
      }
      return clock.now();
    });
    const { timing } = await recorder.measure(async () => {
      const finish = noteStateRead('lane-runs');
      failAt = calls + 1;
      expect(() => finish()).not.toThrow();
    });
    expect('stateReads' in (timing ?? {})).toBe(false);
  });

  it('resets state reads at the start of each measure', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    await recorder.measure(async () => {
      noteStateRead('attempts')();
    });
    const second = await recorder.measure(async () => {
      const finish = noteStateRead('run-journal');
      clock.advance(4);
      finish();
    });
    expect(second.timing?.stateReads).toEqual([{ file: 'run-journal', count: 1, totalMs: 4 }]);
  });

  it('attributes concurrent reads inside one pass to their own files', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await Promise.all([
        recorder.inPhase('collect', async () => {
          await Promise.resolve();
          noteStateRead('attempts')();
        }),
        recorder.inPhase('pr-ops', async () => {
          await Promise.resolve();
          noteStateRead('lane-runs')();
          noteStateRead('lane-runs')();
        }),
      ]);
    });
    expect(timing?.stateReads).toEqual([
      { file: 'attempts', count: 1, totalMs: 0 },
      { file: 'lane-runs', count: 2, totalMs: 0 },
    ]);
  });
});

describe('instrumentPort', () => {
  it('runs named methods in their phase, others unchanged and bound', async () => {
    const recorder = new PassPhaseRecorder();
    const port = {
      value: 3,
      probe() {
        noteRemoteCall();
        return this.value;
      },
      other() {
        noteRemoteCall();
        return this.value;
      },
    };
    const wrapped = instrumentPort(port, recorder, { probe: 'remote-probe' });
    const { timing } = await recorder.measure(async () => {
      expect(await wrapped.probe()).toBe(3);
      expect(wrapped.other()).toBe(3);
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['remote-probe']?.remoteCalls).toBe(1);
    expect(by['decide']?.remoteCalls).toBe(1);
  });

  it('uses the star phase for every method not named', async () => {
    const recorder = new PassPhaseRecorder();
    const wrapped = instrumentPort({ a: () => 1 }, recorder, { '*': 'pr-ops' });
    const { timing } = await recorder.measure(async () => {
      await wrapped.a();
    });
    expect(timing?.phases.find((p) => p.phase === 'pr-ops')).toBeDefined();
  });
});

describe('PassMetrics', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('renders the histogram and the per-phase counters', () => {
    const metrics = new PassMetrics();
    metrics.observe(conductorPassTimingOf(20_000, { 'gate-poll': { ms: 8000, remoteCalls: 5 } })!);
    metrics.observe(conductorPassTimingOf(700_000, { 'gate-poll': { ms: 1000, remoteCalls: 2 } })!);
    const text = metrics.render();
    expect(text).toContain('pass_duration_seconds_bucket{le="30"} 1');
    expect(text).toContain('pass_duration_seconds_bucket{le="900"} 2');
    expect(text).toContain('pass_duration_seconds_bucket{le="+Inf"} 2');
    expect(text).toContain('pass_duration_seconds_count 2');
    expect(text).toContain('remote_calls_total{phase="gate-poll"} 7');
    expect(text).toContain('remote_calls_total{phase="collect"} 0');
  });

  it('writes the file under the state directory and reports false without one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf3-metrics-'));
    dirs.push(dir);
    const timing = conductorPassTimingOf(1000, {})!;
    expect(await new PassMetrics(dir).record(timing)).toBe(true);
    expect(readFileSync(join(dir, PASS_METRICS_FILE_NAME), 'utf8')).toContain('pass_duration_seconds_count 1');
    expect(await new PassMetrics().record(timing)).toBe(false);
    expect(await new PassMetrics(join(dir, PASS_METRICS_FILE_NAME, 'x')).record(timing)).toBe(false);
  });
});

describe('verb transport counters', () => {
  it('noteVerbCall, noteVerbFallback and noteShadowMismatch count in the active phase and are no-ops outside a pass', async () => {
    expect(typeof noteVerbCall()).toBe('function');
    expect(() => noteVerbCall()()).not.toThrow();
    expect(noteVerbFallback()).toBeUndefined();
    expect(noteShadowMismatch()).toBeUndefined();
    const recorder = new PassPhaseRecorder(() => 0);
    const { timing } = await recorder.measure(async () => {
      noteVerbCall();
      await recorder.inPhase('gate-poll', async () => {
        noteVerbCall();
        noteVerbCall();
        noteVerbFallback();
        noteShadowMismatch();
        noteShadowMismatch();
        noteShadowMismatch();
      });
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['gate-poll']).toMatchObject({ verbCalls: 2, verbFallbacks: 1, shadowMismatches: 3, remoteCalls: 0 });
    expect(by['decide']).toMatchObject({ verbCalls: 1, verbFallbacks: 0, shadowMismatches: 0, remoteCalls: 0 });
    expect(by['collect']).toMatchObject({ verbCalls: 0, verbFallbacks: 0, shadowMismatches: 0 });
    expect(by['decide']).not.toHaveProperty('remoteCallMs');
    // A fresh measure starts from zero.
    const again = await recorder.measure(async () => {});
    expect(again.timing?.phases.every((p) => p.verbCalls === 0 && p.remoteCalls === 0)).toBe(true);
  });

  it('noteVerbCall finisher records the duration once and leaves remoteCalls at zero', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        const finish = noteVerbCall();
        clock.advance(30);
        finish();
        clock.advance(70);
        finish();
      });
    });
    const gatePoll = timing?.phases.find((p) => p.phase === 'gate-poll');
    expect(gatePoll?.remoteCallMs).toEqual({ sumMs: 30, p50Ms: 30, maxMs: 30 });
    expect(gatePoll?.verbCalls).toBe(1);
    expect(gatePoll?.remoteCalls).toBe(0);
  });

  it('noteVerbCall counts the call but records no duration when the clock throws on the start read', async () => {
    const clock = fakeClock();
    let calls = 0;
    const recorder = new PassPhaseRecorder(() => {
      calls += 1;
      if (calls === 3) {
        throw new Error('clock');
      }
      return clock.now();
    });
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        const finish = noteVerbCall();
        expect(() => finish()).not.toThrow();
      });
    });
    const gatePoll = timing?.phases.find((p) => p.phase === 'gate-poll');
    expect(gatePoll?.verbCalls).toBe(1);
    expect('remoteCallMs' in (gatePoll ?? {})).toBe(false);
  });

  it('noteVerbCall records nothing when the clock throws on the finish read', async () => {
    const clock = fakeClock();
    let calls = 0;
    const recorder = new PassPhaseRecorder(() => {
      calls += 1;
      if (calls === 4) {
        throw new Error('clock');
      }
      return clock.now();
    });
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        const finish = noteVerbCall();
        expect(() => finish()).not.toThrow();
      });
    });
    const gatePoll = timing?.phases.find((p) => p.phase === 'gate-poll');
    expect(gatePoll?.verbCalls).toBe(1);
    expect('remoteCallMs' in (gatePoll ?? {})).toBe(false);
  });

  it('noteVerbCall, noteVerbFallback and noteShadowMismatch never throw or alter a phase error', async () => {
    const recorder = new PassPhaseRecorder(() => 0);
    const spy = vi.spyOn(AsyncLocalStorage.prototype, 'getStore');
    const failure = new Error('phase failed');
    let counted: ReturnType<typeof recorder.timing> = null;
    try {
      await expect(
        recorder.measure(async () => {
          await recorder.inPhase('collect', async () => {
            spy.mockImplementationOnce(() => {
              throw new Error('als');
            });
            expect(() => noteVerbCall()).not.toThrow();
            spy.mockImplementationOnce(() => {
              throw new Error('als');
            });
            expect(() => noteVerbFallback()).not.toThrow();
            spy.mockImplementationOnce(() => {
              throw new Error('als');
            });
            expect(() => noteShadowMismatch()).not.toThrow();
            noteVerbCall();
            counted = recorder.timing();
            throw failure;
          });
        }),
      ).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }
    const collect = (counted as ReturnType<typeof recorder.timing>)?.phases.find((p) => p.phase === 'collect');
    expect(collect).toMatchObject({ verbCalls: 1, verbFallbacks: 0, shadowMismatches: 0 });
  });
});
