import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  MERGE_PARK_SUMMARY_REASONS,
  PARK_REASON_EVENT_CAP,
  PREMERGE_CARRY_LIMITS,
  decidePremergeCarry,
  summarizeMergeParkReasons,
} from '../premerge-carry.js';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const PATCH_ID = 'c'.repeat(40);
const OTHER_PATCH_ID = 'd'.repeat(40);

/** A secret-shaped fake assembled from inert pieces (never a literal in this file). */
function fakeSecret(): string {
  return `sk-${'a'.repeat(20)}`;
}

/** A repository reference. */
function repository(owner = 'fleet', repo = 'fleet-v2'): { owner: string; repo: string } {
  return { owner, repo };
}

/** A valid carry record, with the given fields replaced. */
function carryInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    priorRepository: repository(),
    newRepository: repository(),
    priorAttestedHeadOid: HEAD_A,
    newHeadOid: HEAD_B,
    priorPatchId: PATCH_ID,
    newPatchId: PATCH_ID,
    tier: 2,
    policyTier: 2,
    reviewerFamily: 'alpha',
    policyReviewerFamily: 'alpha',
    ...overrides,
  };
}

/** One park event. */
function parkEvent(reason: string): Record<string, unknown> {
  return { reason };
}

describe('decidePremergeCarry', () => {
  it('a matching patch id carries a verified premerge attestation onto the new head', () => {
    const decision = decidePremergeCarry(
      carryInput({
        priorPatchId: ` ${PATCH_ID.toUpperCase()} `,
        newPatchId: PATCH_ID,
        reviewerFamily: ' Alpha ',
        policyReviewerFamily: 'alpha',
      }),
      types.isProxy,
    );
    expect(decision.ok).toBe(true);
    if (!decision.ok) {
      return;
    }
    expect(decision.carry.patchId).toBe(PATCH_ID);
    expect(decision.carry.reviewerFamily).toBe('alpha');
    expect(decision.carry.owner).toBe('fleet');
    expect(decision.carry.repo).toBe('fleet-v2');
    expect(decision.carry.priorAttestedHeadOid).toBe(HEAD_A);
    expect(decision.carry.newHeadOid).toBe(HEAD_B);
    expect(decision.carry.tier).toBe(2);
    expect(Object.isFrozen(decision)).toBe(true);
    expect(Object.isFrozen(decision.carry)).toBe(true);
  });

  it('the same head does not carry', () => {
    const decision = decidePremergeCarry(carryInput({ newHeadOid: HEAD_A }), types.isProxy);
    expect(decision).toEqual({ ok: false, reason: 'same-head' });
  });

  it('a different repository does not carry', () => {
    const byRepo = decidePremergeCarry(
      carryInput({ newRepository: repository('fleet', 'fleet-v2-fork') }),
      types.isProxy,
    );
    expect(byRepo).toEqual({ ok: false, reason: 'repository-mismatch' });
    const byOwnerCase = decidePremergeCarry(
      carryInput({ newRepository: repository('Fleet', 'fleet-v2') }),
      types.isProxy,
    );
    expect(byOwnerCase).toEqual({ ok: false, reason: 'repository-mismatch' });
  });

  it('a different patch id does not carry', () => {
    const decision = decidePremergeCarry(carryInput({ newPatchId: OTHER_PATCH_ID }), types.isProxy);
    expect(decision).toEqual({ ok: false, reason: 'patch-id-mismatch' });
  });

  it('a tier or reviewer family outside the policy does not carry', () => {
    expect(decidePremergeCarry(carryInput({ tier: 1, policyTier: 2 }), types.isProxy)).toEqual({
      ok: false,
      reason: 'tier-mismatch',
    });
    expect(
      decidePremergeCarry(carryInput({ reviewerFamily: 'alpha', policyReviewerFamily: 'beta' }), types.isProxy),
    ).toEqual({ ok: false, reason: 'reviewer-family-mismatch' });
  });

  it('malformed or hostile carry input is invalid-input', () => {
    const missingTier = carryInput();
    delete missingTier.tier;
    const missingPatchId = carryInput();
    delete missingPatchId.priorPatchId;
    const polluted = carryInput();
    Object.defineProperty(polluted, '__proto__', {
      value: 'x',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const overLongSegment = 'a'.repeat(PREMERGE_CARRY_LIMITS.maxStringLength + 1);
    const cyclic = carryInput();
    cyclic.self = cyclic;
    const notPlain = Object.assign(Object.create({ inherited: 'x' }), carryInput());
    const notEnumerable = carryInput();
    Object.defineProperty(notEnumerable, 'tier', { value: 2, enumerable: false, writable: true, configurable: true });
    const symbolKeyed = carryInput() as Record<string | symbol, unknown>;
    symbolKeyed[Symbol('extra')] = 1;
    const wide: Record<string, unknown> = {};
    for (let index = 0; index < 12; index += 1) {
      wide[`k${index}`] = index;
    }
    const nodeHeavy = carryInput(
      Object.fromEntries([
        ['priorRepository', wide],
        ['newRepository', wide],
        ['priorAttestedHeadOid', wide],
        ['newHeadOid', wide],
        ['priorPatchId', wide],
        ['newPatchId', wide],
        ['tier', wide],
        ['policyTier', wide],
        ['reviewerFamily', wide],
        ['policyReviewerFamily', wide],
      ]),
    );

    const cases: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 7],
      ['string', 'carry'],
      ['boolean', true],
      ['function', () => undefined],
      ['an empty array', []],
      ['a non-empty array', [carryInput()]],
      ['a missing key', missingTier],
      ['a missing patch id', missingPatchId],
      ['an extra key', carryInput({ extra: 1 })],
      ['a thirteenth root key', carryInput({ extra1: 1, extra2: 1, extra3: 1 })],
      ['a repository with an extra key', carryInput({ priorRepository: { owner: 'fleet', repo: 'fleet-v2', extra: 1 } })],
      ['a repository with a missing key', carryInput({ priorRepository: { owner: 'fleet' } })],
      ['a repository that is a string', carryInput({ priorRepository: 'fleet/fleet-v2' })],
      ['a repository that is an array', carryInput({ priorRepository: ['fleet', 'fleet-v2'] })],
      ['an owner outside the segment pattern', carryInput({ priorRepository: repository('fleet owner', 'fleet-v2') })],
      ['an owner that is a dot', carryInput({ priorRepository: repository('.', 'fleet-v2') })],
      ['an owner that is a dot dot', carryInput({ priorRepository: repository('..', 'fleet-v2') })],
      ['an owner with a secret shape', carryInput({ priorRepository: repository(fakeSecret(), 'fleet-v2') })],
      ['an over-long segment', carryInput({ priorRepository: repository(overLongSegment, 'fleet-v2') })],
      ['an uppercase head oid', carryInput({ priorAttestedHeadOid: HEAD_A.toUpperCase() })],
      [
        'a repository mismatch with an uppercase head oid',
        carryInput({
          newRepository: repository('fleet', 'fleet-v2-fork'),
          newHeadOid: HEAD_B.toUpperCase(),
        }),
      ],
      ['a short head oid', carryInput({ newHeadOid: 'a'.repeat(39) })],
      ['a patch id that is not a string', carryInput({ priorPatchId: 42 })],
      ['an empty patch id', carryInput({ priorPatchId: '   ' })],
      ['a patch id with an internal space', carryInput({ priorPatchId: `${'c'.repeat(19)} ${'c'.repeat(20)}` })],
      ['a patch id that is too short', carryInput({ priorPatchId: 'c'.repeat(39) })],
      ['a tier that is a string', carryInput({ tier: '2' })],
      ['a tier that is a boolean', carryInput({ tier: true })],
      ['a tier that is a float', carryInput({ tier: 1.5 })],
      ['a tier that is negative zero', carryInput({ tier: -0 })],
      ['a tier and policy tier that are both negative zero', carryInput({ tier: -0, policyTier: -0 })],
      ['a policy tier that is negative zero', carryInput({ tier: 0, policyTier: -0 })],
      ['a tier that is not finite', carryInput({ tier: Number.NaN })],
      ['a policy tier that is a string', carryInput({ policyTier: '2' })],
      ['an empty reviewer family', carryInput({ reviewerFamily: '' })],
      ['a reviewer family with a space', carryInput({ reviewerFamily: 'alpha beta' })],
      ['a reviewer family that starts with a digit', carryInput({ reviewerFamily: '1alpha' })],
      ['a reviewer family that is too long', carryInput({ reviewerFamily: 'a'.repeat(65) })],
      ['a policy reviewer family that is too long', carryInput({ policyReviewerFamily: 'a'.repeat(65) })],
      ['an own constructor key', carryInput({ constructor: 'x' })],
      ['an own prototype key', carryInput({ prototype: 'x' })],
      ['an own __proto__ key', polluted],
      ['a cyclic record', cyclic],
      ['a record with a foreign prototype', notPlain],
      ['a record with a hidden key', notEnumerable],
      ['a record with a symbol key', symbolKeyed],
      ['a record that nests too deep', carryInput({ priorRepository: { owner: { deeper: { deepest: 1 } }, repo: 'fleet-v2' } })],
      ['a record that is too many nodes', nodeHeavy],
    ];

    for (const [name, input] of cases) {
      expect(decidePremergeCarry(input, types.isProxy), name).toEqual({ ok: false, reason: 'invalid-input' });
    }

    let getterCalls = 0;
    const withGetter = carryInput();
    Object.defineProperty(withGetter, 'newPatchId', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('boom');
      },
    });
    expect(decidePremergeCarry(withGetter, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    const proxied = new Proxy(carryInput(), {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(decidePremergeCarry(proxied, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(trapCalls).toBe(0);

    const detectorThatThrows = (): boolean => {
      throw new Error('boom');
    };
    expect(decidePremergeCarry(carryInput(), detectorThatThrows)).toEqual({ ok: false, reason: 'invalid-input' });
    const notADetector = 'not-a-detector' as unknown as (value: unknown) => boolean;
    expect(decidePremergeCarry(carryInput(), notADetector)).toEqual({ ok: false, reason: 'invalid-input' });

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('summarizeMergeParkReasons', () => {
  it('park events count by reason in closed-list order', () => {
    const first = summarizeMergeParkReasons(
      [parkEvent('checks'), parkEvent('checks'), parkEvent('conflict')],
      types.isProxy,
    );
    const second = summarizeMergeParkReasons(
      [parkEvent('conflict'), parkEvent('checks'), parkEvent('checks')],
      types.isProxy,
    );
    for (const summary of [first, second]) {
      expect(summary.ok).toBe(true);
      if (!summary.ok) {
        return;
      }
      expect(summary.counts.checks).toBe(2);
      expect(summary.counts.conflict).toBe(1);
      for (const reason of MERGE_PARK_SUMMARY_REASONS) {
        if (reason === 'checks' || reason === 'conflict') {
          continue;
        }
        expect(summary.counts[reason], reason).toBe(0);
      }
      expect(summary.total).toBe(3);
      expect(Object.keys(summary.counts)).toEqual([...MERGE_PARK_SUMMARY_REASONS]);
    }

    const withCarryReasons = summarizeMergeParkReasons(
      [parkEvent('behind-main'), parkEvent('premerge-not-carried')],
      types.isProxy,
    );
    expect(withCarryReasons.ok).toBe(true);
    if (!withCarryReasons.ok) {
      return;
    }
    expect(withCarryReasons.counts['behind-main']).toBe(1);
    expect(withCarryReasons.counts['premerge-not-carried']).toBe(1);
    expect(withCarryReasons.total).toBe(2);
  });

  it('an unknown park reason refuses the summary', () => {
    const single = summarizeMergeParkReasons([parkEvent('not-a-park-reason')], types.isProxy);
    expect(single).toEqual({ ok: false, reason: 'unknown-reason' });
    expect('counts' in single).toBe(false);
    const second = summarizeMergeParkReasons(
      [parkEvent('checks'), parkEvent('not-a-park-reason')],
      types.isProxy,
    );
    expect(second).toEqual({ ok: false, reason: 'unknown-reason' });
    expect('counts' in second).toBe(false);
  });

  it('an empty park list counts every closed reason as zero', () => {
    const summary = summarizeMergeParkReasons([], types.isProxy);
    expect(summary.ok).toBe(true);
    if (!summary.ok) {
      return;
    }
    for (const reason of MERGE_PARK_SUMMARY_REASONS) {
      expect(summary.counts[reason], reason).toBe(0);
    }
    expect(summary.total).toBe(0);
    expect(summarizeMergeParkReasons(null, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('malformed or hostile park events are invalid-input', () => {
    const sparse = [parkEvent('checks')];
    delete sparse[0];
    const holeAtTheEnd = new Array(2);
    holeAtTheEnd[1] = parkEvent('checks');
    const pollutedEvent = parkEvent('checks');
    Object.defineProperty(pollutedEvent, '__proto__', {
      value: 'x',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const cyclicEvent = parkEvent('checks');
    cyclicEvent.self = cyclicEvent;
    const notPlainEvent = Object.assign(Object.create({ inherited: 'x' }), parkEvent('checks'));
    const notEnumerableEvent = parkEvent('checks');
    Object.defineProperty(notEnumerableEvent, 'reason', {
      value: 'checks',
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const symbolKeyedEvent = parkEvent('checks') as Record<string | symbol, unknown>;
    symbolKeyedEvent[Symbol('extra')] = 1;
    const wideEvent: Record<string, unknown> = { reason: 'checks', extra1: 1, extra2: 2, extra3: 3 };

    const cases: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['a number', 7],
      ['a string', 'parked'],
      ['a boolean', true],
      ['a function', () => undefined],
      ['an object', { reason: 'checks' }],
      ['an array-like object', { length: 1, 0: parkEvent('checks') }],
      ['a sparse array', sparse],
      ['an array with a hole at the end', holeAtTheEnd],
      ['an element that is not an object', ['checks']],
      ['an element that is null', [null]],
      ['an element that is an array', [[parkEvent('checks')]]],
      ['an element without a reason', [{}]],
      ['an element with an extra key', [{ reason: 'checks', extra: 1 }]],
      ['an element with a non-string reason', [{ reason: 7 }]],
      ['an element with an uppercase reason', [{ reason: 'Checks' }]],
      ['an element with a reason that is too long', [{ reason: 'a'.repeat(65) }]],
      ['an element with a reason that is not finite', [{ reason: Number.NaN }]],
      ['an element with a reason that is negative zero', [{ reason: -0 }]],
      ['an element with a polluted key', [pollutedEvent]],
      ['an element with a constructor key', [{ reason: 'checks', constructor: 'x' }]],
      ['an element with a prototype key', [{ reason: 'checks', prototype: 'x' }]],
      ['a cyclic element', [cyclicEvent]],
      ['an element with a foreign prototype', [notPlainEvent]],
      ['an element with a hidden key', [notEnumerableEvent]],
      ['an element with a symbol key', [symbolKeyedEvent]],
      ['an element that nests too deep', [{ reason: { deeper: { deepest: 1 } } }]],
      ['too many events for the node budget', new Array(2500).fill(wideEvent)],
    ];

    for (const [name, events] of cases) {
      expect(summarizeMergeParkReasons(events, types.isProxy), name).toEqual({ ok: false, reason: 'invalid-input' });
    }

    let getterCalls = 0;
    const elementWithGetter = [parkEvent('checks')];
    Object.defineProperty(elementWithGetter[0], 'reason', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('boom');
      },
    });
    expect(summarizeMergeParkReasons(elementWithGetter, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    const proxiedEvent = new Proxy(parkEvent('checks'), {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(summarizeMergeParkReasons([proxiedEvent], types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(trapCalls).toBe(0);

    let lengthGetterCalls = 0;
    const withLengthAccessor = Object.defineProperty({ 0: parkEvent('checks') }, 'length', {
      enumerable: true,
      get() {
        lengthGetterCalls += 1;
        return 1;
      },
    });
    expect(summarizeMergeParkReasons(withLengthAccessor, types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(lengthGetterCalls).toBe(0);

    const detectorThatThrows = (): boolean => {
      throw new Error('boom');
    };
    expect(summarizeMergeParkReasons([], detectorThatThrows)).toEqual({ ok: false, reason: 'invalid-input' });
    const notADetector = 'not-a-detector' as unknown as (value: unknown) => boolean;
    expect(summarizeMergeParkReasons([], notADetector)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('more park events than the cap are too-many-events', () => {
    const overCap = new Array(PARK_REASON_EVENT_CAP + 1).fill(parkEvent('checks'));
    expect(summarizeMergeParkReasons(overCap, types.isProxy)).toEqual({ ok: false, reason: 'too-many-events' });
    const sparseOverCap = new Array(PARK_REASON_EVENT_CAP + 1);
    expect(summarizeMergeParkReasons(sparseOverCap, types.isProxy)).toEqual({
      ok: false,
      reason: 'too-many-events',
    });
    const atCap = new Array(PARK_REASON_EVENT_CAP).fill(parkEvent('checks'));
    const summary = summarizeMergeParkReasons(atCap, types.isProxy);
    expect(summary.ok).toBe(true);
    if (!summary.ok) {
      return;
    }
    expect(summary.total).toBe(PARK_REASON_EVENT_CAP);
    expect(summary.counts.checks).toBe(PARK_REASON_EVENT_CAP);
  });
});
