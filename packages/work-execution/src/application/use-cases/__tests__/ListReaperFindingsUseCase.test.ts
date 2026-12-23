// ListReaperFindingsUseCase tests.
/**
 * The read-only reaper findings list validates its request first, bounds and
 * screens the store answer, and reports every refusal as a fixed typed result
 * without running caller code or echoing a value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ListReaperFindingsUseCase } from '../ListReaperFindingsUseCase.use-case.js';
import type {
  ListReaperFindingsResult,
  ListedReaperFinding,
} from '../../ports/in/ListReaperFindingsPort.in-port.js';
import type { IsProxy } from '@fleet/shared';

const FID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const FID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const FID_3 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const EMPTY_UNREADABLE = {
  outcome: 'listed',
  store: 'unreadable',
  findings: [],
  total: 0,
  truncated: false,
} as const;

function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'orphan-session',
    subject: 'attempt-1',
    action: 'report',
    firstSightingIso: '2026-12-01T00:00:00.000Z',
    lastSightingIso: '2026-12-02T00:00:00.000Z',
    sightings: 2,
    ...overrides,
  };
}

function stored(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    findingId: FID_1,
    revision: 3,
    state: 'open',
    finding: finding(),
    ...overrides,
  };
}

type OpenFindings = () => Promise<unknown> | unknown;

function makeUseCase(open: OpenFindings, isProxy: IsProxy = types.isProxy): ListReaperFindingsUseCase {
  return new ListReaperFindingsUseCase({
    findings: {
      listOpenFindings: async () => (await open()) as never,
    },
    isProxy,
  });
}

async function callBoth(
  useCase: ListReaperFindingsUseCase,
  input: unknown,
): Promise<readonly ListReaperFindingsResult[]> {
  const execute = await useCase.execute(input);
  const list = await useCase.listReaperFindings(input as never);
  return [execute, list];
}

function proxyWithTrapCounter(): { proxy: unknown; traps: { count: number } } {
  const traps = { count: 0 };
  const target = { limit: 1 };
  const proxy = new Proxy(target, {
    get: () => {
      traps.count += 1;
      return undefined;
    },
    has: () => {
      traps.count += 1;
      return false;
    },
    ownKeys: () => {
      traps.count += 1;
      return [];
    },
    getOwnPropertyDescriptor: () => {
      traps.count += 1;
      return undefined;
    },
    getPrototypeOf: () => {
      traps.count += 1;
      return Object.prototype;
    },
    set: () => {
      traps.count += 1;
      return false;
    },
  });
  return { proxy, traps };
}

describe('ListReaperFindingsUseCase', () => {
  it('throws Not implemented when unconfigured', async () => {
    const useCase = new ListReaperFindingsUseCase();
    await expect(useCase.execute({})).rejects.toThrow('Not implemented: ListReaperFindingsUseCase');
    await expect(useCase.listReaperFindings({})).rejects.toThrow(
      'Not implemented: ListReaperFindingsUseCase',
    );
  });

  it('lists open findings in store order with the exact fields, total and truncated', async () => {
    const first = stored({
      findingId: FID_1,
      revision: 1,
      finding: finding({
        kind: 'orphan-session',
        subject: 'attempt-1',
        action: 'report',
        sightings: 2,
        firstSightingIso: '2026-12-01T00:00:00.000Z',
        lastSightingIso: '2026-12-02T00:00:00.000Z',
        holderId: 'must-not-be-listed',
      }),
      secret: 'must-not-be-listed',
    });
    const second = stored({
      findingId: FID_2,
      revision: 4,
      finding: finding({
        kind: 'dead-attempt',
        subject: 'attempt-2',
        action: 'repair',
        sightings: 7,
        firstSightingIso: undefined,
        lastSightingIso: null,
      }),
    });
    const third = stored({
      findingId: FID_3,
      revision: 0,
      finding: finding({
        kind: 'disk-pressure',
        subject: 'host-1',
        action: 'wait',
        sightings: 0,
        firstSightingIso: '2026-10-01T00:00:00Z',
        lastSightingIso: '2026-10-02T00:00:00Z',
      }),
    });
    const expectedSecond: ListedReaperFinding = {
      findingId: FID_2,
      kind: 'dead-attempt',
      subject: 'attempt-2',
      action: 'repair',
      state: 'open',
      sightings: 7,
      firstSightingIso: null,
      lastSightingIso: null,
      revision: 4,
    };
    const expectedFirst: ListedReaperFinding = {
      findingId: FID_1,
      kind: 'orphan-session',
      subject: 'attempt-1',
      action: 'report',
      state: 'open',
      sightings: 2,
      firstSightingIso: '2026-12-01T00:00:00.000Z',
      lastSightingIso: '2026-12-02T00:00:00.000Z',
      revision: 1,
    };
    const expectedThird: ListedReaperFinding = {
      findingId: FID_3,
      kind: 'disk-pressure',
      subject: 'host-1',
      action: 'wait',
      state: 'open',
      sightings: 0,
      firstSightingIso: '2026-10-01T00:00:00Z',
      lastSightingIso: '2026-10-02T00:00:00Z',
      revision: 0,
    };
    const useCase = makeUseCase(() => [second, first, third]);

    const limited = await useCase.listReaperFindings({ limit: 2 });
    expect(limited).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [expectedSecond, expectedFirst],
      total: 3,
      truncated: true,
    });

    const all = await useCase.listReaperFindings({ limit: 3 });
    expect(all).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [expectedSecond, expectedFirst, expectedThird],
      total: 3,
      truncated: false,
    });

    const executed = await useCase.execute({ limit: '2' });
    expect(executed).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [expectedSecond, expectedFirst],
      total: 3,
      truncated: true,
    });

    const defaulted = await useCase.listReaperFindings({});
    expect(defaulted).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [expectedSecond, expectedFirst, expectedThird],
      total: 3,
      truncated: false,
    });

    const empty = await makeUseCase(() => []).listReaperFindings({});
    expect(empty).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [],
      total: 0,
      truncated: false,
    });

    const many = Array.from({ length: 101 }, (_, index) =>
      stored({ findingId: FID_1, finding: finding({ subject: `attempt-${index}` }) }),
    );
    const defaultedFull = await makeUseCase(() => many).listReaperFindings({});
    expect(defaultedFull.outcome).toBe('listed');
    if (defaultedFull.outcome === 'listed' && defaultedFull.store === 'readable') {
      expect(defaultedFull.total).toBe(101);
      expect(defaultedFull.findings).toHaveLength(100);
      expect(defaultedFull.truncated).toBe(true);
    } else {
      expect.unreachable('expected a readable list');
    }
  });

  it('reports an unreadable store', async () => {
    const thrownMessage = 'invented store failure /private/path';
    const throwing = makeUseCase(() => {
      throw new Error(thrownMessage);
    });
    for (const result of await callBoth(throwing, {})) {
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });
      expect(JSON.stringify(result)).not.toContain(thrownMessage);
      expect(JSON.stringify(result)).not.toContain('/private/path');
    }

    const syncThrowing = new ListReaperFindingsUseCase({
      findings: {
        listOpenFindings: () => {
          throw new Error(thrownMessage);
        },
      },
      isProxy: types.isProxy,
    });
    for (const result of await callBoth(syncThrowing, {})) {
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });
      expect(JSON.stringify(result)).not.toContain(thrownMessage);
      expect(JSON.stringify(result)).not.toContain('/private/path');
    }

    const hostileAnswers: unknown[] = [
      null,
      'not-an-array',
      { 0: stored(), length: 1 },
      [stored({ findingId: 'not-a-ulid' })],
      [stored({ state: 'closed' })],
      [stored({ finding: finding({ kind: 'unknown-kind' }) })],
      [stored({ finding: finding({ action: 'unknown-action' }) })],
      [stored({ finding: finding({ subject: 'bad@subject' }) })],
      [stored({ revision: -1 })],
      [stored({ revision: Number.MAX_SAFE_INTEGER + 1 })],
      [stored({ finding: finding({ sightings: 1.5 }) })],
      [stored({ finding: finding({ sightings: -1 }) })],
      [stored({ finding: finding({ sightings: Number.MAX_SAFE_INTEGER + 1 }) })],
      [stored({ finding: finding({ firstSightingIso: 'not-a-time' }) })],
    ];
    for (const answer of hostileAnswers) {
      const result = await makeUseCase(() => answer).listReaperFindings({});
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    }
  });

  it('names an unknown store version', async () => {
    const inventedMessage = 'invented unknown-version detail';
    const unknownVersion = Object.assign(new Error(inventedMessage), { reason: 'unknown-version' });
    const listed = await makeUseCase(() => {
      throw unknownVersion;
    }).listReaperFindings({});
    expect(listed).toEqual({ ...EMPTY_UNREADABLE, reason: 'unknown-version' });
    expect(JSON.stringify(listed)).not.toContain(inventedMessage);
    expect(JSON.stringify(listed)).not.toContain('unknown-version detail');

    const otherMessage = 'invented other throw detail';
    const other = await makeUseCase(() => {
      throw new Error(otherMessage);
    }).listReaperFindings({});
    expect(other).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });
    expect(JSON.stringify(other)).not.toContain(otherMessage);

    const otherReason = await makeUseCase(() => {
      throw Object.assign(new Error(otherMessage), { reason: 'other-reason' });
    }).listReaperFindings({});
    expect(otherReason).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });

    const inheritedReason = Object.create({ reason: 'unknown-version' }) as object;
    const inheritedResult = await makeUseCase(() => {
      throw inheritedReason;
    }).listReaperFindings({});
    expect(inheritedResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });

    let accessorRan = false;
    const accessorError = new Error('invented accessor detail');
    Object.defineProperty(accessorError, 'reason', {
      enumerable: true,
      get: () => {
        accessorRan = true;
        return 'unknown-version';
      },
    });
    const accessorResult = await makeUseCase(() => {
      throw accessorError;
    }).listReaperFindings({});
    expect(accessorResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });
    expect(accessorRan).toBe(false);

    let proxyTrapsRan = 0;
    const proxyError = new Proxy(
      { reason: 'unknown-version' },
      {
        get: () => {
          proxyTrapsRan += 1;
          return 'unknown-version';
        },
        getOwnPropertyDescriptor: () => {
          proxyTrapsRan += 1;
          return { value: 'unknown-version', enumerable: true, configurable: true, writable: true };
        },
      },
    );
    const proxyResult = await makeUseCase(() => {
      throw proxyError;
    }).listReaperFindings({});
    expect(proxyResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'unreadable' });
    expect(proxyTrapsRan).toBe(0);
  });

  it('refuses a finding of an unknown schema version', async () => {
    const unknownVersion = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ schemaVersion: 2 }) }),
    ]).listReaperFindings({});
    expect(unknownVersion).toEqual({ ...EMPTY_UNREADABLE, reason: 'unknown-version' });

    const beyondLimit = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ subject: 'attempt-1' }) }),
      stored({ findingId: FID_2, finding: finding({ schemaVersion: 2 }) }),
    ]).listReaperFindings({ limit: 1 });
    expect(beyondLimit).toEqual({ ...EMPTY_UNREADABLE, reason: 'unknown-version' });

    const missingVersion = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ schemaVersion: undefined }) }),
    ]).listReaperFindings({});
    expect(missingVersion).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });

    const unreadableVersion = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ schemaVersion: 'one' }) }),
    ]).listReaperFindings({});
    expect(unreadableVersion).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
  });

  it('never passes a path or secret through', async () => {
    const subjects = [
      'a/b',
      'a\\b',
      '~home',
      '.',
      '..',
      'glpat-abcdef123456',
      'xoxb-short',
    ];
    for (const subject of subjects) {
      const result = await makeUseCase(() => [
        stored({ findingId: FID_1, finding: finding({ subject }) }),
      ]).listReaperFindings({});
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'unsafe-subject' });
      expect(JSON.stringify(result)).not.toContain(subject);
    }

    const beyondLimit = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ subject: 'attempt-1' }) }),
      stored({ findingId: FID_2, finding: finding({ subject: 'a/b' }) }),
    ]).listReaperFindings({ limit: 1 });
    expect(beyondLimit).toEqual({ ...EMPTY_UNREADABLE, reason: 'unsafe-subject' });
    expect(JSON.stringify(beyondLimit)).not.toContain('a/b');

    const unsafeBeforeMalformed = await makeUseCase(() => [
      stored({ findingId: FID_1, finding: finding({ subject: 'bad@subject' }) }),
      stored({ findingId: FID_2, finding: finding({ subject: 'a/b' }) }),
    ]).listReaperFindings({});
    expect(unsafeBeforeMalformed).toEqual({ ...EMPTY_UNREADABLE, reason: 'unsafe-subject' });
  });

  it('lists a subject that has a dot or a colon but is not path-like', async () => {
    const subjects = ['.env', '...', 'C:foo', 'attempt-1.old'];
    const result = await makeUseCase(() =>
      subjects.map((subject) => stored({ findingId: FID_1, finding: finding({ subject }) })),
    ).listReaperFindings({});
    expect(result).toMatchObject({
      store: 'readable',
      total: subjects.length,
      findings: subjects.map((subject) => ({ subject })),
    });
  });

  it('refuses an oversized store', async () => {
    const records = Array.from({ length: 1001 }, (_, index) =>
      stored({ findingId: FID_1, finding: finding({ subject: `attempt-${index}` }) }),
    );
    const result = await makeUseCase(() => records).listReaperFindings({});
    expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'oversized' });
  });

  it('lists a store of exactly the record cap and refuses one more without reading an element', async () => {
    const records: unknown[] = Array.from({ length: 1000 }, (_, index) =>
      stored({ findingId: FID_1, finding: finding({ subject: `attempt-${index}` }) }),
    );
    const atCap = await makeUseCase(() => records).listReaperFindings({ limit: 1 });
    expect(atCap).toMatchObject({ store: 'readable', total: 1000, truncated: true });

    let getterRan = false;
    Object.defineProperty(records, 1000, {
      enumerable: true,
      get: () => {
        getterRan = true;
        return stored();
      },
    });
    const overCap = await makeUseCase(() => records).listReaperFindings({ limit: 1 });
    expect(overCap).toEqual({ ...EMPTY_UNREADABLE, reason: 'oversized' });
    expect(getterRan).toBe(false);
  });

  it('refuses a hostile request without running caller code', async () => {
    const cases: unknown[] = [
      null,
      undefined,
      42,
      'text',
      true,
      [],
      [1, 2],
      new Array(1),
      new Array(2 ** 32 - 1),
      { limit: 1, extra: true },
      Object.defineProperty({}, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      }),
      Object.defineProperty({}, 'constructor', {
        value: { polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      }),
      Object.defineProperty({}, 'prototype', {
        value: { polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      }),
    ];
    const useCase = makeUseCase(() => []);
    for (const input of cases) {
      for (const result of await callBoth(useCase, input)) {
        expect(result).toEqual({ outcome: 'rejected', reason: 'invalid-request' });
      }
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    let getterRan = false;
    const getterRequest = {
      get limit() {
        getterRan = true;
        return 10;
      },
    };
    for (const result of await callBoth(useCase, getterRequest)) {
      expect(result).toEqual({ outcome: 'rejected', reason: 'invalid-request' });
    }
    expect(getterRan).toBe(false);

    const { proxy, traps } = proxyWithTrapCounter();
    for (const result of await callBoth(useCase, proxy)) {
      expect(result).toEqual({ outcome: 'rejected', reason: 'invalid-request' });
    }
    expect(traps.count).toBe(0);

    const throwingDetector = makeUseCase(() => [], () => {
      throw new Error('detector failed');
    });
    for (const result of await callBoth(throwingDetector, { limit: 1 })) {
      expect(result).toEqual({ outcome: 'rejected', reason: 'invalid-request' });
    }
  });

  it('refuses a hostile store answer without running its code', async () => {
    const proxyAnswer = proxyWithTrapCounter();
    const answerUseCase = new ListReaperFindingsUseCase({
      findings: { listOpenFindings: () => proxyAnswer.proxy as never },
      isProxy: types.isProxy,
    });
    const answerResult = await answerUseCase.listReaperFindings({});
    expect(answerResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    expect(proxyAnswer.traps.count).toBe(0);

    const proxyRecord = proxyWithTrapCounter();
    const recordResult = await makeUseCase(() => [proxyRecord.proxy]).listReaperFindings({});
    expect(recordResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    expect(proxyRecord.traps.count).toBe(0);

    const proxyFinding = proxyWithTrapCounter();
    const findingResult = await makeUseCase(() => [stored({ finding: proxyFinding.proxy })]).listReaperFindings({});
    expect(findingResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    expect(proxyFinding.traps.count).toBe(0);

    for (const target of ['answer', 'record', 'finding'] as const) {
      const record = stored();
      const findingObject = record['finding'];
      const answer = [record];
      const guarded = target === 'answer' ? answer : target === 'record' ? record : findingObject;
      const detector = (value: unknown): boolean => {
        if (value === guarded) {
          throw new Error('detector failed on the store');
        }
        return types.isProxy(value);
      };
      const result = await makeUseCase(() => answer, detector).listReaperFindings({});
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    }

    const arrayLike = { 0: stored(), length: 1 };
    expect(await makeUseCase(() => arrayLike).listReaperFindings({})).toEqual({
      ...EMPTY_UNREADABLE,
      reason: 'malformed',
    });

    const sparse: unknown[] = [stored()];
    sparse.length = 2;
    expect(await makeUseCase(() => sparse).listReaperFindings({})).toEqual({
      ...EMPTY_UNREADABLE,
      reason: 'malformed',
    });

    let accessorRan = false;
    const accessorRecord = stored();
    Object.defineProperty(accessorRecord, 'findingId', {
      enumerable: true,
      configurable: true,
      get: () => {
        accessorRan = true;
        return FID_1;
      },
    });
    const accessorResult = await makeUseCase(() => [accessorRecord]).listReaperFindings({});
    expect(accessorResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    expect(accessorRan).toBe(false);

    let findingAccessorRan = false;
    const findingWithAccessor = finding();
    Object.defineProperty(findingWithAccessor, 'subject', {
      enumerable: true,
      configurable: true,
      get: () => {
        findingAccessorRan = true;
        return 'attempt-1';
      },
    });
    const findingAccessorResult = await makeUseCase(() => [
      stored({ finding: findingWithAccessor }),
    ]).listReaperFindings({});
    expect(findingAccessorResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    expect(findingAccessorRan).toBe(false);
  });

  it('never runs a then accessor on the store answer', async () => {
    let promiseGetterRan = false;
    const promised = Promise.resolve([
      stored({ findingId: FID_1, finding: finding({ subject: 'attempt-1' }) }),
    ]);
    Object.defineProperty(promised, 'then', {
      configurable: true,
      get: () => {
        promiseGetterRan = true;
        return undefined;
      },
    });
    const promisedUseCase = new ListReaperFindingsUseCase({
      findings: { listOpenFindings: () => promised as never },
      isProxy: types.isProxy,
    });
    const promisedResult = await promisedUseCase.listReaperFindings({});
    expect(promiseGetterRan).toBe(false);
    expect(promisedResult).toEqual({
      outcome: 'listed',
      store: 'readable',
      findings: [
        {
          findingId: FID_1,
          kind: 'orphan-session',
          subject: 'attempt-1',
          action: 'report',
          state: 'open',
          sightings: 2,
          firstSightingIso: '2026-12-01T00:00:00.000Z',
          lastSightingIso: '2026-12-02T00:00:00.000Z',
          revision: 3,
        },
      ],
      total: 1,
      truncated: false,
    });

    let answerGetterRan = false;
    const answered = [stored({ findingId: FID_1, finding: finding({ subject: 'attempt-1' }) })];
    Object.defineProperty(answered, 'then', {
      configurable: true,
      get: () => {
        answerGetterRan = true;
        return undefined;
      },
    });
    const answeredUseCase = new ListReaperFindingsUseCase({
      findings: { listOpenFindings: () => answered as never },
      isProxy: types.isProxy,
    });
    const answeredResult = await answeredUseCase.listReaperFindings({});
    expect(answerGetterRan).toBe(false);
    expect(answeredResult).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
  });

  it('never runs a constructor or species accessor of the store promise', async () => {
    let ran = 0;
    const accessor = {
      configurable: true,
      get: (): PromiseConstructor => {
        ran += 1;
        return Promise;
      },
    };

    const ownConstructor = Promise.resolve([stored()]);
    Object.defineProperty(ownConstructor, 'constructor', accessor);

    const otherPrototype = Promise.resolve([stored()]);
    Object.setPrototypeOf(otherPrototype, Object.create(Promise.prototype, { constructor: accessor }));

    class SpeciesPromise extends Promise<unknown> {}
    const subclass = new SpeciesPromise((resolve) => {
      resolve([stored()]);
    });
    Object.defineProperty(SpeciesPromise, Symbol.species, accessor);

    for (const promised of [ownConstructor, otherPrototype, subclass]) {
      const useCase = new ListReaperFindingsUseCase({
        findings: { listOpenFindings: () => promised as never },
        isProxy: types.isProxy,
      });
      const result = await useCase.listReaperFindings({});
      expect(ran).toBe(0);
      expect(result).toEqual({ ...EMPTY_UNREADABLE, reason: 'malformed' });
    }
  });

  it('handles the rejection of a store promise it refuses', async () => {
    let ran = 0;
    const accessor = {
      configurable: true,
      get: (): PromiseConstructor => {
        ran += 1;
        return Promise;
      },
    };
    class SubclassPromise extends Promise<unknown> {}
    const failed = (): Promise<unknown> => Promise.reject(new Error('store failed'));
    const refused: readonly (() => Promise<unknown>)[] = [
      () => new SubclassPromise((_resolve, reject) => reject(new Error('store failed'))),
      () => Object.defineProperty(failed(), 'constructor', accessor),
      () => Object.setPrototypeOf(failed(), Object.create(Promise.prototype, { constructor: accessor })),
    ];

    for (const listOpenFindings of refused) {
      const useCase = new ListReaperFindingsUseCase({
        findings: { listOpenFindings: listOpenFindings as never },
        isProxy: types.isProxy,
      });
      expect(await useCase.listReaperFindings({})).toEqual({
        ...EMPTY_UNREADABLE,
        reason: 'malformed',
      });
    }
    // An unhandled rejection is reported after the microtasks and fails the run.
    await new Promise((resolve) => setImmediate(resolve));
    expect(ran).toBe(0);
  });

  it('handles a rejecting store promise when the detector throws', async () => {
    const useCase = new ListReaperFindingsUseCase({
      findings: { listOpenFindings: () => Promise.reject(new Error('store failed')) },
      isProxy: (value: unknown): boolean => {
        if (value instanceof Promise) {
          throw new Error('detector failed');
        }
        return types.isProxy(value);
      },
    });
    expect(await useCase.listReaperFindings({})).toEqual({
      ...EMPTY_UNREADABLE,
      reason: 'malformed',
    });
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('answers unreadable for an object that only has the promise prototype', async () => {
    const useCase = new ListReaperFindingsUseCase({
      findings: { listOpenFindings: () => Object.create(Promise.prototype) as never },
      isProxy: types.isProxy,
    });
    expect(await useCase.listReaperFindings({})).toEqual({
      ...EMPTY_UNREADABLE,
      reason: 'unreadable',
    });
  });

  it('refuses a sighting time that is not a zoned ISO instant', async () => {
    for (const time of ['/var/data/notes 2020', 'December 1, 2026', '2026-02-30T00:00:00.000Z']) {
      for (const field of ['firstSightingIso', 'lastSightingIso']) {
        const answer = [stored({ finding: finding({ [field]: time }) })];
        expect(await makeUseCase(() => answer).listReaperFindings({})).toEqual({
          ...EMPTY_UNREADABLE,
          reason: 'malformed',
        });
      }
    }
  });

  it('rejects a bad limit', async () => {
    const useCase = makeUseCase(() => []);
    for (const limit of [0, -1, 201, 1.5, '0', '201', 'abc', '', ' 2', '2.0', '+2', null, true, {}, []]) {
      for (const result of await callBoth(useCase, { limit })) {
        expect(result).toEqual({ outcome: 'rejected', reason: 'invalid-limit' });
      }
    }
    for (const result of await callBoth(useCase, { limit: NaN })) {
      expect(result.outcome).toBe('rejected');
    }
    for (const limit of [1, 200, '1', '200']) {
      for (const result of await callBoth(useCase, { limit })) {
        expect(result).toEqual({
          outcome: 'listed',
          store: 'readable',
          findings: [],
          total: 0,
          truncated: false,
        });
      }
    }
  });
});
