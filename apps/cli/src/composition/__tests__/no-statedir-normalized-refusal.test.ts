// CDR1c production-path wiring: with no state directory the conductor's in-memory lane-run stores are
// the execution fix checks' stores too, so a normalized collect refusal recorded by the conductor
// excuses an `ended` sibling. With a durable state directory execution keeps its own read-only adapters.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, LaneRunJournalEntryRecord, LaneRunRecord } from '@fleet/work-execution';
import { buildLaneRunStepKey, laneRunIntentEntry, laneRunResultEntry } from '@fleet/work-execution';
import type { LaneRunResultReasonCode } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../../composition.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const WORK_ORDER_ID = 'wo-1';
const NOW = '2026-10-27T10:00:00.000Z';
const ENDED_REFUSAL =
  'Attempt attempt-2 on the same work order is ended; a fix attempt starts only after it is collected or cancelled';

const PREPARE_REQUEST = {
  fixAttemptId: 'attempt-3',
  workOrderId: WORK_ORDER_ID,
  priorAttemptId: 'attempt-1',
  numberedFixes: ['1. example fix'],
  nowIso: NOW,
};

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: { headCommit: 'b'.repeat(40), commitsSinceBase: ['b'.repeat(40)], collectedArtifactPaths: [], notes: 'present' },
    createdAtIso: '2026-10-15T08:00:00.000Z',
    updatedAtIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

function siblings(): AttemptRecord[] {
  return [
    attempt(),
    attempt({ id: 'attempt-2', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-1', state: 'ended', artifacts: null }),
  ];
}

function runRecord(): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 1,
    attemptIds: ['attempt-1', 'attempt-2'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
  } as LaneRunRecord;
}

function stepKey(round: number, step: 'dispatch' | 'collect', attemptOrdinal: number): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step,
    seatIndex: 0,
    attemptOrdinal,
    head12: null,
    retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

/** Round 0 dispatched and collected attempt-1; round 1 dispatched attempt-2 whose collect refused with `code`. */
function roundOneRefusal(code: LaneRunResultReasonCode): LaneRunJournalEntryRecord[] {
  let counter = 0;
  const id = (): string => '01JB000000000000000000' + String((counter += 1)).padStart(4, '0');
  return [
    laneRunIntentEntry(id(), RUN_ID, stepKey(0, 'dispatch', 1), 'attempt-1', NOW),
    laneRunResultEntry(id(), RUN_ID, stepKey(0, 'dispatch', 1), 'completed', 'dispatch-started', NOW),
    laneRunIntentEntry(id(), RUN_ID, stepKey(0, 'collect', 1), null, NOW),
    laneRunResultEntry(id(), RUN_ID, stepKey(0, 'collect', 1), 'completed', 'collected', NOW),
    laneRunIntentEntry(id(), RUN_ID, stepKey(1, 'dispatch', 2), 'attempt-2', NOW),
    laneRunResultEntry(id(), RUN_ID, stepKey(1, 'dispatch', 2), 'completed', 'dispatch-started', NOW),
    laneRunIntentEntry(id(), RUN_ID, stepKey(1, 'collect', 2), null, NOW),
    laneRunResultEntry(id(), RUN_ID, stepKey(1, 'collect', 2), 'refused', code, NOW),
  ];
}

async function saveAttempts(runtime: ReturnType<typeof createFleetCliRuntime>): Promise<void> {
  for (const record of siblings()) {
    await runtime.execution.attemptRepository.saveAttempt(record);
  }
}

describe('lane-run stores shared between conductor and execution without a stateDir', () => {
  it('refuses fix preparation when ended sibling has no normalized collect refusal in shared in-memory stores', async () => {
    const runtime = createFleetCliRuntime();
    await saveAttempts(runtime);

    expect(await runtime.execution.prepareFixAttempt.prepareFixAttempt(PREPARE_REQUEST)).toEqual({
      outcome: 'refused',
      reason: ENDED_REFUSAL,
    });

    expect((await runtime.conductor.laneRunRepository.create(runRecord())).outcome).toBe('saved');
    expect(await runtime.execution.prepareFixAttempt.prepareFixAttempt(PREPARE_REQUEST)).toEqual({
      outcome: 'refused',
      reason: ENDED_REFUSAL,
    });

    for (const entry of roundOneRefusal('collect-refused')) {
      expect((await runtime.conductor.laneRunJournal.append(entry)).outcome).toBe('appended');
    }
    expect(await runtime.execution.prepareFixAttempt.prepareFixAttempt(PREPARE_REQUEST)).toEqual({
      outcome: 'refused',
      reason: ENDED_REFUSAL,
    });
  });

  it('excuses ended sibling with normalized collect refusal across conductor and execution when stateDir is omitted', async () => {
    const runtime = createFleetCliRuntime();
    await saveAttempts(runtime);

    expect((await runtime.conductor.laneRunRepository.create(runRecord())).outcome).toBe('saved');
    for (const entry of roundOneRefusal('edit-only-diff-findings')) {
      expect((await runtime.conductor.laneRunJournal.append(entry)).outcome).toBe('appended');
    }

    const prepared = await runtime.execution.prepareFixAttempt.prepareFixAttempt(PREPARE_REQUEST);
    expect(prepared.outcome).toBe('prepared');
  });
});

describe('lane-run stores with a durable stateDir', () => {
  it('keeps readOnly adapters in composeExecution when a durable stateDir is set', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-cdr1c-'));
    try {
      const runtime = createFleetCliRuntime({ stateDir: tempDir });
      await saveAttempts(runtime);

      const garbage = 'not json at all';
      const storePath = path.join(tempDir, 'lane-runs.json');
      await fs.writeFile(storePath, garbage, 'utf8');
      const before = (await fs.readdir(tempDir)).sort();

      expect(await runtime.execution.prepareFixAttempt.prepareFixAttempt(PREPARE_REQUEST)).toEqual({
        outcome: 'refused',
        reason: ENDED_REFUSAL,
      });

      expect(await fs.readFile(storePath, 'utf8')).toBe(garbage);
      expect((await fs.readdir(tempDir)).sort()).toEqual(before);
      await expect(fs.stat(path.join(tempDir, 'quarantine'))).rejects.toThrow();
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
