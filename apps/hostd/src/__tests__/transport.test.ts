import { MAX_FRAME_BYTES, encodeFrame, type JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it } from 'vitest';
import { createAuditLog, type AuditSink } from '../audit-log.js';
import type { ConfigLoadResult } from '../config.js';
import { createHostProbeHandler } from '../handlers/host-probe.js';
import { runSession, type VerbHandler, type VerbHandlerOutcome } from '../session.js';
import { createStdioTransport } from '../stdio-transport.js';
import type { HostdTransport } from '../transport.js';

const AGENT = '0.1.0';
const CONFIG_OK: ConfigLoadResult = {
  ok: true,
  config: { worktreeRoots: ['/srv/wt'], auditLogPath: '/state/audit.jsonl', gateStateDir: '/state/gate-jobs' },
};

type Frame = Record<string, unknown>;

class FakeTransport implements HostdTransport {
  readonly sent: Frame[] = [];
  closes = 0;
  sendAttempts = 0;
  /** Throws from `send` for the frames this matches. */
  rejects: (frame: Frame) => boolean = () => false;
  private readonly queue: unknown[] = [];
  private state: 'open' | 'ended' | 'failed' = 'open';
  private wake: (() => void) | undefined;

  push(frame: unknown): void {
    this.queue.push(frame);
    this.wake?.();
  }

  end(): void {
    this.state = 'ended';
    this.wake?.();
  }

  fail(): void {
    this.state = 'failed';
    this.wake?.();
  }

  async *receive(): AsyncGenerator<Frame> {
    for (;;) {
      if (this.queue.length > 0) {
        yield this.queue.shift() as Frame;
      } else if (this.state === 'ended') {
        return;
      } else if (this.state === 'failed') {
        throw new Error('transport failure');
      } else {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    }
  }

  send(frame: Frame): void {
    this.sendAttempts += 1;
    if (this.rejects(frame)) throw new Error('send failure');
    this.sent.push(frame);
  }

  close(): void {
    this.closes += 1;
  }

  responsesFor(id: string): Frame[] {
    return this.sent.filter((frame) => frame['id'] === id);
  }
}

const probeHandler = (config: ConfigLoadResult): VerbHandler => ({
  handle: (args: unknown): VerbHandlerOutcome => ({
    ok: true,
    result: createHostProbeHandler({ agentVersion: AGENT, config }).handle(args),
  }),
});

const answering = (result: JsonObject): VerbHandler => ({ handle: () => ({ ok: true, result }) });

interface StartOptions {
  readonly config?: ConfigLoadResult;
  readonly handlers?: ReadonlyMap<string, VerbHandler>;
  readonly audit?: AuditSink;
  readonly maxInFlight?: number;
  readonly transport?: FakeTransport;
}

function start(options: StartOptions = {}) {
  const transport = options.transport ?? new FakeTransport();
  const config = options.config ?? CONFIG_OK;
  const auditLines: string[] = [];
  const done = runSession({
    transport,
    config,
    handlers: options.handlers ?? new Map([['host.probe', probeHandler(config)]]),
    audit: createAuditLog(
      options.audit ?? {
        append: async (line: string) => {
          auditLines.push(line);
        },
      },
    ),
    agentVersion: AGENT,
    ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
  });
  return { transport, done, auditLines };
}

function request(id: string, verb = 'host.probe', args: JsonObject = {}) {
  return { v: 1, id, epoch: 0, verb, args };
}

const refusal = (id: string, code: string) => ({ v: 1, id, ok: false, error: { code } });

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('hostd session over a transport', () => {
  it('sends hello, dispatches host.probe and a custom handler, and exits 0 with the transport closed', async () => {
    const inspected = { head: 'abc123', status: { bytes: 0, b64: '' }, exists: [] } as JsonObject;
    const { transport, done } = start({
      handlers: new Map([
        ['host.probe', probeHandler(CONFIG_OK)],
        ['worktree.inspect', answering(inspected)],
      ]),
    });
    transport.push(request('p1'));
    transport.push(request('w1', 'worktree.inspect', { worktree: '/srv/wt/a', existsPaths: [] }));
    transport.end();
    expect(await done).toBe(0);
    expect(transport.sent[0]).toEqual({
      hello: 'fleet-hostd',
      protocol: 1,
      agent: AGENT,
      verbs: ['host.probe', 'worktree.inspect'],
    });
    expect(transport.responsesFor('p1')).toEqual([
      { v: 1, id: 'p1', ok: true, result: { agentVersion: AGENT, protocolVersion: 1, worktreeRoots: ['/srv/wt'] } },
    ]);
    expect(transport.responsesFor('w1')).toEqual([{ v: 1, id: 'w1', ok: true, result: inspected }]);
    expect(transport.closes).toBe(1);
  });

  it('returns 1 and closes transport when receive throws', async () => {
    const { transport, done } = start();
    transport.fail();
    expect(await done).toBe(1);
    expect(transport.closes).toBe(1);
  });

  it('returns 1 and closes transport on null, array, or throwing-getter frame', async () => {
    const hostile = {
      get id(): string {
        throw new Error('hostile');
      },
    };
    const arrayWithId = Object.assign([], { id: 'arr' });
    for (const frame of [null, 7, 'text', arrayWithId, hostile, {}, { id: 7 }]) {
      const { transport, done } = start();
      transport.push(frame);
      transport.push(request('after'));
      expect(await done).toBe(1);
      expect(transport.sent).toHaveLength(1);
      expect(transport.closes).toBe(1);
    }
  });

  it('sends nothing for work still running when the session ends on a bad frame', async () => {
    let release: (outcome: VerbHandlerOutcome) => void = () => undefined;
    const handler: VerbHandler = {
      handle: () =>
        new Promise<VerbHandlerOutcome>((resolve) => {
          release = resolve;
        }),
    };
    const { transport, done, auditLines } = start({ handlers: new Map([['host.probe', handler]]) });
    transport.push(request('p1'));
    transport.push(null);
    expect(await done).toBe(1);
    release({ ok: false, code: 'internal' });
    await until(() => auditLines.length === 1);
    expect(auditLines).toHaveLength(1);
    expect(transport.sent).toHaveLength(1);
  });

  it('audits internal, not ok, when the result is unencodable', async () => {
    const result = { agentVersion: AGENT, protocolVersion: 1, worktreeRoots: [`/${'a'.repeat(MAX_FRAME_BYTES)}`] };
    const { transport, done, auditLines } = start({ handlers: new Map([['host.probe', answering(result)]]) });
    transport.push(request('big'));
    transport.end();
    expect(await done).toBe(0);
    expect(auditLines.map((line) => (JSON.parse(line) as Frame)['outcome'])).toEqual(['internal']);
    expect(transport.responsesFor('big')).toEqual([refusal('big', 'internal')]);
  });

  it('sends no second answer when sending an audited response fails', async () => {
    const transport = new FakeTransport();
    transport.rejects = (frame) => frame['ok'] === true;
    const { done, auditLines } = start({ transport });
    transport.push(request('p1'));
    transport.end();
    expect(await done).toBe(0);
    expect(transport.sendAttempts).toBe(2);
    expect(transport.responsesFor('p1')).toEqual([]);
    expect(auditLines.map((line) => (JSON.parse(line) as Frame)['outcome'])).toEqual(['ok']);
  });

  it('ends the session with 1 when a synchronous refusal cannot be sent, without a retry', async () => {
    const transport = new FakeTransport();
    transport.rejects = (frame) => frame['id'] !== undefined;
    const { done } = start({ transport });
    transport.push(request('n1', 'nope'));
    transport.end();
    expect(await done).toBe(1);
    // The hello and the one refusal.
    expect(transport.sendAttempts).toBe(2);
    expect(transport.closes).toBe(1);
  });

  it('rejects when the hello cannot be sent', async () => {
    const transport = new FakeTransport();
    transport.rejects = () => true;
    const { done } = start({ transport });
    transport.end();
    await expect(done).rejects.toThrow('send failure');
  });

  it('keeps the exit code when close fails', async () => {
    for (const [finish, code] of [
      ['end', 0],
      ['fail', 1],
    ] as const) {
      const transport = new FakeTransport();
      transport.close = () => {
        throw new Error('close failure');
      };
      const { done } = start({ transport });
      transport[finish]();
      expect(await done).toBe(code);
    }
  });

  it('preserves typed refusals over fake transport', async () => {
    const unconfigured = start({
      config: { ok: false, reason: 'not-registered' } as unknown as ConfigLoadResult,
      handlers: new Map([['worktree.inspect', answering({})]]),
    });
    unconfigured.transport.push(request('c1', 'worktree.inspect'));
    unconfigured.transport.end();
    expect(await unconfigured.done).toBe(0);
    expect(unconfigured.transport.responsesFor('c1')).toEqual([refusal('c1', 'not-registered')]);

    let release: (outcome: VerbHandlerOutcome) => void = () => undefined;
    const busy = start({
      maxInFlight: 1,
      handlers: new Map<string, VerbHandler>([
        [
          'host.probe',
          {
            handle: () =>
              new Promise<VerbHandlerOutcome>((resolve) => {
                release = resolve;
              }),
          },
        ],
      ]),
    });
    busy.transport.push(request('b1'));
    busy.transport.push(request('b2'));
    await until(() => busy.transport.responsesFor('b2').length === 1);
    release({ ok: false, code: 'not-registered' });
    busy.transport.end();
    expect(await busy.done).toBe(0);
    expect(busy.transport.responsesFor('b2')).toEqual([refusal('b2', 'busy')]);
    expect(busy.transport.responsesFor('b1')).toEqual([refusal('b1', 'not-registered')]);

    const unaudited = start({
      audit: {
        append: async () => {
          throw new Error('disk full');
        },
      },
    });
    unaudited.transport.push(request('a1'));
    unaudited.transport.end();
    expect(await unaudited.done).toBe(0);
    expect(unaudited.transport.responsesFor('a1')).toEqual([refusal('a1', 'internal')]);
  });
});

describe('stdio transport', () => {
  it('yields no frame from a chunk that fails to decode', async () => {
    const chunk = Buffer.concat([encodeFrame({ id: 'ok' }), Buffer.from('[]\n')]);
    const transport = createStdioTransport({
      input: (async function* () {
        yield chunk;
      })(),
      output: { write: () => true },
    });
    const received: Frame[] = [];
    await expect(
      (async () => {
        for await (const frame of transport.receive()) received.push(frame);
      })(),
    ).rejects.toThrow('not-an-object');
    expect(received).toEqual([]);
  });

  it('writes no response after a malformed frame that follows a request without a gap', async () => {
    const written: Uint8Array[] = [];
    const config = CONFIG_OK;
    const done = runSession({
      input: (async function* () {
        yield Buffer.from(JSON.stringify(request('p1')) + '\n');
        yield Buffer.from('[]\n');
      })(),
      output: { write: (bytes: Uint8Array) => written.push(bytes) },
      config,
      handlers: new Map([['host.probe', probeHandler(config)]]),
      audit: createAuditLog({ append: async () => undefined }),
      agentVersion: AGENT,
    });
    expect(await done).toBe(1);
    expect(written).toHaveLength(1);
    expect(Buffer.from(written[0] as Uint8Array).toString()).toContain('"hello"');
  });

  it('writes nothing once closed', async () => {
    const written: Uint8Array[] = [];
    const transport = createStdioTransport({
      input: (async function* () {})(),
      output: { write: (bytes) => written.push(bytes) },
    });
    transport.send({ id: 'one' });
    await transport.close();
    transport.send({ id: 'two' });
    expect(written).toEqual([encodeFrame({ id: 'one' })]);
  });
});
