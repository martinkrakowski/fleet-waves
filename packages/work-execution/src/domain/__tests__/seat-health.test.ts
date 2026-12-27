import { describe, expect, it } from 'vitest';

import {
  isSeatKey,
  seatCredentialKeyOf,
  seatHealthAttentionKind,
  seatIdsMarkedOnEveryHost,
  unhealthyKeysOf,
  type SeatRefusal,
} from '../seat-health.js';

const NOW = '2026-03-01T12:00:00.000Z';
const KEY = 'acme|opencode@host-a';
const OTHER = 'acme|opencode@host-b';
const NONE: ReadonlyMap<string, string> = new Map();

const refusal = (atIso: string, code = 'provider-billing', key = KEY): SeatRefusal => ({ key, code, atIso });
const unhealthy = (refusals: SeatRefusal[], clearedAtByKey = NONE, nowIso = NOW): string[] =>
  unhealthyKeysOf({ refusals, nowIso, clearedAtByKey });

describe('seat health', () => {
  it('keys two seats of one provider, tool and host together and another host separately', () => {
    expect(seatCredentialKeyOf({ model: 'acme/one' }, 'host-a')).toBe(KEY);
    expect(seatCredentialKeyOf({ model: 'acme/vendor/two', tool: 'opencode' }, 'host-a')).toBe(KEY);
    expect(seatCredentialKeyOf({ model: 'acme/one' }, 'host-b')).toBe(OTHER);
    expect(seatCredentialKeyOf({ model: 'acme/one', tool: 'agy' }, 'host-a')).toBe('acme|agy@host-a');
    expect(seatCredentialKeyOf({ model: 'other/one' }, 'host-a')).toBe('other|opencode@host-a');
  });

  it.each(['', '/', 'acme', 'acme/', 'acme/ ', '/one', ' /one', 'a b/one', 'a|b/one', 'a@b/one'])(
    'has no key for the model id %j',
    (model) => {
      expect(seatCredentialKeyOf({ model }, 'host-a')).toBeNull();
    },
  );

  it('has no key without a provider route or a host', () => {
    expect(seatCredentialKeyOf({ model: '' }, 'host-a')).toBeNull();
    expect(seatCredentialKeyOf({ model: 'one' }, 'host-a')).toBeNull();
    for (const host of [undefined, null, '', '  ', 'host a', 'host|a', 'user@host']) {
      expect(seatCredentialKeyOf({ model: 'acme/one' }, host)).toBeNull();
    }
    for (const tool of ['', ' ', 'open code', 'open|code', 'open@code']) {
      expect(seatCredentialKeyOf({ model: 'acme/one', tool }, 'host-a')).toBeNull();
    }
    expect(seatCredentialKeyOf({ model: 'acme/one' }, 'h'.repeat(256))).toBeNull();
  });

  it('accepts only the text of a key, up to 256 characters', () => {
    const prefix = 'acme|opencode@';
    expect(isSeatKey(KEY)).toBe(true);
    expect(isSeatKey(prefix + 'h'.repeat(256 - prefix.length))).toBe(true);
    expect(isSeatKey(prefix + 'h'.repeat(257 - prefix.length))).toBe(false);
    for (const text of ['', 'acme', '|opencode@h', 'acme|@h', 'acme|opencode@', `${KEY}\n`, `${KEY}@x`, 'a/b|t@h']) {
      expect(isSeatKey(text)).toBe(false);
    }
  });

  it('marks a key after two billing or auth refusals within 30 minutes', () => {
    const first = refusal('2026-03-01T11:40:00.000Z');
    const second = refusal('2026-03-01T11:50:00.000Z', 'provider-auth');
    expect(unhealthy([first])).toEqual([]);
    expect(unhealthy([first, refusal(second.atIso, 'provider-auth', OTHER)])).toEqual([]);
    expect(unhealthy([first, second])).toEqual([KEY]);
    const others = [first, second].map((row) => ({ ...row, key: OTHER }));
    expect(unhealthy([...others, first, second])).toEqual([KEY, OTHER]);
  });

  it('never marks on rate-limit refusals', () => {
    const limited = ['11:50', '11:55', '11:59'].map((time) => refusal(`2026-03-01T${time}:00.000Z`, 'rate-limit'));
    expect(unhealthy(limited)).toEqual([]);
    expect(unhealthy([...limited, refusal(NOW)])).toEqual([]);
  });

  it('counts a refusal exactly 30 minutes old and not one older', () => {
    expect(unhealthy([refusal(NOW), refusal('2026-03-01T11:30:00.000Z')])).toEqual([KEY]);
    expect(unhealthy([refusal(NOW), refusal('2026-03-01T11:29:59.999Z')])).toEqual([]);
    expect(unhealthy([refusal(NOW), refusal('2026-03-01T11:29:00.000Z')])).toEqual([]);
  });

  it('ignores refusals at or before the time the key was cleared', () => {
    const rows = [refusal('2026-03-01T11:50:00.000Z'), refusal('2026-03-01T11:55:00.000Z')];
    const clearedAt = (iso: string, key = KEY): ReadonlyMap<string, string> => new Map([[key, iso]]);
    expect(unhealthy(rows, clearedAt('2026-03-01T11:50:00.000Z'))).toEqual([]);
    expect(unhealthy(rows, clearedAt('2026-03-01T11:49:59.999Z'))).toEqual([KEY]);
    expect(unhealthy(rows, clearedAt('2026-03-01T11:58:00.000Z', OTHER))).toEqual([KEY]);
    expect(unhealthy(rows, clearedAt('not a time'))).toEqual([KEY]);
  });

  it('clears nothing with a clear time after now, and everything with one exactly at now', () => {
    const rows = [refusal('2026-03-01T11:50:00.000Z'), refusal(NOW)];
    const cleared = (iso: string): ReadonlyMap<string, string> => new Map([[KEY, iso]]);
    expect(unhealthy(rows, cleared('2026-03-01T12:00:00.001Z'))).toEqual([KEY]);
    expect(unhealthy(rows, cleared('2027-03-01T12:00:00.000Z'))).toEqual([KEY]);
    expect(unhealthy(rows, cleared(NOW))).toEqual([]);
  });

  it('does not count a row with an unreadable or future time', () => {
    const rows = [refusal('2026-03-01T11:50:00.000Z'), refusal('2026-03-01T11:55:00.000Z')];
    expect(unhealthy([rows[0], refusal('yesterday')])).toEqual([]);
    expect(unhealthy([rows[0], refusal('2026-03-01T12:00:00.001Z')])).toEqual([]);
    expect(unhealthy(rows, NONE, 'now')).toEqual([]);
    expect(unhealthy(rows)).toEqual([KEY]);
  });

  it('lists a seat only when its key is marked on every host and none for an empty host list', () => {
    const seats = [
      { id: 'second', model: 'acme/two' },
      { id: 'first', model: 'acme/one' },
      { id: 'healthy', model: 'other/one' },
      { id: 'second', model: 'acme/two' },
      { id: 'no-route', model: 'one' },
    ];
    const both = new Set([KEY, OTHER]);
    expect(seatIdsMarkedOnEveryHost(seats, ['host-a', 'host-b'], both)).toEqual(['second', 'first']);
    expect(seatIdsMarkedOnEveryHost(seats, ['host-a', 'host-b'], new Set([KEY]))).toEqual([]);
    expect(seatIdsMarkedOnEveryHost(seats, ['host-a'], new Set([KEY]))).toEqual(['second', 'first']);
    expect(seatIdsMarkedOnEveryHost(seats, [], both)).toEqual([]);
  });

  it('names the notice of a key by the first eight characters of its digest', () => {
    expect(seatHealthAttentionKind('0123456789abcdef')).toBe('seat-refused-01234567');
  });
});
