/**
 * The pure rules of releasing a parked run's worktree. Every refusal
 * is a typed result (never a throw); each acceptance test is paired with the
 * rejection that would pass if the check were a constant.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  PARK_RELEASE_DEFAULT_GRACE_MINUTES,
  PARK_RELEASE_DEFAULT_MAX_RELEASES,
  checkParkReleaseGrace,
  formatWorktreeRecreateDetail,
  formatWorktreeRecreateFinishDetail,
  formatWorktreeReleasedDetail,
  isSafeParkBranchName,
  isZonedInstant,
  openWorktreeRecreateIntentOf,
  parkReleaseBranchFor,
  parseParkReleaseConfig,
  parseWorktreeRecreateDetail,
  parseWorktreeRecreateFinishDetail,
  parseWorktreeReleasedDetail,
  unfinishedWorktreeRecreateOf,
  worktreeRecreateFinishClaimsOf,
  worktreeRecreateStateOfItems,
} from '../park-release.js';
import type { WorktreeReleasedFact } from '../park-release.js';

const isProxy = types.isProxy;
const INVALID = { ok: false, reason: 'invalid-input' };
const NOW = '2026-12-11T12:00:00.000Z';

describe('parseParkReleaseConfig', () => {
  it('reads a dry-run request and defaults the grace to 30 minutes, no clock and the release cap', () => {
    expect(parseParkReleaseConfig({ dryRun: true }, isProxy)).toEqual({
      ok: true,
      graceMinutes: PARK_RELEASE_DEFAULT_GRACE_MINUTES,
      nowIso: null,
      dryRun: true,
      maxReleases: PARK_RELEASE_DEFAULT_MAX_RELEASES,
      deadlineAtMs: null,
      maxExamined: 256,
    });
    expect(PARK_RELEASE_DEFAULT_GRACE_MINUTES).toBe(30);
  });

  it('keeps explicit values at the bounds and refuses values just outside them', () => {
    expect(parseParkReleaseConfig({ dryRun: false, graceMinutes: 1, nowIso: NOW, maxReleases: 256 }, isProxy)).toEqual({
      ok: true,
      graceMinutes: 1,
      nowIso: NOW,
      dryRun: false,
      maxReleases: 256,
      deadlineAtMs: null,
      maxExamined: 256,
    });
    expect(parseParkReleaseConfig({ dryRun: false, graceMinutes: 10_080 }, isProxy)).toMatchObject({ ok: true, graceMinutes: 10_080 });
    for (const graceMinutes of [0, -1, 1.5, 10_081, Number.NaN, Number.POSITIVE_INFINITY, '30', null]) {
      expect(parseParkReleaseConfig({ dryRun: false, graceMinutes }, isProxy)).toEqual(INVALID);
    }
    for (const maxReleases of [0, 257, 1.5, '8', null]) {
      expect(parseParkReleaseConfig({ dryRun: false, maxReleases }, isProxy)).toEqual(INVALID);
    }
    expect(parseParkReleaseConfig({ dryRun: false, deadlineAtMs: 1_800_000_000_000 }, isProxy)).toMatchObject({ ok: true, deadlineAtMs: 1_800_000_000_000 });
    for (const deadlineAtMs of [0, -1, 1.5, '1', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseParkReleaseConfig({ dryRun: false, deadlineAtMs }, isProxy)).toEqual(INVALID);
    }
    expect(parseParkReleaseConfig({ dryRun: false, maxExamined: 4096 }, isProxy)).toMatchObject({ ok: true, maxExamined: 4096 });
    for (const maxExamined of [0, 4097, 1.5, '8', null]) {
      expect(parseParkReleaseConfig({ dryRun: false, maxExamined }, isProxy)).toEqual(INVALID);
    }
    for (const nowIso of ['yesterday', '2026-12-11', 12, null, '2026-12-11T12:00:00']) {
      expect(parseParkReleaseConfig({ dryRun: false, nowIso }, isProxy)).toEqual(INVALID);
    }
  });

  it('refuses null, undefined, primitives and arrays with a typed result', () => {
    for (const input of [null, undefined, 'x', 7, true, [], [{ dryRun: true }]]) {
      expect(parseParkReleaseConfig(input, isProxy)).toEqual(INVALID);
    }
  });

  it('refuses a missing or non-boolean dryRun and an unknown key', () => {
    expect(parseParkReleaseConfig({}, isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig({ dryRun: 'true' }, isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig({ dryRun: 1 }, isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig({ dryRun: true, force: true }, isProxy)).toEqual(INVALID);
  });

  it('refuses a Proxy, a throwing getter, a non-plain object and polluting keys', () => {
    expect(parseParkReleaseConfig(new Proxy({ dryRun: true }, {}), isProxy)).toEqual(INVALID);
    const throwing = {
      dryRun: true,
      get graceMinutes(): number {
        throw new Error('boom');
      },
    };
    expect(parseParkReleaseConfig(throwing, isProxy)).toEqual(INVALID);
    class Custom {
      dryRun = true;
    }
    expect(parseParkReleaseConfig(new Custom(), isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig(JSON.parse('{"dryRun":true,"__proto__":{"graceMinutes":1}}'), isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig({ dryRun: true, constructor: 1 }, isProxy)).toEqual(INVALID);
    expect(parseParkReleaseConfig({ dryRun: true, prototype: 1 }, isProxy)).toEqual(INVALID);
  });

  it('refuses an array-like with a lying length before reading it and a sparse array', () => {
    const lying = Object.assign(new Array(2 ** 31), { dryRun: true });
    expect(parseParkReleaseConfig(lying, isProxy)).toEqual(INVALID);
    // eslint-disable-next-line no-sparse-arrays
    expect(parseParkReleaseConfig([, 1], isProxy)).toEqual(INVALID);
  });

  it('refuses when the detector is not a function or throws', () => {
    expect(parseParkReleaseConfig({ dryRun: true }, undefined as never)).toEqual(INVALID);
    expect(
      parseParkReleaseConfig({ dryRun: true }, () => {
        throw new Error('boom');
      }),
    ).toEqual(INVALID);
  });
});

describe('checkParkReleaseGrace', () => {
  const parked = '2026-12-11T11:30:00.000Z';

  it('is elapsed exactly at the boundary and not one millisecond before', () => {
    expect(checkParkReleaseGrace(parked, NOW, 30)).toEqual({ ok: true, elapsed: true });
    expect(checkParkReleaseGrace(parked, '2026-12-11T11:59:59.999Z', 30)).toEqual({ ok: true, elapsed: false });
  });

  it('is within grace when the park is recent and elapsed when the grace is shorter', () => {
    expect(checkParkReleaseGrace('2026-12-11T11:59:00.000Z', NOW, 30)).toEqual({ ok: true, elapsed: false });
    expect(checkParkReleaseGrace('2026-12-11T11:59:00.000Z', NOW, 1)).toEqual({ ok: true, elapsed: true });
  });

  it('honours zone offsets', () => {
    expect(checkParkReleaseGrace('2026-12-11T06:00:00-05:00', NOW, 30)).toEqual({ ok: true, elapsed: true });
    expect(checkParkReleaseGrace('2026-12-11T07:00:00-05:00', NOW, 30)).toEqual({ ok: true, elapsed: false });
  });

  it('refuses a malformed instant or grace instead of reading it as elapsed', () => {
    expect(checkParkReleaseGrace('not a date', NOW, 30)).toEqual(INVALID);
    expect(checkParkReleaseGrace(parked, 'not a date', 30)).toEqual(INVALID);
    expect(checkParkReleaseGrace(null, NOW, 30)).toEqual(INVALID);
    expect(checkParkReleaseGrace(parked, undefined, 30)).toEqual(INVALID);
    expect(checkParkReleaseGrace(parked, NOW, 0)).toEqual(INVALID);
    expect(checkParkReleaseGrace(parked, NOW, 10_081)).toEqual(INVALID);
    expect(checkParkReleaseGrace(parked, NOW, '30')).toEqual(INVALID);
    expect(checkParkReleaseGrace(Date.parse(parked), NOW, 30)).toEqual(INVALID);
  });
});

describe('parkReleaseBranchFor and isSafeParkBranchName', () => {
  it('defaults to fleet/<runId> and accepts the recorded branch', () => {
    expect(parkReleaseBranchFor('run-1', undefined)).toEqual({ ok: true, branchName: 'fleet/run-1' });
    expect(parkReleaseBranchFor('run-1', 'fleet/other')).toEqual({ ok: true, branchName: 'fleet/other' });
  });

  it('refuses a branch name that could be read as an option, a traversal or a lock file', () => {
    for (const bad of ['', '-x', '--force', 'a..b', 'a b', 'a/', '/a', 'a//b', 'x.lock', 'a/b.lock/c', 'a\nb', 'refs/heads/x:y', 'a~1', 'a^b', 5, null]) {
      expect(isSafeParkBranchName(bad)).toBe(false);
      expect(parkReleaseBranchFor('run-1', bad)).toEqual(INVALID);
    }
    expect(parkReleaseBranchFor(7, undefined)).toEqual(INVALID);
    expect(isSafeParkBranchName('fleet/run-01JB0')).toBe(true);
  });
});

describe('worktree-released detail', () => {
  const fact: WorktreeReleasedFact = {
    runId: 'run-01JB000000000000000000000A',
    attemptId: 'attempt-1',
    worktreePath: '/srv/fleet/worktrees/a b',
    branchName: 'fleet/run-01JB000000000000000000000A',
    headSha: 'a'.repeat(40),
    patchPath: '/srv/fleet/worktrees/a b.attempt-1.park.patch',
    releasedAtIso: NOW,
  };

  it('round-trips a fact with a patch and one without', () => {
    const detail = formatWorktreeReleasedDetail(fact);
    expect(detail).toMatch(/^worktree-released\/v1 /);
    expect(parseWorktreeReleasedDetail(detail)).toEqual(fact);
    const clean = { ...fact, patchPath: null };
    expect(parseWorktreeReleasedDetail(formatWorktreeReleasedDetail(clean))).toEqual(clean);
  });

  it('refuses to format an invalid fact and to read an unknown version or a tampered field', () => {
    expect(formatWorktreeReleasedDetail({ ...fact, headSha: 'nope' })).toBeNull();
    expect(formatWorktreeReleasedDetail({ ...fact, worktreePath: 'relative' })).toBeNull();
    expect(formatWorktreeReleasedDetail({ ...fact, branchName: '--force' })).toBeNull();
    expect(formatWorktreeReleasedDetail({ ...fact, worktreePath: '/a\nb' })).toBeNull();
    const detail = formatWorktreeReleasedDetail(fact) as string;
    expect(parseWorktreeReleasedDetail(detail.replace('/v1', '/v2'))).toBeNull();
    expect(parseWorktreeReleasedDetail(detail.replace('headSha=', 'head='))).toBeNull();
    expect(parseWorktreeReleasedDetail(detail + ' extra=1')).toBeNull();
    expect(parseWorktreeReleasedDetail(detail.replace('a'.repeat(40), 'z'.repeat(40)))).toBeNull();
    expect(parseWorktreeReleasedDetail(detail.replace('%2F', '%ZZ'))).toBeNull();
    for (const raw of [null, undefined, 5, {}, '', 'worktree-released/v1']) {
      expect(parseWorktreeReleasedDetail(raw)).toBeNull();
    }
  });
});

describe('open recreate intent and finish claims', () => {
  const fact: WorktreeReleasedFact = {
    runId: 'run-01JB000000000000000000000A',
    attemptId: 'attempt-1',
    worktreePath: '/srv/fleet/worktrees/a b',
    branchName: 'fleet/run-01JB000000000000000000000A',
    headSha: 'a'.repeat(40),
    patchPath: '/srv/fleet/worktrees/a b.attempt-1.park.patch',
    releasedAtIso: NOW,
  };
  const intentId = fact.attemptId + ':collect:worktree-recreate:intent:1';
  const intentAt = '2026-12-11T11:00:00.000Z';
  const entry = (detail: string | null, id: string, recordedAtIso: string) => ({
    id,
    attemptId: fact.attemptId,
    workOrderId: 'wo-1',
    action: 'collect',
    baseCommit: 'c'.repeat(40),
    recordedAtIso,
    status: 'completed',
    sessionId: null,
    detail,
  });
  const intentDetail = formatWorktreeRecreateDetail('intent', fact) as string;
  const completedDetail = formatWorktreeRecreateDetail('completed', fact) as string;
  const claimDetail = (n: number) => formatWorktreeRecreateFinishDetail(n, fact) as string;
  const intent = {
    record: parseWorktreeRecreateDetail(intentDetail)!,
    entryId: intentId,
    recordedAtIso: intentAt,
  };

  it('round-trips a finish claim detail and refuses invalid tries, versions and fields', () => {
    for (const n of [1, 2, 3]) {
      expect(parseWorktreeRecreateFinishDetail(claimDetail(n))).toEqual({
        tryNumber: n,
        runId: fact.runId,
        attemptId: fact.attemptId,
        worktreePath: fact.worktreePath,
        headSha: fact.headSha,
        releasedAtIso: fact.releasedAtIso,
      });
    }
    expect(formatWorktreeRecreateFinishDetail(0, fact)).toBeNull();
    expect(formatWorktreeRecreateFinishDetail(4, fact)).toBeNull();
    expect(formatWorktreeRecreateFinishDetail(1, { ...fact, headSha: 'nope' })).toBeNull();
    expect(parseWorktreeRecreateFinishDetail(claimDetail(1).replace('/v1', '/v2'))).toBeNull();
    expect(parseWorktreeRecreateFinishDetail(claimDetail(1).replace('try=1', 'try=01'))).toBeNull();
    expect(parseWorktreeRecreateFinishDetail(claimDetail(1) + ' extra=1')).toBeNull();
  });

  it('returns the one open intent with its entry id and time, or none when completed', () => {
    const items = [entry(intentDetail, intentId, intentAt)];
    expect(openWorktreeRecreateIntentOf(items, fact.runId)).toEqual({ kind: 'found', intent });
    expect(unfinishedWorktreeRecreateOf(items, fact.runId)).toBe(true);
    const done = [...items, entry(completedDetail, fact.attemptId + ':collect:worktree-recreate:completed:1', NOW)];
    expect(openWorktreeRecreateIntentOf(done, fact.runId)).toEqual({ kind: 'none' });
    expect(unfinishedWorktreeRecreateOf(done, fact.runId)).toBe(false);
    expect(openWorktreeRecreateIntentOf([], fact.runId)).toEqual({ kind: 'none' });
  });

  it('refuses a completed collect with a recreate completion id or non-string detail as record-malformed', () => {
    const completionId = fact.attemptId + ':collect:worktree-recreate:completed:1';
    for (const read of [
      openWorktreeRecreateIntentOf([entry(null, completionId, NOW)], fact.runId),
      openWorktreeRecreateIntentOf([entry('collected', completionId, NOW)], fact.runId),
      openWorktreeRecreateIntentOf([{ ...entry(null, completionId, NOW), detail: undefined }], fact.runId),
      openWorktreeRecreateIntentOf([entry(completedDetail.replace('/v1', '/v2'), 'collect-1', NOW)], fact.runId),
      openWorktreeRecreateIntentOf([{ ...entry(null, completionId, NOW), detail: 7 }], fact.runId),
      openWorktreeRecreateIntentOf([{ ...entry(null, completionId, NOW), detail: {} }], fact.runId),
      openWorktreeRecreateIntentOf([entry(intentDetail, completionId, NOW)], fact.runId),
      openWorktreeRecreateIntentOf([entry('worktree-recreate/v1', completionId, NOW)], fact.runId),
      openWorktreeRecreateIntentOf([entry(completedDetail.replace('/v1', '/v2'), completionId, NOW)], fact.runId),
      openWorktreeRecreateIntentOf([{ ...entry(intentDetail, intentId, intentAt), detail: 7 }], fact.runId),
    ]) {
      expect(read).toEqual({ kind: 'refused', reason: 'record-malformed' });
    }
    expect(unfinishedWorktreeRecreateOf([entry(null, completionId, NOW)], fact.runId)).toBe('refused');
    expect(unfinishedWorktreeRecreateOf([{ ...entry(intentDetail, intentId, intentAt), detail: 7 }], fact.runId)).toBe('refused');
    const stateFact = { ...fact };
    const journal = [entry(null, completionId, NOW)];
    expect(unfinishedWorktreeRecreateOf(journal, fact.runId)).toBe('refused');
    expect(worktreeRecreateStateOfItems(journal, stateFact)).toBe('refused');
    expect(worktreeRecreateFinishClaimsOf(journal, intent)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    // Ordinary completed collect entries with no recreate detail stay skipped.
    for (const filler of [entry(null, 'collect-1', NOW), entry('collected', 'filler-0', NOW)]) {
      expect(openWorktreeRecreateIntentOf([filler], fact.runId)).toEqual({ kind: 'none' });
      expect(worktreeRecreateFinishClaimsOf([filler], intent)).toEqual({ kind: 'none' });
    }
  });

  it('refuses two open intents, an unreadable entry time and a corrupt record', () => {
    const second = { ...fact, releasedAtIso: '2026-12-11T11:30:00.000Z' };
    const secondDetail = formatWorktreeRecreateDetail('intent', second) as string;
    expect(openWorktreeRecreateIntentOf([entry(intentDetail, intentId, intentAt), entry(secondDetail, intentId + 'b', intentAt)], fact.runId)).toEqual({
      kind: 'refused',
      reason: 'two-open',
    });
    expect(openWorktreeRecreateIntentOf([entry(intentDetail, intentId, 'unreadable')], fact.runId)).toEqual({
      kind: 'refused',
      reason: 'unreadable-time',
    });
    expect(openWorktreeRecreateIntentOf([entry('worktree-recreate/v1 runId=broken', intentId, intentAt)], fact.runId)).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
    expect(unfinishedWorktreeRecreateOf([entry('worktree-recreate/v1 runId=broken', intentId, intentAt)], fact.runId)).toBe('refused');
  });

  it('reads the claims of one intent in try order', () => {
    expect(worktreeRecreateFinishClaimsOf([entry(intentDetail, intentId, intentAt)], intent)).toEqual({ kind: 'none' });
    const first = entry(claimDetail(1), intentId + ':finish:1', '2026-12-11T12:00:00.000Z');
    const second = entry(claimDetail(2), intentId + ':finish:2', '2026-12-11T13:00:00.000Z');
    expect(worktreeRecreateFinishClaimsOf([second, first], intent)).toEqual({
      kind: 'found',
      claims: [
        { tryNumber: 1, entryId: intentId + ':finish:1', recordedAtIso: '2026-12-11T12:00:00.000Z' },
        { tryNumber: 2, entryId: intentId + ':finish:2', recordedAtIso: '2026-12-11T13:00:00.000Z' },
      ],
    });
  });

  describe('decides for every journal entry whether it counts, is skipped or refuses the record', () => {
    const at = '2026-12-11T12:00:00.000Z';
    const olderFact = { ...fact, headSha: 'b'.repeat(40), releasedAtIso: '2026-12-11T10:00:00.000Z' };
    const otherRunFact = { ...olderFact, runId: 'run-01JB000000000000000000000B' };
    const olderId = fact.attemptId + ':collect:worktree-recreate:intent:older';
    const otherRunId = fact.attemptId + ':collect:worktree-recreate:intent:other-run';
    const intents = [
      entry(formatWorktreeRecreateDetail('intent', olderFact), olderId, '2026-12-11T10:01:00.000Z'),
      entry(formatWorktreeRecreateDetail('intent', otherRunFact), otherRunId, '2026-12-11T10:01:00.000Z'),
      entry(intentDetail, intentId, intentAt),
    ];
    const claim = (n = 1, time = at) => entry(claimDetail(n), intentId + ':finish:' + String(n), time);
    const claimOf = (other: WorktreeReleasedFact, id: string) => entry(formatWorktreeRecreateFinishDetail(1, other), id, at);
    const without = (key: string) => Object.fromEntries(Object.entries(claim()).filter(([name]) => name !== key));
    const detailWith = (from: string, to: string) => ({ ...claim(), detail: claimDetail(1).replace(from, to) });

    it.each<[string, readonly unknown[], readonly number[]]>([
      ['one claim', [claim()], [1]],
      ['three claims, 60 minutes apart', [claim(1), claim(2, '2026-12-11T13:00:00.000Z'), claim(3, '2026-12-11T14:00:00.000Z')], [1, 2, 3]],
      ['a claim later than any clock here', [claim(1, '2099-01-01T00:00:00.000Z')], [1]],
      ['a claim in another time zone', [claim(1, '2026-12-11T07:00:00-05:00')], [1]],
    ])('counts %s', (_label, claims, tries) => {
      const read = worktreeRecreateFinishClaimsOf([...intents, ...claims], intent);
      expect(read.kind === 'found' ? read.claims.map((one) => one.tryNumber) : read).toEqual(tries);
    });

    it.each<[string, unknown]>([
      ['a claim of an older recreate of this run', claimOf(olderFact, olderId + ':finish:1')],
      ['a claim of a recreate of another run', claimOf(otherRunFact, otherRunId + ':finish:1')],
      ['an entry of another action', { ...entry('session started', 'dispatch-1', at), action: 'dispatch' }],
      ['an entry without a detail', entry(null, 'collect-1', at)],
      ['an entry of an older release without an id', { action: 'collect', status: 'completed', detail: 'collected' }],
    ])('skips %s', (_label, other) => {
      expect(worktreeRecreateFinishClaimsOf([...intents, other], intent)).toEqual({ kind: 'none' });
      expect(worktreeRecreateFinishClaimsOf([...intents, other, claim()], intent)).toMatchObject({ kind: 'found', claims: [{ tryNumber: 1 }] });
    });

    it.each<[string, readonly unknown[]]>([
      ['an entry that is not a record', ['text']],
      ['an entry whose action is not text', [{ ...claim(), action: 7 }]],
      ['an entry whose status is missing', [without('status')]],
      ['a claim under another action', [{ ...claim(), action: 'stop' }]],
      ['a claim under another status', [{ ...claim(), status: 'ambiguous' }]],
      ['a claim id with no detail', [{ ...claim(), detail: null }]],
      ['a claim id with a detail that is not text', [{ ...claim(), detail: 7 }]],
      ['a claim id with the detail of something else', [{ ...claim(), detail: 'collected' }]],
      ['a claim tag without fields', [{ ...claim(), detail: 'worktree-recreate-finish/v1' }]],
      ['a claim of an unknown version', [detailWith('/v1', '/v2')]],
      ['a claim without its run id', [detailWith('runId=' + fact.runId + ' ', '')]],
      ['a claim with an impossible run id', [detailWith(fact.runId, '%20')]],
      ['a claim of another run under this intent', [claimOf(otherRunFact, intentId + ':finish:1')]],
      ['a claim of an older release under this intent', [claimOf(olderFact, intentId + ':finish:1')]],
      ['a claim without an entry id', [without('id')]],
      ['a claim whose entry id is null', [{ ...claim(), id: null }]],
      ['a claim whose entry id is a number', [{ ...claim(), id: 7 }]],
      ['a claim whose entry id is empty', [{ ...claim(), id: '' }]],
      ['a claim of this release under an unknown entry id', [{ ...claim(), id: 'unknown' }]],
      ['a claim of this release under an unknown intent', [{ ...claim(), id: 'unknown:finish:1' }]],
      ['a claim of this release under an older intent', [{ ...claim(), id: olderId + ':finish:1' }]],
      ['a claim of an older release under an unknown intent', [claimOf(olderFact, 'unknown:finish:1')]],
      ['a claim whose entry id names another try', [{ ...claim(), id: intentId + ':finish:2' }]],
      ['a claim without its attempt', [without('attemptId')]],
      ['a claim stored under another attempt', [{ ...claim(), attemptId: 'attempt-2' }]],
      ['a claim whose work order is not text', [{ ...claim(), workOrderId: 7 }]],
      ['a claim without a try number', [detailWith('try=1 ', '')]],
      ['a claim whose try number is not a number', [detailWith('try=1', 'try=one')]],
      ['try number 0', [detailWith('try=1', 'try=0')]],
      ['try number 4', [detailWith('try=1', 'try=4')]],
      ['the same try twice', [claim(), claim()]],
      ['the same try twice at different times', [claim(), claim(1, '2026-12-11T13:00:00.000Z')]],
      ['a second try without a first', [claim(2)]],
      ['a third try without a second', [claim(), claim(3, '2026-12-11T14:00:00.000Z')]],
      ['a claim without a time', [without('recordedAtIso')]],
      ['a claim whose time is a number', [{ ...claim(), recordedAtIso: 7 }]],
      ['a claim before its intent', [claim(1, '2026-12-11T10:00:00.000Z')]],
      ['a second try before the first', [claim(), claim(2, '2026-12-11T11:30:00.000Z')]],
      ['a second try 59 minutes after the first', [claim(), claim(2, '2026-12-11T12:59:00.000Z')]],
    ])('refuses %s', (_label, damaged) => {
      expect(worktreeRecreateFinishClaimsOf([...intents, ...damaged], intent)).toEqual({ kind: 'refused', reason: 'record-malformed' });
    });

    it.each(['unreadable', '2026-02-30T11:00:00.000Z', '2026-12-11T12:00:00.000'])('refuses the claim time %s as unreadable', (time) => {
      expect(worktreeRecreateFinishClaimsOf([...intents, claim(1, time)], intent)).toEqual({ kind: 'refused', reason: 'unreadable-time' });
    });
  });

  it('refuses a time that names a day its month does not have', () => {
    const impossible = '2026-02-30T11:00:00.000Z';
    expect(openWorktreeRecreateIntentOf([entry(intentDetail, intentId, impossible)], fact.runId)).toEqual({
      kind: 'refused',
      reason: 'unreadable-time',
    });
    expect(worktreeRecreateFinishClaimsOf([entry(claimDetail(1), intentId + ':finish:1', impossible)], intent)).toEqual({
      kind: 'refused',
      reason: 'unreadable-time',
    });
  });
});

describe('isZonedInstant', () => {
  it('accepts a real instant and refuses a day the month does not have', () => {
    expect(isZonedInstant('2026-12-11T12:00:00.000Z')).toBe(true);
    expect(isZonedInstant('2026-12-11T06:00:00-05:00')).toBe(true);
    expect(isZonedInstant('2024-02-29T12:00:00.000Z')).toBe(true);
    expect(isZonedInstant('2026-02-29T12:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-02-30T11:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-04-31T11:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-13-01T11:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-12-32T11:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-00-10T11:00:00.000Z')).toBe(false);
    expect(isZonedInstant('2026-12-00T11:00:00.000Z')).toBe(false);
  });
});
