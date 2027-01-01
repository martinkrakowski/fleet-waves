// The terminal-safe JSON helper: the characters a terminal acts on are
// escaped, and the parsed value stays the one `JSON.stringify` produced.
import { describe, expect, it } from 'vitest';

import { terminalJson, terminalText } from '../terminal-json.js';

const HOSTILE = '\u007f\u0085\u2028\u2029\u202a\u202e\u2066\u2069';

describe('terminalJson', () => {
  it('terminalJson escapes control and direction characters and parses to the same value', () => {
    const value = { text: `before${HOSTILE}after` };
    const json = terminalJson(value);

    for (const escape of [
      '\\u007f',
      '\\u0085',
      '\\u2028',
      '\\u2029',
      '\\u202a',
      '\\u202e',
      '\\u2066',
      '\\u2069',
    ]) {
      expect(json, escape).toContain(escape);
    }
    for (const character of HOSTILE) {
      expect(json, character).not.toContain(character);
    }
    expect(JSON.parse(json)).toEqual(value);
  });

  it('terminalJson leaves plain text, accents and emoji as they are', () => {
    const value = { plain: 'plain text', accent: 'café', emoji: '🚀' };
    expect(terminalJson(value)).toBe(JSON.stringify(value));
  });

  it('terminalJson prints null for a value without JSON', () => {
    expect(terminalJson(undefined)).toBe('null');
  });
});

describe('terminalText', () => {
  it('terminalText keeps one text on one line and writes its control and direction characters as escapes', () => {
    expect(terminalText('one\u000a\u0001\u0085\u202ecaf\u00e9 \u{1f680}')).toBe('one\\u000a\\u0001\\u0085\\u202ecaf\u00e9 \u{1f680}');
  });

  it('terminalText leaves a backslash of the text as it is', () => {
    expect(terminalText('a\\u0085\u0085')).toBe('a\\u0085\\u0085');
  });
});
