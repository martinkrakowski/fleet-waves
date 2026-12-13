// HSD9b: shadow comparisons run detached from the ssh answer, and a truncated or partial gate.list answer is
// never complete. The executor is a real HostdExecutor whose run and verb are spied, so nothing is spawned.

import { describe, expect, it, vi } from 'vitest';

import type { CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, type DetachedPollRequest } from './DetachedGateJobs.helper.js';
import { listGateJobsOverVerb } from './GateJobVerb.helper.js';
import { HostdExecutor } from './HostdExecutor.adapter.js';
import type { HostVerbResult, HostVerbs, HostdMode } from './HostVerbs.helper.js';
import { PassPhaseRecorder } from './PassPhaseRecorder.adapter.js';

const HASH = 'a'.repeat(24);
const JOB = `${HASH}-c1`;
const KEY = 'b'.repeat(64);
const sshOk = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const never = (): Promise<HostVerbResult> => new Promise(() => undefined);
const request: DetachedPollRequest = { jobRef: JOB, mode: 'read', key: KEY, timeoutMs: 60_000, argv: ['true'], maxOutputBytes: 1000 };
const listAnswer = (over: Record<string, unknown> = {}): HostVerbResult => ({
  ok: true,
  result: { entries: [], truncated: false, skipped: 0, ...over },
});
const late = (): Promise<string> => new Promise((r) => setTimeout(() => r('late'), 1000));

function setup(mode: HostdMode, verb: () => Promise<HostVerbResult>) {
  const executor = new HostdExecutor({ host: 'h', mode });
  const verbSpy = vi.spyOn(executor, 'verb').mockImplementation(verb);
  const runSpy = vi.spyOn(executor, 'run').mockImplementation(async () => sshOk('RUNNING 1999000 2001000'));
  return { jobs: new DetachedGateJobs(executor, { nowMs: () => 2_000_000_000 }), verbSpy, runSpy };
}

describe('shadow comparisons', () => {
  it('a stalled shadow verb does not delay the ssh answer', async () => {
    const s = setup('shadow', never);
    s.runSpy.mockImplementation(async () => sshOk(''));
    const result = await Promise.race([s.jobs.listJobs(), late()]);
    expect(result).toEqual({ ok: true, jobs: [] });
    expect(s.verbSpy).toHaveBeenCalledTimes(1);
  });

  it('a stalled shadow verb does not delay the ssh poll answer', async () => {
    const s = setup('shadow', never);
    const result = await Promise.race([s.jobs.poll(request), late()]);
    expect(result).toMatchObject({ state: 'running' });
    expect(s.verbSpy).toHaveBeenCalledTimes(1);
  });

  it('a shadow comparison is recorded when the verb lands after the ssh answer', async () => {
    let release: (v: HostVerbResult) => void = () => undefined;
    const s = setup('shadow', () => new Promise((r) => { release = r; }));
    const { result, timing } = await new PassPhaseRecorder(() => 0).measure(async () => {
      const answer = await s.jobs.poll(request);
      release({ ok: true, result: { state: 'DIED', start: 1, deadline: 2, code: null, ended: null, mac: null } });
      await new Promise((r) => setImmediate(r));
      return answer;
    });
    expect(result).toMatchObject({ state: 'running' });
    const decide = timing?.phases.find((p) => p.phase === 'decide');
    expect(decide?.shadowMismatches).toBe(1);
  });

  it('a shadow verb that throws never changes the ssh answer', async () => {
    const s = setup('shadow', async () => {
      throw new Error('boom');
    });
    s.runSpy.mockImplementation(async () => sshOk(''));
    const { result, timing } = await new PassPhaseRecorder(() => 0).measure(async () => {
      const answer = [await s.jobs.listJobs(), await s.jobs.poll(request)];
      await new Promise((r) => setImmediate(r));
      return answer;
    });
    expect(result[0]).toEqual({ ok: true, jobs: [] });
    expect(result[1]).toMatchObject({ state: 'unreachable' });
    expect(s.verbSpy).toHaveBeenCalledTimes(2);
    // A throwing verb is a failed comparison, counted once per verb (the listing and the poll), never an ssh change.
    expect(timing?.phases.find((p) => p.phase === 'decide')?.shadowMismatches).toBe(2);
  });

  it('at most four shadow comparisons are in flight', async () => {
    const s = setup('shadow', never);
    for (let i = 0; i < 4; i += 1) await s.jobs.poll(request);
    expect(s.verbSpy).toHaveBeenCalledTimes(4);
    await s.jobs.poll(request);
    expect(s.verbSpy).toHaveBeenCalledTimes(4);
  });
});

describe('shadow in-flight budget', () => {
  it('releases the budget when stalled verbs settle, so a later poll calls the verb again', async () => {
    const releases: Array<(v: HostVerbResult) => void> = [];
    const s = setup('shadow', () => new Promise((r) => { releases.push(r); }));
    for (let i = 0; i < 4; i += 1) await s.jobs.poll(request);
    await s.jobs.poll(request);
    expect(s.verbSpy).toHaveBeenCalledTimes(4); // the fifth was skipped while four were in flight
    expect(releases).toHaveLength(4);
    for (const release of releases) release({ ok: true, result: { state: 'RUNNING', start: 1, deadline: 2, code: null, ended: null, mac: null } });
    await new Promise((r) => setImmediate(r));
    await s.jobs.poll(request);
    expect(s.verbSpy).toHaveBeenCalledTimes(5);
  });
});

describe('truncated gate.list answers', () => {
  const verbsOf = (answer: HostVerbResult): HostVerbs => ({ mode: 'on', verb: async () => answer, close: async () => undefined });

  it('a truncated gate.list answer is unknown, never complete', async () => {
    expect(await listGateJobsOverVerb(verbsOf(listAnswer({ truncated: true })), [])).toMatchObject({ kind: 'transport' });
    const s = setup('on', async () => listAnswer({ truncated: true }));
    s.runSpy.mockImplementation(async () => sshOk(''));
    const result = await s.jobs.listJobs();
    expect(s.runSpy).toHaveBeenCalledTimes(1);
    expect(s.verbSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, jobs: [] });
  });

  it('a complete gate.list answer is returned as complete', async () => {
    expect(await listGateJobsOverVerb(verbsOf(listAnswer()), [])).toEqual({ kind: 'ok', jobs: [], skipped: 0 });
    const s = setup('on', async () => listAnswer());
    expect(await s.jobs.listJobs()).toEqual({ ok: true, jobs: [] });
    expect(s.runSpy).not.toHaveBeenCalled();
  });

  it('skipped names are reported by the conductor', async () => {
    expect(await listGateJobsOverVerb(verbsOf(listAnswer({ skipped: 3 })), [])).toMatchObject({ kind: 'ok', skipped: 3 });
    const s = setup('on', async () => listAnswer({ skipped: 3 }));
    expect(await s.jobs.listJobs()).toEqual({ ok: true, jobs: [], skipped: 3 });
    const zero = setup('on', async () => listAnswer({ skipped: 0 }));
    expect(Object.keys((await zero.jobs.listJobs()) as object)).toEqual(['ok', 'jobs']);
  });
});
