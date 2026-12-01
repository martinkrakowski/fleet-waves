// Package-level behaviour: the run journal verifies a fenced append against the
// run's own lease, through the repository adapter, exactly as the composition
// wires it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { LaneRunJournalAdapter } from './LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from './LaneRunRepositoryAdapter.adapter.js';
import { buildLaneRunStepKey } from '../../domain/lane-run-keys.js';
import { fenceTokenOf } from '../../domain/fence-token.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';

const RUN = 'run-01JB0000000000000000000001';
const T0 = '2026-10-27T10:00:00.000Z';
const T1 = '2026-10-27T10:01:00.000Z';
const T_END = '2026-10-27T10:02:00.000Z';

function record(): LaneRunRecord {
  return {
    version: 1, runId: RUN, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: ['attempt-example-1'],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1,
    runPolicyRevision: 'policy-example-1', schemaVersion: 1,
  };
}

function intent(entryId: string, recordedAtIso: string): LaneRunJournalEntryRecord {
  const built = buildLaneRunStepKey({
    runId: RUN, round: 0, step: 'dispatch', seatIndex: 0, attemptOrdinal: 1, head12: null, retry: null,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return {
    version: 1, entryId, kind: 'intent', key: built.key, runId: RUN, recordedAtIso, mode: null,
    expectedRevision: null, mintedId: 'a1B0000000000000000000000A', outcome: null, reasonCode: null,
    detail: null, grantId: null, state: null,
  } as unknown as LaneRunJournalEntryRecord;
}

describe('run-lease journal fence', () => {
  let dir: string;
  let repo: LaneRunRepositoryAdapter;
  let journal: LaneRunJournalAdapter;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-run-lease-journal-'));
    repo = new LaneRunRepositoryAdapter({ stateDir: dir });
    journal = new LaneRunJournalAdapter({
      stateDir: dir,
      verifyFence: (token, nowIso, runId) =>
        runId === null ? Promise.resolve('no-lease') : repo.verifyFence(runId, token, nowIso),
    });
    await repo.create(record());
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function acquire(holderId: string, observedFence: number, nowIso: string) {
    const result = await repo.acquireLease(RUN, { holderId, observedFence, leaseUntilIso: T_END, nowIso });
    if (result.outcome !== 'saved') {
      throw new Error(`lease refused: ${result.reason}`);
    }
    return fenceTokenOf(result.record.lease)!;
  }

  it('appends under the current run-lease token', async () => {
    const token = await acquire('driver-1', 0, T0);
    expect((await journal.append(intent('01JB0000000000000000000011', T0), token)).outcome).toBe('appended');
  });

  it('refuses stale run-lease token after another holder acquires a higher fence', async () => {
    const old = await acquire('driver-1', 0, T0);
    await repo.releaseLease(RUN, { holderId: 'driver-1', fence: 1, nowIso: T0 });
    await acquire('driver-2', 1, T0);
    expect(await journal.append(intent('01JB0000000000000000000011', T1), old)).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'stale-fence',
    });
  });

  it('refuses fence-ahead run-lease token', async () => {
    await acquire('driver-1', 0, T0);
    expect(await journal.append(intent('01JB0000000000000000000011', T0), { holderId: 'driver-1', fence: 2 }))
      .toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'fence-ahead' });
  });

  it('refuses expired run lease', async () => {
    const token = await acquire('driver-1', 0, T0);
    expect(await journal.append(intent('01JB0000000000000000000011', T_END), token)).toEqual({
      outcome: 'refused', reason: 'stale-fence', detail: 'lease-expired',
    });
  });

  it('refuses when the run has no lease', async () => {
    expect(await journal.append(intent('01JB0000000000000000000011', T0), { holderId: 'driver-1', fence: 1 }))
      .toEqual({ outcome: 'refused', reason: 'stale-fence', detail: 'no-lease' });
  });
});
