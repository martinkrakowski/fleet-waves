import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConductorStateReadFile } from '../../../domain/conductor-pass-timing.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import {
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  withFileLock,
} from '../file-store.js';
import { LaneRunJournalAdapter, resetRunJournalReadCache } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';
import { PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';

const STEP_MS = 10;
const RUN = 'run-01JB0000000000000000000001';
const OTHER_RUN = 'run-01JB0000000000000000000002';

/** Every clock read advances 10 ms, so one measured read costs exactly STEP_MS. */
function steppingClock(): () => number {
  let t = -STEP_MS;
  return () => {
    t += STEP_MS;
    return t;
  };
}

function attempt(): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/fleet-test-worktree',
    baseCommit: 'abc123',
    revision: 0,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };
}

function laneRun(): LaneRunRecord {
  return {
    version: 1, runId: RUN, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
    runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  };
}

function journalEntry(runId = RUN): LaneRunJournalEntryRecord {
  const built = buildLaneRunStepKey({
    runId, round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: 1, entryId: '01JB0000000000000000000011', kind: 'intent', key: built.key, runId,
    recordedAtIso: '2026-10-27T10:00:00.000Z', mode: null, expectedRevision: null,
    mintedId: 'a1B0000000000000000000000A', outcome: null, reasonCode: null, detail: null, grantId: null,
    state: null,
  } as unknown as LaneRunJournalEntryRecord;
}

describe('whole-file state read timing', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-state-read-timing-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function seed(): Promise<void> {
    await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt(attempt());
    await new LaneRunRepositoryAdapter({ stateDir: dir }).create(laneRun());
    expect((await new LaneRunJournalAdapter({ stateDir: dir }).append(journalEntry())).outcome).toBe('appended');
  }

  async function measured<T>(
    run: () => Promise<T>,
  ): Promise<{ readonly result: T; readonly reads: readonly { file: string; count: number; totalMs: number }[] | undefined }> {
    const recorder = new PassPhaseRecorder(steppingClock());
    const { result, timing } = await recorder.measure(run);
    return { result, reads: timing?.stateReads };
  }

  it('records count and totalMs for each state file token', async () => {
    await seed();
    const attempts = new AttemptRepositoryAdapter({ stateDir: dir });
    const journal = new LaneRunJournalAdapter({ stateDir: dir });
    const runs = new LaneRunRepositoryAdapter({ stateDir: dir });
    const { reads } = await measured(async () => {
      await attempts.findAttemptById('att-1');
      await attempts.listAllAttempts();
      await attempts.listAttemptsByWorkOrder('wo-1');
      await journal.listForRun(RUN);
      await runs.get(RUN);
      await runs.list();
    });
    expect(reads).toEqual([
      { file: 'attempts', count: 3, totalMs: 3 * STEP_MS },
      { file: 'run-journal', count: 1, totalMs: STEP_MS },
      { file: 'lane-runs', count: 2, totalMs: 2 * STEP_MS },
    ]);
  });

  it.each<[ConductorStateReadFile, (dir: string) => Promise<unknown>]>([
    ['attempts', (d) => new AttemptRepositoryAdapter({ stateDir: d }).listAllAttempts()],
    ['run-journal', (d) => new LaneRunJournalAdapter({ stateDir: d }).listForRun(RUN)],
    ['lane-runs', (d) => new LaneRunRepositoryAdapter({ stateDir: d }).list()],
  ])('records only the %s token for a read of that adapter', async (file, read) => {
    await seed();
    const { reads } = await measured(async () => {
      await read(dir);
    });
    expect(reads).toEqual([{ file, count: 1, totalMs: STEP_MS }]);
  });

  it('records a missing file (ENOENT) as one read and still returns the empty store', async () => {
    const { result, reads } = await measured(async () => ({
      attempts: await new AttemptRepositoryAdapter({ stateDir: dir }).listAllAttempts(),
      journal: await new LaneRunJournalAdapter({ stateDir: dir }).listForRun(RUN),
      runs: await new LaneRunRepositoryAdapter({ stateDir: dir }).list(),
      readOnlyRuns: await new LaneRunRepositoryAdapter({ stateDir: dir, readOnly: true }).list(),
    }));
    expect(result).toEqual({ attempts: [], journal: [], runs: [], readOnlyRuns: [] });
    expect(reads).toEqual([
      { file: 'attempts', count: 1, totalMs: STEP_MS },
      { file: 'run-journal', count: 1, totalMs: STEP_MS },
      { file: 'lane-runs', count: 2, totalMs: 2 * STEP_MS },
    ]);
  });

  it('records nothing when adapter reads run outside a pass', async () => {
    await seed();
    const recorder = new PassPhaseRecorder(steppingClock());
    await new AttemptRepositoryAdapter({ stateDir: dir }).listAllAttempts();
    await new LaneRunJournalAdapter({ stateDir: dir }).listForRun(RUN);
    await new LaneRunRepositoryAdapter({ stateDir: dir }).list();
    const { timing } = await recorder.measure(async () => undefined);
    expect(timing).not.toBeNull();
    expect('stateReads' in (timing ?? {})).toBe(false);
  });

  it('returns the same results inside and outside a pass', async () => {
    await seed();
    const read = async () => ({
      attempts: await new AttemptRepositoryAdapter({ stateDir: dir }).listAllAttempts(),
      journal: await new LaneRunJournalAdapter({ stateDir: dir }).listForRun(RUN),
      runs: await new LaneRunRepositoryAdapter({ stateDir: dir }).list(),
    });
    const outside = await read();
    const { result: inside } = await measured(read);
    expect(inside).toEqual(outside);
    expect(inside.attempts.map((a) => a.id)).toEqual(['att-1']);
    expect(inside.journal).toHaveLength(1);
    expect(inside.runs.map((r) => r.runId)).toEqual([RUN]);
  });

  it('a save counts its locked read as a read only, its write as one write and its lock as one wait', async () => {
    await seed();
    const recorder = new PassPhaseRecorder(steppingClock());
    const { timing } = await recorder.measure(async () => {
      await new AttemptRepositoryAdapter({ stateDir: dir }).saveAttempt({ ...attempt(), id: 'att-2' });
    });
    const once = [{ file: 'attempts', count: 1, totalMs: STEP_MS }];
    expect(timing?.stateReads).toEqual(once);
    expect(timing?.stateWrites).toEqual(once);
    expect(timing?.lockWaits).toEqual(once);
  });

  it('a run save counts one read, one write and one lock wait of the run file', async () => {
    await seed();
    const { timing } = await new PassPhaseRecorder(steppingClock()).measure(async () => {
      expect((await new LaneRunRepositoryAdapter({ stateDir: dir }).create({ ...laneRun(), runId: OTHER_RUN })).outcome).toBe('saved');
    });
    const once = [{ file: 'lane-runs', count: 1, totalMs: STEP_MS }];
    expect(timing?.stateReads).toEqual(once);
    expect(timing?.stateWrites).toEqual(once);
    expect(timing?.lockWaits).toEqual(once);
  });

  it.each([
    ['rewrites the snapshot', false],
    ['appends to the tail', true],
  ])('a journal append that %s counts one write and one lock wait of the journal', async (_label, tailAppend) => {
    await seed();
    const { timing } = await new PassPhaseRecorder(steppingClock()).measure(async () => {
      const journal = new LaneRunJournalAdapter({ stateDir: dir, tailAppend });
      expect((await journal.append({ ...journalEntry(OTHER_RUN), entryId: '01JB0000000000000000000012' })).outcome).toBe('appended');
    });
    const once = [{ file: 'run-journal', count: 1, totalMs: STEP_MS }];
    expect(timing?.stateWrites).toEqual(once);
    expect(timing?.lockWaits).toEqual(once);
    expect(await new LaneRunJournalAdapter({ stateDir: dir }).listForRun(OTHER_RUN)).toHaveLength(1);
  });

  it('a refused journal append counts its lock wait and no write', async () => {
    await seed();
    const { timing } = await new PassPhaseRecorder(steppingClock()).measure(async () => {
      expect((await new LaneRunJournalAdapter({ stateDir: dir }).append(journalEntry())).outcome).not.toBe('appended');
    });
    expect(timing?.lockWaits).toEqual([{ file: 'run-journal', count: 1, totalMs: STEP_MS }]);
    expect('stateWrites' in (timing ?? {})).toBe(false);
  });

  it('a writer that waits for a held lock records at least the wait, and one that does not wait far less', async () => {
    await seed();
    const attempts = new AttemptRepositoryAdapter({ stateDir: dir });
    const waitOf = async (id: string): Promise<number> => {
      const { timing } = await new PassPhaseRecorder().measure(() => attempts.saveAttempt({ ...attempt(), id }));
      return timing?.lockWaits?.find((entry) => entry.file === 'attempts')?.totalMs ?? -1;
    };
    const free = await waitOf('att-free');
    const HELD_MS = 400;
    let blocked: Promise<number> | undefined;
    await withFileLock(path.join(dir, 'attempts.json.lock'), async () => {
      blocked = waitOf('att-blocked');
      await new Promise((resolve) => setTimeout(resolve, HELD_MS));
    });
    // The writer started a moment after the lock was taken, so allow a small margin.
    expect(await blocked).toBeGreaterThanOrEqual(HELD_MS - 50);
    expect(free).toBeGreaterThanOrEqual(0);
    expect(free).toBeLessThan(HELD_MS - 50);
    expect((await attempts.listAllAttempts()).map((a) => a.id).sort()).toEqual(['att-1', 'att-blocked', 'att-free']);
  });

  describe('records state read timing even when the file fails with unknown-version or unreadable', () => {
    const UNKNOWN_VERSION = JSON.stringify([{ schemaVersion: 999 }]);
    const NOT_JSON = 'this is not json';

    const adapters: ReadonlyArray<
      readonly [
        ConductorStateReadFile,
        string,
        (readOnly: boolean) => Promise<unknown>,
      ]
    > = [
      ['attempts', 'attempts.json', (readOnly) => new AttemptRepositoryAdapter({ stateDir: dir, readOnly }).listAllAttempts()],
      ['run-journal', 'run-journal.json', (readOnly) => new LaneRunJournalAdapter({ stateDir: dir, readOnly }).listForRun(RUN)],
      ['lane-runs', 'lane-runs.json', (readOnly) => new LaneRunRepositoryAdapter({ stateDir: dir, readOnly }).list()],
    ];

    it.each(adapters.map((a) => [a[0], a] as const))('%s: unknown schema version', async (_file, [file, name, read]) => {
      await fs.writeFile(path.join(dir, name), UNKNOWN_VERSION);
      let caught: unknown;
      const { reads } = await measured(async () => {
        await read(false).catch((error: unknown) => {
          caught = error;
        });
      });
      expect(caught).toBeInstanceOf(StateFileUnknownVersionError);
      expect(reads).toEqual([{ file, count: 1, totalMs: STEP_MS }]);
      expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(UNKNOWN_VERSION);
    });

    it.each(adapters.map((a) => [a[0], a] as const))('%s: unreadable file, writable store', async (_file, [file, name, read]) => {
      await fs.writeFile(path.join(dir, name), NOT_JSON);
      let caught: unknown;
      const { reads } = await measured(async () => {
        await read(false).catch((error: unknown) => {
          caught = error;
        });
      });
      expect(caught).toBeInstanceOf(StateFileUnreadableError);
      expect(reads).toEqual([{ file, count: 1, totalMs: STEP_MS }]);
    });

    it.each(adapters.map((a) => [a[0], a] as const))('%s: unreadable file, read-only store', async (_file, [file, name, read]) => {
      await fs.writeFile(path.join(dir, name), NOT_JSON);
      let caught: unknown;
      const { reads } = await measured(async () => {
        await read(true).catch((error: unknown) => {
          caught = error;
        });
      });
      expect(caught).toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(reads).toEqual([{ file, count: 1, totalMs: STEP_MS }]);
      expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(NOT_JSON);
    });

    it('records a read-only lane-runs read that fails on a non-regular file', async () => {
      await fs.mkdir(path.join(dir, 'lane-runs.json'));
      let caught: unknown;
      const { reads } = await measured(async () => {
        await new LaneRunRepositoryAdapter({ stateDir: dir, readOnly: true }).list().catch((error: unknown) => {
          caught = error;
        });
      });
      expect(caught).toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(reads).toEqual([{ file: 'lane-runs', count: 1, totalMs: STEP_MS }]);
    });
  });
});

// STATUSCOST1b: no retained run-journal parse outlives a test that writes the file directly.
afterEach(() => {
  resetRunJournalReadCache();
});
