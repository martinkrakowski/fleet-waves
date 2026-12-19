import { describe, expect, it } from 'vitest';

import {
  readActionJournalEntryRecord,
  readAttemptRecord,
  readCapacityReservationRecord,
} from '../execution-record-readers.js';
import {
  readJournalPullRequestRef,
  resolveAttemptFanOutRole,
  runnerMinutesOf,
} from '../execution-records.js';
import type { ActionJournalEntryRecord } from '../execution-records.js';
import { ActionJournalEntry } from '../entities/ActionJournalEntry.js';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const without = <T>(value: T, key: string): T => {
  const copy = { ...value } as Record<string, unknown>;
  delete copy[key];
  return copy as T;
};

const validAttempt = {
  schemaVersion: 1,
  id: 'att_123',
  workOrderId: 'wo_456',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '.lane/worktrees/abc',
  baseCommit: 'deadbeef',
  state: 'running',
  revision: 2,
  dispatchRevision: 1,
  outcome: 'partial',
  briefDigest: 'sha256:abc',
  briefPackagePath: '.lane/briefs/abc.json',
  sessionId: 'ses_1',
  completionReceipt: {
    attemptId: 'att_123',
    sessionId: 'ses_1',
    endedAtIso: '2026-11-01T00:00:00.000Z',
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  },
  artifacts: {
    headCommit: 'cafebabe',
    commitsSinceBase: ['aaa', 'bbb'],
    collectedArtifactPaths: ['dist/x.js'],
    notes: 'present',
    manifestPath: '.lane/artifacts-manifest-abcdef.json',
    manifestSha256: 'abcd'.repeat(8) + 'ef'.repeat(8) + '0123'.repeat(4),
  },
  runner: {
    kind: 'opencode',
    remotePort: 4321,
    host: 'host-alias',
    hostName: 'lane-host',
    agent: 'agent-x',
    model: 'model-y',
    variant: 'v1',
    useFreeSeats: true,
  },
  seatOverride: {
    model: 'model-z',
    agent: 'agent-z',
    variant: 'v2',
    reason: 'operator asked',
    setBy: 'ops',
    expiresAtIso: '2026-11-02T00:00:00.000Z',
  },
  usage: {
    source: 'opencode-db',
    readAtIso: '2026-11-01T00:00:00.000Z',
    sessionId: 'ses_1',
    steps: 42,
    wallSeconds: 0.25,
    runnerMinutes: 1,
    tokensInput: 100,
    tokensOutput: 200,
    tokensReasoning: 10,
    tokensCacheRead: 5,
    tokensCacheWrite: 3,
    costUsd: 0.25,
    model: 'model-y',
    agent: 'agent-x',
    reason: null,
  },
  stopReason: 'rate-limited',
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 's1', model: 'm1', tool: 'opencode', variant: 'v', agent: 'a', on: ['rate-limited'] }],
    fix: [{ id: 's2', model: 'm2', tool: 'agy' }],
    review: [{ id: 's3', model: 'm3', tool: 'opencode' }],
  },
  seatSelection: {
    role: 'first-pass',
    seatIndex: 0,
    seatId: 's1',
    model: 'm1',
    tool: 'opencode',
    variant: 'v',
    agent: 'a',
    ticket: 7,
    availableCount: 3,
  },
  reviewerSeat: 'rev-1',
  dispatchedTimeLimitSeconds: 3600,
  ownerDecisionReferences: ['decision-1', 'decision-2'],
  createdAtIso: '2026-11-01T00:00:00.000Z',
  updatedAtIso: '2026-11-01T00:01:00.000Z',
};

const validReservation = {
  schemaVersion: 1,
  id: 'res_1',
  attemptId: 'att_1',
  hostId: 'host_1',
  slotIndex: 0,
  held: true,
  seatTool: 'opencode',
  hostName: 'lane-host',
  hostKind: 'opencode',
  transport: 'ssh',
  sshAlias: 'alias',
  port: 22,
  worktreePath: '.lane/worktrees/x',
  reservedAtIso: '2026-11-01T00:00:00.000Z',
  releasedAtIso: null,
};

const validJournal = {
  schemaVersion: 1,
  id: 'jrn_1',
  attemptId: 'att_1',
  workOrderId: 'wo_1',
  action: 'dispatch',
  baseCommit: 'deadbeef',
  recordedAtIso: '2026-11-01T00:00:00.000Z',
  status: 'intent-recorded',
  sessionId: 'ses_1',
  detail: null,
  stopReason: 'none',
  observedSessionIds: ['ses_1', 'ses_2'],
  authorizedBy: 'policy:autoMerge@3',
};

function defineGetter(target: Record<string, unknown>, key: string): Record<string, unknown> {
  Object.defineProperty(target, key, {
    get() {
      throw new Error('a getter must never run during a read');
    },
    enumerable: true,
  });
  return target;
}

function throwingProxy(): object {
  return new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('boom');
      },
      getPrototypeOf() {
        throw new Error('boom');
      },
    },
  );
}

const allReaders = [
  ['attempt', readAttemptRecord, validAttempt],
  ['reservation', readCapacityReservationRecord, validReservation],
  ['journal', readActionJournalEntryRecord, validJournal],
] as const;

describe('execution-record-readers: schema version contract', () => {
  it('reads an absent schemaVersion as 1', () => {
    for (const [, read, fixture] of allReaders) {
      const result = read(without(clone(fixture), 'schemaVersion'));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.record.schemaVersion).toBe(1);
      }
    }
  });

  it('refuses a non-1 schemaVersion as unknown-schema-version', () => {
    const badVersions: unknown[] = [0, -1, 2, 99, 1.5, '1', null, undefined, true, {}];
    for (const [, read, fixture] of allReaders) {
      for (const value of badVersions) {
        const input = { ...clone(fixture), schemaVersion: value };
        expect(read(input)).toEqual({ ok: false, reason: 'unknown-schema-version' });
      }
      const withFutureField = { ...clone(fixture), schemaVersion: 99, unknownFutureField: 'x' };
      expect(read(withFutureField)).toEqual({ ok: false, reason: 'unknown-schema-version' });
    }
  });

  it('applies the migration window for currentVersion 2', () => {
    for (const [, read, fixture] of allReaders) {
      expect(read(without(clone(fixture), 'schemaVersion'), { currentVersion: 2 }).ok).toBe(true);
      expect(read({ ...clone(fixture), schemaVersion: 1 }, { currentVersion: 2 }).ok).toBe(true);
      expect(read({ ...clone(fixture), schemaVersion: 2 }, { currentVersion: 2 }).ok).toBe(true);
      expect(read({ ...clone(fixture), schemaVersion: 0 }, { currentVersion: 2 })).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
      expect(read({ ...clone(fixture), schemaVersion: 3 }, { currentVersion: 2 })).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
    }
  });

  it('applies the migration window for currentVersion 3', () => {
    for (const [, read, fixture] of allReaders) {
      expect(read(without(clone(fixture), 'schemaVersion'), { currentVersion: 3 })).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
      expect(read({ ...clone(fixture), schemaVersion: 1 }, { currentVersion: 3 })).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
      expect(read({ ...clone(fixture), schemaVersion: 2 }, { currentVersion: 3 }).ok).toBe(true);
      expect(read({ ...clone(fixture), schemaVersion: 3 }, { currentVersion: 3 }).ok).toBe(true);
      expect(read({ ...clone(fixture), schemaVersion: 4 }, { currentVersion: 3 })).toEqual({
        ok: false,
        reason: 'unknown-schema-version',
      });
    }
  });
});

describe('execution-record-readers: round-trip', () => {
  it('round-trips every declared attempt field and returns fresh nested copies', () => {
    const input = clone(validAttempt);
    const result = readAttemptRecord(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.record).toEqual(input);
    expect(result.record.seatPlan).not.toBe(input.seatPlan);
    expect(result.record.seatPlan?.['first-pass']).not.toBe(input.seatPlan['first-pass']);
    expect(result.record.seatPlan?.['first-pass']?.[0]).not.toBe(input.seatPlan['first-pass'][0]);
    expect(result.record.artifacts?.commitsSinceBase).not.toBe(input.artifacts.commitsSinceBase);
    expect(result.record.artifacts?.collectedArtifactPaths).not.toBe(input.artifacts.collectedArtifactPaths);
    expect(result.record.ownerDecisionReferences).not.toBe(input.ownerDecisionReferences);
    expect(result.record.runner).not.toBe(input.runner);
    expect(result.record.usage).not.toBe(input.usage);
    expect(result.record.seatSelection).not.toBe(input.seatSelection);
    expect(result.record.seatOverride).not.toBe(input.seatOverride);
    expect(result.record.completionReceipt).not.toBe(input.completionReceipt);
    input.artifacts.commitsSinceBase.push('mutated');
    (input.seatPlan['first-pass'] as Array<Record<string, unknown>>).push({ id: 'x', model: 'y' });
    input.runner.hostName = 'mutated-host';
    expect(result.record.artifacts?.commitsSinceBase).not.toContain('mutated');
    expect(result.record.seatPlan?.['first-pass']).toHaveLength(1);
    expect(result.record.runner?.hostName).toBe('lane-host');
  });

  it('round-trips every declared reservation field', () => {
    const input = clone(validReservation);
    const result = readCapacityReservationRecord(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record).toEqual(input);
    }
  });

  it('round-trips every declared action-journal field', () => {
    const input = clone(validJournal);
    const result = readActionJournalEntryRecord(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.record).toEqual(input);
    expect(result.record.observedSessionIds).not.toBe(input.observedSessionIds);
  });
});

describe('execution-record-readers: attempt tightening (D6)', () => {
  it('reads revision absent as 0, keeps a non-negative safe integer, and refuses anything else', () => {
    const absent = readAttemptRecord(without(clone(validAttempt), 'revision'));
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      expect(absent.record.revision).toBe(0);
    }
    const kept = readAttemptRecord(clone(validAttempt));
    expect(kept.ok).toBe(true);
    if (kept.ok) {
      expect(kept.record.revision).toBe(2);
    }
    expect(readAttemptRecord({ ...clone(validAttempt), revision: 1.5 })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readAttemptRecord({ ...clone(validAttempt), revision: -1 })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('normalizes runner kind, remotePort and hostName', () => {
    const noKind = readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, kind: undefined } });
    expect(noKind.ok).toBe(true);
    if (noKind.ok) {
      expect(noKind.record.runner?.kind).toBe('opencode');
    }
    const agy = readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, kind: 'agy' } });
    expect(agy.ok).toBe(true);
    if (agy.ok) {
      expect(agy.record.runner?.kind).toBe('agy');
    }
    expect(readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, kind: 'nope' } })).toEqual({
      ok: false,
      reason: 'malformed',
    });

    const noPort = readAttemptRecord({
      ...clone(validAttempt),
      runner: { ...validAttempt.runner, remotePort: undefined },
    });
    expect(noPort.ok).toBe(true);
    if (noPort.ok) {
      expect(noPort.record.runner?.remotePort).toBeNull();
    }
    const portOne = readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, remotePort: 1 } });
    expect(portOne.ok).toBe(true);
    if (portOne.ok) {
      expect(portOne.record.runner?.remotePort).toBe(1);
    }
    expect(readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, remotePort: 1.5 } })).toEqual(
      { ok: false, reason: 'malformed' },
    );

    for (const hostName of [undefined, '', '   ']) {
      const read = readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, hostName } });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.runner?.hostName).toBeNull();
      }
    }
    const keptHost = readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, hostName: 'lane-host' } });
    expect(keptHost.ok).toBe(true);
    if (keptHost.ok) {
      expect(keptHost.record.runner?.hostName).toBe('lane-host');
    }
    expect(readAttemptRecord({ ...clone(validAttempt), runner: { ...validAttempt.runner, hostName: 1 } })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('refuses an invalid state', () => {
    expect(readAttemptRecord({ ...clone(validAttempt), state: 'not-a-state' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('keeps valid terminal fields and drops legacy or invalid ones (CB34)', () => {
    const input = clone(validAttempt) as unknown as Record<string, unknown>;
    input.usage = {
      ...(input.usage as Record<string, unknown>),
      terminalError: 'LEGACY FREE TEXT sk-or-v1-secret',
      terminalErrorClass: 'rate-limit',
      finishReason: 'not-a-reason',
      terminalStatusCode: 429,
    };
    const result = readAttemptRecord(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const usage = result.record.usage as unknown as Record<string, unknown>;
    expect(usage.terminalErrorClass).toBe('rate-limit');
    expect(usage.terminalStatusCode).toBe(429);
    expect(usage.finishReason).toBeUndefined();
    expect(JSON.stringify(result.record)).not.toContain('LEGACY');
    expect(Object.hasOwn(usage, 'terminalError')).toBe(false);
  });

  it('keeps float usage values', () => {
    const result = readAttemptRecord(clone(validAttempt));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.usage?.costUsd).toBe(0.25);
      expect(result.record.usage?.wallSeconds).toBe(0.25);
    }
  });

  it('omits optional attempt fields when their value is undefined', () => {
    const inputWithUndefined = {
      ...clone(validAttempt),
      dispatchRevision: undefined,
      dispatchedTimeLimitSeconds: undefined,
      seatOverride: undefined,
      usage: undefined,
      seatSelection: undefined,
      seatPlan: undefined,
      stopReason: undefined,
      reviewerSeat: undefined,
      ownerDecisionReferences: undefined,
      handoff: undefined,
    };
    const result = readAttemptRecord(inputWithUndefined);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(Object.hasOwn(result.record, 'dispatchRevision')).toBe(false);
    expect(Object.hasOwn(result.record, 'dispatchedTimeLimitSeconds')).toBe(false);
    expect(Object.hasOwn(result.record, 'seatOverride')).toBe(false);
    expect(Object.hasOwn(result.record, 'usage')).toBe(false);
    expect(Object.hasOwn(result.record, 'seatSelection')).toBe(false);
    expect(Object.hasOwn(result.record, 'seatPlan')).toBe(false);
    expect(Object.hasOwn(result.record, 'stopReason')).toBe(false);
    expect(Object.hasOwn(result.record, 'reviewerSeat')).toBe(false);
    expect(Object.hasOwn(result.record, 'ownerDecisionReferences')).toBe(false);
    expect(Object.hasOwn(result.record, 'handoff')).toBe(false);
  });

  it('readAttemptRecord keeps a valid handoff and refuses an invalid one', () => {
    const validHandoff = {
      laneHost: {
        kind: 'opencode',
        remotePort: 65535,
        host: null,
        hostName: 'solstice',
        agent: null,
        model: null,
        variant: null,
      },
      laneWorktreePath: '/srv/wt/run-1',
      bareClonePath: '/srv/relay.git',
      expectedParentHead: 'ab'.repeat(20),
      preGuardVerifiedAtIso: null,
      postGuardVerifiedAtIso: null,
      fetchedHeadCommit: null,
    };
    // A valid handoff round-trips as a different reference, and mutating the
    // input does not change the stored one.
    const withHandoff = readAttemptRecord({ ...clone(validAttempt), handoff: validHandoff });
    expect(withHandoff).toMatchObject({ ok: true });
    if (withHandoff.ok) {
      expect(withHandoff.record.handoff).toEqual(validHandoff);
      expect(withHandoff.record.handoff).not.toBe(validHandoff);
      expect(withHandoff.record.handoff?.laneHost).not.toBe(validHandoff.laneHost);
      validHandoff.laneHost.hostName = 'mutated';
      expect(withHandoff.record.handoff?.laneHost.hostName).toBe('solstice');
    }
    // An explicit `handoff: null` stores null.
    const withNull = readAttemptRecord({ ...clone(validAttempt), handoff: null });
    expect(withNull.ok).toBe(true);
    if (withNull.ok) {
      expect(withNull.record.handoff).toBeNull();
    }
    // A present bad value is a refusal, never omitted or null.
    expect(readAttemptRecord({ ...clone(validAttempt), handoff: { barePath: 1 } })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const throwingGetter: Record<string, unknown> = { ...clone(validAttempt) };
    Object.defineProperty(throwingGetter, 'handoff', {
      enumerable: true,
      get(): never {
        throw new Error('hostile getter');
      },
    });
    expect(readAttemptRecord(throwingGetter)).toEqual({ ok: false, reason: 'malformed' });
    // The schema-version check stays first.
    expect(readAttemptRecord({ ...clone(validAttempt), handoff: validHandoff, schemaVersion: 2 })).toEqual({
      ok: false,
      reason: 'unknown-schema-version',
    });
  });

  it('refuses a missing key on usage sessionId, model, agent, and reason', () => {
    const fields = ['sessionId', 'model', 'agent', 'reason'] as const;
    for (const field of fields) {
      const missingAttempt = clone(validAttempt);
      const usageCopy = { ...missingAttempt.usage };
      delete (usageCopy as Record<string, unknown>)[field];
      missingAttempt.usage = usageCopy as typeof validAttempt.usage;
      expect(readAttemptRecord(missingAttempt)).toEqual({
        ok: false,
        reason: 'malformed',
      });

      const nullAttempt = clone(validAttempt);
      nullAttempt.usage = {
        ...nullAttempt.usage,
        [field]: null,
      };
      const nullResult = readAttemptRecord(nullAttempt);
      expect(nullResult.ok).toBe(true);
      if (nullResult.ok) {
        expect(nullResult.record.usage?.[field]).toBeNull();
      }
    }
  });

  it('refuses a missing key on seatSelection tool, variant, and agent', () => {
    const fields = ['tool', 'variant', 'agent'] as const;
    for (const field of fields) {
      const missingAttempt = clone(validAttempt);
      const seatSelectionCopy = { ...missingAttempt.seatSelection };
      delete (seatSelectionCopy as Record<string, unknown>)[field];
      missingAttempt.seatSelection = seatSelectionCopy as typeof validAttempt.seatSelection;
      expect(readAttemptRecord(missingAttempt)).toEqual({
        ok: false,
        reason: 'malformed',
      });

      const nullAttempt = clone(validAttempt);
      nullAttempt.seatSelection = {
        ...nullAttempt.seatSelection,
        [field]: null,
      };
      const nullResult = readAttemptRecord(nullAttempt);
      expect(nullResult.ok).toBe(true);
      if (nullResult.ok) {
        expect(nullResult.record.seatSelection?.[field]).toBeNull();
      }
    }
  });

  it('reads an old usage record without runnerMinutes, keeping the key absent', () => {
    const oldAttempt = clone(validAttempt);
    const usageCopy = { ...oldAttempt.usage };
    delete (usageCopy as Record<string, unknown>).runnerMinutes;
    oldAttempt.usage = usageCopy as typeof validAttempt.usage;
    const result = readAttemptRecord(oldAttempt);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.hasOwn(result.record.usage!, 'runnerMinutes')).toBe(false);
    }
  });

  it('keeps an explicit null runnerMinutes as null', () => {
    const nullAttempt = clone(validAttempt);
    nullAttempt.usage = { ...nullAttempt.usage, runnerMinutes: null } as unknown as typeof validAttempt.usage;
    const result = readAttemptRecord(nullAttempt);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.usage?.runnerMinutes).toBeNull();
    }
  });

  it('refuses a malformed runnerMinutes', () => {
    for (const value of ['2', 1.5, -1, NaN, Infinity, true, {}, Number.MAX_SAFE_INTEGER + 1]) {
      const malformedAttempt = clone(validAttempt);
      malformedAttempt.usage = { ...malformedAttempt.usage, runnerMinutes: value } as unknown as typeof validAttempt.usage;
      expect(readAttemptRecord(malformedAttempt)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('round-trips an integer runnerMinutes value', () => {
    for (const value of [0, 1, 6, Number.MAX_SAFE_INTEGER]) {
      const attempt = clone(validAttempt);
      attempt.usage = { ...attempt.usage, runnerMinutes: value } as typeof validAttempt.usage;
      const result = readAttemptRecord(attempt);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.record.usage?.runnerMinutes).toBe(value);
      }
    }
  });
});

describe('execution-record-readers: runnerMinutesOf boundaries', () => {
  it('rounds wall seconds up to whole minutes at the boundaries', () => {
    expect(runnerMinutesOf(0)).toBe(0);
    expect(runnerMinutesOf(1)).toBe(1);
    expect(runnerMinutesOf(60)).toBe(1);
    expect(runnerMinutesOf(61)).toBe(2);
  });

  it('normalises negative zero to a positive zero', () => {
    expect(Object.is(runnerMinutesOf(-0), 0)).toBe(true);
  });

  it('refuses negative, non-finite, non-number and null wall seconds as null', () => {
    for (const value of [-1, -120, -5, NaN, Infinity, -Infinity, null]) {
      expect(runnerMinutesOf(value as number | null)).toBeNull();
    }
    expect(runnerMinutesOf('60' as unknown as number)).toBeNull();
  });

  it('refuses a wall-seconds value whose minute count is not a safe integer', () => {
    expect(runnerMinutesOf(Number.MAX_VALUE)).toBeNull();
  });
});

describe('execution-record-readers: hostile runnerMinutes', () => {
  it('refuses a throwing runnerMinutes getter without running it', () => {
    let getterCalls = 0;
    const attempt = clone(validAttempt);
    const usage = { ...attempt.usage } as Record<string, unknown>;
    Object.defineProperty(usage, 'runnerMinutes', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('runnerMinutes getter must never run');
      },
    });
    attempt.usage = usage as typeof validAttempt.usage;
    expect(readAttemptRecord(attempt)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);
  });
});

describe('execution-record-readers: reservation null normalizations', () => {
  it('normalizes absent or unknown host fields to null', () => {
    for (const seatTool of [undefined, 'nope', 1]) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), seatTool });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.seatTool).toBeNull();
      }
    }
    for (const hostKind of [undefined, 'nope']) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), hostKind });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.hostKind).toBeNull();
      }
    }
    for (const transport of [undefined, 'https']) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), transport });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.transport).toBeNull();
      }
    }
    const withoutHostName = without(clone(validReservation), 'hostName');
    for (const input of [withoutHostName, { ...clone(validReservation), hostName: '' }, { ...clone(validReservation), hostName: '   ' }]) {
      const read = readCapacityReservationRecord(input);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.hostName).toBeNull();
      }
    }
    for (const sshAlias of [undefined, '']) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), sshAlias });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.sshAlias).toBeNull();
      }
    }
    for (const worktreePath of [undefined, '']) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), worktreePath });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.worktreePath).toBeNull();
      }
    }
  });

  it('normalizes port with null for anything that is not a positive safe integer', () => {
    const kept = readCapacityReservationRecord(clone(validReservation));
    expect(kept.ok).toBe(true);
    if (kept.ok) {
      expect(kept.record.port).toBe(22);
    }
    for (const port of [1.5, Number.MAX_SAFE_INTEGER + 1, 0, -1, '22']) {
      const read = readCapacityReservationRecord({ ...clone(validReservation), port });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.port).toBeNull();
      }
    }
  });

  it('refuses a held reservation with a non-null releasedAtIso and normalizes an omitted one', () => {
    expect(readCapacityReservationRecord({ ...clone(validReservation), releasedAtIso: '2026-11-02T00:00:00.000Z' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const read = readCapacityReservationRecord(without(clone(validReservation), 'releasedAtIso'));
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record.releasedAtIso).toBeNull();
    }
  });
});

describe('execution-record-readers: action journal', () => {
  it('refuses an invalid action and an invalid status', () => {
    expect(readActionJournalEntryRecord({ ...clone(validJournal), action: 'explode' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readActionJournalEntryRecord({ ...clone(validJournal), status: 'exploded' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('round-trips a declared stopReason through parseStopReason and refuses a non-string one', () => {
    const read = readActionJournalEntryRecord(clone(validJournal));
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record.stopReason).toBe('none');
    }
    expect(readActionJournalEntryRecord({ ...clone(validJournal), stopReason: 5 })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const unknown = readActionJournalEntryRecord({ ...clone(validJournal), stopReason: 'not-declared' });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      expect(unknown.record.stopReason).toBe('unknown');
    }
  });

  it('copies observedSessionIds fresh and keeps absent optional keys omitted', () => {
    const input = clone(validJournal);
    const minimal = without(without(input, 'stopReason'), 'observedSessionIds');
    const read = readActionJournalEntryRecord(minimal);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Object.hasOwn(read.record, 'stopReason')).toBe(false);
      expect(Object.hasOwn(read.record, 'observedSessionIds')).toBe(false);
    }
    const withSessions = readActionJournalEntryRecord(input);
    expect(withSessions.ok).toBe(true);
    if (withSessions.ok) {
      expect(withSessions.record.observedSessionIds).not.toBe(input.observedSessionIds);
      expect(withSessions.record.observedSessionIds).toEqual(input.observedSessionIds);
    }
  });

  it('omits optional action-journal fields when their value is undefined', () => {
    const inputWithUndefined = {
      ...clone(validJournal),
      stopReason: undefined,
      observedSessionIds: undefined,
      authorizedBy: undefined,
    };
    const result = readActionJournalEntryRecord(inputWithUndefined);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(Object.hasOwn(result.record, 'stopReason')).toBe(false);
    expect(Object.hasOwn(result.record, 'observedSessionIds')).toBe(false);
    expect(Object.hasOwn(result.record, 'authorizedBy')).toBe(false);
  });
});

describe('execution-record-readers: hostile input', () => {
  it('returns malformed for non-record inputs and never throws', () => {
    for (const input of [null, [], 'x', 42, new Date()]) {
      for (const [, read] of allReaders) {
        expect(read(input)).toEqual({ ok: false, reason: 'malformed' });
      }
    }
  });

  it('refuses an accessor schemaVersion without running it', () => {
    for (const [, read, fixture] of allReaders) {
      const input = defineGetter(clone(fixture) as Record<string, unknown>, 'schemaVersion');
      expect(read(input)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a non-enumerable schemaVersion', () => {
    for (const [, read, fixture] of allReaders) {
      const input = clone(fixture) as Record<string, unknown>;
      Object.defineProperty(input, 'schemaVersion', { value: 1, enumerable: false });
      expect(read(input)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a throwing body-field getter without running it', () => {
    const input = defineGetter(clone(validAttempt) as Record<string, unknown>, 'id');
    expect(readAttemptRecord(input)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses throwing getters on nested seatPlan and seat fields without running them', () => {
    let getterCalls = 0;

    const planGetter = clone(validAttempt);
    Object.defineProperty(planGetter.seatPlan, 'version', {
      get() {
        getterCalls += 1;
        throw new Error('seatPlan getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(planGetter)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const seatGetter = clone(validAttempt);
    Object.defineProperty(seatGetter.seatPlan['first-pass'][0], 'model', {
      get() {
        getterCalls += 1;
        throw new Error('seat getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(seatGetter)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const indexGetter = clone(validAttempt);
    Object.defineProperty(indexGetter.seatPlan['first-pass'], 0, {
      get() {
        getterCalls += 1;
        throw new Error('array-index getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(indexGetter)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const seatProto = {
      get model() {
        getterCalls += 1;
        throw new Error('prototype getter must never run');
      },
    };
    const nonPlainSeat = Object.create(seatProto);
    nonPlainSeat.id = 's1';
    nonPlainSeat.tool = 'opencode';
    const nonPlainAttempt = clone(validAttempt);
    nonPlainAttempt.seatPlan['first-pass'] = [nonPlainSeat];
    expect(readAttemptRecord(nonPlainAttempt)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);
  });

  it('refuses throwing proxy traps without throwing', () => {
    for (const [, read] of allReaders) {
      expect(read(throwingProxy())).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a runtime-assembled secret-shaped id and never echoes it', () => {
    const secretId = `gh${'p_'}${'A'.repeat(30)}`;
    const readersWithFixtures = [
      [readAttemptRecord, validAttempt],
      [readCapacityReservationRecord, validReservation],
      [readActionJournalEntryRecord, validJournal],
    ] as const;
    for (const [read, fixture] of readersWithFixtures) {
      const result = read({ ...clone(fixture), id: secretId });
      expect(result).toEqual({ ok: false, reason: 'malformed' });
      expect(JSON.stringify(result)).not.toContain(secretId);
    }
  });

  it('refuses an array with an extra getter without running the getter', () => {
    let getterCalls = 0;
    const journal = clone(validJournal);
    Object.defineProperty(journal.observedSessionIds, 'extra', {
      get() {
        getterCalls += 1;
        throw new Error('observedSessionIds extra getter must never run');
      },
      enumerable: true,
    });
    expect(readActionJournalEntryRecord(journal)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const attempt = clone(validAttempt);
    Object.defineProperty(attempt.artifacts.commitsSinceBase, 'extra', {
      get() {
        getterCalls += 1;
        throw new Error('commitsSinceBase extra getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(attempt)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const attemptDecisions = clone(validAttempt);
    Object.defineProperty(attemptDecisions.ownerDecisionReferences, 'extra', {
      get() {
        getterCalls += 1;
        throw new Error('ownerDecisionReferences extra getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(attemptDecisions)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    const attemptPlan = clone(validAttempt);
    Object.defineProperty(attemptPlan.seatPlan['first-pass'], 'extra', {
      get() {
        getterCalls += 1;
        throw new Error('seatPlan extra getter must never run');
      },
      enumerable: true,
    });
    expect(readAttemptRecord(attemptPlan)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);
  });

  it('refuses an array with a symbol key', () => {
    const journal = clone(validJournal);
    (journal.observedSessionIds as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'ses_extra';
    expect(readActionJournalEntryRecord(journal)).toEqual({ ok: false, reason: 'malformed' });

    const attempt = clone(validAttempt);
    (attempt.artifacts.commitsSinceBase as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'extra_commit';
    expect(readAttemptRecord(attempt)).toEqual({ ok: false, reason: 'malformed' });

    const attemptDecisions = clone(validAttempt);
    (attemptDecisions.ownerDecisionReferences as unknown as Record<symbol, unknown>)[Symbol('extra')] = 'extra_ref';
    expect(readAttemptRecord(attemptDecisions)).toEqual({ ok: false, reason: 'malformed' });

    const attemptPlan = clone(validAttempt);
    (attemptPlan.seatPlan['first-pass'] as unknown as Record<symbol, unknown>)[Symbol('extra')] = { id: 's99' };
    expect(readAttemptRecord(attemptPlan)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an array with a non-enumerable property', () => {
    const journal = clone(validJournal);
    Object.defineProperty(journal.observedSessionIds, 'extra', {
      value: 'ses_hidden',
      enumerable: false,
    });
    expect(readActionJournalEntryRecord(journal)).toEqual({ ok: false, reason: 'malformed' });

    const journalNonEnumIndex = clone(validJournal);
    Object.defineProperty(journalNonEnumIndex.observedSessionIds, 0, {
      value: 'ses_1',
      enumerable: false,
    });
    expect(readActionJournalEntryRecord(journalNonEnumIndex)).toEqual({ ok: false, reason: 'malformed' });

    const attempt = clone(validAttempt);
    Object.defineProperty(attempt.artifacts.commitsSinceBase, 'extra', {
      value: 'hidden',
      enumerable: false,
    });
    expect(readAttemptRecord(attempt)).toEqual({ ok: false, reason: 'malformed' });

    const attemptNonEnumIndex = clone(validAttempt);
    Object.defineProperty(attemptNonEnumIndex.artifacts.commitsSinceBase, 0, {
      value: 'aaa',
      enumerable: false,
    });
    expect(readAttemptRecord(attemptNonEnumIndex)).toEqual({ ok: false, reason: 'malformed' });

    const attemptPlan = clone(validAttempt);
    Object.defineProperty(attemptPlan.seatPlan['first-pass'], 'extra', {
      value: 'hidden',
      enumerable: false,
    });
    expect(readAttemptRecord(attemptPlan)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('still reads a plain JSON array', () => {
    const jsonJournal = JSON.parse(JSON.stringify(validJournal));
    const journalRead = readActionJournalEntryRecord(jsonJournal);
    expect(journalRead.ok).toBe(true);

    const jsonAttempt = JSON.parse(JSON.stringify(validAttempt));
    const attemptRead = readAttemptRecord(jsonAttempt);
    expect(attemptRead.ok).toBe(true);
  });

  it('reads revision as 0 when absent even if Object.prototype has revision 7', () => {
    let result: ReturnType<typeof readAttemptRecord> | undefined;
    Object.defineProperty(Object.prototype, 'revision', {
      value: 7,
      configurable: true,
      writable: true,
    });
    try {
      result = readAttemptRecord(without(clone(validAttempt), 'revision'));
    } finally {
      delete (Object.prototype as { revision?: unknown }).revision;
    }
    expect(result?.ok).toBe(true);
    if (result?.ok) {
      expect(result.record.revision).toBe(0);
    }
  });

  it('does not treat an inherited negative revision on Object.prototype as malformed', () => {
    let result: ReturnType<typeof readAttemptRecord> | undefined;
    Object.defineProperty(Object.prototype, 'revision', {
      value: -1,
      configurable: true,
      writable: true,
    });
    try {
      result = readAttemptRecord(without(clone(validAttempt), 'revision'));
    } finally {
      delete (Object.prototype as { revision?: unknown }).revision;
    }
    expect(result?.ok).toBe(true);
    if (result?.ok) {
      expect(result.record.revision).toBe(0);
    }
  });

  it('does not allow SeatPlan.create to see inherited id or model from Object.prototype', () => {
    let resultWithoutId: ReturnType<typeof readAttemptRecord> | undefined;
    let resultWithoutModel: ReturnType<typeof readAttemptRecord> | undefined;
    Object.defineProperty(Object.prototype, 'id', {
      value: 'hostile-id',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'model', {
      value: 'hostile-model',
      configurable: true,
      writable: true,
    });
    try {
      const attemptMissingSeatId = clone(validAttempt);
      const seatWithoutId = { ...attemptMissingSeatId.seatPlan['first-pass'][0] } as Record<string, unknown>;
      delete seatWithoutId.id;
      attemptMissingSeatId.seatPlan = {
        ...attemptMissingSeatId.seatPlan,
        'first-pass': [seatWithoutId],
      } as typeof validAttempt.seatPlan;
      resultWithoutId = readAttemptRecord(attemptMissingSeatId);

      const attemptMissingSeatModel = clone(validAttempt);
      const seatWithoutModel = { ...attemptMissingSeatModel.seatPlan['first-pass'][0] } as Record<string, unknown>;
      delete seatWithoutModel.model;
      attemptMissingSeatModel.seatPlan = {
        ...attemptMissingSeatModel.seatPlan,
        'first-pass': [seatWithoutModel],
      } as typeof validAttempt.seatPlan;
      resultWithoutModel = readAttemptRecord(attemptMissingSeatModel);
    } finally {
      delete (Object.prototype as { id?: unknown }).id;
      delete (Object.prototype as { model?: unknown }).model;
    }
    expect(resultWithoutId).toEqual({ ok: false, reason: 'malformed' });
    expect(resultWithoutModel).toEqual({ ok: false, reason: 'malformed' });
  });

  it('does not treat inherited optional fields on Object.prototype as present', () => {
    let result: ReturnType<typeof readAttemptRecord> | undefined;
    Object.defineProperty(Object.prototype, 'seatPlan', {
      value: validAttempt.seatPlan,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'usage', {
      value: validAttempt.usage,
      configurable: true,
      writable: true,
    });
    try {
      const input = without(without(clone(validAttempt), 'seatPlan'), 'usage');
      result = readAttemptRecord(input);
    } finally {
      delete (Object.prototype as { seatPlan?: unknown }).seatPlan;
      delete (Object.prototype as { usage?: unknown }).usage;
    }
    expect(result?.ok).toBe(true);
    if (result?.ok) {
      expect(Object.hasOwn(result.record, 'seatPlan')).toBe(false);
      expect(Object.hasOwn(result.record, 'usage')).toBe(false);
    }
  });
});

describe('execution-record-readers: typed journal pullRequest (WB5b)', () => {
  const forgeJournal = { ...clone(validJournal), action: 'forge' };

  it('accepts a valid pullRequest on a forge entry and copies it into a fresh frozen object', () => {
    const input = { ...clone(forgeJournal), pullRequest: { repository: 'acme/app', number: 42 } };
    const read = readActionJournalEntryRecord(input);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.record.pullRequest).toEqual({ repository: 'acme/app', number: 42 });
    expect(read.record.pullRequest).not.toBe(input.pullRequest);
    expect(Object.isFrozen(read.record.pullRequest)).toBe(true);
  });

  it('refuses a pullRequest on a non-forge action and a forge entry without one stays fine', () => {
    const dispatchWithRef = { ...clone(validJournal), pullRequest: { repository: 'acme/app', number: 42 } };
    expect(readActionJournalEntryRecord(dispatchWithRef)).toEqual({ ok: false, reason: 'malformed' });
    const plainForge = clone(forgeJournal);
    const read = readActionJournalEntryRecord(plainForge);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Object.hasOwn(read.record, 'pullRequest')).toBe(false);
    }
    const undefinedRef = { ...clone(forgeJournal), pullRequest: undefined };
    const undefinedRead = readActionJournalEntryRecord(undefinedRef);
    expect(undefinedRead.ok).toBe(true);
    if (undefinedRead.ok) {
      expect(Object.hasOwn(undefinedRead.record, 'pullRequest')).toBe(false);
    }
  });

  it('refuses malformed repositories and numbers without throwing', () => {
    for (const pullRequest of [
      { repository: 'acme/app', number: 0 },
      { repository: 'acme/app', number: 1_000_000_000 },
      { repository: 'acme/app', number: 1.5 },
      { repository: '', number: 42 },
      { repository: 'acme/app' },
      { repository: 'acme/app', number: 42, extra: true },
      null,
      'acme/app#42',
      42,
    ]) {
      expect(readActionJournalEntryRecord({ ...clone(forgeJournal), pullRequest })).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    const secret = `gh${'p_'}${'A'.repeat(30)}`;
    expect(
      readActionJournalEntryRecord({ ...clone(forgeJournal), pullRequest: { repository: secret, number: 42 } }),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses sparse arrays and throwing getters on the pullRequest field without running them', () => {
    const sparse = new Array(2) as unknown as Record<string, unknown>;
    sparse.repository = 'acme/app';
    sparse.number = 42;
    expect(readActionJournalEntryRecord({ ...clone(forgeJournal), pullRequest: sparse })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    let getterCalls = 0;
    const hostile = {
      repository: 'acme/app',
      get number() {
        getterCalls += 1;
        return 42;
      },
    };
    expect(readActionJournalEntryRecord({ ...clone(forgeJournal), pullRequest: hostile })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(getterCalls).toBe(0);
  });

  it('ActionJournalEntry.fromRecord accepts a valid forge reference and refuses the rest', () => {
    const record = readActionJournalEntryRecord({
      ...clone(forgeJournal),
      pullRequest: { repository: 'acme/app', number: 42 },
    });
    expect(record.ok).toBe(true);
    if (record.ok) {
      expect(() => ActionJournalEntry.fromRecord(record.record)).not.toThrow();
    }
    const nonForge = readActionJournalEntryRecord({
      ...clone(validJournal),
      pullRequest: { repository: 'acme/app', number: 42 },
    } as never);
    expect(nonForge.ok).toBe(false);
    expect(() =>
      ActionJournalEntry.fromRecord({
        ...clone(validJournal),
        pullRequest: { repository: 'acme/app', number: 42 },
      } as never),
    ).toThrow(/pullRequest/);
  });
});

describe('execution-record-readers: release-held journal entries', () => {
  const held = { ...clone(validJournal), action: 'release-held', attemptId: 'hold:hwo-1' };
  const refused = { ok: false, reason: 'malformed' };
  const asRecord = (overrides: Record<string, unknown>): ActionJournalEntryRecord =>
    ({ ...clone(held), ...overrides }) as unknown as ActionJournalEntryRecord;
  // Each refusal test starts here, so a refusal is never explained by the action alone.
  const expectBaseAccepted = (): void => {
    expect(readActionJournalEntryRecord(clone(held)).ok).toBe(true);
  };

  it('readActionJournalEntryRecord accepts release-held with a synthetic attemptId', () => {
    const read = readActionJournalEntryRecord(clone(held));
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record.action).toBe('release-held');
      expect(read.record.attemptId).toBe('hold:hwo-1');
    }
  });

  it('ActionJournalEntry.fromRecord accepts release-held with a synthetic attemptId', () => {
    const entry = ActionJournalEntry.fromRecord(asRecord({}));
    expect(entry.getAttemptId()).toBe('hold:hwo-1');
    expect(entry.toRecord().action).toBe('release-held');
  });

  it('refuses null, undefined, and non-object inputs on release-held journal entries', () => {
    expectBaseAccepted();
    for (const input of [null, undefined, 'release-held', 7, true, [clone(held)]]) {
      expect(readActionJournalEntryRecord(input)).toEqual(refused);
    }
  });

  it('refuses wrong primitive types and null attemptId on release-held journal entries', () => {
    expectBaseAccepted();
    for (const attemptId of [null, '', '   ', 7]) {
      expect(readActionJournalEntryRecord({ ...clone(held), attemptId })).toEqual(refused);
      expect(() => ActionJournalEntry.fromRecord(asRecord({ attemptId }))).toThrow(
        'ActionJournalEntry requires a non-empty attemptId',
      );
    }
    expect(readActionJournalEntryRecord({ ...clone(held), schemaVersion: '1' })).toEqual({
      ok: false,
      reason: 'unknown-schema-version',
    });
  });

  it('refuses unknown journal action values', () => {
    expectBaseAccepted();
    for (const action of ['release', 'release-held ', 'RELEASE-HELD', 7, null]) {
      expect(readActionJournalEntryRecord({ ...clone(held), action })).toEqual(refused);
      expect(() => ActionJournalEntry.fromRecord(asRecord({ action }))).toThrow('ActionJournalEntry has an invalid action');
    }
  });

  it('refuses uncertain status and pullRequest on release-held journal entries', () => {
    expectBaseAccepted();
    expect(readActionJournalEntryRecord({ ...clone(held), status: 'uncertain' })).toEqual(refused);
    expect(() => ActionJournalEntry.fromRecord(asRecord({ status: 'uncertain' }))).toThrow(
      'ActionJournalEntry accepts uncertain only for dispatch and forge',
    );
    const pullRequest = { repository: 'acme/app', number: 42 };
    expect(readJournalPullRequestRef('release-held', pullRequest)).toEqual({ kind: 'invalid' });
    expect(readActionJournalEntryRecord({ ...clone(held), pullRequest })).toEqual(refused);
    expect(() => ActionJournalEntry.fromRecord(asRecord({ pullRequest }))).toThrow(
      'ActionJournalEntry has an invalid pullRequest reference',
    );
  });

  it('refuses non-array and sparse-array observedSessionIds on release-held journal entries', () => {
    expect(readActionJournalEntryRecord({ ...clone(held), observedSessionIds: ['ses_1'] }).ok).toBe(true);
    const sparse = new Array<string>(2);
    sparse[1] = 'ses_1';
    for (const observedSessionIds of ['ses_1', 7, {}, null, sparse]) {
      expect(readActionJournalEntryRecord({ ...clone(held), observedSessionIds })).toEqual(refused);
    }
  });

  it('refuses array-like observedSessionIds with enormous length', () => {
    expectBaseAccepted();
    const observedSessionIds = { 0: 'ses_1', length: Number.MAX_SAFE_INTEGER };
    expect(readActionJournalEntryRecord({ ...clone(held), observedSessionIds })).toEqual(refused);
  });

  it('refuses throwing getters on release-held journal entries without invoking them', () => {
    expectBaseAccepted();
    let getterCalls = 0;
    for (const key of ['schemaVersion', 'attemptId', 'action']) {
      const input = Object.defineProperty(clone(held) as Record<string, unknown>, key, {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          throw new Error('getter ran');
        },
      });
      expect(readActionJournalEntryRecord(input)).toEqual(refused);
    }
    expect(getterCalls).toBe(0);
  });

  it('refuses a Proxy with throwing traps on release-held journal entries', () => {
    expectBaseAccepted();
    const trap = (): never => {
      throw new Error('trap ran');
    };
    const input = new Proxy(clone(held), {
      get: trap,
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
    });
    expect(readActionJournalEntryRecord(input)).toEqual(refused);
  });

  it('refuses an own __proto__ key and ignores constructor and prototype on release-held journal entries', () => {
    expectBaseAccepted();
    const ownProto = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(held).slice(1)}`) as unknown;
    expect(readActionJournalEntryRecord(ownProto)).toEqual(refused);
    Object.defineProperty(Object.prototype, 'prototype', { configurable: true, value: { polluted: true } });
    let read: ReturnType<typeof readActionJournalEntryRecord> | undefined;
    try {
      read = readActionJournalEntryRecord(clone(held));
    } finally {
      delete (Object.prototype as { prototype?: unknown }).prototype;
    }
    expect(read?.ok).toBe(true);
    if (read?.ok) {
      expect(Object.hasOwn(read.record, 'constructor')).toBe(false);
      expect(Object.hasOwn(read.record, 'prototype')).toBe(false);
    }
  });
});

describe('execution-record-readers: uncertain journal status (UN1)', () => {
  it('ActionJournalEntry accepts uncertain only for dispatch and forge', () => {
    const asRecord = (overrides: Record<string, unknown>): ActionJournalEntryRecord =>
      ({ ...clone(validJournal), ...overrides }) as unknown as ActionJournalEntryRecord;
    expect(() => ActionJournalEntry.fromRecord(asRecord({ status: 'uncertain' }))).not.toThrow();
    expect(() => ActionJournalEntry.fromRecord(asRecord({ action: 'forge', status: 'uncertain' }))).not.toThrow();
    expect(() => ActionJournalEntry.fromRecord(asRecord({ action: 'stop', status: 'uncertain' }))).toThrow(/uncertain only for dispatch and forge/);
    expect(() => ActionJournalEntry.fromRecord(asRecord({ action: 'collect', status: 'uncertain' }))).toThrow(/uncertain only for dispatch and forge/);
    expect(readActionJournalEntryRecord({ ...clone(validJournal), action: 'stop', status: 'uncertain' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    const forgeRead = readActionJournalEntryRecord({ ...clone(validJournal), action: 'forge', status: 'uncertain' });
    expect(forgeRead.ok).toBe(true);
  });
});

describe('execution-record-readers: job-lease journal entries', () => {
  const lease = { ...clone(validJournal), action: 'job-lease', attemptId: 'lease:att_1' };
  const refused = { ok: false, reason: 'malformed' };
  const asRecord = (overrides: Record<string, unknown>): ActionJournalEntryRecord =>
    ({ ...clone(lease), ...overrides }) as unknown as ActionJournalEntryRecord;
  // Each refusal test starts here, so a refusal is never explained by the action alone.
  const expectBaseAccepted = (): void => {
    expect(readActionJournalEntryRecord(clone(lease)).ok).toBe(true);
  };

  it('a job-lease entry round-trips through the journal readers', () => {
    const read = readActionJournalEntryRecord(clone(lease));
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record.action).toBe('job-lease');
      expect(read.record.attemptId).toBe('lease:att_1');
      expect(ActionJournalEntry.fromRecord(read.record).toRecord().action).toBe('job-lease');
    }
    for (const status of ['intent-recorded', 'completed', 'ambiguous', 'refused']) {
      const statusRead = readActionJournalEntryRecord({ ...clone(lease), status });
      expect(statusRead.ok).toBe(true);
      if (statusRead.ok) {
        expect(statusRead.record.status).toBe(status);
      }
    }
  });

  it('an unknown action is still refused', () => {
    expectBaseAccepted();
    for (const action of ['lease', 'job-lease ', 'JOB-LEASE', 'job_lease', 7, null, undefined, {}]) {
      expect(readActionJournalEntryRecord({ ...clone(lease), action })).toEqual(refused);
      expect(() => ActionJournalEntry.fromRecord(asRecord({ action }))).toThrow('ActionJournalEntry has an invalid action');
    }
  });

  it('every existing action reads exactly as before', () => {
    const existingActions = ['dispatch', 'reconcile', 'stop', 'collect', 'forge', 'accept', 'release-held'];
    expect(existingActions).toHaveLength(7);
    for (const action of existingActions) {
      const read = readActionJournalEntryRecord({ ...clone(validJournal), action });
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.record.action).toBe(action);
        expect(read.record).toMatchObject({ ...clone(validJournal), action });
      }
    }
  });

  it('a job-lease entry refuses uncertain status, a pullRequest and a blank attemptId', () => {
    expectBaseAccepted();
    expect(readActionJournalEntryRecord({ ...clone(lease), status: 'uncertain' })).toEqual(refused);
    const pullRequest = { repository: 'acme/app', number: 42 };
    expect(readActionJournalEntryRecord({ ...clone(lease), pullRequest })).toEqual(refused);
    for (const attemptId of ['', '   ', 7, null]) {
      expect(readActionJournalEntryRecord({ ...clone(lease), attemptId })).toEqual(refused);
    }
  });

  it('a job-lease entry refuses null and undefined input', () => {
    expectBaseAccepted();
    expect(readActionJournalEntryRecord(null)).toEqual(refused);
    expect(readActionJournalEntryRecord(undefined)).toEqual(refused);
  });

  it('a job-lease entry refuses a non-array observedSessionIds', () => {
    expectBaseAccepted();
    for (const observedSessionIds of ['ses_1', 7, {}, null]) {
      expect(readActionJournalEntryRecord({ ...clone(lease), observedSessionIds })).toEqual(refused);
    }
  });

  it('a job-lease entry refuses a sparse observedSessionIds', () => {
    expectBaseAccepted();
    const sparse = new Array<string>(2);
    sparse[1] = 'ses_1';
    expect(readActionJournalEntryRecord({ ...clone(lease), observedSessionIds: sparse })).toEqual(refused);
  });

  it('a job-lease entry refuses wrong primitive types', () => {
    expectBaseAccepted();
    expect(readActionJournalEntryRecord({ ...clone(lease), workOrderId: 7 })).toEqual(refused);
    expect(readActionJournalEntryRecord({ ...clone(lease), baseCommit: 7 })).toEqual(refused);
    expect(readActionJournalEntryRecord({ ...clone(lease), recordedAtIso: 7 })).toEqual(refused);
    expect(readActionJournalEntryRecord({ ...clone(lease), schemaVersion: '1' })).toEqual({
      ok: false,
      reason: 'unknown-schema-version',
    });
    expect(() => ActionJournalEntry.fromRecord(asRecord({ attemptId: 7 }))).toThrow(
      'ActionJournalEntry requires a non-empty attemptId',
    );
  });

  it('a job-lease entry refuses throwing getters without invoking them', () => {
    expectBaseAccepted();
    let getterCalls = 0;
    for (const key of ['schemaVersion', 'attemptId', 'action']) {
      const input = Object.defineProperty(clone(lease) as Record<string, unknown>, key, {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          throw new Error('getter ran');
        },
      });
      expect(readActionJournalEntryRecord(input)).toEqual(refused);
    }
    expect(getterCalls).toBe(0);
  });

  it('a job-lease entry refuses a Proxy with throwing traps', () => {
    expectBaseAccepted();
    const trap = (): never => {
      throw new Error('trap ran');
    };
    const input = new Proxy(clone(lease), {
      get: trap,
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
    });
    expect(readActionJournalEntryRecord(input)).toEqual(refused);
  });

  it('a job-lease entry refuses array-like observedSessionIds with enormous length', () => {
    expectBaseAccepted();
    const observedSessionIds = { 0: 'ses_1', length: Number.MAX_SAFE_INTEGER };
    expect(readActionJournalEntryRecord({ ...clone(lease), observedSessionIds })).toEqual(refused);
  });

  it('a job-lease entry refuses an own __proto__ key and ignores constructor and prototype', () => {
    expectBaseAccepted();
    const ownProto = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(lease).slice(1)}`) as unknown;
    expect(readActionJournalEntryRecord(ownProto)).toEqual(refused);
    Object.defineProperty(Object.prototype, 'prototype', { configurable: true, value: { polluted: true } });
    let read: ReturnType<typeof readActionJournalEntryRecord> | undefined;
    try {
      read = readActionJournalEntryRecord(clone(lease));
    } finally {
      delete (Object.prototype as { prototype?: unknown }).prototype;
    }
    expect(read?.ok).toBe(true);
    if (read?.ok) {
      expect(Object.hasOwn(read.record, 'constructor')).toBe(false);
      expect(Object.hasOwn(read.record, 'prototype')).toBe(false);
    }
  });
});

describe('execution-record-readers: attempt fan-out metadata', () => {
  it('round-trips fanOutRole and fanOutBranch when present and keeps them omitted when absent', () => {
    const input = {
      ...clone(validAttempt),
      fanOutRole: 'candidate',
      fanOutBranch: 'fleet/fan-out/part-a',
    };
    const read = readAttemptRecord(input);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.record.fanOutRole).toBe('candidate');
    expect(read.record.fanOutBranch).toBe('fleet/fan-out/part-a');

    const absent = readAttemptRecord(clone(validAttempt));
    expect(absent.ok).toBe(true);
    if (!absent.ok) return;
    expect(Object.hasOwn(absent.record, 'fanOutRole')).toBe(false);
    expect(Object.hasOwn(absent.record, 'fanOutBranch')).toBe(false);

    const explicitlyUndefined = readAttemptRecord({
      ...clone(validAttempt),
      fanOutRole: undefined,
      fanOutBranch: undefined,
    });
    expect(explicitlyUndefined.ok).toBe(true);
    if (!explicitlyUndefined.ok) return;
    expect(Object.hasOwn(explicitlyUndefined.record, 'fanOutRole')).toBe(false);
    expect(Object.hasOwn(explicitlyUndefined.record, 'fanOutBranch')).toBe(false);
  });

  it('refuses malformed, inherited, secret-shaped, or hostile fanOutRole and fanOutBranch inputs', () => {
    for (const role of ['other', 'Candidate', '', null, 1, {}]) {
      expect(readAttemptRecord({ ...clone(validAttempt), fanOutRole: role })).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }

    const secret = `gh${'p_'}${'A'.repeat(30)}`;
    for (const branch of ['fleet/../x', 'a'.repeat(201), secret, 7, null]) {
      expect(
        readAttemptRecord({
          ...clone(validAttempt),
          fanOutRole: 'candidate',
          fanOutBranch: branch,
        }),
      ).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(readAttemptRecord({ ...clone(validAttempt), fanOutBranch: 'fleet/part-a' })).toEqual({
      ok: false,
      reason: 'malformed',
    });

    let getterCalls = 0;
    const getterInput = clone(validAttempt) as Record<string, unknown>;
    Object.defineProperty(getterInput, 'fanOutRole', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'candidate';
      },
    });
    expect(readAttemptRecord(getterInput)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    Object.defineProperty(Object.prototype, 'fanOutRole', {
      configurable: true,
      value: 'winner',
    });
    Object.defineProperty(Object.prototype, 'fanOutBranch', {
      configurable: true,
      value: 'fleet/inherited',
    });
    let inheritedRead: ReturnType<typeof readAttemptRecord> | undefined;
    try {
      inheritedRead = readAttemptRecord(clone(validAttempt));
    } finally {
      delete (Object.prototype as { fanOutRole?: unknown }).fanOutRole;
      delete (Object.prototype as { fanOutBranch?: unknown }).fanOutBranch;
    }
    expect(inheritedRead?.ok).toBe(true);
    if (inheritedRead?.ok) {
      expect(Object.hasOwn(inheritedRead.record, 'fanOutRole')).toBe(false);
      expect(Object.hasOwn(inheritedRead.record, 'fanOutBranch')).toBe(false);
    }

    const trap = (): never => {
      throw new Error('hostile trap');
    };
    const proxy = new Proxy(clone(validAttempt), {
      getPrototypeOf: trap,
      ownKeys: trap,
      getOwnPropertyDescriptor: trap,
    });
    expect(readAttemptRecord(proxy)).toEqual({ ok: false, reason: 'malformed' });
    const revoked = Proxy.revocable(clone(validAttempt), {});
    revoked.revoke();
    expect(readAttemptRecord(revoked.proxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('resolveAttemptFanOutRole returns off when absent, declared role when valid, and unknown on hostile input', () => {
    expect(resolveAttemptFanOutRole({})).toBe('off');
    expect(resolveAttemptFanOutRole({ fanOutRole: undefined })).toBe('off');
    expect(resolveAttemptFanOutRole(Object.create(null))).toBe('off');
    for (const role of ['candidate', 'winner', 'loser'] as const) {
      expect(resolveAttemptFanOutRole({ fanOutRole: role })).toBe(role);
    }
    expect(resolveAttemptFanOutRole({ fanOutRole: 'other' })).toBe('unknown');
    for (const input of [null, undefined, 42, 'candidate', [], new Date()]) {
      expect(resolveAttemptFanOutRole(input)).toBe('unknown');
    }

    Object.defineProperty(Object.prototype, 'fanOutRole', {
      configurable: true,
      value: 'winner',
    });
    let inherited: ReturnType<typeof resolveAttemptFanOutRole> | undefined;
    try {
      inherited = resolveAttemptFanOutRole({});
    } finally {
      delete (Object.prototype as { fanOutRole?: unknown }).fanOutRole;
    }
    expect(inherited).toBe('off');

    const getterInput = Object.defineProperty({}, 'fanOutRole', {
      enumerable: true,
      get: () => {
        throw new Error('getter ran');
      },
    });
    expect(resolveAttemptFanOutRole(getterInput)).toBe('unknown');

    const trap = (): never => {
      throw new Error('trap ran');
    };
    const proxy = new Proxy({}, { getOwnPropertyDescriptor: trap });
    expect(resolveAttemptFanOutRole(proxy)).toBe('unknown');
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(resolveAttemptFanOutRole(revoked.proxy)).toBe('unknown');
  });
});
