// The sweep composes the live-run read, the journal's latest gate key and the host sweep: a live run's
// directory is kept, and any doubt about the live set cancels the sweep before anything is removed.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { gateJobKey } from '../../../domain/execution-records.js';
import { DetachedGateJobs, gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GateJobSweeper } from '../GateJobSweeper.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HEAD = 'a'.repeat(40);
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
/** The run id the gate adapter records in a job's meta for one gate job key. */
const gateRunId = (key: string): string => createHash('sha256').update('gate-run:' + key).digest('hex');
const FOREIGN_RUN = gateRunId('some-other-installation:' + HEAD);
/** The pid of a process that has already exited. */
const DEAD_PID = String(spawnSync('true').pid);

function acceptEntry(attemptId: string, gateRun: number): unknown {
  const suffix = gateRun === 0 ? '' : `/g${gateRun}`;
  return { id: `${attemptId}:accept:${HEAD}${suffix}:build`, recordedAtIso: '2026-12-02T10:00:00-05:00' };
}
const conduct = (state: string): unknown => ({ kind: 'conduct', state, recordedAtIso: '2026-12-02T10:00:00-05:00' });

describe('GateJobSweeper', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-sweeper-'));
    root = join(base, 'state');
    mkdirSync(root, { recursive: true });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function makeDir(ref: string, options: { run?: string; ageDays?: number; noExit?: boolean } = {}): string {
    const dir = join(root, ref);
    const ageSec = (options.ageDays ?? 10) * DAY;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta'), `${NOW - ageSec - 60} ${NOW - ageSec} ${options.run ?? '-'}\n`);
    if (options.noExit === true) {
      writeFileSync(join(dir, 'pid'), `${DEAD_PID}\n`);
    } else {
      writeFileSync(join(dir, 'exit'), '0 5 mac\n');
      utimesSync(join(dir, 'exit'), NOW - ageSec, NOW - ageSec);
    }
    return dir;
  }

  function sweeper(options: {
    runs: Record<string, { attempts: string[]; state: string }>;
    journals: Record<string, unknown[]>;
    runRepoThrows?: boolean;
    journalThrows?: boolean;
    executors?: readonly CommandExecutorPort[];
    journalDelayMs?: number;
    /** Delays each `runJournal` read (the initial live-run pass). */
    liveJournalDelayMs?: number;
  }): GateJobSweeper {
    return new GateJobSweeper({
      runRepo: {
        list: async () => {
          if (options.runRepoThrows === true) throw new Error('unreadable');
          return Object.entries(options.runs).map(([runId, run]) => ({ runId, attemptIds: run.attempts })) as never;
        },
      },
      runJournal: {
        listForRun: async (runId: string) => {
          if (options.liveJournalDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.liveJournalDelayMs));
          return [conduct(options.runs[runId]?.state ?? 'ready')] as never;
        },
      } as never,
      executionJournal: {
        listJournalEntriesForAttempt: async (attemptId: string) => {
          if (options.journalThrows === true) throw new Error('unreadable');
          if (options.journalDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.journalDelayMs));
          return (options.journals[attemptId] ?? []) as never;
        },
      },
      hostExecutors: () => options.executors ?? [new LocalExecutor()],
      gateJobs: { root },
    });
  }
  const request = { retentionDays: 3, maxRemovals: 100, dryRun: false };

  it('keeps the directory of a live run and removes that of a terminal one', async () => {
    const live = makeDir(`${gateJobKeyHash(gateJobKey('att-live', HEAD, 0))}-c1`);
    const done = makeDir(`${gateJobKeyHash(gateJobKey('att-done', HEAD, 0))}-c1`);
    const out = await sweeper({
      runs: { 'run-live': { attempts: ['att-live'], state: 'gating' }, 'run-done': { attempts: ['att-done'], state: 'merged' } },
      journals: { 'att-live': [acceptEntry('att-live', 0)], 'att-done': [acceptEntry('att-done', 0)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 1, keptLive: 1 });
    expect(existsSync(live)).toBe(true);
    expect(existsSync(done)).toBe(false);
  });

  it('a parked run is live: its newest gate run is kept', async () => {
    const dir = makeDir(`${gateJobKeyHash(gateJobKey('att-p', HEAD, 2))}-c1`);
    const out = await sweeper({
      runs: { 'run-p': { attempts: ['att-p'], state: 'parked' } },
      journals: { 'att-p': [acceptEntry('att-p', 0), acceptEntry('att-p', 2)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 0, keptLive: 1 });
    expect(existsSync(dir)).toBe(true);
  });

  it('an unreadable run store cancels the sweep before anything is removed', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    expect(await sweeper({ runs: {}, journals: {}, runRepoThrows: true }).sweep(request)).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
    expect(existsSync(dir)).toBe(true);
  });

  it('an unreadable attempt journal cancels the sweep', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({ runs: { r: { attempts: ['att-1'], state: 'gating' } }, journals: {}, journalThrows: true }).sweep(request);
    expect(out).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
    expect(existsSync(dir)).toBe(true);
  });

  it('a malformed accept entry cancels the sweep', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({
      runs: { r: { attempts: ['att-1'], state: 'gating' } },
      journals: { 'att-1': [{ id: 'att-1:accept:nonsense', recordedAtIso: 'not-a-time' }] },
    }).sweep(request);
    expect(out).toEqual({ outcome: 'unknown', reason: 'live-entry-malformed' });
    expect(existsSync(dir)).toBe(true);
  });

  it('passes over the second-run markers of a live attempt and keeps the folders of both runs', async () => {
    const marker = (id: string, at: string): unknown => ({ id, recordedAtIso: at });
    const first = makeDir(`${gateJobKeyHash(gateJobKey('att-first', HEAD, 10))}-c1`);
    const second = makeDir(`${gateJobKeyHash(gateJobKey('att-second', HEAD, 10))}-c1`);
    const dead = makeDir(`${gateJobKeyHash(gateJobKey('att-dead', HEAD, 0))}-c1`);
    const out = await sweeper({
      runs: { r: { attempts: ['att-first', 'att-second'], state: 'gating' }, t: { attempts: ['att-dead'], state: 'merged' } },
      journals: {
        'att-first': [acceptEntry('att-first', 10)],
        'att-second': [
          acceptEntry('att-second', 10),
          // Both markers are newer than the job entry: neither may take its place as the latest gate run.
          marker(`att-second:accept:second-run:${HEAD}`, '2026-12-02T11:00:00-05:00'),
          marker(`att-second:accept:second-run-pass:${HEAD}`, '2026-12-02T12:00:00-05:00'),
        ],
        'att-dead': [acceptEntry('att-dead', 0)],
      },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 1, keptLive: 2 });
    expect([first, second, dead].map((dir) => existsSync(dir))).toEqual([true, true, false]);
  });

  it.each([
    `att-1:accept:second-run:${HEAD.slice(1)}`,
    `att-1:accept:second-run:${HEAD}:extra`,
    `att-1:accept:second-runs:${HEAD}`,
    `att-1:accept:third-run:${HEAD}`,
  ])('refuses the sweep for an accept entry that is not exactly a marker: %s', async (id) => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({
      runs: { r: { attempts: ['att-1'], state: 'gating' } },
      journals: { 'att-1': [acceptEntry('att-1', 0), { id, recordedAtIso: '2026-12-02T11:00:00-05:00' }] },
    }).sweep(request);
    expect(out).toEqual({ outcome: 'unknown', reason: 'live-entry-malformed' });
    expect(existsSync(dir)).toBe(true);
  });

  it('a journal read that outlasts the budget ends the sweep with nothing removed, even after it settles', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({
      runs: { r: { attempts: ['att-1'], state: 'gating' } },
      journals: { 'att-1': [acceptEntry('att-1', 0)] },
      journalDelayMs: 300,
    }).sweep({ ...request, timeoutMs: 50 });
    expect(out).toEqual({ outcome: 'unknown', reason: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(dir)).toBe(true); // the late read changed nothing
  });

  it('a live-run read that outlasts the budget is a timeout, not an unreadable set, even after it settles', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({
      runs: { r: { attempts: ['att-1'], state: 'gating' } },
      journals: {},
      liveJournalDelayMs: 300,
    }).sweep({ ...request, timeoutMs: 50 });
    expect(out).toEqual({ outcome: 'unknown', reason: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(dir)).toBe(true); // the late read changed nothing
  });

  it('a lost lease stops the sweep before the host pass', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await sweeper({ runs: {}, journals: {} }).sweep({ ...request, keepGoing: async () => false });
    expect(out).toEqual({ outcome: 'unknown', reason: 'lease-lost' });
    expect(existsSync(dir)).toBe(true);
  });

  it('no hosts and a bad request are refused', async () => {
    expect(await sweeper({ runs: {}, journals: {}, executors: [] }).sweep(request)).toEqual({ outcome: 'unknown', reason: 'no-hosts' });
    expect(await sweeper({ runs: {}, journals: {} }).sweep({ ...request, retentionDays: 0 })).toEqual({ outcome: 'unknown', reason: 'bad-request' });
  });

  it('a host that fails to answer is counted and the others still sweep', async () => {
    const failing: CommandExecutorPort = { run: async () => { throw new Error('down'); } };
    const dir = makeDir(`${gateJobKeyHash('y')}-c1`);
    const out = await sweeper({ runs: {}, journals: {}, executors: [failing, new LocalExecutor()] }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', hosts: 2, hostsFailed: 1, removed: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it('names the directory a real detached job start creates: kept while its run is live, removed once terminal', async () => {
    const ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    const key = gateJobKey('att-real', HEAD, 0);
    const jobRef = `${gateJobKeyHash(key)}-c1`;
    const jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
    const request = {
      jobRef, mode: 'start' as const, key: 'a'.repeat(64), runId: gateRunId(key), timeoutMs: 20_000, argv: ['true'], maxOutputBytes: 1024,
    };
    let polled = await jobs.poll(request);
    for (let i = 0; i < 100 && polled.state === 'running'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      polled = await jobs.poll({ ...request, mode: 'read' });
    }
    expect(polled.state).toBe('done');
    const dir = join(root, jobRef);
    expect(existsSync(join(dir, 'exit'))).toBe(true);
    utimesSync(join(dir, 'exit'), NOW - 10 * DAY, NOW - 10 * DAY);
    const live = await sweeper({
      runs: { 'run-real': { attempts: ['att-real'], state: 'gating' } },
      journals: { 'att-real': [acceptEntry('att-real', 0)] },
    }).sweep(request0());
    expect(live).toMatchObject({ outcome: 'swept', removed: 0, keptLive: 1 });
    expect(existsSync(dir)).toBe(true);
    const done = await sweeper({
      runs: { 'run-real': { attempts: ['att-real'], state: 'merged' } },
      journals: { 'att-real': [acceptEntry('att-real', 0)] },
    }).sweep(request0());
    expect(done).toMatchObject({ outcome: 'swept', removed: 1 });
    expect(existsSync(dir)).toBe(false);
  });

  it('removes a dead no-exit job of a terminal run and reports removedNoExit', async () => {
    const key = gateJobKey('att-done', HEAD, 0);
    const dead = makeDir(`${gateJobKeyHash(key)}-c1`, { run: gateRunId(key), noExit: true });
    const finished = makeDir(`${gateJobKeyHash(key)}-install`, { run: gateRunId(key) });
    const out = await sweeper({
      runs: { 'run-done': { attempts: ['att-done'], state: 'merged' } },
      journals: { 'att-done': [acceptEntry('att-done', 0)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 2, removedNoExit: 1, refused: 0 });
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(finished)).toBe(false);
  });

  it('keeps a dead no-exit job of a live run', async () => {
    const key = gateJobKey('att-live', HEAD, 0);
    const dead = makeDir(`${gateJobKeyHash(key)}-c1`, { run: gateRunId(key), noExit: true });
    const out = await sweeper({
      runs: { 'run-live': { attempts: ['att-live'], state: 'gating' } },
      journals: { 'att-live': [acceptEntry('att-live', 0)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 0, removedNoExit: 0, keptLive: 1 });
    expect(existsSync(dead)).toBe(true);
  });

  it('keeps finished and dead no-exit jobs belonging to another installation', async () => {
    const foreignFinished = makeDir(`${gateJobKeyHash('foreign-1')}-c1`, { run: FOREIGN_RUN });
    const foreignNoExit = makeDir(`${gateJobKeyHash('foreign-2')}-c1`, { run: FOREIGN_RUN, noExit: true });
    const key = gateJobKey('att-done', HEAD, 0);
    const own = makeDir(`${gateJobKeyHash(key)}-c1`, { run: gateRunId(key) });
    const out = await sweeper({
      runs: { 'run-done': { attempts: ['att-done'], state: 'merged' } },
      journals: { 'att-done': [acceptEntry('att-done', 0)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 1, removedNoExit: 0, refused: 2 });
    expect(existsSync(foreignFinished)).toBe(true);
    expect(existsSync(foreignNoExit)).toBe(true);
    expect(existsSync(own)).toBe(false);
  });

  it('sweeps this installation\'s jobs by the adapter\'s sha256(gate-run:key) id of every gate run, and keeps foreign hashes', async () => {
    const run0 = gateJobKey('att-a', HEAD, 0);
    const run2 = gateJobKey('att-a', HEAD, 2);
    const other = gateJobKey('att-b', HEAD, 0);
    const dirs = [run0, run2, other].map((key) => makeDir(`${gateJobKeyHash(key)}-c1`, { run: gateRunId(key) }));
    // A job that recorded the stored run id itself (not the hash) is known too.
    const rawRunId = makeDir(`${gateJobKeyHash('raw')}-c1`, { run: 'run-raw' });
    const foreign = makeDir(`${gateJobKeyHash('foreign')}-c1`, { run: gateRunId(gateJobKey('att-never', HEAD, 0)) });
    const out = await sweeper({
      runs: {
        'run-1': { attempts: ['att-a'], state: 'merged' },
        'run-raw': { attempts: ['att-b'], state: 'stopped' },
      },
      journals: { 'att-a': [acceptEntry('att-a', 0), acceptEntry('att-a', 2)], 'att-b': [acceptEntry('att-b', 0)] },
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 4, refused: 1, keptYoung: 0 });
    for (const dir of [...dirs, rawRunId]) expect(existsSync(dir)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
  });

  it('keeps an unknown-owner (-) job under 3x retention', async () => {
    const young = makeDir(`${gateJobKeyHash('u1')}-c1`, { ageDays: 8 });
    const youngNoExit = makeDir(`${gateJobKeyHash('u2')}-c1`, { ageDays: 8, noExit: true });
    const old = makeDir(`${gateJobKeyHash('u3')}-c1`, { ageDays: 10 });
    const oldNoExit = makeDir(`${gateJobKeyHash('u4')}-c1`, { ageDays: 10, noExit: true });
    const out = await sweeper({ runs: {}, journals: {} }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 2, removedNoExit: 1, keptYoung: 2, refused: 0 });
    expect(existsSync(young)).toBe(true);
    expect(existsSync(youngNoExit)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldNoExit)).toBe(false);
  });

  it('sweeps past the former 2000-run-id cap: a known set of 4000 ids still removes an old own job and keeps a foreign one', async () => {
    const ownKey = gateJobKey('att-0-0', HEAD, 0);
    const own = makeDir(`${gateJobKeyHash(ownKey)}-c1`, { run: gateRunId(ownKey) });
    const foreign = makeDir(`${gateJobKeyHash('foreign')}-c1`, { run: FOREIGN_RUN });
    const many: Record<string, { attempts: string[]; state: string }> = {};
    const journals: Record<string, unknown[]> = {};
    for (let run = 0; run < 16; run += 1) {
      const attempts = Array.from({ length: 250 }, (_, j) => `att-${run}-${j}`);
      many[`run-m${run}`] = { attempts, state: 'merged' };
      for (const attempt of attempts) journals[attempt] = [acceptEntry(attempt, 0)];
    }
    const out = await sweeper({ runs: many, journals }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 1, refused: 1 });
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(own)).toBe(false);
  });

  it('sweeps past the former 4096-run store cap: 5000 stored runs still remove an old own job and keep a foreign one', async () => {
    const ownKey = gateJobKey('att-5k-0', HEAD, 0);
    const own = makeDir(`${gateJobKeyHash(ownKey)}-c1`, { run: gateRunId(ownKey) });
    const foreign = makeDir(`${gateJobKeyHash('foreign-5k')}-c1`, { run: FOREIGN_RUN });
    const many: Record<string, { attempts: string[]; state: string }> = {
      'run-own': { attempts: ['att-5k-0'], state: 'merged' },
    };
    for (let i = 1; i < 5000; i += 1) {
      many[`run-s${i}`] = { attempts: [], state: 'merged' };
    }
    const journals: Record<string, unknown[]> = { 'att-5k-0': [acceptEntry('att-5k-0', 0)] };
    const out = await sweeper({ runs: many, journals }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', removed: 1, refused: 1 });
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(own)).toBe(false);
  });

  it('refuses non-array, null, or throwing getter in runRepo.list', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const getterRecord = {};
    Object.defineProperty(getterRecord, 'runId', { get: () => { throw new Error('boom'); }, enumerable: true });
    const getterAttempts = { runId: 'run-g' };
    Object.defineProperty(getterAttempts, 'attemptIds', { get: () => ['att-1'], enumerable: true });
    const sparseAttempts = new Array<string>(2);
    const lists: unknown[] = [
      'not-an-array', null, undefined, { length: 0 }, [null], [getterRecord], [getterAttempts],
      [{ runId: 'bad id', attemptIds: [] }], [{ runId: 'run-s', attemptIds: sparseAttempts }], [{ runId: 'run-n', attemptIds: ['bad id!'] }],
    ];
    for (const list of lists) {
      const out = await new GateJobSweeper({
        runRepo: { list: async () => list as never },
        runJournal: { listForRun: async () => [conduct('merged')] as never } as never,
        executionJournal: { listJournalEntriesForAttempt: async () => [] as never },
        hostExecutors: () => [new LocalExecutor()],
        gateJobs: { root },
      }).sweep(request);
      expect(out).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
    }
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses when runJournal lacks listForRuns and listForRun', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    const out = await new GateJobSweeper({
      runRepo: { list: async () => [{ runId: 'run-1', attemptIds: ['att-1'] }] as never },
      runJournal: {} as never,
      executionJournal: { listJournalEntriesForAttempt: async () => [] as never },
      hostExecutors: () => [new LocalExecutor()],
      gateJobs: { root },
    }).sweep(request);
    expect(out).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
    expect(existsSync(dir)).toBe(true);
  });

  it('a run store that outlasts the budget ends the sweep with nothing removed', async () => {
    const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
    let calls = 0;
    const out = await new GateJobSweeper({
      runRepo: {
        list: async () => {
          calls += 1;
          if (calls > 1) await new Promise((resolve) => setTimeout(resolve, 300));
          return [] as never;
        },
      },
      runJournal: { listForRun: async () => [conduct('merged')] as never } as never,
      executionJournal: { listJournalEntriesForAttempt: async () => [] as never },
      hostExecutors: () => [new LocalExecutor()],
      gateJobs: { root },
    }).sweep({ ...request, timeoutMs: 50 });
    expect(out).toEqual({ outcome: 'unknown', reason: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(dir)).toBe(true);
  });

  describe('with a journal that answers the ids in one read', () => {
    /** A live run and `terminal` finished ones; only live attempts may be read one by one. */
    function withBulk(terminal: number, over: { refs?: () => unknown } = {}) {
      const runs = [{ runId: 'run-live', attemptIds: ['att-live'] }];
      for (let n = 0; n < terminal; n += 1) runs.push({ runId: `run-${n}`, attemptIds: [`att-${n}`] });
      const entries = runs.map((run) => ({ ...(acceptEntry(run.attemptIds[0] as string, 0) as object), attemptId: run.attemptIds[0] as string }));
      const single: string[] = [];
      let bulkReads = 0;
      const sweeperUnderTest = new GateJobSweeper({
        runRepo: { list: async () => runs as never },
        runJournal: { listForRun: async (runId: string) => [conduct(runId === 'run-live' ? 'gating' : 'merged')] as never } as never,
        executionJournal: {
          listJournalEntriesForAttempt: async (attemptId: string) => {
            single.push(attemptId);
            await new Promise((resolve) => setTimeout(resolve, 20));
            return entries.filter((entry) => entry.attemptId === attemptId) as never;
          },
          listJournalEntryRefs: async () => {
            bulkReads += 1;
            return (over.refs === undefined ? entries : over.refs()) as never;
          },
        },
        hostExecutors: () => [new LocalExecutor()],
        gateJobs: { root },
      });
      return { sweeper: sweeperUnderTest, single, bulkReads: () => bulkReads };
    }

    it('reads only the live attempts one by one, and still knows every stored run', async () => {
      const key = gateJobKey('att-7', HEAD, 0);
      const done = makeDir(`${gateJobKeyHash(key)}-c1`, { run: gateRunId(key) });
      const liveKey = gateJobKey('att-live', HEAD, 0);
      const live = makeDir(`${gateJobKeyHash(liveKey)}-c1`, { run: gateRunId(liveKey) });
      const under = withBulk(500);
      // 501 attempts at 20 ms each would outlast this budget (4 x 2 s), which a busy machine still keeps.
      expect(await under.sweeper.sweep({ ...request, timeoutMs: 2_000 })).toMatchObject({ outcome: 'swept', removed: 1, keptLive: 1, refused: 0 });
      expect(under.single).toEqual(['att-live']);
      expect(under.bulkReads()).toBe(1);
      expect(existsSync(done)).toBe(false);
      expect(existsSync(live)).toBe(true);
    });

    it('a bulk read that fails cancels the sweep before anything is removed', async () => {
      const dir = makeDir(`${gateJobKeyHash('x')}-c1`);
      const under = withBulk(1, { refs: () => { throw new Error('unreadable'); } });
      expect(await under.sweeper.sweep(request)).toEqual({ outcome: 'unknown', reason: 'live-set-unreadable' });
      expect(existsSync(dir)).toBe(true);
    });
  });

  describe('the bound on known run ids', () => {
    /** One stored run whose journal names `gates` gate evaluations: `gates + 1` known ids. */
    function withGates(gates: number) {
      const refs = Array.from({ length: gates }, (_, n) => ({ id: `att:accept:${n.toString(16).padStart(40, '0')}:build`, attemptId: 'att' }));
      const sent: string[] = [];
      const host: CommandExecutorPort = {
        run: async (_argv, options) => {
          sent.push(options?.input ?? '');
          return { exitCode: 0, signal: null, stdout: 'SWEEP 0 0 0 0 0 0 0 0\n', stderr: '' };
        },
      };
      const under = new GateJobSweeper({
        runRepo: { list: async () => [{ runId: 'run', attemptIds: ['att'] }] as never },
        runJournal: { listForRun: async () => [conduct('merged')] as never } as never,
        executionJournal: { listJournalEntriesForAttempt: async () => [] as never, listJournalEntryRefs: async () => refs },
        hostExecutors: () => [host],
      });
      return { under, sent };
    }

    it('sweeps at the bound, and says that it is over it under its own reason', async () => {
      const at = withGates(199_999);
      expect(await at.under.sweep(request)).toMatchObject({ outcome: 'swept', hostsFailed: 0 });
      expect(at.sent[0]?.length).toBeLessThanOrEqual(200_000 * 65);
      const over = withGates(200_000);
      expect(await over.under.sweep(request)).toEqual({ outcome: 'unknown', reason: 'known-set-over-cap' });
      expect(over.sent).toEqual([]);
    }, 60_000);
  });

  it('counts the hosts that could not keep their resume record', async () => {
    const answer = (stdout: string): CommandExecutorPort => ({ run: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }) });
    const out = await sweeper({
      runs: {}, journals: {},
      executors: [answer('SWEEP 1 0 0 1 0 0 0 0 UNSAVED\n'), answer('SWEEP 1 0 0 1 0 0 0 0\n')],
    }).sweep(request);
    expect(out).toMatchObject({ outcome: 'swept', hostsFailed: 0, cursorUnsaved: 1 });
  });

  it('shares the removal bound between hosts, so one backlog never takes it all', async () => {
    const asked: string[] = [];
    const host = (): CommandExecutorPort => ({
      run: async (argv) => {
        asked.push(argv[6] as string);
        return { exitCode: 0, signal: null, stdout: `SWEEP ${argv[6]} ${argv[6]} 0 0 0 0 1 0\n`, stderr: '' };
      },
    });
    const out = await sweeper({ runs: {}, journals: {}, executors: [host(), host()] }).sweep(request);
    expect(asked).toEqual(['50', '50']);
    expect(out).toMatchObject({ outcome: 'swept', removed: 100, capped: true });
  });
});

function request0() {
  return { retentionDays: 3, maxRemovals: 100, dryRun: false };
}
