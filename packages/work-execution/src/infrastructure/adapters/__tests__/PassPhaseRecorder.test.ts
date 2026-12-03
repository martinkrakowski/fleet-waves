import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { conductorPassTimingOf } from '../../../domain/conductor-pass-timing.js';
import { PassMetrics, PASS_METRICS_FILE_NAME } from '../PassMetrics.helper.js';
import { PassPhaseRecorder, inCurrentPhase, instrumentPort, noteRemoteCall } from '../PassPhaseRecorder.adapter.js';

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
