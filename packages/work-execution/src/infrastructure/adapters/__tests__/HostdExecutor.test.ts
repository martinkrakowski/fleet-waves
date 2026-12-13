import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import { encodeFrame, MAX_FRAME_BYTES } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { noteRemoteCall, noteVerbFallback, PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';
import { HostdExecutor, sshHostOf } from '../HostdExecutor.adapter.js';
import { HostdSession, type HostdSpawner } from '../HostdSession.helper.js';
import { hostVerbsOf } from '../HostVerbs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { SshExecutor } from '../SshExecutor.adapter.js';

const ARGS = { prefixes: [] };
const OK = { ok: true, result: { entries: [], truncated: false, skipped: 0 } };
const TRANSPORT = { ok: false, kind: 'transport' };

type Behaviour = 'answer' | 'refuse' | 'exit-on-hello' | 'exit-on-request';

class FakePipe extends EventEmitter {
  constructor(private readonly onWrite: (text: string) => void = () => {}) {
    super();
  }
  write(chunk: Uint8Array): boolean {
    this.onWrite(new TextDecoder().decode(chunk));
    return true;
  }
  end(): void {}
}

/**
 * A scripted agent: each spawned child follows the next behaviour, then the last one.
 * A function argument runs once per request, before the agent answers.
 */
function harness(...args: Array<Behaviour | (() => void)>) {
  const behaviours = args.filter((arg): arg is Behaviour => typeof arg === 'string');
  const onRequest = args.find((arg): arg is () => void => typeof arg === 'function');
  const children: EventEmitter[] = [];
  const spawner = vi.fn<HostdSpawner>(() => {
    const behaviour = behaviours[Math.min(children.length, behaviours.length - 1)] ?? 'answer';
    const stdout = new FakePipe();
    const child = Object.assign(new EventEmitter(), {
      stdin: new FakePipe((text) => {
        const { id } = JSON.parse(text) as { id: string };
        onRequest?.();
        queueMicrotask(() => {
          if (behaviour === 'exit-on-request') child.emit('close', 255, null);
          else if (behaviour === 'refuse') {
            stdout.emit('data', encodeFrame({ v: 1, id, ok: false, error: { code: 'path-refused' } }));
          } else stdout.emit('data', encodeFrame({ v: 1, id, ok: true, result: { entries: [], truncated: false, skipped: 0 } }));
        });
      }),
      stdout,
      stderr: new FakePipe(),
      kill: () => true,
    });
    children.push(child);
    queueMicrotask(() => {
      if (behaviour === 'exit-on-hello') child.emit('close', 255, null);
      else stdout.emit('data', encodeFrame({ hello: 'fleet-hostd', protocol: 1, agent: 'test', verbs: [] }));
    });
    return child as unknown as ChildProcess;
  });
  return { executor: new HostdExecutor({ host: 'runner', spawner }), spawner, children };
}

async function withSpy<T, S extends { mockRestore(): void }>(spy: S, body: (spy: S) => Promise<T>): Promise<T> {
  try {
    return await body(spy);
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('HostdExecutor', () => {
  it('run delegates every argv to the wrapped ssh executor unchanged', async () => {
    const outcome = { exitCode: 0, signal: null, stdout: 'out', stderr: '' };
    await withSpy(vi.spyOn(SshExecutor.prototype, 'run').mockResolvedValue(outcome), async (run) => {
      const { executor, spawner } = harness();
      const options = { timeoutMs: 5, input: 'in' };
      for (const argv of [['git', 'status'], [], ['a\0b']]) {
        await expect(executor.run(argv, options)).resolves.toBe(outcome);
        expect(run.mock.lastCall?.[0]).toBe(argv);
        expect(run.mock.lastCall?.[1]).toBe(options);
      }
      expect((run.mock.contexts[0] as SshExecutor).sshHost).toBe('runner');
      expect(spawner).not.toHaveBeenCalled();
    });
  });

  it('verb sends one request and resolves with the matching response', async () => {
    const { executor, spawner } = harness('answer');
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(spawner).toHaveBeenCalledTimes(1);
    await executor.close();
  });

  it('the session is started once and reused across verbs', async () => {
    const { executor, spawner } = harness('answer');
    const results = await Promise.all([executor.verb('gate.list', ARGS), executor.verb('gate.list', ARGS)]);
    results.push(await executor.verb('gate.list', ARGS));
    expect(results).toEqual([OK, OK, OK]);
    expect(spawner).toHaveBeenCalledTimes(1);
    await executor.close();
    await executor.close();
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(spawner).toHaveBeenCalledTimes(2);
    await executor.close();
  });

  it('a typed refusal from the agent is returned as a refusal, never retried', async () => {
    const { executor, spawner } = harness('refuse');
    const refusal = { ok: false, kind: 'refusal', code: 'path-refused' };
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(refusal);
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(refusal);
    expect(spawner).toHaveBeenCalledTimes(1);
    await executor.close();
  });

  it('a read verb interrupted by a transport failure is retried once on a new session', async () => {
    const recovering = harness('exit-on-request', 'answer');
    await expect(recovering.executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(recovering.spawner).toHaveBeenCalledTimes(2);
    await recovering.executor.close();

    const failing = harness('exit-on-hello');
    await expect(failing.executor.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
    expect(failing.spawner).toHaveBeenCalledTimes(2);
  });

  it('after the child exits the next verb starts one new session, and a second failure is not retried', async () => {
    const { executor, spawner, children } = harness('answer', 'exit-on-request', 'answer');
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    children[0].emit('close', 255, null);
    await expect(executor.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
    expect(spawner).toHaveBeenCalledTimes(2);
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(spawner).toHaveBeenCalledTimes(3);
    await executor.close();
  });

  it('an oversize argument leaves one spawn and the next verb succeeds on the same session', async () => {
    const { executor, spawner } = harness('answer');
    const oversize = { prefixes: ['a'.repeat(MAX_FRAME_BYTES)] };
    await expect(executor.verb('gate.list', oversize)).resolves.toMatchObject(TRANSPORT);
    expect(spawner).toHaveBeenCalledTimes(1);
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(spawner).toHaveBeenCalledTimes(1);
    await executor.close();
  });

  it('a session host moves only the session, never the argv transport', async () => {
    const outcome = { exitCode: 0, signal: null, stdout: '', stderr: '' };
    await withSpy(vi.spyOn(SshExecutor.prototype, 'run').mockResolvedValue(outcome), async (run) => {
      const spawner = vi.fn<HostdSpawner>(() => {
        throw new Error('no ssh');
      });
      const executor = new HostdExecutor({ host: 'runner', sessionHost: 'agent.example', spawner });
      await executor.run(['true']);
      expect((run.mock.contexts[0] as SshExecutor).sshHost).toBe('runner');
      await executor.verb('gate.list', ARGS);
      expect(spawner.mock.lastCall?.[1]).toContain('agent.example');
      expect(spawner.mock.lastCall?.[1]).not.toContain('runner');
      const unsafe = new HostdExecutor({ host: 'runner', sessionHost: '-oProxyCommand=x', spawner });
      spawner.mockClear();
      await expect(unsafe.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
      expect(spawner).not.toHaveBeenCalled();
    });
  });

  it('sshHostOf reports the argv host of an ssh or host agent executor and nothing else', () => {
    expect(sshHostOf(new SshExecutor({ host: 'runner' }))).toBe('runner');
    expect(sshHostOf(new HostdExecutor({ host: 'runner', sessionHost: 'agent.example' }))).toBe('runner');
    expect(sshHostOf(new LocalExecutor())).toBeUndefined();
    expect(sshHostOf(undefined)).toBeUndefined();
  });

  it('a write verb that fails in transport is not retried and counts one verb call', async () => {
    const real = await vi.importActual<typeof import('@fleet/hostd-protocol')>('@fleet/hostd-protocol');
    vi.resetModules();
    vi.doMock('@fleet/hostd-protocol', () => ({
      ...real,
      lookupVerb: (name: Parameters<typeof real.lookupVerb>[0]) => {
        const definition = real.lookupVerb(name);
        return definition === undefined ? undefined : { ...definition, verbClass: 'write' as const };
      },
    }));
    let noted: { mockRestore(): void } | undefined;
    try {
      const { HostdExecutor: Mocked } = await import('../HostdExecutor.adapter.js');
      const recorder = await import('../PassPhaseRecorder.adapter.js');
      noted = vi.spyOn(recorder, 'noteVerbCall');
      const spawner = vi.fn<HostdSpawner>(() => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new FakePipe(() => queueMicrotask(() => child.emit('close', 255, null))),
          stdout: new FakePipe(),
          stderr: new FakePipe(),
          kill: () => true,
        });
        queueMicrotask(() =>
          child.stdout.emit('data', encodeFrame({ hello: 'fleet-hostd', protocol: 1, agent: 'test', verbs: [] })),
        );
        return child as unknown as ChildProcess;
      });
      const executor = new Mocked({ host: 'runner', spawner });
      await expect(executor.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
      expect(spawner).toHaveBeenCalledTimes(1);
      expect(noted).toHaveBeenCalledTimes(1);
    } finally {
      noted?.mockRestore();
      vi.doUnmock('@fleet/hostd-protocol');
      vi.resetModules();
    }
  });

  it('close during a verb fails it and starts no new session', async () => {
    const { executor, spawner } = harness('answer');
    const result = executor.verb('gate.list', ARGS);
    await executor.close();
    await expect(result).resolves.toMatchObject(TRANSPORT);
    expect(spawner).toHaveBeenCalledTimes(1);
  });

  it('an unsafe ssh alias is refused before any spawn', async () => {
    const spawner = vi.fn<HostdSpawner>();
    const executor = new HostdExecutor({ host: '-oProxyCommand=x', spawner });
    await expect(executor.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
    await expect(executor.run(['true'])).resolves.toMatchObject({ exitCode: null, error: expect.any(String) });
    expect(spawner).not.toHaveBeenCalled();
  });

  it('hostVerbsOf returns undefined for SshExecutor and LocalExecutor', () => {
    const { executor } = harness();
    expect(hostVerbsOf(executor)).toBe(executor);
    const trapped = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('trapped');
        },
      },
    );
    const lookalike = { verb: () => undefined, close: () => undefined };
    for (const other of [new SshExecutor({ host: 'runner' }), new LocalExecutor(), null, undefined, lookalike, trapped]) {
      expect(hostVerbsOf(other)).toBeUndefined();
    }
  });

  it('spies are restored when an assertion throws', async () => {
    await expect(
      withSpy(vi.spyOn(SshExecutor.prototype, 'run'), async () => {
        expect(1).toBe(2);
      }),
    ).rejects.toThrow();
    expect(vi.isMockFunction(SshExecutor.prototype.run)).toBe(false);
  });
});

describe('HostdExecutor pass timing', () => {
  async function decideOf(executor: HostdExecutor, recorder: PassPhaseRecorder, work: () => Promise<unknown>) {
    const { timing } = await recorder.measure(work);
    await executor.close();
    return timing?.phases.find((p) => p.phase === 'decide');
  }

  it('remoteCalls is unchanged by a verb call', async () => {
    let now = 0;
    const clock = () => now;
    const advance = () => {
      now += 40;
    };

    const answered = harness('answer', advance);
    const one = await decideOf(answered.executor, new PassPhaseRecorder(clock), () =>
      answered.executor.verb('gate.list', ARGS),
    );
    expect(one).toMatchObject({ verbCalls: 1, remoteCalls: 0 });
    expect(one?.remoteCallMs).toEqual({ sumMs: 40, p50Ms: 40, maxMs: 40 });

    const retried = harness('exit-on-request', 'answer', advance);
    const two = await decideOf(retried.executor, new PassPhaseRecorder(clock), () =>
      retried.executor.verb('gate.list', ARGS),
    );
    expect(two).toMatchObject({ verbCalls: 2, remoteCalls: 0 });
    expect(two?.remoteCallMs).toEqual({ sumMs: 80, p50Ms: 40, maxMs: 40 });

    const unsafe = { executor: new HostdExecutor({ host: '-oProxyCommand=x', spawner: vi.fn<HostdSpawner>() }) };
    const none = await decideOf(unsafe.executor, new PassPhaseRecorder(clock), () =>
      unsafe.executor.verb('gate.list', ARGS),
    );
    expect(none).toMatchObject({ verbCalls: 0, remoteCalls: 0 });
    expect(none).not.toHaveProperty('remoteCallMs');
  });

  it('a verb call records its duration in remoteCallMs', async () => {
    let now = 0;
    const recorder = new PassPhaseRecorder(() => now);
    const { executor } = harness('answer', () => {
      now += 40;
    });
    const { result, timing } = await recorder.measure(() => executor.verb('gate.list', ARGS));
    await executor.close();
    expect(result).toEqual(OK);
    expect(timing?.phases.find((p) => p.phase === 'decide')).toMatchObject({
      verbCalls: 1,
      remoteCalls: 0,
      remoteCallMs: { sumMs: 40, p50Ms: 40, maxMs: 40 },
    });
  });

  it('an ssh fallback after a verb failure records both durations', async () => {
    let now = 0;
    const recorder = new PassPhaseRecorder(() => now);
    const { executor } = harness('exit-on-request', () => {
      now += 40;
    });
    const outcome = { exitCode: 0, signal: null, stdout: '', stderr: '' };
    const { timing } = await recorder.measure(async () =>
      withSpy(vi.spyOn(SshExecutor.prototype, 'run'), async (run) => {
        run.mockImplementation(async () => {
          const finish = noteRemoteCall();
          now += 25;
          finish();
          return outcome;
        });
        await expect(executor.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
        noteVerbFallback();
        await expect(executor.run(['true'])).resolves.toBe(outcome);
      }),
    );
    await executor.close();
    expect(timing?.phases.find((p) => p.phase === 'decide')).toMatchObject({
      verbCalls: 2,
      verbFallbacks: 1,
      remoteCalls: 1,
      remoteCallMs: { sumMs: 105, p50Ms: 40, maxMs: 40 },
    });
  });

  it('a typed refusal records its duration and is returned unchanged', async () => {
    let now = 0;
    const recorder = new PassPhaseRecorder(() => now);
    const { executor } = harness('refuse', () => {
      now += 40;
    });
    const { result, timing } = await recorder.measure(() => executor.verb('gate.list', ARGS));
    await executor.close();
    expect(result).toEqual({ ok: false, kind: 'refusal', code: 'path-refused' });
    expect(timing?.phases.find((p) => p.phase === 'decide')?.remoteCallMs).toEqual({
      sumMs: 40,
      p50Ms: 40,
      maxMs: 40,
    });
  });

  it('a verb whose session throws still records its duration and rethrows', async () => {
    let now = 0;
    const recorder = new PassPhaseRecorder(() => now);
    const { executor } = harness();
    const original = new Error('session failed');
    await withSpy(vi.spyOn(HostdSession.prototype, 'verb'), async (verb) => {
      verb.mockImplementation(async () => {
        now += 15;
        throw original;
      });
      await expect(recorder.measure(() => executor.verb('gate.list', ARGS))).rejects.toBe(original);
    });
    await executor.close();
    expect(recorder.timing()?.phases.find((p) => p.phase === 'decide')?.remoteCallMs).toEqual({
      sumMs: 15,
      p50Ms: 15,
      maxMs: 15,
    });
  });
});
