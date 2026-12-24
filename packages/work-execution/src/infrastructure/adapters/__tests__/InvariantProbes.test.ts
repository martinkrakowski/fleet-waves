import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STORE_FILE_MAX_BYTES } from '../file-store.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';

import { gateJobKey } from '../../../domain/execution-records.js';
import { latestGateJobKey, readInvariantActiveRunWorktrees, readInvariantRunFacts } from '../InvariantRunParkProbe.helper.js';
import type { WorktreeExistence } from '../../../domain/phantom-run-guard.js';
import { INVARIANT_CREDIT_MAX_USD, proxyCreditTransport, readInvariantCredit, readInvariantSeatStats } from '../InvariantSeatCreditProbe.helper.js';

const NOW_MS = Date.parse('2026-12-02T12:00:00.000Z');
const UNAVAILABLE = { unavailable: true };

const run = (runId: string, parked: unknown = null) => ({ runId, parked });
const conduct = (runId: string, state: string, at = '2026-12-02T11:00:00.000Z') => ({ kind: 'conduct', runId, state, recordedAtIso: at });

function facts(runs: unknown, journals: Record<string, unknown>, gateHost: string | null = 'gate-1') {
  return readInvariantRunFacts(
    {
      runRepo: { list: async () => runs as never },
      runJournal: {
        listForRun: async (id: string) => (journals[id] ?? []) as never,
      },
      ...(gateHost === null ? {} : { gateHost }),
    },
    1000,
  );
}

describe('readInvariantRunFacts (INV1 and INV7 inputs)', () => {
  it('reports gating runs with their gating time and counts active runs', async () => {
    const out = await facts(
      [run('r1'), run('r2'), run('r3'), run('r4', { reason: 'x' }), run('r5')],
      {
        r1: [conduct('r1', 'running')],
        r2: [conduct('r2', 'running'), conduct('r2', 'gating', '2026-12-02T10:30:00.000Z')],
        r3: [conduct('r3', 'merged')],
        r4: [conduct('r4', 'gating')],
        r5: [conduct('r5', 'stopped')],
      },
    );
    expect(out).toEqual({
      gatingRuns: [{ runId: 'r2', gatingSinceIso: '2026-12-02T10:30:00.000Z', gateHost: 'gate-1' }],
      activeRuns: 2,
    });
  });

  it('reports no gating runs and zero active runs for an empty store as a real fact', async () => {
    expect(await facts([], {})).toEqual({ gatingRuns: [], activeRuns: 0 });
  });

  it('is unavailable when a gating run exists but no gate host is configured', async () => {
    expect(await facts([run('r1')], { r1: [conduct('r1', 'gating')] }, null)).toEqual(UNAVAILABLE);
  });

  it('is unavailable on an unreadable run store or journal', async () => {
    const deps = (over: object) => ({ runRepo: { list: async () => [run('r1')] as never }, runJournal: { listForRun: async () => [] as never }, ...over });
    const failing = async () => {
      throw new Error('StateFileUnreadableReadOnlyError');
    };
    expect(await readInvariantRunFacts(deps({ runRepo: { list: failing } }) as never, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantRunFacts(deps({ runJournal: { listForRun: failing } }) as never, 1000)).toEqual(UNAVAILABLE);
  });

  it('is unavailable for non-array, null and malformed run records', async () => {
    for (const bad of [{}, 'x', null, [null], [{ runId: 7 }], [{ runId: '../x' }]]) {
      expect(await facts(bad, {})).toEqual(UNAVAILABLE);
    }
  });

  it('is unavailable for a malformed conduct entry and for a non-array journal', async () => {
    expect(await facts([run('r1')], { r1: [{ kind: 'conduct', runId: 'r1', state: 'gating', recordedAtIso: 'soon' }] })).toEqual(UNAVAILABLE);
    expect(await facts([run('r1')], { r1: {} })).toEqual(UNAVAILABLE);
  });

  it('is unavailable when a non-conduct journal entry is malformed', async () => {
    for (const bad of [{ kind: 'intent', runId: 'r1', recordedAtIso: 'soon' }, { runId: 'r1', recordedAtIso: '2026-12-02T11:00:00.000Z' }, null, 7]) {
      expect(await facts([run('r1')], { r1: [conduct('r1', 'running'), bad] })).toEqual(UNAVAILABLE);
    }
    const fine = await facts([run('r1')], { r1: [{ kind: 'intent', runId: 'r1', recordedAtIso: '2026-12-02T11:00:00.000Z' }, conduct('r1', 'running')] });
    expect(fine).toEqual({ gatingRuns: [], activeRuns: 1 });
  });

  it('never runs a getter on a run record or entry and is unavailable for a Proxy', async () => {
    let ran = 0;
    const getterRun = {};
    Object.defineProperty(getterRun, 'runId', { enumerable: true, get: () => { ran += 1; return 'r1'; } });
    expect(await facts([getterRun], {})).toEqual(UNAVAILABLE);
    const proxy = new Proxy({}, { get: () => { ran += 1; return 'r1'; }, ownKeys: () => { ran += 1; return []; } });
    expect(await facts([proxy], {})).toEqual(UNAVAILABLE);
    expect(ran).toBe(0);
  });

  it('evaluates a 734-run store holding 20 live runs: the cap bounds the live set, not the history', async () => {
    const runs = Array.from({ length: 734 }, (_, i) => run(`r${i}`));
    const journals: Record<string, unknown> = {};
    for (let i = 0; i < 734; i += 1) {
      journals[`r${i}`] = [conduct(`r${i}`, i < 20 ? (i === 0 ? 'gating' : 'running') : 'merged')];
    }
    const out = await facts(runs, journals);
    expect(out).toEqual({
      gatingRuns: [{ runId: 'r0', gatingSinceIso: '2026-12-02T11:00:00.000Z', gateHost: 'gate-1' }],
      activeRuns: 20,
    });
  });

  it('is unavailable, never ok, when the live set itself is over the cap (600 live of 734)', async () => {
    const runs = Array.from({ length: 734 }, (_, i) => run(`r${i}`));
    const journals: Record<string, unknown> = {};
    for (let i = 0; i < 734; i += 1) journals[`r${i}`] = [conduct(`r${i}`, i < 600 ? 'running' : 'merged')];
    expect(await facts(runs, journals)).toEqual(UNAVAILABLE);
    // Exactly the cap is still assessable.
    const atCap = Array.from({ length: 512 }, (_, i) => run(`c${i}`));
    expect(await facts(atCap, {})).toEqual({ gatingRuns: [], activeRuns: 512 });
  });

  it('is unavailable for a store over the whole-store bound even when every run is terminal', async () => {
    const many = Array.from({ length: 4097 }, (_, i) => run(`t${i}`));
    expect(await facts(many, {})).toEqual(UNAVAILABLE);
  });

  it('is unavailable for a run store file over the adapter byte cap, without reading it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inv-cap-'));
    try {
      await writeFile(join(dir, 'lane-runs.json'), Buffer.alloc(STORE_FILE_MAX_BYTES + 1, 0x20));
      const runRepo = new LaneRunRepositoryAdapter({ stateDir: dir, readOnly: true });
      const out = await readInvariantRunFacts({ runRepo, runJournal: { listForRun: async () => [] } }, 5000);
      expect(out).toEqual(UNAVAILABLE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is unavailable for an array hole', async () => {
    const holey: unknown[] = [run('r1')];
    holey[2] = run('r2');
    expect(await facts(holey, {})).toEqual(UNAVAILABLE);
  });

  it('is unavailable on a hung store past the deadline and on a non-positive budget', async () => {
    const hung = { runRepo: { list: () => new Promise(() => undefined) }, runJournal: { listForRun: async () => [] } };
    expect(await readInvariantRunFacts(hung as never, 20)).toEqual(UNAVAILABLE);
    expect(await readInvariantRunFacts(hung as never, 0)).toEqual(UNAVAILABLE);
    expect(await readInvariantRunFacts(hung as never, Number.NaN)).toEqual(UNAVAILABLE);
  });

  it('prefers the batched journal read when the port offers it', async () => {
    let batched = 0;
    const out = await readInvariantRunFacts(
      {
        runRepo: { list: async () => [run('r1')] as never },
        runJournal: {
          listForRun: async () => {
            throw new Error('not used');
          },
          listForRuns: async () => {
            batched += 1;
            return new Map([['r1', [conduct('r1', 'running')]]]) as never;
          },
        },
      },
      1000,
    );
    expect(batched).toBe(1);
    expect(out).toEqual({ gatingRuns: [], activeRuns: 1 });
  });

  it('is unavailable when a batched journal read omits a requested run', async () => {
    const out = await readInvariantRunFacts(
      {
        runRepo: { list: async () => [run('r1'), run('r2')] as never },
        runJournal: {
          listForRun: async () => [] as never,
          listForRuns: async () => new Map([['r1', [conduct('r1', 'running')]]]) as never,
        },
      },
      1000,
    );
    expect(out).toEqual(UNAVAILABLE);
  });

  it('falls back to per-run journal reads and is unavailable when neither read is a function', async () => {
    expect(await readInvariantRunFacts({ runRepo: { list: async () => [run('r1')] as never }, runJournal: {} as never }, 1000)).toEqual(UNAVAILABLE);
  });
});

const attempt = (seat: string | null, stopReason: string, updatedAtIso = '2026-12-02T11:30:00.000Z') => ({
  updatedAtIso,
  stopReason,
  seatSelection: seat === null ? null : { seatId: seat },
});
const repo = (rows: unknown) => ({ listAllAttempts: async () => rows as never });

describe('readInvariantSeatStats (INV5 input)', () => {
  it('counts 402 and 429 stops per seat inside the window', async () => {
    const out = await readInvariantSeatStats(
      repo([
        attempt('glm', 'none'),
        attempt('glm', 'payment'),
        attempt('glm', 'rate-limited'),
        attempt('glm', 'timeout'),
        attempt('luna', 'none'),
        attempt('glm', 'payment', '2026-12-02T09:00:00.000Z'),
        attempt(null, 'payment'),
      ]),
      NOW_MS,
      60,
      1000,
    );
    expect(out).toEqual([
      { seat: 'glm', errors: 2, total: 4 },
      { seat: 'luna', errors: 0, total: 1 },
    ]);
  });

  it('includes an attempt exactly at the window start and excludes one a millisecond earlier', async () => {
    const start = new Date(NOW_MS - 60 * 60_000).toISOString();
    const before = new Date(NOW_MS - 60 * 60_000 - 1).toISOString();
    const out = await readInvariantSeatStats(repo([attempt('a', 'none', start), attempt('b', 'none', before)]), NOW_MS, 60, 1000);
    expect(out).toEqual([{ seat: 'a', errors: 0, total: 1 }]);
  });

  it('reports no seats as an empty fact when nothing ran in the window', async () => {
    expect(await readInvariantSeatStats(repo([]), NOW_MS, 60, 1000)).toEqual([]);
  });

  it('is unavailable on a store error, a non-array, null, a malformed attempt or a bad seat id', async () => {
    const failing = { listAllAttempts: async () => { throw new Error('StateFileUnreadableReadOnlyError'); } };
    expect(await readInvariantSeatStats(failing, NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    for (const bad of [{}, 'x', null, [null], [{ updatedAtIso: 'soon' }], [attempt('bad seat/../x', 'none')]]) {
      expect(await readInvariantSeatStats(repo(bad), NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    }
  });

  it('never runs a getter and is unavailable for a Proxy attempt', async () => {
    let ran = 0;
    const getterAttempt = { stopReason: 'none', seatSelection: { seatId: 'a' } };
    Object.defineProperty(getterAttempt, 'updatedAtIso', { enumerable: true, get: () => { ran += 1; return '2026-12-02T11:30:00.000Z'; } });
    expect(await readInvariantSeatStats(repo([getterAttempt]), NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    const proxy = new Proxy({}, { get: () => { ran += 1; return undefined; } });
    expect(await readInvariantSeatStats(repo([proxy]), NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    expect(ran).toBe(0);
  });

  it('is unavailable for an enormous store, a hung store and a non-positive budget or window', async () => {
    expect(await readInvariantSeatStats(repo({ length: 2 ** 31 }), NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantSeatStats(repo(new Array(20_001).fill(attempt('a', 'none'))), NOW_MS, 60, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantSeatStats({ listAllAttempts: () => new Promise(() => undefined) }, NOW_MS, 60, 20)).toEqual(UNAVAILABLE);
    expect(await readInvariantSeatStats(repo([]), NOW_MS, 60, 0)).toEqual(UNAVAILABLE);
    expect(await readInvariantSeatStats(repo([]), NOW_MS, 0, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantSeatStats(repo([]), Number.NaN, 60, 1000)).toEqual(UNAVAILABLE);
  });
});

describe('proxyCreditTransport', () => {
  const LIMIT = 64 * 1024;
  const TOTALS = '{"data":{"total_credits":25,"total_usage":5}}';
  const read = async (body: string, init: ResponseInit = {}, baseUrl = 'https://proxy.example.invalid/v1') => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, init));
    vi.stubGlobal('fetch', fetchMock);
    try {
      return { usd: await proxyCreditTransport(baseUrl)(1000), call: fetchMock.mock.calls[0]! };
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it('asks the proxy for its credits once, whatever slashes end its URL, without following a redirect', async () => {
    const { usd, call } = await read(TOTALS, {}, 'https://proxy.example.invalid//v1//');
    expect(usd).toBe(20);
    expect(call[0]).toBe('https://proxy.example.invalid//v1/credits');
    expect(call[1]).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(call[1].signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['an error status with a readable body', TOTALS, { status: 500 }],
    ['a body without the usage', '{"data":{"total_credits":25}}', {}],
    ['a body without the credits', '{"data":{"total_usage":5}}', {}],
    ['a body without data', '{}', {}],
    ['a declared length over the bound', TOTALS, { headers: { 'content-length': String(LIMIT + 1) } }],
    ['a body over the bound', TOTALS + ' '.repeat(LIMIT + 1 - TOTALS.length), {}],
  ])('gives no balance for %s', async (_name, body, init) => {
    expect((await read(body, init)).usd).toBeUndefined();
  });

  it('takes a body of exactly the bound', async () => {
    const body = TOTALS + ' '.repeat(LIMIT - TOTALS.length);
    expect((await read(body, { headers: { 'content-length': String(LIMIT) } })).usd).toBe(20);
  });

  const CHUNK = 16 * 1024;
  /** An answer of 100 blank chunks with no declared length, counting what is taken and cancelled. */
  const streamed = (status = 200, cancelFails = false) => {
    const seen = { taken: 0, cancelled: 0 };
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          if (seen.taken === 100) return controller.close();
          seen.taken += 1;
          controller.enqueue(new Uint8Array(CHUNK).fill(32));
        },
        cancel: () => {
          seen.cancelled += 1;
          if (cancelFails) throw new Error('cancel failed');
        },
      },
      { highWaterMark: 0 },
    );
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
    return seen;
  };
  const ask = () => proxyCreditTransport('https://proxy.example.invalid/v1')(1000);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stops reading a credit answer at the limit', async () => {
    const seen = streamed();
    expect(await ask()).toBeUndefined();
    expect(seen).toEqual({ taken: LIMIT / CHUNK + 1, cancelled: 1 });
  });

  it('cancels the body of a refused credit answer', async () => {
    const seen = streamed(500);
    expect(await ask()).toBeUndefined();
    expect(seen).toEqual({ taken: 0, cancelled: 1 });
  });

  it('gives no balance when cancelling the body fails', async () => {
    const refused = streamed(500, true);
    expect(await ask()).toBeUndefined();
    expect(refused.cancelled).toBe(1);
    const oversized = streamed(200, true);
    expect(await readInvariantCredit(proxyCreditTransport('https://proxy.example.invalid/v1'), 1000)).toEqual(UNAVAILABLE);
    expect(oversized.cancelled).toBe(1);
  });
});

describe('readInvariantCredit (INV4 input)', () => {
  it('returns the balance in dollars', async () => {
    expect(await readInvariantCredit(async () => 12.5, 1000)).toEqual({ usd: 12.5 });
    expect(await readInvariantCredit(async () => 0, 1000)).toEqual({ usd: 0 });
    expect(await readInvariantCredit(async () => -3.5, 1000)).toEqual({ usd: -3.5 });
  });

  it('is unavailable when unconfigured, on an HTTP-style failure, an empty body, null or a timeout', async () => {
    expect(await readInvariantCredit(undefined, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantCredit(async () => { throw new Error('http 500'); }, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantCredit(async () => undefined, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantCredit(async () => null, 1000)).toEqual(UNAVAILABLE);
    expect(await readInvariantCredit(() => new Promise(() => undefined), 20)).toEqual(UNAVAILABLE);
    expect(await readInvariantCredit(async () => 1, 0)).toEqual(UNAVAILABLE);
  });

  it('is unavailable for a non-finite, oversized or non-numeric balance and never echoes it', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, INVARIANT_CREDIT_MAX_USD + 1, -INVARIANT_CREDIT_MAX_USD - 1, '12', { usd: 12 }, 'sk-SECRETSECRET']) {
      const out = await readInvariantCredit(async () => bad, 1000);
      expect(out).toEqual(UNAVAILABLE);
      expect(JSON.stringify(out)).not.toContain('SECRET');
    }
  });
});

describe('latestGateJobKey (INV1 job identity)', () => {
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);
  const entry = (id: string, recordedAtIso: string) => ({ id, recordedAtIso });

  it('is null when the attempt stored no accept entry', () => {
    expect(latestGateJobKey([entry('at-1:dispatch:x', '2026-12-02T10:00:00.000Z')], 'at-1')).toBeNull();
    expect(latestGateJobKey([], 'at-1')).toBeNull();
  });

  it('names the newest accept entry head and gate run through the shared key function', () => {
    const entries = [
      entry(`at-1:accept:${HEAD_A}:0`, '2026-12-02T10:00:00.000Z'),
      entry(`at-1:accept:${HEAD_A}/g1:0`, '2026-12-02T10:30:00.000Z'),
      entry(`at-1:accept:${HEAD_A}/g1:job:ref`, '2026-12-02T10:31:00.000Z'),
      entry(`at-2:accept:${HEAD_B}:0`, '2026-12-02T11:00:00.000Z'),
    ];
    expect(latestGateJobKey(entries, 'at-1')).toBe(gateJobKey('at-1', HEAD_A, 1));
    expect(gateJobKey('at-1', HEAD_A, 0)).toBe(`at-1:${HEAD_A}`);
    expect(gateJobKey('at-1', HEAD_A, 1)).toBe(`at-1:${HEAD_A}/g1`);
  });

  it('prefers a new head over an older gate run', () => {
    const entries = [
      entry(`at-1:accept:${HEAD_A}/g2:0`, '2026-12-02T10:00:00.000Z'),
      entry(`at-1:accept:${HEAD_B}:0`, '2026-12-02T12:00:00.000Z'),
    ];
    expect(latestGateJobKey(entries, 'at-1')).toBe(`at-1:${HEAD_B}`);
  });

  it('is malformed for an accept entry with an unreadable id or time', () => {
    expect(latestGateJobKey([entry('at-1:accept:zzz:0', '2026-12-02T10:00:00.000Z')], 'at-1')).toBe('malformed');
    expect(latestGateJobKey([entry(`at-1:accept:${HEAD_A}:0`, 'yesterday')], 'at-1')).toBe('malformed');
  });
});

describe('readInvariantActiveRunWorktrees (INV10 input)', () => {
  const runner = { kind: 'opencode', remotePort: null, host: null, hostName: 'h1', agent: null, model: null, variant: null };
  const attemptOf = (id: string) => ({ id, worktreePath: `/w/${id}`, runner });
  const withAttempt = (runId: string, parked: unknown = null) => ({ runId, parked, attemptIds: [`a-${runId}`] });
  // A run id the journal accepts: `run-` and a ULID.
  const RUN_A = 'run-01M63WPH4GMF2CA3NQ7JAM4HS0';
  const RUN_B = 'run-01M63WPH4GMF2CA3NQ7JAM4HS1';
  const stepKey = (runId: string) => `${runId}/r0/prepare/0/a1`;
  const intent = (runId: string) => ({
    kind: 'intent',
    runId,
    key: stepKey(runId),
    recordedAtIso: '2026-12-02T10:30:00.000Z',
  });
  const result = (runId: string) => ({
    kind: 'result',
    runId,
    key: stepKey(runId),
    outcome: 'completed',
    recordedAtIso: '2026-12-02T10:40:00.000Z',
  });

  function read(
    runs: unknown,
    journals: Record<string, unknown>,
    options: {
      attempts?: Record<string, unknown>;
      answers?: () => unknown;
      throwAttempt?: boolean;
      nowMs?: number;
    } = {},
  ) {
    const probes: unknown[][] = [];
    const out = readInvariantActiveRunWorktrees(
      {
        runRepo: { list: async () => runs as never },
        runJournal: { listForRun: async (id: string) => (journals[id] ?? []) as never },
        attemptRepo: {
          findAttemptById: async (id: string) => {
            if (options.throwAttempt === true) throw new Error('unreadable');
            return (options.attempts?.[id] ?? null) as never;
          },
        },
        nowMs: () => options.nowMs ?? Date.parse('2026-12-02T10:45:00.000Z'),
        worktreeExistence: {
          probeExistence: async (requests) => {
            probes.push([...requests]);
            const answers = options.answers?.();
            if (answers instanceof Error) throw answers;
            return (answers ?? requests.map(() => 'present')) as readonly WorktreeExistence[];
          },
        },
      },
      1000,
    );
    return { out, probes };
  }

  it('reports each active run once with its placement and one batched existence answer', async () => {
    const { out, probes } = read(
      [withAttempt('r1'), withAttempt('r2'), withAttempt('r3', { reason: 'x' }), withAttempt('r4'), { runId: 'r5', parked: null, attemptIds: [] }],
      {
        r1: [conduct('r1', 'running')],
        r2: [conduct('r2', 'gating', '2026-12-02T10:30:00.000Z')],
        r3: [conduct('r3', 'running')],
        r4: [conduct('r4', 'merged')],
        r5: [conduct('r5', 'fixing', '2026-12-02T09:00:00.000Z')],
      },
      { attempts: { 'a-r1': attemptOf('a-r1'), 'a-r2': attemptOf('a-r2') }, answers: () => ['present', 'absent'] },
    );
    expect(await out).toEqual([
      { runId: 'r1', state: 'running', enteredAtIso: '2026-12-02T11:00:00.000Z', hasPlacement: true, existence: 'present' },
      { runId: 'r2', state: 'gating', enteredAtIso: '2026-12-02T10:30:00.000Z', hasPlacement: true, existence: 'absent' },
      { runId: 'r5', state: 'fixing', enteredAtIso: '2026-12-02T09:00:00.000Z', hasPlacement: false },
    ]);
    expect(probes).toHaveLength(1);
    expect(probes[0]).toHaveLength(2);
  });

  it('is an empty fact when nothing is active, and never probes', async () => {
    const { out, probes } = read([withAttempt('r1')], { r1: [conduct('r1', 'watching-ci')] });
    expect(await out).toEqual([]);
    expect(probes).toHaveLength(0);
  });

  it('an unreadable attempt or an unanswered probe is unknown, never absent', async () => {
    const unreadable = read([withAttempt('r1')], { r1: [conduct('r1', 'running')] }, { throwAttempt: true });
    expect(await unreadable.out).toEqual([
      { runId: 'r1', state: 'running', enteredAtIso: '2026-12-02T11:00:00.000Z', hasPlacement: true, existence: 'unknown' },
    ]);
    for (const answers of [() => new Error('ssh down'), () => [], () => ['absent', 'absent'], () => 'absent']) {
      const { out } = read([withAttempt('r1')], { r1: [conduct('r1', 'running')] }, { attempts: { 'a-r1': attemptOf('a-r1') }, answers });
      expect(await out).toEqual([
        { runId: 'r1', state: 'running', enteredAtIso: '2026-12-02T11:00:00.000Z', hasPlacement: true, existence: 'unknown' },
      ]);
    }
  });

  it('is unavailable on an unreadable or malformed store, never an empty list', async () => {
    expect(await read({} as never, {}).out).toEqual(UNAVAILABLE);
    expect(await read([{ runId: 5 }], {}).out).toEqual(UNAVAILABLE);
    expect(await read([withAttempt('r1')], { r1: [{ kind: 'conduct', state: 'running' }] }).out).toEqual(UNAVAILABLE);
    const failing = await readInvariantActiveRunWorktrees(
      {
        runRepo: { list: async () => { throw new Error('boom'); } },
        runJournal: { listForRun: async () => [] as never },
        attemptRepo: { findAttemptById: async () => null },
        worktreeExistence: { probeExistence: async () => [] },
      },
      1000,
    );
    expect(failing).toEqual(UNAVAILABLE);
    expect(await readInvariantActiveRunWorktrees({} as never, 0)).toEqual(UNAVAILABLE);
  });

  it('skips a run whose recent prepare intent is open and still assesses a run whose intent is finalized', async () => {
    const { out, probes } = read(
      [withAttempt(RUN_A), withAttempt(RUN_B)],
      {
        [RUN_A]: [conduct(RUN_A, 'running'), intent(RUN_A)],
        [RUN_B]: [conduct(RUN_B, 'running'), intent(RUN_B), result(RUN_B)],
      },
      {
        attempts: { [`a-${RUN_A}`]: attemptOf(`a-${RUN_A}`), [`a-${RUN_B}`]: attemptOf(`a-${RUN_B}`) },
        answers: () => ['present'],
      },
    );
    // The run whose worktree is being created is not probed and not reported.
    expect(await out).toEqual([
      { runId: RUN_B, state: 'running', enteredAtIso: '2026-12-02T11:00:00.000Z', hasPlacement: true, existence: 'present' },
    ]);
    expect(probes).toHaveLength(1);
    expect(probes[0]).toHaveLength(1);
  });

  it('judges an intent\'s age by the supplied pass time, and by the wall clock only when none is supplied', async () => {
    // Opened at 10:30 on 2026-12-02: at the supplied time 10:45 it is recent (hidden); at the wall clock it is old.
    const recent = read([withAttempt(RUN_A)], { [RUN_A]: [conduct(RUN_A, 'running'), intent(RUN_A)] }, { nowMs: Date.parse('2026-12-02T10:45:00.000Z') });
    expect(await recent.out).toEqual([]);
    const late = read([withAttempt(RUN_A)], { [RUN_A]: [conduct(RUN_A, 'running'), intent(RUN_A)] }, { attempts: { [`a-${RUN_A}`]: attemptOf(`a-${RUN_A}`) }, nowMs: Date.parse('2026-12-02T11:30:00.000Z') });
    expect(await late.out).toHaveLength(1);
    // Without a supplied clock the wall clock decides: an intent stamped now hides the run, a 2026-12-02 one does not.
    const fresh = { ...intent(RUN_A), recordedAtIso: new Date().toISOString() };
    const wall = await readInvariantActiveRunWorktrees(
      {
        runRepo: { list: async () => [withAttempt(RUN_A)] as never },
        runJournal: { listForRun: async () => [conduct(RUN_A, 'running'), fresh] as never },
        attemptRepo: { findAttemptById: async () => attemptOf(`a-${RUN_A}`) as never },
        worktreeExistence: { probeExistence: async (requests) => requests.map(() => 'present' as const) },
      },
      1000,
    );
    expect(wall).toEqual([]);
  });

  it('still counts an absent worktree for an old prepare intent and for any other open intent', async () => {
    const other = { kind: 'intent', runId: RUN_B, key: `${RUN_B}/r0/collect/0/a1`, recordedAtIso: '2026-12-02T10:44:00.000Z' };
    const { out, probes } = read(
      [withAttempt(RUN_A), withAttempt(RUN_B)],
      {
        [RUN_A]: [conduct(RUN_A, 'running'), intent(RUN_A)],
        [RUN_B]: [conduct(RUN_B, 'running'), other],
      },
      {
        attempts: { [`a-${RUN_A}`]: attemptOf(`a-${RUN_A}`), [`a-${RUN_B}`]: attemptOf(`a-${RUN_B}`) },
        answers: () => ['absent', 'absent'],
        // The prepare intent was opened at 10:30; at 11:30 it is older than 30 minutes.
        nowMs: Date.parse('2026-12-02T11:30:00.000Z'),
      },
    );
    const rows = (await out) as readonly { runId: string; existence: string }[];
    expect(rows.map((row) => [row.runId, row.existence])).toEqual([[RUN_A, 'absent'], [RUN_B, 'absent']]);
    expect(probes[0]).toHaveLength(2);
  });

  it('is unavailable when the pending-intent read throws on a hostile journal entry', async () => {
    const hostile: Record<string, unknown> = { kind: 'intent', recordedAtIso: '2026-12-02T10:30:00.000Z' };
    Object.defineProperty(hostile, 'runId', {
      enumerable: true,
      get: () => { throw new Error('boom'); },
    });
    const { out } = read([withAttempt(RUN_A)], { [RUN_A]: [conduct(RUN_A, 'running'), hostile] });
    expect(await out).toEqual(UNAVAILABLE);
  });
});
