/**
 * The salt mask over every raw form a file can take: only tokens change, so
 * line numbers hold, and a diff compares the raw lines while showing masked
 * ones.
 */

import { describe, expect, it } from 'vitest';

import { MASKED_SALT, maskSaltValues } from '../mask.js';
import { diffInstallationText } from '../write.js';

const SALT = '0123456789abcdef'.repeat(4);
const OTHER = 'fedcba9876543210'.repeat(4);

/** The text of a file holding `salt` at its path, one key per line. */
const file = (salt: unknown) =>
  `${JSON.stringify({ policy: { telemetry: { enabled: true, salt } } }, null, 2)}\n`;

describe('maskSaltValues', () => {
  it.each([
    ['two spaces', file(SALT)],
    ['tabs and CRLF', file(SALT).replaceAll('  ', '\t').replaceAll('\n', '\r\n')],
    ['one line', `{"policy":{"telemetry":{"salt":"${SALT}"}}}`],
    ['the value on its own line', `{"salt"\n:\n"${SALT}"\n}`],
    ['an escaped key', `{"policy":{"telemetry":{"s\\u0061lt":"${SALT}"}}}`],
    ['duplicate keys', `{"salt":"${SALT}","salt":"${SALT}","salt":"x"}`],
    ['duplicate sections', `{"policy":{"telemetry":{"salt":["${SALT}"]}},"policy":{}}`],
    ['another path', `{"a":[{"b":{"salt":"${SALT}"}}]}`],
    ['a list under another path', `{"a":{"salt":[["${SALT}"]]}}`],
  ])('masks the value with %s and keeps every line', (_label, text) => {
    const masked = maskSaltValues(text)!;
    expect(masked).not.toContain(SALT);
    expect(masked).toContain(MASKED_SALT);
    expect(masked.split('\n')).toHaveLength(text.split('\n').length);
    expect(() => JSON.parse(masked)).not.toThrow();
  });

  it.each([
    ['short', 'abc', `{"salt":${MASKED_SALT}}`],
    ['upper case', SALT.toUpperCase(), `{"salt":${MASKED_SALT}}`],
    ['a number', 1234567, `{"salt":${MASKED_SALT}}`],
    ['null', null, '{"salt":null}'],
  ])('handles a malformed salt that is %s', (_label, salt, shown) => {
    const text = JSON.stringify({ policy: { telemetry: { salt } } });
    expect(maskSaltValues(text)).toBe(`{"policy":{"telemetry":${shown}}}`);
  });

  it.each([
    ['an object', { [SALT]: { deep: [OTHER, 7, true, null] } }],
    ['an array', [SALT, { [OTHER]: 7 }, false]],
  ])('masks every key and scalar when the salt is %s', (_label, salt) => {
    const text = JSON.stringify({
      policy: { telemetry: { salt, route: 'collector' } },
    });
    const masked = maskSaltValues(text)!;
    for (const leaked of [SALT, OTHER, 'deep', '7', 'true', 'false', 'null']) {
      expect(masked).not.toContain(leaked);
    }
    // What follows the salt is shown again.
    expect(masked).toContain('"route":"collector"');
  });

  it('shows what is inside a host named salt', () => {
    const text = JSON.stringify({
      hosts: { salt: { transport: 'local', roles: ['verifier'], port: 7 } },
      policy: { salt: { note: 'kept' } },
    });
    expect(maskSaltValues(text)).toBe(text);
  });

  it('answers undefined for text that is not JSON', () => {
    expect(maskSaltValues(`{"salt":"${SALT}"`)).toBeUndefined();
    expect(maskSaltValues('')).toBeUndefined();
  });
});

describe('diffInstallationText with a salt', () => {
  it('shows a changed salt as one removed and one added line', () => {
    const line = `      "salt": ${MASKED_SALT}`;
    expect(diffInstallationText(file(SALT), file(OTHER))).toEqual({
      removed: [line],
      added: [line],
    });
    expect(diffInstallationText(file(SALT), file(SALT))).toEqual({
      removed: [],
      added: [],
    });
  });

  it('replaces a current text that is not JSON with one line', () => {
    const current = `{\n"salt": "${SALT}",\n`;
    const diff = diffInstallationText(current, file(OTHER));
    expect(diff.removed).toEqual([
      '(the current file is not readable JSON: 2 line(s) not shown; a write replaces them)',
    ]);
    expect(diff.added).toEqual(diffInstallationText('', file(OTHER)).added);
    expect(diff.added).toHaveLength(file(OTHER).split('\n').length - 1);
  });

  it('adds every candidate line, without the fixed line, to an empty text', () => {
    const diff = diffInstallationText('', file(SALT));
    expect(diff.removed).toEqual([]);
    expect(diff.added.join('\n')).not.toContain(SALT);
  });
});
