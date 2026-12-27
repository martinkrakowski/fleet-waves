import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import {
  CONDUCTOR_BRANCH_PREFIX,
  LANE_RUN_BRANCH_PATTERN,
  isSafeConductorBranch,
  resumedRunIdFromBranch,
} from '../lane-run-records.js';
import {
  LANE_RUN_KEY_MAX_LENGTH,
  buildLaneRunStepKey,
  laneRunStartResumeKey,
  parseLaneRunKey,
} from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import {
  laneRunJournalPendingIntent,
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntryRecord,
} from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';

const isProxy: IsProxy = types.isProxy;

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
const BRANCH_DIGEST = 'a1b2c3d4e5f6';
const HEAD12 = '0123456789ab';
const ENTRY_ID = '01JB0000000000000000000000';

function fakeLegacySecret(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

function fakeLaneDiffOnlySecret(): string {
  return `github${'_pat_'}${'A'.repeat(24)}`;
}

function mustBuild(result: LaneRunKeyResult): string {
  if (!result.ok) {
    throw new Error('unreachable: key builder refused valid input');
  }
  return result.key;
}

function validStepKey(): string {
  return mustBuild(buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'gate',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: HEAD12,
    retry: null,
  }));
}

function startResumeEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const key = mustBuild(laneRunStartResumeKey(BRANCH_DIGEST, HEAD12, 0));
  return {
    version: 1,
    entryId: ENTRY_ID,
    kind: 'intent',
    key,
    runId: RUN_ID,
    recordedAtIso: '2026-10-27T10:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
    ...overrides,
  };
}

describe('conductor branch helpers', () => {
  it('accepts safe conductor branches and extracts resumedRunIdFromBranch', () => {
    const runId = 'run-01JB0000000000000000000000';
    const runBranch = `${CONDUCTOR_BRANCH_PREFIX}${runId}`;
    expect(LANE_RUN_BRANCH_PATTERN.test(runBranch)).toBe(true);
    expect(isSafeConductorBranch(runBranch)).toBe(true);
    expect(resumedRunIdFromBranch(runBranch)).toBe(runId);

    for (const branch of [
      'fleet/a',
      'fleet/topic-1',
      'fleet/feature/thing',
      'fleet/123abc',
      `fleet/${'a'.repeat(194)}`,
    ]) {
      expect(isSafeConductorBranch(branch)).toBe(true);
      expect(resumedRunIdFromBranch(branch)).toBeUndefined();
    }

    // Not a constant: a malformed branch is refused and a non-run branch yields no id.
    expect(isSafeConductorBranch('fleet/')).toBe(false);
    expect(resumedRunIdFromBranch('fleet/topic-1')).toBeUndefined();
    expect(resumedRunIdFromBranch(42)).toBeUndefined();
  });

  it('refuses unsafe, non-conductor, overlong, and secret-shaped branch names', () => {
    // Positive control, so a constant-false or constant-true helper cannot pass.
    expect(isSafeConductorBranch('fleet/topic-1')).toBe(true);

    const unsafe = [
      '',
      'fleet/',
      'feature/x',
      'FLEET/x',
      'refs/heads/fleet/x',
      `${CONDUCTOR_BRANCH_PREFIX}${'a'.repeat(195)}`,
      `${CONDUCTOR_BRANCH_PREFIX}${'a'.repeat(1_000_000)}`,
      'fleet/../x',
      'fleet/a..b',
      'fleet/x/',
      'fleet/.hidden',
      'fleet/a.',
      'fleet/a.lock',
      'fleet//x',
      'fleet/123',
      'fleet/a@{b',
      'fleet/a\\b',
      'fleet/a b',
      'fleet/a\tb',
      'fleet/a\nb',
      'fleet/a\u0000b',
      'fleet/a\u007fb',
      `${CONDUCTOR_BRANCH_PREFIX}${fakeLegacySecret()}`,
      `${CONDUCTOR_BRANCH_PREFIX}${fakeLaneDiffOnlySecret()}`,
    ];
    for (const branch of unsafe) {
      expect(isSafeConductorBranch(branch)).toBe(false);
    }

    for (const value of [null, undefined, 42, true, {}, []]) {
      expect(isSafeConductorBranch(value)).toBe(false);
    }

    let traps = 0;
    const proxy = new Proxy({}, {
      get() {
        traps += 1;
        throw new Error('trap');
      },
      getPrototypeOf() {
        traps += 1;
        throw new Error('trap');
      },
      ownKeys() {
        traps += 1;
        throw new Error('trap');
      },
    });
    expect(isSafeConductorBranch(proxy, isProxy)).toBe(false);
    expect(traps).toBe(0);
  });
});

describe('start-resume keys', () => {
  it('round-trips valid start-resume keys and leaves them out of pending intents', () => {
    for (let ordinal = 0; ordinal <= 15; ordinal += 1) {
      const expectedKey = `start-resume/${BRANCH_DIGEST}@${HEAD12}/${ordinal}`;
      const built = laneRunStartResumeKey(BRANCH_DIGEST, HEAD12, ordinal);
      expect(built).toEqual({ ok: true, key: expectedKey });
      if (!built.ok) continue;
      expect(parseLaneRunKey(built.key)).toEqual({
        kind: 'start-resume',
        branchDigest12: BRANCH_DIGEST,
        head12: HEAD12,
        ordinal,
      });
    }

    const startResume = startResumeEntry();
    const stepKey = validStepKey();
    const stepIntent = startResumeEntry({ entryId: '01JB0000000000000000000001', key: stepKey });

    // The start-resume intent is not pending, while a step intent beside it still is.
    expect(laneRunJournalPendingIntent(
      [startResume, stepIntent] as unknown as readonly LaneRunJournalEntryRecord[],
      RUN_ID,
    )).toEqual({
      key: stepKey,
      step: 'gate',
      reconciliation: 'unread',
    });
    expect(laneRunJournalPendingIntent(
      [startResume] as unknown as readonly LaneRunJournalEntryRecord[],
      RUN_ID,
    )).toBeNull();
  });

  it('refuses invalid digests and out-of-range ordinals for start-resume keys', () => {
    // Positive controls at both ordinal boundaries; a constant refusal cannot pass.
    expect(laneRunStartResumeKey(BRANCH_DIGEST, HEAD12, 0).ok).toBe(true);
    expect(laneRunStartResumeKey(BRANCH_DIGEST, HEAD12, 15).ok).toBe(true);
    expect(parseLaneRunKey(`start-resume/${BRANCH_DIGEST}@${HEAD12}/15`)).not.toBeNull();

    const invalidDigests: unknown[] = [
      '',
      'abc',
      'a1b2c3d4e5f',
      'a1b2c3d4e5f60',
      'A1B2C3D4E5F6',
      'g1b2c3d4e5f6',
      null,
      undefined,
      42,
      true,
      {},
    ];
    for (const value of invalidDigests) {
      expect(laneRunStartResumeKey(value as string, HEAD12, 0).ok).toBe(false);
      expect(laneRunStartResumeKey(BRANCH_DIGEST, value as string, 0).ok).toBe(false);
    }

    const invalidOrdinals: unknown[] = [
      -1,
      16,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      '1',
      null,
      undefined,
      true,
      {},
    ];
    for (const value of invalidOrdinals) {
      expect(laneRunStartResumeKey(BRANCH_DIGEST, HEAD12, value as number).ok).toBe(false);
    }

    const invalidKeys = [
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/-1`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/16`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/00`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/01`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/015`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/1.0`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/1e1`,
      `start-resume/${BRANCH_DIGEST}@@${HEAD12}/0`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}@x/0`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/0/extra`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}`,
      `start-resume/A1B2C3D4E5F6@${HEAD12}/0`,
      `start-resume/${BRANCH_DIGEST}@A1B2C3D4E5F6/0`,
      `start-resume/${BRANCH_DIGEST}@${HEAD12}/${'9'.repeat(300)}`,
      `start-resume/${'a'.repeat(100_000)}@${HEAD12}/0`,
    ];
    for (const key of invalidKeys) {
      expect(parseLaneRunKey(key)).toBeNull();
    }

    for (const key of [null, undefined, 42, true, {}, []]) {
      expect(parseLaneRunKey(key)).toBeNull();
    }

    // The length bound is checked before splitting: a long key is refused as null.
    expect(LANE_RUN_KEY_MAX_LENGTH).toBe(256);
    expect(parseLaneRunKey('x'.repeat(LANE_RUN_KEY_MAX_LENGTH + 1))).toBeNull();

    let traps = 0;
    const proxy = new Proxy({}, {
      get() {
        traps += 1;
        throw new Error('trap');
      },
      ownKeys() {
        traps += 1;
        throw new Error('trap');
      },
      getPrototypeOf() {
        traps += 1;
        throw new Error('trap');
      },
    });
    expect(parseLaneRunKey(proxy, isProxy)).toBeNull();
    expect(traps).toBe(0);
  });
});

describe('start-resume journal entries', () => {
  it('requires a canonical runId on start-resume journal entries and keeps them non-pending', () => {
    const valid = startResumeEntry();
    expect(readLaneRunJournalEntryRecord(valid).ok).toBe(true);
    expect(readLaneRunJournalEntryRecord(valid, { isProxy }).ok).toBe(true);
    const prepared = prepareLaneRunJournalAppend([], valid);
    expect(prepared.ok).toBe(true);

    for (const runId of [null, undefined, 42, true, '', 'not-a-run-id', OTHER_RUN_ID.replace('run-', 'bad-')]) {
      const entry = startResumeEntry({ runId });
      expect(readLaneRunJournalEntryRecord(entry)).toEqual({ ok: false, reason: 'malformed' });
      const appended = prepareLaneRunJournalAppend([], entry);
      expect(appended).toMatchObject({ ok: false, reason: 'invalid-entry' });
    }

    const startResumeRecord = (() => {
      const read = readLaneRunJournalEntryRecord(valid);
      if (!read.ok) throw new Error('unreachable: valid entry');
      return read.record;
    })();
    const stepRecord = (() => {
      const read = readLaneRunJournalEntryRecord(
        startResumeEntry({ entryId: '01JB0000000000000000000001', key: validStepKey() }),
      );
      if (!read.ok) throw new Error('unreachable: valid step entry');
      return read.record;
    })();
    expect(laneRunJournalPendingIntent([startResumeRecord], RUN_ID)).toBeNull();
    expect(laneRunJournalPendingIntent([startResumeRecord, stepRecord], RUN_ID)).toEqual({
      key: validStepKey(),
      step: 'gate',
      reconciliation: 'unread',
    });
  });

  it('refuses hostile start-resume journal entries', () => {
    // Positive control: a plain valid entry still reads, so a constant malformed result cannot pass.
    const valid = startResumeEntry();
    expect(readLaneRunJournalEntryRecord(valid).ok).toBe(true);

    for (const input of [null, undefined, 42, 'entry', true, []]) {
      expect(readLaneRunJournalEntryRecord(input)).toEqual({ ok: false, reason: 'malformed' });
    }

    const sparse = new Array(2);
    sparse[0] = startResumeEntry();
    expect(readLaneRunJournalEntryRecord(sparse)).toEqual({ ok: false, reason: 'malformed' });

    let getterCalls = 0;
    const withGetter = startResumeEntry();
    Object.defineProperty(withGetter, 'key', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter invoked');
      },
    });
    expect(readLaneRunJournalEntryRecord(withGetter)).toEqual({ ok: false, reason: 'malformed' });
    expect(readLaneRunJournalEntryRecord(withGetter, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    const trap = (): never => {
      trapCalls += 1;
      throw new Error('trap invoked');
    };
    const proxied = new Proxy(startResumeEntry(), {
      get: trap,
      set: trap,
      has: trap,
      deleteProperty: trap,
      ownKeys: trap,
      defineProperty: trap,
      getOwnPropertyDescriptor: trap,
      getPrototypeOf: trap,
      setPrototypeOf: trap,
      preventExtensions: trap,
      isExtensible: trap,
    });
    expect(readLaneRunJournalEntryRecord(proxied, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(readLaneRunJournalEntryRecord(proxied, { isProxy })).toEqual({ ok: false, reason: 'malformed' });
    expect(trapCalls).toBe(0);

    const lyingLength = { ...startResumeEntry(), length: 1e15 };
    expect(readLaneRunJournalEntryRecord(lyingLength)).toEqual({ ok: false, reason: 'malformed' });
    expect(readLaneRunJournalEntryRecord(lyingLength, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    const arrayLike = { 0: startResumeEntry(), length: Number.MAX_SAFE_INTEGER };
    expect(readLaneRunJournalEntryRecord(arrayLike)).toEqual({ ok: false, reason: 'malformed' });
    expect(readLaneRunJournalEntryRecord(arrayLike, isProxy)).toEqual({ ok: false, reason: 'malformed' });

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluting = startResumeEntry();
      Object.defineProperty(polluting, key, {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(readLaneRunJournalEntryRecord(polluting)).toEqual({ ok: false, reason: 'malformed' });
      expect(readLaneRunJournalEntryRecord(polluting, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    }

    const large: Record<string, unknown> = startResumeEntry();
    for (let index = 0; index < 1_000; index += 1) {
      large[`extra-${String(index)}`] = index;
    }
    expect(readLaneRunJournalEntryRecord(large, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });
});
