import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { encodeFrame } from '@fleet/hostd-protocol';
import { describe, expect, it, vi } from 'vitest';

import { HostdExecutor } from '../HostdExecutor.adapter.js';
import { HostdSession, type HostdSpawner } from '../HostdSession.helper.js';

const ARGS = { prefixes: [] };
const OK = { ok: true, result: { entries: [], truncated: false, skipped: 0 } };
const INVALID = { ok: false, kind: 'transport', reason: 'invalid session epoch' };

type Behaviour = 'answer' | 'stale' | 'exit-on-request' | 'answer-then-exit';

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

/** A scripted agent; each spawned child follows the next behaviour, then the last one. */
function harness(...behaviours: Behaviour[]) {
  const wire: { epoch: number; child: number }[] = [];
  let spawned = 0;
  const spawner = vi.fn<HostdSpawner>(() => {
    const index = spawned++;
    const behaviour = behaviours[Math.min(index, behaviours.length - 1)] ?? 'answer';
    const stdout = new FakePipe();
    let requests = 0;
    const child = Object.assign(new EventEmitter(), {
      stdin: new FakePipe((text) => {
        const { id, epoch } = JSON.parse(text) as { id: string; epoch: number };
        wire.push({ epoch, child: index });
        queueMicrotask(() => {
          requests += 1;
          if (behaviour === 'exit-on-request' || (behaviour === 'answer-then-exit' && requests > 1)) child.emit('close', 255, null);
          else if (behaviour === 'stale') {
            stdout.emit('data', encodeFrame({ v: 1, id, ok: false, error: { code: 'stale-epoch' } }));
          } else stdout.emit('data', encodeFrame({ v: 1, id, ok: true, result: { entries: [], truncated: false, skipped: 0 } }));
        });
      }),
      stdout,
      stderr: new FakePipe(),
      kill: () => true,
    });
    queueMicrotask(() =>
      stdout.emit('data', encodeFrame({ hello: 'fleet-hostd', protocol: 1, agent: 'test', verbs: [] })),
    );
    return child as unknown as ChildProcess;
  });
  return { spawner, wire };
}

describe('HostdSession epoch', () => {
  it('frames carry the epoch configured on the session', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner, epoch: 7 });
    await expect(session.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(wire.map((entry) => entry.epoch)).toEqual([7]);
    await session.close();
  });

  it('frames carry an explicit per-call epoch', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner });
    await session.verb('gate.list', ARGS, 12);
    expect(wire.map((entry) => entry.epoch)).toEqual([12]);
    await session.close();
  });

  it('subsequent calls omitting epoch reuse highestEpoch instead of regressing to 0', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner, epoch: 3 });
    await session.verb('gate.list', ARGS, 9);
    await session.verb('gate.list', ARGS);
    await session.verb('gate.list', ARGS, 4);
    await session.verb('gate.list', ARGS);
    expect(wire.map((entry) => entry.epoch)).toEqual([9, 9, 4, 9]);
    await session.close();
  });

  it('a session with no epoch anywhere sends epoch 0', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner });
    await session.verb('gate.list', ARGS);
    expect(wire.map((entry) => entry.epoch)).toEqual([0]);
    await session.close();
  });

  it('does not advance highestEpoch when encoding fails', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner, epoch: 2 });
    const bad = { prefixes: 1n } as unknown as typeof ARGS;
    await expect(session.verb('gate.list', bad, 50)).resolves.toEqual({
      ok: false,
      kind: 'transport',
      reason: 'the gate.list request could not be encoded',
    });
    expect(session.closed).toBe(false);
    await session.verb('gate.list', ARGS);
    expect(wire.map((entry) => entry.epoch)).toEqual([2]);
    await session.close();
  });

  it('surfaces stale-epoch refusal as a typed refusal without retrying with epoch 0', async () => {
    const refusal = { ok: false, kind: 'refusal', code: 'stale-epoch' };
    const direct = harness('stale');
    const session = new HostdSession({ host: 'runner', spawner: direct.spawner, epoch: 5 });
    await expect(session.verb('gate.list', ARGS)).resolves.toEqual(refusal);
    expect(session.closed).toBe(false);
    expect(direct.spawner).toHaveBeenCalledTimes(1);
    await session.close();

    const wrapped = harness('stale');
    const executor = new HostdExecutor({ host: 'runner', spawner: wrapped.spawner, epoch: 5 });
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(refusal);
    expect(wrapped.spawner).toHaveBeenCalledTimes(1);
    expect(wrapped.wire).toEqual([{ epoch: 5, child: 0 }]);
    // The session stays open: a second call reuses it, with no new spawn.
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(refusal);
    expect(wrapped.spawner).toHaveBeenCalledTimes(1);
    expect(wrapped.wire).toEqual([
      { epoch: 5, child: 0 },
      { epoch: 5, child: 0 },
    ]);
    await executor.close();
  });

  it('preserves epoch on a read-verb transport retry instead of falling back to epoch 0', async () => {
    const { spawner, wire } = harness('exit-on-request', 'answer');
    const executor = new HostdExecutor({ host: 'runner', spawner });
    await expect(executor.verb('gate.list', ARGS, 8)).resolves.toEqual(OK);
    expect(spawner).toHaveBeenCalledTimes(2);
    expect(wire).toEqual([
      { epoch: 8, child: 0 },
      { epoch: 8, child: 1 },
    ]);
    await executor.close();
  });

  it('a replacement session resumes from the highest epoch already sent', async () => {
    const { spawner, wire } = harness('answer-then-exit', 'answer');
    const executor = new HostdExecutor({ host: 'runner', spawner });
    await expect(executor.verb('gate.list', ARGS, 9)).resolves.toEqual(OK);
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    await executor.verb('gate.list', ARGS);
    expect(wire.map((entry) => entry.epoch)).toEqual([9, 9, 9, 9]);
    expect(spawner).toHaveBeenCalledTimes(2);
    await executor.close();
  });

  it('a replacement session after an epoch-omitted failure keeps the epoch earlier calls sent', async () => {
    const { spawner, wire } = harness('answer', 'answer');
    const executor = new HostdExecutor({ host: 'runner', spawner });
    await executor.verb('gate.list', ARGS, 9);
    await executor.close();
    await executor.verb('gate.list', ARGS);
    expect(wire).toEqual([
      { epoch: 9, child: 0 },
      { epoch: 9, child: 1 },
    ]);
  });

  it('an unawaited close followed by a verb still sends the highest epoch', async () => {
    const { spawner, wire } = harness('answer');
    const executor = new HostdExecutor({ host: 'runner', spawner });
    await executor.verb('gate.list', ARGS, 9);
    void executor.close();
    await expect(executor.verb('gate.list', ARGS)).resolves.toEqual(OK);
    expect(wire.map((entry) => entry.epoch)).toEqual([9, 9]);
    expect(spawner).toHaveBeenCalledTimes(2);
    await executor.close();
  });

  it('rejects invalid session and call epochs without spawning or sending epoch 0', async () => {
    const invalid: unknown[] = [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5', Number.MAX_SAFE_INTEGER + 1];
    for (const value of invalid) {
      const call = harness('answer');
      const session = new HostdSession({ host: 'runner', spawner: call.spawner });
      const result = await session.verb('gate.list', ARGS, value as number);
      expect(result, String(value)).toEqual(INVALID);
      expect(call.spawner).not.toHaveBeenCalled();
      expect(call.wire).toEqual([]);

      const configured = harness('answer');
      const bad = new HostdSession({ host: 'runner', spawner: configured.spawner, epoch: value as number });
      await expect(bad.verb('gate.list', ARGS), String(value)).resolves.toEqual(INVALID);
      expect(configured.spawner).not.toHaveBeenCalled();

      const executor = new HostdExecutor({ host: 'runner', spawner: configured.spawner });
      await expect(executor.verb('gate.list', ARGS, value as number)).resolves.toEqual(INVALID);
      expect(configured.spawner).not.toHaveBeenCalled();
    }
  });

  it('refuses a Proxy as args without running any trap and sends nothing', async () => {
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner });
    const trap = vi.fn();
    const hostile = new Proxy(
      { prefixes: [] },
      { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, has: trap, getPrototypeOf: trap },
    );
    await expect(session.verb('gate.list', hostile as unknown as typeof ARGS)).resolves.toEqual({
      ok: false,
      kind: 'transport',
      reason: 'the gate.list request could not be encoded',
    });
    expect(trap).not.toHaveBeenCalled();
    expect(wire).toEqual([]);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it('never leaks a runtime-derived key in transport error reasons', async () => {
    const key = randomBytes(32).toString('hex');
    const { spawner, wire } = harness('answer');
    const session = new HostdSession({ host: 'runner', spawner });
    const args = {
      prefixes: [key],
      get extra(): string {
        throw new Error(key);
      },
    };
    const result = await session.verb('gate.list', args as unknown as typeof ARGS);
    expect(result).toEqual({ ok: false, kind: 'transport', reason: 'the gate.list request could not be encoded' });
    expect(JSON.stringify(result)).not.toContain(key);
    expect(wire).toEqual([]);
    await session.close();
  });

  it('refuses a throwing epoch getter on session options after reading it once', async () => {
    const { spawner } = harness('answer');
    let reads = 0;
    const options = {
      host: 'runner',
      spawner,
      get epoch(): number {
        reads += 1;
        throw new Error('hostile');
      },
    };
    const session = new HostdSession(options);
    await expect(session.verb('gate.list', ARGS)).resolves.toEqual(INVALID);
    await expect(session.verb('gate.list', ARGS)).resolves.toEqual(INVALID);
    expect(reads).toBe(1);
    expect(spawner).not.toHaveBeenCalled();
  });
});
