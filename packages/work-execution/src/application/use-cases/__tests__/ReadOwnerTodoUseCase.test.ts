/**
 * Tests for ReadOwnerTodoUseCase (lane TD2): every Refusals row of the brief
 * is pinned by a named test whose body builds the hostile input for real and
 * asserts the typed result — and, for hostile requests, that the port was
 * never called and no getter ever ran. The symbols are imported by relative
 * path (self-importing the package would need a built dist), and the tests
 * inject `types.isProxy` from node:util as the brief requires.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { ReadOwnerTodoResult } from '../../ports/in/ReadOwnerTodoPort.in-port.js';
import type {
  OwnerItemsReadPort,
} from '../../ports/out/OwnerItemsReadPort.out-port.js';
import {
  ReadOwnerTodoUseCase,
  type ReadOwnerTodoDependencies,
} from '../ReadOwnerTodoUseCase.use-case.js';

const NOW = '2026-11-28T12:00:00.000Z';
const READ_AT = '2026-11-28T11:59:00.000Z';
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const ASKED_AT = '2026-11-02T00:00:00.000Z';

const INVALID_REQUEST: ReadOwnerTodoResult = { outcome: 'refused', reason: 'invalid-request' };

function itemFact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemId: 'oi-1',
    projectId: 'proj',
    kind: 'other',
    subject: 'check the thing',
    refs: [],
    blocks: [],
    createdAtIso: CREATED_AT,
    state: 'open',
    ...overrides,
  };
}

function questionFact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    questionId: 'q-1',
    title: 'Which base?',
    state: 'open',
    askedAtIso: ASKED_AT,
    blocks: [],
    answer: null,
    ...overrides,
  };
}

function itemsOutcome(items: unknown = [itemFact()]): Record<string, unknown> {
  return { outcome: 'read', readAtIso: READ_AT, items };
}

function questionsOutcome(questions: unknown = [questionFact()]): Record<string, unknown> {
  return { outcome: 'read', readAtIso: READ_AT, questions };
}

function notReadOutcome(reason: string = 'not-configured'): Record<string, unknown> {
  return { outcome: 'not-read', reason };
}

interface Harness {
  readonly useCase: ReadOwnerTodoUseCase;
  readonly calls: { readonly items: number; readonly questions: number };
}

function harness(
  read: { items: () => unknown; questions: () => unknown },
  overrides: Partial<ReadOwnerTodoDependencies> = {},
): Harness {
  const calls = { items: 0, questions: 0 };
  const port = {
    readOwnerItems: (): Promise<unknown> => {
      calls.items += 1;
      return Promise.resolve(read.items());
    },
    readQuestions: (): Promise<unknown> => {
      calls.questions += 1;
      return Promise.resolve(read.questions());
    },
  };
  const useCase = new ReadOwnerTodoUseCase({
    ownerItemsRead: port as unknown as OwnerItemsReadPort,
    nowIso: () => NOW,
    isProxy: types.isProxy,
    ...overrides,
  });
  return { useCase, calls };
}

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function withCountingGetter(target: Record<string, unknown>, key: string, counter: { runs: number }): Record<string, unknown> {
  return Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      counter.runs += 1;
      return 'getter ran';
    },
  });
}

/** Asserts the port was never called for the refused requests above. */
async function expectPortNeverCalled(calls: Harness['calls']): Promise<void> {
  expect(calls.items).toBe(0);
  expect(calls.questions).toBe(0);
}

describe('ReadOwnerTodoUseCase happy paths', () => {
  it('reads items and questions, reports lane sources as not read, and derives the list', async () => {
    const { useCase } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const result = await useCase.readOwnerTodo();
    expect(result.outcome).toBe('read');
    if (result.outcome !== 'read') {
      throw new Error('unreachable: the happy path must read');
    }
    const todo = result.todo;
    expect(todo.schemaVersion).toBe(1);
    expect(todo.readAtIso).toBe(NOW);
    expect(todo.complete).toBe(true);
    expect(todo.parksWithoutItem).toBeNull();
    expect(todo.counts).toEqual({ total: 2, gating: 1, yours: 1, clearsItself: 1 });
    expect(todo.entries).toEqual([
      {
        origin: 'question',
        id: 'q-1',
        projectId: null,
        kind: 'decision',
        subject: 'Which base?',
        sinceIso: ASKED_AT,
        ageDays: 26,
        gating: true,
        gatesLanes: [],
        namesLanes: [],
        questionIds: [],
        closedBy: 'answer',
        commands: [],
      },
      {
        origin: 'owner-item',
        id: 'oi-1',
        projectId: 'proj',
        kind: 'other',
        subject: 'check the thing',
        sinceIso: CREATED_AT,
        ageDays: 27,
        gating: false,
        gatesLanes: [],
        namesLanes: [],
        questionIds: [],
        closedBy: 'owner',
        commands: ['fleet-v2 owner-items resolve oi-1 --done', 'fleet-v2 owner-items withdraw oi-1'],
      },
    ]);
    expect(todo.sources).toEqual([
      { source: 'owner-items', repository: null, readAtIso: READ_AT, status: 'read' },
      { source: 'questions', repository: null, readAtIso: READ_AT, status: 'read' },
      { source: 'plans', repository: null, readAtIso: null, status: 'not-read' },
      { source: 'work-orders', repository: null, readAtIso: null, status: 'not-read' },
      { source: 'runs', repository: null, readAtIso: null, status: 'not-read' },
    ]);
  });

  it('honours a canonical nowIso request over the clock', async () => {
    const { useCase } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const result = await useCase.readOwnerTodo({ nowIso: '2026-12-01T00:00:00.000Z' });
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a canonical nowIso must be accepted');
    }
    expect(result.todo.readAtIso).toBe('2026-12-01T00:00:00.000Z');
    expect(result.todo.entries.map((entry) => entry.ageDays)).toEqual([29, 30]);
  });

  it('accepts an explicit undefined nowIso and an omitted request alike', async () => {
    const { useCase } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const explicit = await useCase.readOwnerTodo({ nowIso: undefined });
    const omitted = await useCase.readOwnerTodo();
    expect(explicit.outcome).toBe('read');
    expect(omitted.outcome).toBe('read');
  });
});

describe('ReadOwnerTodoUseCase refusals', () => {
  it('throws when unconfigured', async () => {
    const useCase = new ReadOwnerTodoUseCase();
    await expect(useCase.readOwnerTodo()).rejects.toThrow('Not implemented: ReadOwnerTodoUseCase');
    await expect(useCase.execute({})).rejects.toThrow('Not implemented: ReadOwnerTodoUseCase');
  });

  it('refuses null, array, non-plain object, extra key, or non-canonical nowIso on request', async () => {
    const { useCase, calls } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const requests: unknown[] = [
      null,
      ['nowIso'],
      new Date(),
      42,
      { nowIso: NOW, extra: 1 },
      { nowIso: '2026-11-28T12:00:00Z' },
      { nowIso: 'not-a-time' },
      { nowIso: 42 },
    ];
    for (const request of requests) {
      expect(await useCase.readOwnerTodo(request as never)).toEqual(INVALID_REQUEST);
    }
    await expectPortNeverCalled(calls);
  });

  it('refuses Proxy and revoked Proxy on request', async () => {
    const { useCase, calls } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    expect(await useCase.readOwnerTodo(new Proxy({ nowIso: NOW }, {}) as never)).toEqual(INVALID_REQUEST);
    expect(await useCase.readOwnerTodo(revokedProxy({ nowIso: NOW }) as never)).toEqual(INVALID_REQUEST);
    await expectPortNeverCalled(calls);
  });

  it('refuses own getter, inherited getter, Symbol.iterator override, and __proto__ on request', async () => {
    const { useCase, calls } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const getterRuns = { runs: 0 };
    const ownGetter = withCountingGetter({}, 'nowIso', getterRuns);
    const inheritedGetter = Object.create(
      Object.defineProperty(Object.create(Object.prototype), 'nowIso', {
        enumerable: true,
        configurable: true,
        get() {
          getterRuns.runs += 1;
          return NOW;
        },
      }),
    );
    const iteratorOverride: Record<string, unknown> = { nowIso: NOW };
    Object.defineProperty(iteratorOverride, Symbol.iterator, {
      value: (): IteratorResult<number> => ({ done: true, value: 0 }),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoKey: Record<string, unknown> = {};
    Object.defineProperty(protoKey, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
    for (const request of [ownGetter, inheritedGetter, iteratorOverride, protoKey]) {
      expect(await useCase.readOwnerTodo(request as never)).toEqual(INVALID_REQUEST);
    }
    expect(getterRuns.runs).toBe(0);
    await expectPortNeverCalled(calls);
  });

  it('refuses constructor or prototype own keys on request', async () => {
    const { useCase, calls } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome() });
    const withConstructor: Record<string, unknown> = { nowIso: NOW, constructor: 'polluted' };
    const withPrototype: Record<string, unknown> = { nowIso: NOW, prototype: 'polluted' };
    expect(await useCase.readOwnerTodo(withConstructor as never)).toEqual(INVALID_REQUEST);
    expect(await useCase.readOwnerTodo(withPrototype as never)).toEqual(INVALID_REQUEST);
    await expectPortNeverCalled(calls);
  });

  it('marks missing port method as unavailable and sets complete to false', async () => {
    const itemsOnly = harness(
      { items: () => itemsOutcome(), questions: () => questionsOutcome() },
      { ownerItemsRead: { readOwnerItems: () => Promise.resolve(itemsOutcome()) } as unknown as OwnerItemsReadPort },
    );
    const itemsResult = await itemsOnly.useCase.readOwnerTodo();
    if (itemsResult.outcome !== 'read') {
      throw new Error('unreachable: a port with one method must still answer');
    }
    expect(itemsResult.todo.complete).toBe(false);
    expect(itemsResult.todo.sources[1]).toEqual({
      source: 'questions',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'unavailable',
    });

    const questionsOnly = harness(
      { items: () => itemsOutcome(), questions: () => questionsOutcome() },
      { ownerItemsRead: { readQuestions: () => Promise.resolve(questionsOutcome()) } as unknown as OwnerItemsReadPort },
    );
    const questionsResult = await questionsOnly.useCase.readOwnerTodo();
    if (questionsResult.outcome !== 'read') {
      throw new Error('unreachable: a port with one method must still answer');
    }
    expect(questionsResult.todo.complete).toBe(false);
    expect(questionsResult.todo.sources[0]).toEqual({
      source: 'owner-items',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'unavailable',
    });
  });

  it('returns complete false when readOwnerItems or readQuestions rejects or throws', async () => {
    const boom = new Error('port exploded');
    for (const items of [
      (): unknown => Promise.reject(boom),
      (): unknown => {
        throw boom;
      },
    ]) {
      const { useCase } = harness({ items, questions: () => questionsOutcome() });
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: one failed source must still answer read');
      }
      expect(result.todo.complete).toBe(false);
      expect(result.todo.sources[0]).toEqual({
        source: 'owner-items',
        repository: null,
        readAtIso: null,
        status: 'not-read',
        reason: 'unavailable',
      });
    }
    for (const questions of [
      (): unknown => Promise.reject(boom),
      (): unknown => {
        throw boom;
      },
    ]) {
      const { useCase } = harness({ items: () => itemsOutcome(), questions });
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: one failed source must still answer read');
      }
      expect(result.todo.complete).toBe(false);
      expect(result.todo.sources[1]?.status).toBe('not-read');
    }
  });

  it('treats Proxy and revoked Proxy port outcomes as unavailable', async () => {
    const { useCase } = harness({
      items: () => new Proxy(itemsOutcome(), {}),
      questions: () => revokedProxy(questionsOutcome()),
    });
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: hostile outcomes must still answer read');
    }
    expect(result.todo.complete).toBe(false);
    expect(result.todo.entries).toEqual([]);
    for (const reading of result.todo.sources.slice(0, 2)) {
      expect(reading.status).toBe('not-read');
      expect(reading.reason).toBe('unavailable');
    }
  });

  it('treats getter, Symbol.iterator override, and reserved own keys on port outcomes as unavailable', async () => {
    const getterRuns = { runs: 0 };
    const nestedGetterRuns = { runs: 0 };
    const getterOutcome = withCountingGetter(itemsOutcome(), 'readAtIso', getterRuns);
    const iteratorOutcome = (() => {
      const outcome = itemsOutcome();
      Object.defineProperty(outcome, Symbol.iterator, {
        value: (): IteratorResult<number> => ({ done: true, value: 0 }),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return outcome;
    })();
    const protoOutcome = (() => {
      const outcome = itemsOutcome();
      Object.defineProperty(outcome, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
      return outcome;
    })();
    const reservedOutcome = { ...itemsOutcome(), constructor: 'polluted' };
    const itemWithGetter = withCountingGetter(itemFact(), 'itemId', nestedGetterRuns);
    const outcomes = [getterOutcome, iteratorOutcome, protoOutcome, reservedOutcome, itemsOutcome([itemWithGetter])];
    for (const outcome of outcomes) {
      const { useCase } = harness({ items: () => outcome, questions: () => questionsOutcome() });
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: hostile outcomes must still answer read');
      }
      expect(result.todo.complete).toBe(false);
      expect(result.todo.sources[0]).toEqual({
        source: 'owner-items',
        repository: null,
        readAtIso: null,
        status: 'not-read',
        reason: 'unavailable',
      });
    }
    expect(getterRuns.runs).toBe(0);
    expect(nestedGetterRuns.runs).toBe(0);
  });

  it('treats non-plain, extra-key, or malformed nested port outcomes as unavailable', async () => {
    const holedRefs: unknown[] = [{ kind: 'question', id: 'q-1' }, { kind: 'question', id: 'q-2' }];
    delete holedRefs[0];
    const outcomes: unknown[] = [
      [itemsOutcome()], // a non-plain outcome
      { ...itemsOutcome(), extra: 1 }, // an extra key
      { outcome: 'read', readAtIso: 'nope', items: [] }, // a non-canonical readAtIso
      { outcome: 'read', readAtIso: READ_AT, items: 'nope' }, // a non-array items
      { outcome: 'read', readAtIso: READ_AT, items: [itemFact({ kind: 'nonsense' })] }, // a malformed item
      { outcome: 'read', readAtIso: READ_AT, items: [{ ...itemFact(), surprise: 1 }] }, // an extra item key
      { outcome: 'read', readAtIso: READ_AT, items: [itemFact({ refs: holedRefs })] }, // a sparse refs array
      { outcome: 'read', readAtIso: READ_AT, items: [itemFact({ blocks: [{ kind: 'lane' }] })] }, // a malformed block
      { outcome: 'read', readAtIso: READ_AT, items: [itemFact({ refs: [{ kind: 'pr', repository: 'o/r', number: -1 }] })] }, // a malformed ref
      { outcome: 'nonsense' }, // an unknown outcome
    ];
    for (const outcome of outcomes) {
      const { useCase } = harness({ items: () => outcome, questions: () => questionsOutcome() });
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: hostile outcomes must still answer read');
      }
      expect(result.todo.complete).toBe(false);
      expect(result.todo.sources[0].status).toBe('not-read');
      expect(result.todo.sources[0].reason).toBe('unavailable');
    }
  });

  it('unread question store yields complete false and preserves not-read source', async () => {
    const { useCase } = harness({ items: () => itemsOutcome(), questions: () => notReadOutcome('not-configured') });
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: one unread source must still answer read');
    }
    expect(result.todo.complete).toBe(false);
    expect(result.todo.entries).toHaveLength(1);
    expect(result.todo.entries[0]?.origin).toBe('owner-item');
    expect(result.todo.sources[1]).toEqual({
      source: 'questions',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'not-configured',
    });
  });

  it('reads a secret-shaped, over-long, control-bearing or blank subject or title as unavailable and never echoes it', async () => {
    // The credential-shaped fake is assembled at runtime so this file carries no literal secret.
    const secret = ['gh', 'p_', 'x'.repeat(36)].join('');
    const badSubjects = [secret, 'a'.repeat(5000), 'check\u0007 it', '   '];
    const badTitles = [secret, 'b'.repeat(201), 'which\u2028base?'];
    for (const subject of badSubjects) {
      const { useCase } = harness({
        items: () => itemsOutcome([itemFact({ subject })]),
        questions: () => questionsOutcome(),
      });
      const result = await useCase.readOwnerTodo();
      expect(result.outcome).toBe('read');
      const todo = (result as unknown as { todo: { sources: { source: string; status: string; reason?: string }[]; complete: boolean } }).todo;
      expect(todo.complete).toBe(false);
      expect(todo.sources.find((s) => s.source === 'owner-items')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    for (const title of badTitles) {
      const { useCase } = harness({
        items: () => itemsOutcome(),
        questions: () => questionsOutcome([questionFact({ title })]),
      });
      const result = await useCase.readOwnerTodo();
      const todo = (result as unknown as { todo: { sources: { source: string; status: string; reason?: string }[]; complete: boolean } }).todo;
      expect(todo.complete).toBe(false);
      expect(todo.sources.find((s) => s.source === 'questions')).toMatchObject({ status: 'not-read', reason: 'unavailable' });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it('reads an enormous identifier or text as unavailable without throwing', async () => {
    const huge = 'z'.repeat(1_000_000);
    const cases = [
      { items: () => itemsOutcome([itemFact({ itemId: huge })]), questions: () => questionsOutcome(), source: 'owner-items' },
      { items: () => itemsOutcome([itemFact({ subject: huge })]), questions: () => questionsOutcome(), source: 'owner-items' },
      { items: () => itemsOutcome(), questions: () => questionsOutcome([questionFact({ questionId: huge })]), source: 'questions' },
      { items: () => itemsOutcome(), questions: () => questionsOutcome([questionFact({ title: huge })]), source: 'questions' },
      { items: () => itemsOutcome([itemFact({ refs: [{ kind: 'pr', repository: huge, number: 1 }] })]), questions: () => questionsOutcome(), source: 'owner-items' },
    ];
    for (const c of cases) {
      const { useCase } = harness({ items: c.items, questions: c.questions });
      const result = await useCase.readOwnerTodo();
      const todo = (result as unknown as { todo: { sources: { source: string; status: string }[] } }).todo;
      expect(todo.sources.find((s) => s.source === c.source)).toMatchObject({ status: 'not-read' });
    }
  });

  it('falls back to the real clock when the injected clock returns a non-canonical value', async () => {
    for (const bad of [Symbol('x'), 'not-a-time', 42, null]) {
      const { useCase } = harness(
        { items: () => itemsOutcome(), questions: () => questionsOutcome() },
        { nowIso: (() => bad) as never },
      );
      const result = await useCase.readOwnerTodo();
      expect(result.outcome).toBe('read');
    }
  });
});

