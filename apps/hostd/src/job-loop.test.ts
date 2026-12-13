import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  MAX_LOG_CHUNK_BYTES,
  MAX_TTL_MS,
  decodeJobProtocolFrame,
  encodeCancelFrame,
  encodeFrame,
  encodeJobFrame,
  encodeLeaseGrantFrame,
  type CancelFrameInput,
  type JobFrameInput,
  type JsonObject,
  type LeaseGrantFrameInput,
} from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditLog, type AuditEntry, type AuditLog, type AuditWriteResult } from './audit-log.js';
import { handlerExecutor, runJobLoop, type JobEnd, type JobExecutor } from './job-loop.js';
import { createProcessGroup } from './process-group.js';
import { createPullTransport, type HttpRequest, type HttpResponse } from './pull-transport.js';
import type { VerbHandler, VerbHandlerOutcome } from './session.js';
import type { HostdTransport } from './transport.js';

const CANARY = 'CANARY-7f3a9c';
const PULL_CREDENTIAL = 'pull-credential-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const JOB_TOKEN = 'job-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SLEEP_TREE = 'sleep 30 & echo $!; wait';
const PROBE_RESULT: JsonObject = { agentVersion: '1.0.0', protocolVersion: 1, worktreeRoots: [] };

afterEach(() => {
  delete process.env['FLEET_TEST_CANARY'];
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const flush = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick += 1) await settle();
};

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

interface Harness {
  readonly transport: HostdTransport;
  readonly sent: Record<string, unknown>[];
  readonly state: { closed: boolean; finalized: boolean };
  push(frame: object): void;
  end(): void;
}

function harness(): Harness {
  const inbox: Record<string, unknown>[] = [];
  const sent: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const state = { closed: false, finalized: false };
  const transport: HostdTransport = {
    async *receive() {
      try {
      for (;;) {
        const next = inbox.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
      } finally {
        state.finalized = true;
      }
    },
    send(frame) {
      sent.push(frame);
    },
    close() {
      state.closed = true;
      ended = true;
      wake?.();
    },
  };
  return {
    transport,
    sent,
    state,
    push(frame) {
      inbox.push({ ...frame });
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
  };
}

function clock(start = 1_000_000) {
  let current = start;
  let seq = 0;
  const timers = new Map<number, { readonly at: number; readonly callback: () => void }>();
  return {
    now: (): number => current,
    setTimer(callback: () => void, ms: number): unknown {
      seq += 1;
      timers.set(seq, { at: current + ms, callback });
      return seq;
    },
    clearTimer(handle: unknown): void {
      timers.delete(handle as number);
    },
    async advance(ms: number): Promise<void> {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        current = due[1].at;
        due[1].callback();
        await flush();
      }
      current = target;
      await flush();
    },
  };
}

interface Setup {
  readonly h: Harness;
  readonly c: ReturnType<typeof clock>;
  readonly entries: AuditEntry[];
  readonly lines: string[];
  readonly loop: Promise<JobEnd[]>;
}

function setup(
  executor: JobExecutor,
  options: { readonly registered?: readonly string[]; readonly refuse?: (entry: AuditEntry) => boolean; readonly events?: string[]; readonly hold?: (entry: AuditEntry) => Promise<void> | undefined; readonly maxJobs?: number } = {},
): Setup {
  const h = harness();
  const c = clock();
  const entries: AuditEntry[] = [];
  const lines: string[] = [];
  const writer = createAuditLog({
    append: async (line: string) => {
      lines.push(line);
    },
  });
  const audit: AuditLog = {
    record: async (entry): Promise<AuditWriteResult> => {
      entries.push(entry);
      await options.hold?.(entry);
      options.events?.push(entry.outcome === 'intent' ? 'intent' : 'result');
      if (options.refuse?.(entry)) return { ok: false, reason: 'write-failed' };
      return writer.record(entry);
    },
  };
  const loop = runJobLoop({
    transport: h.transport,
    executor,
    registered: new Set(options.registered ?? ['host.probe']),
    audit,
    group: createProcessGroup(),
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    maxJobs: options.maxJobs ?? 10,
    killGraceMs: 200,
  });
  return { h, c, entries, lines, loop };
}

const grant = (now: number, over: Partial<LeaseGrantFrameInput> = {}) =>
  encodeLeaseGrantFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, expiresAt: now + 1_000, jobToken: JOB_TOKEN, ...over });

const job = (now: number, over: Partial<JobFrameInput> = {}) =>
  encodeJobFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, verb: 'host.probe', args: {}, expiresAt: now + 1_000, ...over });

const cancel = (reason: CancelFrameInput['reason'], over: Partial<CancelFrameInput> = {}) =>
  encodeCancelFrame({ jobId: 'job-1', leaseId: 'lease-1', epoch: 1, reason, ...over });

function gated(log: string[]) {
  let resolveRun: (outcome: VerbHandlerOutcome) => void = () => undefined;
  const executor: JobExecutor = (_job, ctx) =>
    new Promise<VerbHandlerOutcome>((resolve) => {
      log.push('run');
      resolveRun = resolve;
      ctx.signal.addEventListener('abort', () => resolve({ ok: false, code: 'internal' }), { once: true });
    });
  return { executor, complete: (outcome: VerbHandlerOutcome = { ok: true, result: {} }) => resolveRun(outcome) };
}

const sleepingTree: JobExecutor = async (_job, ctx) => {
  const result = await ctx.group.run('sh', ['-c', SLEEP_TREE], {
    cwd: '/',
    timeoutMs: 20_000,
    maxOutputBytes: 4096,
    onOutput: (stream, bytes) => ctx.log(stream, bytes),
  });
  return result.ok ? { ok: true, result: {} } : { ok: false, code: 'internal' };
};

const logText = (sent: readonly Record<string, unknown>[]): string =>
  sent
    .filter((frame) => frame['type'] === 'log.chunk')
    .map((frame) => Buffer.from((frame['data'] as { b64: string }).b64, 'base64').toString('utf8'))
    .join('');

/** The `outcome.json` artifacts a loop sent, one decoded payload per final chunk. */
function outcomesOf(sent: readonly Record<string, unknown>[]): unknown[] {
  const parts: Buffer[] = [];
  const outcomes: unknown[] = [];
  for (const frame of sent.filter((entry) => entry['type'] === 'artifact' && entry['name'] === 'outcome.json')) {
    parts.push(Buffer.from((frame['data'] as { b64: string }).b64, 'base64'));
    if (frame['final'] === true) {
      outcomes.push(JSON.parse(Buffer.concat(parts.splice(0)).toString('utf8')));
    }
  }
  return outcomes;
}

const endsOf = (ends: readonly JobEnd[]) => ends.map((end) => end.end);

describe('runJobLoop lease rules', () => {
  it('lease taken and renewed before expiry', async () => {
    const log: string[] = [];
    const g = gated(log);
    const s = setup(g.executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => log.length === 1);
    await s.c.advance(500);
    expect(s.h.sent.some((frame) => frame['type'] === 'lease.renew')).toBe(true);
    s.h.push(grant(s.c.now()));
    await flush();
    await s.c.advance(900);
    expect(s.entries.some((entry) => entry.id === 'job-1/result')).toBe(false);
    g.complete();
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'ok' }]);
  });

  it('a renewal refused as stale ends the job and reports it', async () => {
    const refusals: Partial<LeaseGrantFrameInput>[] = [{ expiresAt: 1_000 }, { epoch: 2, expiresAt: 1_500 }];
    for (const refusal of refusals) {
      const log: string[] = [];
      const g = gated(log);
      const s = setup(g.executor);
      s.h.push(grant(s.c.now()));
      s.h.push(job(s.c.now()));
      await waitUntil(() => log.length === 1);
      s.h.push(grant(s.c.now(), { ...refusal, expiresAt: s.c.now() + (refusal.expiresAt ?? 0) }));
      await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
      s.h.end();
      expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'lease-stale' }]);
    }
  });

  it('a higher epoch frame ends the job as lease-stale', async () => {
    const log: string[] = [];
    const g = gated(log);
    const s = setup(g.executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => log.length === 1);
    s.h.push(job(s.c.now(), { epoch: 2 }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'lease-stale' }]);
  });

  it('a replayed lower epoch frame is dropped and does not renew', async () => {
    const log: string[] = [];
    const g = gated(log);
    const s = setup(g.executor);
    s.h.push(grant(s.c.now(), { epoch: 2 }));
    s.h.push(job(s.c.now(), { epoch: 2 }));
    await waitUntil(() => log.length === 1);
    s.h.push(grant(s.c.now(), { epoch: 1, expiresAt: s.c.now() + 5_000 }));
    await flush();
    await s.c.advance(1_000);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 2, end: 'lease-lost' }]);
  });

  it('a grant for another job while one is held is not taken', async () => {
    const log: string[] = [];
    const g = gated(log);
    const s = setup(g.executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => log.length === 1);
    s.h.push(grant(s.c.now(), { jobId: 'job-2', leaseId: 'lease-2' }));
    s.h.push(job(s.c.now(), { jobId: 'job-2', leaseId: 'lease-2' }));
    await flush();
    expect(log).toEqual(['run']);
    expect(s.entries.some((entry) => entry.id === 'job-2/intent')).toBe(false);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'lease-stale' }]);
  });

  it('a job frame that does not match the held grant is never executed', async () => {
    const log: string[] = [];
    const g = gated(log);
    const s = setup(g.executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), { leaseId: 'lease-9' }));
    await flush();
    s.h.end();
    expect(log).toEqual([]);
    expect(endsOf(await s.loop)).toEqual(['lease-stale']);
  });

  it('a missed renewal ends the job as lease-lost and kills the group', async () => {
    const s = setup(sleepingTree);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => logText(s.h.sent).includes('\n'));
    const pid = Number(logText(s.h.sent).trim());
    await s.c.advance(1_000);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    await waitUntil(() => !isAlive(pid));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'lease-lost' }]);
  });

  it('cancel kills the whole process group', async () => {
    const s = setup(sleepingTree);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => logText(s.h.sent).includes('\n'));
    const pid = Number(logText(s.h.sent).trim());
    s.h.push(cancel('operator'));
    await waitUntil(() => !isAlive(pid));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'cancelled' }]);
  });

  it('cancel ends the job as cancelled even when the executor never settles', async () => {
    const s = setup(() => new Promise<VerbHandlerOutcome>(() => undefined));
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await flush();
    s.h.push(cancel('operator'));
    await flush();
    await s.c.advance(200);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'cancelled' }]);
    expect(s.entries.map((entry) => entry.outcome)).toEqual(['intent', 'cancelled']);
  });

  it('grant expiry is milliseconds since the Unix epoch and bounded by MAX_TTL_MS', async () => {
    const s = setup(gated([]).executor);
    s.h.push(grant(s.c.now(), { expiresAt: 1_000 }));
    s.h.push(grant(s.c.now(), { expiresAt: s.c.now() + MAX_TTL_MS + 1 }));
    await flush();
    s.h.end();
    expect(await s.loop).toEqual([
      { jobId: 'job-1', epoch: 1, end: 'lease-stale' },
      { jobId: 'job-1', epoch: 1, end: 'lease-stale' },
    ]);
  });
});

const probeMap = (events: string[], handle: () => VerbHandlerOutcome = () => ({ ok: true, result: PROBE_RESULT })) =>
  new Map<string, VerbHandler>([
    [
      'host.probe',
      {
        handle: () => {
          events.push('run');
          return handle();
        },
      },
    ],
  ]);

describe('runJobLoop verbs, journal and results', () => {
  it('an unregistered or write verb is refused and never executed', async () => {
    const events: string[] = [];
    const handlers = new Map<string, VerbHandler>([
      [
        'host.probe',
        {
          handle: () => {
            events.push('run');
            return { ok: true, result: PROBE_RESULT };
          },
        },
      ],
      [
        'gate.start',
        {
          handle: () => {
            events.push('run');
            return { ok: true, result: {} };
          },
        },
      ],
    ]);
    const s = setup(handlerExecutor(handlers), { registered: ['host.probe', 'gate.start'] });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), { verb: 'gate.start' }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.push(grant(s.c.now(), { epoch: 2, jobId: 'job-2', leaseId: 'lease-2' }));
    s.h.push(job(s.c.now(), { epoch: 2, jobId: 'job-2', leaseId: 'lease-2', verb: 'nope.verb' }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-2/result'));
    s.h.end();
    expect(await s.loop).toEqual([
      { jobId: 'job-1', epoch: 1, end: 'refused-verb' },
      { jobId: 'job-2', epoch: 2, end: 'refused-verb' },
    ]);
    expect(events).toEqual([]);
    expect(s.entries.some((entry) => entry.outcome === 'intent')).toBe(false);
  });

  it('invalid args are refused before the intent is audited', async () => {
    const events: string[] = [];
    const s = setup(handlerExecutor(probeMap(events)));
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), { args: { unexpected: 1 } }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'invalid-args' }]);
    expect(s.entries.map((entry) => entry.outcome)).toEqual(['invalid-args']);
    expect(events).toEqual([]);
  });

  async function runProbe(handle: () => VerbHandlerOutcome) {
    const events: string[] = [];
    const s = setup(handlerExecutor(probeMap(events, handle)), { events });
    s.h.push(grant(s.c.now(), { epoch: 3 }));
    s.h.push(job(s.c.now(), { epoch: 3 }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    return { events, entries: s.entries, ends: await s.loop };
  }

  it('intent is audited before the handler runs and the result after, fenced by the epoch', async () => {
    const ok = await runProbe(() => ({ ok: true, result: PROBE_RESULT }));
    expect(ok.events).toEqual(['intent', 'run', 'result']);
    expect(ok.entries.map((entry) => [entry.id, entry.epoch, entry.outcome])).toEqual([
      ['job-1/intent', 3, 'intent'],
      ['job-1/result', 3, 'ok'],
    ]);
    expect(ok.ends).toEqual([{ jobId: 'job-1', epoch: 3, end: 'ok' }]);

    const thrown = await runProbe(() => {
      throw new Error('boom');
    });
    expect(thrown.ends).toEqual([{ jobId: 'job-1', epoch: 3, end: 'internal' }]);

    const refused = await runProbe(() => ({ ok: false, code: 'path-refused' }));
    expect(refused.ends).toEqual([{ jobId: 'job-1', epoch: 3, end: 'path-refused' }]);
  });

  it('an audit failure before the action prevents execution', async () => {
    const events: string[] = [];
    const intent = setup(handlerExecutor(probeMap(events)), {
      events,
      refuse: (entry) => entry.outcome === 'intent',
    });
    intent.h.push(grant(intent.c.now()));
    intent.h.push(job(intent.c.now()));
    await flush();
    intent.h.end();
    expect(await intent.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'audit-failed' }]);
    expect(events).toEqual(['intent']);

    const result = setup(handlerExecutor(probeMap([])), { refuse: (entry) => entry.outcome === 'ok' });
    result.h.push(grant(result.c.now()));
    result.h.push(job(result.c.now()));
    await flush();
    result.h.end();
    expect(await result.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'audit-failed' }]);
  });

  it('the credential is absent from child environment and audit log', async () => {
    process.env['FLEET_TEST_CANARY'] = CANARY;
    const executor: JobExecutor = async (_job, ctx) => {
      const result = await ctx.group.run('sh', ['-c', 'env'], {
        cwd: '/',
        timeoutMs: 10_000,
        maxOutputBytes: 65_536,
        onOutput: (stream, bytes) => ctx.log(stream, bytes),
      });
      return result.ok ? { ok: true, result: {} } : { ok: false, code: 'internal' };
    };
    const s = setup(executor);
    s.h.push(grant(s.c.now(), { jobToken: CANARY }));
    s.h.push(job(s.c.now()));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    await s.loop;
    const output = logText(s.h.sent);
    expect(output).toContain('PATH=');
    expect(output).not.toContain(CANARY);
    expect(s.lines.join('')).not.toContain(CANARY);
    expect(JSON.stringify(s.h.sent)).not.toContain(CANARY);
  });

  it('log chunks carry running offsets and stay under the 1 MiB frame cap', async () => {
    const executor: JobExecutor = async (_job, ctx) => {
      ctx.log('stdout', new Uint8Array(MAX_LOG_CHUNK_BYTES * 2 + 10).fill(0x61));
      ctx.log('stderr', new Uint8Array([0x62]));
      ctx.log('stdout', new Uint8Array([0x63]));
      return { ok: true, result: {} };
    };
    const s = setup(executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    await s.loop;
    const chunks = s.h.sent.filter((frame) => frame['type'] === 'log.chunk');
    const shape = chunks.map((frame) => [frame['stream'], frame['offset'], (frame['data'] as { bytes: number }).bytes]);
    expect(shape).toEqual([
      ['stdout', 0, MAX_LOG_CHUNK_BYTES],
      ['stdout', MAX_LOG_CHUNK_BYTES, MAX_LOG_CHUNK_BYTES],
      ['stdout', MAX_LOG_CHUNK_BYTES * 2, 10],
      ['stderr', 0, 1],
      ['stdout', MAX_LOG_CHUNK_BYTES * 2 + 10, 1],
    ]);
    for (const frame of chunks) {
      expect(encodeFrame(frame).byteLength - 1).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      expect(decodeJobProtocolFrame(frame).ok).toBe(true);
    }
  });

  it('a result larger than one artifact chunk is split with final on the last chunk and each digest verified', async () => {
    const data = 'x'.repeat(MAX_ARTIFACT_CHUNK_BYTES + 100);
    const executor: JobExecutor = async () => ({ ok: true, result: { data } });
    const s = setup(executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    await s.loop;
    const artifacts = s.h.sent.filter((frame) => frame['type'] === 'artifact');
    expect(artifacts.map((frame) => [frame['offset'], frame['final']])).toEqual([
      [0, false],
      [MAX_ARTIFACT_CHUNK_BYTES, true],
    ]);
    const parts: Buffer[] = [];
    for (const frame of artifacts) {
      const decoded = decodeJobProtocolFrame(frame);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok || decoded.value.type !== 'artifact') throw new Error('artifact frame refused');
      const bytes = Buffer.from(decoded.value.data.b64, 'base64');
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(decoded.value.sha256);
      parts.push(bytes);
    }
    expect(Buffer.concat(parts).toString('utf8')).toBe(JSON.stringify({ ok: true, result: { data } }));
  });
});

describe('runJobLoop outcome artifact', () => {
  it('a refused verb sends exactly one typed outcome.json', async () => {
    const s = setup(handlerExecutor(new Map()), { registered: ['host.probe', 'gate.start'] });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), { verb: 'gate.start' }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'refused-verb' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'refused-verb' }]);
  });

  it('invalid args send exactly one typed outcome.json', async () => {
    const s = setup(handlerExecutor(probeMap([])));
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), { args: { unexpected: 1 } }));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'invalid-args' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'invalid-args' }]);
  });

  it('an intent audit failure sends exactly one typed outcome.json', async () => {
    const s = setup(handlerExecutor(probeMap([])), { refuse: (entry) => entry.outcome === 'intent' });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await flush();
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'audit-failed' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'audit-failed' }]);
  });

  it('a result audit failure sends exactly one typed outcome.json', async () => {
    const s = setup(handlerExecutor(probeMap([])), { refuse: (entry) => entry.outcome === 'ok' });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await flush();
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'audit-failed' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'audit-failed' }]);
  });

  it('a cancellation where the executor never settles sends exactly one typed outcome.json', async () => {
    const s = setup(() => new Promise<VerbHandlerOutcome>(() => undefined));
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await flush();
    s.h.push(cancel('operator'));
    await flush();
    await s.c.advance(200);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'cancelled' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'cancelled' }]);
  });

  it('a normal result still sends exactly one outcome.json carrying the result', async () => {
    const s = setup(handlerExecutor(probeMap([], () => ({ ok: true, result: PROBE_RESULT }))));
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    await s.loop;
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: true, result: PROBE_RESULT }]);
  });

  it('a send that throws on an outcome chunk ends the job as transport-failed', async () => {
    const data = 'x'.repeat(MAX_ARTIFACT_CHUNK_BYTES + 100);
    const s = setup(async () => ({ ok: true, result: { data } }));
    const transport = s.h.transport as { send: (frame: Record<string, unknown>) => void };
    const original = transport.send;
    transport.send = (frame) => {
      if (frame['type'] === 'artifact') throw new Error('queue-full');
      original(frame);
    };
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'transport-failed' }]);
  });

  it('a lease cancelled before its job frame sends one typed outcome.json', async () => {
    const s = setup(handlerExecutor(probeMap([])));
    s.h.push(grant(s.c.now()));
    await flush();
    s.h.push(cancel('operator'));
    await flush();
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'cancelled' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'cancelled' }]);
  });

  it('an executor abandoned after its lease ended cannot start a new child', async () => {
    let release: () => void = () => undefined;
    let late: Promise<{ ok: boolean }> | undefined;
    const executor: JobExecutor = async (_job, ctx) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      late = ctx.group.run('sh', ['-c', 'exit 0'], { cwd: '/', timeoutMs: 5_000, maxOutputBytes: 64 });
      return { ok: true, result: {} };
    };
    const s = setup(executor);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await flush();
    s.h.push(cancel('operator'));
    await flush();
    await s.c.advance(200);
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    release();
    await waitUntil(() => late !== undefined);
    expect((await late)?.ok).toBe(false);
    s.h.end();
    await s.loop;
  });

  it('a same-epoch job frame for another lease ends the held job, kills its group and reports it', async () => {
    const s = setup(sleepingTree);
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => logText(s.h.sent).includes('\n'));
    const pid = Number(logText(s.h.sent).trim());
    s.h.push(job(s.c.now(), { leaseId: 'lease-9' }));
    await waitUntil(() => !isAlive(pid));
    await waitUntil(() => s.entries.some((entry) => entry.id === 'job-1/result'));
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'lease-stale' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'lease-stale' }]);
  });

  it('a cancel that arrives while the result audit write is pending leaves the record and the reported end in agreement', async () => {
    let release: () => void = () => undefined;
    let held = false;
    const s = setup(handlerExecutor(probeMap([])), {
      hold: (entry) => {
        if (entry.id !== 'job-1/result') return undefined;
        held = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => held);
    s.h.push(cancel('operator'));
    await flush();
    release();
    await flush();
    s.h.end();
    const ends = await s.loop;
    const recorded = s.entries.find((entry) => entry.id === 'job-1/result')?.outcome;
    expect(ends.map((end) => end.end)).toEqual([recorded]);
  });

  it('an outcome send that fails for a lease cancelled before its job frame is reported as transport-failed', async () => {
    const s = setup(handlerExecutor(probeMap([])));
    const transport = s.h.transport as { send: (frame: Record<string, unknown>) => void };
    transport.send = () => {
      throw new Error('queue-full');
    };
    s.h.push(grant(s.c.now()));
    await flush();
    s.h.push(cancel('operator'));
    await flush();
    s.h.end();
    expect(await s.loop).toEqual([{ jobId: 'job-1', epoch: 1, end: 'transport-failed' }]);
  });

  it('when maxJobs stops the loop the transport is closed and the read iterator is finished', async () => {
    const s = setup(handlerExecutor(probeMap([])), { maxJobs: 1 });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await s.loop;
    expect(s.h.state.closed).toBe(true);
    expect(s.h.state.finalized).toBe(true);
  });

  it.each([
    ['refused-verb', { verb: 'gate.start' }],
    ['invalid-args', { args: { unexpected: 1 } }],
  ])('a cancel while the %s result audit write is pending leaves the record and the reported end in agreement', async (code, over) => {
    let release: () => void = () => undefined;
    let held = false;
    const s = setup(handlerExecutor(probeMap([])), {
      registered: ['host.probe', 'gate.start'],
      hold: (entry) => {
        if (entry.id !== 'job-1/result') return undefined;
        held = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now(), over));
    await waitUntil(() => held);
    s.h.push(cancel('operator'));
    await flush();
    release();
    await flush();
    s.h.end();
    const ends = await s.loop;
    expect(s.entries.find((entry) => entry.id === 'job-1/result')?.outcome).toBe(code);
    expect(ends.map((end) => end.end)).toEqual([code]);
  });

  it('runJobLoop returns promptly at maxJobs while a pull request is in flight, because close aborts it', async () => {
    const c = clock();
    const encoded = (frames: readonly object[]): Uint8Array =>
      new TextEncoder().encode(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
    let pulls = 0;
    let aborted = false;
    const client = {
      request: (request: HttpRequest): Promise<HttpResponse> => {
        if (!request.url.endsWith('/runner/v1/leases')) return Promise.resolve({ status: 200, body: new Uint8Array() });
        pulls += 1;
        if (pulls === 1) return Promise.resolve({ status: 200, body: encoded([grant(c.now()), job(c.now())]) });
        return new Promise<HttpResponse>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
    };
    const transport = createPullTransport({
      client,
      auth: { credentialHeaders: (use) => ({ authorization: use.kind === 'job' ? `Bearer ${use.jobToken}` : `Bearer ${PULL_CREDENTIAL}` }) },
      baseUrl: 'https://runner.example.test',
      verbs: ['host.probe'],
      pollIntervalMs: 10,
      requestTimeoutMs: 60_000,
      sleep: async () => undefined,
      maxQueued: 8,
    });
    const audit: AuditLog = { record: async () => ({ ok: true }) as AuditWriteResult };
    const started = Date.now();
    const ends = await runJobLoop({
      transport,
      executor: handlerExecutor(probeMap([])),
      registered: new Set(['host.probe']),
      audit,
      group: createProcessGroup(),
      now: c.now,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      maxJobs: 1,
      killGraceMs: 200,
    });
    expect(ends.map((end) => end.end)).toEqual(['ok']);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('at maxJobs the outcome.json post reaches the client before runJobLoop returns', async () => {
    const c = clock();
    const encoded = (frames: readonly object[]): Uint8Array =>
      new TextEncoder().encode(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
    let pulls = 0;
    const posted: Uint8Array[] = [];
    const client = {
      request: (request: HttpRequest): Promise<HttpResponse> => {
        if (!request.url.endsWith('/runner/v1/leases')) {
          return new Promise<HttpResponse>((resolve, reject) => {
            const timer = setTimeout(() => {
              posted.push(request.body);
              resolve({ status: 200, body: new Uint8Array() });
            }, 30);
            request.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        pulls += 1;
        if (pulls === 1) return Promise.resolve({ status: 200, body: encoded([grant(c.now()), job(c.now())]) });
        return new Promise<HttpResponse>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    };
    const transport = createPullTransport({
      client,
      auth: { credentialHeaders: (use) => ({ authorization: use.kind === 'job' ? `Bearer ${use.jobToken}` : `Bearer ${PULL_CREDENTIAL}` }) },
      baseUrl: 'https://runner.example.test',
      verbs: ['host.probe'],
      pollIntervalMs: 10,
      requestTimeoutMs: 60_000,
      sleep: async () => undefined,
      maxQueued: 8,
    });
    const audit: AuditLog = { record: async () => ({ ok: true }) as AuditWriteResult };
    const ends = await runJobLoop({
      transport,
      executor: handlerExecutor(probeMap([])),
      registered: new Set(['host.probe']),
      audit,
      group: createProcessGroup(),
      now: c.now,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      maxJobs: 1,
      killGraceMs: 200,
    });
    expect(ends.map((end) => end.end)).toEqual(['ok']);
    const frames = posted.flatMap((body) =>
      new TextDecoder()
        .decode(body)
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
    expect(frames.every((frame) => decodeJobProtocolFrame(frame).ok)).toBe(true);
    expect(outcomesOf(frames)).toEqual([{ ok: true, result: PROBE_RESULT }]);
  });

  it('a cancel that arrives while the intent audit write is pending reports audit-failed', async () => {
    let release: () => void = () => undefined;
    let held = false;
    const s = setup(handlerExecutor(probeMap([])), {
      refuse: (entry) => entry.outcome === 'intent',
      hold: (entry) => {
        if (entry.id !== 'job-1/intent') return undefined;
        held = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await waitUntil(() => held);
    s.h.push(cancel('operator'));
    await flush();
    release();
    await flush();
    s.h.end();
    const ends = await s.loop;
    expect(ends).toEqual([{ jobId: 'job-1', epoch: 1, end: 'audit-failed' }]);
    expect(outcomesOf(s.h.sent)).toEqual([{ ok: false, code: 'audit-failed' }]);
  });

  it('runJobLoop awaits an async transport close', async () => {
    const s = setup(handlerExecutor(probeMap([])), { maxJobs: 1 });
    const transport = s.h.transport as { close: () => Promise<void> };
    transport.close = () => {
      s.h.end();
      return (async () => {
        await settle();
        s.h.state.closed = true;
      })();
    };
    s.h.push(grant(s.c.now()));
    s.h.push(job(s.c.now()));
    await s.loop;
    expect(s.h.state.closed).toBe(true);
  });
});
