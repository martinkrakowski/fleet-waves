// HSD9: the gate read poll and listing over typed verbs, against a host agent executor whose verb and
// ssh calls are scripted. The ssh answers are the helper's own scripts' output lines.

import { createHmac } from 'node:crypto';

import type { JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it, vi } from 'vitest';

import type { CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, type DetachedPollRequest } from '../DetachedGateJobs.helper.js';
import { sshOrHostdExecutor } from '../ExecutorSelector.adapter.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import type { HostVerbResult, HostdMode } from '../HostVerbs.helper.js';
import { PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';

const HASH = 'a'.repeat(24);
const JOB = `${HASH}-c1`;
const KEY = 'b'.repeat(64);
const RUN_ID = 'c'.repeat(64);
const NOW_MS = 2_000_000 * 1000;

const sshOk = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const mac = (code: number, ended: number): string =>
  createHmac('sha256', KEY).update(`${JOB}|${code}|${ended}`).digest('hex');

function request(over: Partial<DetachedPollRequest> = {}): DetachedPollRequest {
  return { jobRef: JOB, mode: 'read', key: KEY, timeoutMs: 60_000, argv: ['true'], maxOutputBytes: 1000, ...over };
}

const poll = (over: Partial<JsonObject>): HostVerbResult => ({
  ok: true,
  result: { state: 'RUNNING', start: 1_999_000, deadline: 2_001_000, code: null, ended: null, mac: null, ...over },
});
const refusal = (code: 'not-registered' | 'path-refused' | 'invalid-args' | 'internal'): HostVerbResult => ({
  ok: false,
  kind: 'refusal',
  code,
});
const transport: HostVerbResult = { ok: false, kind: 'transport', reason: 'down' };
const entry = (over: Partial<JsonObject> = {}): JsonObject => ({
  jobRef: JOB,
  state: 'running',
  start: 1_999_000,
  deadline: 2_001_000,
  runId: RUN_ID,
  ...over,
});

interface Setup {
  readonly jobs: DetachedGateJobs;
  readonly executor: HostdExecutor;
  readonly verb: ReturnType<typeof vi.fn>;
  readonly ssh: ReturnType<typeof vi.fn>;
  readonly measure: <T>(work: () => Promise<T>) => Promise<{ value: T; fallbacks: number; mismatches: number }>;
}

function setup(
  mode: HostdMode | undefined,
  verbAnswer: HostVerbResult | (() => HostVerbResult),
  sshAnswer: string | CommandRunResult = 'RUNNING 1999000 2001000',
  root?: string,
): Setup {
  const executor = new HostdExecutor({ host: 'runner', ...(mode === undefined ? {} : { mode }) });
  const verb = vi.fn(async () => (typeof verbAnswer === 'function' ? verbAnswer() : verbAnswer));
  const ssh = vi.fn(async (argv: readonly string[]) => {
    if (argv.includes('fleet-gate-list')) return sshOk('');
    return typeof sshAnswer === 'string' ? sshOk(sshAnswer) : sshAnswer;
  });
  executor.verb = verb as unknown as HostdExecutor['verb'];
  executor.run = ssh as unknown as HostdExecutor['run'];
  const jobs = new DetachedGateJobs(executor, { nowMs: () => NOW_MS, ...(root === undefined ? {} : { root }) });
  const measure = async <T,>(work: () => Promise<T>) => {
    const { result, timing } = await new PassPhaseRecorder(() => 0).measure(async () => {
      const value = await work();
      await new Promise((resolve) => setImmediate(resolve)); // a shadow comparison lands after the ssh answer
      return value;
    });
    const decide = timing?.phases.find((p) => p.phase === 'decide');
    return { value: result, fallbacks: decide?.verbFallbacks ?? 0, mismatches: decide?.shadowMismatches ?? 0 };
  };
  return { jobs, executor, verb, ssh, measure };
}

describe('sshOrHostdExecutor mode', () => {
  it('sshOrHostdExecutor passes shadow and on through as the executor mode', () => {
    for (const mode of ['shadow', 'on'] as const) {
      const executor = sshOrHostdExecutor('runner', { mode });
      expect(executor).toBeInstanceOf(HostdExecutor);
      expect((executor as HostdExecutor).mode).toBe(mode);
    }
    expect(new HostdExecutor({ host: 'runner' }).mode).toBe('shadow');
  });
});

describe('plain executors and custom roots', () => {
  it('plain ssh executor issues the exact poll and listJobs scripts without verb calls', async () => {
    const run = vi.fn(async () => sshOk('RUNNING 1 2'));
    const jobs = new DetachedGateJobs({ run } as never);
    expect(await jobs.poll(request())).toMatchObject({ state: 'running' });
    expect(run).toHaveBeenCalledTimes(1);
    const run2 = vi.fn(async () => sshOk(''));
    expect(await new DetachedGateJobs({ run: run2 } as never).listJobs()).toEqual({ ok: true, jobs: [] });
    expect(run2).toHaveBeenCalledTimes(1);
  });

  it('a custom root never calls a verb', async () => {
    const s = setup('on', poll({}), 'RUNNING 1999000 2001000', '/custom');
    expect(await s.jobs.poll(request())).toMatchObject({ state: 'running' });
    expect(await s.jobs.listJobs()).toEqual({ ok: true, jobs: [] });
    expect(s.verb).not.toHaveBeenCalled();
    expect(s.ssh).toHaveBeenCalledTimes(2);
  });

  it('in mode on, poll in start mode still goes over ssh', async () => {
    const s = setup('on', poll({}), 'RUNNING 1999000 2001000');
    await s.jobs.poll(request({ mode: 'start' }));
    expect(s.verb).not.toHaveBeenCalled();
    expect(s.ssh).toHaveBeenCalledTimes(1);
  });
});

describe('listJobs over the verb', () => {
  it('in mode on, a listing is answered by the verb with no ssh call', async () => {
    const s = setup('on', { ok: true, result: { entries: [entry(), entry({ jobRef: `${HASH}-install`, runId: null })], truncated: false, skipped: 0 } });
    expect(await s.jobs.listJobs({ keyHashes: [HASH] })).toEqual({
      ok: true,
      jobs: [
        { jobRef: JOB, state: 'running', startedAtSec: 1_999_000, deadlineSec: 2_001_000, runId: RUN_ID },
        { jobRef: `${HASH}-install`, state: 'running', startedAtSec: 1_999_000, deadlineSec: 2_001_000, runId: null },
      ],
    });
    expect(s.verb).toHaveBeenCalledWith('gate.list', { prefixes: [HASH] });
    expect(s.ssh).not.toHaveBeenCalled();
  });

  it('in mode on, a listing without the truncated flag is unknown and read over ssh', async () => {
    const s = setup('on', { ok: true, result: { entries: [] } });
    const list = await s.measure(() => s.jobs.listJobs());
    expect(list).toMatchObject({ value: { ok: true, jobs: [] }, fallbacks: 1 });
    expect(s.ssh).toHaveBeenCalledTimes(1);
  });

  it('in mode on, a transport failure of read poll or listJobs falls back to ssh and counts one fallback', async () => {
    const s = setup('on', transport, 'RUNNING 1999000 2001000');
    const list = await s.measure(() => s.jobs.listJobs());
    expect(list).toMatchObject({ value: { ok: true, jobs: [] }, fallbacks: 1 });
    const polled = await s.measure(() => s.jobs.poll(request()));
    expect(polled).toMatchObject({ value: { state: 'running' }, fallbacks: 1 });
    expect(s.ssh).toHaveBeenCalledTimes(2);
  });

  it('in mode on, not-registered and path-refused typed refusals are handled consistently and make no ssh call', async () => {
    for (const code of ['not-registered', 'path-refused', 'invalid-args'] as const) {
      const s = setup('on', refusal(code));
      const list = await s.measure(() => s.jobs.listJobs());
      const polled = await s.measure(() => s.jobs.poll(request()));
      expect(list).toMatchObject({ value: { ok: false }, fallbacks: 0 });
      expect(polled.value).toMatchObject({
        state: 'unreachable',
        run: { exitCode: null, errorCode: 'spawn-error', error: `gate job poll refused by host agent: ${code}` },
      });
      expect(polled.fallbacks).toBe(0);
      expect(s.ssh).not.toHaveBeenCalled();
    }
  });

  it('malformed, null, throwing-getter, Proxy, and over-cap verb results are refused without throwing', async () => {
    const throwing = {
      get entries(): never {
        throw new Error('trapped');
      },
    };
    const hole = [entry()];
    hole.length = 2;
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      { entries: 'x' },
      throwing,
      new Proxy({ entries: [] }, { get: () => { throw new Error('trapped'); } }),
      { entries: hole },
      { entries: Array.from({ length: 513 }, () => entry()) },
      { entries: Array.from({ length: 512 }, () => entry()) },
      { entries: [entry({ jobRef: 'x' })] },
      { entries: [entry({ runId: 'short' })] },
      { entries: [entry({ start: 1e12 })] },
      { entries: [entry({ deadline: 1e12 })] },
    ];
    for (const result of bad) {
      const s = setup('on', { ok: true, result } as HostVerbResult);
      const list = await s.measure(() => s.jobs.listJobs());
      expect(list).toMatchObject({ value: { ok: true, jobs: [] }, fallbacks: 1 });
      expect(s.ssh).toHaveBeenCalledTimes(1);
    }
    for (const result of [null, { state: 'FINISHED' }, poll({ start: 1e12 }).ok ? { state: 'RUNNING', start: 1e12, deadline: 1, code: null, ended: null, mac: null } : null]) {
      const s = setup('on', { ok: true, result } as HostVerbResult);
      const polled = await s.measure(() => s.jobs.poll(request()));
      expect(polled).toMatchObject({ value: { state: 'running' }, fallbacks: 1 });
    }
    const thrown = setup('on', () => {
      throw new Error('boom');
    });
    expect(await thrown.jobs.listJobs()).toEqual({ ok: true, jobs: [] });
  });

  it('in mode shadow, poll returns the ssh answer promptly when the verb never resolves', async () => {
    vi.useFakeTimers();
    try {
      const s = setup('shadow', poll({}), 'RUNNING 1999000 2001000');
      s.verb.mockImplementation(() => new Promise(() => undefined));
      const order: string[] = [];
      s.ssh.mockImplementation(async () => {
        order.push('ssh');
        return sshOk('RUNNING 1999000 2001000');
      });
      s.verb.mockImplementation(() => {
        order.push('verb');
        return new Promise(() => undefined);
      });
      const pending = s.jobs.poll(request());
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toMatchObject({ state: 'running' });
      expect(order).toEqual(['ssh', 'verb']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('in mode shadow, a differing verb state or listing counts one mismatch and ssh answers', async () => {
    const differing = setup('shadow', { ok: true, result: { entries: [entry()], truncated: false, skipped: 0 } });
    const a = await differing.measure(() => differing.jobs.listJobs());
    expect(a).toMatchObject({ value: { ok: true, jobs: [] }, mismatches: 1 });
    const same = setup('shadow', { ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    expect(await same.measure(() => same.jobs.listJobs())).toMatchObject({ mismatches: 0 });
    const refused = setup('shadow', refusal('internal'));
    expect(await refused.measure(() => refused.jobs.listJobs())).toMatchObject({ mismatches: 1 });

    const p = setup('shadow', poll({ state: 'DIED' }), 'RUNNING 1999000 2001000');
    expect(await p.measure(() => p.jobs.poll(request()))).toMatchObject({ value: { state: 'running' }, mismatches: 1 });
    const q = setup('shadow', poll({}), 'RUNNING 1999000 2001000');
    expect(await q.measure(() => q.jobs.poll(request()))).toMatchObject({ value: { state: 'running' }, mismatches: 0 });
    expect(q.ssh).toHaveBeenCalledTimes(1);
  });
});

describe('poll over the verb', () => {
  it('in mode on, a running job is answered by the verb with no ssh call', async () => {
    const s = setup('on', poll({}));
    expect(await s.jobs.poll(request())).toEqual({ state: 'running', startedAtMs: 1_999_000_000, deadlineMs: 2_001_000_000 });
    expect(s.verb).toHaveBeenCalledWith('gate.poll', { jobRef: JOB });
    expect(s.ssh).not.toHaveBeenCalled();
  });

  it('in mode on, RUNNING past deadline triggers one ssh read poll', async () => {
    const s = setup('on', poll({ deadline: 1_999_999 }), 'RUNNING 1999000 1999999');
    const polled = await s.measure(() => s.jobs.poll(request()));
    expect(polled).toMatchObject({ value: { state: 'running' }, fallbacks: 0 });
    expect(s.ssh).toHaveBeenCalledTimes(1);
  });

  it('in mode on, a TIMEOUT answer runs the ssh read path so ssh kills the job', async () => {
    const s = setup('on', poll({ state: 'TIMEOUT' }), 'TIMEOUT 1999000 2001000');
    const polled = await s.measure(() => s.jobs.poll(request()));
    expect(polled.value).toMatchObject({ state: 'done', run: { errorCode: 'timeout' } });
    expect(polled.fallbacks).toBe(0);
    const poller = s.ssh.mock.calls.filter((c) => (c as unknown[][])[0]?.includes('fleet-gate-poll'));
    expect(poller).toHaveLength(1);
  });

  it('in mode on, an internal refusal runs one ssh read poll and is not a fallback', async () => {
    const s = setup('on', refusal('internal'), 'DIED 1999000 2001000');
    const polled = await s.measure(() => s.jobs.poll(request()));
    expect(polled.value).toMatchObject({ state: 'done', run: { errorCode: 'spawn-error' } });
    expect(polled.fallbacks).toBe(0);
  });

  it('in mode on, a FINISHED answer with a missing or wrong MAC is an unknown run, never a pass', async () => {
    const good = mac(0, 2_000_500);
    for (const m of [null, 'f'.repeat(64)]) {
      const s = setup('on', poll({ state: 'FINISHED', code: 0, ended: 2_000_500, mac: m }));
      expect(await s.jobs.poll(request())).toMatchObject({
        state: 'done',
        run: { exitCode: null, errorCode: 'spawn-error', error: 'gate job result is not authenticated' },
      });
    }
    const ok = setup('on', poll({ state: 'FINISHED', code: 0, ended: 2_000_500, mac: good }));
    expect(await ok.jobs.poll(request())).toMatchObject({ state: 'done', run: { exitCode: 0 }, elapsedMs: 1_500_000 });
    const noCode = setup('on', poll({ state: 'FINISHED', code: null, ended: null, mac: good }));
    expect(await noCode.jobs.poll(request())).toMatchObject({ state: 'unreachable' });
  });

  it('in mode on, DIED, LOST, ERROR, EXISTS, NOTOOLS and missing timestamps map to typed results', async () => {
    const died = setup('on', poll({ state: 'DIED' }));
    expect(await died.jobs.poll(request())).toMatchObject({ state: 'done', run: { errorCode: 'spawn-error', error: 'gate job ended without an exit code' } });
    // A lost verb answer is confirmed over the script path before it is believed (a sequence command that has no
    // directory yet is unknown to the agent); the script says lost too, so the result is the same.
    const lost = setup('on', poll({ state: 'LOST', start: null, deadline: null }), 'LOST');
    expect(await lost.jobs.poll(request())).toMatchObject({ state: 'done', run: { error: 'gate job record is gone from the host' } });
    expect(lost.ssh).toHaveBeenCalledTimes(1);
    for (const over of [{ state: 'ERROR' }, { state: 'EXISTS' }, { state: 'NOTOOLS' }, { start: null }, { deadline: null }]) {
      const s = setup('on', poll(over));
      expect(await s.jobs.poll(request())).toMatchObject({ state: 'unreachable' });
    }
  });

  it('in mode on, output overrun maps to max-buffer', async () => {
    const good = mac(0, 2_000_500);
    const s = setup('on', poll({ state: 'FINISHED', code: 0, ended: 2_000_500, mac: good }), sshOk('x'.repeat(2000)));
    expect(await s.jobs.poll(request())).toMatchObject({ state: 'done', run: { exitCode: null, errorCode: 'max-buffer' } });
  });

  it('the ssh branch keeps its EXISTS and NOTOOLS results', async () => {
    const s = setup('shadow', poll({}), 'EXISTS');
    expect(await s.jobs.poll(request())).toMatchObject({ state: 'done', run: { error: 'gate job directory already exists; refused' } });
  });
});
