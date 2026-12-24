/** Records written by older builds may carry `seatEscalation`; `LaneRun.create` still reads it. */

import { isProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';

import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { PARK_FINDINGS_MAX_COUNT } from '../../../domain/park-findings-view.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ESCALATION_SEAT = 'fx-2';
const ATTEMPT_IDS = ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'];
const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-example-1',
};
const PARK_FINDING = {
  findingId: 'finding-park-1',
  severity: 'blocker' as const,
  summary: 'the park finding the escalation seat must fix',
  filePath: 'src/ex.ts',
  line: 4,
};
const PARKED_AT_ROUND_TWO = {
  reason: 'blocker-after-round-2' as const,
  qualifier: null,
  parkedFrom: 'code-review' as const,
  questionId: null,
  class: 'other' as const,
  findings: [PARK_FINDING],
};

describe('LaneRun.create: seatEscalation (R7b2a)', () => {
  const ESCALATION = { seat: ESCALATION_SEAT, freshSession: true, findings: [PARK_FINDING] };

  function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...BASE_RECORD, round: 2, attemptIds: ATTEMPT_IDS, ...overrides };
  }

  function sparse<T>(values: readonly T[], holeAt: number): T[] {
    const copy = [...values];
    delete copy[holeAt];
    return copy;
  }

  /** The typed refusal: `{ success: false, code: 'invalid' }`, never a throw, never an echo of the input. */
  function refusal(input: unknown, detector?: typeof isProxy): void {
    let result: ReturnType<typeof LaneRun.create> | undefined;
    expect(() => {
      result = LaneRun.create(input, detector);
    }).not.toThrow();
    expect(result?.success).toBe(false);
    if (result === undefined || result.success) {
      return;
    }
    expect(result.code).toBe('invalid');
    expect(result.error).toBeInstanceOf(Error);
  }

  function accepted(input: unknown, detector?: typeof isProxy): LaneRunRecord {
    const result = LaneRun.create(input, detector);
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error('control must be accepted');
    }
    return result.value.toRecord();
  }

  it('stores the decision payload, leaves it absent when absent, and accepts null and an empty findings list', () => {
    expect(accepted(base({ seatEscalation: ESCALATION }), isProxy).seatEscalation).toEqual(ESCALATION);
    expect('seatEscalation' in accepted(base())).toBe(false);
    expect(accepted(base({ seatEscalation: null })).seatEscalation).toBeNull();
    expect(accepted(base({ seatEscalation: { ...ESCALATION, findings: [] } })).seatEscalation).toEqual({
      seat: ESCALATION_SEAT,
      freshSession: true,
      findings: [],
    });
    const atCap = Array.from({ length: PARK_FINDINGS_MAX_COUNT }, (_unused, index) => ({ ...PARK_FINDING, findingId: 'finding-' + String(index) }));
    expect(accepted(base({ seatEscalation: { ...ESCALATION, findings: atCap } })).seatEscalation?.findings).toHaveLength(PARK_FINDINGS_MAX_COUNT);
  });

  it('hands out a fresh copy: mutating the record read back never changes the stored one', () => {
    const created = LaneRun.create(base({ seatEscalation: ESCALATION }));
    if (!created.success) {
      throw new Error('control must be accepted');
    }
    const first = created.value.toRecord();
    (first.seatEscalation as { seat: string }).seat = 'tampered';
    (first.seatEscalation?.findings as unknown[]).length = 0;
    expect(created.value.toRecord().seatEscalation).toEqual(ESCALATION);
  });

  it('refuses null input and undefined input with the typed result, never a throw', () => {
    expect(accepted(base())).toBeDefined();
    refusal(null);
    refusal(undefined);
    refusal(null, isProxy);
    refusal(undefined, isProxy);
  });

  it('refuses a non-array where an array is declared (attemptIds, parked.findings, seatEscalation.findings)', () => {
    const arrayLike = { length: 1, 0: PARK_FINDING };
    for (const findings of [arrayLike, 'x', 7, {}, null, undefined, new Set([PARK_FINDING])]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings } }));
    }
    for (const findings of [arrayLike, 'x', 7, {}, new Set([PARK_FINDING])]) {
      refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings }, parkCount: 1 }));
    }
    for (const attemptIds of [{ length: 3, 0: 'a', 1: 'b', 2: 'c' }, 'abc', 7, null, new Set(ATTEMPT_IDS)]) {
      refusal(base({ attemptIds }));
    }
    // The controls: the same payloads as real arrays are accepted.
    accepted(base({ seatEscalation: ESCALATION, parked: { ...PARKED_AT_ROUND_TWO }, parkCount: 1 }));
  });

  it('refuses an array hole in attemptIds, parked.findings and seatEscalation.findings', () => {
    refusal(base({ seatEscalation: { ...ESCALATION, findings: sparse([PARK_FINDING, PARK_FINDING], 0) } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: sparse([PARK_FINDING, PARK_FINDING], 1) } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: sparse([PARK_FINDING, PARK_FINDING], 0) }, parkCount: 1 }));
    refusal(base({ attemptIds: sparse(ATTEMPT_IDS, 1) }));
    // Holes refused with the detector injected too.
    refusal(base({ attemptIds: sparse(ATTEMPT_IDS, 2) }), isProxy);
    accepted(base({ attemptIds: ATTEMPT_IDS, seatEscalation: ESCALATION }), isProxy);
  });

  it('refuses a wrong primitive type: a number where a string is declared, and the reverse', () => {
    for (const seat of [7, true, null, undefined, '', '   ', 'x'.repeat(300)]) {
      refusal(base({ seatEscalation: { ...ESCALATION, seat } }));
    }
    for (const freshSession of ['true', 1, false, null, undefined]) {
      refusal(base({ seatEscalation: { ...ESCALATION, freshSession } }));
    }
    for (const finding of [
      { ...PARK_FINDING, line: '4' },
      { ...PARK_FINDING, summary: 7 },
      { ...PARK_FINDING, findingId: 7 },
      { ...PARK_FINDING, severity: 'fatal' },
      { ...PARK_FINDING, filePath: 7 },
      { ...PARK_FINDING, extra: 1 },
      { findingId: PARK_FINDING.findingId },
      null,
      'finding',
    ]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings: [finding] } }));
    }
    refusal(base({ runId: 7 }));
    refusal(base({ round: '2' }));
    refusal(base({ attemptIds: [7, 8, 9] }));
    refusal(base({ seatEscalation: 'fx-2' }));
    refusal(base({ seatEscalation: [] }));
    refusal(base({ seatEscalation: 7 }));
    refusal(base({ seatEscalation: { seat: ESCALATION_SEAT, freshSession: true } }));
    refusal(base({ seatEscalation: { ...ESCALATION, unexpected: true } }));
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses a secret-shaped seat and a secret-shaped finding summary without echoing them', () => {
    const secret = 'ghp_' + 'a'.repeat(36);
    for (const seatEscalation of [
      { ...ESCALATION, seat: secret },
      { ...ESCALATION, findings: [{ ...PARK_FINDING, summary: secret }] },
    ]) {
      const result = LaneRun.create(base({ seatEscalation }));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.code).toBe('invalid');
        expect(result.error.message).not.toContain(secret);
      }
    }
  });

  it('refuses a throwing getter without ever running it, at every level of seatEscalation', () => {
    let reads = 0;
    const throwing = (): never => {
      reads += 1;
      throw new Error('getter ran');
    };
    const wholeValue: Record<string, unknown> = base();
    Object.defineProperty(wholeValue, 'seatEscalation', { enumerable: true, configurable: true, get: throwing });
    const seatGetter: Record<string, unknown> = { freshSession: true, findings: [PARK_FINDING] };
    Object.defineProperty(seatGetter, 'seat', { enumerable: true, configurable: true, get: throwing });
    const findingsGetter: Record<string, unknown> = { seat: ESCALATION_SEAT, freshSession: true };
    Object.defineProperty(findingsGetter, 'findings', { enumerable: true, configurable: true, get: throwing });
    const entryGetter = { ...PARK_FINDING };
    Object.defineProperty(entryGetter, 'summary', { enumerable: true, configurable: true, get: throwing });
    const indexGetter: unknown[] = [];
    Object.defineProperty(indexGetter, '0', { enumerable: true, configurable: true, get: throwing });
    const parkedFindingGetter = { ...PARK_FINDING };
    Object.defineProperty(parkedFindingGetter, 'line', { enumerable: true, configurable: true, get: throwing });

    refusal(wholeValue);
    refusal(base({ seatEscalation: seatGetter }));
    refusal(base({ seatEscalation: findingsGetter }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [entryGetter] } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: indexGetter } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: [parkedFindingGetter] }, parkCount: 1 }));
    refusal(base({ attemptIds: indexGetter }));
    expect(reads).toBe(0);
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses a Proxy without invoking any trap when the detector is injected', () => {
    const record = observedTarget(base({ seatEscalation: ESCALATION }));
    refusal(record.proxy, isProxy);
    const nested = observedTarget({ ...ESCALATION });
    refusal(base({ seatEscalation: nested.proxy }), isProxy);
    const nestedFindings = observedTarget([PARK_FINDING]);
    refusal(base({ seatEscalation: { ...ESCALATION, findings: nestedFindings.proxy } }), isProxy);
    const nestedFinding = observedTarget({ ...PARK_FINDING });
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [nestedFinding.proxy] } }), isProxy);
    const parkedFindings = observedTarget([PARK_FINDING]);
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: parkedFindings.proxy }, parkCount: 1 }), isProxy);
    const attemptIds = observedTarget([...ATTEMPT_IDS]);
    refusal(base({ attemptIds: attemptIds.proxy }), isProxy);
    for (const watched of [record, nested, nestedFindings, nestedFinding, parkedFindings, attemptIds]) {
      expect(watched.traps).toEqual([]);
    }
    accepted(base({ seatEscalation: ESCALATION }), isProxy);
  });

  it('still returns the typed refusal, not a throw, for a Proxy with throwing traps and no detector', () => {
    const hostile = new Proxy({ ...ESCALATION }, {
      ownKeys() {
        throw new Error('trap ran');
      },
      getOwnPropertyDescriptor() {
        throw new Error('trap ran');
      },
      getPrototypeOf() {
        throw new Error('trap ran');
      },
    });
    refusal(base({ seatEscalation: hostile }));
    refusal(new Proxy(base(), { getPrototypeOf() { throw new Error('trap ran'); } }));
  });

  it('refuses a lying or enormous array length from the length alone', () => {
    const started = Date.now();
    for (const findings of [new Array(2 ** 32 - 1), new Array(2 ** 30), { length: Number.MAX_SAFE_INTEGER }, { length: 2 ** 31, 0: PARK_FINDING }]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings } }));
      refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings }, parkCount: 1 }));
    }
    for (const attemptIds of [new Array(2 ** 32 - 1), new Array(2 ** 30), { length: Number.MAX_SAFE_INTEGER }]) {
      refusal(base({ attemptIds }));
    }
    // O(1) per refusal: nothing here walks an index range.
    expect(Date.now() - started).toBeLessThan(5000);
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses prototype-polluting keys (__proto__, constructor, prototype) without polluting anything', () => {
    const polluted = JSON.parse(
      '{"seat":"fx-2","freshSession":true,"findings":[],"__proto__":{"polluted":"yes"}}',
    ) as unknown;
    refusal(base({ seatEscalation: polluted }));
    refusal(base({ seatEscalation: { ...ESCALATION, constructor: { prototype: {} } } }));
    refusal(base({ seatEscalation: { ...ESCALATION, prototype: {} } }));
    const pollutedFinding = JSON.parse(
      '{"findingId":"f-1","severity":"blocker","summary":"s","filePath":null,"line":null,"__proto__":{"polluted":"yes"}}',
    ) as unknown;
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [pollutedFinding] } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [{ ...PARK_FINDING, constructor: 1 }] } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: [pollutedFinding] }, parkCount: 1 }));
    refusal(JSON.parse('{"__proto__":{"polluted":"yes"},"version":1}') as unknown);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('bounds the cost: one more finding than PARK_FINDINGS_MAX_COUNT, or a very wide object, is refused', () => {
    const overCap = Array.from({ length: PARK_FINDINGS_MAX_COUNT + 1 }, (_unused, index) => ({ ...PARK_FINDING, findingId: 'finding-' + String(index) }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: overCap } }));
    const wide: Record<string, unknown> = { ...ESCALATION };
    for (let index = 0; index < 100_000; index += 1) {
      wide['key' + String(index)] = index;
    }
    const started = Date.now();
    refusal(base({ seatEscalation: wide }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [wide] } }));
    expect(Date.now() - started).toBeLessThan(5000);
    accepted(base({ seatEscalation: ESCALATION }));
  });
});

/** A transparent Proxy that records which traps the engine looked up on its handler. */
function observedTarget<T extends object>(target: T): { readonly proxy: T; readonly traps: string[] } {
  const traps: string[] = [];
  const handler = new Proxy({}, {
    get(_handler, trap) {
      traps.push(String(trap));
      return undefined;
    },
  });
  return { proxy: new Proxy(target, handler), traps };
}
