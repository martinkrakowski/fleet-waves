// LB2a: pure seat-probe availability and D-LB4 eligibility. Each rule id in
// `seat-probes.ts` names one test here; every title states the behaviour its
// body asserts. Untrusted input enters only through `types.isProxy`.

import { describe, expect, it } from 'vitest';
import { types } from 'util';

import {
  decodeSeatsSnapshotTokens,
  encodeSeatsSnapshotTokens,
  planSeatProbes,
  recordSeatProbeOutcome,
  parseSeatProbeResult,
  SEAT_PROBE_COOLDOWN_MS,
  SEAT_PROBE_INPUT_LIMITS,
  SEAT_PROBE_STALE_MS,
  seatAvailabilityOfOutcome,
} from '@fleet/work-execution';

const IS_PROXY = types.isProxy;
const NOW = '2026-11-01T12:00:00.000Z';
const ONE_HOUR_AGO = '2026-11-01T11:00:00.000Z';
const TWO_HOURS_AGO = '2026-11-01T10:00:00.000Z';
const SEVEN_HOURS_AGO = '2026-11-01T05:00:00.000Z';

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { nowIso: NOW, seats: [], recordedOutcomes: [], priorProbes: [], ...overrides };
}

function seat(seatId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { seatId, tool: 'agy', free: true, ...overrides };
}

describe('seat-probes', () => {
  it('refuses hostile inputs without invoking getters or proxy traps', () => {
    let getterRan = false;
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, 'nowIso', {
      enumerable: true,
      get() {
        getterRan = true;
        return NOW;
      },
    });
    const hostile: unknown[] = [
      null,
      undefined,
      'string',
      7,
      true,
      [],
      [input()],
      { length: 2, 0: input(), 1: input() },
      new Proxy(input(), {}),
      withGetter,
      { ...input(), seats: new Array(257).fill(seat('a')) },
      { ...input(), polluted: input(), ['__proto__']: { nowIso: NOW } },
    ];
    const objectWithProtoKey: Record<string, unknown> = { nowIso: NOW, seats: [] };
    Object.defineProperty(objectWithProtoKey, '__proto__', {
      value: { nowIso: NOW },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    hostile.push(objectWithProtoKey);
    const sparse: Record<string, unknown>[] = new Array(2);
    sparse[1] = seat('a');
    hostile.push({ ...input(), seats: sparse });
    for (const value of hostile) {
      expect(planSeatProbes(value, IS_PROXY).ok).toBe(false);
      if (!planSeatProbes(value, IS_PROXY).ok) {
        expect((planSeatProbes(value, IS_PROXY) as { reason: string }).reason).toBe('invalid-input');
      }
    }
    expect(getterRan).toBe(false);
  });

  it('refuses missing isProxy parameter', () => {
    const bad = [undefined, null, 'fn', 5, {}];
    for (const isProxy of bad) {
      expect(planSeatProbes(input(), isProxy as never).ok).toBe(false);
      expect((planSeatProbes(input(), isProxy as never) as { reason: string }).reason).toBe(
        'invalid-is-proxy',
      );
      expect(
        (parseSeatProbeResult({ seatId: 'a', outcome: 'ok' }, isProxy as never) as { reason: string }).reason,
      ).toBe('invalid-is-proxy');
    }
  });

  it('refuses invalid or non-calendar nowIso', () => {
    for (const nowIso of ['2026-02-31T00:00:00Z', 'not-a-date', 5, null, {}, true]) {
      const result = planSeatProbes(input({ nowIso }), IS_PROXY);
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toBe('invalid-now');
    }
  });

  it('refuses over-long nowIso in recordSeatProbeOutcome via snapshotPlainData', () => {
    const overLong = `${'a'.repeat(257)}T00:00:00Z`;
    expect(overLong.length).toBeGreaterThan(SEAT_PROBE_INPUT_LIMITS.maxStringLength);
    const result = recordSeatProbeOutcome({ seatId: 'a', outcome: 'ok' }, overLong, IS_PROXY);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toBe('invalid-now');
    // A Proxy or non-string nowIso is refused the same way, before any parse.
    for (const nowIso of [new Proxy({}, {}), 5, null]) {
      const bad = recordSeatProbeOutcome({ seatId: 'a', outcome: 'ok' }, nowIso, IS_PROXY);
      expect(bad.ok).toBe(false);
      expect((bad as { reason: string }).reason).toBe('invalid-now');
    }
  });

  it('refuses malformed seat records, colon in seatId, and secret-shaped tokens', () => {
    const malformed: unknown[] = [
      input({ seats: ['seat-a'] }),
      input({ seats: [{}] }),
      input({ seats: [{ seatId: '', tool: 'agy' }] }),
      input({ seats: [{ seatId: 'x'.repeat(129), tool: 'agy' }] }),
      input({ seats: [{ seatId: 'seat:a', tool: 'agy' }] }),
      input({ seats: [seat('a', { tool: 7 })] }),
      input({ seats: [seat('a', { free: 'yes' })] }),
      input({ recordedOutcomes: [{ seatId: 'a', source: 'probe', outcome: 'ok', observedAtIso: NOW }] }),
      input({
        recordedOutcomes: [{ seatId: 'a', source: 'recorded-run', outcome: 'ok', observedAtIso: 'nope' }],
      }),
      input({ seats: [seat(['sk', ''.padEnd(30, 'a')].join('-'))] }),
    ];
    for (const value of malformed) {
      const result = planSeatProbes(value, IS_PROXY);
      expect(result.ok).toBe(false);
      const reason = (result as { reason: string }).reason;
      expect(['invalid-input', 'secret-shaped']).toContain(reason);
    }
    expect(
      (planSeatProbes(input({ seats: [seat(['sk', ''.padEnd(30, 'a')].join('-'))] }), IS_PROXY) as {
        reason: string;
      }).reason,
    ).toBe('secret-shaped');
    expect(
      (encodeSeatsSnapshotTokens(
        [{ seatId: 'a:b', availability: 'available', source: 'probe', observedAtIso: NOW }],
        IS_PROXY,
      ) as { reason: string }).reason,
    ).toBe('invalid-input');
  });

  it('skips metered non-free seats under D-LB4', () => {
    const result = planSeatProbes(
      input({ seats: [seat('paid-a', { tool: 'opencode', free: false }), seat('free-paid', { tool: 'opencode', free: true })] }),
      IS_PROXY,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries[0]).toEqual({
      seatId: 'paid-a',
      availability: 'unknown',
      source: 'unknown',
      observedAtIso: null,
      skipReason: 'paid-seat-skipped',
      probeScheduled: false,
    });
    expect(result.probesToRun).toEqual(['free-paid']);
  });

  it('fails closed on unknown billing without free flag', () => {
    const result = planSeatProbes(input({ seats: [{ seatId: 'mystery', tool: 'custom' }] }), IS_PROXY);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries[0]?.skipReason).toBe('unknown-billing-skipped');
    expect(result.entries[0]?.probeScheduled).toBe(false);
    expect(result.probesToRun).toEqual([]);
  });

  it('uses recorded lane and review outcomes before probing', () => {
    const result = planSeatProbes(
      input({
        seats: [seat('ran-ok'), seat('ran-limited'), seat('review-failed'), seat('stale')],
        recordedOutcomes: [
          { seatId: 'ran-ok', source: 'recorded-run', outcome: 'ok', observedAtIso: ONE_HOUR_AGO },
          { seatId: 'ran-limited', source: 'recorded-run', outcome: 'rate-limited', observedAtIso: ONE_HOUR_AGO },
          { seatId: 'review-failed', source: 'recorded-review', outcome: 'provider-error', observedAtIso: ONE_HOUR_AGO },
          { seatId: 'stale', source: 'recorded-run', outcome: 'ok', observedAtIso: SEVEN_HOURS_AGO },
          { seatId: 'future', source: 'recorded-run', outcome: 'ok', observedAtIso: '2026-11-01T13:00:00.000Z' },
        ],
      }),
      IS_PROXY,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries[0]).toMatchObject({
      seatId: 'ran-ok',
      availability: 'available',
      source: 'recorded-run',
      observedAtIso: ONE_HOUR_AGO,
      skipReason: 'recent-run-recorded',
      probeScheduled: false,
    });
    expect(result.entries[1]).toMatchObject({
      seatId: 'ran-limited',
      availability: 'unavailable',
      source: 'recorded-run',
      skipReason: 'recent-run-recorded',
    });
    expect(result.entries[2]).toMatchObject({
      seatId: 'review-failed',
      availability: 'unavailable',
      source: 'recorded-review',
      skipReason: 'recent-run-recorded',
    });
    // Outside the 6-hour window (or in the future) the recorded lane is ignored.
    expect(result.entries[3]).toMatchObject({ seatId: 'stale', probeScheduled: true });
    expect(result.probesToRun).toEqual(['stale']);
  });

  it('marks unhealthy seats unavailable without scheduling a probe', () => {
    const result = planSeatProbes(input({ seats: [seat('sick', { health: 'unhealthy' })] }), IS_PROXY);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries[0]).toEqual({
      seatId: 'sick',
      availability: 'unavailable',
      source: 'unknown',
      observedAtIso: null,
      skipReason: 'unhealthy-in-catalog',
      probeScheduled: false,
    });
    expect(result.probesToRun).toEqual([]);
  });

  it('enforces 1-hour per-seat probe cooldown', () => {
    expect(SEAT_PROBE_COOLDOWN_MS).toBe(60 * 60 * 1000);
    expect(SEAT_PROBE_STALE_MS).toBe(6 * 60 * 60 * 1000);
    const result = planSeatProbes(
      input({
        seats: [seat('cooled'), seat('expired')],
        priorProbes: [
          { seatId: 'cooled', availability: 'unavailable', probedAtIso: ONE_HOUR_AGO },
          { seatId: 'expired', availability: 'unknown', probedAtIso: TWO_HOURS_AGO },
        ],
      }),
      IS_PROXY,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.entries[0]).toEqual({
      seatId: 'cooled',
      availability: 'unavailable',
      source: 'probe',
      observedAtIso: ONE_HOUR_AGO,
      skipReason: 'cooldown-active',
      probeScheduled: false,
    });
    expect(result.entries[1]).toMatchObject({ seatId: 'expired', probeScheduled: true });
    expect(result.probesToRun).toEqual(['expired']);
  });

  it('treats failed, empty, timed-out, or budget-exhausted probe as unknown', () => {
    for (const [outcome, expected] of [
      ['ok', 'available'],
      ['rate-limited', 'unavailable'],
      ['timeout', 'unavailable'],
      ['provider-error', 'unavailable'],
      ['failed', 'unknown'],
      ['empty', 'unknown'],
      ['unreadable', 'unknown'],
      ['budget-exhausted', 'unknown'],
    ] as const) {
      const mapped = seatAvailabilityOfOutcome(outcome, IS_PROXY);
      expect(mapped.ok).toBe(true);
      if (mapped.ok) {
        expect(mapped.availability).toBe(expected);
      }
      const result = recordSeatProbeOutcome({ seatId: 'a', outcome }, NOW, IS_PROXY);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.record.availability).toBe(expected);
        expect(result.record.source).toBe('probe');
        expect(result.record.observedAtIso).toBe(NOW);
      }
    }
    expect(seatAvailabilityOfOutcome('ok', IS_PROXY)).toMatchObject({
      ok: true,
      availability: 'available',
    });
  });

  it('refuses hostile or missing isProxy in seatAvailabilityOfOutcome without leaking availability', () => {
    for (const hostile of [null, undefined, 7, ['ok'], { outcome: 'ok' }, 'x'.repeat(257)]) {
      const result = seatAvailabilityOfOutcome(hostile, IS_PROXY);
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toBe('invalid-input');
    }
    const noProxy = seatAvailabilityOfOutcome('ok', undefined as never);
    expect(noProxy.ok).toBe(false);
    expect((noProxy as { reason: string }).reason).toBe('invalid-is-proxy');
    expect(seatAvailabilityOfOutcome('failed', IS_PROXY)).toMatchObject({
      ok: true,
      availability: 'unknown',
    });
  });

  it('refuses planSeatProbes when seats, recordedOutcomes, or priorProbes is omitted', () => {
    for (const missing of ['seats', 'recordedOutcomes', 'priorProbes'] as const) {
      const base = input();
      delete base[missing];
      const result = planSeatProbes(base, IS_PROXY);
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toBe('invalid-input');
    }
  });

  it('refuses malformed probe results in recordSeatProbeOutcome', () => {
    for (const rawOutcome of [null, 'ok', {}, { seatId: 'a' }, { seatId: 'a:b', outcome: 'ok' }, { seatId: 'a', outcome: '' }]) {
      const result = recordSeatProbeOutcome(rawOutcome, NOW, IS_PROXY);
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toBe('invalid-input');
    }
  });

  it('round-trips seat availability through token-only snapshot entries', () => {
    const encoded = encodeSeatsSnapshotTokens(
      [
        { seatId: 'seat-a', availability: 'available', source: 'recorded-run', observedAtIso: NOW },
        { seatId: 'seat_b.2', availability: 'unavailable', source: 'probe', observedAtIso: ONE_HOUR_AGO },
      ],
      IS_PROXY,
    );
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) {
      return;
    }
    const expectedSecond = `seat:seat_b.2:unavailable:probe:${Math.floor(Date.parse(ONE_HOUR_AGO) / 1000)}`;
    const expectedFirst = `seat:seat-a:available:recorded-run:${Math.floor(Date.parse(NOW) / 1000)}`;
    expect(encoded.tokens[0]).toBe(expectedFirst);
    expect(encoded.tokens[1]).toBe(expectedSecond);
    const decoded = decodeSeatsSnapshotTokens(encoded.tokens, IS_PROXY);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.entries).toEqual([
        { seatId: 'seat-a', availability: 'available', source: 'recorded-run', observedAtMs: Date.parse(NOW) },
        { seatId: 'seat_b.2', availability: 'unavailable', source: 'probe', observedAtMs: Date.parse(ONE_HOUR_AGO) },
      ]);
    }
    for (const bad of [
      ['seat:bad id:available:probe:0'],
      ['seat:a:bogus:probe:0'],
      ['seat:a:available:bogus:0'],
      ['seat:a:available:probe:-5'],
      ['seat:a:available:probe'],
      ['seat:a:available:probe:0:extra'],
      ['other:a:available:probe:0'],
      [''],
      [5],
    ]) {
      const result = decodeSeatsSnapshotTokens(bad, IS_PROXY);
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toBe('invalid-input');
    }
    const refused = encodeSeatsSnapshotTokens(
      [{ seatId: 'a', availability: 'maybe', source: 'probe', observedAtIso: NOW }],
      IS_PROXY,
    );
    expect(refused.ok).toBe(false);
  });

  it('exports seat probe contract from @fleet/work-execution', () => {
    expect(typeof planSeatProbes).toBe('function');
    expect(typeof recordSeatProbeOutcome).toBe('function');
    expect(typeof encodeSeatsSnapshotTokens).toBe('function');
    expect(typeof decodeSeatsSnapshotTokens).toBe('function');
    expect(SEAT_PROBE_INPUT_LIMITS).toEqual({
      maxDepth: 6,
      maxKeys: 64,
      maxArrayLength: 256,
      maxNodes: 2048,
      maxStringLength: 256,
    });
  });

  it("schedules a duplicated seatId for at most one probe", () => {
    const result = planSeatProbes(input({ seats: [seat('dup'), seat('dup')] }), IS_PROXY);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.probesToRun).toEqual(['dup']);
  });

  it("refuses a seat token whose epoch seconds exceed twelve digits", () => {
    const refused = decodeSeatsSnapshotTokens(["seat:x:available:probe:999999999999999"], IS_PROXY);
    expect(refused.ok).toBe(false);
    const accepted = decodeSeatsSnapshotTokens(["seat:x:available:probe:1793534400"], IS_PROXY);
    expect(accepted.ok).toBe(true);
  });

  it("refuses a secret-shaped outcome string in seatAvailabilityOfOutcome", () => {
    const secret = ["sk", "".padEnd(30, "a")].join("-");
    expect(seatAvailabilityOfOutcome(secret, IS_PROXY).ok).toBe(false);
    expect(seatAvailabilityOfOutcome("ok", IS_PROXY)).toEqual({ ok: true, availability: "available" });
  });
});
