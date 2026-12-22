// The fence sidecar's size: marks of finished runs are dropped, every other mark stays, and a run whose
// mark was dropped is still guarded by the lease check (journal and run repository wired as in composition).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { FENCE_MARK_MAX_BYTES, LaneRunJournalAdapter } from './LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from './LaneRunRepositoryAdapter.adapter.js';
import type { FenceToken } from '../../domain/fence-token.js';
import { fenceTokenOf } from '../../domain/fence-token.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../domain/value-objects/LaneRunState.vo.js';

let counter = 0;
const ulid = (): string => {
  counter += 1;
  return `0${String(counter).padStart(25, '0')}`;
};
const runId = (index: number): string => `run-01JB${String(index).padStart(22, '0')}`;

const NEW_RUN = runId(999_999);
const FINISHED = runId(1);
const T0 = '2026-10-27T10:00:00.000Z';
const T1 = '2026-10-27T10:01:00.000Z';
const T_END = '2026-10-27T10:02:00.000Z';
const T_LATER = '2026-10-27T11:00:00.000Z';
const T_LATER_END = '2026-10-27T11:02:00.000Z';

function conduct(run: string, state: LaneRunStateValue, recordedAtIso = T0): LaneRunJournalEntryRecord {
  return {
    version: 1, entryId: ulid(), kind: 'conduct', key: null, runId: run, recordedAtIso, mode: null,
    expectedRevision: null, mintedId: null, outcome: null, reasonCode: null, detail: null, grantId: null,
    state, schemaVersion: 1,
  };
}

function dispatchKey(run: string): string {
  const built = buildLaneRunStepKey({
    runId: run, round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return built.key;
}

function runRecord(run: string): LaneRunRecord {
  return {
    version: 1, runId: run, workOrderId: `wo-${run}`, tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [`attempt-${run}`],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
    runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  };
}

const sidecarText = (runs: Record<string, number>): string => `${JSON.stringify({ version: 2, runs }, null, 2)}\n`;

/** How many marks fit in the sidecar: one more would pass its size bound. */
const FULL = ((): number => {
  const runs: Record<string, number> = {};
  for (let index = 1; ; index += 1) {
    runs[runId(index)] = 4;
    if (sidecarText(runs).length > FENCE_MARK_MAX_BYTES) {
      return index - 1;
    }
  }
})();

describe('LaneRunJournalAdapter fence marks of finished runs', () => {
  let dir: string;
  let repo: LaneRunRepositoryAdapter;
  let journal: LaneRunJournalAdapter;
  let sidecar: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-journal-marks-'));
    sidecar = path.join(dir, 'run-journal.json.fence.json');
    repo = new LaneRunRepositoryAdapter({ stateDir: dir });
    journal = new LaneRunJournalAdapter({
      stateDir: dir,
      verifyFence: (token, nowIso, run) =>
        run === null ? Promise.resolve('no-lease') : repo.verifyFence(run, token, nowIso),
    });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const marks = async (): Promise<Record<string, number>> =>
    (JSON.parse(await fs.readFile(sidecar, 'utf8')) as { runs: Record<string, number> }).runs;

  async function seed(entries: readonly LaneRunJournalEntryRecord[], runs: Record<string, number>): Promise<void> {
    await fs.writeFile(path.join(dir, 'run-journal.json'), `${JSON.stringify(entries)}\n`, 'utf8');
    await fs.writeFile(sidecar, sidecarText(runs), 'utf8');
  }

  /** `count` finished runs with one mark each; 1,000 of them take about 42 KB, past the pruning size. */
  function finishedRuns(count: number): { entries: LaneRunJournalEntryRecord[]; runs: Record<string, number> } {
    const entries: LaneRunJournalEntryRecord[] = [];
    const runs: Record<string, number> = {};
    for (let index = 1; index <= count; index += 1) {
      entries.push(conduct(runId(index), 'running'), conduct(runId(index), index % 2 === 0 ? 'merged' : 'stopped'));
      runs[runId(index)] = 4;
    }
    return { entries, runs };
  }

  async function lease(run: string, holderId: string, observedFence: number, nowIso = T0, leaseUntilIso = T_END): Promise<FenceToken> {
    const result = await repo.acquireLease(run, { holderId, observedFence, leaseUntilIso, nowIso });
    if (result.outcome !== 'saved') {
      throw new Error(`lease refused: ${result.reason}`);
    }
    return fenceTokenOf(result.record.lease)!;
  }

  async function startNewRun(): Promise<void> {
    await repo.create(runRecord(NEW_RUN));
    const result = await journal.append(conduct(NEW_RUN, 'running'), await lease(NEW_RUN, 'driver-1', 0));
    expect(result.outcome).toBe('appended');
  }

  it('drops the marks of finished runs once the sidecar is large, and keeps every other mark', async () => {
    const { entries, runs } = finishedRuns(1_000);
    const parked = runId(2_001);
    const live = runId(2_002);
    const resumed = runId(2_003);
    const unknown = runId(2_004);
    const noState = runId(2_005);
    entries.push(
      conduct(parked, 'running'), conduct(parked, 'parked'),
      conduct(live, 'gating'),
      conduct(resumed, 'stopped'), conduct(resumed, 'running'),
      {
        ...conduct(noState, 'running'), kind: 'intent', state: null, mintedId: ulid(),
        key: dispatchKey(noState),
      },
    );
    await seed(entries, { ...runs, [parked]: 7, [live]: 8, [resumed]: 9, [unknown]: 10, [noState]: 11 });

    await startNewRun();

    expect(await marks()).toEqual({
      [parked]: 7, [live]: 8, [resumed]: 9, [unknown]: 10, [noState]: 11, [NEW_RUN]: 1,
    });
  });

  it('a small sidecar keeps the marks of finished runs', async () => {
    const { entries, runs } = finishedRuns(20);
    await seed(entries, runs);
    await startNewRun();
    expect(await marks()).toEqual({ ...runs, [NEW_RUN]: 1 });
  });

  it('a sidecar with no room for one more mark accepts the next run', async () => {
    const { entries, runs } = finishedRuns(FULL);
    await seed(entries, runs);
    await startNewRun();
    expect(await marks()).toEqual({ [NEW_RUN]: 1 });
  });

  it('unfinished runs alone filling the sidecar refuse the append with their own reason and write nothing', async () => {
    const entries: LaneRunJournalEntryRecord[] = [];
    const runs: Record<string, number> = {};
    for (let index = 1; index <= FULL; index += 1) {
      entries.push(conduct(runId(index), 'parked'));
      runs[runId(index)] = 4;
    }
    await seed(entries, runs);
    const files = [path.join(dir, 'run-journal.json'), sidecar];
    const before = await Promise.all(files.map((file) => fs.readFile(file, 'utf8')));
    await repo.create(runRecord(NEW_RUN));
    const result = await journal.append(conduct(NEW_RUN, 'running'), await lease(NEW_RUN, 'driver-1', 0));
    expect(result).toEqual({
      outcome: 'refused', reason: 'fence-mark-full', detail: `unfinished-run-marks-${FULL + 1}`,
    });
    expect(await Promise.all(files.map((file) => fs.readFile(file, 'utf8')))).toEqual(before);
  });

  describe('a finished run whose mark was dropped', () => {
    let first: FenceToken;
    let second: FenceToken;

    beforeEach(async () => {
      const { entries, runs } = finishedRuns(1_000);
      await seed(entries, runs);
      await repo.create(runRecord(FINISHED));
      first = await lease(FINISHED, 'driver-old', 0);
      await repo.releaseLease(FINISHED, { holderId: 'driver-old', fence: first.fence, nowIso: T0 });
      second = await lease(FINISHED, 'driver-1', first.fence);
      await startNewRun();
      expect(await marks()).not.toHaveProperty(FINISHED);
    });

    it('refuses the replaced holder while the lease is held, after it lapsed, and once it was released', async () => {
      const refused = (detail: string) => ({ outcome: 'refused', reason: 'stale-fence', detail });
      for (const at of [T1, T_LATER]) {
        expect(await journal.append(conduct(FINISHED, 'running', at), first)).toEqual(refused('stale-fence'));
      }
      expect(await journal.append(conduct(FINISHED, 'running', T_LATER), second)).toEqual(refused('lease-expired'));
      await repo.releaseLease(FINISHED, { holderId: 'driver-1', fence: second.fence, nowIso: T1 });
      expect(await journal.append(conduct(FINISHED, 'running', T1), first)).toEqual(refused('stale-fence'));
      expect(await journal.append(conduct(FINISHED, 'running', T1), second)).toEqual(refused('lease-expired'));
      expect(await marks()).not.toHaveProperty(FINISHED);
    });

    it.each(['merged', 'running'] as const)(
      'accepts a later %s entry only under the current lease, which raises the mark again',
      async (state) => {
        const current = await lease(FINISHED, 'driver-2', second.fence, T_LATER, T_LATER_END);
        expect((await journal.append(conduct(FINISHED, state, T_LATER), current)).outcome).toBe('appended');
        expect((await marks())[FINISHED]).toBe(current.fence);
        // Now the mark alone refuses: this journal's verifier would accept anything.
        const open = new LaneRunJournalAdapter({ stateDir: dir, verifyFence: async () => null });
        expect(await open.append(conduct(FINISHED, 'running', T_LATER), second)).toEqual({
          outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence',
        });
      },
    );
  });
});
