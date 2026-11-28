import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { LaneRef } from '../work-board-facts.js';
import {
  LANE_DECLARATION_RECORD_VERSION,
  LANE_DECLARATION_SNAPSHOT_LIMITS,
  LANE_BRIEF_READ_RECORD_VERSION,
  isBriefReadRecord,
  isLaneDeclarationRecord,
  parseBriefReadBody,
  parseLaneDeclarationBody,
} from '../lane-activity-records.js';
import {
  BOARD_DECLARATION_OUTCOMES_BY_STEP,
  isAllowedDeclarationOutcome,
  isDeclarationStep,
} from '../work-board-facts.js';
import {
  DeclareLaneActivityUseCase,
  DeclareLaneActivityPort,
  DeclarationRepositoryPort,
  WORK_BOARD_SCHEMA_VERSION,
} from '@fleet/work-execution';

const isProxy = types.isProxy;
const NOW = '2026-10-27T10:00:00.000Z';
const LANE: LaneRef = { kind: 'plan', projectId: 'example-project', planId: 'plan-1', laneId: 'lane-1' };

function briefReadBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lane: LANE,
    path: 'docs/plans/plan-1/lane-1.brief.md',
    outcome: 'read',
    sha256: 'a'.repeat(64),
    bytes: 42,
    ...overrides,
  };
}

function declarationBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { lane: LANE, step: 'gate', seatRole: 'builder', model: 'example-model', ...overrides };
}

function parse(body: unknown, nowIso: string = NOW, ttlMinutes: number = 90) {
  return parseLaneDeclarationBody(body, nowIso, ttlMinutes, isProxy);
}

function recordFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: LANE_DECLARATION_RECORD_VERSION,
    lane: LANE,
    step: 'gate',
    seatRole: 'builder',
    model: 'example-model',
    declaredAtIso: NOW,
    lapsesAtIso: '2026-10-27T11:30:00.000Z',
    ...overrides,
  };
}

describe('parseLaneDeclarationBody', () => {
  it('builds the record from the clock, never the body, with outcome normalized to null', () => {
    const parsed = parse(declarationBody());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record).toEqual({
      version: LANE_DECLARATION_RECORD_VERSION,
      lane: LANE,
      step: 'gate',
      seatRole: 'builder',
      model: 'example-model',
      declaredAtIso: NOW,
      lapsesAtIso: '2026-10-27T11:30:00.000Z',
      outcome: null,
    });
  });

  it('accepts an explicit null outcome and normalizes it to null on the record', () => {
    const parsed = parse(declarationBody({ outcome: null }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.outcome).toBeNull();
  });

  it('refuses a wrong key set', () => {
    const extra = { ...declarationBody(), declaredAtIso: NOW };
    expect(parse(extra)).toEqual({
      ok: false,
      code: 'refused',
      error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
    });
    expect(parse({}).ok).toBe(false);
  });

  it('refuses a non-canonical clock time', () => {
    expect(parse(declarationBody(), '2026-10-27T10:00:00Z')).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid nowIso',
    });
    expect(parse(declarationBody(), 'not-a-time')).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid nowIso',
    });
  });

  it('refuses an unknown step with unknown-step', () => {
    expect(parse(declarationBody({ step: 'merge' }))).toEqual({
      ok: false,
      code: 'unknown-step',
      error: 'unknown declaration step',
    });
  });

  it('accepts the brief, train and pr steps with their allowed outcome tokens', () => {
    for (const [step, outcomes] of Object.entries(BOARD_DECLARATION_OUTCOMES_BY_STEP)) {
      if (outcomes.length === 0) continue;
      for (const outcome of outcomes) {
        const parsed = parse(declarationBody({ step, outcome }));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.record.step).toBe(step);
        expect(parsed.record.outcome).toBe(outcome);
      }
    }
  });

  it('refuses an unknown outcome token for brief, train and pr with unknown-outcome', () => {
    for (const step of ['brief', 'train', 'pr']) {
      expect(parse(declarationBody({ step, outcome: 'shipped' }))).toEqual({
        ok: false,
        code: 'unknown-outcome',
        error: 'unknown or disallowed declaration outcome',
      });
    }
  });

  it('refuses a non-null outcome on a step with no outcomes with unknown-outcome', () => {
    for (const step of ['first-pass', 'gate', 'brief-check', 'code-review', 'fix-round', 'pre-merge', 'ci', 'other']) {
      expect(parse(declarationBody({ step, outcome: 'reviewed' }))).toEqual({
        ok: false,
        code: 'unknown-outcome',
        error: 'unknown or disallowed declaration outcome',
      });
    }
  });

  it('refuses a non-string outcome for brief with unknown-outcome', () => {
    const parsed = parse(declarationBody({ step: 'brief', outcome: 7 }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.code).toBe('unknown-outcome');
  });

  it('refuses a control character in seatRole', () => {
    expect(parse(declarationBody({ seatRole: 'build\u0000er' }))).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid seatRole',
    });
    expect(parse(declarationBody({ seatRole: 'two\nlines' }))).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid seatRole',
    });
  });

  it('refuses an over-long model', () => {
    expect(parse(declarationBody({ model: 'm'.repeat(121) }))).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid model',
    });
  });

  it('refuses C1 controls and line separators in seatRole', () => {
    for (const seatRole of ['build\u0080er', 'build\u0085er', 'build\u009fer', 'build\u2028er', 'build\u2029er', 'build\u007fer']) {
      expect(parse(declarationBody({ seatRole }))).toEqual({
        ok: false,
        code: 'refused',
        error: 'invalid seatRole',
      });
    }
  });

  it('accepts NBSP and other non-control unicode in seatRole and model', () => {
    expect(parse(declarationBody({ seatRole: 'build\u00a0er' })).ok).toBe(true);
    expect(parse(declarationBody({ seatRole: 'builder-\u00e9' })).ok).toBe(true);
  });

  it('bounds a work-order lane workOrderId by UTF-8 bytes', () => {
    const workOrderLane = (workOrderId: string): LaneRef => ({ kind: 'work-order', projectId: 'example-project', workOrderId });
    expect(parse(declarationBody({ lane: workOrderLane('\u00e9'.repeat(128)) })).ok).toBe(true);
    for (const workOrderId of ['\u00e9'.repeat(129), 'a' + '\u00e9'.repeat(128), 'a\u0085b']) {
      expect(parse(declarationBody({ lane: workOrderLane(workOrderId) }))).toEqual({
        ok: false,
        code: 'refused',
        error: 'invalid lane',
      });
    }
  });

  it('refuses an invalid ttlMinutes', () => {
    expect(parse(declarationBody(), NOW, 0)).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid ttlMinutes',
    });
    expect(parse(declarationBody(), NOW, Number.MAX_SAFE_INTEGER)).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid ttlMinutes',
    });
  });

  it('refuses a TTL that puts the lapse past 9999-12-31', () => {
    expect(parse(declarationBody(), NOW, 5_000_000_000)).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid ttlMinutes',
    });
  });

  it('refuses a lane ref with extra properties and stores a fresh ref', () => {
    const extraLane = { ...LANE, surprise: 'x' };
    const parsed = parse(declarationBody({ lane: extraLane }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.code).toBe('refused');
    expect(parsed.error).toBe('invalid lane');
  });

  it('refuses a canonical-shaped clock time that is not a valid date', () => {
    expect(parse(declarationBody(), '9999-99-99T99:99:99.999Z')).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid nowIso',
    });
    expect(parseBriefReadBody(declarationBody(), '9999-99-99T99:99:99.999Z')).toEqual({
      ok: false,
      error: 'invalid nowIso',
    });
  });

  it('refuses an impossible calendar date that Date.parse would normalize', () => {
    // 2026-02-30 and 2026-02-29 (not a leap year) parse to a finite value but
    // normalize to a different instant, so they are not canonical.
    expect(parse(declarationBody(), '2026-02-30T00:00:00.000Z')).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid nowIso',
    });
    expect(parseBriefReadBody(briefReadBody(), '2026-02-30T00:00:00.000Z')).toEqual({
      ok: false,
      error: 'invalid nowIso',
    });
    expect(parse(declarationBody(), '2026-02-29T00:00:00.000Z')).toEqual({
      ok: false,
      code: 'refused',
      error: 'invalid nowIso',
    });
  });
});

describe('parseLaneDeclarationBody hostile inputs', () => {
  const KEY_SET_REFUSAL = {
    ok: false,
    code: 'refused',
    error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
  } as const;

  it('refuses null, undefined, primitives and arrays', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    for (const body of [null, 7, 'gate', true]) {
      expect(parse(body)).toEqual({
        ok: false,
        code: 'refused',
        error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
      });
    }
    // `undefined` and a non-empty array are refused by the snapshot bounds
    // themselves; an empty array passes the snapshot and is refused by the
    // record-shape check.
    for (const body of [undefined, ['gate']]) {
      expect(parse(body)).toEqual({
        ok: false,
        code: 'refused',
        error: 'the declaration body is not plain data',
      });
    }
    for (const body of [[]]) {
      expect(parse(body)).toEqual({
        ok: false,
        code: 'refused',
        error: 'body must have exactly the keys lane, step, seatRole, model and optionally outcome',
      });
    }
  });

  it('refuses an array-like body', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    const arrayLike = { length: 2, 0: 'gate', 1: 'brief' };
    expect(parse(arrayLike)).toEqual(KEY_SET_REFUSAL);
  });

  it('refuses a Proxy body and a nested Proxy lane without running any trap', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    let trapCount = 0;
    const countingProxy = new Proxy(declarationBody(), {
      get(): unknown {
        trapCount += 1;
        return undefined;
      },
    });
    expect(parse(countingProxy)).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
    expect(trapCount).toBe(0);
    expect(parse(declarationBody({ lane: new Proxy(LANE, {}) }))).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
  });

  it('refuses a throwing getter property without invoking the getter', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    let getterRan = false;
    const body = declarationBody();
    Object.defineProperty(body, 'seatRole', {
      get() {
        getterRan = true;
        throw new Error('getter ran');
      },
      enumerable: true,
    });
    expect(parse(body)).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
    expect(getterRan).toBe(false);
  });

  it('refuses a getter setter pair on an allowed key', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    const body = declarationBody();
    Object.defineProperty(body, 'model', {
      get() {
        return 'example-model';
      },
      set() {},
      enumerable: true,
    });
    expect(parse(body)).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
  });

  it('refuses prototype-polluting keys', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const body = declarationBody();
      Object.defineProperty(body, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      expect(parse(body)).toEqual(KEY_SET_REFUSAL);
    }
  });

  it('refuses extra, symbol and non-enumerable keys', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    expect(parse({ ...declarationBody(), extra: 1 })).toEqual(KEY_SET_REFUSAL);
    const symbolKey = Symbol('sneaky');
    const symbolBody = declarationBody();
    Object.defineProperty(symbolBody, symbolKey, { value: 1, enumerable: true });
    expect(parse(symbolBody)).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
    const hiddenBody = declarationBody();
    Object.defineProperty(hiddenBody, 'hidden', { value: 1, enumerable: false });
    expect(parse(hiddenBody)).toEqual({
      ok: false,
      code: 'refused',
      error: 'the declaration body is not plain data',
    });
  });

  it('refuses a non-plain prototype, an over-long string, too many keys and too deep a lane', () => {
    class Hostile {
      lane = LANE;
      step = 'gate';
      seatRole = 'builder';
      model = 'example-model';
    }
    expect(parse(new Hostile()).ok).toBe(false);
    expect(parse(declarationBody({ model: 'm'.repeat(600) })).ok).toBe(false);
    const manyKeys: Record<string, unknown> = { ...declarationBody() };
    for (let n = 0; n < 12; n += 1) manyKeys[`k${n}`] = n;
    expect(parse(manyKeys).ok).toBe(false);
    expect(parse(declarationBody({ lane: { ...LANE, deeper: { a: { b: 1 } } } })).ok).toBe(false);
  });

  it('bounds the snapshot with the exported limits', () => {
    expect(parse(declarationBody()).ok).toBe(true);
    expect(LANE_DECLARATION_SNAPSHOT_LIMITS).toEqual({
      maxDepth: 2,
      maxKeys: 8,
      maxArrayLength: 0,
      maxNodes: 32,
      maxStringLength: 512,
    });
  });
});

describe('isLaneDeclarationRecord', () => {
  it('accepts a record with an allowed outcome and a pre-LB4 record without an outcome key', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    expect(isLaneDeclarationRecord(recordFixture({ outcome: null }), isProxy)).toBe(true);
    expect(isLaneDeclarationRecord(recordFixture({ step: 'brief', outcome: 'reviewed' }), isProxy)).toBe(true);
    // A pre-LB4 record carries no outcome key at all.
    const preLb4 = recordFixture();
    delete preLb4.outcome;
    expect(isLaneDeclarationRecord(preLb4, isProxy)).toBe(true);
  });

  it('refuses an unknown step or a disallowed outcome', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    expect(isLaneDeclarationRecord(recordFixture({ step: 'merge' }), isProxy)).toBe(false);
    expect(isLaneDeclarationRecord(recordFixture({ step: 'brief', outcome: 'shipped' }), isProxy)).toBe(false);
    expect(isLaneDeclarationRecord(recordFixture({ step: 'gate', outcome: 'reviewed' }), isProxy)).toBe(false);
    expect(isLaneDeclarationRecord(recordFixture({ outcome: undefined }), isProxy)).toBe(false);
  });

  it('refuses null, undefined, primitives and arrays', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    for (const value of [null, undefined, 7, 'gate', true, [], [recordFixture()]]) {
      expect(isLaneDeclarationRecord(value, isProxy)).toBe(false);
    }
  });

  it('refuses a Proxy record without running any trap', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    let trapCount = 0;
    const proxy = new Proxy(recordFixture(), {
      get(): unknown {
        trapCount += 1;
        return undefined;
      },
    });
    expect(isLaneDeclarationRecord(proxy, isProxy)).toBe(false);
    expect(trapCount).toBe(0);
  });

  it('refuses a getter record without invoking the getter', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    let getterRan = false;
    const value = recordFixture();
    Object.defineProperty(value, 'model', {
      get() {
        getterRan = true;
        throw new Error('getter ran');
      },
      enumerable: true,
    });
    expect(isLaneDeclarationRecord(value, isProxy)).toBe(false);
    expect(getterRan).toBe(false);
  });

  it('refuses a record with an array hole', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    const holey: unknown[] = new Array(2);
    holey[1] = recordFixture();
    expect(isLaneDeclarationRecord(holey, isProxy)).toBe(false);
  });

  it('refuses a record with a prototype-polluting key', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const value = recordFixture();
      Object.defineProperty(value, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      expect(isLaneDeclarationRecord(value, isProxy)).toBe(false);
    }
  });

  it('refuses a wrong version and a wrong key set', () => {
    expect(isLaneDeclarationRecord(recordFixture(), isProxy)).toBe(true);
    expect(isLaneDeclarationRecord(recordFixture({ version: 2 }), isProxy)).toBe(false);
    expect(isLaneDeclarationRecord(recordFixture({ extra: 1 }), isProxy)).toBe(false);
    expect(isLaneDeclarationRecord(recordFixture({ declaredAtIso: 'nope' }), isProxy)).toBe(false);
  });
});

describe('declaration step and outcome helpers', () => {
  it('every outcome token list and the map itself are frozen', () => {
    expect(Object.isFrozen(BOARD_DECLARATION_OUTCOMES_BY_STEP)).toBe(true);
    for (const tokens of Object.values(BOARD_DECLARATION_OUTCOMES_BY_STEP)) {
      expect(Object.isFrozen(tokens)).toBe(true);
    }
  });

  it('isDeclarationStep accepts the eight pre-LB4 steps and the three new ones, and nothing else', () => {
    for (const step of ['first-pass', 'gate', 'brief-check', 'code-review', 'fix-round', 'pre-merge', 'ci', 'other', 'brief', 'train', 'pr']) {
      expect(isDeclarationStep(step)).toBe(true);
    }
    for (const step of ['merge', 'BRIEF', '', null, undefined, 7, []]) {
      expect(isDeclarationStep(step)).toBe(false);
    }
  });

  it('isAllowedDeclarationOutcome allows null on every step and the listed tokens on brief, train and pr', () => {
    for (const step of ['first-pass', 'gate', 'brief-check', 'code-review', 'fix-round', 'pre-merge', 'ci', 'other', 'brief', 'train', 'pr'] as const) {
      expect(isAllowedDeclarationOutcome(step, null)).toBe(true);
    }
    expect(isAllowedDeclarationOutcome('brief', 'reviewed')).toBe(true);
    expect(isAllowedDeclarationOutcome('train', 'at-head')).toBe(true);
    expect(isAllowedDeclarationOutcome('pr', 'merged')).toBe(true);
    expect(isAllowedDeclarationOutcome('gate', 'reviewed')).toBe(false);
    expect(isAllowedDeclarationOutcome('brief', 'shipped')).toBe(false);
    expect(isAllowedDeclarationOutcome('brief', 7)).toBe(false);
  });
});

describe('work-execution barrel', () => {
  it('exports the declaration symbols and schema version 2', () => {
    expect(WORK_BOARD_SCHEMA_VERSION).toBe(2);
    expect(typeof DeclareLaneActivityUseCase).toBe('function');
    expect(typeof parseLaneDeclarationBody).toBe('function');
    expect(typeof isLaneDeclarationRecord).toBe('function');
    expect(typeof isDeclarationStep).toBe('function');
    expect(typeof isAllowedDeclarationOutcome).toBe('function');
    expect(BOARD_DECLARATION_OUTCOMES_BY_STEP.brief).toContain('reviewed');
    expect(LANE_DECLARATION_SNAPSHOT_LIMITS.maxDepth).toBe(2);
    // The port and repository types are compile-time contracts; declaring them keeps the type imports used.
    type PortContract = DeclareLaneActivityPort;
    type RepoContract = DeclarationRepositoryPort;
    const portContract: PortContract | null = null;
    const repoContract: RepoContract | null = null;
    expect(portContract).toBeNull();
    expect(repoContract).toBeNull();
  });
});

describe('parseBriefReadBody', () => {
  it('builds the record from the clock with the digest and byte count', () => {
    const parsed = parseBriefReadBody(briefReadBody(), NOW);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record).toEqual({
      version: LANE_BRIEF_READ_RECORD_VERSION,
      lane: LANE,
      path: 'docs/plans/plan-1/lane-1.brief.md',
      outcome: 'read',
      sha256: 'a'.repeat(64),
      bytes: 42,
      readAtIso: NOW,
    });
  });

  it('refuses a read without a valid sha256 or bytes', () => {
    expect(parseBriefReadBody(briefReadBody({ sha256: 'zz' }), NOW)).toEqual({
      ok: false,
      error: 'invalid sha256',
    });
    expect(parseBriefReadBody(briefReadBody({ bytes: -1 }), NOW)).toEqual({
      ok: false,
      error: 'invalid bytes',
    });
  });

  it('refuses a wrong key set, a bad path and a non-canonical clock', () => {
    expect(parseBriefReadBody({ ...briefReadBody(), extra: 1 }, NOW)).toEqual({
      ok: false,
      error: 'body must have exactly the keys lane, path, outcome, sha256 and bytes',
    });
    expect(parseBriefReadBody(briefReadBody({ path: 'x'.repeat(257) }), NOW)).toEqual({
      ok: false,
      error: 'invalid path',
    });
    expect(parseBriefReadBody(briefReadBody(), 'nope')).toEqual({
      ok: false,
      error: 'invalid nowIso',
    });
  });

  it('bounds path length by UTF-8 bytes', () => {
    const acceptedPaths = [
      'x'.repeat(256),
      '\u00e9'.repeat(128),
      'aa' + '\u00e9'.repeat(127),
      '\u20ac'.repeat(85) + 'a',
      '\ud83d\ude00'.repeat(64),
    ];
    for (const path of acceptedPaths) {
      expect(parseBriefReadBody(briefReadBody({ path }), NOW).ok).toBe(true);
    }
    const refusedPaths = [
      '\u00e9'.repeat(129),
      'a' + '\u00e9'.repeat(128),
      '\u20ac'.repeat(85) + 'aa',
      '\ud83d\ude00'.repeat(64) + 'a',
    ];
    for (const path of refusedPaths) {
      expect(parseBriefReadBody(briefReadBody({ path }), NOW)).toEqual({
        ok: false,
        error: 'invalid path',
      });
    }
  });

  it('refuses C1 controls and line separators in path', () => {
    const paths = ['docs/a\u0080b', 'docs/a\u0085b', 'docs/a\u009fb', 'docs/a\u2028b', 'docs/a\u2029b', 'docs/a\u007fb', 'docs/a\u0000b', 'docs/a\nb'];
    for (const path of paths) {
      expect(parseBriefReadBody(briefReadBody({ path }), NOW)).toEqual({
        ok: false,
        error: 'invalid path',
      });
    }
  });

  it('accepts NBSP and other non-control unicode in path', () => {
    expect(parseBriefReadBody(briefReadBody({ path: 'docs/a\u00a0b' }), NOW).ok).toBe(true);
  });

  it('forces null digest and byte count on a failed read, ignoring the body values', () => {
    const parsed = parseBriefReadBody(
      briefReadBody({ outcome: 'failed', sha256: 'b'.repeat(64), bytes: 7 }),
      NOW,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.sha256).toBeNull();
    expect(parsed.record.bytes).toBeNull();
  });

  it('refuses a failed read whose path has controls or exceeds the byte bound', () => {
    for (const path of ['docs/a\u0085b', '\u00e9'.repeat(129)]) {
      expect(parseBriefReadBody(briefReadBody({ path, outcome: 'failed', sha256: null, bytes: null }), NOW)).toEqual({
        ok: false,
        error: 'invalid path',
      });
    }
  });
});

describe('isBriefReadRecord', () => {
  const base = {
    version: LANE_BRIEF_READ_RECORD_VERSION,
    lane: LANE,
    path: 'docs/plans/plan-1/lane-1.brief.md',
    readAtIso: '2026-10-27T10:00:00.000Z',
  };

  it('accepts a read record with digest and byte count, and a failed record with both null', () => {
    expect(isBriefReadRecord({ ...base, outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(true);
    expect(isBriefReadRecord({ ...base, outcome: 'failed', sha256: null, bytes: null })).toBe(true);
  });

  it('refuses a read without a digest or byte count, and a failed record carrying either', () => {
    expect(isBriefReadRecord({ ...base, outcome: 'read', sha256: null, bytes: 42 })).toBe(false);
    expect(isBriefReadRecord({ ...base, outcome: 'read', sha256: 'a'.repeat(64), bytes: null })).toBe(false);
    expect(isBriefReadRecord({ ...base, outcome: 'failed', sha256: 'a'.repeat(64), bytes: null })).toBe(false);
    expect(isBriefReadRecord({ ...base, outcome: 'failed', sha256: null, bytes: 42 })).toBe(false);
  });

  it('refuses a lane ref with extra properties', () => {
    expect(
      isBriefReadRecord({
        ...base,
        lane: { ...LANE, extra: 1 },
        outcome: 'read',
        sha256: 'a'.repeat(64),
        bytes: 42,
      }),
    ).toBe(false);
  });

  it('bounds path by UTF-8 bytes and refuses C1 controls', () => {
    expect(isBriefReadRecord({ ...base, path: '\u00e9'.repeat(128), outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(true);
    expect(isBriefReadRecord({ ...base, path: '\u00e9'.repeat(129), outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(false);
    expect(isBriefReadRecord({ ...base, path: 'a' + '\u00e9'.repeat(128), outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(false);
    expect(isBriefReadRecord({ ...base, path: 'docs/a\u0085b', outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(false);
    expect(isBriefReadRecord({ ...base, path: 'docs/a\u2028b', outcome: 'read', sha256: 'a'.repeat(64), bytes: 42 })).toBe(false);
  });
});
