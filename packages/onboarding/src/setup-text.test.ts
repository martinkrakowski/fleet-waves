import { LANE_DIFF_SECRET_PATTERNS, namedSecretPatterns } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import {
  boundSetupDetection,
  boundSetupDiff,
  boundSetupDoctorLine,
  boundSetupLines,
  boundSetupRecommendation,
  boundSetupText,
} from './setup-text.js';

// Every sample is made up and assembled at run time.
const A = 'a'.repeat(36);
const KEY_WORDS = ['PRIVATE', 'KEY'].join(' ');
const HEADER = `-----BEGIN RSA ${KEY_WORDS}-----`;
const GITHUB = 'gh' + 'p_' + A;
const JWT = 'ey' + `J${A}.${A}.${A}`;

const SAMPLES: Readonly<Record<string, string>> = {
  'private-key-block': HEADER,
  'github-token': GITHUB,
  'openai-style-key': 's' + `k-${A}`,
  'aws-access-key': 'AK' + `IA${'B'.repeat(16)}`,
  'slack-token': 'xo' + `xb-${A}`,
  jwt: JWT,
  'github-fine-grained-token': 'github_' + `pat_${A}`,
  'google-oauth-access-token': 'ya' + `29.${A}`,
  'google-api-key': 'AI' + `za${A}`,
  'openrouter-key': 's' + `k-or-v1-${'0'.repeat(30)}`,
  'ssh-public-key-material': 'ssh-' + `rsa AAAA${A}`,
  'opencode-server-password': 'OPENCODE_SERVER_' + 'PASSWORD=hunter2',
  'agy-oauth-file': 'antigravity-' + 'oauth-token',
  'home-credential-path': '/home/dev' + '/.ssh',
  'password-assignment': 'pass' + 'word = "hunter2hunter"',
  'token-assignment': 'to' + `ken: "${A}"`,
  'basic-auth-url': 'https://user:' + 'hunter2hunter@host.test',
};

const text = (value: unknown, maxChars = 500): string => boundSetupText(value, { maxChars });

describe('boundSetupText', () => {
  it.each([...namedSecretPatterns(), ...LANE_DIFF_SECRET_PATTERNS].map((rule) => [rule.name, rule] as const))(
    'replaces the registry shape %s',
    (name, rule) => {
      const sample = SAMPLES[name] ?? '';
      expect(sample).toMatch(rule.regex);
      const bounded = text(`before ${sample} after`);
      expect(bounded).not.toMatch(rule.regex);
      expect(bounded).not.toContain(sample);
      expect(text(bounded)).toBe(bounded);
    },
  );

  it('replaces a text with a private key header whole, on several lines or as a JSON string', () => {
    const block = `${HEADER}\n${A}\n-----END RSA ${KEY_WORDS}-----`;
    for (const value of [`note ${block}`, JSON.stringify({ key: block })]) {
      expect(text(value)).toBe('[private key withheld]');
    }
    expect(text('[private key withheld]')).toBe('[private key withheld]');
  });

  it('replaces a bearer value, also after a repeated word or a line break', () => {
    for (const value of ['Bearer abc123', 'bearer\nabc123', 'Bearer Bearer abc123']) {
      expect(text(`x ${value} y`)).toBe('x <redacted> y');
    }
  });

  it('replaces a shape that another replacement leaves behind', () => {
    const bounded = text('pass' + `word="${GITHUB}"`);
    expect(bounded).toBe('<redacted>');
    expect(text(bounded)).toBe(bounded);
  });

  it('makes one space of control characters, line breaks and tabs', () => {
    expect(text('a\r\nb\tc\u0000\u001bd\u2028e')).toBe('a b c d e');
  });

  it('replaces first and cuts afterwards, so no half of a shape stays', () => {
    const bounded = text(`${'x '.repeat(20)}${GITHUB} tail`, 48);
    expect(bounded).not.toContain('gh' + 'p_');
    expect(bounded.endsWith(' … [cut]')).toBe(true);
    expect(bounded.length).toBeLessThanOrEqual(48);
    expect(text(bounded, 48)).toBe(bounded);
  });

  it('does not split a character at the cut', () => {
    const bounded = text('😀'.repeat(40), 21);
    expect(bounded).toBe(`${'😀'.repeat(6)} … [cut]`);
  });

  it('reads no more than 64 KiB, and drops the word the limit falls in', () => {
    // Replacements shorten the text, so that its end at the limit would show.
    const filler = `${'gh' + 'p_' + 'b'.repeat(65_000)} `;
    const value = `${filler}${'x'.repeat(500)} ${GITHUB}`;
    expect(text(value, 2000)).toBe(`<redacted> ${'x'.repeat(500)}  … [cut]`);
  });

  it('answers 5 MB without a line break quickly', () => {
    const started = performance.now();
    for (const value of ['a'.repeat(5_000_000), 'sk-'.repeat(1_500_000), 'Bearer '.repeat(750_000)]) {
      expect(text(value).length).toBeLessThanOrEqual(500);
    }
    // Takes milliseconds; a pattern that starts again at each character of the whole text takes minutes.
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('keeps ordinary texts as they are', () => {
    for (const value of [
      'anthropic/claude-sonnet-4-5-20250929-v1',
      'sha256 ' + 'f'.repeat(64),
      '/srv/fleet/worktrees/a-long-directory-name/another_long_directory_name/fleet.json',
      'lanehost.internal.example.test',
      'Zürich  über 😀 — zwei  Leerzeichen ',
      '',
    ]) {
      expect(text(value)).toBe(value);
    }
  });

  it('answers an empty string for anything else', () => {
    expect([text(undefined), text(5), text(null)]).toEqual(['', '', '']);
  });
});

describe('boundSetupLines', () => {
  const lines = (count: number): string[] => Array.from({ length: count }, (_, at) => `line ${at}`);
  const NOTE = 'installation: only the first 1000 errors are listed';

  it('keeps 100 lines, and then says how many are left out', () => {
    expect(boundSetupLines(lines(100))).toEqual(lines(100));
    expect(boundSetupLines(lines(101))).toEqual([...lines(100), '1 more lines are not listed']);
    expect(boundSetupLines(lines(250))).toEqual([...lines(100), '150 more lines are not listed']);
  });

  it('says that there are more than it counts after a list that was already cut', () => {
    expect(boundSetupLines([...lines(1000), NOTE])).toEqual([...lines(100), 'more than 900 more lines are not listed']);
  });

  it('keeps a short list that ends with that line', () => {
    expect(boundSetupLines(['a', NOTE])).toEqual(['a', NOTE]);
  });

  it('bounds each line to 500 characters', () => {
    const [line] = boundSetupLines([`${GITHUB} ${'y'.repeat(600)}`]);
    expect(line).toHaveLength(500);
    expect(line).toContain('<redacted> ');
  });
});

describe('boundSetupDiff', () => {
  it('keeps every line and its indentation, and replaces what a line holds', () => {
    const removed = [`\t  "a": "${GITHUB}",`, '    "b": 1', '', `    "k": "${HEADER}"`];
    const added = Array.from({ length: 300 }, () => '  same');
    expect(boundSetupDiff({ removed, added })).toEqual({
      removed: ['\t  "a": "<redacted>",', '    "b": 1', '', '    "k": "[private key withheld]'],
      added,
    });
  });

  it('keeps no more than 1,000 characters of indentation', () => {
    const [line] = boundSetupDiff({ removed: [], added: [`${' '.repeat(3000)}x`] }).added;
    expect(line).toHaveLength(2000);
  });

  it('bounds a line to 2,000 characters', () => {
    const [line] = boundSetupDiff({ removed: [], added: [`  ${'z '.repeat(3000)}`] }).added;
    expect(line).toHaveLength(2000);
    expect(line?.startsWith('  z')).toBe(true);
  });
});

describe('boundSetupDetection', () => {
  const detection = {
    platform: 'Linux',
    cwd: '/srv/fleet',
    platformTools: [{ name: 'git', present: true, version: 'git version 2.50.0' }, { name: 'sh', present: true }],
    enabledTools: [
      {
        id: 'opencode' as const,
        installed: true,
        detectOutput: '1.2.3',
        signIn: 'signed-in' as const,
        models: [{ id: 'p/one', variants: ['high'] }, { id: 'p/two' }],
      },
    ],
  };
  const tool = detection.enabledTools[0]!;

  it('keeps an ordinary detection as it is', () => {
    expect(JSON.stringify(boundSetupDetection(detection))).toBe(JSON.stringify(detection));
    const fallback = { ...detection, enabledTools: [{ ...tool, models: { source: 'fallback' as const, models: tool.models } }] };
    expect(JSON.stringify(boundSetupDetection(fallback))).toBe(JSON.stringify(fallback));
  });

  it('bounds the texts, and shows the first line a tool printed', () => {
    const bounded = boundSetupDetection({
      ...detection,
      platform: `Linux ${GITHUB}`,
      platformTools: [{ name: 'git', present: true, version: 'v'.repeat(400) }],
      enabledTools: [{ ...tool, detectOutput: `\n  \n tool ${GITHUB}\nsecond line` }],
    });
    expect(bounded.platform).toBe('Linux <redacted>');
    expect(bounded.platformTools[0]?.version).toHaveLength(300);
    expect(bounded.enabledTools[0]?.detectOutput).toBe('tool <redacted>');
  });

  it('keeps a long version line whole', () => {
    const version =
      'curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 OpenSSL/3.0.13 zlib/1.3 brotli/1.1.0 zstd/1.5.5 libidn2/2.3.7 ' +
      'libpsl/0.21.2 (+libidn2/2.3.7) libssh/0.10.6/openssl/zlib nghttp2/1.59.0 librtmp/2.3 OpenLDAP/2.6.7';
    expect(version.length).toBeGreaterThan(200);
    const bounded = boundSetupDetection({ ...detection, platformTools: [{ name: 'curl', present: true, version }] });
    expect(bounded.platformTools[0]?.version).toBe(version);
  });

  it('takes the first line from no more than the input limit', () => {
    const late = `${'\n'.repeat(70_000)}late`;
    const bounded = boundSetupDetection({ ...detection, enabledTools: [{ ...tool, detectOutput: late }] });
    expect(bounded.enabledTools[0]?.detectOutput).toBe('');
  });

  it('withholds what a tool printed when any of it holds a private key header', () => {
    const bounded = boundSetupDetection({ ...detection, enabledTools: [{ ...tool, detectOutput: `ok\n${HEADER}\n${A}` }] });
    expect(bounded.enabledTools[0]?.detectOutput).toBe('[private key withheld]');
  });

  it('leaves out a model, a variant or a directory that holds a registry shape, and alters none', () => {
    const models = [{ id: 'p/one', variants: [GITHUB, 'high'] }, { id: GITHUB }, { id: 'p/three', variants: [GITHUB] }];
    const bounded = boundSetupDetection({ ...detection, cwd: `/srv/${GITHUB}`, enabledTools: [{ ...tool, models }] });
    expect(bounded.cwd).toBe('');
    expect(bounded.enabledTools[0]?.models).toEqual([{ id: 'p/one', variants: ['high'] }, { id: 'p/three' }]);
    for (const none of [[{ id: GITHUB }], { source: 'fallback' as const, models: [{ id: GITHUB }] }]) {
      const empty = boundSetupDetection({ ...detection, enabledTools: [{ ...tool, models: none }] });
      expect(empty.enabledTools[0]?.models).toBe('unknown');
    }
  });
});

describe('a value holds a registry shape at a word boundary only', () => {
  const cwd = (value: string): string =>
    boundSetupDetection({ platform: 'Linux', cwd: value, platformTools: [], enabledTools: [] }).cwd;

  it.each([...namedSecretPatterns(), ...LANE_DIFF_SECRET_PATTERNS].map((rule) => [rule.name] as const))(
    'finds %s alone and after a separator',
    (name) => {
      const sample = SAMPLES[name] ?? '';
      for (const before of ['', '/', '=', ':', '"', "'", '@', ' ', 'x/']) {
        expect(cwd(`${before}${sample}`)).toBe('');
      }
      // A shape that starts with a letter or a digit does not count inside a longer word.
      if (/^[A-Za-z0-9]/.test(sample)) {
        for (const value of [`x${sample}`, `7${sample}`, `ü${sample}`]) expect(cwd(value)).toBe(value);
      } else {
        expect(cwd(`x${sample}`)).toBe('');
      }
    },
  );

  it('searches both registries', () => {
    // A kind of token that only the first one names.
    expect(cwd('xo' + `xs-${A}`)).toBe('');
  });

  it('keeps names that only contain such a shape, and finds one that follows them', () => {
    for (const word of ['task', 'desk', 'risk', 'disk']) {
      const value = `/home/a/${word}-management-dashboard-application`;
      expect(cwd(value)).toBe(value);
      expect(cwd(`${value}/${GITHUB}`)).toBe('');
      expect(cwd(`${value}-sk-${A}`)).toBe('');
    }
  });
});

describe('boundSetupDiff with a private key over several lines', () => {
  const FOOTER = `-----END RSA ${KEY_WORDS}-----`;
  const HIDDEN = '[private key withheld]';
  // Made up, in the widths a key is wrapped to.
  const LONG = 'MIIEvQIBADAN'.padEnd(64, 'Qk9/+a');
  const SLASH = '/'.padEnd(64, 'Qk9/+a');
  const removed = (lines: string[]): readonly string[] => boundSetupDiff({ removed: lines, added: [] }).removed;

  it('replaces a key to its footer, and no line after it', () => {
    const lines = ['key: |', `  ${HEADER}`, `  ${LONG}`, `  ${SLASH}`, '  q3Rk9wA', `  ${FOOTER}`, `  ${LONG}`];
    expect(removed(lines)).toEqual(['key: |', ...Array(5).fill(`  ${HIDDEN}`), `  ${LONG}`]);
  });

  it('replaces a key over array elements, with its header fields and checksum', () => {
    const lines = [
      `"${HEADER}",`,
      '"Proc-Type: 4,ENCRYPTED",',
      '"DEK-Info: AES-128-CBC,0A1B",',
      '"Version: GnuPG v2",',
      '"",',
      `"${LONG}",`,
      `- '${LONG}'`,
      `${LONG}\\n`,
      '"q3Rk9w==",',
      '=Ab1+',
      `"${FOOTER}"`,
    ];
    expect(removed(lines)).toEqual([`"${HIDDEN}`, ...lines.slice(1).map(() => HIDDEN)]);
  });

  it.each([
    'Hash: SHA256',
    'Hash: SHA1, SHA512',
    'Charset: UTF-8',
  ])('replaces a key behind the field %s', (field) => {
    expect(removed([HEADER, field, LONG])).toEqual([HIDDEN, HIDDEN, HIDDEN]);
  });

  it('takes 60 characters for a body line and 59 not, first and later', () => {
    const [short, full] = [LONG.slice(0, 59), LONG.slice(0, 60)];
    expect(removed([HEADER, short])).toEqual([HIDDEN, short]);
    expect(removed([HEADER, full])).toEqual([HIDDEN, HIDDEN]);
    // A shorter later line is the last one: what follows it is shown.
    expect(removed([HEADER, LONG, short, LONG])).toEqual([HIDDEN, HIDDEN, HIDDEN, LONG]);
    expect(removed([HEADER, LONG, full, LONG])).toEqual([HIDDEN, HIDDEN, HIDDEN, HIDDEN]);
  });

  it('takes a checksum directly after a full body line', () => {
    expect(removed([HEADER, LONG, '=Ab1+'])).toEqual([HIDDEN, HIDDEN, HIDDEN]);
  });

  it('shows an ordinary line that holds a footer text', () => {
    const ordinary = `"tokenFile": "${FOOTER}",`;
    expect(removed([HEADER, ordinary])).toEqual([HIDDEN, ordinary]);
  });

  it.each([
    '"/tmp/program",',
    '"/usr/local/bin/aVeryLongProgramNameWithoutAnySeparatorAtAll2024",',
    `"${SLASH}",`,
    '"program",',
    '"--flag",',
    '"https://host.test/path",',
    '"command": "/tmp/other-program",',
    '"Comment: see /tmp/notes",',
    '"Hash: /tmp/notes",',
    `"Charset: ${'u'.repeat(41)}",`,
    '],',
    'true,',
  ])('shows %s after a header, and every line after it', (ordinary) => {
    const lines = [HEADER, ordinary, `"${LONG}",`, `"${FOOTER}"`];
    expect(removed(lines)).toEqual([HIDDEN, ...lines.slice(1)]);
  });

  it('shows what follows the last line of a key that has no footer', () => {
    const lines = [HEADER, LONG, 'q3Rk9wA', 'program', LONG];
    expect(removed(lines)).toEqual([HIDDEN, HIDDEN, HIDDEN, 'program', LONG]);
    expect(removed([HEADER, LONG, '"/tmp/program"'])).toEqual([HIDDEN, HIDDEN, '"/tmp/program"']);
  });

  it('reads a very long line after a header quickly', () => {
    const started = performance.now();
    removed([HEADER, `${' '.repeat(200_000)}!`, HEADER, `Version: ${' '.repeat(200_000)}!`]);
    // Takes milliseconds; patterns that allow spaces at both ends take more than a minute.
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('replaces a header line from the header text on', () => {
    expect(removed([`  "command": "/tmp/other ${HEADER}",`])).toEqual([`  "command": "/tmp/other ${HIDDEN}`]);
    expect(removed([`\t"a": "/tmp/other", "x": "${HEADER}"`])).toEqual([`\t"a": "/tmp/other", "x": "${HIDDEN}`]);
    expect(removed([`"run", ${HEADER}`])).toEqual([`"run", ${HIDDEN}`]);
  });

  it('cuts at a header that only the folded text shows', () => {
    expect(removed([`x -----BEGIN\tRSA ${KEY_WORDS}----- ${LONG}`])).toEqual([`x ${HIDDEN}`]);
  });

  it('takes a Hash value of 40 characters before the body, and 41 not', () => {
    const [fits, over] = [`Hash: ${'S'.repeat(40)}`, `Hash: ${'S'.repeat(41)}`];
    expect(removed([HEADER, fits, LONG])).toEqual([HIDDEN, HIDDEN, HIDDEN]);
    expect(removed([HEADER, over])).toEqual([HIDDEN, over]);
  });

  it('replaces and cuts the text in front of a header like any other', () => {
    expect(removed([`"${GITHUB}": "${HEADER}"`])).toEqual([`"<redacted>": "${HIDDEN}`]);
    const [line] = removed([`  ${'z '.repeat(3000)}${HEADER}`]);
    expect(line).toHaveLength(2000);
    expect(line?.endsWith(` … [cut]${HIDDEN}`)).toBe(true);
  });

  it('knows a header that a tab or a line break splits', () => {
    for (const gap of ['\t', '\r\n']) {
      expect(text(`-----BEGIN${gap}RSA ${KEY_WORDS}----- ${A}`)).toBe(HIDDEN);
    }
  });

  it('ends at once when the header line holds the footer, and each list stands alone', () => {
    const one = JSON.stringify(`${HEADER}\n${A}\n${FOOTER}`);
    expect(boundSetupDiff({ removed: [one, LONG], added: [LONG] })).toEqual({ removed: [`"${HIDDEN}`, LONG], added: [LONG] });
    expect(boundSetupDiff({ removed: [HEADER], added: [LONG, FOOTER] }).added).toEqual([LONG, FOOTER]);
  });
});

describe('boundSetupRecommendation and boundSetupDoctorLine', () => {
  it('bounds the reasons and the skipped lines, and leaves seats and chains', () => {
    const seats = [{ id: 's', tool: 'opencode', model: 'p/one', roles: ['reviewer' as const], costClass: 'paid' as const }];
    const catalogue = {
      version: '1' as const,
      outcome: 'catalogue' as const,
      seats,
      chains: {},
      reasons: { s: `why ${GITHUB}` },
      skipped: Array.from({ length: 120 }, () => `skip ${GITHUB}`),
    };
    const bounded = boundSetupRecommendation(catalogue);
    expect(bounded).toMatchObject({ seats, chains: {}, reasons: { s: 'why <redacted>' } });
    expect(bounded.skipped).toHaveLength(101);
    expect(bounded.skipped[0]).toBe('skip <redacted>');
    const none = boundSetupRecommendation({ version: '1', outcome: 'no-valid-catalogue', reasons: [`no ${GITHUB}`], skipped: [] });
    expect(none.reasons).toEqual(['no <redacted>']);
  });

  it('bounds a subject to 300 characters, and nothing else of the line', () => {
    const reported = { subject: `host ${GITHUB}`, detail: GITHUB };
    expect(boundSetupDoctorLine(reported)).toEqual({ subject: 'host <redacted>', detail: GITHUB });
    expect(boundSetupDoctorLine({ subject: 's '.repeat(200) }).subject).toHaveLength(300);
    expect(boundSetupDoctorLine({ detail: 'd' } as { subject?: string; detail: string })).toEqual({ detail: 'd' });
  });
});
