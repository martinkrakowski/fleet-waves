import { describe, expect, it } from 'vitest';

import type { DispatchAttemptRequest } from '../ports/in/DispatchAttemptPort.in-port.js';
import type { StartRunnerSessionResult } from '../ports/out/ExecutionRunnerPort.out-port.js';
import type { AgyGuardCheckRecord } from '../../domain/agy-guard-check.js';
import type { ActionJournalEntryRecord, AttemptRecord } from '../../domain/execution-records.js';
import {
  DispatchAttemptUseCase,
  type DispatchAttemptDependencies,
} from './DispatchAttemptUseCase.use-case.js';

const BASE_COMMIT = 'a'.repeat(40);
const NOW_ISO = '2026-12-19T00:00:00.000Z';
const MODEL = 'gemini-3.1-pro';
const HOST = 'lane-host';

const REQUEST: DispatchAttemptRequest = {
  attemptId: 'att-1',
  workOrderId: 'wo-1',
  worktreePath: '/lanes/att-1',
  briefPackagePath: '.lane/brief.md',
  briefDigest: 'brief-digest',
  baseCommit: BASE_COMMIT,
  stepLimit: 40,
  timeLimitSeconds: 60,
  nowIso: NOW_ISO,
};

const REFUSED: AgyGuardCheckRecord = {
  callPoint: 'before-run',
  outcome: 'failed',
  hostName: null,
  checkedAtIso: NOW_ISO,
  durationMs: 900,
  exitCode: 1,
  checks: ['process-left'],
};
const CLEAN: AgyGuardCheckRecord = { ...REFUSED, outcome: 'clean', exitCode: 0, checks: [] };
const EARLIER: AgyGuardCheckRecord = { ...REFUSED, checks: ['pins-changed'], outcome: 'changed', hostName: HOST };

const runnerRecord = { kind: 'agy', remotePort: null, host: null, agent: null, model: MODEL, variant: null } as const;

function earlierAttempt(): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/att-1',
    baseCommit: BASE_COMMIT,
    state: 'intent-recorded',
    revision: 0,
    outcome: null,
    briefDigest: 'brief-digest',
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: runnerRecord,
    agyGuardChecks: [EARLIER],
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
  };
}

async function dispatch(
  start: () => StartRunnerSessionResult,
  take?: (attemptId: string) => readonly AgyGuardCheckRecord[],
): Promise<{ readonly saved: readonly AttemptRecord[]; readonly journal: readonly ActionJournalEntryRecord[] }> {
  const saved: AttemptRecord[] = [];
  const journal: ActionJournalEntryRecord[] = [];
  let stored: AttemptRecord = earlierAttempt();
  const seat = { model: MODEL, tool: 'agy' };
  const manifest = JSON.stringify({
    modelAssignment: { model: MODEL, seatTool: 'agy' },
    seatPlan: { version: 1, 'first-pass': [{ id: 'first-1', ...seat }], fix: [{ id: 'fix-1', ...seat }], review: [] },
  });
  const runner = {
    describeRunner: () => ({ ...runnerRecord, hostName: HOST }),
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    startSession: async () => start(),
    ...(take === undefined ? {} : { takeAgyGuardChecks: take }),
  };
  const deps = {
    workOrderRepo: { findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'project-1', state: 'ready' }) },
    attemptRepo: {
      findAttemptById: async () => stored,
      saveAttempt: async (attempt: AttemptRecord) => {
        saved.push(attempt);
        stored = attempt;
      },
    },
    journal: {
      listActiveReservations: async () => [
        {
          id: 'res-1',
          attemptId: 'att-1',
          hostId: 'host-1',
          slotIndex: 0,
          held: true,
          seatTool: 'agy',
          hostName: HOST,
          worktreePath: '/lanes/att-1',
          createdAtIso: NOW_ISO,
          releasedAtIso: null,
        },
      ],
      listJournalEntriesForAttempt: async () => [],
      appendJournalEntry: async (entry: ActionJournalEntryRecord) => {
        journal.push(entry);
      },
      releaseCapacityReservation: async () => true,
    },
    workspace: {
      inspectWorktree: async () => ({
        matchesBaseCommit: true,
        checkedOutCommit: BASE_COMMIT,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
      }),
      readWorktreeFile: async (_worktreePath: string, path: string) => (path.endsWith('.json') ? manifest : 'brief'),
    },
    runner,
    agyRunner: runner,
    computeDigest: () => 'brief-digest',
  } as unknown as DispatchAttemptDependencies;
  await new DispatchAttemptUseCase(deps).dispatchAttempt(REQUEST);
  return { saved, journal };
}

describe('DispatchAttemptUseCase agy guard checks', () => {
  it.each<[string, () => StartRunnerSessionResult]>([
    ['cancelled', () => ({ outcome: 'runner-unavailable', reason: 'no' })],
    ['cancelled', () => ({ outcome: 'refused', reason: 'no' })],
    ['blocked', () => ({ outcome: 'blocked', reason: 'no' })],
    ['reconciling', () => ({ outcome: 'unknown', reason: 'no' })],
    ['reconciling', () => { throw new Error('no'); }],
    ['running', () => ({ outcome: 'started', sessionId: 'session-1' })],
  ])('a start that ends %s keeps its checks, with the host, on the attempt and its journal entry', async (state, start) => {
    const asked: string[] = [];
    const { saved, journal } = await dispatch(start, (attemptId) => {
      asked.push(attemptId);
      return [CLEAN, { ...REFUSED, callPoint: 'after-run' }];
    });
    const expected = [
      { ...CLEAN, hostName: HOST },
      { ...REFUSED, callPoint: 'after-run', hostName: HOST },
    ];
    expect(asked).toEqual(['att-1']);
    // The earlier start's checks are gone before the new start answers.
    expect(saved[0]).toMatchObject({ state: 'dispatching' });
    expect(saved[0]).not.toHaveProperty('agyGuardChecks');
    expect(saved.at(-1)).toMatchObject({ state, agyGuardChecks: expected });
    expect(journal.at(-1)?.agyGuardChecks).toEqual(expected);
  });

  it('a runner that reports none, reports nonsense or throws while reporting changes nothing', async () => {
    const control = await dispatch(() => ({ outcome: 'refused', reason: 'no' }), () => [REFUSED]);
    expect(control.saved.at(-1)?.agyGuardChecks).toEqual([{ ...REFUSED, hostName: HOST }]);
    const takes = [
      undefined,
      () => [],
      () => [{ ...REFUSED, output: '/a/path' }] as unknown as AgyGuardCheckRecord[],
      () => { throw new Error('no'); },
    ];
    for (const take of takes) {
      const { saved, journal } = await dispatch(() => ({ outcome: 'refused', reason: 'no' }), take);
      expect(saved.at(-1)?.state).toBe('cancelled');
      expect([...saved, ...journal].filter((record) => Object.hasOwn(record, 'agyGuardChecks'))).toEqual([]);
    }
  });
});
