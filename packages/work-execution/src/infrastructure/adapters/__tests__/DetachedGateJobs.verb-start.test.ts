// HSD14b: a detached gate job started over the typed gate.start verb, against a host agent executor whose
// verb and ssh calls are scripted. The key is derived at runtime and never appears in a returned error.

import { createHmac, randomBytes } from 'node:crypto';

import type { JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it, vi } from 'vitest';

import type { CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, type DetachedPollRequest, type DetachedPollResult } from '../DetachedGateJobs.helper.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import type { HostVerbResult, HostdMode } from '../HostVerbs.helper.js';

const HASH = 'a'.repeat(24);
const JOB = `${HASH}-c1`;
const RUN_ID = 'c'.repeat(64);
const NOW_MS = 2_000_000 * 1000;
const WORKTREE = '/work/tree';
const FENCE = 7;
const sshOk = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

const answer = (over: Partial<JsonObject> = {}): HostVerbResult => ({
  ok: true,
  result: { state: 'RUNNING', start: 1_999_000, deadline: 2_001_000, code: null, ended: null, mac: null, ...over },
});
const refusal = (code: 'stale-epoch' | 'internal' | 'path-refused' | 'not-registered' | 'invalid-args' | 'busy' | 'unknown-verb' | 'unsupported-version'): HostVerbResult => ({
  ok: false,
  kind: 'refusal',
  code,
});
const lost: HostVerbResult = { ok: false, kind: 'transport', reason: 'down' };

interface Setup {
  readonly jobs: DetachedGateJobs;
  readonly verb: ReturnType<typeof vi.fn>;
  readonly ssh: ReturnType<typeof vi.fn>;
  readonly key: string;
  readonly request: (over?: Partial<DetachedPollRequest>) => DetachedPollRequest;
  readonly fence: ReturnType<typeof vi.fn>;
}

function setup(
  mode: HostdMode,
  verbAnswer: HostVerbResult | (() => HostVerbResult),
  options: { key?: string; sshAnswer?: string; fence?: () => unknown; repository?: string | null; withFence?: boolean } = {},
): Setup {
  const key = options.key ?? randomBytes(32).toString('hex');
  const executor = new HostdExecutor({ host: 'runner', mode });
  const verb = vi.fn(async () => (typeof verbAnswer === 'function' ? verbAnswer() : verbAnswer));
  const ssh = vi.fn(async () => sshOk(options.sshAnswer ?? 'RUNNING 1999000 2001000'));
  executor.verb = verb as unknown as HostdExecutor['verb'];
  executor.run = ssh as unknown as HostdExecutor['run'];
  const fence = vi.fn(options.fence ?? (() => FENCE));
  const jobs = new DetachedGateJobs(executor, {
    nowMs: () => NOW_MS,
    ...(options.repository === null ? {} : { repository: options.repository ?? 'fleet-v2' }),
    ...(options.withFence === false ? {} : { driverFence: fence as unknown as () => number }),
  });
  const request = (over: Partial<DetachedPollRequest> = {}): DetachedPollRequest => ({
    jobRef: JOB,
    mode: 'start',
    key,
    runId: RUN_ID,
    timeoutMs: 60_000,
    argv: ['true'],
    maxOutputBytes: 1000,
    verbStart: { worktree: WORKTREE, command: 'c1' },
    ...over,
  });
  return { jobs, verb, ssh, key, request, fence };
}

const errorOf = (r: DetachedPollResult): string => (r.state === 'done' || r.state === 'unreachable' ? (r.run.error ?? '') : '');

describe('gate.start over the verb', () => {
  it('in mode on, a start is one verb call carrying the driver fence as the epoch', async () => {
    const s = setup('on', answer());
    expect(await s.jobs.poll(s.request())).toEqual({ state: 'running', startedAtMs: 1_999_000_000, deadlineMs: 2_001_000_000 });
    expect(s.verb).toHaveBeenCalledTimes(1);
    expect(s.verb).toHaveBeenCalledWith(
      'gate.start',
      { repository: 'fleet-v2', worktree: WORKTREE, command: 'c1', jobRef: JOB, runId: RUN_ID, timeoutSeconds: 60, key: s.key },
      FENCE,
    );
    expect(s.ssh).not.toHaveBeenCalled();
  });

  it('in mode shadow, a start goes over ssh only', async () => {
    const s = setup('shadow', answer());
    expect(await s.jobs.poll(s.request())).toMatchObject({ state: 'running' });
    expect(s.verb).not.toHaveBeenCalled();
    expect(s.fence).not.toHaveBeenCalled();
    expect(s.ssh).toHaveBeenCalledTimes(1);
  });

  it('a start whose answer is lost is reported pending and is not retried over ssh in the same poll', async () => {
    const s = setup('on', lost);
    const result = await s.jobs.poll(s.request());
    expect(result).toMatchObject({ state: 'unreachable', run: { error: 'gate job start did not complete' } });
    expect(s.verb).toHaveBeenCalledTimes(1);
    expect(s.ssh).toHaveBeenCalledTimes(0);
    expect(errorOf(result)).not.toContain(s.key);
  });

  it('a throwing verb call is unreachable and starts no ssh job', async () => {
    const s = setup('on', () => {
      throw new Error('boom');
    });
    const result = await s.jobs.poll(s.request());
    expect(result).toMatchObject({ state: 'unreachable' });
    expect(s.verb).toHaveBeenCalledTimes(1);
    expect(s.ssh).not.toHaveBeenCalled();
    expect(errorOf(result)).not.toContain(s.key);
  });

  it('the next poll after a lost start reads the job, whichever transport started it', async () => {
    const on = setup('on', lost);
    await on.jobs.poll(on.request());
    on.verb.mockImplementation(async () => answer());
    expect(await on.jobs.poll(on.request({ mode: 'read', verbStart: undefined }))).toMatchObject({ state: 'running' });
    expect(on.verb.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['gate.start', 'gate.poll']);
    expect(on.ssh).not.toHaveBeenCalled();
    const shadow = setup('shadow', answer());
    expect(await shadow.jobs.poll(shadow.request({ mode: 'read', verbStart: undefined }))).toMatchObject({ state: 'running' });
    expect(shadow.ssh).toHaveBeenCalledTimes(1);
  });

  it('a stale-epoch refusal is an unknown run and never a pass', async () => {
    const s = setup('on', refusal('stale-epoch'));
    const result = await s.jobs.poll(s.request());
    expect(result).toMatchObject({
      state: 'done',
      run: { exitCode: null, error: 'gate job start refused by host agent: stale-epoch' },
    });
    expect(s.verb).toHaveBeenCalledTimes(1);
    expect(s.ssh).not.toHaveBeenCalled();
    expect(errorOf(result)).not.toContain(s.key);
  });

  it('a job started over the verb and polled over ssh, and the reverse, both verify', async () => {
    const check = async (startMode: HostdMode, readMode: HostdMode): Promise<void> => {
      const start = setup(startMode, answer());
      const macOf = (key: string): string => createHmac('sha256', key).update(`${JOB}|0|2000500`).digest('hex');
      expect(await start.jobs.poll(start.request())).toMatchObject({ state: 'running' });
      // The key that reaches the host at start is the key the reader verifies with.
      if (startMode === 'on') {
        expect((start.verb.mock.calls[0] as unknown[][])[1]).toMatchObject({ key: start.key });
      } else {
        expect(start.ssh.mock.calls[0]?.[1]).toMatchObject({ input: `${start.key}\n` });
      }
      const finished = (s: Setup, mac: string): void => {
        s.verb.mockImplementation(async () => answer({ state: 'FINISHED', code: 0, ended: 2_000_500, mac }));
        s.ssh.mockImplementation(async (argv: readonly string[]) =>
          sshOk(argv.includes('fleet-gate-poll') ? `FINISHED 1999000 2001000 0 2000500 ${mac}` : ''),
        );
      };
      const reader = setup(readMode, answer(), { key: start.key });
      finished(reader, macOf(start.key));
      expect(await reader.jobs.poll(reader.request({ mode: 'read', verbStart: undefined }))).toMatchObject({ state: 'done', run: { exitCode: 0 } });
      const wrong = setup(readMode, answer(), { key: start.key });
      const otherKey = randomBytes(32).toString('hex');
      finished(wrong, macOf(otherKey));
      const bad = await wrong.jobs.poll(wrong.request({ mode: 'read', verbStart: undefined }));
      expect(bad).toMatchObject({ state: 'done', run: { exitCode: null } });
      expect(errorOf(bad)).toContain('not authenticated');
      expect(errorOf(bad)).not.toContain(start.key);
      expect(errorOf(bad)).not.toContain(otherKey);
    };
    await check('on', 'shadow');
    await check('shadow', 'on');
  });

  it('every refusal code except internal is an unknown run', async () => {
    for (const code of ['stale-epoch', 'path-refused', 'not-registered', 'invalid-args', 'busy', 'unknown-verb', 'unsupported-version'] as const) {
      const s = setup('on', refusal(code));
      const result = await s.jobs.poll(s.request());
      expect(result).toMatchObject({ state: 'done', run: { exitCode: null, error: `gate job start refused by host agent: ${code}` } });
      expect(s.verb).toHaveBeenCalledTimes(1);
      expect(s.ssh).not.toHaveBeenCalled();
      expect(errorOf(result)).not.toContain(s.key);
    }
  });

  it('an internal refusal is pending, not a pass and not an ssh start', async () => {
    const s = setup('on', refusal('internal'));
    const result = await s.jobs.poll(s.request());
    expect(result).toMatchObject({ state: 'unreachable' });
    expect(s.verb).toHaveBeenCalledTimes(1);
    expect(s.ssh).not.toHaveBeenCalled();
    expect(errorOf(result)).not.toContain(s.key);
  });

  it('a start answer that is not RUNNING, EXISTS or NOTOOLS is pending', async () => {
    const cases: JsonObject[] = [
      { state: 'FINISHED', code: 0, ended: 2_000_500, mac: 'f'.repeat(64) },
      { state: 'LOST', start: null, deadline: null },
      { state: 'TIMEOUT' },
      { state: 'DIED' },
      { state: 'ERROR' },
      { start: null },
      { deadline: null },
    ];
    for (const over of cases) {
      const s = setup('on', answer(over));
      const result = await s.jobs.poll(s.request());
      expect(result).toMatchObject({ state: 'unreachable' });
      expect(s.ssh).not.toHaveBeenCalled();
      expect(errorOf(result)).not.toContain(s.key);
    }
    const malformed = setup('on', { ok: true, result: { state: 'RUNNING' } });
    const malformedResult = await malformed.jobs.poll(malformed.request());
    expect(malformedResult).toMatchObject({ state: 'unreachable' });
    expect(errorOf(malformedResult)).not.toContain(malformed.key);
    expect(malformed.verb).toHaveBeenCalledTimes(1);
    expect(malformed.ssh).not.toHaveBeenCalled();
  });

  it('EXISTS and NOTOOLS answers match the ssh strings', async () => {
    const exists = setup('on', answer({ state: 'EXISTS' }));
    const existsResult = await exists.jobs.poll(exists.request());
    expect(existsResult).toMatchObject({ state: 'done', run: { error: 'gate job directory already exists; refused' } });
    expect(errorOf(existsResult)).not.toContain(exists.key);
    const notools = setup('on', answer({ state: 'NOTOOLS' }));
    const notoolsResult = await notools.jobs.poll(notools.request());
    expect(notoolsResult).toMatchObject({ state: 'done', run: { error: 'gate host lacks timeout or python3; no job started' } });
    expect(errorOf(notoolsResult)).not.toContain(notools.key);
    expect(exists.ssh).not.toHaveBeenCalled();
    expect(notools.ssh).not.toHaveBeenCalled();
  });

  it('an implausible timestamp is unreachable', async () => {
    for (const over of [{ start: 1e12 }, { deadline: 1e12 }, { state: 'FINISHED', code: 0, ended: 1e12, mac: 'f'.repeat(64) }]) {
      const s = setup('on', answer(over));
      const result = await s.jobs.poll(s.request());
      expect(result).toMatchObject({ state: 'unreachable' });
      expect(s.verb).toHaveBeenCalledTimes(1);
      expect(s.ssh).not.toHaveBeenCalled();
      expect(errorOf(result)).not.toContain(s.key);
    }
  });

  it('an unusable driver fence starts nothing', async () => {
    const bad: Array<() => unknown> = [
      () => {
        throw new Error('x');
      },
      () => '7',
      () => 1.5,
      () => -1,
      () => Number.NaN,
      () => Number.MAX_SAFE_INTEGER + 2,
      () => undefined,
    ];
    for (const fence of bad) {
      const s = setup('on', answer(), { fence });
      const result = await s.jobs.poll(s.request());
      expect(result).toMatchObject({ state: 'done', run: { exitCode: null, error: 'gate job start has no usable driver fence' } });
      expect(s.verb).not.toHaveBeenCalled();
      expect(s.ssh).not.toHaveBeenCalled();
      expect(errorOf(result)).not.toContain(s.key);
    }
  });

  it('refused start arguments call nothing', async () => {
    let getterRead = false;
    const getter = Object.defineProperty({ command: 'c1' }, 'worktree', {
      enumerable: true,
      get: () => {
        getterRead = true;
        return WORKTREE;
      },
    });
    const polluted = JSON.parse('{"__proto__": {"x": 1}, "worktree": "/work/tree", "command": "c1"}') as { worktree: string; command: string };
    const refused: Array<Partial<DetachedPollRequest>> = [
      { verbStart: { worktree: 'relative', command: 'c1' } },
      { verbStart: { worktree: '/', command: 'c1' } },
      { verbStart: null as never },
      { verbStart: 'x' as never },
      { verbStart: { worktree: '/a/../b', command: 'c1' } },
      { verbStart: { worktree: '/a\nb', command: 'c1' } },
      { verbStart: { worktree: WORKTREE, command: 'a/b' } },
      { verbStart: { worktree: WORKTREE, command: '' } },
      { verbStart: { worktree: 5, command: 'c1' } as never },
      { verbStart: getter as never },
      { timeoutMs: 86_401_000 },
      { runId: 'bad run' },
      { runId: undefined },
    ];
    for (const over of refused) {
      const s = setup('on', answer());
      const result = await s.jobs.poll(s.request(over));
      expect(result).toMatchObject({ state: 'done', run: { exitCode: null, error: 'gate job start arguments refused' } });
      expect(s.verb).not.toHaveBeenCalled();
      expect(s.ssh).not.toHaveBeenCalled();
      expect(errorOf(result)).not.toContain(s.key);
    }
    expect(getterRead).toBe(false);
    const badRepo = setup('on', answer(), { repository: 'a/../b' });
    const badRepoResult = await badRepo.jobs.poll(badRepo.request());
    expect(badRepoResult).toMatchObject({ state: 'done', run: { error: 'gate job start arguments refused' } });
    expect(errorOf(badRepoResult)).not.toContain(badRepo.key);
    expect(badRepo.verb).not.toHaveBeenCalled();
    const ok = setup('on', answer());
    expect(await ok.jobs.poll(ok.request({ verbStart: polluted }))).toMatchObject({ state: 'running' });
    expect(ok.verb).toHaveBeenCalledTimes(1);
  });

  it('an unconfigured start stays on ssh', async () => {
    const cases: Array<Setup> = [
      setup('on', answer(), { repository: null }),
      setup('on', answer(), { withFence: false }),
    ];
    for (const s of cases) {
      expect(await s.jobs.poll(s.request())).toMatchObject({ state: 'running' });
      expect(s.verb).not.toHaveBeenCalled();
      expect(s.ssh).toHaveBeenCalledTimes(1);
    }
    const noTarget = setup('on', answer());
    await noTarget.jobs.poll(noTarget.request({ verbStart: undefined }));
    expect(noTarget.verb).not.toHaveBeenCalled();
    expect(noTarget.ssh).toHaveBeenCalledTimes(1);
    const executor = new HostdExecutor({ host: 'runner', mode: 'on' });
    const ssh = vi.fn(async () => sshOk('RUNNING 1999000 2001000'));
    const verb = vi.fn(async () => answer());
    executor.run = ssh as unknown as HostdExecutor['run'];
    executor.verb = verb as unknown as HostdExecutor['verb'];
    const custom = new DetachedGateJobs(executor, { root: '/custom', repository: 'fleet-v2', driverFence: () => FENCE });
    await custom.poll(noTarget.request());
    expect(verb).not.toHaveBeenCalled();
    expect(ssh).toHaveBeenCalledTimes(1);
  });

  it('a plain executor starts over ssh', async () => {
    const run = vi.fn(async () => sshOk('RUNNING 1999000 2001000'));
    const fence = vi.fn(() => FENCE);
    const jobs = new DetachedGateJobs({ run } as never, { repository: 'fleet-v2', driverFence: fence });
    const s = setup('on', answer());
    expect(await jobs.poll(s.request())).toMatchObject({ state: 'running' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(fence).not.toHaveBeenCalled();
  });

  it('an invalid job ref is refused before any transport call', async () => {
    const s = setup('on', answer());
    expect(await s.jobs.poll(s.request({ jobRef: 'x' }))).toMatchObject({ state: 'done', run: { error: 'invalid gate job reference' } });
    expect(s.verb).not.toHaveBeenCalled();
    expect(s.ssh).not.toHaveBeenCalled();
  });
});
