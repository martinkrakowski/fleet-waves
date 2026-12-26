/**
 * Tests for ReadOwnerTodoUseCase (lanes TD2 and TD6): every Refusals row of
 * the brief is pinned by a named test whose body builds the hostile input for
 * real and asserts the typed result — and, for hostile requests, that the
 * port was never called and no getter ever ran. The symbols are imported by
 * relative path (and, once the package is built, also from the package root
 * to prove the export), and the tests inject `types.isProxy` from node:util
 * as the brief requires.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { ListOwnerItemsUseCase, OwnerItemRepositoryAdapter } from '@fleet/operator-coordination';
import { ReadOwnerTodoUseCase as PackageRootUseCase } from '@fleet/work-execution';

import type { ReadOwnerTodoResult } from '../../ports/in/ReadOwnerTodoPort.in-port.js';
import type { ReadWorkBoardPort, ReadWorkBoardResult } from '../../ports/in/ReadWorkBoardPort.in-port.js';
import type {
  OwnerItemsReadPort,
} from '../../ports/out/OwnerItemsReadPort.out-port.js';
import {
  ReadOwnerTodoUseCase,
  type ReadOwnerTodoDependencies,
} from '../ReadOwnerTodoUseCase.use-case.js';
import { OwnerItemsReadAdapter } from '../../../infrastructure/adapters/OwnerItemsReadAdapter.adapter.js';
import { deriveOwnerEntries } from '../../../domain/owner-entries.js';
import type { BoardQuestionFact } from '../../../domain/work-board-facts.js';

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
  readonly calls: { readonly items: number; readonly questions: number; readonly board: number };
}

function harness(
  read: { items: () => unknown; questions: () => unknown },
  overrides: Partial<ReadOwnerTodoDependencies> = {},
): Harness {
  const calls = { items: 0, questions: 0, board: 0 };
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
  const deps: {
    -readonly [K in keyof ReadOwnerTodoDependencies]: ReadOwnerTodoDependencies[K];
  } = {
    ownerItemsRead: port as unknown as OwnerItemsReadPort,
    nowIso: () => NOW,
    isProxy: types.isProxy,
    ...overrides,
  };
  // Any wired board port is wrapped so the tests can assert it was (or was
  // never) called, without changing what it answers.
  const provided = overrides.readWorkBoard;
  if (provided !== undefined) {
    const inner = provided.readWorkBoard.bind(provided);
    deps.readWorkBoard = {
      readWorkBoard: (request?: never): Promise<ReadWorkBoardResult> => {
        calls.board += 1;
        return inner(request);
      },
    };
  }
  const useCase = new ReadOwnerTodoUseCase(deps);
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

/** Asserts no port was called at all (neither the board port nor the owner-item store). */
async function expectPortNeverCalled(calls: Harness['calls']): Promise<void> {
  expect(calls.items).toBe(0);
  expect(calls.questions).toBe(0);
  expect(calls.board).toBe(0);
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
        commands: [
          'fleet-v2 owner-items resolve oi-1 --as done',
          'fleet-v2 owner-items withdraw oi-1 --reason no-longer-needed',
        ],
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
  it('throws Not implemented when dependencies are omitted', async () => {
    const useCase = new ReadOwnerTodoUseCase();
    await expect(useCase.readOwnerTodo()).rejects.toThrow('Not implemented: ReadOwnerTodoUseCase');
    await expect(useCase.execute({})).rejects.toThrow('Not implemented: ReadOwnerTodoUseCase');
  });

  it('refuses null, array, extra-key, throwing-getter, and invalid-nowIso requests', async () => {
    const boardStub = { readWorkBoard: (): Promise<never> => Promise.reject(new Error('board read')) };
    const { useCase, calls } = harness(
      { items: () => itemsOutcome(), questions: () => questionsOutcome() },
      { readWorkBoard: boardStub as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'> },
    );
    const throwingGetter: Record<string, unknown> = {};
    Reflect.defineProperty(throwingGetter, 'nowIso', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    const requests: unknown[] = [
      null,
      ['nowIso'],
      new Date(),
      42,
      { nowIso: NOW, extra: 1 },
      { nowIso: '2026-11-28T12:00:00Z' },
      { nowIso: 'not-a-time' },
      { nowIso: 42 },
      throwingGetter,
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

  it.each([
    ['U+061C', '\u061c'],
    ['U+200E', '\u200e'],
    ['U+200F', '\u200f'],
    ['U+FEFF', '\ufeff'],
  ])('reads a subject or a question title carrying %s as unavailable and never echoes it', async (_name, mark) => {
    const text = `which${mark}base?`;
    const cases = [
      { items: () => itemsOutcome([itemFact({ subject: text })]), questions: () => questionsOutcome(), source: 'owner-items' },
      { items: () => itemsOutcome(), questions: () => questionsOutcome([questionFact({ title: text })]), source: 'questions' },
    ];
    for (const c of cases) {
      const { useCase } = harness({ items: c.items, questions: c.questions });
      const result = await useCase.readOwnerTodo();
      expect(result).toMatchObject({ outcome: 'read', todo: { complete: false } });
      const todo = (result as unknown as { todo: { sources: { source: string }[] } }).todo;
      expect(todo.sources.find((s) => s.source === c.source)).toMatchObject({ status: 'not-read', reason: 'unavailable' });
      expect(JSON.stringify(result)).not.toContain(text);
    }
  });

  it('shows a stored subject carrying a mark without it, beside the other stored items', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'owner-todo-'));
    try {
      const stored = (itemId: string, number: number, subject: string): Record<string, unknown> => ({
        revision: 1,
        item: {
          version: 1,
          itemId,
          projectId: 'example-project',
          kind: 'merge',
          subject,
          refs: [{ kind: 'pr', repository: 'example-org/example-repo', number }],
          blocks: [],
          createdAtIso: CREATED_AT,
          createdBy: 'orch-example-1',
          state: 'open',
          resolution: null,
          withdrawal: null,
          history: [{ event: 'opened', atIso: CREATED_AT, reason: null }],
        },
      });
      await writeFile(
        join(stateDir, 'owner-items.json'),
        JSON.stringify([stored('oi-marked', 1, 'merge\u200e first'), stored('oi-plain', 2, 'merge second')]),
      );
      const list = new ListOwnerItemsUseCase({ itemRepo: new OwnerItemRepositoryAdapter({ stateDir }) });
      const useCase = new ReadOwnerTodoUseCase({
        ownerItemsRead: new OwnerItemsReadAdapter(
          {
            listOwnerItems: (request: unknown) => list.listOwnerItems(request as never),
            listOwnerQuestions: () => Promise.resolve({ questions: [], page: { outcome: 'page', nextBefore: null } }),
          } as never,
          () => READ_AT,
          { isProxy: types.isProxy },
        ),
        nowIso: () => NOW,
        isProxy: types.isProxy,
      });
      const result = await useCase.readOwnerTodo();
      expect(result).toMatchObject({ outcome: 'read', todo: { complete: true } });
      expect(JSON.stringify(result)).toContain('merge first');
      expect(JSON.stringify(result)).toContain('merge second');
      expect(JSON.stringify(result)).not.toContain('\u200e');
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('shows a question title written in right-to-left letters unchanged', async () => {
    const title = '\u05d0\u05d9\u05d6\u05d4 \u0628\u0633\u064a\u0633?';
    const { useCase } = harness({
      items: () => itemsOutcome(),
      questions: () => questionsOutcome([questionFact({ title })]),
    });
    const result = await useCase.readOwnerTodo();
    expect(result).toMatchObject({ outcome: 'read', todo: { complete: true } });
    expect(JSON.stringify(result)).toContain(title);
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

/**
 * The board-backed path (TD6): a stubbed ReadWorkBoardPort answers a plain
 * `WorkBoard`-shaped record and the list must come from it. The fixtures are
 * plain data — the same shapes the board's own derivation emits — so the
 * stubs exercise the use case's validation, not the board's.
 */

const BOARD_READ_AT = '2026-11-28T11:58:00.000Z';
const LANE_KEY = 'example-project/plan-1/lane-1';
const OTHER_LANE_KEY = 'example-project/plan-1/lane-2';

function sourceReading(source: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { source, repository: null, readAtIso: BOARD_READ_AT, status: 'read', ...overrides };
}

/** The four readings the to-do list consumes, all read. */
function boardSources(): Record<string, unknown>[] {
  return [
    sourceReading('plans'),
    sourceReading('work-orders'),
    sourceReading('runs'),
    sourceReading('owner-items'),
  ];
}

function runBadge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'run',
    runId: 'run-1',
    state: 'parked',
    round: 1,
    parkReason: 'one-way-door',
    baseBranch: 'main',
    ...overrides,
  };
}

function ownerItemNotRecordedBadge(): Record<string, unknown> {
  return { kind: 'owner-item-not-recorded', runId: 'run-1' };
}

/** A lane card as the board emits it; only `key` and `badges` are consumed. */
function laneCard(key: string, badges: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key,
    ref: { kind: 'plan', projectId: 'example-project', planId: 'plan-1', laneId: key },
    label: key,
    projectId: 'example-project',
    planId: 'plan-1',
    planStatus: 'planned',
    tier: 1,
    scope: null,
    packages: [],
    workOrderIds: [],
    started: true,
    // The parked-run evidence lives on `card.badges` on every placement:
    // `card.step` is null off In flight and is never the only source.
    placement: 'queued',
    done: null,
    waitingOn: [],
    notRead: [],
    step: null,
    stepText: null,
    seat: null,
    round: null,
    pullRequests: [],
    reviewCounts: null,
    badges,
    waitsOn: [],
    waitCounts: { blocked: 0, unknown: 0, clear: 0 },
    firstBlocker: null,
    summary: 'queued',
    ...overrides,
  };
}

/** One owner entry as the board's `ownerItems` carries it (open entries only). */
function boardEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    origin: 'owner-item',
    id: 'oi-board-1',
    projectId: 'example-project',
    kind: 'merge',
    subject: 'merge the lane',
    sinceIso: CREATED_AT,
    gating: true,
    gatesLanes: [],
    namesLanes: [],
    placement: 'own-card',
    questionIds: [],
    ...overrides,
  };
}

function board(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    readAtIso: BOARD_READ_AT,
    policy: { forgeStaleMinutes: 30, declarationTtlMinutes: 60, doneWindowDays: 7 },
    doneCutoffIso: BOARD_READ_AT,
    sources: boardSources(),
    complete: true,
    lanes: [],
    columns: {
      done: { entries: [], hiddenByWindow: 0, notRead: [] },
      waiting: { entries: [], notRead: [] },
      inFlight: { keys: [], notRead: [] },
      queued: { keys: [], notRead: [] },
    },
    ownerItems: [],
    ...overrides,
  };
}

interface BoardHarness {
  readonly useCase: ReadOwnerTodoUseCase;
  readonly calls: { readonly board: number; readonly questions: number; readonly items: number };
  readonly requests: unknown[];
}

/** A harness whose `readWorkBoard` stub answers `{ outcome: 'read', board: answer() }` and records its requests. */
function boardHarness(
  answer: () => unknown,
  overrides: Partial<ReadOwnerTodoDependencies> = {},
  questions: () => unknown = () => questionsOutcome(),
): BoardHarness {
  const calls = { board: 0, questions: 0, items: 0 };
  const requests: unknown[] = [];
  const port = {
    readOwnerItems: (): Promise<unknown> => {
      calls.items += 1;
      return Promise.resolve(itemsOutcome());
    },
    readQuestions: (): Promise<unknown> => {
      calls.questions += 1;
      return Promise.resolve(questions());
    },
  };
  const useCase = new ReadOwnerTodoUseCase({
    ownerItemsRead: port as unknown as OwnerItemsReadPort,
    nowIso: () => NOW,
    isProxy: types.isProxy,
    readWorkBoard: {
      readWorkBoard: (request?: never): Promise<unknown> => {
        calls.board += 1;
        requests.push(request);
        return Promise.resolve({ outcome: 'read', board: answer() });
      },
    } as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'>,
    ...overrides,
  });
  return { useCase, calls, requests };
}

describe('ReadOwnerTodoUseCase board path (TD6)', () => {
  it('is the package root export', () => {
    expect(typeof PackageRootUseCase).toBe('function');
  });

  it('populates gatesLanes from board.ownerItems and preserves the OwnerTodoList wire shape', async () => {
    const entry = boardEntry({
      id: 'oi-gate-1',
      kind: 'secret',
      subject: 'rotate the example deploy token',
      gatesLanes: [LANE_KEY],
      namesLanes: [LANE_KEY],
    });
    const questionEntry = boardEntry({
      origin: 'question',
      id: 'q-1',
      projectId: null,
      kind: 'decision',
      subject: 'Which base?',
      sinceIso: ASKED_AT,
      gatesLanes: [OTHER_LANE_KEY],
      namesLanes: [OTHER_LANE_KEY],
    });
    const { useCase, calls } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, []), laneCard(OTHER_LANE_KEY, [])],
      ownerItems: [entry, questionEntry],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    const todo = result.todo;
    expect(todo.schemaVersion).toBe(1);
    expect(todo.readAtIso).toBe(NOW);
    expect(todo.complete).toBe(true);
    expect(todo.parksWithoutItem).toBe(0);
    expect(Object.keys(todo).sort()).toEqual(
      ['complete', 'counts', 'entries', 'parksWithoutItem', 'readAtIso', 'schemaVersion', 'sources'],
    );
    expect(todo.entries.map((row) => ({ id: row.id, gatesLanes: row.gatesLanes }))).toEqual([
      { id: 'oi-gate-1', gatesLanes: [LANE_KEY] },
      { id: 'q-1', gatesLanes: [OTHER_LANE_KEY] },
    ]);
    expect(todo.counts).toEqual({ total: 2, gating: 2, yours: 1, clearsItself: 1 });
    expect(todo.sources).toEqual([
      { source: 'owner-items', repository: null, readAtIso: BOARD_READ_AT, status: 'read' },
      { source: 'questions', repository: null, readAtIso: READ_AT, status: 'read' },
      { source: 'plans', repository: null, readAtIso: BOARD_READ_AT, status: 'read' },
      { source: 'work-orders', repository: null, readAtIso: BOARD_READ_AT, status: 'read' },
      { source: 'runs', repository: null, readAtIso: BOARD_READ_AT, status: 'read' },
    ]);
    // The board, not the owner-item store, supplies the entries.
    expect(calls.board).toBe(1);
    expect(calls.items).toBe(0);
    expect(calls.questions).toBe(1);
  });

  it('uses deps.nowIso() when the request omits nowIso and passes the resolved value to readWorkBoard', async () => {
    const { useCase, requests } = boardHarness(() => board());
    const omitted = await useCase.readOwnerTodo();
    if (omitted.outcome !== 'read') {
      throw new Error('unreachable: an omitted request must read');
    }
    expect(omitted.todo.readAtIso).toBe(NOW);
    expect(requests).toEqual([{ nowIso: NOW }]);

    const overridden = '2026-12-01T00:00:00.000Z';
    const result = await useCase.readOwnerTodo({ nowIso: overridden });
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a canonical nowIso must be accepted');
    }
    expect(result.todo.readAtIso).toBe(overridden);
    expect(requests[1]).toEqual({ nowIso: overridden });
  });

  it('counts a parked owner-merge lane with the owner-item-not-recorded badge and produces no to-do row', async () => {
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [ownerItemNotRecordedBadge()])],
      ownerItems: [boardEntry({ kind: 'other', id: 'oi-1', subject: 'an unrelated item' })],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.parksWithoutItem).toBe(1);
    // The parked run with no owner item is counted, not shown: only the
    // unrelated item has a row.
    expect(result.todo.entries.map((row) => row.id)).toEqual(['oi-1']);
  });

  it('counts a parked one-way-door lane with no recorded decision item and produces no to-do row', async () => {
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()])],
      ownerItems: [boardEntry({ kind: 'decision', id: 'd-1', subject: 'decide D1', namesLanes: [OTHER_LANE_KEY] })],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.parksWithoutItem).toBe(1);
    expect(result.todo.entries.map((row) => row.id)).toEqual(['d-1']);
  });

  it('counts a parked one-way-door run on a non-In-flight card (card.step null, badges only)', async () => {
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()], { placement: 'waiting', step: null, stepText: null })],
      ownerItems: [],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.parksWithoutItem).toBe(1);
    expect(result.todo.entries).toEqual([]);
  });

  it('counts a one-way-door park carried only by card.step on an In flight card', async () => {
    const step = { kind: 'run', runId: 'run-1', state: 'parked', round: 1, parkReason: 'one-way-door', baseBranch: 'main' };
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [], { placement: 'in-flight', step })],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.parksWithoutItem).toBe(1);
    const dropped = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [], { placement: 'in-flight', step: { kind: 'dropped-after-start', underlying: step } })],
    }));
    const droppedResult = await dropped.useCase.readOwnerTodo();
    if (droppedResult.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(droppedResult.todo.parksWithoutItem).toBe(1);
  });

  it('counts a park once when both card.step and a run badge carry it', async () => {
    const step = { kind: 'run', runId: 'run-1', state: 'parked', round: 1, parkReason: 'one-way-door', baseBranch: 'main' };
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()], { placement: 'in-flight', step })],
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.parksWithoutItem).toBe(1);
  });

  it('does not let a dropped question-origin decision entry suppress the park count', async () => {
    const { useCase } = boardHarness(
      () => board({
        lanes: [laneCard(LANE_KEY, [runBadge()])],
        ownerItems: [boardEntry({ origin: 'question', kind: 'decision', id: 'q-gone', namesLanes: [LANE_KEY] })],
      }),
      {},
      () => ({ outcome: 'not-read', reason: 'unavailable' }),
    );
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(result.todo.entries).toEqual([]);
    expect(result.todo.parksWithoutItem).toBe(1);
  });

  it('adds 0 for a parked lane with a recorded merge or decision owner item and shows that row once', async () => {
    // A recorded merge item: the real board emits no not-recorded badge, and
    // the merge item's own row is the record of the park.
    const mergeCase = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [])],
      ownerItems: [boardEntry({ kind: 'merge', namesLanes: [LANE_KEY], gatesLanes: [LANE_KEY] })],
    }));
    const merged = await mergeCase.useCase.readOwnerTodo();
    if (merged.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(merged.todo.parksWithoutItem).toBe(0);
    expect(merged.todo.entries.map((row) => row.id)).toEqual(['oi-board-1']);

    // A recorded decision item names the one-way-door parked lane.
    const decisionCase = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()])],
      ownerItems: [boardEntry({ kind: 'decision', id: 'd-1', subject: 'decide D1', namesLanes: [LANE_KEY] })],
    }));
    const decided = await decisionCase.useCase.readOwnerTodo();
    if (decided.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(decided.todo.parksWithoutItem).toBe(0);
    expect(decided.todo.entries.map((row) => row.id)).toEqual(['d-1']);

    // An open question naming the lane counts as a recorded item too.
    const questionCase = boardHarness(
      () => board({
        lanes: [laneCard(LANE_KEY, [runBadge()])],
        ownerItems: [boardEntry({
          origin: 'question',
          id: 'q-1',
          projectId: null,
          kind: 'decision',
          subject: 'Which base?',
          sinceIso: ASKED_AT,
          namesLanes: [LANE_KEY],
        })],
      }),
      {},
    );
    const questioned = await questionCase.useCase.readOwnerTodo();
    if (questioned.outcome !== 'read') {
      throw new Error('unreachable: a read board must answer read');
    }
    expect(questioned.todo.parksWithoutItem).toBe(0);
    expect(questioned.todo.entries.map((row) => row.id)).toEqual(['q-1']);
  });

  it('returns parksWithoutItem null and complete false when runs source is not-read', async () => {
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()])],
      sources: [
        sourceReading('plans'),
        sourceReading('work-orders'),
        sourceReading('runs', { readAtIso: null, status: 'not-read', reason: 'quarantined' }),
        sourceReading('owner-items'),
      ],
      complete: false,
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: one unread source must still answer read');
    }
    expect(result.todo.parksWithoutItem).toBeNull();
    expect(result.todo.complete).toBe(false);
    expect(result.todo.sources[4]).toEqual({
      source: 'runs',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'quarantined',
    });
  });

  it('treats duplicate board readings of a source as not-read rather than trusting the first', async () => {
    // The earlier run's finding: `runs` read followed by `runs` not-read must
    // never yield a complete list that claims `parksWithoutItem: 0`.
    const { useCase } = boardHarness(() => board({
      lanes: [laneCard(LANE_KEY, [runBadge()])],
      sources: [
        sourceReading('plans'),
        sourceReading('work-orders'),
        sourceReading('runs'),
        sourceReading('runs', { readAtIso: null, status: 'not-read', reason: 'unavailable' }),
        sourceReading('owner-items'),
      ],
      complete: true,
    }));
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: an ambiguous source must still answer read');
    }
    expect(result.todo.parksWithoutItem).toBeNull();
    expect(result.todo.complete).toBe(false);
    expect(result.todo.sources[4]).toEqual({
      source: 'runs',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'unavailable',
    });
  });

  it('marks complete false when owner questions cannot be read', async () => {
    const { useCase } = boardHarness(
      () => board({
        lanes: [],
        ownerItems: [
          boardEntry({ id: 'oi-1', kind: 'other', subject: 'check the thing' }),
          boardEntry({ origin: 'question', id: 'q-1', projectId: null, kind: 'decision', subject: 'Which base?', sinceIso: ASKED_AT }),
        ],
      }),
      {},
      () => notReadOutcome('not-configured'),
    );
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: one unread source must still answer read');
    }
    expect(result.todo.complete).toBe(false);
    expect(result.todo.sources[1]).toEqual({
      source: 'questions',
      repository: null,
      readAtIso: null,
      status: 'not-read',
      reason: 'not-configured',
    });
    // No question facts means no open-question ids, so the question entry is
    // off the list — never presented as "0 open questions, complete".
    expect(result.todo.entries.map((row) => row.id)).toEqual(['oi-1']);
  });
});

describe('ReadOwnerTodoUseCase board refusals (TD6)', () => {
  it('falls back to lanes not-read when readWorkBoard returns refused', async () => {
    const refusedOutcome: ReadWorkBoardResult = {
      outcome: 'refused',
      code: 'unreadable-facts',
      reason: 'the fixture refuses',
    };
    const { useCase, calls } = harness(
      { items: () => itemsOutcome(), questions: () => questionsOutcome() },
      { readWorkBoard: { readWorkBoard: () => Promise.resolve(refusedOutcome) } as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'> },
    );
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: a refused board must still answer read');
    }
    expect(calls.board).toBe(1);
    expect(result.todo.complete).toBe(false);
    expect(result.todo.parksWithoutItem).toBeNull();
    expect(result.todo.sources).toEqual([
      { source: 'owner-items', repository: null, readAtIso: READ_AT, status: 'read' },
      { source: 'questions', repository: null, readAtIso: READ_AT, status: 'read' },
      { source: 'plans', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
      { source: 'work-orders', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
      { source: 'runs', repository: null, readAtIso: null, status: 'not-read', reason: 'unavailable' },
    ]);
    // The owner-item path still supplies the entries.
    expect(result.todo.entries.map((row) => row.id)).toEqual(['q-1', 'oi-1']);
  });

  it('falls back to lanes not-read when readWorkBoard rejects', async () => {
    const boom = new Error('board port exploded');
    for (const readWorkBoard of [
      (): Promise<never> => Promise.reject(boom),
      (): never => {
        throw boom;
      },
    ]) {
      const { useCase, calls } = harness(
        { items: () => itemsOutcome(), questions: () => questionsOutcome() },
        { readWorkBoard: { readWorkBoard } as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'> },
      );
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: a failing board port must still answer read');
      }
      expect(calls.board).toBe(1);
      expect(result.todo.complete).toBe(false);
      expect(result.todo.parksWithoutItem).toBeNull();
      for (const reading of result.todo.sources.slice(2)) {
        expect(reading).toEqual({
          source: reading.source,
          repository: null,
          readAtIso: null,
          status: 'not-read',
          reason: 'unavailable',
        });
      }
    }
  });

  it('falls back to lanes not-read when the board outcome is a Proxy or a malformed record', async () => {
    for (const answer of [
      (): unknown => new Proxy(board(), {}),
      (): unknown => revokedProxy(board()),
      (): unknown => ({ outcome: 'nonsense' }),
      (): unknown => ({ outcome: 'read', board: board(), extra: 1 }),
      (): unknown => ({ outcome: 'read', readAtIso: BOARD_READ_AT }),
      (): unknown => ({ outcome: 'read', board: { ...board(), complete: 'yes' } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), sources: 'nope' } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), lanes: [{ key: LANE_KEY }] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), lanes: [laneCard(LANE_KEY, [{ kind: 'nonsense' }])] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), lanes: [laneCard(LANE_KEY, [runBadge({ state: 'nonsense' })])] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), lanes: [laneCard(LANE_KEY, [runBadge({ parkReason: 'nonsense' })])] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), ownerItems: [{ ...boardEntry(), surprise: 1 }] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), ownerItems: [boardEntry({ sinceIso: 'not-a-time' })] } }),
      (): unknown => ({ outcome: 'read', board: { ...board(), sources: [sourceReading('nonsense')] } }),
    ]) {
      const { useCase, calls } = harness(
        { items: () => itemsOutcome(), questions: () => questionsOutcome() },
        { readWorkBoard: { readWorkBoard: () => Promise.resolve(answer()) } as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'> },
      );
      const result = await useCase.readOwnerTodo();
      if (result.outcome !== 'read') {
        throw new Error('unreachable: a hostile board must still answer read');
      }
      expect(calls.board).toBe(1);
      expect(result.todo.complete).toBe(false);
      expect(result.todo.parksWithoutItem).toBeNull();
      for (const reading of result.todo.sources.slice(2)) {
        expect(reading.status).toBe('not-read');
        expect(reading.reason).toBe('unavailable');
      }
    }
  });
});



describe('ReadOwnerTodoUseCase question bounds', () => {
  const OPEN_IDS = ['q-open-1', 'q-open-2', 'q-open-3'];

  function questionFacts(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => questionFact({ questionId: `q-${index}` }));
  }

  function entries(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => boardEntry({ id: `oi-${index}` }));
  }

  /** The real adapter over 500 stored questions, all answered but three. */
  function storedQuestionsPort(): OwnerItemsReadAdapter {
    const record = (questionId: string, state: string, answer: unknown): Record<string, unknown> => ({
      questionId,
      title: 'Which base?',
      state,
      askedAt: ASKED_AT,
      blocks: [],
      answer,
    });
    const records = [
      ...Array.from({ length: 497 }, (_, index) =>
        record(`q-closed-${index}`, 'answered', { shape: 'accept', optionId: 'opt-1', text: null }),
      ),
      ...OPEN_IDS.map((id) => record(id, 'open', null)),
    ];
    return new OwnerItemsReadAdapter(
      {
        listOwnerItems: () => Promise.resolve({ outcome: 'listed', items: [], truncated: false }),
        listOwnerQuestions: () =>
          Promise.resolve({ questions: records, page: { outcome: 'page', nextBefore: null } }),
      } as never,
      () => READ_AT,
      { isProxy: types.isProxy },
    );
  }

  async function readTodo(useCase: ReadOwnerTodoUseCase) {
    const result = await useCase.readOwnerTodo();
    if (result.outcome !== 'read') {
      throw new Error('unreachable: the to-do read answers read');
    }
    return result.todo;
  }

  function questionsStatus(todo: Awaited<ReturnType<typeof readTodo>>): string | undefined {
    return todo.sources.find((source) => source.source === 'questions')?.status;
  }

  it('accepts 10,000 question facts from the port and refuses 10,001', async () => {
    const read = async (count: number): Promise<string | undefined> => {
      const { useCase } = harness({ items: () => itemsOutcome(), questions: () => questionsOutcome(questionFacts(count)) });
      return questionsStatus(await readTodo(useCase));
    };
    expect(await read(10_000)).toBe('read');
    expect(await read(10_001)).toBe('not-read');
  });

  it('shows the open questions without a board, however many were answered', async () => {
    const todo = await readTodo(
      new ReadOwnerTodoUseCase({ ownerItemsRead: storedQuestionsPort(), nowIso: () => NOW }),
    );
    expect(todo.entries.map((entry) => entry.id).sort()).toEqual(OPEN_IDS);
    expect(questionsStatus(todo)).toBe('read');
  });

  it('shows the open questions with a board and reads the list as complete', async () => {
    const port = storedQuestionsPort();
    const readWorkBoard = {
      readWorkBoard: async (): Promise<unknown> => {
        const outcome = await port.readQuestions();
        const questions: readonly BoardQuestionFact[] = outcome.outcome === 'read' ? outcome.questions : [];
        return {
          outcome: 'read',
          board: board({
            complete: outcome.outcome === 'read',
            ownerItems: deriveOwnerEntries([], questions, [], () => ''),
          }),
        };
      },
    } as unknown as Pick<ReadWorkBoardPort, 'readWorkBoard'>;
    const todo = await readTodo(
      new ReadOwnerTodoUseCase({ ownerItemsRead: port, readWorkBoard, nowIso: () => NOW }),
    );
    expect(todo.entries.map((entry) => entry.id).sort()).toEqual(OPEN_IDS);
    expect(questionsStatus(todo)).toBe('read');
    expect(todo.complete).toBe(true);
  });

  it('keeps the lanes read above 200 combined board entries', async () => {
    const { useCase } = boardHarness(() => board({ ownerItems: entries(201) }));
    const todo = await readTodo(useCase);
    expect(todo.entries).toHaveLength(201);
    expect(todo.complete).toBe(true);
  });

  it('takes a board of 10,000 combined entries and refuses one more', async () => {
    const atBound = await readTodo(boardHarness(() => board({ ownerItems: entries(10_000) })).useCase);
    expect(atBound.entries).toHaveLength(10_000);
    const over = await readTodo(boardHarness(() => board({ ownerItems: entries(10_001) })).useCase);
    expect(over.entries.map((entry) => entry.id)).not.toContain('oi-0');
    expect(over.complete).toBe(false);
  });
});
