import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import { encodeFrame, MAX_FRAME_BYTES } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostdSession, type HostdSpawner } from '../HostdSession.helper.js';

const HELLO = { hello: 'fleet-hostd', protocol: 1, agent: 'test', verbs: ['gate.list'] };
const ARGS = { prefixes: [] };

class FakePipe extends EventEmitter {
  readonly written: string[] = [];
  readonly unref = vi.fn();
  readonly end = vi.fn();
  write(chunk: Uint8Array): boolean {
    this.written.push(new TextDecoder().decode(chunk));
    this.emit('written');
    return true;
  }
}

class FakeChild extends EventEmitter {
  readonly stdin = new FakePipe();
  readonly stdout = new FakePipe();
  readonly stderr = new FakePipe();
  readonly unref = vi.fn();
  readonly kill = vi.fn(() => true);
  send(frame: unknown): void {
    this.stdout.emit('data', encodeFrame(frame));
  }
  requests(): { id: string; verb: string; v: number; epoch: number; args: unknown }[] {
    return this.stdin.written.map((line) => JSON.parse(line));
  }
}

function harness(options: { helloTimeoutMs?: number; requestTimeoutMs?: number; host?: string } = {}) {
  const children: FakeChild[] = [];
  const spawner = vi.fn<HostdSpawner>(() => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  });
  const session = new HostdSession({ host: 'runner', spawner, ...options });
  return { session, spawner, children };
}

/** Starts a verb, greets, and waits until the request is on the wire. */
async function inFlight(context: ReturnType<typeof harness>) {
  const result = context.session.verb('gate.list', ARGS);
  const child = context.children[0];
  const sent = new Promise((resolve) => child.stdin.once('written', resolve));
  child.send(HELLO);
  await sent;
  return { result, child };
}

const TRANSPORT = { ok: false, kind: 'transport' };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('HostdSession', () => {
  it('spawns batch-mode ssh with the allow-listed environment only', async () => {
    vi.stubEnv('FLEET_UNLISTED_VARIABLE', 'planted');
    const context = harness();
    const { result, child } = await inFlight(context);
    const [file, args, options] = context.spawner.mock.calls[0];
    expect(file).toBe('ssh');
    expect(args).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'runner', 'fleet-hostd', '--stdio']);
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(options.env).not.toHaveProperty('FLEET_UNLISTED_VARIABLE');
    expect(child.requests()).toEqual([{ v: 1, id: '1', epoch: 0, verb: 'gate.list', args: ARGS }]);
    child.send({ v: 1, id: '1', ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    await expect(result).resolves.toEqual({ ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    await context.session.close();
  });

  it('correlates responses by id across split chunks', async () => {
    const context = harness();
    const { result, child } = await inFlight(context);
    const sent = new Promise((resolve) => child.stdin.once('written', resolve));
    const second = context.session.verb('gate.list', ARGS);
    await sent;
    const bytes = Buffer.concat([
      encodeFrame({ v: 1, id: '2', ok: false, error: { code: 'busy' } }),
      encodeFrame({ v: 1, id: '1', ok: true, result: { entries: [], truncated: false, skipped: 0 } }),
    ]);
    child.stdout.emit('data', bytes.subarray(0, 7));
    child.stdout.emit('data', bytes.subarray(7));
    await expect(second).resolves.toEqual({ ok: false, kind: 'refusal', code: 'busy' });
    await expect(result).resolves.toEqual({ ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    expect(context.session.closed).toBe(false);
    expect(context.spawner).toHaveBeenCalledTimes(1);
    await context.session.close();
  });

  it('a hello with another protocol version refuses the session and reports a transport failure', async () => {
    const context = harness();
    const result = context.session.verb('gate.list', ARGS);
    context.children[0].send({ ...HELLO, protocol: 2 });
    await expect(result).resolves.toMatchObject(TRANSPORT);
    expect(context.children[0].kill).toHaveBeenCalled();
    expect(context.children[0].stdin.written).toEqual([]);
    expect(context.session.closed).toBe(true);
  });

  const line = (text: string) => new TextEncoder().encode(`${text}\n`);
  const badHellos: [string, unknown][] = [
    ['null', line('null')],
    ['a number', line('7')],
    ['an array', line('[]')],
    ['broken JSON', line('{')],
    ['invalid UTF-8', new Uint8Array([0xff, 0x0a])],
    ['an oversized line', new Uint8Array(MAX_FRAME_BYTES + 1).fill(0x61)],
    ['a proxied chunk', new Proxy(line(JSON.stringify(HELLO)), {})],
    ['a non-chunk', undefined],
    ['an unknown key', encodeFrame({ ...HELLO, extra: 1 })],
    ['a prototype key', line('{"hello":"fleet-hostd","protocol":1,"agent":"a","verbs":[],"__proto__":{}}')],
    ['another name', encodeFrame({ ...HELLO, hello: 'other' })],
    ['a non-string agent', encodeFrame({ ...HELLO, agent: 1 })],
    ['non-array verbs', encodeFrame({ ...HELLO, verbs: { 0: 'a', length: 1 } })],
    ['non-string verbs', encodeFrame({ ...HELLO, verbs: [1] })],
  ];
  it('malformed or hostile hello frames refuse the session as a transport failure', async () => {
    for (const [name, chunk] of badHellos) {
      const context = harness();
      const result = context.session.verb('gate.list', ARGS);
      context.children[0].stdout.emit('data', chunk);
      await expect(result, name).resolves.toMatchObject(TRANSPORT);
      expect(context.children[0].kill, name).toHaveBeenCalled();
      expect(context.children[0].stdin.written, name).toEqual([]);
    }
  });

  const badResponses: [string, unknown][] = [
    ['another version', { v: 2, id: '1', ok: true, result: { entries: [], truncated: false, skipped: 0 } }],
    ['a non-string id', { v: 1, id: 1, ok: true, result: { entries: [], truncated: false, skipped: 0 } }],
    ['a non-boolean ok', { v: 1, id: '1', ok: 'yes', result: { entries: [], truncated: false, skipped: 0 } }],
    ['result and error', { v: 1, id: '1', ok: true, result: { entries: [], truncated: false, skipped: 0 }, error: { code: 'busy' } }],
    ['an unknown error code', { v: 1, id: '1', ok: false, error: { code: 'nope' } }],
    ['an unmatched id', { v: 1, id: '9', ok: true, result: { entries: [], truncated: false, skipped: 0 } }],
    ['a result the verb decoder refuses', { v: 1, id: '1', ok: true, result: { entries: 'none' } }],
    ['a second hello', HELLO],
  ];
  it('malformed or hostile response frames fail the session as a transport failure', async () => {
    for (const [name, frame] of badResponses) {
      const context = harness();
      const { result, child } = await inFlight(context);
      child.send(frame);
      await expect(result, name).resolves.toMatchObject(TRANSPORT);
      expect(child.kill, name).toHaveBeenCalled();
      expect(context.session.closed, name).toBe(true);
    }
    const context = harness();
    const { result, child } = await inFlight(context);
    child.stdout.emit('data', line('not json'));
    await expect(result).resolves.toMatchObject(TRANSPORT);
  });

  it('a pipe error or an unencodable request is a transport failure, never a throw', async () => {
    const broken = harness();
    const { result, child } = await inFlight(broken);
    child.stdin.emit('error', new Error('broken pipe'));
    await expect(result).resolves.toMatchObject(TRANSPORT);
    expect(() => child.stdin.emit('error', new Error('late'))).not.toThrow();
    expect(() => child.emit('error', new Error('late'))).not.toThrow();

    const oversized = harness();
    const request = oversized.session.verb('gate.list', { prefixes: ['a'.repeat(MAX_FRAME_BYTES)] });
    oversized.children[0].send(HELLO);
    await expect(request).resolves.toMatchObject(TRANSPORT);
  });

  it('an oversize argument refuses only its own request and the session stays usable', async () => {
    const context = harness();
    const oversized = context.session.verb('gate.list', { prefixes: ['a'.repeat(MAX_FRAME_BYTES)] });
    const child = context.children[0];
    child.send(HELLO);
    await expect(oversized).resolves.toMatchObject({ ...TRANSPORT, reason: 'the gate.list request could not be encoded' });
    expect(context.session.closed).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    const next = context.session.verb('gate.list', ARGS);
    await vi.waitFor(() => expect(child.requests()).toHaveLength(1));
    child.send({ v: 1, id: child.requests()[0].id, ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    await expect(next).resolves.toEqual({ ok: true, result: { entries: [], truncated: false, skipped: 0 } });
  });

  it('control characters in the stderr tail never reach the failure reason', async () => {
    const context = harness();
    const first = context.session.verb('gate.list', ARGS);
    context.children[0].stderr.emit('data', Buffer.from('bad\u001b[31m\u0007 news\u0085\n'));
    context.children[0].emit('close', 1, null);
    const result = await first;
    const reason = 'reason' in result ? result.reason : '';
    expect(reason).toContain('bad[31m news');
    expect([...reason].some((ch) => ch.charCodeAt(0) < 0x20 || (ch.charCodeAt(0) >= 0x7f && ch.charCodeAt(0) <= 0x9f))).toBe(false);
  });

  it('the session ends on close, which follows the last stderr data, not on exit', async () => {
    const context = harness();
    const first = context.session.verb('gate.list', ARGS);
    context.children[0].emit('exit', 1, null);
    context.children[0].stderr.emit('data', Buffer.from('late diagnostics'));
    context.children[0].emit('close', 1, null);
    const result = await first;
    expect(result).toMatchObject(TRANSPORT);
    expect('reason' in result ? result.reason : '').toContain('late diagnostics');
  });

  it('spawn failure or early exit before hello reports a transport failure', async () => {
    const throwing = new HostdSession({
      host: 'runner',
      spawner: () => {
        throw new Error('no ssh');
      },
    });
    await expect(throwing.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);

    const erroring = harness();
    const first = erroring.session.verb('gate.list', ARGS);
    erroring.children[0].emit('error', new Error('ENOENT'));
    await expect(first).resolves.toMatchObject(TRANSPORT);

    const exiting = harness();
    const second = exiting.session.verb('gate.list', ARGS);
    exiting.children[0].stderr.emit('data', Buffer.from(`dropped${'x'.repeat(5000)}command not found`));
    exiting.children[0].emit('close', 127, null);
    const result = await second;
    expect(result).toMatchObject(TRANSPORT);
    const reason = 'reason' in result ? result.reason : '';
    expect(reason).toContain('command not found');
    expect(reason).not.toContain('dropped');
    expect(reason.length).toBeLessThan(4200);
  });

  it('a hello timeout kills the child and reports a transport failure', async () => {
    vi.useFakeTimers();
    const context = harness({ helloTimeoutMs: 100 });
    const result = context.session.verb('gate.list', ARGS);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject(TRANSPORT);
    expect(context.children[0].kill).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a request that times out is reported as a transport failure, never as a refusal', async () => {
    vi.useFakeTimers();
    const context = harness({ requestTimeoutMs: 100 });
    const { result, child } = await inFlight(context);
    await vi.advanceTimersByTimeAsync(50);
    const other = context.session.verb('gate.list', ARGS);
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toMatchObject(TRANSPORT);
    await expect(other).resolves.toMatchObject(TRANSPORT);
    expect(child.kill).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an unsafe ssh alias is refused before any spawn', async () => {
    const context = harness({ host: '-oProxyCommand=x' });
    await expect(context.session.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
    expect(context.spawner).not.toHaveBeenCalled();
  });

  it('session unrefs the child and does not keep the process alive when idle', async () => {
    vi.useFakeTimers();
    const context = harness();
    const { result, child } = await inFlight(context);
    child.send({ v: 1, id: '1', ok: true, result: { entries: [], truncated: false, skipped: 0 } });
    await result;
    expect(child.unref).toHaveBeenCalled();
    expect(child.stdin.unref).toHaveBeenCalled();
    expect(child.stdout.unref).toHaveBeenCalled();
    expect(child.stderr.unref).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await context.session.close();
  });

  it('explicit close terminates the session and no listeners or timers leak across passes', async () => {
    vi.useFakeTimers();
    for (let pass = 0; pass < 3; pass += 1) {
      const context = harness();
      const { result, child } = await inFlight(context);
      await context.session.close();
      await context.session.close();
      await expect(result).resolves.toMatchObject(TRANSPORT);
      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.stdout.listenerCount('data')).toBe(0);
      expect(child.stderr.listenerCount('data')).toBe(0);
      expect(child.listenerCount('close')).toBe(0);
      // One inert sink remains so that a late error is not thrown.
      for (const target of [child, child.stdin, child.stdout, child.stderr]) {
        expect(target.listenerCount('error')).toBe(1);
      }
      expect(vi.getTimerCount()).toBe(0);
      await expect(context.session.verb('gate.list', ARGS)).resolves.toMatchObject(TRANSPORT);
      expect(context.spawner).toHaveBeenCalledTimes(1);
    }
    const idle = harness();
    await idle.session.close();
    expect(idle.spawner).not.toHaveBeenCalled();
  });
});
