import { describe, expect, it } from 'vitest';

import { isCalendarDateTime } from '../plain-record-reads.js';

describe('isCalendarDateTime', () => {
  it('refuses malformed and adversarial calendar date-time strings', () => {
    const malformed = [
      '2026/12/27T12:00:00Z',
      '2026-12-27 12:00:00Z',
      '2026-12-27T12:00:00',
      '2026-12-27',
      '2026-12-27T12:00:00Z trailing',
      ' 2026-12-27T12:00:00Z',
      '2026-12-27T12:00:00Z ',
      '2026-12-27T12:00:00Z\n',
      '2026-12-27T12:00:00Z\r\n',
      '2026-12-27T12:00:00+24:00',
      '2026-12-27T12:00:00+02:60',
      '2026-12-27T12:00:00+2:00',
      '2026-12-27T12:00:00z',
      '2026-12-27T12:00:00.1234567890Z',
      '2026-12-27T24:00:00Z',
      '2026-12-27T12:60:00Z',
      '2026-12-27T12:00:60Z',
      '2026-02-29T00:00:00Z',
      '0100-02-29T00:00:00Z',
      '0200-02-29T00:00:00Z',
      '',
    ];

    for (const value of malformed) {
      expect(isCalendarDateTime(value), value).toBe(false);
    }
    for (const value of [undefined, null, 7, {}, []]) {
      expect(isCalendarDateTime(value), String(value)).toBe(false);
    }
  });

  it('accepts valid zoned ISO calendar date-time strings including leap days', () => {
    const valid = [
      '2024-02-29T23:59:59.123Z',
      '2024-02-29T23:59:59.123+02:00',
      '2024-02-29T23:59:59Z',
      '2024-02-29T23:59:59-05:30',
      '0000-02-29T00:00:00Z',
      '0400-02-29T00:00:00Z',
      '2026-12-27T12:00:00.123456789Z',
    ];

    for (const value of valid) {
      expect(isCalendarDateTime(value), value).toBe(true);
    }
  });
});
