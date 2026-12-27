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
        '[redacted].invalid/path',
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

  it.each(['claude-haiku-4-5-20251001', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929'])(
    'keeps a long model id: %s',
    (id) => {
      expect(id.length).toBeGreaterThanOrEqual(24);
      expect(boundDoctorDetail(`model anthropic/${id}: ok`)).toBe(`model anthropic/${id}: ok`);
      const keyId = ['AK', 'IA', 'Q'.repeat(16)].join('');
      expect(boundDoctorDetail(`model ${id} detail ${keyId}`)).toBe(`model ${id} detail [redacted]`);
      for (const near of [`${id}-v1`, `${id}0`, `x-${id}`, `${id}_${keyId}`, id.replace('claude', 'Claude'), id.replace('4-5', '4-6')]) {
        expect(boundDoctorDetail(`model ${near} ok`)).toBe('model [redacted] ok');
      }
    },
  );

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
    ['groups of one length', ['claude', 'wxyz', '1234', 'abcd', 'qrst', '5678']],
    ['groups of digits', ['claude', '12345', '12345', '12345', '12345']],
    ['a model id that is not listed', ['meta', 'llama', '3', '1', '70b', 'instruct']],
    ['a unit name', ['actions', 'runner', 'fleet', 'v2', '01']],
  ])('hides a long word made of %s', (_what, parts) => {
    const word = parts.join('-');
    expect(word.length).toBeGreaterThanOrEqual(24);
    expect(boundDoctorDetail(`id ${word} end`)).toBe('id [redacted] end');
  });

  it('shows a long word behind a label only when the label is a whole shown word', () => {
    const token = 'Ab3'.repeat(10);
    const keyId = ['AK', 'IA', 'Q'.repeat(16)].join('');
    expect(boundDoctorDetail(`is expected ${token}`)).toBe(`is expected ${token}`);
    expect(boundDoctorDetail(`Bearer expected ${token}`)).toBe('[redacted] [redacted]');
    expect(boundDoctorDetail(`sk-test-key-sha256 ${token}`)).toBe('[redacted] [redacted]');
    expect(boundDoctorDetail(`${keyId}-sha256 ${token}`)).toBe('[redacted] [redacted]');
    expect(boundDoctorDetail(`https://user:passphrase@expected ${token}`)).toBe('[redacted] [redacted]');
    expect(boundDoctorDetail(`unexpected ${token}`)).toBe('unexpected [redacted]');
  });

  it.each(['\u00a0', '\u2003', '\u3000', '\u200b', '\u2060', '\ufeff', '\u0000', '\r', '\u001b[0m', '\u001b]0;x\u0007'])(
    'takes %j as a separator, but not as the space behind a label',
    (separator) => {
      const token = 'Ab3'.repeat(10);
      expect(boundDoctorDetail(`sha256${separator}${token}`)).toMatch(/^(?:sha256 )?\[redacted\]$/);
      expect(boundDoctorDetail(`sha256 ${separator}${token}`)).toBe('sha256 [redacted]');
      const vendor = ['sk', '-abc123def456'].join('');
      expect(boundDoctorDetail(`key${separator}${vendor}`)).toMatch(/^(?:key )?\[redacted\]$/);
    },
  );

  it.each(['\u00a0', '\u00a0\u2003', '\r', '\u200b '])('takes %j as the space inside a key header', (gap) => {
    expect(boundDoctorDetail(['a BEGIN EC PRIVATE', gap, 'KEY b'].join(''))).toBe('[redacted]');
  });

  it('hides a vendor shape whose first letter would end a terminal sequence', () => {
    expect(boundDoctorDetail(['a \u001b[', 'sk', '-abc123def456 b'].join(''))).not.toContain('abc123');
  });

  it('hides the whole word that holds a shape', () => {
    const vendor = ['gh', 'p_', 'A'.repeat(24)].join('');
    const keyId = ['AK', 'IA', 'Q'.repeat(16)].join('');
    for (const word of [`x-${keyId}`, `${keyId}-y`, `${vendor}_SHORTTAIL12`, `${vendor}-tail`, `pre-${keyId}`, `pre_${keyId}_post`, `${keyId}lower`]) {
      expect(boundDoctorDetail(`a ${word} b`)).toBe('a [redacted] b');
    }
    expect(boundDoctorDetail(`claude-haiku-4-5-20251001/${keyId}`)).toBe('claude-haiku-4-5-20251001/[redacted]');
  });

  it('hides every part of a random word that the four original rules hide', () => {
    const original = (detail: string): string =>
      [/\bsk-[A-Za-z0-9_-]{8,}\b/g, /gh[pousr]_[A-Za-z0-9_]{8,}\b/g, /\bBearer\s+\S+/gi, /(?<!sha256 )(?<!expected )\b[A-Za-z0-9_-]{24,}\b/g]
        .reduce((text, rule) => text.replace(rule, '[redacted]'), detail.replace(/\s*\r?\n\s*/g, ' ').replace(/[\t ]+/g, ' ').trim());
    let seed = 20261227;
    const below = (limit: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const oneOf = (choices: readonly string[]): string => choices[below(choices.length)] ?? '';
    const letters = [...'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789'];
    const starts = ['', '', '', 'sk-', 'sk-or-v1-', 'gh' + 'p_', 'Bearer ', 'AK' + 'IA', 'xoxb-', 'claude-', 'sha256 ', 'expected ', 'Bearer expected ', 'claude-haiku-4-5-20251001 ', 'claude-haiku-4-5-20251001'];
    const joints = ['-', '-', '_', '', '.', '/', ' ', ' ', '\r', '\n', '\t', '\f', '\u00a0', '\u2003', '\u200b', '\u2028', '\u0000', '\u001b[0m', '\u001b[', '\u001b]0;', '\u0007'];
    let hiddenCount = 0;
    const leaks: string[] = [];
    for (let round = 0; round < 10_000; round += 1) {
      const words = Array.from({ length: 1 + below(4) }, () => Array.from({ length: 6 + below(30) }, () => oneOf(letters)).join(''));
      const text = words.map((word) => oneOf(starts) + oneOf(joints) + word + oneOf(joints) + oneOf(starts)).join('');
      const before = original(text);
      const shown = boundDoctorDetail(text);
      for (const word of words) {
        const parts = Array.from({ length: word.length - 5 }, (_, at) => word.slice(at, at + 6)).filter((part) => !before.includes(part));
        hiddenCount += parts.length;
        leaks.push(...parts.filter((part) => shown.includes(part)).map(() => JSON.stringify(text)));
      }
    }
    expect(leaks).toEqual([]);
    expect(hiddenCount).toBeGreaterThan(50_000);
  }, 60_000);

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

  const KIB = 1024;
  /** Below this a timing is mostly noise and is not compared. */
  const FLOOR_MS = 25;
  /** Over this twice, no further measurement is worth the wait: a linear pass takes about 150 ms. */
  const HOPELESS_MS = 3_000;

  /** The processor time of one call. Time a busy machine makes the call wait is not in it. */
  function costMs(text: string): number {
    const started = process.cpuUsage();
    boundDoctorDetail(text);
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1_000;
  }

  /** Four times the text costs a linear pass 4 times as much and a quadratic one 16 times. Each size keeps its least cost. */
  function growsWithLength(short: string, long: string): boolean {
    let [least, most] = [Infinity, Infinity];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      least = Math.min(least, costMs(short));
      most = Math.min(most, costMs(long));
      if (most < 9 * Math.max(least, FLOOR_MS)) {
        return true;
      }
      if (attempt > 0 && most > HOPELESS_MS) {
        return false;
      }
    }
    return false;
  }

  it.each([
    ['spaces', 'a', ' ', 'b', /^a b$/],
    ['mixed gaps', 'a', '\t \r', 'b', /^a b$/],
    ['dashes', 'a', '-', '', /^a-{199}$/],
    ['letters and dashes', '', 'a-', '', /^\[redacted\]$/],
    ['letters at lone breaks', '', 'x\r', '', /^\[redacted\]$/],
    ['short words at lone breaks', '', 'w.\r', '', /^w\. w\. w\./],
  ])('bounds a detail of 256 KiB of %s at a cost in line with its length', (_name, head, unit, tail, shown) => {
    const detail = (size: number): string => `${head}${unit.repeat(Math.ceil(size / unit.length))}${tail}`;
    expect(growsWithLength(detail(32 * KIB), detail(128 * KIB))).toBe(true);
    expect(boundDoctorDetail(detail(256 * KIB))).toMatch(shown);
  }, 120_000);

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
