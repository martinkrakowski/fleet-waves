/**
 * ADV1 tests for the advisory condition state machine and material-signature
 * projection. Every refusal is a typed reason and never echoes the rejected value.
 * Each title states what its body actually asserts.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  acknowledgeAdvisory,
  applyAdvisoryVerdict,
  computeMaterialSignature,
  evaluateAdvisoryStaleness,
  OPEN_FAIL_STREAK,
  RECOVER_OK_STREAK,
  recordAdvisoryDoctorAsk,
  recordAdvisoryPlaybookResult,
  shouldAskDoctorForAdvisory,
  STALE_AFTER_MS,
  type AdvisoryCondition,
  type AdvisoryNotificationKind,
  type InvariantId,
} from '../advisory-condition.js';

const isProxy = types.isProxy;
const NOW = '2026-12-02T12:00:00.000Z';
const SIG = 'a1b2c3d4e5f6a1b2';
const SIG2 = '0123456789abcdef';

function hour(n: number): string {
  return new Date(Date.parse(NOW) + n * 3_600_000).toISOString().replace('.000Z', '.000Z');
}

function makeCondition(overrides: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'proj-1',
    invariantId: 'INV1' as InvariantId,
    state: 'open',
    openedAtIso: NOW,
    lastVerdictAtIso: NOW,
    lastFailAtIso: NOW,
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: SIG,
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...overrides,
  };
}

function verdict(input: {
  condition?: AdvisoryCondition | null;
  projectId?: string;
  invariantId?: string;
  verdict?: string;
  materialSignature?: string;
  nowIso?: string;
  priorFailStreak?: number;
}) {
  return applyAdvisoryVerdict(
    {
      condition: input.condition === undefined ? null : input.condition,
      ...(('projectId' in input) ? { projectId: input.projectId } : { projectId: 'proj-1' }),
      ...(('invariantId' in input) ? { invariantId: input.invariantId } : { invariantId: 'INV1' }),
      ...(('verdict' in input) ? { verdict: input.verdict } : { verdict: 'fail' }),
      ...(('materialSignature' in input) ? { materialSignature: input.materialSignature } : { materialSignature: SIG }),
      ...(('nowIso' in input) ? { nowIso: input.nowIso } : { nowIso: NOW }),
      ...(input.priorFailStreak === undefined ? {} : { priorFailStreak: input.priorFailStreak }),
    },
    isProxy,
  );
}

describe('advisory condition state machine', () => {
  it('opens only on three consecutive fail verdicts and notifies once on open', () => {
    const first = verdict({ priorFailStreak: 0 });
    expect(first).toEqual({ ok: true, condition: null, notify: null });
    const second = verdict({ priorFailStreak: 1 });
    expect(second).toEqual({ ok: true, condition: null, notify: null });

    const opened = verdict({ priorFailStreak: 2, nowIso: hour(1) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.notify).toBe<AdvisoryNotificationKind | null>('open');
    expect(opened.condition).not.toBeNull();
    expect(opened.condition?.state).toBe('open');
    expect(opened.condition?.consecutiveFails).toBe(OPEN_FAIL_STREAK);
    expect(opened.condition?.openedAtIso).toBe(hour(1));
    expect(opened.condition?.lastFailAtIso).toBe(hour(1));
    expect(opened.condition?.consecutiveOk).toBe(0);

    // Two fails from a fresh null condition (no prior streak) do not open either.
    const fresh1 = verdict({ priorFailStreak: undefined });
    expect(fresh1).toEqual({ ok: true, condition: null, notify: null });
    const fresh2 = verdict({ priorFailStreak: 0 });
    expect(fresh2).toEqual({ ok: true, condition: null, notify: null });
  });

  it('resets consecutive fail streak on ok or unknown verdict before opening', () => {
    // Two fails, then an ok: the streak is gone, the next fail must not open.
    const afterOk = verdict({ priorFailStreak: 2, verdict: 'ok' });
    expect(afterOk).toEqual({ ok: true, condition: null, notify: null });
    const failAfterOk = verdict({ priorFailStreak: 0, nowIso: hour(1) });
    expect(failAfterOk).toEqual({ ok: true, condition: null, notify: null });

    // Two fails, then an unknown: same reset, and unknown never opens.
    const afterUnknown = verdict({ priorFailStreak: 2, verdict: 'unknown' });
    expect(afterUnknown).toEqual({ ok: true, condition: null, notify: null });
    const failAfterUnknown = verdict({ priorFailStreak: 0, nowIso: hour(2) });
    expect(failAfterUnknown).toEqual({ ok: true, condition: null, notify: null });

    // The same reset applies to an open condition's counters.
    const open = makeCondition();
    const okd = verdict({ condition: open, verdict: 'ok', nowIso: hour(1) });
    expect(okd.ok).toBe(true);
    if (!okd.ok || okd.condition === null) return;
    expect(okd.condition.consecutiveFails).toBe(0);
    const unknowned = verdict({ condition: okd.condition, verdict: 'unknown', nowIso: hour(2) });
    expect(unknowned.ok).toBe(true);
    if (!unknowned.ok || unknowned.condition === null) return;
    expect(unknowned.condition.consecutiveFails).toBe(0);
    expect(unknowned.condition.consecutiveOk).toBe(0);
    expect(unknowned.condition.state).toBe('open');
  });

  it('recovers only after three consecutive ok verdicts and notifies on recover', () => {
    const open = makeCondition();
    const ok1 = verdict({ condition: open, verdict: 'ok', nowIso: hour(1) });
    okdNotRecovered(ok1);
    const ok2 = verdict({ condition: conditionOf(ok1), verdict: 'ok', nowIso: hour(2) });
    okdNotRecovered(ok2);
    const ok3 = verdict({ condition: conditionOf(ok2), verdict: 'ok', nowIso: hour(3) });
    expect(ok3.ok).toBe(true);
    if (!ok3.ok || ok3.condition === null) return;
    expect(ok3.condition.state).toBe('recovered');
    expect(ok3.condition.recoveredAtIso).toBe(hour(3));
    expect(ok3.notify).toBe<AdvisoryNotificationKind | null>('recover');
    expect(ok3.condition.consecutiveOk).toBe(RECOVER_OK_STREAK);

    // An unknown verdict inside the streak breaks it and never recovers.
    const broken = verdict({ condition: conditionOf(ok2), verdict: 'unknown', nowIso: hour(3) });
    expect(broken.ok).toBe(true);
    if (!broken.ok || broken.condition === null) return;
    expect(broken.condition.state).toBe('open');
    expect(broken.condition.consecutiveOk).toBe(0);
    expect(broken.notify).toBeNull();

    // A fail also breaks the ok streak without notifying.
    const failed = verdict({ condition: conditionOf(ok2), verdict: 'fail', nowIso: hour(3) });
    expect(failed.ok).toBe(true);
    if (!failed.ok || failed.condition === null) return;
    expect(failed.condition.state).toBe('open');
    expect(failed.condition.consecutiveOk).toBe(0);
    expect(failed.condition.consecutiveFails).toBe(1);
    expect(failed.notify).toBeNull();
  });

  it('marks active condition stale after 24 hours with no verdict', () => {
    const open = makeCondition();
    const justBefore = evaluateAdvisoryStaleness({ condition: open, nowIso: hour(23) }, isProxy);
    expect(justBefore.ok).toBe(true);
    if (!justBefore.ok || justBefore.condition === null) return;
    expect(justBefore.condition.state).toBe('open');

    const stale = evaluateAdvisoryStaleness({ condition: open, nowIso: hour(24) }, isProxy);
    expect(stale.ok).toBe(true);
    if (!stale.ok || stale.condition === null) return;
    expect(stale.condition.state).toBe('stale');
    expect(stale.condition.staleAtIso).toBe(hour(24));
    expect(stale.notify).toBeNull();
    expect(Date.parse(hour(24)) - Date.parse(open.lastVerdictAtIso)).toBe(STALE_AFTER_MS);
    // Staleness changes only the state: the verdict counters keep their values, so
    // a fail inside the staleness threshold carries the persisted streak forward.
    expect(stale.condition.consecutiveFails).toBe(open.consecutiveFails);
    expect(stale.condition.consecutiveOk).toBe(open.consecutiveOk);

    // Only active conditions go stale; recovered and stale ones are returned unchanged.
    const recovered = makeCondition({ state: 'recovered', recoveredAtIso: NOW });
    const recoveredRead = evaluateAdvisoryStaleness({ condition: recovered, nowIso: hour(48) }, isProxy);
    expect(recoveredRead.ok).toBe(true);
    if (!recoveredRead.ok) return;
    expect(recoveredRead.condition).toEqual(recovered);

    // A null condition is refused, not fabricated.
    expect(evaluateAdvisoryStaleness({ condition: null, nowIso: hour(24) }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('carries a stale or recovered fail streak into the next fail and reopens at the threshold', () => {
    // A stale condition carrying consecutiveFails=2 reopens on the first fresh fail:
    // nextFails = condition.consecutiveFails + 1 = OPEN_FAIL_STREAK.
    const stale = makeCondition({ state: 'stale', staleAtIso: NOW, consecutiveFails: 2 });
    const reopen = verdict({ condition: stale, nowIso: hour(1) });
    expect(reopen.ok).toBe(true);
    if (!reopen.ok || reopen.condition === null) return;
    expect(reopen.condition.state).toBe('open');
    expect(reopen.condition.consecutiveFails).toBe(OPEN_FAIL_STREAK);
    expect(reopen.condition.openedAtIso).toBe(hour(1));
    expect(reopen.notify).toBe<AdvisoryNotificationKind | null>('open');

    // A stale condition carrying consecutiveFails=1 stays stale on the first fail
    // (1 + 1 = 2) and reopens on the second (2 + 1 = 3).
    const staleLow = makeCondition({ state: 'stale', staleAtIso: NOW, consecutiveFails: 1 });
    const firstFail = verdict({ condition: staleLow, nowIso: hour(1) });
    expect(firstFail.ok).toBe(true);
    if (!firstFail.ok || firstFail.condition === null) return;
    expect(firstFail.condition.state).toBe('stale');
    expect(firstFail.condition.consecutiveFails).toBe(2);
    expect(firstFail.condition.consecutiveOk).toBe(0);
    expect(firstFail.notify).toBeNull();
    const secondFail = verdict({ condition: firstFail.condition, nowIso: hour(2) });
    expect(secondFail.ok).toBe(true);
    if (!secondFail.ok || secondFail.condition === null) return;
    expect(secondFail.condition.state).toBe('open');
    expect(secondFail.condition.consecutiveFails).toBe(OPEN_FAIL_STREAK);
    expect(secondFail.notify).toBe<AdvisoryNotificationKind | null>('open');

    // The same carry-over applies to a recovered condition with a high persisted streak.
    const recovered = makeCondition({ state: 'recovered', recoveredAtIso: NOW, consecutiveFails: 2 });
    const recoveredReopen = verdict({ condition: recovered, nowIso: hour(1) });
    expect(recoveredReopen.ok).toBe(true);
    if (!recoveredReopen.ok || recoveredReopen.condition === null) return;
    expect(recoveredReopen.condition.state).toBe('open');
    expect(recoveredReopen.condition.consecutiveFails).toBe(OPEN_FAIL_STREAK);
    expect(recoveredReopen.notify).toBe<AdvisoryNotificationKind | null>('open');

    // A recovered condition with no persisted streak stays recovered on the first fail.
    const recoveredLow = makeCondition({ state: 'recovered', recoveredAtIso: NOW, consecutiveFails: 0 });
    const lowFail = verdict({ condition: recoveredLow, nowIso: hour(1) });
    expect(lowFail.ok).toBe(true);
    if (!lowFail.ok || lowFail.condition === null) return;
    expect(lowFail.condition.state).toBe('recovered');
    expect(lowFail.condition.consecutiveFails).toBe(1);
    expect(lowFail.condition.consecutiveOk).toBe(0);
    expect(lowFail.notify).toBeNull();
  });

  it('resets the fail streak to 1 across a 24-hour verdict gap instead of reopening', () => {
    expect(Date.parse(hour(24)) - Date.parse(NOW)).toBe(STALE_AFTER_MS);
    for (const state of ['stale', 'recovered'] as const) {
      const inactive = makeCondition({
        state,
        staleAtIso: state === 'stale' ? NOW : null,
        recoveredAtIso: state === 'recovered' ? NOW : null,
        consecutiveFails: 2,
      });
      const first = verdict({ condition: inactive, nowIso: hour(24) });
      expect(first.ok).toBe(true);
      if (!first.ok || first.condition === null) return;
      expect(first.condition.state).toBe(state);
      expect(first.condition.consecutiveFails).toBe(1);
      expect(first.condition.consecutiveOk).toBe(0);
      expect(first.condition.lastVerdictAtIso).toBe(hour(24));
      expect(first.notify).toBeNull();

      const second = verdict({ condition: first.condition, nowIso: hour(25) });
      expect(second.ok).toBe(true);
      if (!second.ok || second.condition === null) return;
      expect(second.condition.consecutiveFails).toBe(2);
      expect(second.notify).toBeNull();

      const reopen = verdict({ condition: second.condition, nowIso: hour(26) });
      expect(reopen.ok).toBe(true);
      if (!reopen.ok || reopen.condition === null) return;
      expect(reopen.condition.state).toBe('open');
      expect(reopen.condition.consecutiveFails).toBe(OPEN_FAIL_STREAK);
      expect(reopen.notify).toBe<AdvisoryNotificationKind | null>('open');
    }

    const active = makeCondition({ consecutiveFails: 2 });
    const acrossGap = verdict({ condition: active, nowIso: hour(24) });
    expect(acrossGap.ok).toBe(true);
    if (!acrossGap.ok || acrossGap.condition === null) return;
    expect(acrossGap.condition.state).toBe('open');
    expect(acrossGap.condition.consecutiveFails).toBe(1);
    expect(acrossGap.notify).toBeNull();

    expect(verdict({ condition: acrossGap.condition, nowIso: new Date(Date.parse(hour(24)) - 1).toISOString() })).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });
  });

  it('resets the ok streak to 1 across a 24-hour verdict gap instead of recovering', () => {
    const active = makeCondition({ consecutiveOk: 2, consecutiveFails: 0 });
    const first = verdict({ condition: active, verdict: 'ok', nowIso: hour(24) });
    expect(first.ok).toBe(true);
    if (!first.ok || first.condition === null) return;
    expect(first.condition.state).toBe('open');
    expect(first.condition.consecutiveOk).toBe(1);
    expect(first.condition.consecutiveFails).toBe(0);
    expect(first.condition.lastVerdictAtIso).toBe(hour(24));
    expect(first.notify).toBeNull();

    const second = verdict({ condition: first.condition, verdict: 'ok', nowIso: hour(25) });
    expect(second.ok).toBe(true);
    if (!second.ok || second.condition === null) return;
    expect(second.condition.consecutiveOk).toBe(2);
    expect(second.notify).toBeNull();

    const recovered = verdict({ condition: second.condition, verdict: 'ok', nowIso: hour(26) });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok || recovered.condition === null) return;
    expect(recovered.condition.state).toBe('recovered');
    expect(recovered.condition.consecutiveOk).toBe(RECOVER_OK_STREAK);
    expect(recovered.notify).toBe<AdvisoryNotificationKind | null>('recover');
  });

  it('carries fail and ok streaks over strictly inside the 24-hour gap', () => {
    const justBefore = new Date(Date.parse(NOW) + STALE_AFTER_MS - 1).toISOString();
    for (const state of ['stale', 'recovered'] as const) {
      const inactive = makeCondition({
        state,
        staleAtIso: state === 'stale' ? NOW : null,
        recoveredAtIso: state === 'recovered' ? NOW : null,
        consecutiveFails: 2,
      });
      const reopen = verdict({ condition: inactive, nowIso: justBefore });
      expect(reopen.ok).toBe(true);
      if (!reopen.ok || reopen.condition === null) return;
      expect(reopen.condition.state).toBe('open');
      expect(reopen.condition.consecutiveFails).toBe(OPEN_FAIL_STREAK);
      expect(reopen.notify).toBe<AdvisoryNotificationKind | null>('open');
    }

    const active = makeCondition({ consecutiveOk: 2, consecutiveFails: 0 });
    const recovered = verdict({ condition: active, verdict: 'ok', nowIso: justBefore });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok || recovered.condition === null) return;
    expect(recovered.condition.state).toBe('recovered');
    expect(recovered.condition.consecutiveOk).toBe(RECOVER_OK_STREAK);
    expect(recovered.notify).toBe<AdvisoryNotificationKind | null>('recover');
  });

  it('transitions open to acknowledged to acting and refuses invalid transitions', () => {
    const open = makeCondition();
    const acked = acknowledgeAdvisory({ condition: open, nowIso: hour(1) }, isProxy);
    expect(acked.ok).toBe(true);
    if (!acked.ok || acked.condition === null) return;
    expect(acked.condition.state).toBe('acknowledged');
    expect(acked.condition.acknowledgedAtIso).toBe(hour(1));
    expect(acked.notify).toBeNull();

    // Acknowledging again, or from acting/recovered/stale, is refused.
    expect(acknowledgeAdvisory({ condition: acked.condition, nowIso: hour(2) }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-transition',
    });
    expect(acknowledgeAdvisory({ condition: makeCondition({ state: 'acting' }), nowIso: hour(2) }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-transition',
    });
    expect(acknowledgeAdvisory({ condition: null, nowIso: hour(2) }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A clock earlier than the condition's opening is refused.
    expect(acknowledgeAdvisory({ condition: open, nowIso: '2026-12-02T11:00:00.000Z' }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });

    // A playbook result moves an acknowledged condition to acting and keeps the first acting time.
    const acting = recordAdvisoryPlaybookResult({ condition: acked.condition, resultCode: 'run-1', nowIso: hour(2) }, isProxy);
    expect(acting.ok).toBe(true);
    if (!acting.ok || acting.condition === null) return;
    expect(acting.condition.state).toBe('acting');
    expect(acting.condition.actingAtIso).toBe(hour(2));
    expect(acting.condition.lastPlaybookResult).toBe('run-1');
    const again = recordAdvisoryPlaybookResult({ condition: acting.condition, resultCode: 'run-2', nowIso: hour(3) }, isProxy);
    expect(again.ok).toBe(true);
    if (!again.ok || again.condition === null) return;
    expect(again.condition.actingAtIso).toBe(hour(2));
    expect(again.condition.lastPlaybookResult).toBe('run-2');

    // recovered and stale refuse both a playbook result and a doctor ask.
    for (const state of ['recovered', 'stale'] as const) {
      const condition = makeCondition({ state, ...(state === 'recovered' ? { recoveredAtIso: NOW } : { staleAtIso: NOW }) });
      expect(recordAdvisoryPlaybookResult({ condition, resultCode: 'run-1', nowIso: hour(1) }, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-transition',
      });
      expect(recordAdvisoryDoctorAsk({ condition, askedSignature: SIG, nowIso: hour(1) }, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-transition',
      });
    }

    // A doctor ask records the signature and count on an active condition.
    const asked = recordAdvisoryDoctorAsk({ condition: open, askedSignature: SIG, nowIso: hour(1) }, isProxy);
    expect(asked.ok).toBe(true);
    if (!asked.ok || asked.condition === null) return;
    expect(asked.condition.askCount).toBe(1);
    expect(asked.condition.lastAskedAtIso).toBe(hour(1));
    expect(asked.condition.lastAskedSignature).toBe(SIG);
    expect(asked.notify).toBeNull();
  });

  it('enforces 1h, 4h, 24h backoff and allows immediate re-ask on signature change or playbook result', () => {
    const base = makeCondition({ lastAskedAtIso: NOW, lastAskedSignature: SIG, askCount: 1 });

    // askCount 1: held before 1h, due at 1h.
    expect(
      shouldAskDoctorForAdvisory({ condition: base, currentSignature: SIG, nowIso: hour(0.5) }, isProxy),
    ).toEqual({ ok: true, ask: false, reason: 'backoff-hold' });
    expect(
      shouldAskDoctorForAdvisory({ condition: base, currentSignature: SIG, nowIso: hour(1) }, isProxy),
    ).toEqual({ ok: true, ask: true, reason: 'backoff-due' });

    // askCount 2: held before 4h, due at 4h.
    const two = { ...base, askCount: 2 };
    expect(
      shouldAskDoctorForAdvisory({ condition: two, currentSignature: SIG, nowIso: hour(3.9) }, isProxy),
    ).toEqual({ ok: true, ask: false, reason: 'backoff-hold' });
    expect(
      shouldAskDoctorForAdvisory({ condition: two, currentSignature: SIG, nowIso: hour(4) }, isProxy),
    ).toEqual({ ok: true, ask: true, reason: 'backoff-due' });

    // askCount 3 and beyond: 24h.
    const three = { ...base, askCount: 3 };
    expect(
      shouldAskDoctorForAdvisory({ condition: three, currentSignature: SIG, nowIso: hour(23) }, isProxy),
    ).toEqual({ ok: true, ask: false, reason: 'backoff-hold' });
    expect(
      shouldAskDoctorForAdvisory({ condition: three, currentSignature: SIG, nowIso: hour(24) }, isProxy),
    ).toEqual({ ok: true, ask: true, reason: 'backoff-due' });

    // A changed signature re-asks immediately.
    expect(
      shouldAskDoctorForAdvisory({ condition: base, currentSignature: SIG2, nowIso: hour(0.1) }, isProxy),
    ).toEqual({ ok: true, ask: true, reason: 'signature-changed' });

    // A playbook result newer than the last ask re-asks immediately.
    const withResult = { ...base, playbookResultAtIso: hour(0.5), lastPlaybookResult: 'run-1' };
    expect(
      shouldAskDoctorForAdvisory({ condition: withResult, currentSignature: SIG, nowIso: hour(0.6) }, isProxy),
    ).toEqual({ ok: true, ask: true, reason: 'playbook-result' });

    // A never-asked condition asks for the initial open; a null or inactive one never asks.
    expect(shouldAskDoctorForAdvisory({ condition: makeCondition(), currentSignature: SIG, nowIso: NOW }, isProxy)).toEqual({
      ok: true,
      ask: true,
      reason: 'initial-open',
    });
    expect(shouldAskDoctorForAdvisory({ condition: null, currentSignature: SIG, nowIso: NOW }, isProxy)).toEqual({
      ok: true,
      ask: false,
      reason: 'not-open',
    });
    expect(
      shouldAskDoctorForAdvisory(
        { condition: makeCondition({ state: 'recovered', recoveredAtIso: NOW }), currentSignature: SIG, nowIso: NOW },
        isProxy,
      ),
    ).toEqual({ ok: true, ask: false, reason: 'not-open' });
  });

  it('keeps the newer playbook result when an older replay is recorded', () => {
    // A first playbook run at +6h stores its result.
    const first = recordAdvisoryPlaybookResult({ condition: makeCondition(), resultCode: 'run-2', nowIso: hour(6) }, isProxy);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.condition?.lastPlaybookResult).toBe('run-2');
    expect(first.condition?.playbookResultAtIso).toBe(hour(6));

    // An out-of-order replay of an older run at +2h must not erase the newer result,
    // because shouldAskDoctorForAdvisory keys the playbook-result re-ask on it.
    const replay = recordAdvisoryPlaybookResult(
      { condition: first.condition ?? makeCondition(), resultCode: 'run-1', nowIso: hour(2) },
      isProxy,
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.condition?.state).toBe('acting');
    expect(replay.condition?.lastPlaybookResult).toBe('run-2');
    expect(replay.condition?.playbookResultAtIso).toBe(hour(6));

    // A result at or after the stored one still overwrites.
    const newer = recordAdvisoryPlaybookResult(
      { condition: replay.condition, resultCode: 'run-3', nowIso: hour(7) },
      isProxy,
    );
    expect(newer.ok).toBe(true);
    if (!newer.ok) return;
    expect(newer.condition?.lastPlaybookResult).toBe('run-3');
    expect(newer.condition?.playbookResultAtIso).toBe(hour(7));
  });

  it('refuses a doctor ask replay dated before the stored last ask', () => {
    // An ask recorded at +2h anchors the backoff clock there.
    const asked = recordAdvisoryDoctorAsk({ condition: makeCondition(), askedSignature: SIG, nowIso: hour(2) }, isProxy);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;
    expect(asked.condition?.lastAskedAtIso).toBe(hour(2));
    expect(asked.condition?.askCount).toBe(1);

    // A replay of an older ask at +1h must not rewind the anchor: the 1h hold is
    // measured from the stored ask at +2h, so the replay is refused outright.
    const replay = recordAdvisoryDoctorAsk(
      { condition: asked.condition ?? makeCondition(), askedSignature: SIG, nowIso: hour(1) },
      isProxy,
    );
    expect(replay).toEqual({ ok: false, reason: 'invalid-timestamp' });

    // A later ask still records normally.
    const later = recordAdvisoryDoctorAsk(
      { condition: asked.condition ?? makeCondition(), askedSignature: SIG, nowIso: hour(3) },
      isProxy,
    );
    expect(later.ok).toBe(true);
    if (!later.ok) return;
    expect(later.condition?.lastAskedAtIso).toBe(hour(3));
    expect(later.condition?.askCount).toBe(2);
  });

  it('emits notification kinds only for open, escalate, and recover', () => {
    const seen: AdvisoryNotificationKind[] = [];
    const opened = verdict({ priorFailStreak: 2, nowIso: hour(1) });
    expect(opened.ok ? opened.notify : null).toBe<AdvisoryNotificationKind | null>('open');

    // Subsequent fails, oks, unknowns, acknowledge, playbook result and plain asks stay silent.
    const failAgain = verdict({ condition: conditionOf(opened), nowIso: hour(2) });
    if (failAgain.ok && failAgain.notify !== null) seen.push(failAgain.notify);
    const oked = verdict({ condition: conditionOf(failAgain), verdict: 'ok', nowIso: hour(3) });
    if (oked.ok && oked.notify !== null) seen.push(oked.notify);
    const unknowned = verdict({ condition: conditionOf(oked), verdict: 'unknown', nowIso: hour(4) });
    if (unknowned.ok && unknowned.notify !== null) seen.push(unknowned.notify);
    const acked = acknowledgeAdvisory({ condition: conditionOf(unknowned), nowIso: hour(5) }, isProxy);
    if (acked.ok && acked.notify !== null) seen.push(acked.notify);
    const acting = recordAdvisoryPlaybookResult({ condition: conditionOf(acked), resultCode: 'run-1', nowIso: hour(6) }, isProxy);
    if (acting.ok && acting.notify !== null) seen.push(acting.notify);
    const asked = recordAdvisoryDoctorAsk({ condition: conditionOf(acting), askedSignature: SIG, nowIso: hour(7) }, isProxy);
    if (asked.ok && asked.notify !== null) seen.push(asked.notify);
    expect(seen).toEqual([]);

    // Escalated asks notify exactly 'escalate'.
    const escalated = recordAdvisoryDoctorAsk(
      { condition: conditionOf(acting), askedSignature: SIG, nowIso: hour(7), escalated: true },
      isProxy,
    );
    expect(escalated.ok).toBe(true);
    expect(escalated.ok ? escalated.notify : null).toBe<AdvisoryNotificationKind | null>('escalate');

    // Recovery notifies exactly 'recover'.
    let condition = conditionOf(escalated);
    for (let i = 1; i <= 2; i += 1) {
      const ok = verdict({ condition, verdict: 'ok', nowIso: hour(7 + i) });
      condition = conditionOf(ok);
    }
    const recovered = verdict({ condition, verdict: 'ok', nowIso: hour(10) });
    expect(recovered.ok ? recovered.notify : null).toBe<AdvisoryNotificationKind | null>('recover');
  });
});

function conditionOf(result: { ok: boolean; condition?: AdvisoryCondition | null }): AdvisoryCondition {
  if (!result.ok || !result.condition) throw new Error('expected a successful result with a condition');
  return result.condition;
}

function okdNotRecovered(result: { ok: boolean; condition?: AdvisoryCondition | null; notify?: AdvisoryNotificationKind | null }): void {
  expect(result.ok).toBe(true);
  expect(result.condition?.state).toBe('open');
  expect(result.notify ?? null).toBeNull();
}

describe('material signature projection', () => {
  it('computeMaterialSignature ignores INV11 pass jitter and changes on slowestPhase or p50 bucket', () => {
    const evidence = ['p50s=90 max=120', 'maxs=150 limit=180', 'passes=4', 'slowestPhase=plan calls=7'];
    const base = computeMaterialSignature({ invariantId: 'INV11', evidence }, isProxy);
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    expect(base.projectedTokens).toEqual(['phase=plan', 'p50=<=120s']);
    expect(base.signature).toMatch(/^[0-9a-f]{16}$/);

    // Pass-to-pass jitter: call counts, maxs, pass count and small p50 drift stay in the bucket.
    for (const jitter of [
      ['p50s=100 max=120', 'maxs=200 limit=180', 'passes=9', 'slowestPhase=plan calls=12'],
      ['p50s=90 max=120', 'maxs=150 limit=180', 'passes=4', 'slowestPhase=plan calls=1'],
    ]) {
      const same = computeMaterialSignature({ invariantId: 'INV11', evidence: jitter }, isProxy);
      expect(same.ok).toBe(true);
      if (same.ok) expect(same.signature).toBe(base.signature);
    }

    // A different slowest phase changes the signature.
    const otherPhase = computeMaterialSignature(
      { invariantId: 'INV11', evidence: ['p50s=90 max=120', 'maxs=150 limit=180', 'passes=4', 'slowestPhase=dispatch calls=7'] },
      isProxy,
    );
    expect(otherPhase.ok).toBe(true);
    if (otherPhase.ok) expect(otherPhase.signature).not.toBe(base.signature);

    // A p50 crossing into the next bucket changes the signature.
    const otherBucket = computeMaterialSignature(
      { invariantId: 'INV11', evidence: ['p50s=200 max=120', 'maxs=150 limit=180', 'passes=4', 'slowestPhase=plan calls=7'] },
      isProxy,
    );
    expect(otherBucket.ok).toBe(true);
    if (otherBucket.ok) {
      expect(otherBucket.projectedTokens).toEqual(['phase=plan', 'p50=121-300s']);
      expect(otherBucket.signature).not.toBe(base.signature);
    }

    // Two buckets whose digest text would collide under digit-run bucketing — `121-300s`
    // and `301-600s` both consist only of 3-digit runs — stay distinct signatures.
    const midBucket = computeMaterialSignature(
      { invariantId: 'INV11', evidence: ['p50s=200', 'slowestPhase=plan'] },
      isProxy,
    );
    const nextBucket = computeMaterialSignature(
      { invariantId: 'INV11', evidence: ['p50s=400', 'slowestPhase=plan'] },
      isProxy,
    );
    expect(midBucket.ok).toBe(true);
    expect(nextBucket.ok).toBe(true);
    if (midBucket.ok && nextBucket.ok) {
      expect(midBucket.projectedTokens).toEqual(['phase=plan', 'p50=121-300s']);
      expect(nextBucket.projectedTokens).toEqual(['phase=plan', 'p50=301-600s']);
      expect(nextBucket.signature).not.toBe(midBucket.signature);
    }

    // Every distinct p50 bucket keeps its own signature against the same phase.
    const buckets = ['p50s=90', 'p50s=200', 'p50s=400', 'p50s=700'].map((p50) => {
      const result = computeMaterialSignature({ invariantId: 'INV11', evidence: [p50, 'slowestPhase=plan'] }, isProxy);
      expect(result.ok).toBe(true);
      return result.ok ? result.signature : '';
    });
    expect(new Set(buckets).size).toBe(4);
  });

  it('computeMaterialSignature treats a missing INV11 field as none, not as a default bucket', () => {
    // Evidence carrying only the phase must not digest like a full sample with a
    // small p50: a dropped timing sample has to change the signature.
    const phaseOnly = computeMaterialSignature({ invariantId: 'INV11', evidence: ['slowestPhase=plan'] }, isProxy);
    const phaseAndP50 = computeMaterialSignature(
      { invariantId: 'INV11', evidence: ['p50s=90', 'slowestPhase=plan'] },
      isProxy,
    );
    expect(phaseOnly.ok).toBe(true);
    expect(phaseAndP50.ok).toBe(true);
    if (phaseOnly.ok && phaseAndP50.ok) {
      expect(phaseOnly.projectedTokens).toEqual(['phase=plan', 'p50=none']);
      expect(phaseOnly.signature).not.toBe(phaseAndP50.signature);
    }

    // Likewise a p50 without a phase differs from a full sample, and a sample with
    // neither field is its own signature.
    const p50Only = computeMaterialSignature({ invariantId: 'INV11', evidence: ['p50s=90'] }, isProxy);
    const neither = computeMaterialSignature({ invariantId: 'INV11', evidence: ['passes=4'] }, isProxy);
    expect(p50Only.ok).toBe(true);
    expect(neither.ok).toBe(true);
    if (p50Only.ok && neither.ok && phaseAndP50.ok && phaseOnly.ok) {
      expect(p50Only.projectedTokens).toEqual(['phase=none', 'p50=<=120s']);
      expect(p50Only.signature).not.toBe(phaseAndP50.signature);
      expect(neither.projectedTokens).toEqual(['phase=none', 'p50=none']);
      expect(neither.signature).not.toBe(phaseOnly.signature);
      expect(neither.signature).not.toBe(p50Only.signature);
    }
  });

  it('computeMaterialSignature produces stable blind signature across changing unknown counts', () => {
    const blindA = computeMaterialSignature(
      { invariantId: 'INV3', evidence: ['kind:probe-unavailable', 'sentinel-blind', 'consecutive-unknown=6'] },
      isProxy,
    );
    const blindB = computeMaterialSignature(
      { invariantId: 'INV3', evidence: ['kind:probe-unavailable', 'sentinel-blind', 'consecutive-unknown=41'] },
      isProxy,
    );
    expect(blindA.ok).toBe(true);
    expect(blindB.ok).toBe(true);
    if (!blindA.ok || !blindB.ok) return;
    expect(blindA.projectedTokens).toEqual(['blind', 'INV3']);
    expect(blindB.signature).toBe(blindA.signature);

    // A non-blind evidence set for the same invariant projects differently.
    const sighted = computeMaterialSignature({ invariantId: 'INV3', evidence: ['roots-below-min=2'] }, isProxy);
    expect(sighted.ok).toBe(true);
    if (sighted.ok) expect(sighted.signature).not.toBe(blindA.signature);
  });

  it('INV23 is the same condition while its findings are the same, whatever the counts', () => {
    const sign = (evidence: readonly string[]) => {
      const answer = computeMaterialSignature({ invariantId: 'INV23', evidence }, isProxy);
      return answer.ok ? answer.signature : answer.reason;
    };
    const finding = 'failing host-a/worker@1.service';
    expect(sign(['findings=1', 'jobs=3 settling=0', finding])).toBe(sign(['findings=1', 'jobs=9 settling=2', finding]));
    expect(sign(['findings=1', finding])).not.toBe(sign(['findings=1', 'failing host-a/worker@2.service']));
  });

  it('projects each invariant onto its fixed evidence tokens and never truncates an INV17 branch name at 128 characters', () => {
    // INV2 reads `margin=<n>` with no whitespace, and keeps the sign distinction.
    const marginPositive = computeMaterialSignature({ invariantId: 'INV2', evidence: ['margin=3', 'required=1'] }, isProxy);
    const marginNegative = computeMaterialSignature({ invariantId: 'INV2', evidence: ['margin=-3', 'required=1'] }, isProxy);
    expect(marginPositive.ok && marginNegative.ok).toBe(true);
    if (marginPositive.ok) expect(marginPositive.projectedTokens).toEqual(['margin>0', 'margin#1-4']);
    if (marginNegative.ok) expect(marginNegative.projectedTokens).toEqual(['margin<=0', 'margin#1-4']);
    if (marginPositive.ok && marginNegative.ok) expect(marginNegative.signature).not.toBe(marginPositive.signature);

    // A fractional negative margin buckets its absolute value, not the floor of the signed value.
    const marginFraction = computeMaterialSignature({ invariantId: 'INV2', evidence: ['margin=-4.1', 'required=1'] }, isProxy);
    const marginWhole = computeMaterialSignature({ invariantId: 'INV2', evidence: ['margin=-4', 'required=1'] }, isProxy);
    const marginFive = computeMaterialSignature({ invariantId: 'INV2', evidence: ['margin=-5', 'required=1'] }, isProxy);
    expect(marginFraction.ok && marginWhole.ok && marginFive.ok).toBe(true);
    if (marginFraction.ok) expect(marginFraction.projectedTokens).toEqual(['margin<=0', 'margin#1-4']);
    if (marginFraction.ok && marginWhole.ok) expect(marginFraction.signature).toBe(marginWhole.signature);
    if (marginFraction.ok && marginFive.ok) expect(marginFraction.signature).not.toBe(marginFive.signature);

    // INV7 keeps all four present/lapsed combinations distinct.
    const combos = ['true,true', 'true,false', 'false,true', 'false,false'].map((pair) => {
      const [present, lapsed] = pair.split(',');
      const result = computeMaterialSignature(
        { invariantId: 'INV7', evidence: [`present=${present}`, `lapsed=${lapsed}`, 'activeRuns=2'] },
        isProxy,
      );
      expect(result.ok).toBe(true);
      return result.ok ? result.signature : '';
    });
    expect(new Set(combos).size).toBe(4);

    // INV19 keeps the state alone: the pending count and the age change every pass.
    const stalled = computeMaterialSignature(
      { invariantId: 'INV19', evidence: ['state=failing', 'pending=9', 'lastExportMin=75', 'thresholdMin=60'] },
      isProxy,
    );
    expect(stalled.ok && stalled.projectedTokens).toEqual(['state=failing']);
    // INV9 keeps corrupt records and a nearly full fence-mark file apart; the exact fill is jitter.
    const inv9 = (...evidence: string[]) => {
      const result = computeMaterialSignature({ invariantId: 'INV9', evidence }, isProxy);
      return result.ok ? result : { projectedTokens: [], signature: '' };
    };
    const nearLimit = inv9('corrupt=0', 'check=fence-marks-near-limit', 'fenceMarksPercent=75');
    expect(nearLimit.projectedTokens).toContain('fence-marks-near-limit');
    expect(inv9('corrupt=0', 'check=fence-marks-near-limit', 'fenceMarksPercent=92').signature).toBe(nearLimit.signature);
    expect(inv9('corrupt=1', 'fenceMarksPercent=3').signature).not.toBe(nearLimit.signature);

    // INV12 distinguishes an exhausted role (error) from a partly usable one (degraded), sorted.
    const chains = computeMaterialSignature(
      { invariantId: 'INV12', evidence: ['review usable=1/3 seat-a:no-provider', 'plan usable=0/3 error seat-b:unhealthy'] },
      isProxy,
    );
    expect(chains.ok).toBe(true);
    if (chains.ok) expect(chains.projectedTokens).toEqual(['plan:error', 'review:degraded']);

    // Two branch names that differ only after character 128 get different signatures.
    const prefix = 'a'.repeat(128);
    const branchX = computeMaterialSignature(
      { invariantId: 'INV17', evidence: ['check=default-branch-required-ci', `branch=${prefix}x`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    const branchY = computeMaterialSignature(
      { invariantId: 'INV17', evidence: ['check=default-branch-required-ci', `branch=${prefix}y`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    expect(branchX.ok).toBe(true);
    expect(branchY.ok).toBe(true);
    if (!branchX.ok || !branchY.ok) return;
    expect(branchX.projectedTokens[0]).toBe(`branch=${prefix}x`);
    expect(branchY.projectedTokens[0]).toBe(`branch=${prefix}y`);
    expect(branchX.signature).not.toBe(branchY.signature);

    // The same evidence always projects to the same signature.
    const again = computeMaterialSignature(
      { invariantId: 'INV17', evidence: ['check=default-branch-required-ci', `branch=${prefix}x`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.signature).toBe(branchX.signature);

    // Branch names that differ only in a numeric suffix stay distinct: the digest
    // must not bucket the digits of the branch name by magnitude.
    const release1 = computeMaterialSignature(
      { invariantId: 'INV17', evidence: [`branch=release-1`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    const release2 = computeMaterialSignature(
      { invariantId: 'INV17', evidence: [`branch=release-2`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    expect(release1.ok).toBe(true);
    expect(release2.ok).toBe(true);
    if (!release1.ok || !release2.ok) return;
    expect(release1.projectedTokens[0]).toBe('branch=release-1');
    expect(release2.projectedTokens[0]).toBe('branch=release-2');
    expect(release1.signature).not.toBe(release2.signature);

    // A literal `~` in a branch name must not collide with an escaped digit: `release-1`
    // and `release-~b` are different branches and must digest differently.
    const releaseTilde = computeMaterialSignature(
      { invariantId: 'INV17', evidence: [`branch=release-~b`, 'head=00112233445566778899aabbccddeeff00112233', 'state=red'] },
      isProxy,
    );
    expect(releaseTilde.ok).toBe(true);
    if (!releaseTilde.ok || !release1.ok) return;
    expect(releaseTilde.signature).not.toBe(release1.signature);

    // Two heads differing only in digit positions are also kept distinct.
    const headA = computeMaterialSignature(
      { invariantId: 'INV17', evidence: ['branch=main', 'head=aaaaaaaaaaaaaaaaaaaaaaaa11111111aaaaaaaaaaaaaaaa', 'state=red'] },
      isProxy,
    );
    const headB = computeMaterialSignature(
      { invariantId: 'INV17', evidence: ['branch=main', 'head=aaaaaaaaaaaaaaaaaaaaaaaa22222222aaaaaaaaaaaaaaaa', 'state=red'] },
      isProxy,
    );
    expect(headA.ok && headB.ok).toBe(true);
    if (headA.ok && headB.ok) expect(headA.signature).not.toBe(headB.signature);
  });
});

describe('hostile and invalid input', () => {
  it('refuses null, undefined, wrong primitives, sparse arrays, and lying length without throwing', () => {
    // Built without a sparse-array literal so no lint rule needs to be suppressed for it.
    const sparse: unknown[] = new Array(3);
    sparse[0] = 1;
    sparse[2] = 3;
    const lying: unknown = { length: 1e9, 0: 'x' };
    const huge = new Array(1e9);
    for (const bad of [null, undefined, 0, 1.5, true, false, 'x', Symbol('s'), BigInt(1), sparse, lying, huge, [], ['a']]) {
      let result: unknown;
      expect(() => {
        result = computeMaterialSignature(bad, isProxy);
      }).not.toThrow();
      expect(result).toEqual({ ok: false, reason: 'invalid-input' });
    }
    // The same refusals hold for the state machine entry point, which never opens or transitions.
    for (const bad of [null, undefined, 7, 'nope', true, [], sparse]) {
      expect(applyAdvisoryVerdict(bad, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(applyAdvisoryVerdict(bad, isProxy).ok).toBe(false);
    }
    // An omitted `condition` key is invalid input even with a full pre-open streak: it
    // must never be read as a null condition and open a new one from a malformed call.
    expect(
      applyAdvisoryVerdict(
        { projectId: 'proj-1', invariantId: 'INV1', verdict: 'fail', materialSignature: SIG, nowIso: NOW, priorFailStreak: 2 },
        isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    // A detector that is not a function is a malformed call: refused before any
    // snapshot work, never defaulted to a detector that could run Proxy traps.
    for (const badDetector of [undefined, null, 42, 'x', {}]) {
      expect(computeMaterialSignature({ invariantId: 'INV1', evidence: ['stalled=3'] }, badDetector as typeof isProxy)).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
      expect(applyAdvisoryVerdict({ condition: null, projectId: 'proj-1', invariantId: 'INV1', verdict: 'fail', materialSignature: SIG, nowIso: NOW }, badDetector as typeof isProxy)).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('refuses throwing getters, Proxies, cycles, and prototype-polluting keys without running traps', () => {
    const throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, 'invariantId', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const cycle: Record<string, unknown> = { invariantId: 'INV1', evidence: [] };
    cycle.self = cycle;
    const polluted: Record<string, unknown> = { invariantId: 'INV1', evidence: [] };
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: 'x', configurable: true, writable: true });
    const pollutedConstructor: Record<string, unknown> = { invariantId: 'INV1', evidence: [] };
    Object.defineProperty(pollutedConstructor, 'constructor', { enumerable: true, value: 'x', configurable: true, writable: true });

    for (const hostile of [throwing, cycle, polluted, pollutedConstructor, new Proxy({ invariantId: 'INV1', evidence: [] }, {})]) {
      let result: unknown;
      expect(() => {
        result = computeMaterialSignature(hostile, isProxy);
      }).not.toThrow();
      expect(result).toEqual({ ok: false, reason: 'hostile-input' });
    }
    // The state machine reports the same hostile refusal without invoking any trap.
    expect(applyAdvisoryVerdict(throwing, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(applyAdvisoryVerdict(cycle, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
  });

  it('refuses invalid project ids, invariant ids, timestamps, backwards clocks, verdicts, and playbook codes', () => {
    const goodCondition = makeCondition();
    for (const projectId of ['', '../x', ' has space', 'a'.repeat(129), '.leading', 7, null]) {
      const result = verdict({ projectId: projectId as string });
      expect(result).toEqual({ ok: false, reason: 'invalid-project-id' });
    }
    for (const invariantId of ['INV99', '', 'inv1', 123, null]) {
      expect(verdict({ invariantId: invariantId as string })).toEqual({ ok: false, reason: 'invalid-invariant-id' });
    }
    for (const nowIso of ['yesterday', '2026-12-02T12:00:00', '2026-02-31T00:00:00Z', '2026-12-02', 12, null]) {
      expect(verdict({ nowIso: nowIso as string })).toEqual({ ok: false, reason: 'invalid-timestamp' });
      expect(evaluateAdvisoryStaleness({ condition: goodCondition, nowIso: nowIso as string }, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-timestamp',
      });
    }
    // A backwards clock is refused, never read as stale or as progress.
    expect(verdict({ condition: goodCondition, nowIso: '2026-12-02T11:59:59.000Z' })).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });
    expect(
      shouldAskDoctorForAdvisory(
        { condition: makeCondition({ lastAskedAtIso: hour(1), askCount: 1, lastAskedSignature: SIG }), currentSignature: SIG, nowIso: NOW },
        isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-timestamp' });
    for (const badVerdict of ['OK', 'fail ', 'skipped', 3, null]) {
      expect(verdict({ verdict: badVerdict as string })).toEqual({ ok: false, reason: 'invalid-verdict' });
    }
    for (const signature of ['', 'A1B2C3D4E5F6A1B2', 'a1b2c3d4e5f6a1b', 'a1b2c3d4e5f6a1b22', 7, null]) {
      expect(verdict({ materialSignature: signature as string })).toEqual({ ok: false, reason: 'invalid-signature' });
      expect(
        recordAdvisoryDoctorAsk({ condition: goodCondition, askedSignature: signature as string, nowIso: hour(1) }, isProxy),
      ).toEqual({ ok: false, reason: 'invalid-signature' });
    }
    // The last code is credential-shaped on purpose: a key-like token must be refused as a playbook result.
    for (const resultCode of ['', ' has space', 'UPPER', 'has\nnewline', 'a'.repeat(65), 'SK-A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4']) {
      expect(
        recordAdvisoryPlaybookResult({ condition: goodCondition, resultCode, nowIso: hour(1) }, isProxy),
      ).toEqual({ ok: false, reason: 'invalid-playbook-result' });
    }
    // A condition whose key disagrees with the call is refused as invalid input.
    expect(verdict({ condition: goodCondition, projectId: 'other-project' })).toEqual({ ok: false, reason: 'invalid-input' });
    expect(verdict({ condition: goodCondition, invariantId: 'INV2' })).toEqual({ ok: false, reason: 'invalid-input' });
  });
});
