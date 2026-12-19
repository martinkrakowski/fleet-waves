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

const SEQUENCE = { ...PLAIN, sequence: 'seq' } as const;

const LEGACY_FIELD_VALUES = [
  ['', ''],
  ['plain', 'plain'],
  ['with space', 'with%20space'],
  ['slash/and+plus', 'slash%2Fand%2Bplus'],
  ['percent%value', 'percent%25value'],
  ['é/汉', '%C3%A9%2F%E6%B1%89'],
] as const;

interface LegacyRecordCase {
  readonly record: GateJobRecord;
  readonly detail: string;
}

function legacyRecordCases(
  fieldIndex = 0,
  values: readonly string[] = [],
  encodedValues: readonly string[] = [],
): readonly LegacyRecordCase[] {
  if (fieldIndex === 5) {
    const [jobRef = '', host = '', startedAtIso = '', deadlineIso = '', key = ''] = values;
    return [
      {
        record: { jobRef, host, startedAtIso, deadlineIso, key },
        detail: encodedValues.join(' '),
      },
    ];
  }

  return LEGACY_FIELD_VALUES.flatMap(([value, encoded]) =>
    legacyRecordCases(fieldIndex + 1, [...values, value], [...encodedValues, encoded]),
  );
}

describe('gate job record codec', () => {
  it('round-trips a plain record as five fields byte for byte', () => {
    expect(encodeGateJobRecord(PLAIN)).toBe(PLAIN_DETAIL);
    expect(PLAIN_DETAIL.split(' ')).toHaveLength(5);
    expect(decodeGateJobRecord(PLAIN_DETAIL)).toEqual(PLAIN);
  });

  it('round-trips a sequence record as six fields', () => {
    expect(encodeGateJobRecord(SEQUENCE)).toBe(`${PLAIN_DETAIL} seq`);
    expect(`${PLAIN_DETAIL} seq`.split(' ')).toHaveLength(6);
    expect(decodeGateJobRecord(`${PLAIN_DETAIL} seq`)).toEqual(SEQUENCE);
  });

  it('drops a record with any other field count or a sixth field that is not seq', () => {
    const invalidDetails = [
      '',
      'one',
      'one two',
      'one two three',
      'one two three four',
      `${PLAIN_DETAIL} other`,
      `${PLAIN_DETAIL} %73eq`,
      `${PLAIN_DETAIL} seq extra`,
      `${PLAIN_DETAIL} seq extra more`,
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
    const cases = legacyRecordCases();
    expect(cases).toHaveLength(LEGACY_FIELD_VALUES.length ** 5);

    for (const { record, detail } of cases) {
      const encoded = encodeGateJobRecord(record);
      const decoded = decodeGateJobRecord(detail);

      expect({ encoded, fieldCount: encoded?.split(' ').length, decoded }).toEqual({
        encoded: detail,
        fieldCount: 5,
        decoded: record,
      });
    }
  });
});
