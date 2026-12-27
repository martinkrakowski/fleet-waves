// Tests for lane Q0: every pattern family matches a fake value assembled at
// runtime from harmless parts, so this test file itself matches nothing; the
// helpers report whether or where a shape appears, never the matched text.
import { describe, expect, it } from 'vitest';
import {
  LANE_DIFF_SECRET_PATTERNS,
  SECRET_PATTERN_NAMES,
  SECRET_PATTERNS,
  containsSecretShape,
  findSecretShapeLines,
  namedSecretPatterns,
  normaliseForScreen,
} from '../secret-patterns.js';

// Each fake value is built from fragments so no pattern literal ever appears
// contiguously in this file.
const pemHeader = ['-----BEGIN ', 'RSA', ' PRIVATE KEY-----'].join('');
const githubToken = ['gh', 'p_', 'a1B2c3D4'.repeat(4)].join('');
const apiKey = ['sk', '-', 'x9y8z7'.repeat(4)].join('');
const awsKey = ['AK', 'IA', 'B2C3D4F5G6H7J8K9'].join('');
const slackToken = ['xo', 'xb-', 'abcdefghij'].join('');
const jwt = ['ey', 'J', 'a'.repeat(12), '.', 'b'.repeat(12), '.', 'c'.repeat(12)].join('');

const fakeSecrets: Record<string, string> = {
  'PEM private key': pemHeader,
  'GitHub token': githubToken,
  'API key': apiKey,
  'AWS access key': awsKey,
  'Slack token': slackToken,
  JWT: jwt,
};

describe('SECRET_PATTERNS registry', () => {
  it('exports the six secret patterns without the g flag', () => {
    expect(SECRET_PATTERNS).toHaveLength(6);
    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.global, pattern.source).toBe(false);
    }
  });

  it('derives both legacy exports from the one internal list', () => {
    expect(namedSecretPatterns().map((s) => s.name)).toEqual([...SECRET_PATTERN_NAMES]);
    expect(namedSecretPatterns().map((s) => s.regex)).toEqual([...SECRET_PATTERNS]);
  });
});

describe('containsSecretShape', () => {
  it('matches each pattern family against a fake value assembled at runtime', () => {
    for (const [name, fake] of Object.entries(fakeSecrets)) {
      expect(containsSecretShape(fake), name).toBe(true);
    }
  });

  it('does not match ordinary prose', () => {
    const prose = [
      'The orchestrator reviewed the keeper and accepted it.',
      'Plan the lane, freeze the brief, then dispatch the attempt.',
      'A discarded draft and an unfinished sketch are not findings.',
      ['-----BEGIN ', 'DRAFT', ' NOTES-----'].join(''),
      '',
    ];
    for (const text of prose) {
      expect(containsSecretShape(text), text).toBe(false);
    }
  });
});

describe('findSecretShapeLines', () => {
  it('returns the 1-based line numbers of the lines that contain a secret shape', () => {
    const text = [
      'An ordinary opening line.',
      ['relay log mentions ', slackToken, ' twice'].join(''),
      'An ordinary middle line.',
      pemHeader,
      'An ordinary closing line.',
    ].join('\n');
    expect(findSecretShapeLines(text)).toEqual([2, 4]);
  });

  it('counts the first line as 1', () => {
    const text = [apiKey, 'nothing suspicious here'].join('\n');
    expect(findSecretShapeLines(text)).toEqual([1]);
  });

  it('reports a line containing several shapes once', () => {
    const text = [['one line: ', awsKey, ' and ', jwt].join(''), 'tail'].join('\n');
    expect(findSecretShapeLines(text)).toEqual([1]);
  });

  it('returns an empty array when nothing matches', () => {
    expect(findSecretShapeLines('ordinary prose\nmore ordinary prose')).toEqual([]);
    expect(findSecretShapeLines('')).toEqual([]);
  });

  it('returns numbers only, never the matched text', () => {
    const text = ['a leak below', githubToken].join('\n');
    const lines = findSecretShapeLines(text);
    expect(lines).toEqual([2]);
    expect(JSON.stringify(lines)).toMatch(/^\[[0-9,\s]*\]$/);
  });
});

describe('LANE_DIFF_SECRET_PATTERNS POSIX space parity (O14d1)', () => {
  it('the four assignment patterns use explicit [[:space:]]-equivalent classes, never \\s or \\S', () => {
    for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
      expect(pattern.regex.source, pattern.name).not.toContain('\\s');
      expect(pattern.regex.source, pattern.name).not.toContain('\\S');
    }
  });

  it('a tab-separated password assignment still matches like the POSIX classes', () => {
    const tab = String.fromCharCode(9);
    const entry = LANE_DIFF_SECRET_PATTERNS.find(
      (pattern) => pattern.name === 'opencode-server-password',
    );
    expect(entry).toBeDefined();
    const value = ['OPENCODE_SERVER_PASSWORD', '=', 'placeholder-value'].join(tab);
    expect(entry!.regex.test(value)).toBe(true);
  });
});

describe('containsSecretShape input handling', () => {
  it('containsSecretShape returns false for non-string and empty input', () => {
    expect(containsSecretShape('')).toBe(false);
    for (const value of [null, undefined, 42, {}, []]) {
      expect(containsSecretShape(value as unknown as string), String(value)).toBe(false);
    }
  });
});

describe('jwt with a long first segment', () => {
  it('a token whose first segment is 150 characters is matched by both registries and the helper', () => {
    const token = ['ey', 'J', 'a'.repeat(147), '.', 'b'.repeat(40), '.', 'c'.repeat(40)].join('');
    expect(token.split('.')[0]).toHaveLength(150);
    const text = ['Authorization: ', token].join('');
    expect(LANE_DIFF_SECRET_PATTERNS.find((p) => p.name === 'jwt')!.regex.test(text)).toBe(true);
    expect(namedSecretPatterns().find((p) => p.name === 'jwt')!.regex.test(text)).toBe(true);
    expect(containsSecretShape(text)).toBe(true);
  });

  it('containsSecretShape returns false when given an object whose toString yields a secret shape', () => {
    const awsKey = ['AK', 'IA', 'A'.repeat(16)].join('');
    expect(containsSecretShape({ toString: () => awsKey } as unknown as string)).toBe(false);
  });
});

describe('jwt and private-key-block', () => {
  const canonical = (name: string): RegExp => LANE_DIFF_SECRET_PATTERNS.find((p) => p.name === name)!.regex;
  const legacy = (name: string): RegExp => namedSecretPatterns().find((p) => p.name === name)!.regex;
  const tail = ['.', 'b'.repeat(12), '.', 'c'.repeat(12)].join('');
  const token = ['ey', 'J', 'a'.repeat(24), tail].join('');

  it('the canonical rule matches a token to its end at a run start and after a hyphen or underscore', () => {
    for (const before of ['', '.', '=', '-', '--', '_', 'a-', 'name_', '9-', 'eyJ-']) {
      const match = canonical('jwt').exec(before + token);
      expect(match, before).not.toBeNull();
      expect(match!.index + match![0].length, before).toBe(before.length + token.length);
    }
    expect(canonical('jwt').exec(['x-', token, tail].join(''))![0]).toBe(token + tail);
  });

  it('names of code with the same letters inside a word do not match', () => {
    for (const name of [
      'keyJournalEntries.schemaVersion.description',
      'monkeyJsonSerializer.integration.test-helpers.ts',
      'monkeyJsonSerializerForIntegrationSuites.integration.test-helpers.ts',
      'read-keyJournalEntriesOfEveryStoredRecord.schemaVersion.description',
      'survey_keyJoinedColumnsOfTheWholeTable.schemaVersion.description',
    ]) {
      expect(containsSecretShape(name), name).toBe(false);
      expect(LANE_DIFF_SECRET_PATTERNS.some((p) => p.regex.test(name)), name).toBe(false);
    }
  });

  it('a header with up to 256 characters of words is matched by both registries', () => {
    for (const words of ['', 'RSA ', 'A'.repeat(41) + ' ', 'BIG WORD '.repeat(20), 'B'.repeat(256)]) {
      const header = ['-----BEGIN ', words, 'PRIVATE KEY-----'].join('');
      expect(canonical('private-key-block').test(header), header).toBe(true);
      expect(legacy('private-key-block').test(header), header).toBe(true);
    }
    const other = ['-----BEGIN ', 'A'.repeat(60), ' PUBLIC KEY-----'].join('');
    expect(canonical('private-key-block').test(other) || legacy('private-key-block').test(other)).toBe(false);
  });
});

describe('growth of the pattern cost', () => {
  const KIB = 1024;
  const jwtStart = ['ey', 'J'].join('');
  const starts = [
    jwtStart, `-${jwtStart}`, `_${jwtStart}`, `x${jwtStart}`, jwtStart + 'a'.repeat(20), `-${jwtStart}` + 'a'.repeat(20),
    jwtStart + '-'.repeat(13), `-${jwtStart}` + '-'.repeat(23), 'BEGIN ', 'BEGIN B', '-----BEGIN ', 'BEGIN PRIVATE ',
    'ghp_', 'github_pat_', 'sk-', 'sk-or-v1-', 'xoxb-', 'AKIA', 'ya29.', 'AIza', 'ssh-rsa AAAA', 'https://a:', 'password=', 'token: ',
    '/home/a',
  ];
  const separators = ['', '.', '-', '_', ' ', '/', '\t'];
  const all = [...LANE_DIFF_SECRET_PATTERNS, ...namedSecretPatterns()];

  /** The lesser of two timings, so that a busy moment does not count. */
  function leastMs(regex: RegExp, text: string): number {
    let least = Infinity;
    for (let run = 0; run < 2; run += 1) {
      const started = performance.now();
      regex.test(text);
      least = Math.min(least, performance.now() - started);
    }
    return least;
  }

  // Doubling the text twice makes a linear scan 4 times as long and a quadratic one 16 times.
  // Below the floor a timing is mostly noise and is not compared.
  it.each(separators.map((separator) => [JSON.stringify(separator), separator] as const))(
    'repeated starts with %s between them cost time in line with the length',
    (_label, separator) => {
      for (const start of starts) {
        const unit = start + separator;
        const texts = [64, 128, 256].map((kib) => unit.repeat(Math.ceil((kib * KIB) / unit.length)));
        // The two rules with open runs read every text; the others read their own kinds of start.
        const read = all.filter(({ name }) => name === 'jwt' || name === 'private-key-block' || !/eyJ|BEGIN/.test(start));
        for (const { name, regex } of read) {
          const [small, middle, large] = texts.map((text) => leastMs(regex, text)) as [number, number, number];
          const floorMs = 10;
          expect(middle, `${name} ${unit} 128 KiB`).toBeLessThan(5 * Math.max(small, floorMs));
          expect(large, `${name} ${unit} 256 KiB`).toBeLessThan(10 * Math.max(small, floorMs));
        }
      }
    },
    60_000,
  );
});

describe('bounded pattern cost', () => {
  const MIB = 1024 * 1024;
  const prefixFor = (name: string): string =>
    name === 'jwt' ? 'eyJ' : name === 'private-key-block' ? 'BEGIN ' : name.slice(0, 4) + '-';
  const hostile = (name: string, legacy: boolean): string => {
    const prefix = legacy && name === 'jwt' ? '-eyJ' : legacy && name === 'private-key-block' ? '-----BEGIN ' : prefixFor(name);
    return prefix.repeat(Math.ceil(MIB / prefix.length)).slice(0, MIB);
  };

  it('every canonical and legacy pattern scans a 1 MiB hostile line and a 1 MiB normal line in bounded time', () => {
    const normal = 'ordinary words '.repeat(Math.ceil(MIB / 15)).slice(0, MIB);
    const started = Date.now();
    for (const entry of LANE_DIFF_SECRET_PATTERNS) {
      expect(entry.regex.test(hostile(entry.name, false)), entry.name).toBe(false);
      expect(entry.regex.test(normal), entry.name).toBe(false);
    }
    for (const entry of namedSecretPatterns()) {
      expect(entry.regex.test(hostile(entry.name, true)), entry.name).toBe(false);
      expect(entry.regex.test(normal), entry.name).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  }, 30000);

  it('every standard key-block header is still matched by both registries', () => {
    const kinds = ['', 'RSA ', 'EC ', 'DSA ', 'ENCRYPTED ', 'OPENSSH '];
    const canonical = LANE_DIFF_SECRET_PATTERNS.find((p) => p.name === 'private-key-block')!;
    const legacy = namedSecretPatterns().find((p) => p.name === 'private-key-block')!;
    for (const kind of kinds) {
      const header = ['-----BEGIN ', kind, 'PRIVATE KEY-----'].join('');
      expect(canonical.regex.test(header), header).toBe(true);
      expect(legacy.regex.test(header), header).toBe(true);
      expect(containsSecretShape(header), header).toBe(true);
    }
  });
});

describe('shared pattern lists', () => {
  it('the shared pattern lists cannot be changed', () => {
    const lists: readonly (readonly unknown[])[] = [SECRET_PATTERNS, SECRET_PATTERN_NAMES, namedSecretPatterns()];
    for (const list of lists) {
      const before = [...list];
      expect(() => (list as unknown[]).push('extra')).toThrow(TypeError);
      expect(() => (list as unknown[]).splice(0, 1)).toThrow(TypeError);
      expect(list).toEqual(before);
    }
  });
});

describe('normaliseForScreen', () => {
  it('folds every whitespace run to one space', () => {
    const runs = ['\n', '\r\n', '\t', '\u00a0', '\u2028', '\u2029', ' \n\t '];
    for (const run of runs) {
      expect(normaliseForScreen(`a${run}b`), JSON.stringify(run)).toBe('a b');
    }
    expect(normaliseForScreen('plain text')).toBe('plain text');
  });
});
