import { types } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AttemptRepositoryAdapter,
  ExecutionJournalAdapter,
  InvariantSnapshotAdapter,
  evaluateInvariants,
  type InvariantSnapshot,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  type ActionJournalEntryRecord,
  type AttemptRecord,
} from '@fleet/work-execution';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { composeSentinelRun } from '../sentinel.js';
import { readGateRepeatFailures, type GateFailureRun, type GateRepeatFailuresDeps, type GateRepeatFailureRow } from '../sentinel-gate-failures.js';

const NOW = '2026-12-02T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const minutesAgo = (m: number, extraMs = 0): string => new Date(NOW_MS - m * 60_000 - extraMs).toISOString();

interface Check {
  readonly files?: readonly string[];
  readonly verdict?: 'pass' | 'fail' | 'unknown';
  readonly name?: string;
}

/** One stored gate predicate result of an attempt, as an `accept` journal entry. */
function accept(attemptId: string, at: string, check: Check = {}, index = 1): ActionJournalEntryRecord {
  const verdict = check.verdict ?? 'fail';
  return {
    id: `${attemptId}:accept:${HEAD}:${index}`,
    attemptId,
    workOrderId: 'wo-1',
    action: 'accept',
    baseCommit: HEAD,
    recordedAtIso: at,
    status: verdict === 'pass' ? 'completed' : 'refused',
    sessionId: null,
    detail: JSON.stringify({
      predicate: check.name ?? 'command 1: yarn test',
      kind: 'command',
      verdict,
      exitCode: 1,
      durationMs: 1,
      detail: 'output',
      ...(check.files === undefined ? {} : { failingFiles: check.files }),
    }),
  };
}

function attempt(id: string, over: Record<string, unknown> = {}): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    state: 'collected',
    outcome: 'done',
    baseCommit: HEAD,
    worktreePath: '/tmp/worktree',
    briefDigest: 'digest-1',
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
    ownerDecisionReferences: [],
    createdAtIso: minutesAgo(90),
    updatedAtIso: minutesAgo(10),
    ...over,
  } as AttemptRecord;
}

/** A run whose newest journal entry is `agoMin` old. */
function laneRun(runId: string, attemptIds: readonly string[] | null, agoMin = 1): GateFailureRun {
  return { runId, attemptIds, entries: [{ recordedAtIso: minutesAgo(agoMin) }] };
}

function deps(
  runs: readonly GateFailureRun[],
  attempts: readonly unknown[],
  entries: readonly ActionJournalEntryRecord[],
  over: Partial<GateRepeatFailuresDeps> = {},
): GateRepeatFailuresDeps {
  return {
    runs,
    attemptStore: { listAllAttempts: async () => attempts as readonly AttemptRecord[] },
    actionJournal: {
      listAllJournalEntries: async () => ({ outcome: 'listed', entries }),
      listJournalEntriesForAttempt: async (id) => entries.filter((entry) => entry.attemptId === id),
    },
    nowMs: NOW_MS,
    deadlineAtMs: Number.MAX_SAFE_INTEGER,
    ...over,
  };
}

/** One run with one attempt whose stored check is given. */
function single(entry: ActionJournalEntryRecord, over: Record<string, unknown> = {}): GateRepeatFailuresDeps {
  return deps([laneRun('run-1', ['a1'])], [attempt('a1', over)], [entry]);
}

/** The rows of a reading, cut or not. */
async function rowsOf(given: GateRepeatFailuresDeps): Promise<readonly GateRepeatFailureRow[] | undefined> {
  const reading = await readGateRepeatFailures(given);
  return reading === null || 'rows' in reading ? reading?.rows : reading;
}

const signaturesOf = async (given: GateRepeatFailuresDeps): Promise<readonly string[] | undefined> =>
  (await rowsOf(given))?.map((row) => row.signature);

describe('readGateRepeatFailures', () => {
  it('names each failing file of a failed gate check once per run with its run id', async () => {
    const files = ['packages/a/first.test.ts', 'packages/a/second.test.ts'];
    const given = deps(
      [laneRun('run-1', ['a1', 'a2']), laneRun('run-2', ['b1'], 2)],
      [attempt('a1'), attempt('a2'), attempt('b1')],
      [accept('a1', minutesAgo(30), { files }), accept('a2', minutesAgo(5), { files: [files[0]!] }), accept('b1', minutesAgo(20), { files: [files[0]!] })],
    );
    const rows = await rowsOf(given);
    expect(rows?.map((row) => [row.runId, row.signature.split(':')[2], row.failedAtIso])).toEqual([
      ['run-1', 'first.test.ts', minutesAgo(5)],
      ['run-2', 'first.test.ts', minutesAgo(20)],
      ['run-1', 'second.test.ts', minutesAgo(30)],
    ]);
    expect(rows?.[0]?.signature).toBe(rows?.[1]?.signature);
    expect(rows?.[0]?.signature).toMatch(/^command-1--yarn-test:[0-9a-f]{8}:first\.test\.ts$/);
    expect(Object.keys(rows![0]!)).toEqual(['signature', 'runId', 'failedAtIso']);
  });

  /** An `accept` entry of another head of the same attempt. */
  const otherHead = (at: string): ActionJournalEntryRecord => ({ ...accept('a1', at), id: `a1:accept:${'f'.repeat(40)}:1` });
  const withEntries = (entries: ActionJournalEntryRecord[]) => deps([laneRun('run-1', ['a1'])], [attempt('a1')], entries);

  it('dates a failure by the results of its own gate run and not by a later entry of another head', async () => {
    const files = ['a.test.ts'];
    const results = [accept('a1', minutesAgo(70), { files }), accept('a1', minutesAgo(30), { verdict: 'pass' }, 2)];
    const rows = await readGateRepeatFailures(withEntries([...results, otherHead(minutesAgo(5))]));
    expect(rows?.map((row) => row.failedAtIso)).toEqual([minutesAgo(30)]);
  });

  it('leaves out an old failure although the attempt has a new accept entry', async () => {
    const old = accept('a1', minutesAgo(90), { files: ['a.test.ts'] });
    expect(await readGateRepeatFailures(withEntries([old, otherHead(minutesAgo(5))]))).toEqual([]);
  });

  it('takes no failure from an earlier run while the latest run has no result', async () => {
    const earlier = accept('a1', minutesAgo(10), { files: ['a.test.ts'] });
    const intent = { ...accept('a1', minutesAgo(1), {}, 0), id: `a1:accept:${HEAD}/g1:0` };
    expect(await readGateRepeatFailures(withEntries([earlier]))).toHaveLength(1);
    expect(await readGateRepeatFailures(withEntries([earlier, intent]))).toEqual([]);
    // An earlier result that cannot be read is not looked at either.
    const unreadable = { ...earlier, detail: '{"predicate":' };
    expect(await readGateRepeatFailures(withEntries([unreadable]))).toBeNull();
    expect(await readGateRepeatFailures(withEntries([unreadable, intent]))).toEqual([]);
  });

  it('answers unavailable when an entry of another head is malformed', async () => {
    const good = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    for (const bad of [otherHead('yesterday'), otherHead('2026-12-02T11:00:00'), { ...otherHead(minutesAgo(5)), id: null as never }]) {
      expect(await readGateRepeatFailures(withEntries([good, bad]))).toBeNull();
    }
    expect(await readGateRepeatFailures(withEntries([good, otherHead(minutesAgo(5))]))).toHaveLength(1);
  });

  it('gives the same rows when the journal is read per attempt', async () => {
    const entry = accept('a1', minutesAgo(5), { files: ['x/first.test.ts'] });
    const perAttempt = deps([laneRun('run-1', ['a1'])], [attempt('a1')], [entry], {
      actionJournal: {
        listAllJournalEntries: async () => ({ outcome: 'per-attempt-only' }),
        listJournalEntriesForAttempt: async (id) => (id === 'a1' ? [entry] : []),
      },
    });
    const rows = await readGateRepeatFailures(perAttempt);
    expect(rows).toHaveLength(1);
    expect(rows).toEqual(await readGateRepeatFailures(single(entry)));
  });

  it('leaves out rows older than 60 minutes and keeps rows after the clock', async () => {
    const files = ['a.test.ts'];
    const at = async (iso: string): Promise<number | undefined> => (await signaturesOf(single(accept('a1', iso, { files }))))?.length;
    expect(await at(minutesAgo(60))).toBe(1);
    expect(await at(minutesAgo(60, 1))).toBe(0);
    expect(await at(NOW)).toBe(1);
    expect(await at(minutesAgo(0, -1))).toBe(1);
  });

  it('forwards a future-dated failure, so the check reads unknown and not ok', async () => {
    const rows = await readGateRepeatFailures(single(accept('a1', minutesAgo(-5), { files: ['a.test.ts'] })));
    expect(rows).toMatchObject([{ runId: 'run-1', failedAtIso: minutesAgo(-5) }]);
    const results = evaluateInvariants({ gateRepeatFailures: rows } as unknown as InvariantSnapshot, undefined, NOW, types.isProxy);
    expect(results.find((result) => result.id === 'INV18')).toMatchObject({
      verdict: 'unknown',
      evidence: ['refusal:future-failure-timestamp'],
    });
  });

  it('reads only runs with a journal entry in the window, the 64 newest of them', async () => {
    const attempts = Array.from({ length: 66 }, (_, i) => attempt(`a${i}`));
    const entries = attempts.map((a, i) => accept(a.id, minutesAgo(1), { files: [`f${i}.test.ts`] }));
    const runs = attempts.slice(0, 65).map((a, i) => laneRun(`run-${i}`, [a.id], i / 10));
    const stale = laneRun('run-stale', ['a65'], 61);
    const rows = await rowsOf(deps([stale, ...runs], attempts, entries));
    expect(rows).toHaveLength(64);
    expect(await readGateRepeatFailures(deps([stale, ...runs], attempts, entries))).toMatchObject({ cut: true });
    expect(await readGateRepeatFailures(deps([stale, ...runs.slice(0, 64)], attempts, entries))).toHaveLength(64);
    const ids = rows?.map((row) => row.runId) ?? [];
    expect(ids).toContain('run-63');
    expect(ids).not.toContain('run-64');
    expect(ids).not.toContain('run-stale');
  });

  it('reads the 8 newest attempts of a run', async () => {
    const attempts = Array.from({ length: 9 }, (_, i) => attempt(`a${i}`));
    const entries = attempts.map((a, i) => accept(a.id, minutesAgo(1), { files: [`f${i}.test.ts`] }));
    const found = await signaturesOf(deps([laneRun('run-1', attempts.map((a) => a.id))], attempts, entries));
    expect(found?.map((signature) => signature.split(':')[2]).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `f${i + 1}.test.ts`));
    expect(await readGateRepeatFailures(deps([laneRun('run-1', attempts.map((a) => a.id))], attempts, entries))).toMatchObject({ cut: true });
    const eight = await readGateRepeatFailures(deps([laneRun('run-1', attempts.slice(1).map((a) => a.id))], attempts, entries));
    expect(eight).toHaveLength(8);
  });

  it('gives two files with the same base name two signatures', async () => {
    const found = await signaturesOf(single(accept('a1', minutesAgo(1), { files: ['packages/a/same.test.ts', 'packages/b/same.test.ts'] })));
    expect(found).toHaveLength(2);
    expect(new Set(found).size).toBe(2);
    expect(found?.every((signature) => signature.endsWith(':same.test.ts'))).toBe(true);
  });

  it('cuts a long check name and file name to 60 characters of plain text', async () => {
    const name = `command 1: ${'n'.repeat(80)}`;
    const found = await signaturesOf(single(accept('a1', minutesAgo(1), { name, files: [`dir/${'f'.repeat(80)}.test.ts`] })));
    expect(found?.[0]).toHaveLength(60);
    expect(found?.[0]).toMatch(/^[A-Za-z0-9._-]{20}:[0-9a-f]{8}:f{30}$/);
  });

  it('keeps the 256 newest rows in a fixed order', async () => {
    const attempts = Array.from({ length: 14 }, (_, i) => attempt(`a${i}`));
    const files = (i: number): string[] => Array.from({ length: 20 }, (_, f) => `r${i}/f${f}.test.ts`);
    const entries = attempts.map((a, i) => accept(a.id, minutesAgo(i + 1), { files: files(i) }));
    const runs = attempts.map((a, i) => laneRun(`run-${i}`, [a.id]));
    const rows = (await rowsOf(deps(runs, attempts, entries)))!;
    expect(rows).toHaveLength(256);
    expect(await readGateRepeatFailures(deps(runs, attempts, entries))).toMatchObject({ cut: true });
    expect(rows[0]!.runId).toBe('run-0');
    expect(rows[255]!.runId).toBe('run-12');
    expect(rows.some((row) => row.runId === 'run-13')).toBe(false);
    const first = rows.slice(0, 20).map((row) => row.signature);
    expect(first).toEqual([...first].sort());
    expect(await rowsOf(deps([...runs].reverse(), attempts, [...entries].reverse()))).toEqual(rows);
  });

  it('breaks a tie of time and signature by run id', async () => {
    const entries = ['a1', 'b1'].map((id) => accept(id, minutesAgo(1), { files: ['a.test.ts'] }));
    const rows = await rowsOf(deps([laneRun('run-b', ['b1']), laneRun('run-a', ['a1'], 2)], [attempt('a1'), attempt('b1')], entries));
    expect(rows?.map((row) => row.runId)).toEqual(['run-a', 'run-b']);
  });

  it('answers unavailable, never empty, when a store cannot be read', async () => {
    const fail = async (): Promise<never> => {
      throw new Error('unreadable');
    };
    const base = single(accept('a1', minutesAgo(1), { files: ['a.test.ts'] }));
    const broken: Partial<GateRepeatFailuresDeps>[] = [
      { attemptStore: { listAllAttempts: fail } },
      { attemptStore: { listAllAttempts: async () => ({ length: 0 }) as never } },
      { actionJournal: { ...base.actionJournal, listAllJournalEntries: fail } },
      { actionJournal: { ...base.actionJournal, listAllJournalEntries: async () => ({ outcome: 'listed', entries: { length: 0 } as never }) } },
      { actionJournal: { listAllJournalEntries: async () => ({ outcome: 'per-attempt-only' }), listJournalEntriesForAttempt: fail } },
    ];
    for (const over of broken) expect(await readGateRepeatFailures({ ...base, ...over })).toBeNull();
    expect(await readGateRepeatFailures(base)).toHaveLength(1);
  });

  it('answers unavailable on an unreadable attempt list or an unknown attempt', async () => {
    const entry = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    expect(await readGateRepeatFailures(deps([laneRun('run-1', null)], [attempt('a1')], [entry]))).toBeNull();
    expect(await readGateRepeatFailures(deps([laneRun('run-1', ['missing'])], [attempt('a1')], [entry]))).toBeNull();
    // A run outside the window is not read, so its list does not matter.
    expect(await readGateRepeatFailures(deps([laneRun('run-old', null, 61)], [], []))).toEqual([]);
  });

  it('answers unavailable on a malformed record, never a shorter list', async () => {
    const good = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    for (const bad of [
      single(good, { artifacts: {} }),
      single(good, { artifacts: undefined }),
      single({ ...good, recordedAtIso: 'yesterday' }),
      single({ ...good, attemptId: null as never }),
      deps([{ runId: 'run-1', attemptIds: ['a1'], entries: [{}] }], [attempt('a1')], [good]),
    ]) {
      expect(await readGateRepeatFailures(bad)).toBeNull();
    }
  });

  it('answers unavailable when an attempt with a collected head has no journal entries', async () => {
    const entry = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    const runs = [laneRun('run-1', ['a1', 'a2'])];
    expect(await readGateRepeatFailures(deps(runs, [attempt('a1'), attempt('a2')], [entry]))).toBeNull();
    expect(await readGateRepeatFailures(deps(runs, [attempt('a1'), attempt('a2')], []))).toBeNull();
    expect(await readGateRepeatFailures(deps(runs, [attempt('a1'), attempt('a2', { artifacts: null })], [entry]))).toHaveLength(1);
  });

  it('reads a listed journal once and never per attempt', async () => {
    const entries = ['a1', 'b1'].map((id) => accept(id, minutesAgo(1), { files: ['a.test.ts'] }));
    const listAll = vi.fn(async () => ({ outcome: 'listed' as const, entries }));
    const perAttempt = vi.fn(async () => entries);
    const given = deps([laneRun('run-a', ['a1']), laneRun('run-b', ['b1'])], [attempt('a1'), attempt('b1')], entries, {
      actionJournal: { listAllJournalEntries: listAll, listJournalEntriesForAttempt: perAttempt },
    });
    expect(await readGateRepeatFailures(given)).toHaveLength(2);
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(perAttempt).not.toHaveBeenCalled();
  });

  it('answers unavailable when a failed gate result cannot be read', async () => {
    const good = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    const corrupt = { ...accept('a1', minutesAgo(1), {}, 2), detail: '{"predicate":' };
    const run = (entries: ActionJournalEntryRecord[]) => readGateRepeatFailures(deps([laneRun('run-1', ['a1'])], [attempt('a1')], entries));
    expect(await run([good, corrupt])).toBeNull();
    expect(await run([good, { ...corrupt, detail: null }])).toBeNull();
    const mismatch = { ...corrupt, detail: 'Gate predicate results do not match the frozen acceptance spec' };
    expect(await run([good, mismatch])).toHaveLength(1);
    // A later gate run replaces the earlier one, so only its results are read.
    const later = { ...good, id: `a1:accept:${HEAD}/g1:1` };
    expect(await run([corrupt, later])).toHaveLength(1);
  });

  it('answers unavailable when the failing file list of a result was cut', async () => {
    const entry = accept('a1', minutesAgo(1), { files: ['a.test.ts'] });
    const cut = { ...entry, detail: JSON.stringify({ ...JSON.parse(entry.detail!), truncated: true }) };
    expect(await readGateRepeatFailures(single(cut))).toBeNull();
    const long = accept('a1', minutesAgo(1), { files: Array.from({ length: 21 }, (_, i) => `f${i}.test.ts`) });
    expect(await readGateRepeatFailures(single(long))).toBeNull();
    expect(await readGateRepeatFailures(single(entry))).toHaveLength(1);
  });

  it('answers unavailable once the deadline passes, and reads no further', async () => {
    const entries = ['a1', 'a2', 'a3'].map((id) => accept(id, minutesAgo(1), { files: ['a.test.ts'] }));
    const read = async (slow: 'attempts' | 'journal' | 'per-attempt' | null) => {
      let time = 0;
      const spend = (store: string): void => {
        time += slow === store ? 100 : 1;
      };
      const perAttempt = vi.fn(async (id: string) => {
        spend('per-attempt');
        return entries.filter((entry) => entry.attemptId === id);
      });
      const listAll = vi.fn(async () => {
        spend('journal');
        return { outcome: 'per-attempt-only' as const };
      });
      const rows = await readGateRepeatFailures(
        deps([laneRun('run-1', ['a1', 'a2', 'a3'])], [], entries, {
          attemptStore: {
            listAllAttempts: async () => {
              spend('attempts');
              return ['a1', 'a2', 'a3'].map((id) => attempt(id));
            },
          },
          actionJournal: { listAllJournalEntries: listAll, listJournalEntriesForAttempt: perAttempt },
          deadlineAtMs: 50,
          clock: () => time,
        }),
      );
      return { rows, journalReads: listAll.mock.calls.length, attemptReads: perAttempt.mock.calls.length };
    };
    expect(await read('attempts')).toEqual({ rows: null, journalReads: 0, attemptReads: 0 });
    expect(await read('journal')).toEqual({ rows: null, journalReads: 1, attemptReads: 0 });
    expect(await read('per-attempt')).toEqual({ rows: null, journalReads: 1, attemptReads: 1 });
    expect((await read(null)).rows).toHaveLength(1);
  });

  it('skips an attempt with no collected head', async () => {
    const entries = ['a1', 'a2'].map((id) => accept(id, minutesAgo(1), { files: [`${id}.test.ts`] }));
    const found = await signaturesOf(deps([laneRun('run-1', ['a1', 'a2'])], [attempt('a1', { artifacts: null }), attempt('a2')], entries));
    expect(found?.map((signature) => signature.split(':')[2])).toEqual(['a2.test.ts']);
  });

  it('makes no row without a named failing file', async () => {
    for (const check of [{}, { files: [] }, { verdict: 'unknown' as const, files: ['a.test.ts'] }, { verdict: 'pass' as const, files: ['a.test.ts'] }]) {
      expect(await signaturesOf(single(accept('a1', minutesAgo(1), check)))).toEqual([]);
    }
    expect(await signaturesOf(single(accept('a1', minutesAgo(1), { files: ['a.test.ts'] })))).toHaveLength(1);
  });
});

const ENV = { FLEET_SENTINEL_DRIVER_UNIT: 'fleet-v2-sentinel-test.service', FLEET_SENTINEL_WORKTREE_CLONE: tmpdir(), FLEET_SENTINEL_WORKTREE_LIMIT: '10' };

let entrySeq = 0;

/** A parked run with one journal entry one minute old and the attempt of the same suffix. */
async function seedRun(stateDir: string, n: number, file: string): Promise<string> {
  const runId = `run-01ARZ3NDEKTSV4RRFFQ69GR00${n}`;
  const attemptId = `attempt-${n}`;
  const created = await new LaneRunRepositoryAdapter({ stateDir }).create({
    version: 1,
    runId,
    workOrderId: `wo-${n}`,
    tier: 1,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [attemptId],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'rev-1',
  } as never);
  expect(created.outcome).toBe('saved');
  entrySeq += 1;
  const appended = await new LaneRunJournalAdapter({ stateDir }).append({
    version: 1,
    entryId: `01ARZ3NDEKTSV4RRFFQ69G5F0${entrySeq % 10}`,
    kind: 'conduct',
    key: null,
    runId,
    recordedAtIso: minutesAgo(1),
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'parked',
  } as never);
  expect(appended.outcome).toBe('appended');
  await new AttemptRepositoryAdapter({ stateDir }).saveAttempt(attempt(attemptId));
  await new ExecutionJournalAdapter({ stateDir }).appendJournalEntry(accept(attemptId, minutesAgo(2), { files: [file] }));
  return runId;
}

describe('the composed gate failure reading', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function withState(body: (stateDir: string, snapshot: () => Promise<Record<string, unknown>>) => Promise<void>): Promise<void> {
    const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-gate-failures-'));
    const read = vi.spyOn(InvariantSnapshotAdapter.prototype, 'read');
    try {
      await body(stateDir, async () => {
        await composeSentinelRun({ stateDir, now: () => NOW, env: ENV })({ nowIso: NOW, deadlineMs: 20_000 });
        return ((await read.mock.results.at(-1)?.value) as { snapshot: Record<string, unknown> }).snapshot;
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  it('reads the rows of two runs that failed on the same file from a state directory', async () => {
    await withState(async (stateDir, snapshot) => {
      const first = await seedRun(stateDir, 1, 'packages/a/shared.test.ts');
      const second = await seedRun(stateDir, 2, 'packages/a/shared.test.ts');
      const rows = (await snapshot()).gateRepeatFailures as { signature: string; runId: string; failedAtIso: string }[];
      expect(rows.map((row) => row.runId)).toEqual([first, second]);
      expect(rows[0]!.signature).toBe(rows[1]!.signature);
      expect(rows.map((row) => row.failedAtIso)).toEqual([minutesAgo(2), minutesAgo(2)]);
      const attempts = readFileSync(join(stateDir, 'attempts.json'));
      writeFileSync(join(stateDir, 'attempts.json'), 'not json');
      expect((await snapshot()).gateRepeatFailures).toEqual({ unavailable: true });
      writeFileSync(join(stateDir, 'attempts.json'), attempts);
      expect((await snapshot()).gateRepeatFailures).toEqual(rows);
      rmSync(join(stateDir, 'journal.json'));
      expect((await snapshot()).gateRepeatFailures).toEqual({ unavailable: true });
    });
  }, 60_000);

  it('an unreadable attempt list leaves the pending and parked readings as they were', async () => {
    await withState(async (stateDir, snapshot) => {
      await seedRun(stateDir, 1, 'a.test.ts');
      const readings = (s: Record<string, unknown>): unknown[] => [s.parkedRuns, s.premergePendingRuns, s.activeRunsBacklog, s.strandedWorkOrders];
      const before = await snapshot();
      expect(before.gateRepeatFailures).toHaveLength(1);
      expect(before.parkedRuns).toEqual([{ parkedSinceIso: minutesAgo(1) }]);
      const stored = await new LaneRunRepositoryAdapter({ stateDir, readOnly: true }).list();
      vi.spyOn(LaneRunRepositoryAdapter.prototype, 'list').mockResolvedValue(
        stored.map((record) => ({ ...record, attemptIds: { length: 1, 0: 'attempt-1' } })) as never,
      );
      const after = await snapshot();
      expect(after.gateRepeatFailures).toEqual({ unavailable: true });
      expect(readings(after)).toEqual(readings(before));
    });
  }, 60_000);
});
