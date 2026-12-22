import { createHash } from 'node:crypto';
import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_OPERATOR_FINDINGS_FILE_CHARS,
  MAX_OPERATOR_FINDINGS_COUNT,
  operatorFindingsAdmission,
  parseOperatorFindings,
  type OperatorFindingsAdmissionInput,
} from '../operator-findings.js';
import { LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';

const HEAD = '0123456789ab';

interface FindingFixture {
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  readonly file: string | null;
  readonly line: number | null;
  readonly text: string;
}

function finding(overrides: Partial<FindingFixture> = {}): FindingFixture {
  return {
    severity: 'major',
    file: 'src/example.ts',
    line: 12,
    text: 'The return value is not checked.',
    ...overrides,
  };
}

function findingsFile(...findings: readonly FindingFixture[]): string {
  return JSON.stringify({ findings });
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectedFindingId(value: FindingFixture): string {
  return `op-${sha256(`${value.file}|${value.line}|${value.text}`).slice(0, 12)}`;
}

function admissionInput(
  overrides: Partial<OperatorFindingsAdmissionInput> = {},
): OperatorFindingsAdmissionInput {
  return {
    runState: 'gating',
    currentHead12: HEAD,
    givenHead12: HEAD,
    round: 0,
    maxRound: 2,
    reviewInFlight: false,
    ...overrides,
  };
}

describe('parseOperatorFindings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a well-formed findings file and gives each finding a deterministic id and the file a digest', () => {
    const first = finding({ severity: 'blocker', text: 'The first defect is present.' });
    const second = finding({ severity: 'nit', file: null, line: null, text: 'A general observation.' });
    const text = findingsFile(first, second);

    const result = parseOperatorFindings(text, types.isProxy);

    expect(result).toEqual({
      ok: true,
      findings: [
        {
          findingId: expectedFindingId(first),
          severity: 'blocker',
          summary: first.text,
          filePath: first.file,
          line: first.line,
          state: 'open',
          dispositionReason: null,
          dispositionEvidenceRef: null,
        },
        {
          findingId: expectedFindingId(second),
          severity: 'nit',
          summary: second.text,
          filePath: null,
          line: null,
          state: 'open',
          dispositionReason: null,
          dispositionEvidenceRef: null,
        },
      ],
      digest: sha256(text),
    });
    expect(parseOperatorFindings(text, types.isProxy)).toEqual(result);
  });

  it('refuses a secret-shaped text, an oversized file, a path escape, a duplicate and a wrong type with a fixed reason', () => {
    const secret = `gh${'p_'}${'A'.repeat(30)}`;
    const duplicate = finding();

    expect(parseOperatorFindings(findingsFile(finding({ text: secret })), types.isProxy)).toEqual({
      ok: false,
      reason: 'secret-shaped',
    });
    expect(parseOperatorFindings('x'.repeat(MAX_OPERATOR_FINDINGS_FILE_CHARS + 1), types.isProxy)).toEqual({
      ok: false,
      reason: 'file-too-large',
    });
    expect(parseOperatorFindings(findingsFile(finding({ file: '../outside.ts' })), types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(parseOperatorFindings(findingsFile(duplicate, duplicate), types.isProxy)).toEqual({
      ok: false,
      reason: 'duplicate-finding',
    });
    expect(
      parseOperatorFindings(
        findingsFile({ ...finding(), severity: 7 as unknown as FindingFixture['severity'] }),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(parseOperatorFindings('{"findings":[],"extra":true}', types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      parseOperatorFindings(
        findingsFile({ ...finding(), line: 0 }),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      parseOperatorFindings(
        findingsFile({ ...finding(), text: 'first line\nsecond line' }),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('checks the size before parsing', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const oversized = `{not-json${' '.repeat(MAX_OPERATOR_FINDINGS_FILE_CHARS)}`;

    const result = parseOperatorFindings(oversized, types.isProxy);

    expect(result).toEqual({ ok: false, reason: 'file-too-large' });
    expect(parse).not.toHaveBeenCalled();
  });

  it('refuses a call without a trusted detector before the file is parsed', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const noDetector = undefined as unknown as IsProxy;

    expect(parseOperatorFindings(findingsFile(finding()), noDetector)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it('admits only the states gating and code-review', () => {
    for (const state of LANE_RUN_STATES) {
      const result = operatorFindingsAdmission(admissionInput({ runState: state }), types.isProxy);
      if (state === 'gating' || state === 'code-review') {
        expect(result).toEqual({ ok: true });
      } else {
        expect(result).toEqual({ ok: false, reason: 'state-not-accepted' });
      }
    }
  });

  it('refuses a moved head, spent rounds and a review in flight', () => {
    expect(
      operatorFindingsAdmission(
        admissionInput({ currentHead12: HEAD, givenHead12: 'ffffffffffff' }),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: 'head-moved' });
    expect(operatorFindingsAdmission(admissionInput({ round: 2, maxRound: 2 }), types.isProxy)).toEqual({
      ok: false,
      reason: 'rounds-exhausted',
    });
    expect(operatorFindingsAdmission(admissionInput({ reviewInFlight: true }), types.isProxy)).toEqual({
      ok: false,
      reason: 'review-in-flight',
    });
  });

  it('never returns the file text in a refusal', () => {
    const marker = `operator-private-${'marker'}`;
    const secret = `gh${'p_'}${'B'.repeat(30)}`;
    const text = findingsFile({ ...finding(), text: `${marker} ${secret}` });

    const result = parseOperatorFindings(text, types.isProxy);

    expect(result).toEqual({ ok: false, reason: 'secret-shaped' });
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(Object.keys(result).sort()).toEqual(['ok', 'reason']);
  });

  it('refuses malformed, over-count, hostile and prototype-polluting parsed values without throwing', () => {
    expect(parseOperatorFindings('{not json', types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-json',
    });
    expect(
      parseOperatorFindings(
        findingsFile(...Array.from({ length: MAX_OPERATOR_FINDINGS_COUNT + 1 }, () => finding())),
        types.isProxy,
      ),
    ).toEqual({ ok: false, reason: 'too-many-findings' });
    expect(parseOperatorFindings(null as unknown as string, types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(parseOperatorFindings(undefined as unknown as string, types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(parseOperatorFindings(42 as unknown as string, types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    let getterCalled = false;
    const withGetter = Object.defineProperty({}, 'findings', {
      enumerable: true,
      get() {
        getterCalled = true;
        return [];
      },
    });
    vi.spyOn(JSON, 'parse').mockReturnValueOnce(withGetter);
    expect(parseOperatorFindings('{}', types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalled).toBe(false);

    vi.spyOn(JSON, 'parse').mockReturnValueOnce(new Proxy({ findings: [] }, {}));
    expect(parseOperatorFindings('{}', types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    const sparse = new Array<unknown>(1);
    vi.spyOn(JSON, 'parse').mockReturnValueOnce({ findings: sparse });
    expect(parseOperatorFindings('{}', types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    const enormous = new Array<unknown>(1_000_000);
    vi.spyOn(JSON, 'parse').mockReturnValueOnce({ findings: enormous });
    expect(parseOperatorFindings('{}', types.isProxy)).toEqual({ ok: false, reason: 'too-many-findings' });

    const polluted = JSON.parse('{"findings":[],"__proto__":{"polluted":true}}') as Record<string, unknown>;
    vi.spyOn(JSON, 'parse').mockReturnValueOnce(polluted);
    expect(parseOperatorFindings('{}', types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe('operatorFindingsAdmission', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a getter-bearing or Proxy admission record without invoking the getter', () => {
    let getterCalled = false;
    const input = Object.defineProperty({}, 'runState', {
      enumerable: true,
      get() {
        getterCalled = true;
        return 'gating';
      },
    });

    expect(operatorFindingsAdmission(input as unknown as OperatorFindingsAdmissionInput, types.isProxy)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
    expect(getterCalled).toBe(false);

    const proxy = new Proxy(admissionInput(), {});
    expect(operatorFindingsAdmission(proxy, types.isProxy)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
  });

  it('refuses a Proxy admission record and any record when the caller supplies no trusted detector', () => {
    const proxy = new Proxy(admissionInput(), {});
    const noDetector = undefined as unknown as IsProxy;

    // A Proxy around a valid record is refused with the trusted detector ...
    expect(operatorFindingsAdmission(proxy, types.isProxy)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
    // ... and without a trusted detector nothing is admitted at all: the domain
    // cannot tell a Proxy from a plain record, so the call refuses instead of
    // walking the input.
    expect(operatorFindingsAdmission(proxy, noDetector)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
    expect(operatorFindingsAdmission(admissionInput(), noDetector)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
    expect(operatorFindingsAdmission(admissionInput(), 'not-a-detector' as unknown as IsProxy)).toEqual({
      ok: false,
      reason: 'state-not-accepted',
    });
    // The trusted detector is what admits a valid record.
    expect(operatorFindingsAdmission(admissionInput(), types.isProxy)).toEqual({ ok: true });
  });
});
