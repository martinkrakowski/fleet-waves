// BASE1a: the pure decision to refresh a lane branch from origin/main without consuming a fix round.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { buildLaneRunStepKey } from '../lane-run-keys.js';
import {
  BASE_REFRESH_HISTORY_MAX,
  BASE_REFRESH_PATHS_MAX,
  BASE_REFRESH_REASON_CODE,
  decideBaseRefresh,
} from '../base-refresh.js';

const RUN_ID = 'run-01M63WPH4GMF2CA3NQ7JAM4HS1';
const OTHER_RUN_ID = 'run-01M63WPH4GMF2CA3NQ7JAM4HS2';
const BASE_SHA = 'a'.repeat(40);
const MAIN_SHA = 'b'.repeat(40);
const OWNED = ['packages/work-execution/src/domain/park-class.ts', 'apps/cli/src/'];

function gateInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    trigger: 'gate-failed',
    runId: RUN_ID,
    round: 1,
    runBaseSha: BASE_SHA,
    currentMainSha: MAIN_SHA,
    history: [],
    ownedPaths: OWNED,
    failingFiles: ['packages/shared/src/plain-data-snapshot.ts'],
    ...overrides,
  };
}

function resumeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    trigger: 'resume',
    runId: RUN_ID,
    round: 2,
    runBaseSha: BASE_SHA,
    currentMainSha: MAIN_SHA,
    history: [],
    parked: {
      reason: 'blocker-after-round-2',
      qualifier: null,
      parkedFrom: 'gating',
      questionId: null,
      class: 'gate-outside-owned',
    },
    ...overrides,
  };
}

function omit(input: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...input };
  delete copy[key];
  return copy;
}

function refreshEntry(runId: string, round: number): Record<string, unknown> {
  const built = buildLaneRunStepKey({
    runId,
    round,
    step: 'gate',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: 'c'.repeat(12),
    retry: null,
  });
  if (!built.ok) {
    throw new Error('test key must build');
  }
  return {
    version: 1,
    entryId: '01M63WPH4GMF2CA3NQ7JAM4HS3',
    kind: 'result',
    key: built.key,
    runId,
    recordedAtIso: '2026-12-10T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: 'completed',
    reasonCode: BASE_REFRESH_REASON_CODE,
    reasonDetail: null,
  };
}

function decide(input: unknown): ReturnType<typeof decideBaseRefresh> {
  return decideBaseRefresh(input, types.isProxy);
}

const REFRESH = {
  kind: 'refresh',
  strategy: 'redispatch-from-main',
  fromBaseSha: BASE_SHA,
  toMainSha: MAIN_SHA,
  journalReasonCode: 'base-refreshed-from-main',
  consumeFixRound: false,
};

describe('decideBaseRefresh (BASE1a)', () => {
  it('refreshes a gate failure outside the owned paths when origin/main has moved', () => {
    expect(decide(gateInput())).toEqual(REFRESH);
    expect(decide(gateInput({ failingFilesTruncated: false }))).toEqual(REFRESH);
  });

  it('refreshes a resume of a blocker-after-round-2 gate-outside-owned park', () => {
    expect(decide(resumeInput())).toEqual(REFRESH);
  });

  it('refuses null and undefined input', () => {
    expect(decide(null)).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(undefined)).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
  });

  it('refuses non-plain top-level values as malformed input', () => {
    expect(decide([])).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(7)).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide('gate-failed')).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
  });

  it('refuses invalid trigger, round, and runId', () => {
    expect(decide(gateInput({ trigger: 'manual' }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ round: 3 }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ round: -1 }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ round: 1.5 }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ runId: 'run-short' }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ runId: `${RUN_ID}/r1` }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
  });

  it('refuses wrong primitive types as malformed input', () => {
    expect(decide(gateInput({ trigger: 5 }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ runId: 5 }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ round: '1' }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ round: Number.NaN }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ runBaseSha: 5 }))).toEqual({ kind: 'no-refresh', reason: 'missing-base-sha' });
    expect(decide(gateInput({ failingFiles: [5] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ ownedPaths: [5] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
  });

  it('refuses non-array history, failingFiles, and ownedPaths', () => {
    expect(decide(gateInput({ history: 'none' }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
    expect(decide(gateInput({ failingFiles: 'packages/shared/x.ts' }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ ownedPaths: 'apps/cli/src/' }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
  });

  it('refuses Proxy, throwing getter, sparse array, and prototype-polluting keys', () => {
    expect(decide(new Proxy(gateInput(), {}))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });

    const withGetter = gateInput();
    Object.defineProperty(withGetter, 'trigger', {
      enumerable: true,
      get() {
        throw new Error('getter must not be read');
      },
    });
    expect(decide(withGetter)).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });

    const sparse = new Array<string>(2);
    sparse[0] = 'packages/shared/x.ts';
    expect(decide(gateInput({ failingFiles: sparse }))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = gateInput();
      Object.defineProperty(polluted, key, { value: 'x', enumerable: true, writable: true, configurable: true });
      expect(decide(polluted)).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });
    }
  });

  it('refuses a symbol key or a non-enumerable property as hostile input', () => {
    expect(decide({ ...gateInput(), [Symbol('hidden')]: 1 })).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });

    const hidden = gateInput();
    Object.defineProperty(hidden, 'extraHidden', { value: 1, enumerable: false });
    expect(decide(hidden)).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });
  });

  it('refuses a cyclic history as hostile input', () => {
    const history: unknown[] = [];
    history.push(history);
    expect(decide(gateInput({ history }))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });
  });

  it('refuses unknown extra keys as hostile input', () => {
    expect(decide(gateInput({ surprise: true }))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });
  });

  it('refuses array-like objects with a lying or enormous length as hostile input', () => {
    const enormous: unknown[] = [];
    enormous.length = 5000;
    expect(decide(gateInput({ failingFiles: enormous }))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });

    const notArray = Object.assign(Object.create(Array.prototype) as object, { 0: 'packages/shared/x.ts', length: 1 });
    expect(decide(gateInput({ failingFiles: notArray }))).toEqual({ kind: 'no-refresh', reason: 'hostile-input' });
  });

  it('refuses malformed or missing base and main SHAs', () => {
    expect(decide(omit(gateInput(), 'runBaseSha'))).toEqual({ kind: 'no-refresh', reason: 'missing-base-sha' });
    expect(decide(gateInput({ currentMainSha: 'B'.repeat(40) }))).toEqual({ kind: 'no-refresh', reason: 'missing-base-sha' });
    expect(decide(gateInput({ currentMainSha: 'b'.repeat(39) }))).toEqual({ kind: 'no-refresh', reason: 'missing-base-sha' });
    expect(decide(gateInput({ runBaseSha: 'g'.repeat(40) }))).toEqual({ kind: 'no-refresh', reason: 'missing-base-sha' });
  });

  it('refuses refresh when origin/main has not moved', () => {
    expect(decide(gateInput({ currentMainSha: BASE_SHA }))).toEqual({ kind: 'no-refresh', reason: 'main-not-moved' });
    expect(decide(resumeInput({ currentMainSha: BASE_SHA }))).toEqual({ kind: 'no-refresh', reason: 'main-not-moved' });
  });

  it('refuses gate-failed when ownedPaths is missing or empty', () => {
    expect(decide(omit(gateInput(), 'ownedPaths'))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ ownedPaths: [] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ ownedPaths: [''] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
  });

  it('refuses over-cap path lists as malformed input', () => {
    const tooManyOwned = Array.from({ length: BASE_REFRESH_PATHS_MAX + 1 }, (_, i) => `apps/pkg-${i}/`);
    expect(decide(gateInput({ ownedPaths: tooManyOwned }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });

    const tooManyFailing = Array.from({ length: BASE_REFRESH_PATHS_MAX + 1 }, (_, i) => `packages/p-${i}.ts`);
    expect(decide(gateInput({ failingFiles: tooManyFailing }))).toEqual({ kind: 'no-refresh', reason: 'malformed-input' });
  });

  it('refuses gate-failed when failingFiles list is truncated', () => {
    expect(decide(gateInput({ failingFilesTruncated: true }))).toEqual({
      kind: 'no-refresh',
      reason: 'failing-files-truncated',
    });
  });

  it('refuses gate-failed when failingFiles is missing or empty', () => {
    expect(decide(omit(gateInput(), 'failingFiles'))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ failingFiles: [] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ failingFiles: [''] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
  });

  it('refuses gate-failed when any failing file is inside ownedPaths', () => {
    expect(decide(gateInput({ failingFiles: ['apps/cli/src/conductor.ts'] }))).toEqual({
      kind: 'no-refresh',
      reason: 'failing-file-owned',
    });
    expect(decide(gateInput({ failingFiles: ['packages/shared/x.ts', 'packages/work-execution/src/domain/park-class.ts'] }))).toEqual({
      kind: 'no-refresh',
      reason: 'failing-file-owned',
    });
  });

  it('treats a leading ./ on either path list as the same repo-relative path', () => {
    expect(decide(gateInput({ failingFiles: ['./packages/shared/src/plain-data-snapshot.ts'] }))).toEqual(REFRESH);
    expect(
      decide(gateInput({ ownedPaths: ['./packages/work-execution/src/domain/'], failingFiles: ['packages/work-execution/src/domain/park-class.ts'] })),
    ).toEqual({ kind: 'no-refresh', reason: 'failing-file-owned' });
    expect(
      decide(gateInput({ ownedPaths: ['packages/work-execution/src/domain/'], failingFiles: ['./packages/work-execution/src/domain/park-class.ts'] })),
    ).toEqual({ kind: 'no-refresh', reason: 'failing-file-owned' });
  });

  it('refuses path lists that are not normal repo-relative paths', () => {
    expect(decide(gateInput({ ownedPaths: ['../packages/owned/'] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ ownedPaths: ['/etc/passwd'] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ ownedPaths: ['packages/owned//nested'] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ failingFiles: ['..\\packages\\owned\\file.ts'] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ failingFiles: ['/abs/file.ts'] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
  });

  it('refuses path lists containing control characters, including a trailing line feed', () => {
    expect(decide(gateInput({ failingFiles: ['packages/shared/x.ts\n'] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ failingFiles: ['packages/shared/\tx.ts'] }))).toEqual({ kind: 'no-refresh', reason: 'no-failing-files' });
    expect(decide(gateInput({ ownedPaths: ['packages/owned/\n'] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
    expect(decide(gateInput({ ownedPaths: ['packages/owned/\u0000'] }))).toEqual({ kind: 'no-refresh', reason: 'missing-owned-paths' });
  });

  it('refuses resume for non-gate-outside-owned parks', () => {
    const park = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      reason: 'blocker-after-round-2',
      qualifier: null,
      parkedFrom: 'gating',
      questionId: null,
      class: 'gate-outside-owned',
      ...overrides,
    });
    const refused = { kind: 'no-refresh', reason: 'park-class-not-eligible' };
    expect(decide(resumeInput({ parked: park({ reason: 'ambiguous' }) }))).toEqual(refused);
    expect(decide(resumeInput({ parked: park({ parkedFrom: 'code-review' }) }))).toEqual(refused);
    expect(decide(resumeInput({ parked: park({ class: 'blocker' }) }))).toEqual(refused);
    expect(decide(resumeInput({ parked: omit(park({}), 'class') }))).toEqual(refused);
    expect(decide(omit(resumeInput(), 'parked'))).toEqual(refused);
    expect(decide(resumeInput({ parked: 'blocker-after-round-2' }))).toEqual(refused);
    expect(decide(resumeInput({ parked: park({ class: 'gate-outside-owned' }) }))).toEqual(REFRESH);
  });

  it('refuses when history exceeds BASE_REFRESH_HISTORY_MAX', () => {
    const history = Array.from({ length: BASE_REFRESH_HISTORY_MAX + 1 }, () => ({ kind: 'conduct' }));
    expect(decide(gateInput({ history }))).toEqual({ kind: 'no-refresh', reason: 'history-too-long' });
    expect(decide(gateInput({ history: history.slice(0, BASE_REFRESH_HISTORY_MAX) }))).toEqual(REFRESH);
  });

  it('refuses second refresh in the same round', () => {
    const already = refreshEntry(RUN_ID, 1);
    expect(decide(gateInput({ history: [already] }))).toEqual({
      kind: 'no-refresh',
      reason: 'already-refreshed-this-round',
    });
    expect(decide(gateInput({ round: 2, history: [already] }))).toEqual(REFRESH);
    expect(decide(gateInput({ runId: OTHER_RUN_ID, history: [already] }))).toEqual(REFRESH);
    expect(decide(gateInput({ history: [refreshEntry(OTHER_RUN_ID, 1)] }))).toEqual(REFRESH);
  });
});
