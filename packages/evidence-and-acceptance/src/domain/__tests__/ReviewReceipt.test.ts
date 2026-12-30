import { describe, expect, it } from 'vitest';

import { ReviewReceipt } from '../entities/ReviewReceipt.js';
import type { ReviewFindingRecord, ReviewReceiptRecord } from '../evidence-records.js';
import { REVIEW_FALLBACK_CODES } from '../evidence-records.js';

const HEAD = '1111111111111111111111111111111111111111';

function finding(findingId: string): ReviewFindingRecord {
  return {
    findingId,
    severity: 'major',
    summary: 'n/a',
    filePath: null,
    line: null,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
  };
}

function baseRecord(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'provider-a/other-reviewer',
    implementerModel: 'provider-b/model-implementer',
    readOnlyVerified: true,
    result: 'fail',
    findings: [finding('f-1')],
    evidenceRef: 'n/a',
    policyRevision: 'pol-1',
    completedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

function fellBack(code: (typeof REVIEW_FALLBACK_CODES)[number]): ReviewReceiptRecord {
  return baseRecord({ transport: 'opencode', fallbackFrom: 'api', fallbackCode: code });
}

function withRaw(overrides: Record<string, unknown>): ReviewReceiptRecord {
  return { ...baseRecord(), ...overrides } as unknown as ReviewReceiptRecord;
}

describe('ReviewReceipt transport and fallback fields', () => {
  describe('backward compatibility', () => {
    it('parses a receipt without transport, fallbackFrom or fallbackCode', () => {
      const record = baseRecord();
      expect(ReviewReceipt.create(record).success).toBe(true);
      const parsed = ReviewReceipt.fromRecord(record);
      expect(parsed.getTransport()).toBeUndefined();
      expect(parsed.getFallbackFrom()).toBeUndefined();
      expect(parsed.getFallbackCode()).toBeUndefined();
    });

    it('omits transport, fallbackFrom and fallbackCode keys from toRecord when they are explicitly undefined', () => {
      const record = withRaw({ transport: undefined, fallbackFrom: undefined, fallbackCode: undefined });
      const stored = ReviewReceipt.fromRecord(record).toRecord();
      expect('transport' in stored).toBe(false);
      expect('fallbackFrom' in stored).toBe(false);
      expect('fallbackCode' in stored).toBe(false);
    });
  });

  describe('valid transports', () => {
    it.each(['api', 'opencode'] as const)('round-trips transport %s without fallback fields', (transport) => {
      const record = baseRecord({ transport });
      const parsed = ReviewReceipt.fromRecord(record);
      expect(parsed.getTransport()).toBe(transport);
      expect(parsed.getFallbackFrom()).toBeUndefined();
      expect(parsed.getFallbackCode()).toBeUndefined();
      expect(parsed.toRecord()).toEqual(record);
      expect(ReviewReceipt.fromRecord(parsed.toRecord()).toRecord()).toEqual(record);
    });

    it.each(REVIEW_FALLBACK_CODES)('accepts a fell-back receipt with fallbackCode %s', (code) => {
      const record = fellBack(code);
      const parsed = ReviewReceipt.fromRecord(record);
      expect(parsed.getTransport()).toBe('opencode');
      expect(parsed.getFallbackFrom()).toBe('api');
      expect(parsed.getFallbackCode()).toBe(code);
      expect(ReviewReceipt.fromRecord(parsed.toRecord()).toRecord()).toEqual(record);
    });

    it('distinguishes a fell-back receipt from an unconfigured opencode receipt', () => {
      const unconfigured = ReviewReceipt.fromRecord(baseRecord({ transport: 'opencode' }));
      const fallen = ReviewReceipt.fromRecord(fellBack('timeout'));
      expect(unconfigured.getFallbackFrom()).toBeUndefined();
      expect(fallen.getFallbackFrom()).toBe('api');
      expect('fallbackFrom' in unconfigured.toRecord()).toBe(false);
      expect(unconfigured.toRecord()).not.toEqual(fallen.toRecord());
    });
  });

  describe('refusals', () => {
    it('refuses unknown or non-string transport, fallbackFrom, and fallbackCode values', () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ transport: 'cli' }, 'ReviewReceipt has an invalid transport'],
        [{ transport: 'unknown' }, 'ReviewReceipt has an invalid transport'],
        [{ transport: 123 }, 'ReviewReceipt has an invalid transport'],
        [{ transport: null }, 'ReviewReceipt has an invalid transport'],
        [
          { transport: 'opencode', fallbackFrom: 'opencode', fallbackCode: 'timeout' },
          'ReviewReceipt has an invalid fallbackFrom',
        ],
        [
          { transport: 'opencode', fallbackFrom: 123, fallbackCode: 'timeout' },
          'ReviewReceipt has an invalid fallbackFrom',
        ],
        [
          { transport: 'opencode', fallbackFrom: 'api', fallbackCode: 'other' },
          'ReviewReceipt has an invalid fallbackCode',
        ],
        [
          { transport: 'opencode', fallbackFrom: 'api', fallbackCode: 123 },
          'ReviewReceipt has an invalid fallbackCode',
        ],
      ];
      for (const [overrides, message] of cases) {
        const record = withRaw(overrides);
        const created = ReviewReceipt.create(record);
        expect(created.success, JSON.stringify(overrides)).toBe(false);
        expect(created.error?.message).toBe(message);
        expect(() => ReviewReceipt.fromRecord(record)).toThrow(message);
      }
    });

    it('refuses inconsistent fallbackFrom and fallbackCode combinations', () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ transport: 'api', fallbackFrom: 'api', fallbackCode: 'timeout' }, 'ReviewReceipt has an invalid fallbackFrom'],
        [{ fallbackFrom: 'api', fallbackCode: 'timeout' }, 'ReviewReceipt has an invalid fallbackFrom'],
        [{ transport: 'opencode', fallbackFrom: 'api' }, 'ReviewReceipt has an invalid fallbackFrom'],
        [{ transport: 'opencode', fallbackCode: 'timeout' }, 'ReviewReceipt has an invalid fallbackCode'],
        [{ transport: 'api', fallbackCode: 'timeout' }, 'ReviewReceipt has an invalid fallbackCode'],
        [{ fallbackCode: 'timeout' }, 'ReviewReceipt has an invalid fallbackCode'],
      ];
      for (const [overrides, message] of cases) {
        const record = withRaw(overrides);
        const created = ReviewReceipt.create(record);
        expect(created.success, JSON.stringify(overrides)).toBe(false);
        expect(created.error?.message).toBe(message);
        expect(() => ReviewReceipt.fromRecord(record)).toThrow(Error);
      }
    });

    it('refuses null, undefined, throwing getters, throwing proxies, and sparse findings', () => {
      const created = [
        ReviewReceipt.create(null as unknown as ReviewReceiptRecord),
        ReviewReceipt.create(undefined as unknown as ReviewReceiptRecord),
      ];
      for (const result of created) {
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('Invalid ReviewReceipt props');
      }
      expect(() => ReviewReceipt.fromRecord(null as unknown as ReviewReceiptRecord)).toThrow(
        'Invalid ReviewReceipt props',
      );
      expect(() => ReviewReceipt.fromRecord(undefined as unknown as ReviewReceiptRecord)).toThrow(
        'Invalid ReviewReceipt props',
      );

      const throwingGetter = {
        ...baseRecord(),
        get transport(): string {
          throw new Error('getter boom');
        },
      } as unknown as ReviewReceiptRecord;
      expect(ReviewReceipt.create(throwingGetter)).toEqual({
        success: false,
        error: new Error('Invalid ReviewReceipt props'),
      });
      expect(() => ReviewReceipt.fromRecord(throwingGetter)).toThrow('Invalid ReviewReceipt props');

      const throwingProxy = new Proxy(baseRecord(), {
        get() {
          throw new Error('trap boom');
        },
      });
      expect(ReviewReceipt.create(throwingProxy).error?.message).toBe('Invalid ReviewReceipt props');
      expect(() => ReviewReceipt.fromRecord(throwingProxy)).toThrow(Error);

      const sparse = new Array<ReviewFindingRecord>(2);
      sparse[1] = finding('f-2');
      const sparseCreated = ReviewReceipt.create(baseRecord({ findings: sparse }));
      expect(sparseCreated.success).toBe(false);
      expect(sparseCreated.error?.message).toBe('ReviewReceipt contains an invalid finding');
      expect(() => ReviewReceipt.fromRecord(baseRecord({ findings: sparse }))).toThrow(
        'ReviewReceipt contains an invalid finding',
      );
    });

    it('refuses a non-array findings value and a finding array with a hole', () => {
      const notArray = withRaw({ findings: 42 });
      expect(ReviewReceipt.create(notArray).error?.message).toBe('ReviewReceipt contains an invalid finding');
      expect(() => ReviewReceipt.fromRecord(notArray)).toThrow('ReviewReceipt contains an invalid finding');

      const holed = [finding('f-1'), finding('f-2')];
      delete (holed as Array<ReviewFindingRecord | undefined>)[0];
      const holeRecord = baseRecord({ findings: holed });
      expect(ReviewReceipt.create(holeRecord).error?.message).toBe('ReviewReceipt contains an invalid finding');
      expect(() => ReviewReceipt.fromRecord(holeRecord)).toThrow('ReviewReceipt contains an invalid finding');
    });

    it('refuses a wrong primitive type for id and readOnlyVerified', () => {
      const badId = withRaw({ id: 123 });
      expect(ReviewReceipt.create(badId).success).toBe(false);
      expect(() => ReviewReceipt.fromRecord(badId)).toThrow(Error);

      const badReadOnly = withRaw({ readOnlyVerified: 'yes' });
      expect(ReviewReceipt.create(badReadOnly).error?.message).toBe(
        'ReviewReceipt requires a boolean readOnlyVerified',
      );
      expect(() => ReviewReceipt.fromRecord(badReadOnly)).toThrow(Error);
    });

    it('refuses prototype-polluting keys passed as transport, fallbackFrom, or fallbackCode values', () => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        const asTransport = withRaw({ transport: key });
        expect(ReviewReceipt.create(asTransport).error?.message).toBe('ReviewReceipt has an invalid transport');
        expect(() => ReviewReceipt.fromRecord(asTransport)).toThrow(Error);

        const asFallbackFrom = withRaw({ transport: 'opencode', fallbackFrom: key, fallbackCode: 'timeout' });
        expect(ReviewReceipt.create(asFallbackFrom).error?.message).toBe(
          'ReviewReceipt has an invalid fallbackFrom',
        );
        expect(() => ReviewReceipt.fromRecord(asFallbackFrom)).toThrow(Error);

        const asFallbackCode = withRaw({ transport: 'opencode', fallbackFrom: 'api', fallbackCode: key });
        expect(ReviewReceipt.create(asFallbackCode).error?.message).toBe(
          'ReviewReceipt has an invalid fallbackCode',
        );
        expect(() => ReviewReceipt.fromRecord(asFallbackCode)).toThrow(Error);
      }
    });

    it('refuses an array-like findings object with a lying or enormous length', () => {
      const arrayLike = { 0: finding('f-1'), length: 4294967295 };
      const record = withRaw({ findings: arrayLike });
      expect(ReviewReceipt.create(record).error?.message).toBe('ReviewReceipt contains an invalid finding');
      expect(() => ReviewReceipt.fromRecord(record)).toThrow('ReviewReceipt contains an invalid finding');

      const hugeSparse = new Array<ReviewFindingRecord>(1_000_000_000);
      expect(ReviewReceipt.create(baseRecord({ findings: hugeSparse })).error?.message).toBe(
        'ReviewReceipt contains an invalid finding',
      );
    });

    it('accepts a large findings list of unique ids', () => {
      const findings = Array.from({ length: 5000 }, (_, index) => finding(`f-${index}`));
      const created = ReviewReceipt.create(baseRecord({ findings }));
      expect(created.success).toBe(true);
      expect(created.value?.getProps().findings).toHaveLength(5000);
    });
  });

  describe('non-throwing proxy', () => {
    it('accepts a non-throwing Proxy and stores a plain copy', () => {
      const record = baseRecord({ transport: 'opencode', fallbackFrom: 'api', fallbackCode: 'seat-busy' });
      const created = ReviewReceipt.create(new Proxy(record, {}));
      expect(created.success).toBe(true);
      const stored = created.value!.toRecord();
      expect(stored).toEqual(record);
      expect(stored.findings).not.toBe(record.findings);
      expect(created.value!.getFallbackCode()).toBe('seat-busy');
    });

    it('validates the snapshot it stores: a Proxy whose transport changes between reads stores the validated value', () => {
      const record = baseRecord();
      let reads = 0;
      const shifting = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'transport') {
            reads += 1;
            // Validation reads see 'api'; any later read sees 'cli'.
            return reads === 1 ? 'api' : 'cli';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const created = ReviewReceipt.create(shifting);
      expect(created.success).toBe(true);
      expect(created.value!.getTransport()).toBe('api');
      expect(created.value!.getFallbackFrom()).toBeUndefined();
      expect(created.value!.toRecord().transport).toBe('api');
      expect(() => ReviewReceipt.fromRecord(created.value!.toRecord())).not.toThrow();
    });

    it('refuses a changing Proxy whose first transport read is invalid', () => {
      const record = baseRecord();
      let reads = 0;
      const shifting = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'transport') {
            reads += 1;
            // The first (validation) read sees the invalid 'cli'; a later
            // read would see the valid 'api'.
            return reads === 1 ? 'cli' : 'api';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const created = ReviewReceipt.create(shifting);
      expect(created.success).toBe(false);
      expect(created.error?.message).toBe('ReviewReceipt has an invalid transport');
      const fresh = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'transport') {
            return 'cli';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(() => ReviewReceipt.fromRecord(fresh)).toThrow('ReviewReceipt has an invalid transport');
    });

    it('validates each field read through a Proxy and refuses an invalid one', () => {
      const record = baseRecord({ transport: 'api' });
      const lying = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'transport') {
            return 'cli';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(ReviewReceipt.create(lying).error?.message).toBe('ReviewReceipt has an invalid transport');
      expect(() => ReviewReceipt.fromRecord(lying)).toThrow('ReviewReceipt has an invalid transport');
    });

    it('refuses a stateful Proxy that flips reviewerModel between destructuring and validation', () => {
      const record = baseRecord({ implementerModel: 'model-a', reviewerModel: 'model-a' });
      let reads = 0;
      const shifting = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'reviewerModel') {
            reads += 1;
            // The snapshot read sees 'model-a'; every later read would see a
            // distinct-family model, so only a double-read bug accepts it.
            return reads === 1 ? 'model-a' : 'reviewer-b';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const created = ReviewReceipt.create(shifting);
      expect(created.success).toBe(false);
    });

    /** An object whose field `key` answers `first` once and `later` on every read after that. */
    const shiftingField = <T extends object>(target: T, key: keyof T, first: unknown, later: unknown): T => {
      let reads = 0;
      return new Proxy(target, {
        get(object, name, receiver) {
          if (name !== String(key)) return Reflect.get(object, name, receiver);
          reads += 1;
          return reads === 1 ? first : later;
        },
      });
    };

    it('stores the finding it validated when a finding or the list answers differently later', () => {
      const finding = baseRecord().findings[0]!;
      const stored = ReviewReceipt.create(baseRecord({ findings: [shiftingField(finding, 'summary', 'first', '')] }));
      expect(stored.value?.getFindings()).toEqual([{ ...finding, summary: 'first' }]);
      const list = shiftingField([finding], 0, finding, { ...finding, severity: 'none' });
      expect(ReviewReceipt.create(baseRecord({ findings: list })).value?.getFindings()).toEqual([finding]);
      const invalidFirst = shiftingField([finding], 0, { ...finding, severity: 'none' }, finding);
      expect(ReviewReceipt.create(baseRecord({ findings: invalidFirst })).success).toBe(false);
    });

    it('stores the subject it validated when a field of it answers differently later', () => {
      const record = baseRecord();
      const subject = {
        kind: 'attempt' as const, projectId: record.projectId, attemptId: record.attemptId, chainName: null,
        integrationHeadSha: null, briefPackageDigest: null, baseCommit: null,
      };
      const shifting = new Proxy(subject, {
        get: (target, name, receiver) => (name === 'attemptId' ? 'attempt-of-another' : Reflect.get(target, name, receiver)),
      });
      expect(ReviewReceipt.create(baseRecord({ subject: shifting })).value?.toRecord().subject).toEqual(subject);
    });

    it('refuses an unknown field or invalid result even when a Proxy alters later reads', () => {
      const record = baseRecord({ result: 'pass' });
      let reads = 0;
      const shifting = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'result') {
            reads += 1;
            // The snapshot read sees the invalid value; every later read
            // would see the valid one.
            return reads === 1 ? 'invalid-value' : 'pass';
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(ReviewReceipt.create(shifting).success).toBe(false);
      const smuggled = new Proxy(baseRecord({ result: 'pass' }), {
        ownKeys(target) {
          return [...Reflect.ownKeys(target), 'rogueField'];
        },
        getOwnPropertyDescriptor(target, key) {
          if (key === 'rogueField') {
            return { value: 'x', configurable: true, enumerable: true, writable: true };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      expect(ReviewReceipt.create(smuggled).success).toBe(false);
    });
  });
});

describe('ReviewReceipt unreadable-answer metadata (CB35)', () => {
  const sha = 'a'.repeat(64);
  const unknown = (extra: Record<string, unknown>): ReviewReceiptRecord =>
    withRaw({ result: 'unknown', findings: [], unknownReason: 'unparseable-verdict-no-json', ...extra });

  it('accepts a length and a 64-hex digest on an unknown receipt', () => {
    const created = ReviewReceipt.create(unknown({ unreadableLength: 120, unreadableSha256: sha }));
    expect(created.success).toBe(true);
  });

  it.each([
    ['a free-text excerpt', { unreadableExcerpt: 'Bearer abc BRIEF ECHO' }],
    ['a legacy terminalError', { terminalError: 'text' }],
    ['a non-hex digest', { unreadableSha256: 'not-hex' }],
    ['a short digest', { unreadableSha256: 'abc123' }],
    ['a negative length', { unreadableLength: -1 }],
    ['a fractional length', { unreadableLength: 1.5 }],
    ['a string length', { unreadableLength: '12' }],
  ])('refuses %s', (_name, extra) => {
    expect(ReviewReceipt.create(unknown(extra)).success).toBe(false);
  });

  it('refuses the digest on a pass or fail receipt', () => {
    expect(ReviewReceipt.create(withRaw({ unreadableSha256: sha })).success).toBe(false);
  });
});

describe('ReviewReceipt diagnostics (REVCAPTURE-1)', () => {
  const good = {
    responseChars: 10, jsonParsed: true, verdictToken: 'FAIL', findingsDeclared: 0, findingsParsed: 0,
    finishReason: 'stop', truncated: false, inputChars: 99,
  };
  const unknown = (diagnostics: unknown): ReviewReceiptRecord =>
    withRaw({ result: 'unknown', findings: [], unknownReason: 'no-findings-on-fail', diagnostics });

  it('stores well-formed diagnostics on an unknown receipt', () => {
    const created = ReviewReceipt.create(unknown(good));
    expect(created.success).toBe(true);
    expect(created.value?.toRecord().diagnostics).toEqual(good);
  });

  it('is optional: a receipt without it is unchanged', () => {
    const created = ReviewReceipt.create(withRaw({ result: 'unknown', findings: [], unknownReason: 'empty' }));
    expect(created.success).toBe(true);
    expect('diagnostics' in (created.value?.toRecord() ?? {})).toBe(false);
  });

  it.each([
    ['an extra text key', { ...good, note: 'Bearer abc' }],
    ['a string count', { ...good, responseChars: '10' }],
    ['a bad token', { ...good, verdictToken: 'maybe' }],
    ['a bad finish reason', { ...good, finishReason: 'free text' }],
    ['a negative count', { ...good, inputChars: -1 }],
    ['a non-object', 'text'],
  ])('refuses %s', (_name, value) => {
    expect(ReviewReceipt.create(unknown(value)).success).toBe(false);
  });

  it('refuses diagnostics on a non-unknown receipt', () => {
    expect(ReviewReceipt.create(withRaw({ result: 'pass', findings: [], diagnostics: good })).success).toBe(false);
  });
});
