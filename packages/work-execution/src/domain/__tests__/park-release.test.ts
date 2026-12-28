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
  const entry = (detail: string | null, id: string, recordedAtIso: string) => ({ action: 'collect', status: 'completed', detail, id, recordedAtIso });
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

  it('reads the claims of one intent in try order and refuses a corrupt or misnamed claim', () => {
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
    expect(worktreeRecreateFinishClaimsOf([{ ...first, id: intentId + ':finish:9' }], intent)).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
    expect(worktreeRecreateFinishClaimsOf([{ ...first, recordedAtIso: 'unreadable' }], intent)).toEqual({
      kind: 'refused',
      reason: 'unreadable-time',
    });
    const other = { ...fact, headSha: 'b'.repeat(40) };
    expect(worktreeRecreateFinishClaimsOf([entry(formatWorktreeRecreateFinishDetail(1, other) as string, intentId + ':finish:1', first.recordedAtIso)], intent)).toEqual({
      kind: 'refused',
      reason: 'record-malformed',
    });
  });

  it('ignores a valid finish claim that belongs to an older recreate intent', () => {
    const older = { ...fact, headSha: 'b'.repeat(40), releasedAtIso: '2026-12-11T10:00:00.000Z' };
    const olderIntentId = older.attemptId + ':collect:worktree-recreate:intent:older';
    const olderClaim = entry(
      formatWorktreeRecreateFinishDetail(1, older) as string,
      olderIntentId + ':finish:1',
      '2026-12-11T10:30:00.000Z',
    );
    const mine = entry(claimDetail(1), intentId + ':finish:1', '2026-12-11T12:00:00.000Z');
    expect(worktreeRecreateFinishClaimsOf([olderClaim, mine], intent)).toEqual({
      kind: 'found',
      claims: [{ tryNumber: 1, entryId: intentId + ':finish:1', recordedAtIso: '2026-12-11T12:00:00.000Z' }],
    });
    expect(worktreeRecreateFinishClaimsOf([olderClaim], intent)).toEqual({ kind: 'none' });
  });

  it('refuses a claim whose entry id is missing or is not a string', () => {
    const first = entry(claimDetail(1), intentId + ':finish:1', '2026-12-11T12:00:00.000Z');
    for (const id of [undefined, null, 7, '', { id: 'x' }]) {
      expect(worktreeRecreateFinishClaimsOf([{ ...first, id }], intent)).toEqual({
        kind: 'refused',
        reason: 'record-malformed',
      });
    }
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
