import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  CONDUCTOR_BRANCH_PREFIX,
  LANE_RUN_BRANCH_PATTERN,
  isSafeConductorBranch,
  resumedRunIdFromBranch,
} from '../lane-run-records.js';
import {
  LANE_RUN_KEY_MAX_LENGTH,
  buildLaneRunStepKey,
  laneRunPremergeKey,
  laneRunStartResumeKey,
  parseLaneRunKey,
} from '../lane-run-keys.js';
import type { LaneRunKeyResult } from '../lane-run-keys.js';
import {
  laneRunJournalPendingIntent,
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntry,
  readLaneRunJournalEntryRecord,
  snapshotLiveJournalEntry,
} from '../lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import { RECEIPT_CARRY_MAX_PATHS } from '../receipt-carry.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const DIGEST = 'a1b2c3d4e5f6';
const HEAD12 = '0123456789ab';
const HEAD = HEAD12 + '0'.repeat(28);
const ENTRY_ID = '01JB0000000000000000000000';
const MALFORMED = { ok: false, reason: 'malformed' };

function keyOf(built: LaneRunKeyResult): string {
  if (!built.ok) throw new Error(built.error);
  return built.key;
}

const START_KEY = keyOf(laneRunStartResumeKey(DIGEST, HEAD12, 0));
const GATE_KEY = keyOf(buildLaneRunStepKey({
  runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
}));

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    entryId: ENTRY_ID,
    kind: 'intent',
    key: START_KEY,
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

function carry(paths: number): Record<string, unknown> {
  return {
    attemptId: 'attempt-1',
    fromHeadSha: 'b'.repeat(40),
    toHeadSha: HEAD,
    mainParentSha: 'c'.repeat(40),
    mainRangeBaseSha: 'd'.repeat(40),
    changedPaths: Array.from({ length: paths }, (_, index) => `src/file-${index}.ts`),
    decidedAtIso: '2026-10-27T10:00:00.000Z',
    reason: 'base-merge-clean',
  };
}

const GATE_FAILURE = {
  name: 'command 2: yarn test', exitCode: 1, cause: null, durationMs: 12, outputDigest: 'e'.repeat(64), outputTail: 'x'.repeat(512),
};

/** A Proxy around `target` that forwards or throws on every trap, and counts each of them. */
function countingProxy(target: object, answer: 'forward' | 'throw'): { readonly proxy: object; readonly traps: () => number } {
  let traps = 0;
  const handler = new Proxy({}, {
    get: (_unused, trap: keyof typeof Reflect) => (...args: unknown[]) => {
      traps += 1;
      if (answer === 'throw') throw new Error('trap');
      return (Reflect[trap] as (...values: unknown[]) => unknown)(...args);
    },
  });
  return { proxy: new Proxy(target, handler), traps: () => traps };
}

describe('conductor branch helpers', () => {
  it('accepts safe conductor branches and extracts resumedRunIdFromBranch', () => {
    // The spelling a conducted run gives its branch: the prefix and the 30-character run id.
    for (const runId of ['run-01MB2ZK7Q9W4E8R6T5Y3VNHJGX', 'run-7ZZZZZZZZZZZZZZZZZZZZZZZZZ', RUN_ID]) {
      const branch = `fleet/${runId}`;
      expect(branch).toHaveLength(36);
      expect(LANE_RUN_BRANCH_PATTERN.test(branch)).toBe(true);
      expect(isSafeConductorBranch(branch)).toBe(true);
      expect(resumedRunIdFromBranch(branch)).toBe(runId);
    }

    // Safe branches that name no run, at both length bounds.
    for (const branch of ['fleet/a', 'fleet/topic-1', 'fleet/feature/thing', 'fleet/123abc', 'fleet/a.b/c.locked/d', `fleet/${'a'.repeat(194)}`]) {
      expect(isSafeConductorBranch(branch), branch).toBe(true);
      expect(resumedRunIdFromBranch(branch), branch).toBeUndefined();
    }

    // Near misses of a run branch, and values that are no string, name no run.
    for (const value of [
      RUN_ID, `fleet/${RUN_ID}0`, `fleet/${RUN_ID}\n`, `fleet/${RUN_ID}-c1`, `fleet/${RUN_ID.slice(0, -1)}`,
      `fleet/${RUN_ID.toLowerCase()}`, `x/fleet/${RUN_ID}`, 'fleet/run-81JB000000000000000000000A', 42, null, undefined, [`fleet/${RUN_ID}`],
    ]) {
      expect(resumedRunIdFromBranch(value), String(value)).toBeUndefined();
    }
  });

  it('refuses unsafe, non-conductor, overlong, and secret-shaped branch names', () => {
    expect(isSafeConductorBranch('fleet/topic-1')).toBe(true);
    const unsafe: unknown[] = [
      '', 'fleet/', 'feature/x', 'FLEET/x', 'refs/heads/fleet/x', 'fleetx/topic',
      `${CONDUCTOR_BRANCH_PREFIX}${'a'.repeat(195)}`, `${CONDUCTOR_BRANCH_PREFIX}${'a'.repeat(1_000_000)}`,
      'fleet/../x', 'fleet/a..b', 'fleet/x/', 'fleet/.hidden', 'fleet/a/.b', 'fleet/a.', 'fleet/a.lock', 'fleet/a.lock/b', 'fleet/.lock/b', 'fleet//x', 'fleet/a//b', 'fleet/123',
      'fleet/a@{b', 'fleet/a\\b', 'fleet/a b', 'fleet/a\tb', 'fleet/a\nb', 'fleet/a\n', 'fleet/a\u0000b', 'fleet/a\u007fb',
      `fleet/gh${'p_'}${'A'.repeat(30)}`,
      // Known only to the wider pattern list.
      `fleet/github${'_pat_'}${'A'.repeat(24)}`,
      null, undefined, 42, true, {}, [], ['fleet/topic-1'], new String('fleet/topic-1'),
    ];
    for (const branch of unsafe) {
      expect(isSafeConductorBranch(branch), String(branch).slice(0, 60)).toBe(false);
    }
    const hostile = countingProxy({}, 'throw');
    expect(isSafeConductorBranch(hostile.proxy)).toBe(false);
    expect(hostile.traps()).toBe(0);
  });
});

describe('start-resume keys', () => {
  it('round-trips valid start-resume keys and leaves them out of pending intents', () => {
    for (let ordinal = 0; ordinal <= 15; ordinal += 1) {
      const key = `start-resume/${DIGEST}@${HEAD12}/${ordinal}`;
      expect(laneRunStartResumeKey(DIGEST, HEAD12, ordinal)).toEqual({ ok: true, key });
      expect(parseLaneRunKey(key)).toEqual({ kind: 'start-resume', branchDigest12: DIGEST, head12: HEAD12, ordinal });
    }

    const start = entry() as unknown as LaneRunJournalEntryRecord;
    const gate = entry({ entryId: '01JB0000000000000000000001', key: GATE_KEY }) as unknown as LaneRunJournalEntryRecord;
    expect(laneRunJournalPendingIntent([start], RUN_ID)).toBeNull();
    // A step intent beside it is still the pending one, in either order.
    const pending = { key: GATE_KEY, step: 'gate', reconciliation: 'unread' };
    expect(laneRunJournalPendingIntent([start, gate], RUN_ID)).toEqual(pending);
    expect(laneRunJournalPendingIntent([gate, start], RUN_ID)).toEqual(pending);
  });

  it('refuses invalid digests and out-of-range ordinals for start-resume keys', () => {
    expect(laneRunStartResumeKey(DIGEST, HEAD12, 15).ok).toBe(true);
    for (const digest of [
      '', 'abc', DIGEST.slice(1), `${DIGEST}0`, `${DIGEST}\n`, DIGEST.toUpperCase(), 'g1b2c3d4e5f6', null, undefined, 42, true, {}, [DIGEST],
    ]) {
      expect(laneRunStartResumeKey(digest as string, HEAD12, 0)).toMatchObject({ ok: false, error: expect.stringContaining('branch digest') });
      expect(laneRunStartResumeKey(DIGEST, digest as string, 0)).toMatchObject({ ok: false, error: expect.stringContaining('key head') });
    }
    for (const ordinal of [-1, 16, 1.5, -0, Number.NaN, Infinity, -Infinity, '1', null, undefined, true, {}]) {
      expect(laneRunStartResumeKey(DIGEST, HEAD12, ordinal as number)).toMatchObject({ ok: false, error: expect.stringContaining('ordinal') });
    }

    const head = `start-resume/${DIGEST}@${HEAD12}`;
    expect(parseLaneRunKey(`${head}/15`)).not.toBeNull();
    for (const key of [
      `${head}/-1`, `${head}/-0`, `${head}/16`, `${head}/00`, `${head}/01`, `${head}/015`, `${head}/1.0`, `${head}/1e1`, `${head}/0x1`,
      `${head}/ 1`, `${head}/`, head, `${head}/0/extra`, `${head}@x/0`,
      `start-resume/${DIGEST}@@${HEAD12}/0`, `start-resume/${DIGEST}${HEAD12}/0`, `start-resume/@${HEAD12}/0`,
      `start-resume/${DIGEST.toUpperCase()}@${HEAD12}/0`, `start-resume/${DIGEST}@${HEAD12.toUpperCase()}/0`,
      `Start-resume/${DIGEST}@${HEAD12}/0`, `${head}/${'9'.repeat(300)}`, `start-resume/${'a'.repeat(100_000)}@${HEAD12}/0`,
      'x'.repeat(LANE_RUN_KEY_MAX_LENGTH + 1), null, undefined, 42, true, {}, [], [START_KEY],
    ]) {
      expect(parseLaneRunKey(key), String(key).slice(0, 60)).toBeNull();
    }
    const hostile = countingProxy({}, 'throw');
    expect(parseLaneRunKey(hostile.proxy)).toBeNull();
    expect(hostile.traps()).toBe(0);
  });
});

describe('start-resume journal entries', () => {
  it('requires a canonical runId on start-resume journal entries and keeps them non-pending', () => {
    const read = readLaneRunJournalEntryRecord(entry());
    expect(read).toEqual({ ok: true, record: { ...entry(), schemaVersion: 1 } });
    if (!read.ok) return;
    expect(laneRunJournalPendingIntent([read.record], RUN_ID)).toBeNull();
    expect(prepareLaneRunJournalAppend([], entry())).toEqual({ ok: true, entry: entry() });
    expect(prepareLaneRunJournalAppend([read.record], entry({ entryId: '01JB0000000000000000000001' }))).toMatchObject({
      ok: false, reason: 'duplicate-key',
    });

    for (const runId of [null, undefined, 42, true, '', 'not-a-run-id', RUN_ID.toLowerCase(), `${RUN_ID}0`]) {
      expect(readLaneRunJournalEntryRecord(entry({ runId })), String(runId)).toEqual(MALFORMED);
      expect(prepareLaneRunJournalAppend([], entry({ runId })), String(runId)).toEqual({
        ok: false, reason: 'invalid-entry', detail: 'LaneRunJournal runId does not match its key',
      });
    }
    // A key whose run may be open keeps reading without one.
    expect(readLaneRunJournalEntry(entry({ key: `request/${ENTRY_ID}`, runId: null })).ok).toBe(true);
  });

  it('refuses hostile start-resume journal entries', () => {
    const viaSnapshot = (input: unknown) => readLaneRunJournalEntryRecord(snapshotLiveJournalEntry(input, types.isProxy));
    // Positive control for both ways in: a constant refusal cannot pass.
    expect(readLaneRunJournalEntryRecord(entry()).ok).toBe(true);
    expect(viaSnapshot(entry())).toEqual(readLaneRunJournalEntryRecord(entry()));

    let getterRuns = 0;
    const withGetter = (field: string) => Object.defineProperty(entry(), field, {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('getter');
      },
    });
    const withKey = (key: string) => Object.defineProperty(entry(), key, { value: 'x', enumerable: true });
    const sparse: unknown[] = [entry()];
    sparse.length = 2;
    const wide = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`extra-${index}`, index]));
    const hostile: readonly unknown[] = [
      null, undefined, 42, 'entry', true, [], [entry()], sparse, sparse[1], () => entry(), Object.create(entry()),
      entry({ key: 42 }), entry({ version: '1' }), entry({ recordedAtIso: 7 }),
      withGetter('key'), withGetter('runId'), withGetter('schemaVersion'),
      withKey('__proto__'), withKey('constructor'), withKey('prototype'),
      entry(wide), entry({ [Symbol('extra')]: 1 }),
    ];
    for (const [index, input] of hostile.entries()) {
      expect(readLaneRunJournalEntryRecord(input), `stored ${index}`).toEqual(MALFORMED);
      expect(viaSnapshot(input), `live ${index}`).toEqual(MALFORMED);
    }
    expect(getterRuns).toBe(0);
  });

  it('refuses an array-like entry without walking the length it claims, and a carry past its path bound', () => {
    for (const length of [1, 1e15, Number.MAX_SAFE_INTEGER]) {
      let reads = 0;
      const arrayLike = new Proxy({ 0: entry(), length }, {
        getOwnPropertyDescriptor(target, property) {
          reads += 1;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
      });
      // Read as stored, the cost is that of its two real keys, whatever `length` says.
      expect(readLaneRunJournalEntryRecord(arrayLike)).toEqual(MALFORMED);
      expect(reads).toBeLessThanOrEqual(3);
      expect(readLaneRunJournalEntryRecord({ ...entry(), length })).toEqual(MALFORMED);
    }
    // A real array is refused past the longest list an entry may carry, and only there.
    expect(snapshotLiveJournalEntry(entry({ carry: carry(RECEIPT_CARRY_MAX_PATHS) }), types.isProxy)).not.toBeNull();
    expect(snapshotLiveJournalEntry(entry({ carry: carry(RECEIPT_CARRY_MAX_PATHS + 1) }), types.isProxy)).toBeNull();
  });
});

describe('snapshotLiveJournalEntry', () => {
  it('refuses a Proxy anywhere in the entry before one of its traps runs', () => {
    for (const answer of ['forward', 'throw'] as const) {
      const whole = countingProxy(entry(), answer);
      expect(snapshotLiveJournalEntry(whole.proxy, types.isProxy)).toBeNull();
      expect(whole.traps()).toBe(0);
      for (const field of ['carry', 'gateFailure']) {
        const nested = countingProxy(field === 'carry' ? carry(1) : GATE_FAILURE, answer);
        expect(snapshotLiveJournalEntry(entry({ [field]: nested.proxy }), types.isProxy)).toBeNull();
        expect(nested.traps()).toBe(0);
      }
    }
    // The same entry without a Proxy is copied: the refusal is the detector's.
    expect(snapshotLiveJournalEntry(entry({ carry: carry(1) }), types.isProxy)).toEqual(entry({ carry: carry(1) }));
  });

  it('refuses every entry when the detector is missing, throws or gives no plain answer', () => {
    for (const detector of [undefined, null, true, {}, () => undefined, () => { throw new Error('detector'); }]) {
      expect(snapshotLiveJournalEntry(entry(), detector as never)).toBeNull();
    }
    expect(snapshotLiveJournalEntry(entry(), types.isProxy)).not.toBeNull();
  });

  it('gives a copy that later changes of the caller do not reach', () => {
    const live = entry({ carry: carry(1) });
    const copy = snapshotLiveJournalEntry(live, types.isProxy);
    live.runId = null;
    ((live.carry as Record<string, unknown>).changedPaths as string[])[0] = 'other';
    expect(copy).toEqual(entry({ carry: carry(1) }));
    expect(Object.isFrozen(copy)).toBe(true);
  });

  it('accepts the largest entries the entry rules accept', () => {
    const changedPaths = Array.from({ length: RECEIPT_CARRY_MAX_PATHS }, () => 'p'.repeat(4096));
    const widest = { ...carry(0), attemptId: 'a'.repeat(256), changedPaths };
    const premerge = entry({ key: keyOf(laneRunPremergeKey(RUN_ID, 0, HEAD12)), schemaVersion: 1, digest: null, carry: widest, mintedId: 'm'.repeat(256) });
    const failed = entry({
      key: GATE_KEY, kind: 'result', outcome: 'completed', reasonCode: 'gate-failed', detail: `chain/${'a'.repeat(40)}`, gateFailure: GATE_FAILURE,
      reasonKind: null, linkedId: null, grantId: 'g'.repeat(256),
    });
    for (const input of [premerge, failed]) {
      const direct = readLaneRunJournalEntry(input);
      expect(direct.ok).toBe(true);
      expect(readLaneRunJournalEntry(snapshotLiveJournalEntry(input, types.isProxy))).toEqual(direct);
    }
  });
});

describe('stored entries', () => {
  it('reads each stored shape of the former release to the same record', () => {
    const legacy = entry({ key: GATE_KEY });
    delete legacy.detail;
    const longDetail = `chain/${'a'.repeat(40)}`;
    const shapes: readonly (readonly [Record<string, unknown>, Record<string, unknown>])[] = [
      [legacy, { detail: null }],
      [entry({ key: GATE_KEY, schemaVersion: 1 }), {}],
      [entry({ key: GATE_KEY, recordedAtIso: '2026-10-27T12:00:00+02:00' }), { recordedAtIso: '2026-10-27T10:00:00.000Z' }],
      [entry({ key: `request/${ENTRY_ID}`, runId: null, digest: 'f'.repeat(64) }), {}],
      [entry({ key: `merge/${DIGEST}/42/${HEAD12}/merge-pr`, runId: null, mintedId: 'm-1' }), {}],
      [entry({ key: `${RUN_ID}/stop@cli`, mode: 'graceful', expectedRevision: 3 }), {}],
      [entry({ key: `${RUN_ID}/park/1/resume@cli`, expectedRevision: 3 }), {}],
      [entry({ key: null, kind: 'conduct', state: 'gating' }), {}],
      [entry({ key: null, kind: 'conduct', state: 'fixing', mode: 'commit-pending' }), {}],
      [entry({ key: GATE_KEY, kind: 'result', outcome: 'refused', reasonCode: 'x', detail: longDetail, reasonKind: 'policy', linkedId: 'l-1' }), {}],
      [entry({ key: GATE_KEY, kind: 'result', outcome: 'completed', reasonCode: 'gate-failed', gateFailure: GATE_FAILURE }), {}],
      // More changed paths than any small array bound would let through.
      [entry({ key: keyOf(laneRunPremergeKey(RUN_ID, 0, HEAD12)), carry: carry(1_500) }), {}],
    ];
    for (const [stored, normalised] of shapes) {
      const parsed = JSON.parse(JSON.stringify(stored)) as unknown;
      expect(readLaneRunJournalEntry(parsed), String(stored.key)).toEqual({ ok: true, entry: { ...stored, ...normalised } });
      expect(readLaneRunJournalEntryRecord(parsed), String(stored.key)).toEqual({
        ok: true, record: { ...stored, ...normalised, schemaVersion: 1 },
      });
    }
  });
});
