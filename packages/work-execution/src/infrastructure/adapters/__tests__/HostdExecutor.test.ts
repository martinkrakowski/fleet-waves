import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import { encodeFrame, MAX_FRAME_BYTES } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';
import { HostdExecutor, sshHostOf } from '../HostdExecutor.adapter.js';
import type { HostdSpawner } from '../HostdSession.helper.js';
import { hostVerbsOf } from '../HostVerbs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { SshExecutor } from '../SshExecutor.adapter.js';

const ARGS = { prefixes: [] };
const OK = { ok: true, result: { entries: [] } };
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

/** A scripted agent: each spawned child follows the next behaviour, then the last one. */
function harness(...behaviours: Behaviour[]) {
  const children: EventEmitter[] = [];
  const spawner = vi.fn<HostdSpawner>(() => {
    const behaviour = behaviours[Math.min(children.length, behaviours.length - 1)] ?? 'answer';
    const stdout = new FakePipe();
    const child = Object.assign(new EventEmitter(), {
      stdin: new FakePipe((text) => {
        const { id } = JSON.parse(text) as { id: string };
        queueMicrotask(() => {
          if (behaviour === 'exit-on-request') child.emit('close', 255, null);
          else if (behaviour === 'refuse') {
            stdout.emit('data', encodeFrame({ v: 1, id, ok: false, error: { code: 'path-refused' } }));
          } else stdout.emit('data', encodeFrame({ v: 1, id, ok: true, result: { entries: [] } }));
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('HostdExecutor', () => {
  it('run delegates every argv to the wrapped ssh executor unchanged', async () => {
    const outcome = { exitCode: 0, signal: null, stdout: 'out', stderr: '' };
    const run = vi.spyOn(SshExecutor.prototype, 'run').mockResolvedValue(outcome);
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
    const run = vi.spyOn(SshExecutor.prototype, 'run').mockResolvedValue(outcome);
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
    try {
      const { HostdExecutor: Mocked } = await import('../HostdExecutor.adapter.js');
      const recorder = await import('../PassPhaseRecorder.adapter.js');
      const noted = vi.spyOn(recorder, 'noteVerbCall');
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
});

describe('HostdExecutor pass timing', () => {
  async function decideOf(executor: HostdExecutor, work: () => Promise<unknown>) {
    const recorder = new PassPhaseRecorder(() => 0);
    const { timing } = await recorder.measure(work);
    await executor.close();
    return timing?.phases.find((p) => p.phase === 'decide');
  }

  it('remoteCalls is unchanged by a verb call', async () => {
    const answered = harness('answer');
    const one = await decideOf(answered.executor, () => answered.executor.verb('gate.list', ARGS));
    expect(one).toMatchObject({ verbCalls: 1, remoteCalls: 0 });
    expect(one).not.toHaveProperty('remoteCallMs');

    const retried = harness('exit-on-request', 'answer');
    const two = await decideOf(retried.executor, () => retried.executor.verb('gate.list', ARGS));
    expect(two).toMatchObject({ verbCalls: 2, remoteCalls: 0 });
    expect(two).not.toHaveProperty('remoteCallMs');

    const unsafe = { executor: new HostdExecutor({ host: '-oProxyCommand=x', spawner: vi.fn<HostdSpawner>() }) };
    const none = await decideOf(unsafe.executor, () => unsafe.executor.verb('gate.list', ARGS));
    expect(none).toMatchObject({ verbCalls: 0, remoteCalls: 0 });
    expect(none).not.toHaveProperty('remoteCallMs');
  });
});
