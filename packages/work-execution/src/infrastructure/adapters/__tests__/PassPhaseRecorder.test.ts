import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONDUCTOR_PASS_PHASES, conductorPassTimingOf, readConductorPassTiming } from '../../../domain/conductor-pass-timing.js';
import { PassMetrics, PASS_METRICS_FILE_NAME } from '../PassMetrics.helper.js';
import { PassPhaseRecorder, inCurrentPhase, inGatePollSource, instrumentPort, noteForgeCall, noteLockWait, noteRemoteCall, noteShadowMismatch, noteStateRead, noteStateWrite, noteVerbCall, noteVerbFallback, timeLockWait, timeStateWrite } from '../PassPhaseRecorder.adapter.js';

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

describe('state writes, lock waits and per-phase state time', () => {
  it('per-phase stateReadMs, stateWriteMs and lockWaitMs sum to the pass totals', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const spend = (note: (file: 'attempts' | 'lane-runs') => () => void, file: 'attempts' | 'lane-runs', ms: number): void => {
      const finish = note(file);
      clock.advance(ms);
      finish();
    };
    const { timing } = await recorder.measure(async () => {
      spend(noteStateRead, 'attempts', 1);
      await recorder.inPhase('gate-poll', async () => {
        spend(noteLockWait, 'attempts', 20);
        spend(noteStateRead, 'attempts', 3);
        spend(noteStateWrite, 'attempts', 50);
      });
      await recorder.inPhase('collect', async () => {
        spend(noteLockWait, 'lane-runs', 4);
        spend(noteStateWrite, 'lane-runs', 6);
      });
    });
    const phase = (name: string) => timing?.phases.find((p) => p.phase === name);
    expect(phase('decide')).toMatchObject({ stateReadMs: 1 });
    expect(phase('gate-poll')).toMatchObject({ stateReadMs: 3, stateWriteMs: 50, lockWaitMs: 20 });
    expect(phase('collect')).toMatchObject({ stateWriteMs: 6, lockWaitMs: 4 });
    expect('stateReadMs' in (phase('collect') ?? {})).toBe(false);
    const total = (list: readonly { totalMs: number }[] | undefined) => (list ?? []).reduce((sum, entry) => sum + entry.totalMs, 0);
    const perPhase = (key: 'stateReadMs' | 'stateWriteMs' | 'lockWaitMs') =>
      (timing?.phases ?? []).reduce((sum, p) => sum + (p[key] ?? 0), 0);
    expect(timing?.stateReads).toEqual([{ file: 'attempts', count: 2, totalMs: 4 }]);
    expect(perPhase('stateReadMs')).toBe(total(timing?.stateReads));
    expect(timing?.stateWrites).toEqual([{ file: 'attempts', count: 1, totalMs: 50 }, { file: 'lane-runs', count: 1, totalMs: 6 }]);
    expect(perPhase('stateWriteMs')).toBe(total(timing?.stateWrites));
    expect(timing?.lockWaits).toEqual([{ file: 'attempts', count: 1, totalMs: 20 }, { file: 'lane-runs', count: 1, totalMs: 4 }]);
    expect(perPhase('lockWaitMs')).toBe(total(timing?.lockWaits));
  });

  it('timeLockWait stops at acquisition, and counts the whole wait when the lock was never taken', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { result, timing } = await recorder.measure(async () => {
      const value = await timeLockWait('attempts', async (acquired) => {
        clock.advance(5);
        acquired();
        clock.advance(100);
        return 'done';
      });
      await expect(timeLockWait('lane-runs', async () => {
        clock.advance(8);
        throw new Error('lock timeout');
      })).rejects.toThrow('lock timeout');
      return value;
    });
    expect(result).toBe('done');
    expect(timing?.lockWaits).toEqual([{ file: 'attempts', count: 1, totalMs: 5 }, { file: 'lane-runs', count: 1, totalMs: 8 }]);
  });

  it('timeStateWrite keeps the result and the error, inside a pass, outside one and with a throwing clock', async () => {
    let reads = 0;
    const brokenLater = new PassPhaseRecorder(() => {
      reads += 1;
      if (reads === 3) {
        throw new Error('clock');
      }
      return 0;
    });
    const { result, timing } = await brokenLater.measure(() => timeStateWrite('attempts', async () => 7));
    expect(result).toBe(7);
    expect('stateWrites' in (timing ?? {})).toBe(false);
    await expect(timeStateWrite('attempts', async () => 8)).resolves.toBe(8);
    const clock = fakeClock();
    const failing = await new PassPhaseRecorder(clock.now).measure(async () => {
      await expect(timeStateWrite('attempts', async () => {
        clock.advance(2);
        throw new Error('disk full');
      })).rejects.toThrow('disk full');
    });
    expect(failing.timing?.stateWrites).toEqual([{ file: 'attempts', count: 1, totalMs: 2 }]);
  });

  it('starts every pass from zero writes and lock waits', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    await recorder.measure(async () => {
      noteStateWrite('attempts')();
      noteLockWait('attempts')();
    });
    const { timing } = await recorder.measure(async () => undefined);
    expect('stateWrites' in (timing ?? {})).toBe(false);
    expect('lockWaits' in (timing ?? {})).toBe(false);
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

describe('inGatePollSource', () => {
  it('attributes remote calls and elapsed ms to all four sources in declared order', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        // Called out of declaration order; the record is still in order.
        await inGatePollSource('receipt-reads', async () => {
          clock.advance(8);
        });
        await inGatePollSource('brief-manifest-reread', async () => {
          noteRemoteCall();
          clock.advance(120);
        });
        await inGatePollSource('diff-predicate', async () => {
          clock.advance(200);
        });
        await inGatePollSource('batched-status', async () => {
          noteRemoteCall();
          noteRemoteCall();
          clock.advance(30);
        });
      });
    });
    expect(timing?.gatePollSources).toEqual([
      { source: 'brief-manifest-reread', remoteCalls: 1, ms: 120 },
      { source: 'batched-status', remoteCalls: 2, ms: 30 },
      { source: 'diff-predicate', remoteCalls: 0, ms: 200 },
      { source: 'receipt-reads', remoteCalls: 0, ms: 8 },
    ]);
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['gate-poll']).toMatchObject({ remoteCalls: 3 });
  });

  it('rounds fractional clock ms so the timing still carries the sources', async () => {
    let t = 0;
    const recorder = new PassPhaseRecorder(() => t);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        await inGatePollSource('batched-status', async () => {
          noteRemoteCall();
          t += 10.4;
        });
      });
    });
    expect(timing?.gatePollSources).toEqual([{ source: 'batched-status', remoteCalls: 1, ms: 10 }]);
  });

  it('keeps diff-predicate attribution across a nested inCurrentPhase(diff-check)', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        await inGatePollSource('diff-predicate', async () => {
          await inCurrentPhase('diff-check', async () => {
            noteRemoteCall();
            clock.advance(50);
          });
        });
      });
    });
    expect(timing?.gatePollSources).toEqual([{ source: 'diff-predicate', remoteCalls: 1, ms: 50 }]);
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['diff-check']).toMatchObject({ ms: 50, remoteCalls: 1 });
  });

  it('records zero gate-poll calls and omits gatePollSources on an empty pass', async () => {
    const recorder = new PassPhaseRecorder(fakeClock().now);
    const { timing } = await recorder.measure(async () => {});
    expect(timing).not.toBeNull();
    expect(timing?.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ ms: 0, remoteCalls: 0 });
    expect('gatePollSources' in (timing ?? {})).toBe(false);
  });

  it('starts every pass from zero gate-poll source accumulation', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        await inGatePollSource('batched-status', async () => {
          noteRemoteCall();
          clock.advance(20);
        });
      });
    });
    const second = await recorder.measure(async () => {});
    expect(second.timing?.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ ms: 0, remoteCalls: 0 });
    expect('gatePollSources' in (second.timing ?? {})).toBe(false);
  });

  it('is a no-op outside gate-poll and survives a throwing clock', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    // Outside a pass: fn runs unchanged and nothing is recorded.
    await expect(inGatePollSource('receipt-reads', async () => 'outside')).resolves.toBe('outside');
    // Inside a pass but outside the gate-poll phase: fn runs unchanged, its
    // calls stay out of every source, and nothing is recorded.
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('collect', async () => {
        await expect(
          inGatePollSource('receipt-reads', async () => {
            noteRemoteCall();
            clock.advance(10);
            return 'collect';
          }),
        ).resolves.toBe('collect');
      });
    });
    expect(timing?.phases.find((p) => p.phase === 'collect')).toMatchObject({ ms: 10, remoteCalls: 1 });
    expect('gatePollSources' in (timing ?? {})).toBe(false);

    // A throwing clock on the source's own reads: fn still runs and resolves,
    // nothing is recorded and nothing throws.
    const throwing = new PassPhaseRecorder(clock.now);
    const nowSpy = vi.spyOn(throwing, 'nowMs');
    await expect(
      throwing.measure(async () => {
        await throwing.inPhase('gate-poll', async () => {
          nowSpy.mockImplementation(() => {
            throw new Error('clock');
          });
          await expect(inGatePollSource('receipt-reads', async () => 'inside')).resolves.toBe('inside');
        });
      }),
    ).resolves.toBeDefined();
    expect('gatePollSources' in (throwing.timing() ?? {})).toBe(false);
  });

  it('records elapsed time and rethrows when the source callback fails', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const boom = new Error('boom');
    const run = recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        await inGatePollSource('receipt-reads', async () => {
          const finish = noteRemoteCall();
          clock.advance(45);
          finish();
          throw boom;
        });
      });
    });
    await expect(run).rejects.toBe(boom);
    // The recorder's accumulators survive the rejected pass, so the timing
    // still shows the elapsed source time and the started remote call.
    const timing = recorder.timing();
    expect(timing?.gatePollSources).toEqual([{ source: 'receipt-reads', remoteCalls: 1, ms: 45 }]);
  });

  it('records elapsed time and rethrows when the source callback throws synchronously', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    const boom = new Error('boom');
    // A synchronous throw leaves `context.run` before any Promise exists, so
    // the recording must happen on that path too.
    const syncThrow = (() => {
      clock.advance(30);
      throw boom;
    }) as () => Promise<never>;
    let caught: unknown;
    await recorder.measure(async () => {
      await recorder.inPhase('gate-poll', async () => {
        caught = await inGatePollSource('brief-manifest-reread', syncThrow).catch((error) => error);
      });
    });
    expect(caught).toBe(boom);
    expect(recorder.timing()?.gatePollSources).toEqual([{ source: 'brief-manifest-reread', remoteCalls: 0, ms: 30 }]);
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

describe('the GitHub command count of a pass', () => {
  /** The stored shape of a timing record, as the JSON reader sees it. */
  type StoredTiming = { durationMs: number; phases: Array<Record<string, unknown>> };

  const storedOf = (timing: unknown): StoredTiming => JSON.parse(JSON.stringify(timing)) as StoredTiming;

  const storedPhase = (stored: StoredTiming, phase: string): Record<string, unknown> =>
    stored.phases.find((p) => p.phase === phase) as Record<string, unknown>;

  const readPhase = (timing: ReturnType<typeof readConductorPassTiming>, phase: string): Record<string, unknown> =>
    (timing?.phases.find((p) => p.phase === phase) ?? {}) as unknown as Record<string, unknown>;

  it('counts a GitHub command in the active phase and nothing outside a pass', async () => {
    const clock = fakeClock();
    const recorder = new PassPhaseRecorder(clock.now);
    // Outside a pass: the call records nothing and never throws.
    expect(() => noteForgeCall()).not.toThrow();
    const { timing } = await recorder.measure(async () => {
      noteForgeCall();
      await recorder.inPhase('pr-ops', async () => {
        noteForgeCall();
        noteForgeCall();
      });
    });
    const by = Object.fromEntries((timing?.phases ?? []).map((p) => [p.phase, p]));
    expect(by['pr-ops']?.forgeCalls).toBe(2);
    expect(by['decide']?.forgeCalls).toBe(1);
    // A phase that started no GitHub command carries no count at all.
    expect('forgeCalls' in (by['collect'] ?? {})).toBe(false);
    // A command started after the pass counts nothing either.
    expect(() => noteForgeCall()).not.toThrow();
    const after = recorder.timing();
    expect(after?.phases.find((p) => p.phase === 'pr-ops')?.forgeCalls).toBe(2);
    expect(after?.phases.find((p) => p.phase === 'decide')?.forgeCalls).toBe(1);
  });

  it('leaves a timing without GitHub commands as it was', async () => {
    const timing = conductorPassTimingOf(1000, { 'gate-poll': { ms: 400, remoteCalls: 2 } })!;
    // Byte for byte the record of a pass without GitHub commands: no phase
    // carries the new field.
    expect(JSON.stringify(timing)).toBe(
      '{"durationMs":1000,"phases":[' +
        '{"phase":"decide","ms":600,"remoteCalls":0,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0},' +
        '{"phase":"gate-poll","ms":400,"remoteCalls":2,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0},' +
        '{"phase":"diff-check","ms":0,"remoteCalls":0,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0},' +
        '{"phase":"pr-ops","ms":0,"remoteCalls":0,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0},' +
        '{"phase":"collect","ms":0,"remoteCalls":0,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0},' +
        '{"phase":"remote-probe","ms":0,"remoteCalls":0,"verbCalls":0,"verbFallbacks":0,"shadowMismatches":0}' +
        ']}',
    );
    // The stored read of that record adds nothing to it either.
    expect(JSON.stringify(readConductorPassTiming(JSON.parse(JSON.stringify(timing))))).toBe(JSON.stringify(timing));
    // A live reading that carries the count as 0 leaves the field out too.
    const withZero = conductorPassTimingOf(1000, { 'gate-poll': { ms: 400, remoteCalls: 2, forgeCalls: 0 } })!;
    expect(JSON.stringify(withZero)).toBe(JSON.stringify(timing));
    // A pass that did start a GitHub command differs from that record in the
    // count alone, so the counter is neither a constant nor an identity.
    const withCommand = conductorPassTimingOf(1000, { 'gate-poll': { ms: 400, remoteCalls: 2, forgeCalls: 1 } })!;
    const gatePoll = withCommand.phases.find((p) => p.phase === 'gate-poll');
    expect(gatePoll?.forgeCalls).toBe(1);
    expect({ ...gatePoll, forgeCalls: undefined }).toEqual(timing.phases.find((p) => p.phase === 'gate-poll'));
    // A recorded pass that started no GitHub command carries the count nowhere.
    const recorder = new PassPhaseRecorder(fakeClock().now);
    const { timing: recorded } = await recorder.measure(async () => {
      await recorder.inPhase('pr-ops', async () => {
        noteRemoteCall();
      });
    });
    expect(JSON.stringify(recorded)).not.toContain('forgeCalls');
  });

  it('round-trips the GitHub command count and drops an unreadable one alone', () => {
    const timing = conductorPassTimingOf(2000, { 'gate-poll': { ms: 500, remoteCalls: 2, forgeCalls: 3 } })!;
    const read = readConductorPassTiming(JSON.parse(JSON.stringify(timing)));
    expect(read).toEqual(timing);
    expect(read?.phases.find((p) => p.phase === 'gate-poll')?.forgeCalls).toBe(3);
    // A phase that started no GitHub command keeps the field absent.
    expect('forgeCalls' in readPhase(read, 'decide')).toBe(false);
    // An unreadable count costs only itself: the timing and the record stay.
    const stored = storedOf(timing);
    storedPhase(stored, 'gate-poll').forgeCalls = null;
    const afterNull = readConductorPassTiming(stored);
    expect(afterNull).not.toBeNull();
    expect('forgeCalls' in readPhase(afterNull, 'gate-poll')).toBe(false);
    expect(afterNull?.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ ms: 500, remoteCalls: 2 });
    expect(afterNull?.durationMs).toBe(2000);
  });

  it('renders the GitHub command counter for every phase', () => {
    const metrics = new PassMetrics();
    metrics.observe(conductorPassTimingOf(1000, { 'gate-poll': { ms: 100, remoteCalls: 1, forgeCalls: 4 } })!);
    metrics.observe(conductorPassTimingOf(1000, { 'gate-poll': { ms: 100, remoteCalls: 1, forgeCalls: 3 } })!);
    metrics.observe(conductorPassTimingOf(1000, { 'pr-ops': { ms: 100, remoteCalls: 1, forgeCalls: 2 } })!);
    const text = metrics.render();
    for (const phase of CONDUCTOR_PASS_PHASES) {
      expect(text).toContain(`forge_calls_total{phase="${phase}"} `);
    }
    // The counter sums the passes, as a counter from process start does.
    expect(text).toContain('forge_calls_total{phase="gate-poll"} 7');
    expect(text).toContain('forge_calls_total{phase="pr-ops"} 2');
    // A phase that started no GitHub command reads 0, never a missing line.
    expect(text).toContain('forge_calls_total{phase="collect"} 0');
  });

  it('keeps the timing when a count is over the cap and drops the count alone', () => {
    // Typed result: the timing, never a named error.
    const stored = storedOf(conductorPassTimingOf(2000, { 'gate-poll': { ms: 500, remoteCalls: 2 } })!);
    storedPhase(stored, 'gate-poll').forgeCalls = 1_000_000_001;
    const overCap = readConductorPassTiming(stored);
    expect(overCap).not.toBeNull();
    expect('forgeCalls' in readPhase(overCap, 'gate-poll')).toBe(false);
    expect(overCap?.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ ms: 500, remoteCalls: 2 });
    // The cap itself is a count and is kept.
    storedPhase(stored, 'gate-poll').forgeCalls = 1_000_000_000;
    expect(readConductorPassTiming(stored)?.phases.find((p) => p.phase === 'gate-poll')?.forgeCalls).toBe(1_000_000_000);
  });

  const unreadableCounts: [string, unknown][] = [
    ['a null count', null],
    ['a negative count', -1],
    ['a fractional count', 1.5],
    ['a string count', '3'],
    ['a boolean count', true],
    ['an array count', [1, 2]],
    ['an array-like count', { length: 1, 0: 1 }],
  ];

  it.each(unreadableCounts)('drops %s and keeps the timing', (_name, badForgeCalls) => {
    // Typed result: the timing, never a named error.
    const stored = storedOf(conductorPassTimingOf(2000, { 'gate-poll': { ms: 500, remoteCalls: 2, forgeCalls: 3 } })!);
    storedPhase(stored, 'gate-poll').forgeCalls = badForgeCalls;
    const read = readConductorPassTiming(stored);
    expect(read).not.toBeNull();
    expect('forgeCalls' in readPhase(read, 'gate-poll')).toBe(false);
    expect(read?.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ ms: 500, remoteCalls: 2 });
    expect(read?.durationMs).toBe(2000);
  });

  it('ignores an unknown key of a phase', () => {
    // Typed result: the timing without the unknown key, never a named error.
    const timing = conductorPassTimingOf(2000, { 'gate-poll': { ms: 500, remoteCalls: 2 } })!;
    const stored = storedOf(timing);
    storedPhase(stored, 'gate-poll').unknownKey = 'ignored';
    const read = readConductorPassTiming(stored);
    expect(read).toEqual(timing);
    expect('unknownKey' in readPhase(read, 'gate-poll')).toBe(false);
  });

  it('never uses the reserved keys and reads the same timing', () => {
    // Typed result: the same timing, never a named error.
    const timing = conductorPassTimingOf(2000, { 'gate-poll': { ms: 500, remoteCalls: 2 } })!;
    const stored = storedOf(timing);
    const phase = storedPhase(stored, 'gate-poll');
    // `__proto__` is defined, never assigned: an assignment would change the
    // prototype instead of adding a key.
    Object.defineProperty(phase, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    phase['constructor'] = { polluted: true };
    phase['prototype'] = { polluted: true };
    const read = readConductorPassTiming(stored);
    expect(read).toEqual(timing);
    const readGatePoll = readPhase(read, 'gate-poll');
    expect(Object.hasOwn(readGatePoll, '__proto__')).toBe(false);
    expect(Object.hasOwn(readGatePoll, 'constructor')).toBe(false);
    expect(Object.hasOwn(readGatePoll, 'prototype')).toBe(false);
    expect(Object.getPrototypeOf(readGatePoll)).toBe(Object.prototype);
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });
});
