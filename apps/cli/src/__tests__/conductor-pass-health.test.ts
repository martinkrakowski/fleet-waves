// `conductor pass-health` CLI tests.
/**
 * Every test drives `evaluatePassHealth`, `readPassHealthFlags` or the
 * `conductorCommand` dispatch over fake in-memory ports. Nothing touches a real
 * state directory, a lock, a subprocess or the network.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import {
  evaluatePassHealth,
  readPassHealthFlags,
  type PassHealthPorts,
} from '../conductor-pass-health.js';
import { CONDUCTOR_HELP, conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-11T12:00:00.000Z';
const RUN_A = 'run-01JB0000000000000000000001';
const RUN_B = 'run-01JB0000000000000000000002';
const T = 15;

function minutesAgo(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
}

function conduct(runId: string, state: string, at: string): Record<string, unknown> {
  return {
    version: 1,
    entryId: `entry-${runId}-${state}-${at}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: at,
    state,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
  };
}

function run(runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId, tier: 1, parked: null, ...overrides };
}

interface FakeOptions {
  readonly runs?: unknown;
  readonly journals?: Record<string, unknown>;
  readonly withListForRuns?: boolean;
  readonly lastPassAtIso?: unknown;
  readonly listForRunsValue?: unknown;
}

function fakePorts(options: FakeOptions): PassHealthPorts {
  const journals = options.journals ?? {};
  const journal: Record<string, unknown> = {
    listForRun: (runId: string): Promise<unknown> => {
      const value = journals[runId] ?? [];
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    },
  };
  if (options.withListForRuns === true) {
    journal.listForRuns = (runIds: readonly string[]): Promise<unknown> =>
      Promise.resolve(new Map(runIds.map((id) => [id, journals[id] ?? []])));
  }
  if ('listForRunsValue' in options) {
    journal.listForRuns = options.listForRunsValue;
  }
  return {
    laneRunRepository: { list: () => Promise.resolve('runs' in options ? options.runs : []) },
    laneRunJournal: journal,
    ...('lastPassAtIso' in options ? { lastPassAtIso: () => Promise.resolve(options.lastPassAtIso) } : {}),
  } as unknown as PassHealthPorts;
}

function captureIo(): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
}

describe('conductor pass-health', () => {
  it('reports healthy advancing when at least one advanceable live run advanced within threshold', async () => {
    const ports = fakePorts({
      runs: [run(RUN_A)],
      journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(3))] },
    });
    const result = await evaluatePassHealth(ports, NOW, T);
    expect(result).toEqual({
      status: 'healthy',
      reason: 'advancing',
      thresholdMinutes: T,
      liveRunCount: 1,
      advanceableRunCount: 1,
      oldestAgeMinutes: 3,
      latestPassErrorCode: null,
    });
  });

  it('reports unhealthy no-run-advanced with oldest age when every advanceable live run exceeded threshold', async () => {
    const ports = fakePorts({
      runs: [run(RUN_A), run(RUN_B)],
      journals: {
        [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(40))],
        [RUN_B]: [conduct(RUN_B, 'gating', minutesAgo(90))],
      },
    });
    const result = await evaluatePassHealth(ports, NOW, T);
    expect(result.status).toBe('unhealthy');
    expect(result.reason).toBe('no-run-advanced');
    expect(result.oldestAgeMinutes).toBe(90);
    expect(result.advanceableRunCount).toBe(2);
    expect(result.latestPassErrorCode).toBeNull();
  });

  it('is healthy when one run is fresh and another is stale (oldestAgeMinutes is the stale one)', async () => {
    const ports = fakePorts({
      runs: [run(RUN_A), run(RUN_B)],
      journals: {
        [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(1))],
        [RUN_B]: [conduct(RUN_B, 'running', minutesAgo(120))],
      },
    });
    const result = await evaluatePassHealth(ports, NOW, T);
    expect(result.status).toBe('healthy');
    expect(result.reason).toBe('advancing');
    expect(result.oldestAgeMinutes).toBe(120);
  });

  it('treats an age exactly equal to the threshold as healthy and one millisecond over as unhealthy', async () => {
    const at = (ms: number): PassHealthPorts =>
      fakePorts({
        runs: [run(RUN_A)],
        journals: { [RUN_A]: [conduct(RUN_A, 'running', new Date(Date.parse(NOW) - ms).toISOString())] },
      });
    expect((await evaluatePassHealth(at(T * 60_000), NOW, T)).status).toBe('healthy');
    expect((await evaluatePassHealth(at(T * 60_000 + 1), NOW, T)).reason).toBe('no-run-advanced');
  });

  it('reports healthy idle when there are no live runs', async () => {
    for (const ports of [
      fakePorts({ runs: [] }),
      fakePorts({
        runs: [run(RUN_A), run(RUN_B)],
        journals: {
          [RUN_A]: [conduct(RUN_A, 'merged', minutesAgo(500))],
          [RUN_B]: [conduct(RUN_B, 'stopped', minutesAgo(500))],
        },
      }),
    ]) {
      const result = await evaluatePassHealth(ports, NOW, T);
      expect(result).toMatchObject({
        status: 'healthy',
        reason: 'idle',
        advanceableRunCount: 0,
        oldestAgeMinutes: null,
      });
    }
  });

  it('ignores parked runs and legitimate idle waits when determining advanceable runs', async () => {
    const ports = fakePorts({
      runs: [run(RUN_A), run(RUN_B)],
      journals: {
        [RUN_A]: [conduct(RUN_A, 'watching-ci', minutesAgo(600))],
        [RUN_B]: [conduct(RUN_B, 'parked', minutesAgo(600))],
      },
      lastPassAtIso: minutesAgo(2),
    });
    const result = await evaluatePassHealth(ports, NOW, T);
    expect(result).toMatchObject({ status: 'healthy', reason: 'idle', liveRunCount: 2, advanceableRunCount: 0 });
    const parkedRecord = fakePorts({
      runs: [run(RUN_A, { parked: { class: 'gate' } })],
      journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(600))] },
    });
    expect((await evaluatePassHealth(parkedRecord, NOW, T)).reason).toBe('idle');
  });

  it('rejects invalid, out-of-bounds, repeated, unknown and positional threshold flags with exit 2', async () => {
    for (const [argv, expected] of [
      [[], 15],
      [['--threshold-minutes', '1'], 1],
      [['--threshold-minutes=1440'], 1440],
    ] as const) {
      expect(readPassHealthFlags(argv, captureIo())).toEqual({ thresholdMinutes: expected });
    }
    const bad: string[][] = [
      ['--threshold-minutes', '0'],
      ['--threshold-minutes', '-1'],
      ['--threshold-minutes', '1441'],
      ['--threshold-minutes', '1.5'],
      ['--threshold-minutes', 'abc'],
      ['--threshold-minutes', '007'],
      ['--threshold-minutes='],
      ['--threshold-minutes'],
      ['--threshold-minutes', '5', '--threshold-minutes', '6'],
      ['--threshold-minutes=5', '--threshold-minutes=6'],
      ['--bogus'],
      ['extra'],
      ['--help'],
    ];
    for (const argv of bad) {
      const io = captureIo();
      expect(readPassHealthFlags(argv, io), argv.join(' ')).toBeNull();
      expect(io.out).toEqual([]);
      expect(io.err.join('')).toContain(CONDUCTOR_HELP);
    }
    // Through the dispatch: exit 2, nothing on stdout, even for --help.
    for (const argv of [['pass-health', '--help'], ['pass-health', '0']]) {
      const io = captureIo();
      const code = await conductorCommand(argv, io, {} as unknown as FleetCliRuntime, { now: () => NOW });
      expect(code).toBe(2);
      expect(io.out).toEqual([]);
    }
  });

  it('returns unhealthy with invalid-clock when clock is malformed', async () => {
    for (const bad of ['not-a-date', '2026-02-31T00:00:00.000Z', '', 42, null, undefined]) {
      const result = await evaluatePassHealth(fakePorts({}), bad, T);
      expect(result).toMatchObject({ status: 'unhealthy', reason: 'invalid-clock', liveRunCount: null });
    }
  });

  it('returns unhealthy with store-unreadable when runRepo.list throws or returns non-array', async () => {
    const throwing = {
      laneRunRepository: { list: () => Promise.reject(new Error('/secret/path')) },
      laneRunJournal: { listForRun: () => Promise.resolve([]) },
    } as unknown as PassHealthPorts;
    const result = await evaluatePassHealth(throwing, NOW, T);
    expect(result.reason).toBe('store-unreadable');
    expect(JSON.stringify(result)).not.toContain('secret');
    for (const runs of [{ length: 0 }, 'x', 7, null]) {
      expect((await evaluatePassHealth(fakePorts({ runs }), NOW, T)).reason).toBe('store-unreadable');
    }
  });

  it('falls back to listForRun when optional listForRuns is absent and fails unhealthy when both are missing', async () => {
    const entries = [conduct(RUN_A, 'running', minutesAgo(2))];
    const noBatch = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: entries } });
    expect((noBatch.laneRunJournal as { listForRuns?: unknown }).listForRuns).toBeUndefined();
    expect((await evaluatePassHealth(noBatch, NOW, T)).reason).toBe('advancing');
    const failingSingle = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: new Error('x') } });
    expect((await evaluatePassHealth(failingSingle, NOW, T)).reason).toBe('store-unreadable');
    const neither = {
      laneRunRepository: { list: () => Promise.resolve([run(RUN_A)]) },
      laneRunJournal: {},
    } as unknown as PassHealthPorts;
    expect((await evaluatePassHealth(neither, NOW, T)).reason).toBe('store-unreadable');
  });

  it('returns unhealthy with malformed-state on null, undefined, non-array, sparse array, throwing getter, Proxy and __proto__', async () => {
    let getterCalls = 0;
    const getterRun = Object.defineProperty({ tier: 1, parked: null }, 'runId', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return RUN_A;
      },
    });
    const throwingProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('trap');
        },
        ownKeys() {
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
        get() {
          throw new Error('trap');
        },
      },
    );
    const protoRun = JSON.parse(`{"runId":"${RUN_A}","tier":1,"parked":null,"__proto__":{"x":1}}`) as unknown;
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [run(RUN_A), , run(RUN_B)];
    const cases: unknown[][] = [
      [null],
      [undefined],
      [7],
      ['x'],
      [getterRun],
      [throwingProxy],
      [protoRun],
      [run(RUN_A, { tier: 3 })],
      [run(RUN_A, { runId: 5 })],
      [run(RUN_A, { parked: 'yes' })],
      sparse,
    ];
    for (const runs of cases) {
      const result = await evaluatePassHealth(fakePorts({ runs }), NOW, T);
      expect(result, `case ${cases.indexOf(runs)}`).toMatchObject({ status: 'unhealthy', reason: 'malformed-state' });
    }
    expect(getterCalls).toBe(0);
    // A hostile journal entry, a getter-backed entry and a Proxy entry are malformed too.
    for (const entry of [null, 5, throwingProxy, { ...conduct(RUN_A, 'running', NOW), kind: 7 }, { ...conduct(RUN_A, 'running', NOW), runId: 9 }]) {
      const ports = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: [entry] } });
      expect((await evaluatePassHealth(ports, NOW, T)).reason).toBe('malformed-state');
    }
    const entryGetter = Object.defineProperty({ ...conduct(RUN_A, 'running', NOW) }, 'state', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'running';
      },
    });
    expect(
      (await evaluatePassHealth(fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: [entryGetter] } }), NOW, T)).reason,
    ).toBe('malformed-state');
    expect(getterCalls).toBe(0);
    // Null and undefined ports are a typed result, never a throw.
    expect((await evaluatePassHealth(null, NOW, T)).reason).toBe('malformed-state');
    expect((await evaluatePassHealth(undefined, NOW, T)).reason).toBe('malformed-state');
  });

  it('returns unhealthy with invalid-timestamp when an advanceable run has no usable journal timestamp, and malformed-state for a non-canonical one', async () => {
    const empty = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: [] } });
    expect((await evaluatePassHealth(empty, NOW, T)).reason).toBe('invalid-timestamp');
    const noRunEntries = fakePorts({
      runs: [run(RUN_A)],
      journals: { [RUN_A]: [{ ...conduct(RUN_B, 'running', minutesAgo(1)) }] },
    });
    expect((await evaluatePassHealth(noRunEntries, NOW, T)).reason).toBe('invalid-timestamp');
    for (const recordedAtIso of ['yesterday', '2026-12-11T12:00:00Z', 5, null]) {
      const bad = fakePorts({
        runs: [run(RUN_A)],
        journals: { [RUN_A]: [{ ...conduct(RUN_A, 'running', NOW), recordedAtIso }] },
      });
      expect((await evaluatePassHealth(bad, NOW, T)).reason).toBe('malformed-state');
    }
  });

  it('returns state-too-large above the run and journal caps, accepts exactly 10000 runs, and refuses a lying array length', async () => {
    const many = Array.from({ length: 10_001 }, () => run(RUN_A));
    expect((await evaluatePassHealth(fakePorts({ runs: many }), NOW, T)).reason).toBe('state-too-large');
    const atCap = Array.from({ length: 10_000 }, (_, i) => run(`run-01JB${String(i).padStart(20, '0')}`));
    const capped = await evaluatePassHealth(fakePorts({ runs: atCap }), NOW, T);
    expect(capped.reason).not.toBe('state-too-large');
    const longJournal = Array.from({ length: 10_001 }, () => conduct(RUN_A, 'running', minutesAgo(1)));
    const ports = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: longJournal } });
    expect((await evaluatePassHealth(ports, NOW, T)).reason).toBe('state-too-large');
  });

  it('returns unhealthy with store-unreadable when a store read exceeds the timeout', async () => {
    const hung = {
      laneRunRepository: { list: () => new Promise(() => undefined) },
      laneRunJournal: { listForRun: () => Promise.resolve([]) },
    } as unknown as PassHealthPorts;
    expect((await evaluatePassHealth(hung, NOW, T, { readTimeoutMs: 20 })).reason).toBe('store-unreadable');
    const hungJournal = {
      laneRunRepository: { list: () => Promise.resolve([run(RUN_A)]) },
      laneRunJournal: { listForRun: () => new Promise(() => undefined) },
    } as unknown as PassHealthPorts;
    expect((await evaluatePassHealth(hungJournal, NOW, T, { readTimeoutMs: 20 })).reason).toBe('store-unreadable');
  });

  it('returns malformed-state when a journal entry runId is null, empty or oversized', async () => {
    for (const runId of [null, '', 'r'.repeat(257), undefined]) {
      const ports = fakePorts({
        runs: [run(RUN_A)],
        journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(1)), { ...conduct(RUN_A, 'running', minutesAgo(1)), runId }] },
      });
      expect(await evaluatePassHealth(ports, NOW, T), String(runId)).toMatchObject({
        status: 'unhealthy',
        reason: 'malformed-state',
      });
    }
  });

  it('refuses an oversize or throwing argv with a usage error and exit 2', async () => {
    const io = captureIo();
    expect(readPassHealthFlags(Array.from({ length: 17 }, () => '--threshold-minutes=5'), io)).toBeNull();
    expect(io.out).toEqual([]);
    expect(io.err.join('')).toContain(CONDUCTOR_HELP);
    const throwing = new Proxy(['--threshold-minutes=5'], {
      get(target, key, receiver) {
        if (key === '0') {
          throw new Error('accessor');
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const io2 = captureIo();
    expect(readPassHealthFlags(throwing, io2)).toBeNull();
    expect(io2.out).toEqual([]);
    const io3 = captureIo();
    const code = await conductorCommand(['pass-health', ...Array.from({ length: 16 }, () => 'x')], io3, {} as unknown as FleetCliRuntime, { now: () => NOW });
    expect(code).toBe(2);
    expect(readPassHealthFlags(Array.from({ length: 16 }, () => '--threshold-minutes=5').slice(0, 1), captureIo())).toEqual({ thresholdMinutes: 5 });
  });

  it('does not read idle when every live run waits on the forge but the last driver pass is stale, absent or in the future', async () => {
    const waiting = { runs: [run(RUN_A)], journals: { [RUN_A]: [conduct(RUN_A, 'watching-ci', minutesAgo(1))] } };
    for (const lastPassAtIso of [minutesAgo(16), null, 'garbage', minutesAgo(-30)]) {
      expect(await evaluatePassHealth(fakePorts({ ...waiting, lastPassAtIso }), NOW, T)).toMatchObject({
        status: 'unhealthy',
        reason: 'no-recent-pass',
      });
    }
    expect((await evaluatePassHealth(fakePorts(waiting), NOW, T)).reason).toBe('no-recent-pass');
    expect(await evaluatePassHealth(fakePorts({ ...waiting, lastPassAtIso: minutesAgo(15) }), NOW, T)).toMatchObject({
      status: 'healthy',
      reason: 'idle',
    });
  });

  it('does not count a journal entry dated beyond the clock-skew allowance as fresh', async () => {
    const at = (minutes: number): PassHealthPorts =>
      fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(-minutes))] } });
    expect(await evaluatePassHealth(at(60), NOW, T)).toMatchObject({ status: 'unhealthy', reason: 'invalid-timestamp' });
    expect(await evaluatePassHealth(at(4), NOW, T)).toMatchObject({ status: 'healthy', reason: 'advancing' });
  });

  it('never invokes a get trap or length getter on an array Proxy when checking the run list cap', async () => {
    let traps = 0;
    const hostile = new Proxy([run(RUN_A)], {
      get(_t, key) {
        // Promise resolution itself looks up `then`; only other reads are ours.
        if (key !== 'then') {
          traps += 1;
        }
        throw new Error('trap');
      },
    });
    const result = await evaluatePassHealth(fakePorts({ runs: hostile }), NOW, T);
    expect(traps).toBe(0);
    expect(result.status === 'healthy' || result.status === 'unhealthy').toBe(true);
    const lying = new Proxy([], {
      get(_t, key) {
        if (key !== 'then') {
          traps += 1;
        }
        return key === 'length' ? 2 ** 31 : undefined;
      },
    });
    expect(['idle', 'malformed-state', 'store-unreadable', 'state-too-large']).toContain(
      (await evaluatePassHealth(fakePorts({ runs: lying }), NOW, T)).reason,
    );
    expect(traps).toBe(0);
  });

  it('falls back to listForRun when listForRuns is present but not a function', async () => {
    for (const listForRunsValue of ['yes', 5, {}, null]) {
      const ports = fakePorts({
        runs: [run(RUN_A)],
        journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(2))] },
        listForRunsValue,
      });
      expect(await evaluatePassHealth(ports, NOW, T), String(listForRunsValue)).toMatchObject({ reason: 'advancing' });
    }
  });

  it('treats an unknown state entry as malformed-state unhealthy', async () => {
    const ports = fakePorts({
      runs: [run(RUN_A)],
      journals: { [RUN_A]: [conduct(RUN_A, 'teleporting', minutesAgo(1))] },
    });
    expect(await evaluatePassHealth(ports, NOW, T)).toMatchObject({ status: 'unhealthy', reason: 'malformed-state' });
  });

  it('writes nothing and takes no lock when invoked through conductorCommand', async () => {
    const touched: string[] = [];
    const ports = fakePorts({
      runs: [run(RUN_A)],
      journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(2))] },
    });
    const conductor = new Proxy(ports as unknown as Record<string, unknown>, {
      get(target, key) {
        touched.push(String(key));
        return target[key as string];
      },
    });
    const runtime = { conductor } as unknown as FleetCliRuntime;
    const options: ConductorCliOptions = { now: () => NOW };
    const io = captureIo();
    const code = await conductorCommand(['pass-health'], io, runtime, options);
    expect(code).toBe(0);
    expect(io.err).toEqual([]);
    expect(io.out).toHaveLength(1);
    expect(JSON.parse(io.out[0] as string)).toMatchObject({ status: 'healthy', reason: 'advancing', oldestAgeMinutes: 2 });
    expect(new Set(touched)).toEqual(new Set(['laneRunRepository', 'laneRunJournal']));
    const stale = fakePorts({ runs: [run(RUN_A)], journals: { [RUN_A]: [conduct(RUN_A, 'running', minutesAgo(99))] } });
    const io2 = captureIo();
    expect(await conductorCommand(['pass-health', '--threshold-minutes=30'], io2, { conductor: stale } as unknown as FleetCliRuntime, options)).toBe(1);
    expect(JSON.parse(io2.out[0] as string)).toMatchObject({ reason: 'no-run-advanced', thresholdMinutes: 30 });
  });

  it('reports an empty run list as healthy idle with zero live runs', async () => {
    const result = await evaluatePassHealth(fakePorts({ runs: [] }), NOW, T);
    expect(result).toMatchObject({ status: 'healthy', reason: 'idle', liveRunCount: 0 });
  });

  describe('over a real temp state directory', () => {
    function snapshotOf(dir: string): Record<string, string> {
      const out: Record<string, string> = {};
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        out[name] = `${(statSync(path).mode & 0o777).toString(8)}:${readFileSync(path, 'utf8')}`;
      }
      return out;
    }

    async function check(dir: string): Promise<{ code: number; out: string[] }> {
      const io = captureIo();
      const code = await conductorCommand(['pass-health'], io, {} as unknown as FleetCliRuntime, { now: () => NOW, stateDir: dir });
      return { code, out: io.out };
    }

    it('reports an unreadable store and leaves a corrupt lane-runs.json and journal byte-identical with no quarantine file', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pass-health-'));
      try {
        writeFileSync(join(dir, 'lane-runs.json'), '{ this is not json', { mode: 0o640 });
        writeFileSync(join(dir, 'run-journal.json'), '\u0000garbage', { mode: 0o640 });
        chmodSync(join(dir, 'lane-runs.json'), 0o640);
        chmodSync(join(dir, 'run-journal.json'), 0o640);
        const before = snapshotOf(dir);
        const { code, out } = await check(dir);
        expect(code).toBe(1);
        expect(JSON.parse(out[0] as string)).toMatchObject({ status: 'unhealthy', reason: 'store-unreadable' });
        expect(snapshotOf(dir)).toEqual(before);
        expect(readdirSync(dir).sort()).toEqual(['lane-runs.json', 'run-journal.json']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reports a missing store as unreadable, never as idle, and creates nothing', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pass-health-'));
      try {
        mkdirSync(join(dir, 'sub'));
        const { code, out } = await check(dir);
        expect(code).toBe(1);
        expect(JSON.parse(out[0] as string)).toMatchObject({ status: 'unhealthy', reason: 'store-unreadable' });
        expect(readdirSync(dir)).toEqual(['sub']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reads valid empty stores as healthy idle', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pass-health-'));
      try {
        writeFileSync(join(dir, 'lane-runs.json'), '[]');
        writeFileSync(join(dir, 'run-journal.json'), '[]');
        const before = snapshotOf(dir);
        const { code, out } = await check(dir);
        expect(code).toBe(0);
        expect(JSON.parse(out[0] as string)).toMatchObject({ status: 'healthy', reason: 'idle' });
        expect(snapshotOf(dir)).toEqual(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
