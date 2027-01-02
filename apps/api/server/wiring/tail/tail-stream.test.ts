import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaneSessionSourceKind } from '@fleet/work-execution';
import {
  KEEP_ALIVE_LINE,
  TAIL_STREAM_MAX_OPEN,
  TAIL_STREAM_MAX_OPEN_PER_TOKEN,
  TAIL_STREAM_MAX_QUEUE,
  TAIL_STREAM_MAX_QUEUE_BYTES,
  TailStream,
  hasTailStreamRoom,
  openTailStreamCount,
  openTailStreamCountForToken,
  parseTailAfter,
  setTailStreamMaxOpenForTests,
  setTailStreamMaxOpenPerTokenForTests,
  tailStreamMaxOpen,
  tailStreamMaxOpenPerToken,
  type TailStreamReadResult,
} from './tail-stream.js';

const ALLOWED: readonly LaneSessionSourceKind[] = ['runner', 'conductor'];
const ISO = '2026-12-22T00:00:00.000Z';

function event(overrides: Record<string, unknown> = {}, seq = 1, kind: LaneSessionSourceKind = 'runner') {
  return {
    schemaVersion: 1,
    source: { attemptId: 'att-1', kind },
    seq,
    at: ISO,
    kind: 'status',
    summary: {},
    redaction: 'none',
    ...overrides,
  };
}

function fakeSink(accept: () => boolean = () => true) {
  const chunks: string[] = [];
  let ended = false;
  return {
    chunks,
    get ended() { return ended; },
    sink: { write: (chunk: string) => { chunks.push(chunk); return accept(); }, end: () => { ended = true; } },
  };
}

const lines = (chunks: string[]) =>
  chunks.filter((chunk) => chunk !== KEEP_ALIVE_LINE).map((chunk) => JSON.parse(chunk) as Record<string, unknown>);

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  setTailStreamMaxOpenForTests(TAIL_STREAM_MAX_OPEN);
  setTailStreamMaxOpenPerTokenForTests(TAIL_STREAM_MAX_OPEN_PER_TOKEN);
});

describe('TailStream', () => {
  it('closes as unavailable when the reader rejects', async () => {
    vi.useFakeTimers();
    const rejectedPath = '/transport/' + 'session-body-1';
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => { throw new Error(`read of ${rejectedPath} failed`); },
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(lines(fake.chunks)).toEqual([{ control: 'unavailable', reason: 'reader-failed' }]);
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(fake.chunks.join('')).not.toContain(rejectedPath);
    } finally {
      stream.close();
    }
  });

  it('marks a gap on overflow', async () => {
    vi.useFakeTimers();
    let accepting = false;
    const fake = fakeSink(() => accepting);
    let sent = 0;
    const stream = new TailStream({
      read: async () => {
        const count = sent === 0 ? 256 : 2;
        const events = Array.from({ length: count }, (_, i) => event({}, sent + i + 1));
        sent += count;
        return { outcome: 'events', events };
      },
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(fake.chunks).toHaveLength(1);
      expect(stream.queuedLines).toBe(255);
      vi.advanceTimersByTime(250);
      await settle();
      expect(stream.queuedLines).toBe(256);
      expect(stream.queuedBytes).toBeLessThanOrEqual(256 * 1024);
      accepting = true;
      stream.drain();
      const written = lines(fake.chunks);
      expect(written.filter((line) => line.control === 'gap'))
        .toEqual([{ control: 'gap', reason: 'queue-overflow' }]);
      expect(written[0]).toMatchObject({ seq: 1 });
      expect(written[1]).toEqual({ control: 'gap', reason: 'queue-overflow' });
      expect(written[written.length - 1]).toMatchObject({ seq: 258 });
      expect(written.map((line) => line.seq)).not.toContain(2);
      expect(written.map((line) => line.seq)).not.toContain(3);
    } finally {
      stream.close();
    }

    let bigAccepting = false;
    const bigFake = fakeSink(() => bigAccepting);
    const bigEvents = Array.from({ length: 6 }, (_, i) => event({ text: 'a'.repeat(60_000) }, i + 1));
    const big = new TailStream({
      read: async () => ({ outcome: 'events', events: bigEvents }),
      after: null,
      allowedSources: ALLOWED,
      sink: bigFake.sink,
    });
    try {
      big.start();
      await settle();
      expect(big.queuedLines).toBeLessThanOrEqual(256);
      expect(big.queuedBytes).toBeLessThanOrEqual(256 * 1024);
      bigAccepting = true;
      big.drain();
      const written = lines(bigFake.chunks);
      expect(written.filter((line) => line.control === 'gap'))
        .toEqual([{ control: 'gap', reason: 'queue-overflow' }]);
      expect(written.map((line) => line.seq)).not.toContain(2);
      expect(written[written.length - 1]).toMatchObject({ seq: 6 });
    } finally {
      big.close();
    }
  });

  it('closes and ends the sink when the liveness check throws', async () => {
    vi.useFakeTimers();
    const fake = fakeSink();
    const before = openTailStreamCount();
    const isLive = vi.fn(() => { throw new Error('liveness failed'); });
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
      isLive,
    });
    try {
      stream.start();
      await settle();
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(openTailStreamCount()).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(isLive).toHaveBeenCalledTimes(1);
    } finally {
      stream.close();
    }
  });

  it('closes and ends the sink when writing an event throws', async () => {
    vi.useFakeTimers();
    const fake = fakeSink();
    const before = openTailStreamCount();
    const write = vi.fn(() => { throw new Error('write failed'); });
    const sink = {
      write,
      end: fake.sink.end,
    };
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [event()] }),
      after: null,
      allowedSources: ALLOWED,
      sink,
    });
    try {
      stream.start();
      await settle();
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(openTailStreamCount()).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      stream.close();
    }
  });

  it('closes and ends the sink when a keep-alive write throws', async () => {
    vi.useFakeTimers();
    const fake = fakeSink();
    const before = openTailStreamCount();
    const write = vi.fn(() => { throw new Error('keep-alive write failed'); });
    const sink = {
      write,
      end: fake.sink.end,
    };
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [] }),
      after: null,
      allowedSources: ALLOWED,
      sink,
    });
    try {
      stream.start();
      await settle();
      vi.advanceTimersByTime(15_000);
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(openTailStreamCount()).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      stream.close();
    }
  });

  it('marks a gap for a malformed cursor', async () => {
    vi.useFakeTimers();
    try {
      for (const bad of ['runner:abc', `runner:${'9'.repeat(64)}`, 'conductor:1', 'x']) {
        const read = vi.fn(async () => ({ outcome: 'events', events: [] }) as TailStreamReadResult);
        const fake = fakeSink();
        const stream = new TailStream({ read, after: bad, allowedSources: ['runner'], sink: fake.sink });
        try {
          stream.start();
          await settle();
          expect(lines(fake.chunks)).toEqual([{ control: 'gap', reason: 'invalid-after' }]);
          expect(read).toHaveBeenCalledWith(null);
        } finally {
          stream.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a non-event item without running its getters', async () => {
    vi.useFakeTimers();
    let getterRan = false;
    const withGetter = Object.defineProperty({}, 'schemaVersion', {
      enumerable: true,
      get: () => { getterRan = true; return 1; },
    });
    const proxied = new Proxy(event(), {
      get: () => { getterRan = true; return undefined; },
    });
    const items = [withGetter, proxied, 'text', 7, null, undefined];
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: items }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(lines(fake.chunks)).toEqual(
        items.map(() => ({ control: 'gap', reason: 'invalid-item' })),
      );
      expect(getterRan).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('refuses a hostile or oversized event list as a whole', async () => {
    vi.useFakeTimers();
    let iterated = false;
    const holey: unknown[] = new Array(3);
    holey[0] = event();
    holey[2] = event();
    const oversized = Array.from({ length: 257 }, () => event());
    const hostileLists: unknown[] = [
      new Proxy([event()], { get: () => { iterated = true; return undefined; } }),
      { 0: event(), length: 1 },
      holey,
      Object.defineProperty([event()], 0, {
        enumerable: true,
        get: () => { iterated = true; return event(); },
      }),
      oversized,
      null,
      undefined,
      'not-an-array',
      new Set([event()]),
    ];
    try {
      for (const events of hostileLists) {
        const fake = fakeSink();
        const stream = new TailStream({
          read: async () => ({ outcome: 'events', events }),
          after: null,
          allowedSources: ALLOWED,
          sink: fake.sink,
        });
        try {
          stream.start();
          await settle();
          expect(lines(fake.chunks)).toEqual([{ control: 'gap', reason: 'invalid-events' }]);
          expect(iterated).toBe(false);
        } finally {
          stream.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the slot once', () => {
    vi.useFakeTimers();
    expect(tailStreamMaxOpen()).toBe(64);
    const before = openTailStreamCount();
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      expect(openTailStreamCount()).toBe(before + 1);
      expect(vi.getTimerCount()).toBe(2);
      stream.close();
      stream.close();
      expect(openTailStreamCount()).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(fake.chunks).toEqual([]);
      setTailStreamMaxOpenForTests(2);
      expect(tailStreamMaxOpen()).toBe(2);
    } finally {
      stream.close();
    }
  });

  it('ends the stream when it is no longer live', async () => {
    vi.useFakeTimers();
    let live = true;
    const fake = fakeSink();
    const before = openTailStreamCount();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
      isLive: () => live,
    });
    try {
      stream.start();
      await settle();
      live = false;
      vi.advanceTimersByTime(250);
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(openTailStreamCount()).toBe(before);
    } finally {
      stream.close();
    }
  });

  it('writes nothing when a read settles after close', async () => {
    vi.useFakeTimers();
    let resolveRead: ((result: TailStreamReadResult) => void) | undefined;
    const fake = fakeSink();
    const stream = new TailStream({
      read: () => new Promise<TailStreamReadResult>((resolve) => { resolveRead = resolve; }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    stream.start();
    stream.close();
    resolveRead?.({ outcome: 'events', events: [event()] });
    await settle();
    expect(fake.chunks).toEqual([]);
    expect(fake.ended).toBe(false);
  });

  it('does not start a read while one is pending', async () => {
    vi.useFakeTimers();
    let resolveRead: ((result: TailStreamReadResult) => void) | undefined;
    const read = vi.fn(() => new Promise<TailStreamReadResult>((resolve) => { resolveRead = resolve; }));
    const fake = fakeSink();
    const stream = new TailStream({ read, after: null, allowedSources: ALLOWED, sink: fake.sink });
    try {
      stream.start();
      expect(read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(read).toHaveBeenCalledTimes(1);
      resolveRead?.({ outcome: 'events', events: [] });
      await settle();
      vi.advanceTimersByTime(250);
      expect(read).toHaveBeenCalledTimes(2);
      resolveRead?.({ outcome: 'events', events: [] });
      await settle();
    } finally {
      stream.close();
    }
  });

  it('drops an item with secret-shaped text', async () => {
    vi.useFakeTimers();
    const secret = 'AKIA' + 'A'.repeat(16);
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [event({ text: `value ${secret}` }, 1)] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(lines(fake.chunks)).toEqual([{ control: 'gap', reason: 'invalid-item' }]);
      expect(fake.chunks.join('')).not.toContain(secret);
    } finally {
      stream.close();
    }
  });

  it('drops an event from a source that is not allowed', async () => {
    vi.useFakeTimers();
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [event({}, 1, 'conductor')] }),
      after: null,
      allowedSources: ['runner'],
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(lines(fake.chunks)).toEqual([{ control: 'gap', reason: 'source-not-allowed' }]);
    } finally {
      stream.close();
    }
  });

  it('delivers valid events as one JSON line each and advances the cursor', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (after: string | null): Promise<TailStreamReadResult> => ({
      outcome: 'events',
      events: after === null ? [event({}, 1)] : [event({}, 2)],
    }));
    const fake = fakeSink();
    const stream = new TailStream({ read, after: null, allowedSources: ALLOWED, sink: fake.sink });
    try {
      stream.start();
      await settle();
      vi.advanceTimersByTime(250);
      await settle();
      expect(read.mock.calls).toEqual([[null], ['runner:1']]);
      expect(lines(fake.chunks).map((line) => line.seq)).toEqual([1, 2]);
      expect(lines(fake.chunks).every((line) => line.control === undefined)).toBe(true);
    } finally {
      stream.close();
    }
  });

  it('ends the sink on terminal outcomes', async () => {
    vi.useFakeTimers();
    try {
      for (const outcome of ['ended', 'unavailable'] as const) {
        const fake = fakeSink();
        const stream = new TailStream({
          read: async () => ({ outcome }),
          after: null,
          allowedSources: ALLOWED,
          sink: fake.sink,
        });
        try {
          stream.start();
          await settle();
          expect(lines(fake.chunks)).toEqual([{ control: outcome, reason: outcome }]);
          expect(fake.ended).toBe(true);
          expect(stream.isOpen).toBe(false);
        } finally {
          stream.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a keep-alive newline every 15 seconds unless blocked', async () => {
    vi.useFakeTimers();
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      vi.advanceTimersByTime(15_000);
      expect(fake.chunks.filter((chunk) => chunk === KEEP_ALIVE_LINE)).toHaveLength(1);
      vi.advanceTimersByTime(15_000);
      expect(fake.chunks.filter((chunk) => chunk === KEEP_ALIVE_LINE)).toHaveLength(2);
      const blockedFake = fakeSink(() => false);
      const blocked = new TailStream({
        read: async () => ({ outcome: 'events', events: [event()] }),
        after: null,
        allowedSources: ALLOWED,
        sink: blockedFake.sink,
      });
      blocked.start();
      await settle();
      vi.advanceTimersByTime(15_000);
      expect(blockedFake.chunks.filter((chunk) => chunk === KEEP_ALIVE_LINE)).toHaveLength(0);
      blocked.close();
    } finally {
      stream.close();
    }
  });

  it('queues lines under backpressure until drain', async () => {
    vi.useFakeTimers();
    let accepting = false;
    const fake = fakeSink(() => accepting);
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: [event({}, 1), event({}, 2)] }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(fake.chunks).toHaveLength(1);
      expect(stream.queuedLines).toBe(1);
      accepting = true;
      stream.drain();
      expect(stream.queuedLines).toBe(0);
      expect(lines(fake.chunks).map((line) => line.seq)).toEqual([1, 2]);
    } finally {
      stream.close();
    }
  });

  it('ends a stream whose read is pending when it is no longer live', async () => {
    vi.useFakeTimers();
    let live = true;
    let resolveRead: ((result: TailStreamReadResult) => void) | undefined;
    const fake = fakeSink();
    const before = openTailStreamCount();
    const stream = new TailStream({
      read: () => new Promise<TailStreamReadResult>((resolve) => { resolveRead = resolve; }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
      isLive: () => live,
    });
    try {
      stream.start();
      live = false;
      vi.advanceTimersByTime(250);
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
      expect(openTailStreamCount()).toBe(before);
      resolveRead?.({ outcome: 'events', events: [event()] });
      await settle();
      expect(fake.chunks).toEqual([]);
    } finally {
      stream.close();
    }
  });

  it('keeps a gap when a later overflow evicts the queued gap', async () => {
    vi.useFakeTimers();
    let accepting = false;
    const fake = fakeSink(() => accepting);
    const batches: number[][] = [[1, 2, 3], [4], [5], [6]];
    let readCount = 0;
    const stream = new TailStream({
      read: async () => {
        const batch = batches[readCount] ?? [];
        readCount += 1;
        return { outcome: 'events', events: batch.map((seq) => event({}, seq)) };
      },
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
      maxQueue: 3,
    });
    try {
      stream.start();
      await settle();
      for (let i = 0; i < 3; i += 1) {
        vi.advanceTimersByTime(250);
        await settle();
      }
      accepting = true;
      stream.drain();
      const written = lines(fake.chunks);
      expect(written.map((line) => line.seq ?? line.control)).toEqual([
        1,
        'gap',
        5,
        6,
      ]);
    } finally {
      stream.close();
    }
  });

  it('caps a larger queue limit at the default and keeps a smaller one', async () => {
    const queuedAfterReads = async (
      batches: readonly unknown[][],
      limits: { readonly maxQueue?: number; readonly maxQueueBytes?: number },
    ) => {
      vi.useFakeTimers();
      let readCount = 0;
      const stream = new TailStream({
        read: async () => {
          const events = batches[readCount] ?? [];
          readCount += 1;
          return { outcome: 'events', events };
        },
        after: null,
        allowedSources: ALLOWED,
        sink: fakeSink(() => false).sink,
        ...limits,
      });
      try {
        stream.start();
        await settle();
        for (let i = 1; i < batches.length; i += 1) {
          vi.advanceTimersByTime(250);
          await settle();
        }
        return { lines: stream.queuedLines, bytes: stream.queuedBytes };
      } finally {
        stream.close();
      }
    };

    // The blocked sink takes the first line; every later line stays queued.
    const many = [0, 1].map((batch) =>
      Array.from({ length: 200 }, (_, i) => event({}, batch * 200 + i + 1)));
    for (const maxQueue of [TAIL_STREAM_MAX_QUEUE + 1, 10_000, Number.POSITIVE_INFINITY]) {
      expect((await queuedAfterReads(many, { maxQueue })).lines).toBe(TAIL_STREAM_MAX_QUEUE);
    }
    expect((await queuedAfterReads(many, { maxQueue: 10 })).lines).toBe(10);

    const large = [Array.from({ length: 8 }, (_, i) => event({ text: 'a'.repeat(60_000) }, i + 1))];
    const byDefault = await queuedAfterReads(large, {});
    expect(byDefault.bytes).toBeGreaterThan(4 * 60_000);
    expect(byDefault.bytes).toBeLessThanOrEqual(TAIL_STREAM_MAX_QUEUE_BYTES);
    for (const maxQueueBytes of [TAIL_STREAM_MAX_QUEUE_BYTES * 2, Number.POSITIVE_INFINITY]) {
      expect(await queuedAfterReads(large, { maxQueueBytes })).toEqual(byDefault);
    }
    const small = await queuedAfterReads(large, { maxQueueBytes: 130_000 });
    expect(small.bytes).toBeGreaterThan(2 * 60_000);
    expect(small.bytes).toBeLessThanOrEqual(130_000);
  });

  it('defers a terminal control line while the sink is blocked', async () => {
    vi.useFakeTimers();
    let accepting = false;
    const fake = fakeSink(() => accepting);
    let reads = 0;
    const stream = new TailStream({
      read: async () => {
        reads += 1;
        if (reads === 1) {
          return { outcome: 'events', events: [event({}, 1), event({}, 2)] };
        }
        return { outcome: 'ended' };
      },
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(fake.chunks).toHaveLength(1);
      expect(stream.queuedLines).toBe(1);
      vi.advanceTimersByTime(250);
      await settle();
      expect(fake.chunks).toHaveLength(1);
      expect(fake.ended).toBe(false);
      expect(stream.queuedLines).toBe(1);
      accepting = true;
      stream.drain();
      const written = lines(fake.chunks);
      expect(written.map((line) => line.seq ?? line.control)).toEqual([1, 2, 'ended']);
      expect(fake.ended).toBe(true);
      expect(stream.isOpen).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('refuses hostile items at the boundary without running caller code', async () => {
    vi.useFakeTimers();
    let getterRan = false;
    const nestedGetter = event();
    Object.defineProperty(nestedGetter.summary, 'tool', {
      enumerable: true,
      get: () => { getterRan = true; return 'x'; },
    });
    const items = [
      null,
      undefined,
      42,
      Symbol('item'),
      new Set(['x']),
      [event()],
      Object.defineProperty({}, 'schemaVersion', {
        enumerable: true,
        get: () => { getterRan = true; return 1; },
      }),
      new Proxy(event(), { get: () => { getterRan = true; return undefined; } }),
      nestedGetter,
      event({ text: 'a'.repeat(200_000) }),
      JSON.parse('{"__proto__":{"polluted":true},"schemaVersion":1}'),
    ];
    const fake = fakeSink();
    const stream = new TailStream({
      read: async () => ({ outcome: 'events', events: items }),
      after: null,
      allowedSources: ALLOWED,
      sink: fake.sink,
    });
    try {
      stream.start();
      await settle();
      expect(lines(fake.chunks)).toEqual(
        items.map(() => ({ control: 'gap', reason: 'invalid-item' })),
      );
      expect(getterRan).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } finally {
      stream.close();
    }
  });
});

describe('parseTailAfter', () => {
  it('accepts only allowed string cursors', () => {
    expect(parseTailAfter(null, ALLOWED)).toEqual({ ok: true, cursor: null });
    expect(parseTailAfter('runner:0', ALLOWED)).toEqual({ ok: true, cursor: 'runner:0' });
    expect(parseTailAfter('conductor:12', ['conductor'])).toEqual({ ok: true, cursor: 'conductor:12' });
    const nonStrings: unknown[] = [undefined, 5, {}, ['runner:1'], new String('runner:1')];
    for (const raw of nonStrings) {
      expect(parseTailAfter(raw, ALLOWED)).toEqual({ ok: false, reason: 'invalid-after' });
    }
    for (const raw of [
      '',
      'runner:01',
      'runner:-1',
      'runner:1:2',
      `runner:${'9'.repeat(64)}`,
      'other:1',
      'conductor:1',
    ]) {
      expect(parseTailAfter(raw, ['runner'])).toEqual({ ok: false, reason: 'invalid-after' });
    }
  });
});

function idleStream(ownerTokenId?: string): TailStream {
  return new TailStream({
    read: () => ({ outcome: 'events', events: [] }),
    after: null,
    allowedSources: ALLOWED,
    sink: fakeSink().sink,
    ...(ownerTokenId === undefined ? {} : { ownerTokenId }),
  });
}

describe('TailStream per-token count', () => {
  it('releases the per-token count once on close and lets the token reopen', () => {
    vi.useFakeTimers();
    setTailStreamMaxOpenPerTokenForTests(2);
    const first = idleStream('token-a');
    const second = idleStream('token-a');
    const unowned = idleStream();
    const again = idleStream('token-a');
    try {
      idleStream('token-a').close();
      expect(openTailStreamCountForToken('token-a')).toBe(0);
      first.start();
      first.start();
      second.start();
      unowned.start();
      expect(openTailStreamCountForToken('token-a')).toBe(2);
      expect(hasTailStreamRoom('token-a')).toBe(false);
      first.close();
      first.close();
      expect(openTailStreamCountForToken('token-a')).toBe(1);
      expect(hasTailStreamRoom('token-a')).toBe(true);
      again.start();
      expect(openTailStreamCountForToken('token-a')).toBe(2);
      second.close();
      again.close();
      expect(openTailStreamCountForToken('token-a')).toBe(0);
    } finally {
      first.close();
      second.close();
      unowned.close();
      again.close();
    }
    expect(openTailStreamCount()).toBe(0);
  });

  it('refuses invalid, overlong and non-string token ids and tracks reserved string keys safely', () => {
    vi.useFakeTimers();
    let trapped = 0;
    const trap = () => { trapped += 1; throw new Error('trap'); };
    const invalid: unknown[] = [
      '',
      'a'.repeat(257),
      undefined,
      null,
      7,
      ['token-a'],
      Object.defineProperty({}, 'length', { get: trap }),
      new Proxy({}, { get: trap, getPrototypeOf: trap }),
    ];
    for (const tokenId of invalid) {
      expect(hasTailStreamRoom(tokenId)).toBe(false);
      expect(openTailStreamCountForToken(tokenId)).toBe(0);
    }
    expect(trapped).toBe(0);
    expect(hasTailStreamRoom('a'.repeat(256))).toBe(true);

    const overlong = idleStream('a'.repeat(257));
    const reserved = ['__proto__', 'constructor', 'prototype'];
    const streams = reserved.map((tokenId) => idleStream(tokenId));
    try {
      overlong.start();
      expect(openTailStreamCountForToken('a'.repeat(257))).toBe(0);
      for (const tokenId of reserved) expect(openTailStreamCountForToken(tokenId)).toBe(0);
      for (const stream of streams) stream.start();
      for (const tokenId of reserved) expect(openTailStreamCountForToken(tokenId)).toBe(1);
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
      expect(tailStreamMaxOpenPerToken()).toBe(TAIL_STREAM_MAX_OPEN_PER_TOKEN);
      setTailStreamMaxOpenPerTokenForTests(-1);
      setTailStreamMaxOpenPerTokenForTests(1.5);
      expect(tailStreamMaxOpenPerToken()).toBe(TAIL_STREAM_MAX_OPEN_PER_TOKEN);
    } finally {
      overlong.close();
      for (const stream of streams) stream.close();
    }
    for (const tokenId of reserved) expect(openTailStreamCountForToken(tokenId)).toBe(0);
  });
});
