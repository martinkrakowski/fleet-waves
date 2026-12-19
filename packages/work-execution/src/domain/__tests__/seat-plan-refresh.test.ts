import { describe, expect, it } from 'vitest';

import { planSeatPlanRefresh } from '../seat-plan-refresh.js';
import { seatPlanFamilyConflicts } from '../seat-selection.js';
import { SeatPlan, type SeatPlanProps } from '../value-objects/SeatPlan.vo.js';

const family = (model: string): string => model.split('/')[0] ?? model;
const sameFamily = (left: string, right: string): boolean => family(left) === family(right);

const fp = { id: 'fp-a', model: 'alpha/one', tool: 'opencode' };
const fixA = { id: 'fx-a', model: 'alpha/one', tool: 'opencode' };
const rvOld = { id: 'rv-old', model: 'old/rev' };
const rvNew = { id: 'rv-new', model: 'nova/rev' };
const fixNew = { id: 'fx-new', model: 'beta/two', tool: 'agy' };

function plan(overrides: Partial<SeatPlanProps> = {}): SeatPlanProps {
  return { version: 1, 'first-pass': [fp], fix: [fixA], review: [rvOld], ...overrides };
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    current: plan(),
    catalogPlan: plan({ fix: [fixA, fixNew], review: [rvNew] }),
    implementerModels: ['alpha/one'],
    barredSeatIds: [],
    lockedReviewSeatIndexes: [],
    sameFamily,
    ...overrides,
  };
}

describe('planSeatPlanRefresh', () => {
  it('appends a new fix seat and leaves the first-pass list and the used fix prefix unchanged', () => {
    const result = planSeatPlanRefresh(input());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.changed).toBe(true);
    expect(result.plan['first-pass']).toEqual([fp]);
    expect(result.plan.fix.map((seat) => seat.id)).toEqual(['fx-a', 'fx-new']);
    expect(result.added).toEqual(['fx-new']);
  });

  it('rebuilds the review list from the catalogue and drops a removed reviewer', () => {
    const result = planSeatPlanRefresh(input());
    expect(result.ok && result.plan.review.map((seat) => seat.id)).toEqual(['rv-new']);
  });

  it('excludes a reviewer whose family matches an implementer model of an earlier attempt', () => {
    const catalogPlan = plan({ fix: [fixA], review: [{ id: 'rv-earlier', model: 'gamma/rev' }, rvNew] });
    const result = planSeatPlanRefresh(input({ catalogPlan, implementerModels: ['alpha/one', 'gamma/earlier'] }));
    expect(result.ok && result.plan.review.map((seat) => seat.id)).toEqual(['rv-new']);
  });

  it('never adds a free-barred seat', () => {
    const catalogPlan = plan({ fix: [fixA, fixNew], review: [{ id: 'rv-barred', model: 'delta/rev' }, rvNew] });
    const result = planSeatPlanRefresh(input({ catalogPlan, barredSeatIds: ['fx-new', 'rv-barred'] }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.fix.map((seat) => seat.id)).toEqual(['fx-a']);
      expect(result.plan.review.map((seat) => seat.id)).toEqual(['rv-new']);
      expect(seatPlanFamilyConflicts(SeatPlan.create(result.plan).value!, sameFamily)).toEqual([]);
    }
  });

  it('skips a fix seat whose family matches a kept reviewer and reports it as dropped', () => {
    const catalogPlan = plan({ fix: [fixA, { id: 'fx-clash', model: 'nova/two', tool: 'agy' }], review: [rvNew] });
    const result = planSeatPlanRefresh(input({ catalogPlan }));
    expect(result.ok && result.dropped).toEqual(['fx-clash']);
    expect(result.ok && result.plan.fix.map((seat) => seat.id)).toEqual(['fx-a']);
  });

  it('excludes a reviewer that clashes only with a current fix seat', () => {
    const current = plan({ fix: [fixA, { id: 'fx-gamma', model: 'gamma/fix', tool: 'opencode' }] });
    const catalogPlan = plan({ fix: [fixA], review: [{ id: 'rv-gamma', model: 'gamma/rev' }, rvNew] });
    const result = planSeatPlanRefresh(input({ current, catalogPlan, implementerModels: ['alpha/one'] }));
    expect(result.ok && result.plan.review.map((seat) => seat.id)).toEqual(['rv-new']);
  });

  it('reaches family-conflict when the comparator disagrees with itself between the filter and the final check', () => {
    // The filters ask (fix model, reviewer model); the final plan-wide check asks (reviewer model, fix model).
    const asymmetric = (left: string, right: string): boolean => left.startsWith('nova/') && right.startsWith('beta/');
    expect(planSeatPlanRefresh(input({ sameFamily: asymmetric }))).toEqual({ ok: false, reason: 'family-conflict' });
    // A comparator that throws during the final check fails closed as malformed input, not as success.
    // The pair (reviewer, first-pass model) is asked three times by the filter and again by the final check.
    let pairCalls = 0;
    const lateThrow = (left: string, right: string): boolean => {
      if (left === 'nova/rev' && right === 'alpha/one') {
        pairCalls += 1;
        if (pairCalls > 3) {
          throw new Error('late');
        }
      }
      return sameFamily(left, right);
    };
    expect(planSeatPlanRefresh(input({ sameFamily: lateThrow }))).toEqual({ ok: false, reason: 'malformed-input' });
  });

  it('returns changed false for an unchanged plan', () => {
    const current = plan({ review: [rvNew] });
    const result = planSeatPlanRefresh(input({ current, catalogPlan: plan({ review: [rvNew] }) }));
    expect(result).toMatchObject({ ok: true, changed: false, added: [], dropped: [] });
  });

  it('refuses when no eligible reviewer is left', () => {
    const catalogPlan = plan({ review: [{ id: 'rv-same', model: 'alpha/rev' }] });
    expect(planSeatPlanRefresh(input({ catalogPlan }))).toEqual({ ok: false, reason: 'no-eligible-reviewer' });
  });

  it('refuses when a locked review index would move to another seat or model', () => {
    const current = plan({ review: [rvOld] });
    expect(planSeatPlanRefresh(input({ current, lockedReviewSeatIndexes: [0] }))).toEqual({
      ok: false,
      reason: 'locked-review-index-moved',
    });
    const sameIdOtherModel = plan({ review: [{ id: 'rv-old', model: 'zeta/rev' }] });
    expect(planSeatPlanRefresh(input({ current, catalogPlan: sameIdOtherModel, lockedReviewSeatIndexes: [0] }))).toEqual({
      ok: false,
      reason: 'locked-review-index-moved',
    });
    expect(planSeatPlanRefresh(input({ current, catalogPlan: plan({ review: [rvOld] }), lockedReviewSeatIndexes: [0] })).ok).toBe(true);
  });

  it('names an unparsable plan', () => {
    expect(planSeatPlanRefresh(input({ current: { version: 2 } }))).toEqual({ ok: false, reason: 'current-plan-invalid' });
    expect(planSeatPlanRefresh(input({ catalogPlan: { version: 1 } }))).toEqual({ ok: false, reason: 'catalog-plan-invalid' });
  });

  it('refuses a getter, Proxy, hole, over-long list or throwing family comparator', () => {
    const malformed = { ok: false, reason: 'malformed-input' };
    const getterInput = input();
    Object.defineProperty(getterInput, 'barredSeatIds', { enumerable: true, get: () => [] });
    expect(planSeatPlanRefresh(getterInput)).toEqual(malformed);
    const revoked = Proxy.revocable(input(), {});
    revoked.revoke();
    expect(planSeatPlanRefresh(revoked.proxy)).toEqual(malformed);
    const trapped = new Proxy(input(), { ownKeys: () => { throw new Error('trap'); } });
    expect(planSeatPlanRefresh(trapped)).toEqual(malformed);
    expect(planSeatPlanRefresh(null)).toEqual(malformed);
    expect(planSeatPlanRefresh('x')).toEqual(malformed);
    // eslint-disable-next-line no-sparse-arrays
    expect(planSeatPlanRefresh(input({ implementerModels: ['a', , 'b'] }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ implementerModels: Array.from({ length: 65 }, () => 'm') }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ barredSeatIds: [1] }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ lockedReviewSeatIndexes: [-1] }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ sameFamily: 'no' }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ sameFamily: () => { throw new Error('x'); } }))).toEqual(malformed);
    expect(planSeatPlanRefresh(input({ sameFamily: () => 'yes' }))).toEqual(malformed);
    const proxyPlan = new Proxy(plan(), { ownKeys: () => { throw new Error('trap'); } });
    expect(planSeatPlanRefresh(input({ current: proxyPlan }))).toEqual(malformed);
    const holey = plan();
    // eslint-disable-next-line no-sparse-arrays
    (holey as unknown as { fix: unknown[] }).fix = [fixA, , fixNew];
    expect(planSeatPlanRefresh(input({ catalogPlan: holey }))).toEqual({ ok: false, reason: 'catalog-plan-invalid' });
  });

  it('never mutates its input', () => {
    const given = input();
    const before = JSON.stringify(given);
    planSeatPlanRefresh(given);
    expect(JSON.stringify(given)).toBe(before);
  });
});
