/**
 * The bounding boundary of the doctor engine: every detail a probe
 * implementation returns reaches a doctor line as a single line of at most
 * 200 characters with secret-shaped strings replaced by `[redacted]`. The
 * boundary lives in `runDoctor`'s line construction, so it applies to every
 * probe implementation, not just the node probes.
 */

import { describe, expect, it } from 'vitest';

import type { FleetInstallationModel } from '@fleet/installation';

import type { DoctorProbes, SeatProbeResult } from '../probes.js';
import type { DoctorLine } from '../types.js';
import { boundDoctorDetail, doctorExitCode, runDoctor } from '../run-doctor.js';
import { redactSecretShapes } from '../run-doctor.js';
import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

const ABSENT_MODEL = {
  schemaVersion: 2 as const,
  hosts: {},
};

const ABSENT_RESULT = {
  status: 'absent' as const,
  installation: { schemaVersion: 2 as const },
  model: ABSENT_MODEL,
  warnings: [],
};

/** A model with one seat whose probe returns the given (poisoned) reason. */
function seatModel(reason: string): DoctorProbes {
  const result: SeatProbeResult = { outcome: 'pass', reason };
  return {
    hostReachable: async () => true,
    commandAvailable: async () => true,
    toolVersion: async () => undefined,
    fileMode: async () => 0o600,
    worktreeRootWritable: async () => true,
    ocmRunBinary: async () => ({
      path: '/repo/bin/ocm-run',
      sha256: 'c'.repeat(64),
    }),
    expectedOcmRunHash: async () => 'c'.repeat(64),
    ghBinary: async () => ({
      resolved: '/usr/bin/gh',
      candidates: ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'],
    }),
    ghAuth: async () => ({
      tokenPresent: true,
      authCheck: { outcome: 'pass', reason: 'gh auth status succeeded' },
    }),
    seatProbe: async () => result,
    serverProbe: async () => ({ outcome: 'pass', reason: 'the opencode server answered' }),
    pinnedBuild: async () => ({
      pinnedCommit: 'c'.repeat(40),
      baseTipCommit: 'c'.repeat(40),
      behindCount: 0,
    }),
  };
}

async function collect(
  model: FleetInstallationModel,
  probes: DoctorProbes,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  for await (const line of runDoctor(
    { ...ABSENT_RESULT, model, warnings: [] },
    probes,
    { probeSeats: true },
  )) {
    lines.push(line);
  }
  return lines;
}

describe('boundDoctorDetail', () => {
  it('folds newlines and tabs into a single line', () => {
    expect(boundDoctorDetail('first\r\nsecond\n\nthird\tvalue')).toBe(
      'first second third value',
    );
  });

  it('redacts vendor token shapes and Bearer headers', () => {
    expect(redactSecretShapes(`key sk-${'a'.repeat(16)}1234 done`)).toBe(
      'key [redacted] done',
    );
    expect(redactSecretShapes(`ghp_${'0123456789abcdefghij'} rest`)).toBe(
      '[redacted] rest',
    );
    expect(redactSecretShapes('ghs_zzzzzzzzzz tail')).toBe('[redacted] tail');
    expect(redactSecretShapes('Authorization: Bearer abc.def.ghi')).toBe(
      'Authorization: [redacted]',
    );
  });

  it('redacts generic token-like strings of standing length', () => {
    expect(redactSecretShapes('id abcdefghijklmnopqrstuvwxyz ok')).toBe(
      'id [redacted] ok',
    );
  });

  it('keeps the sha256 pair the runner-binary check reports', () => {
    const hash = '5'.repeat(64);
    const expected = 'a'.repeat(64);
    const detail = `/repo/bin/ocm-run sha256 ${hash} does not match expected ${expected}`;
    expect(boundDoctorDetail(detail)).toBe(detail);
  });

  it('still redacts a standing token not behind the sha256 labels', () => {
    const hash = '5'.repeat(64);
    expect(redactSecretShapes(`token ${hash} end`)).toBe('token [redacted] end');
  });

  it('truncates to at most 200 characters after folding and redaction', () => {
    const detail = 'word '.repeat(50);
    expect(boundDoctorDetail(detail)).toHaveLength(200);
  });

  it('leaves ordinary bounded details unchanged', () => {
    expect(boundDoctorDetail('/repo/bin/ocm-run writable')).toBe(
      '/repo/bin/ocm-run writable',
    );
  });

  it('redacts every shared pattern shape from a detail', () => {
    const cases: readonly (readonly [string, string])[] = [
      [['AK', 'IA', 'Q'.repeat(16)].join(''), '[redacted]'],
      [['gh', 'p_', 'a'.repeat(24)].join(''), '[redacted]'],
      [['github', '_pat_', 'b'.repeat(24)].join(''), '[redacted]'],
      [
        ['note ', '-----BEGIN ', 'RSA ', 'PRIVATE KEY-----', ' tail'].join(''),
        '[redacted]',
      ],
      [['ya29', '.', 'c'.repeat(24)].join(''), '[redacted]'],
      [['AI', 'za', 'd'.repeat(34)].join(''), '[redacted]'],
      [['sk', '-', 'e'.repeat(24)].join(''), '[redacted]'],
      [['sk', '-or-v1-', 'f'.repeat(24)].join(''), '[redacted]'],
      [['xox', 'b-', '1'.repeat(16)].join(''), '[redacted]'],
      [
        ['ey', 'J', 'A'.repeat(24), '.', 'B'.repeat(12), '.', 'C'.repeat(12)].join(''),
        '[redacted]',
      ],
      [['ssh', '-rsa AAAA', 'Q'.repeat(28)].join(''), '[redacted]'],
      [['OPENCODE_SERVER_', 'PASSWORD=somevalue123'].join(''), '[redacted]'],
      [['antigravity', '-oauth-token'].join(''), '[redacted]'],
      [['/home/', 'alice', '/.ssh'].join(''), '[redacted]'],
      [['pass', 'word', '="', 'abcdefgh', '"'].join(''), '[redacted]'],
      [['to', 'ken', '="', 'A'.repeat(20), '"'].join(''), '[redacted]'],
      [
        ['https', '://', 'user:passphrase123', '@example.invalid/path'].join(''),
        '[redacted]example.invalid/path',
      ],
    ];
    for (const [detail, expected] of cases) {
      expect(boundDoctorDetail(detail)).toBe(expected);
    }
  });

  it('redacts a shape split by terminal control characters', () => {
    const splitToken = [
      'github',
      '\u001b[31m',
      '_pat_',
      '\u202e',
      'b'.repeat(12),
      '\u001b]0;x\u0007',
      '\u200b',
      'b'.repeat(12),
    ].join('');
    expect(boundDoctorDetail(`key ${splitToken} done`)).toBe('key [redacted] done');
    const invisibleSeparators = [
      '\u00ad',
      '\u061c',
      '\u2028',
      '\u2029',
      '\u2060',
      '\u2061',
      '\u2064',
      '\ufeff',
    ];
    for (const separator of invisibleSeparators) {
      const token = ['gh', 'p_', 'c'.repeat(12), separator, 'c'.repeat(12)].join('');
      expect(boundDoctorDetail(`key ${token} done`)).toBe('key [redacted] done');
    }
  });

  it('keeps a long model id', () => {
    const modelId = ['meta', '-llama', '-3', '-70b', '-instruct'].join('');
    const secret = ['AK', 'IA', 'Q'.repeat(16)].join('');
    expect(modelId.length).toBeGreaterThanOrEqual(24);
    expect(boundDoctorDetail(`model ${modelId} ok`)).toBe(`model ${modelId} ok`);
    expect(boundDoctorDetail(`model ${modelId} detail ${secret}`)).toBe(
      `model ${modelId} detail [redacted]`,
    );
  });

  it('still redacts a long identifier that is not model-like', () => {
    const uuid = ['550e8400', '-e29b', '-41d4', '-a716', '-446655440000'].join('');
    const hex = 'a'.repeat(64);
    const mixedToken = ['x7k2m9p4', '-q8w3r5t1', '-z6v0b2n4'].join('');
    const dashGroupedToken = ['abcd', '1234', '-efgh', '5678', '-ijkl', '9012'].join('');
    expect(dashGroupedToken.length).toBeGreaterThanOrEqual(24);
    expect(boundDoctorDetail(`id ${uuid} end`)).toBe('id [redacted] end');
    expect(boundDoctorDetail(`hex ${hex} end`)).toBe('hex [redacted] end');
    expect(boundDoctorDetail(`token ${mixedToken} end`)).toBe('token [redacted] end');
    expect(boundDoctorDetail(`token ${dashGroupedToken} end`)).toBe('token [redacted] end');
  });

  it.each([
    'actions-runner-fleet-v2-01',
    'claude-3-5-sonnet-20241022',
    'claude-code-claude-sonnet-4-5',
    'claude-haiku-4-5-20251001',
    'claude-sonnet-4-5-20250929-v1',
    'gemini-4-argon-high-preview-02',
    'gpt-5-2-codex-mini-2026-01-15',
    'meta-llama-3-1-70b-instruct',
    'opencode-openrouter-anthropic-claude-sonnet-4-5',
  ])('keeps the long name %s', (name) => {
    expect(name.length).toBeGreaterThanOrEqual(24);
    expect(boundDoctorDetail(`name ${name} ok`)).toBe(`name ${name} ok`);
  });

  it.each([
    ['an unknown start', ['correct', 'horse', 'battery', 'staple', '42']],
    ['an unknown start and a year', ['summer', 'vacation', 'beach', '2024']],
    ['a number as its start', ['1234', '5678', 'abcd', 'efgh', 'ijklm']],
    ['a short label as its start', ['tok', '1699999999', 'abcdefghijkl']],
    ['a known name further on', ['my', 'claude', '3', '5', 'sonnet', '20241022']],
    ['a capital in a part', ['claude', '3', '5', 'Sonnet', '20241022']],
    ['a word longer than a name part', ['claude', '7', 'abcdefghijk', 'sonnet']],
    ['a number longer than a date', ['claude', '169999999', 'sonnet', 'five']],
    ['letters and digits in turn', ['claude', '4', 'x7k2m9p4', 'q8w3r5t1']],
    ['a word with a long number', ['claude', '4', 'sonnet2024', 'instruct']],
    ['a number with a long word', ['claude', '4', '20sonnet', 'instruct']],
    ['no plain number', ['claude', 'sonnet', 'preview', 'v4', 'instruct']],
    ['parts of one length', ['meta', 'wxyz', '1234', 'abcd', 'qrst', '5678']],
  ])('hides a long word with %s', (_what, parts) => {
    const word = parts.join('-');
    expect(word.length).toBeGreaterThanOrEqual(24);
    expect(boundDoctorDetail(`id ${word} end`)).toBe('id [redacted] end');
  });

  it('hides the whole word that holds a shape', () => {
    const vendor = ['gh', 'p_', 'A'.repeat(24)].join('');
    const keyId = ['AK', 'IA', 'Q'.repeat(16)].join('');
    for (const word of [`x-${keyId}`, `${keyId}-y`, `${vendor}_SHORTTAIL12`, `${vendor}-tail`, `pre-${keyId}`, `pre_${keyId}_post`, `${keyId}lower`]) {
      expect(boundDoctorDetail(`a ${word} b`)).toBe('a [redacted] b');
    }
    expect(boundDoctorDetail(`claude-3-5-sonnet-20241022/${keyId}`)).toBe('claude-3-5-sonnet-20241022/[redacted]');
  });

  it('hides everything the doctor\'s first four rules hide, except the known long names', () => {
    const firstRules = [/\bsk-[A-Za-z0-9_-]{8,}\b/g, /gh[pousr]_[A-Za-z0-9_]{8,}\b/g, /\bBearer\s+\S+/gi, /\b[A-Za-z0-9_-]{24,}\b/g];
    const known = ['claude-3-5-sonnet-20241022', 'meta-llama-3-1-70b-instruct'];
    let seed = 20261227;
    const below = (limit: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const oneOf = (choices: readonly string[]): string => choices[below(choices.length)] ?? '';
    const letters = [...'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789'];
    const random = (length: number): string => Array.from({ length }, () => oneOf(letters)).join('');
    const starts = ['', '', 'sk-', 'sk-or-v1-', ['gh', 'p_'].join(''), 'Bearer ', ['AK', 'IA'].join(''), 'xoxb-', 'gemini-', 'gpt-'];
    const joints = ['-', '_', '', '.', '/', ' ', '\r', '\n'];
    let hiddenCount = 0;
    for (let round = 0; round < 5_000; round += 1) {
      const pieces = Array.from({ length: 1 + below(5) }, () => oneOf(starts) + random(1 + below(30)) + oneOf(joints));
      const text = `${pieces.join('')} ${oneOf(known)} end`.replace(/\s*\n\s*/g, ' ').trim();
      const hidden: string[] = [];
      let left = text;
      for (const rule of firstRules) {
        left = left.replace(rule, (match) => {
          hidden.push(match);
          return '[redacted]';
        });
      }
      const shown = boundDoctorDetail(text);
      for (const secret of hidden.filter((match) => match.length >= 8 && !match.includes('[') && !known.includes(match))) {
        hiddenCount += 1;
        expect(shown, text).not.toContain(secret);
        expect(shown, text).not.toContain(secret.slice(-8));
      }
      expect(shown.length === 200 || known.some((name) => shown.endsWith(`${name} end`)), text).toBe(true);
    }
    expect(hiddenCount).toBeGreaterThan(5_000);
  });

  it('leaves no space at either end when control characters surround the text', () => {
    for (const edge of ['\u0000', '\u200b', '\u001b', '\r', '\f', '\u001b[0m']) {
      expect(boundDoctorDetail(`${edge} ready ${edge}`)).toBe('ready');
      expect(boundDoctorDetail(`one ${edge} two`)).toBe('one two');
    }
  });

  it.each(['\r', '\f', '\v', '\r\r', '\v\f'])('keeps two words apart at a lone break %j', (gap) => {
    expect(boundDoctorDetail(`disk full${gap}retry later`)).toBe('disk full retry later');
    expect(boundDoctorDetail(`Bearer${gap}abc.def`)).toBe('[redacted]');
  });

  it.each(['\r', '\f', '\v', '\r\r', '\v\f'])('rejoins and redacts a shape split by a lone break %j', (gap) => {
    const vendor = ['gh', 'p_', 'c'.repeat(12), gap, 'c'.repeat(12)].join('');
    expect(boundDoctorDetail(`key ${vendor} done${gap}next step`)).toBe('key [redacted] done next step');
    const generic = ['Ab3'.repeat(4), gap, 'Cd4'.repeat(3), gap, 'Ef5'.repeat(3)].join('');
    expect(boundDoctorDetail(`key ${generic} done`)).toBe('key [redacted] done');
    const bearer = ['Bearer', gap, 'q'.repeat(22), '.', 'rest'].join('');
    expect(boundDoctorDetail(`${bearer} done`)).toBe('[redacted] done');
    const header = ['a ', 'BEGIN ', 'RSA PRI', gap, 'VATE KEY', ' b'].join('');
    expect(boundDoctorDetail(header)).toBe('[redacted]');
  });

  it('hides the whole text around a key header, under the name the shared list gives that rule', () => {
    const named = LANE_DIFF_SECRET_PATTERNS.filter((entry) => entry.name === 'private-key-block');
    expect(named).toHaveLength(1);
    const header = ['BEGIN ', 'EC ', 'PRIVATE KEY'].join('');
    expect(named[0]?.regex.test(header)).toBe(true);
    expect(boundDoctorDetail(`before ${header} after`)).toBe('[redacted]');
  });

  it('bounds each of six repetitive details of 256 KiB, all within five seconds', () => {
    const size = 256 * 1024;
    const fill = (unit: string): string => unit.repeat(Math.ceil(size / unit.length));
    const started = performance.now();
    expect(boundDoctorDetail(`a${fill(' ')}b`)).toBe('a b');
    expect(boundDoctorDetail(`a${fill('\t \r')}b`)).toBe('a b');
    expect(boundDoctorDetail(`a${fill('-')}`)).toMatch(/^a-{199}$/);
    expect(boundDoctorDetail(fill('a-'))).toBe('[redacted]');
    expect(boundDoctorDetail(fill('x\r'))).toBe('[redacted]');
    expect(boundDoctorDetail(fill('w.\r')).startsWith('w. w. w.')).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it('hides a shape only the shared list knows where it crosses the last kept character', () => {
    const keyId = ['AK', 'IA', 'Q'.repeat(16)].join('');
    const words = 'word '.repeat(38);
    expect(`${words}${keyId}`.length).toBeGreaterThan(200);
    expect(boundDoctorDetail(`${words}${keyId}`)).toBe(`${words}[redacted]`);
    expect(boundDoctorDetail(`${words}word ${keyId}`)).toBe(`${words}word [reda`);
  });
});

describe('runDoctor bounding', () => {
  it('bounds the seat probe reason before it reaches a line', async () => {
    const hash = 'b'.repeat(64);
    const reason = `leak sk-${'a'.repeat(16)}1234\nsecond line ${hash}`;
    const probes = seatModel(reason);
    const lines = await collect(
      {
        ...ABSENT_MODEL,
        seats: [
          {
            id: 'seat-1',
            tool: 'claude-code',
            model: 'glm-5.3',
            roles: ['implementer'],
          },
        ],
      },
      probes,
    );
    const seatLine = lines.find((entry) => entry.scope === 'seat');
    expect(seatLine).toBeDefined();
    expect(seatLine?.status).toBe('PASS');
    expect(seatLine?.detail).not.toMatch(/sk-/);
    expect(seatLine?.detail).not.toContain('\n');
    expect(seatLine?.detail.length).toBeLessThanOrEqual(200);
    // The bounded detail must not carry the probe's secret shape text.
    expect(seatLine?.detail).toContain('[redacted]');
  });

  it('keeps every seat line within the bound for a long poisoned reason', async () => {
    const probes = seatModel('z'.repeat(500));
    const lines = await collect(
      {
        ...ABSENT_MODEL,
        seats: [
          {
            id: 'seat-1',
            tool: 'claude-code',
            model: 'glm-5.3',
            roles: ['implementer'],
          },
        ],
      },
      probes,
    );
    const seatLine = lines.find((entry) => entry.scope === 'seat');
    expect(seatLine?.detail.length).toBeLessThanOrEqual(200);
    expect(doctorExitCode(lines)).toBe(0);
  });
});
