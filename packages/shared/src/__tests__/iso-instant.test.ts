import { describe, expect, it } from 'vitest';

import { parseIsoInstantMs } from '../iso-instant.js';

describe('parseIsoInstantMs', () => {
  it.each([
    ['2027-01-01T00:00:00Z', Date.UTC(2027, 0, 1, 0, 0, 0)],
    ['2027-01-01T00:00Z', Date.UTC(2027, 0, 1, 0, 0, 0)],
    ['2027-01-01T02:00:00+02:00', Date.UTC(2027, 0, 1, 0, 0, 0)],
    ['2027-01-01T00:00:00.123Z', Date.UTC(2027, 0, 1, 0, 0, 0, 123)],
    ['2028-02-29T12:00:00Z', Date.UTC(2028, 1, 29, 12, 0, 0)],
  ])('parses valid zoned ISO instant %s', (input, expected) => {
    expect(parseIsoInstantMs(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    0,
    1700000000000,
    {},
    '',
    '0',
    '2027-01-01',
    '2027-01-01T00:00:00',
    ' 2027-01-01T00:00:00Z',
    '2027-01-01T00:00:00Z ',
    '2027-02-30T00:00:00Z',
    '2027-04-31T00:00:00Z',
    '2027-02-29T00:00:00+01:00',
    '2027-13-01T00:00:00Z',
    '2027-01-01T00:00:00+24:00',
    '2027-01-01T00:00:00-01:60',
    'not a time',
  ])('rejects malformed or impossible instant %j', (input) => {
    expect(parseIsoInstantMs(input)).toBeNull();
  });
});
