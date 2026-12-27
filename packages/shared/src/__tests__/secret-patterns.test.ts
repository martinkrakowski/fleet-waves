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

/** Numbers below a bound, the same on every run. */
function sequence(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % bound;
  };
}

/** One to twelve dotted parts, many of them token starts, with lengths around the bounds of the rule. */
function tokenText(next: (bound: number) => number): string {
  const lengths = [9, 10, 11, 12, 19, 20, 21, 24, 43, 60];
  const rare = [511, 512, 513, 532, 533, 16_383, 16_384, 16_385, 17_000];
  const prefixes = ['', '', '', 'x-', '_', '-', 'name_', 'a', '='];
  const separators = ['.', '.', '.', '.', '.', '.', '.', '..', ' ', '/'];
  let text = '';
  for (let part = 1 + next(12); part > 0; part -= 1) {
    const length = next(12) === 0 ? rare[next(rare.length)]! : lengths[next(lengths.length)]!;
    const head = prefixes[next(prefixes.length)]! + (next(2) === 0 ? ['ey', 'J'].join('') : '');
    const inner = next(4) === 0 ? ['-', '_', '-ey' + 'J', '_ey' + 'J'][next(4)]! + 'b'.repeat(next(25)) : '';
    text += head + 'a'.repeat(length) + inner + separators[next(separators.length)]!;
    text += next(30) === 0 ? `${'d'.repeat(12)}.`.repeat(96 + next(8)) : '';
  }
  return text;
}

/** Header words, starts and ends in any order, with lengths around the bounds of the rule. */
function headerText(next: (bound: number) => number): string {
  const pieces = ['BEGIN ', 'BEGIN ', 'PRIVATE KEY', 'PRIVATE KEY', 'RSA ', ' ', 'B', '-----', 'x', 'KEY '];
  const lengths = [1, 20, 28, 39, 40, 41, 100, 200, 245, 255, 256, 257];
  let text = '';
  for (let piece = 1 + next(12); piece > 0; piece -= 1) {
    text += next(4) === 0 ? 'W'.repeat(lengths[next(lengths.length)]!) : pieces[next(pieces.length)]!;
  }
  return text;
}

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
  });

  it('a global replace hides all that the narrow readings alone hide', () => {
    // The two rules without their second branches.
    const narrow: Readonly<Record<string, RegExp>> = {
      jwt: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
      'private-key-block': /BEGIN [A-Z ]{0,40}PRIVATE KEY/g,
    };
    const count = 3_000;
    const next = sequence(7);
    const seen: Record<string, number> = { jwt: 0, 'private-key-block': 0 };
    for (let round = 0; round < count; round += 1) {
      const name = round % 2 === 0 ? 'jwt' : 'private-key-block';
      const text = name === 'jwt' ? tokenText(next) : headerText(next);
      const wide = new RegExp(canonical(name).source, 'g');
      const hidden = [...text.matchAll(wide)].map((match) => [match.index, match.index + match[0].length] as const);
      for (const match of text.matchAll(narrow[name]!)) {
        seen[name]! += 1;
        const end = match.index + match[0].length;
        const covered = hidden.some(([from, to]) => from <= match.index && end <= to);
        expect(covered, `${name}, text ${round}, characters ${match.index} to ${end}`).toBe(true);
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(count / 20);
  }, 60_000);

  it('dotted parts before a token leave the whole token hidden', () => {
    const jwt = new RegExp(canonical('jwt').source, 'g');
    const start = ['x-ey', 'J', 'a'.repeat(24)].join('');
    const long = ['ey', 'J', 'a'.repeat(24), '.', 'b'.repeat(17_000), '.', 'c'.repeat(43)].join('');
    expect((start + `.${'d'.repeat(12)}`.repeat(100) + '.' + token).replace(jwt, '#')).toMatch(/#$/);
    expect(`${start}.${'d'.repeat(12)}.${long}`.replace(jwt, '#')).toMatch(/#$/);
    expect(`${start}.${long}`.replace(jwt, '#')).toMatch(/#$/);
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

describe('openai-style-key and basic-auth-url in ordinary text', () => {
  const canonical = (name: string): RegExp => LANE_DIFF_SECRET_PATTERNS.find((p) => p.name === name)!.regex;
  const matchesAny = (text: string): boolean =>
    containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((p) => p.regex.test(text));
  const prefix = ['s', 'k-'].join('');

  it('words that hold the letters of the prefix do not match', () => {
    for (const text of [
      'packages/task-board-infrastructure-adapters/',
      'docs/risk-assessment-and-mitigation.md',
      'disk-cache-invalidation-helper',
      'a-task-and-a-risk-and-a-disk-in-one-long-name',
      `ta${prefix}${'word-'.repeat(200)}`,
    ]) {
      expect(matchesAny(text), text).toBe(false);
    }
  });

  it('a port at the end of a line is not a password, and a password still matches', () => {
    for (const port of ['80', '8080', '18080']) {
      expect(matchesAny(`http://localhost:${port}\n@fleet/shared`), port).toBe(false);
      expect(matchesAny(`http://localhost:${port}\n\n@fleet/shared and more`), port).toBe(false);
      const below = [`http://proxy:${port}\nbob`, ':', 'madeUpPass', '@', 'example.invalid'].join('');
      expect(canonical('basic-auth-url').test(below), `${port}, a name and a password below`).toBe(true);
    }
    for (const password of ['180801', '18080x', '8080-made-up', 'made\nup99', '180801\n']) {
      const url = ['http', '://', 'alice', ':', password, '@', 'example.invalid'].join('');
      expect(canonical('basic-auth-url').test(url), JSON.stringify(password)).toBe(true);
    }
  });

  it('a key right after a letter is hidden from the first start of its word on', () => {
    const wide = new RegExp(canonical('openai-style-key').source, 'g');
    const run = 'abcdefghijklmnopqrstuvwx';
    const words = 'abcdefghij-abcdefghijkl';
    for (const [text, kept] of [
      [`token${prefix}${run}`, 'token#'],
      [`token${prefix}proj-${run}`, 'token#'],
      [`x${prefix}abcdef-${prefix}${run}`, 'x#'],
      [`x${prefix}abcdef-${prefix}${words}`, 'x#'],
      [`x${prefix}${prefix}${words}`, 'x#'],
      [`x${prefix}${words}_`, 'x#'],
      [`x${prefix}${words}`, `x${prefix}${words}`],
    ] as const) {
      expect(text.replace(wide, '#'), text).toBe(kept);
    }
  });

  it('the letter of an escape or of a colour sequence is a boundary', () => {
    const wide = new RegExp(canonical('openai-style-key').source, 'g');
    const words = 'abcdefghij-abcdefghijkl';
    for (const before of ['\\n', '\\r', '\\t', '\u001b[m', '\u001b[32m', '\\u001b[1;32m']) {
      expect(`${before}${prefix}${words}`.replace(wide, '#'), JSON.stringify(before)).toBe(`${before}#`);
    }
  });

  it('a global replace hides all that the broad reading hides, except ordinary words after a letter', () => {
    const next = sequence(11);
    const pieces = [
      prefix, prefix, prefix, `a${prefix}`, 'x', '-', '-', '_', '9', 'B', ' ', '.', '\\n', '\\t', '[32m', 'proj-', 'word-', 'words',
      'longer-words-', 'abcdefghijklmnopqrs', 'abcdefghijklmnopqrst', `${prefix}abcdefghij-abcdefghij`, 'a-b-c-d-e-f-g-h-',
    ];
    const wide = new RegExp(canonical('openai-style-key').source, 'g');
    const broad = new RegExp(`${prefix}[A-Za-z0-9_-]{20,}`, 'g');
    const seen = { key: 0, keyAfterLetter: 0, words: 0 };
    for (let round = 0; round < 40_000; round += 1) {
      let text = '';
      for (let piece = 1 + next(10); piece > 0; piece -= 1) {
        text += pieces[next(pieces.length)]!;
      }
      const hidden = [...text.matchAll(wide)].map((match) => [match.index, match.index + match[0].length] as const);
      for (const match of text.matchAll(broad)) {
        const before = text.slice(0, match.index);
        const body = match[0].slice(prefix.length);
        const afterLetter = /[A-Za-z]$/.test(before) && !/(?:\\[nrt]|[0-9;[]m)$/.test(before);
        const ownKey = new RegExp(`(?:^|-)${prefix}[A-Za-z0-9_-]{20}`).test(body);
        const isKey = !afterLetter || /[A-Z0-9_]|[a-z]{20}/.test(body) || ownKey;
        // The reading after a letter looks at 17 words; the generator rarely makes more.
        if (afterLetter && body.split('-').length > 17) continue;
        const end = match.index + match[0].length;
        const covered = hidden.some(([from, to]) => from <= match.index && end <= to);
        const touched = hidden.some(([from, to]) => from < end && match.index < to);
        seen[isKey ? (afterLetter ? 'keyAfterLetter' : 'key') : 'words'] += 1;
        expect(isKey ? covered : !touched, `text ${round}: ${JSON.stringify(text)}`).toBe(true);
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(1_000);
  }, 60_000);

  it('a key that does not follow a letter matches in lower case alone, as it did before', () => {
    for (const before of ['', ' ', '=', '/', '-', '_', '9']) {
      expect(canonical('openai-style-key').test(`${before}${prefix}${'abcde'.repeat(4)}`), before).toBe(true);
    }
  });
});

describe('growth of the pattern cost', () => {
  const KIB = 1024;
  const jwtStart = ['ey', 'J'].join('');
  const starts = [
    jwtStart, `-${jwtStart}`, `_${jwtStart}`, `x${jwtStart}`, jwtStart + 'a'.repeat(20), `-${jwtStart}` + 'a'.repeat(20),
    jwtStart + '-'.repeat(13), `-${jwtStart}` + '-'.repeat(23), 'BEGIN ', 'BEGIN B', '-----BEGIN ', 'BEGIN PRIVATE ',
    'ghp_', 'github_pat_', 'sk-', 'sk-or-v1-', 'xoxb-', 'AKIA', 'ya29.', 'AIza', 'ssh-rsa AAAA', 'https://a:', 'password=', 'token: ',
    '/home/a', ['as', 'k-'].join(''), ['as', 'k-'].join('') + 'b'.repeat(127), 'http://a:80\n', 'http://a:80\nb', 'http://a:8',
    'task-board-', ['as', 'k-as', 'k-'].join('') + 'b'.repeat(19),
  ];
  const separators = ['', '.', '-', '_', ' ', '/', '\t'];
  const all = [...LANE_DIFF_SECRET_PATTERNS, ...namedSecretPatterns()];

  function timeMs(regex: RegExp, text: string): number {
    const started = performance.now();
    regex.test(text);
    return performance.now() - started;
  }

  /** Below this a timing is mostly noise. A quadratic scan of these texts takes seconds. */
  const FLOOR_MS = 50;
  /** Over this no second measurement is worth the wait: a linear scan takes under 100 ms. */
  const HOPELESS_MS = 3_000;

  /**
   * True when the longer texts cost in line with their length. A busy machine only adds time, so
   * each text keeps its least timing, and a result over the limit is measured again.
   */
  function growsWithLength(regex: RegExp, texts: readonly string[]): boolean {
    const least = texts.map(() => Infinity);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      texts.forEach((text, index) => {
        least[index] = Math.min(least[index]!, timeMs(regex, text));
      });
      const base = Math.max(least[0]!, FLOOR_MS);
      if (least[1]! < 5 * base && least[2]! < 10 * base) {
        return true;
      }
      if (Math.max(...least) > HOPELESS_MS) {
        return false;
      }
    }
    return false;
  }

  // Doubling the text twice makes a linear scan 4 times as long and a quadratic one 16 times.
  it.each(separators.map((separator) => [JSON.stringify(separator), separator] as const))(
    'repeated starts with %s between them cost time in line with the length',
    (_label, separator) => {
      for (const start of starts) {
        const unit = start + separator;
        const texts = [64, 128, 256].map((kib) => unit.repeat(Math.ceil((kib * KIB) / unit.length)));
        // The two rules with open runs read every text; the others read their own kinds of start.
        const read = all.filter(({ name }) => name === 'jwt' || name === 'private-key-block' || !/eyJ|BEGIN/.test(start));
        for (const { name, regex } of read) {
          expect(growsWithLength(regex, texts), `${name} ${unit}`).toBe(true);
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
