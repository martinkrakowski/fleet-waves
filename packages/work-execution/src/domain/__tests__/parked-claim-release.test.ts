import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import {
  DEFAULT_PARKED_CLAIM_RELEASE_AFTER_MINUTES,
  decideParkedClaimRelease,
} from '../parked-claim-release.js';
import type { ParkedClaimReleaseDecision, ParkedClaimReleaseRefusalReason } from '../parked-claim-release.js';
import {
  laneRunClaimKey,
  LANE_RUN_CLAIM_ACTIONS,
  parseLaneRunKey,
} from '../lane-run-keys.js';
import {
  LANE_RUN_JOURNAL_ENTRY_VERSION,
  laneRunJournalPendingIntent,
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntry,
} from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const RUN_ID_2 = 'run-01JB0000000000000000000001';
const ULID = '01JB0000000000000000000000';
const ULID_2 = '01JB0000000000000000000001';
const NOW_ISO = '2026-12-01T12:00:00.000Z';

const isProxy: IsProxy = (value) => types.isProxy(value);

function minutesAgoIso(minutes: number): string {
  return new Date(Date.parse(NOW_ISO) - minutes * 60_000).toISOString();
}

let entryIdCounter = 0;
function nextEntryId(): string {
  entryIdCounter += 1;
  return '01JB' + String(entryIdCounter).padStart(22, '0').slice(-22);
}

/** A stored journal entry with every base field, as accepted by the journal reader. */
function baseEntry(overrides: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  return {
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: nextEntryId(),
    kind: 'conduct',
    key: null,
    runId: RUN_ID,
    recordedAtIso: NOW_ISO,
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

/** A full journal entry: every stored field present, as in a live journal. */
function fullEntry(overrides: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  return {
    ...baseEntry(overrides),
    schemaVersion: 1,
    digest: null,
    reasonKind: null,
    linkedId: null,
    carry: null,
    gateFailure: null,
    ...overrides,
  };
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    thresholdMinutes: DEFAULT_PARKED_CLAIM_RELEASE_AFTER_MINUTES,
    nowIso: NOW_ISO,
    run: { runId: RUN_ID, parked: { reason: 'owner-input', qualifier: null, parkedFrom: 'review', questionId: null } },
    journalEntries: [
      fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) }),
    ],
    ...overrides,
  };
}

function withoutKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  delete copy[key];
  return copy;
}

/** Asserts a typed decision and that the call never throws its own error. */
function decide(input: unknown, detector: IsProxy = isProxy): ParkedClaimReleaseDecision {
  let decision: ParkedClaimReleaseDecision | undefined;
  expect(() => { decision = decideParkedClaimRelease(input, detector); }).not.toThrow();
  expect(decision).toBeDefined();
  return decision as ParkedClaimReleaseDecision;
}

function expectRefusal(input: unknown, reason: ParkedClaimReleaseRefusalReason, detector: IsProxy = isProxy): void {
  expect(decide(input, detector)).toEqual({ releasable: false, reason });
}

describe('decideParkedClaimRelease', () => {
  it('releases a run parked longer than the threshold and names its parked time and minutes', () => {
    const parkedAtIso = minutesAgoIso(1500.9);
    expect(decide(validInput({
      journalEntries: [fullEntry({ state: 'parked', recordedAtIso: parkedAtIso })],
    }))).toEqual({
      releasable: true,
      runId: RUN_ID,
      parkedAtIso,
      elapsedMinutes: 1500,
    });

    // Without thresholdMinutes the default of one day applies.
    expect(decide(withoutKey(validInput({
      journalEntries: [fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1441) })],
    }), 'thresholdMinutes'))).toEqual(expect.objectContaining({ releasable: true, elapsedMinutes: 1441 }));
    expect(DEFAULT_PARKED_CLAIM_RELEASE_AFTER_MINUTES).toBe(1440);

    // A short custom threshold is honoured.
    expect(decide(validInput({
      thresholdMinutes: 10,
      journalEntries: [fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(11) })],
    }))).toEqual(expect.objectContaining({ releasable: true, elapsedMinutes: 11 }));
  });

  it('keeps the claim at exactly the threshold and before it', () => {
    for (const minutes of [0, 1440]) {
      expectRefusal(validInput({
        journalEntries: [fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(minutes) })],
      }), 'within-threshold');
    }
  });

  it('keeps the claim of every state other than parked and of a run with a stop request', () => {
    for (const state of LANE_RUN_STATES) {
      if (state === 'parked') continue;
      expectRefusal(validInput({
        journalEntries: [fullEntry({ state, recordedAtIso: minutesAgoIso(2000) })],
      }), 'not-parked');
    }
    expectRefusal(validInput({
      run: { runId: RUN_ID, parked: null },
    }), 'not-parked');
    expectRefusal(validInput({
      run: { runId: RUN_ID },
    }), 'not-parked');
    expectRefusal(validInput({ journalEntries: [] }), 'not-parked');
    for (const mode of ['graceful', 'force'] as const) {
      expectRefusal(validInput({
        journalEntries: [
          fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(2000) }),
          fullEntry({ kind: 'intent', key: `${RUN_ID}/stop@web`, mode, recordedAtIso: minutesAgoIso(100) }),
        ],
      }), 'not-parked');
    }
  });

  it('keeps the claim when the parked field is not a record', () => {
    for (const parked of [false, true, 0, 1, '', 'text', [], [{ reason: 'x' }]]) {
      expectRefusal(validInput({
        run: { runId: RUN_ID, parked },
      }), 'not-parked');
    }
  });

  it('keeps the claim when a resume intent follows the latest park', () => {
    expectRefusal(validInput({
      journalEntries: [
        fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(2000) }),
        fullEntry({
          kind: 'intent',
          key: `${RUN_ID}/park/1/resume@web`,
          expectedRevision: 3,
          recordedAtIso: minutesAgoIso(100),
        }),
      ],
    }), 'resume-intent-recorded');
  });

  it('ignores a resume intent that precedes the latest park', () => {
    expect(decide(validInput({
      journalEntries: [
        fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(3000) }),
        fullEntry({
          kind: 'intent',
          key: `${RUN_ID}/park/1/resume@web`,
          expectedRevision: 3,
          recordedAtIso: minutesAgoIso(2900),
        }),
        fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) }),
      ],
    }))).toEqual(expect.objectContaining({ releasable: true, elapsedMinutes: 1500 }));
  });

  it('keeps the claim when the parked time is missing or lies in the future', () => {
    expectRefusal(validInput({
      journalEntries: [fullEntry({ state: 'parked', recordedAtIso: '2026-12-01T12:00:00' })],
    }), 'missing-parked-at');
    expectRefusal(validInput({
      journalEntries: [fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(-10) })],
    }), 'missing-parked-at');
  });

  it('refuses a missing run and a journal entry of another run', () => {
    expectRefusal(validInput({ run: null }), 'no-run');
    expectRefusal(withoutKey(validInput(), 'run'), 'no-run');
    expectRefusal(validInput({ run: undefined }), 'no-run');
    expectRefusal(validInput({ run: 'run' }), 'malformed-input');
    expectRefusal(validInput({ run: [RUN_ID] }), 'malformed-input');
    expectRefusal(validInput({ run: { runId: undefined, parked: {} } }), 'no-run');
    expectRefusal(validInput({ run: { runId: RUN_ID, parked: undefined } }), 'not-parked');
    for (const runId of [null, '', 'run-not-a-ulid', 42, 'run-' + ULID.slice(0, -1)]) {
      expectRefusal(validInput({ run: { runId, parked: {} } }), 'no-run');
    }
    expectRefusal(validInput({
      journalEntries: [
        fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) }),
        fullEntry({ runId: RUN_ID_2, recordedAtIso: minutesAgoIso(1400) }),
      ],
    }), 'foreign-entry');
    expectRefusal(validInput({
      journalEntries: [
        fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) }),
        fullEntry({ kind: 'intent', key: `${RUN_ID}/r0/dispatch/0/a1`, runId: RUN_ID_2 }),
      ],
    }), 'foreign-entry');
    expectRefusal(validInput({
      journalEntries: [
        fullEntry({
          kind: 'intent',
          key: `${RUN_ID_2}/park/1/resume@web`,
          expectedRevision: 1,
          runId: RUN_ID,
        }),
      ],
    }), 'foreign-entry');
  });

  it('decides a journal of 400 full entries', () => {
    const entries: LaneRunJournalEntryRecord[] = [];
    for (let i = 0; i < 400; i += 1) {
      entries.push(fullEntry({
        state: i === 399 ? 'parked' : 'fixing',
        recordedAtIso: i === 399 ? minutesAgoIso(1600) : minutesAgoIso(2000 - i),
      }));
    }
    expect(decide(validInput({ journalEntries: entries }))).toEqual({
      releasable: true,
      runId: RUN_ID,
      parkedAtIso: minutesAgoIso(1600),
      elapsedMinutes: 1600,
    });
  });

  it('refuses an invalid threshold and an invalid time with their own reasons', () => {
    for (const thresholdMinutes of [0, -0, -1, 525601, 1.5, '1440', null, {}, true, NaN, Infinity, undefined]) {
      expectRefusal(validInput({ thresholdMinutes }), 'invalid-threshold');
    }
    for (const nowIso of [null, 123, '2026-12-01', '2026-12-01T12:00:00', '2026-02-30T12:00:00.000Z', undefined]) {
      expectRefusal(validInput({ nowIso }), 'invalid-now-iso');
    }
    expectRefusal(withoutKey(validInput(), 'nowIso'), 'invalid-now-iso');
  });

  it('refuses null, undefined, a Proxy, a getter, an array hole and an array-like without reading them again', () => {
    expectRefusal(null, 'malformed-input');
    expectRefusal(undefined, 'malformed-input');
    expectRefusal(123, 'malformed-input');
    expectRefusal('text', 'malformed-input');
    expectRefusal([], 'malformed-input');

    let getterCalls = 0;
    const withGetter = validInput();
    Object.defineProperty(withGetter, 'thresholdMinutes', {
      enumerable: true,
      get() { getterCalls += 1; throw new Error('getter must never run'); },
    });
    expectRefusal(withGetter, 'malformed-input');
    expect(getterCalls).toBe(0);

    const runGetter = validInput();
    const runWithGetter = { runId: RUN_ID, parked: {} };
    Object.defineProperty(runWithGetter, 'parked', {
      enumerable: true,
      get() { getterCalls += 1; throw new Error('getter must never run'); },
    });
    runGetter['run'] = runWithGetter;
    expectRefusal(runGetter, 'malformed-input');
    expect(getterCalls).toBe(0);

    const entryGetter = fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) });
    Object.defineProperty(entryGetter, 'state', {
      enumerable: true,
      get() { getterCalls += 1; throw new Error('getter must never run'); },
    });
    expectRefusal(validInput({ journalEntries: [entryGetter] }), 'malformed-input');
    expect(getterCalls).toBe(0);

    const traps = { get: 0, set: 0, ownKeys: 0, has: 0, getOwnPropertyDescriptor: 0 };
    const countTrap = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, key, receiver) { traps.get += 1; return Reflect.get(object, key, receiver); },
        set(object, key, value, receiver) { traps.set += 1; return Reflect.set(object, key, value, receiver); },
        ownKeys(object) { traps.ownKeys += 1; return Reflect.ownKeys(object); },
        has(object, key) { traps.has += 1; return Reflect.has(object, key); },
        getOwnPropertyDescriptor(object, key) {
          traps.getOwnPropertyDescriptor += 1;
          return Reflect.getOwnPropertyDescriptor(object, key);
        },
      }) as T;

    expectRefusal(countTrap(validInput()), 'malformed-input');
    expectRefusal(validInput({ run: countTrap({ runId: RUN_ID, parked: {} }) }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: countTrap([fullEntry()]) }), 'malformed-input');
    expect(traps).toEqual({ get: 0, set: 0, ownKeys: 0, has: 0, getOwnPropertyDescriptor: 0 });

    const sparse: LaneRunJournalEntryRecord[] = [];
    sparse[0] = fullEntry({ state: 'parked', recordedAtIso: minutesAgoIso(1500) });
    sparse[2] = fullEntry();
    expectRefusal(validInput({ journalEntries: sparse }), 'malformed-input');

    expectRefusal(validInput({ journalEntries: { length: 1_000_000_000, 0: fullEntry() } }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: 'not-an-array' }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: null }), 'malformed-input');
    expectRefusal(withoutKey(validInput(), 'journalEntries'), 'malformed-input');
    expectRefusal(validInput({ journalEntries: { length: 1 } }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: new Set([fullEntry()]) }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: Array.from({ length: 4097 }, () => fullEntry()) }), 'malformed-input');

    const withOwnProto = (target: object): unknown =>
      JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(target).slice(1)}`) as unknown;
    expectRefusal(withOwnProto(validInput()), 'malformed-input');
    expectRefusal(withOwnProto({ runId: RUN_ID, parked: {} }), 'malformed-input');
    expectRefusal(validInput({ journalEntries: [withOwnProto(fullEntry())] }), 'malformed-input');
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const record: Record<string, unknown> = { runId: RUN_ID, parked: {} };
      Object.defineProperty(record, key, { value: { polluted: true }, enumerable: true });
      expectRefusal(validInput({ run: record }), 'malformed-input');
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('refuses every input when no Proxy detector is given', () => {
    const hostile: Record<string, unknown> = validInput();
    Object.defineProperty(hostile, 'nowIso', {
      enumerable: true,
      get() { throw new Error('getter must never run'); },
    });
    const inputs: unknown[] = [
      validInput(),
      null,
      undefined,
      hostile,
      new Proxy(validInput(), {}),
      validInput({ journalEntries: [undefined] }),
    ];
    const detectors: unknown[] = [undefined, null, 0, 'detector', {}];
    for (const input of inputs) {
      for (const detector of detectors) {
        let decision: ParkedClaimReleaseDecision | undefined;
        expect(() => { decision = decideParkedClaimRelease(input, detector as IsProxy); }).not.toThrow();
        expect(decision).toEqual({ releasable: false, reason: 'malformed-input' });
      }
    }
  });
});

describe('claim keys and journal integration', () => {
  it('builds and parses a claim key and refuses every altered form', () => {
    const key = `claim/${RUN_ID}/claims-released@${ULID}`;
    expect(laneRunClaimKey(RUN_ID, 'claims-released', ULID)).toEqual({ ok: true, key });
    expect(laneRunClaimKey(RUN_ID, 'claims-reacquired', ULID)).toEqual({
      ok: true,
      key: `claim/${RUN_ID}/claims-reacquired@${ULID}`,
    });
    expect(LANE_RUN_CLAIM_ACTIONS).toEqual(['claims-released', 'claims-reacquired']);
    expect(parseLaneRunKey(key)).toEqual({
      kind: 'claim',
      runId: RUN_ID,
      action: 'claims-released',
      eventId: ULID,
    });
    expect(laneRunClaimKey(RUN_ID, 'claims-released', ULID_2)).toEqual({
      ok: true,
      key: `claim/${RUN_ID}/claims-released@${ULID_2}`,
    });

    for (const [runId, action, eventId] of [
      ['run-not-a-ulid', 'claims-released', ULID],
      [null, 'claims-released', ULID],
      [RUN_ID, 'other', ULID],
      [RUN_ID, null, ULID],
      [RUN_ID, 'claims-released', 'not-a-ulid'],
      [RUN_ID, 'claims-released', null],
    ] as const) {
      const result = laneRunClaimKey(runId as string, action as 'claims-released', eventId as string);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.error).toBe('string');
        expect(result.error.length).toBeGreaterThan(0);
      }
    }

    const altered = [
      key.toUpperCase(),
      `claim/${RUN_ID}/claims-released@${ULID}/extra`,
      `claim/${RUN_ID}/claims-released`,
      `claim/${RUN_ID}/claims-released@${ULID}@web`,
      `claim/${RUN_ID}/claims-released/${ULID}`,
      `claim/${ULID}/claims-released@${RUN_ID}`,
      `claim/${RUN_ID}/resume@${ULID}`,
      `claim/${RUN_ID}/claims-released@${ULID.slice(0, -1)}`,
      `other/${RUN_ID}/claims-released@${ULID}`,
      '',
      null,
      42,
    ];
    for (const text of altered) {
      expect(parseLaneRunKey(text)).toBeNull();
    }
  });

  it('accepts a claim entry in the journal only under its own run id', () => {
    const key = `claim/${RUN_ID}/claims-released@${ULID}`;
    const own = baseEntry({ kind: 'intent', key, runId: RUN_ID, recordedAtIso: NOW_ISO });
    expect(readLaneRunJournalEntry(own)).toEqual({ ok: true, entry: { ...own, recordedAtIso: NOW_ISO } });
    expect(prepareLaneRunJournalAppend([], own).ok).toBe(true);

    const foreign = baseEntry({ kind: 'intent', key, runId: RUN_ID_2, recordedAtIso: NOW_ISO });
    expect(readLaneRunJournalEntry(foreign)).toEqual({
      ok: false,
      error: 'LaneRunJournal runId does not match its key',
    });
    expect(prepareLaneRunJournalAppend([], foreign)).toEqual({
      ok: false,
      reason: 'invalid-entry',
      detail: 'LaneRunJournal runId does not match its key',
    });

    const resultEntry = baseEntry({
      kind: 'result',
      key,
      runId: RUN_ID,
      outcome: 'completed',
      recordedAtIso: NOW_ISO,
    });
    expect(readLaneRunJournalEntry(resultEntry).ok).toBe(true);
    expect(prepareLaneRunJournalAppend([own], resultEntry).ok).toBe(true);
  });

  it('never reports a claim intent as pending', () => {
    const claimIntent = baseEntry({
      kind: 'intent',
      key: `claim/${RUN_ID}/claims-released@${ULID}`,
      runId: RUN_ID,
    });
    expect(laneRunJournalPendingIntent([claimIntent], RUN_ID)).toBeNull();
    expect(laneRunJournalPendingIntent([
      claimIntent,
      baseEntry({
        kind: 'intent',
        key: `${RUN_ID}/r0/dispatch/0/a1`,
        runId: RUN_ID,
      }),
    ], RUN_ID)).toEqual({
      key: `${RUN_ID}/r0/dispatch/0/a1`,
      step: 'dispatch',
      reconciliation: 'unread',
    });
  });
});
