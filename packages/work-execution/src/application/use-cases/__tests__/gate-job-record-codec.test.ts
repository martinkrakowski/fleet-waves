import { describe, expect, it } from 'vitest';
import type { GateJobRecord } from '../../ports/out/GatePredicatePort.out-port.js';
import {
  decodeGateJobRecord,
  encodeGateJobRecord,
} from '../RequestAttemptAcceptanceUseCase.use-case.js';

const PLAIN: GateJobRecord = {
  jobRef: 'job-ref/one',
  host: 'host.example',
  startedAtIso: '2026-12-19T10:00:00.000Z',
  deadlineIso: '2026-12-19T10:30:00.000Z',
  key: 'key+one/two',
};

const PLAIN_DETAIL =
  'job-ref%2Fone host.example 2026-12-19T10%3A00%3A00.000Z 2026-12-19T10%3A30%3A00.000Z key%2Bone%2Ftwo';

const SEQUENCE: GateJobRecord = { ...PLAIN, sequence: 'seq' };

describe('gate job record codec', () => {
  it('round-trips a plain record as five fields byte for byte', () => {
    expect(encodeGateJobRecord(PLAIN)).toBe(PLAIN_DETAIL);
    expect(PLAIN_DETAIL.split(' ')).toHaveLength(5);
    expect(decodeGateJobRecord(PLAIN_DETAIL)).toEqual(PLAIN);
  });

  it('round-trips a sequence record as six fields', () => {
    expect(encodeGateJobRecord(SEQUENCE)).toBe(`${PLAIN_DETAIL} seq`);
    expect(decodeGateJobRecord(`${PLAIN_DETAIL} seq`)).toEqual(SEQUENCE);
  });

  it('drops a record with any other field count or a sixth field that is not seq', () => {
    const invalidDetails = [
      '',
      'one two three four',
      `${PLAIN_DETAIL} other`,
      `${PLAIN_DETAIL} %73eq`,
      `${PLAIN_DETAIL} seq extra`,
    ];

    for (const detail of invalidDetails) {
      expect(decodeGateJobRecord(detail)).toBeNull();
    }
  });

  it('never throws on a lone surrogate, an oversized detail or a non-string', () => {
    expect(encodeGateJobRecord({ ...PLAIN, host: 'host\uD800' })).toBeNull();
    expect(decodeGateJobRecord('a'.repeat(4097))).toBeNull();

    for (const detail of [null, undefined, 42, {}, []]) {
      expect(decodeGateJobRecord(detail)).toBeNull();
    }
  });

  it('keeps the plain record shape for every record written before this change', () => {
    const legacyDetails = [
      'job-ref host 2026-12-19T10%3A00%3A00.000Z 2026-12-19T10%3A30%3A00.000Z key',
      PLAIN_DETAIL,
    ];

    for (const detail of legacyDetails) {
      expect(detail.split(' ')).toHaveLength(5);
      const decoded = decodeGateJobRecord(detail);
      expect(decoded).not.toBeNull();
      expect(decoded).not.toHaveProperty('sequence');
    }
  });
});
