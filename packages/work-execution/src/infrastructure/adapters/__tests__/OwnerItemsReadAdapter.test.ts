/**
 * Tests for OwnerItemsReadAdapter (lane TD2): the happy mapping to the board's
 * facts and every Refusals row of the brief, each pinned by a named test whose
 * body builds the hostile input for real. The symbols are imported by relative
 * path and the tests inject `types.isProxy` from node:util as the brief
 * requires, with counters proving getters never run.
 */

import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import {
  AnswerOwnerQuestionUseCase,
  AskOwnerQuestionUseCase,
  CoordinationRequestRepositoryAdapter,
  ExpireOwnerQuestionsUseCase,
  ListOwnerQuestionsUseCase,
  OWNER_ITEM_LIMITS,
  OWNER_QUESTION_MAX_BLOCKS,
  OwnerQuestion,
  OwnerQuestionRepositoryAdapter,
  type AskOwnerQuestionRequest,
  type OwnerQuestionRecord,
  type OwnerQuestionRecordInput,
} from '@fleet/operator-coordination';

import type {
  OwnerItemsReadOutcome,
  OwnerQuestionsReadOutcome,
} from '../../../application/ports/out/OwnerItemsReadPort.out-port.js';
import { ReadOwnerTodoUseCase } from '../../../application/use-cases/ReadOwnerTodoUseCase.use-case.js';
import { isClosedQuestion } from '../../../domain/owner-entries.js';
import { LANE_RUN_PARK_REASONS } from '../../../domain/lane-run-records.js';
import { OWNER_QUESTIONS_READ_LIMIT } from '../../../application/ports/out/OwnerItemsReadPort.out-port.js';
import { LaneRunParkNoticeAdapter } from '../LaneRunParkNoticeAdapter.adapter.js';
import { QUESTION_TITLE_MAX_CODE_POINTS } from '../OwnerItemsReadAdapter.adapter.js';
import { OwnerItemsReadAdapter, type OwnerItemsReadDelegate } from '../OwnerItemsReadAdapter.adapter.js';
import { OWNER_QUESTIONS_PAGE_SIZE } from '../../../application/ports/out/OwnerItemsReadPort.out-port.js';

const READ_AT = '2026-11-28T11:59:00.000Z';
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const ASKED_AT = '2026-11-02T00:00:00.000Z';

const NOT_CONFIGURED = { outcome: 'not-read', reason: 'not-configured' };
const UNAVAILABLE = { outcome: 'not-read', reason: 'unavailable' };

const MAPPED_ITEM = {
  itemId: 'oi-1',
  projectId: 'proj',
  kind: 'other',
  subject: 'check the thing',
  refs: [],
  blocks: [{ kind: 'work-order', ref: 'wo-1' }],
  createdAtIso: CREATED_AT,
  state: 'open',
};

const MAPPED_QUESTION = {
  questionId: 'q-1',
  title: 'Which base?',
  state: 'open',
  askedAtIso: ASKED_AT,
  blocks: [],
  answer: null,
};

function ownerItemRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    itemId: 'oi-1',
    projectId: 'proj',
    kind: 'other',
    subject: 'check the thing',
    refs: [],
    blocks: [{ kind: 'work-order', ref: 'wo-1' }],
    createdAtIso: CREATED_AT,
    createdBy: 'plan-import',
    state: 'open',
    resolution: null,
    withdrawal: null,
    history: [],
    ...overrides,
  };
}

function entry(item: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { item, revision: 3, gating: false, gatedBlocks: [], ...overrides };
}

function listedResponse(entries: unknown[]): Record<string, unknown> {
  return { outcome: 'listed', items: entries, truncated: false };
}

function questionRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    questionId: 'q-1',
    revision: 1,
    askedBy: 'owner',
    title: 'Which base?',
    body: '',
    options: [],
    recommendation: { optionId: 'opt-1', because: 'first' },
    doorKind: 'one-way',
    linkedRequestId: null,
    blocks: [],
    state: 'open',
    askedAt: ASKED_AT,
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  };
}

function questionsResponse(questions: unknown[], nextBefore: string | null = null): Record<string, unknown> {
  return { questions, page: { outcome: 'page', nextBefore } };
}

/**
 * A questions delegate that serves `records` in slices of
 * `OWNER_QUESTIONS_PAGE_SIZE`, advancing its cursor each call, so a walk
 * pages through everything before the stop page.
 */
function pagedQuestions(records: unknown[]): () => unknown {
  let served = 0;
  return () => {
    const slice = records.slice(served, served + OWNER_QUESTIONS_PAGE_SIZE);
    served += slice.length;
    return questionsResponse(slice, served < records.length ? `cursor-${served}` : null);
  };
}

interface Recorder {
  readonly delegate: {
    listOwnerItems: (request: unknown) => Promise<unknown>;
    listOwnerQuestions: (request: unknown) => Promise<unknown>;
  };
  readonly calls: { readonly items: unknown[]; readonly questions: unknown[] };
}

function recorder(items: () => unknown, questions: () => unknown): Recorder {
  const calls: { items: unknown[]; questions: unknown[] } = { items: [], questions: [] };
  return {
    delegate: {
      listOwnerItems: (request: unknown): Promise<unknown> => {
        calls.items.push(request);
        return Promise.resolve(items());
      },
      listOwnerQuestions: (request: unknown): Promise<unknown> => {
        calls.questions.push(request);
        return Promise.resolve(questions());
      },
    },
    calls,
  };
}

function adapter(delegate: unknown, options: { readonly delegateDeadlineMs?: number } = {}): OwnerItemsReadAdapter {
  return new OwnerItemsReadAdapter(delegate as OwnerItemsReadDelegate, () => READ_AT, {
    isProxy: types.isProxy,
    ...options,
  });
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

describe('OwnerItemsReadAdapter happy paths', () => {
  it('calls listOwnerItems with state open and maps entries to board facts', async () => {
    const { delegate, calls } = recorder(() => listedResponse([entry(ownerItemRecord())]), () => questionsResponse([]));
    const outcome: OwnerItemsReadOutcome = await adapter(delegate).readOwnerItems();
    expect(calls.items).toEqual([{ state: 'open' }]);
    expect(outcome).toEqual({ outcome: 'read', readAtIso: READ_AT, items: [MAPPED_ITEM] });
  });

  it('maps every ref kind and keeps the record only as facts', async () => {
    const refs = [
      { kind: 'pr', repository: 'octo/fleet', number: 5 },
      { kind: 'lane', planId: '2026-10-27_example', laneId: 'A1' },
      { kind: 'work-order', id: 'wo-7' },
      { kind: 'question', id: 'q-1' },
      { kind: 'plan-decision', planId: '2026-10-27_example', decisionId: 'D1' },
      { kind: 'run', id: 'run-1' },
    ];
    const record = ownerItemRecord({ kind: 'decision', refs, blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }] });
    const { delegate } = recorder(() => listedResponse([entry(record, { gating: true, gatedBlocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }] })]), () => questionsResponse([]));
    const outcome = await adapter(delegate).readOwnerItems();
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: a plain delegate answer must read');
    }
    expect(outcome.items).toEqual([
      {
        ...MAPPED_ITEM,
        kind: 'decision',
        refs,
        blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
      },
    ]);
  });

  it('reads an item that carries a finding, options and a recommendation as the same board fact', async () => {
    const record = ownerItemRecord({
      finding: 'the check was dropped',
      options: ['fix it', 'revert it'],
      recommendation: 'fix it',
    });
    const { delegate } = recorder(() => listedResponse([entry(record)]), () => questionsResponse([]));
    expect(await adapter(delegate).readOwnerItems()).toEqual({
      outcome: 'read',
      readAtIso: READ_AT,
      items: [MAPPED_ITEM],
    });
  });

  it('still returns unavailable on an unknown key beside the optional fields', async () => {
    const record = ownerItemRecord({ finding: 'the check was dropped', surprise: 1 });
    const { delegate } = recorder(() => listedResponse([entry(record)]), () => questionsResponse([]));
    expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
  });

  it('calls listOwnerQuestions with a bounded first page and maps records to board facts', async () => {
    const { delegate, calls } = recorder(() => listedResponse([]), () => questionsResponse([questionRecord()]));
    const outcome: OwnerQuestionsReadOutcome = await adapter(delegate).readQuestions();
    expect(calls.questions).toEqual([{ limit: OWNER_QUESTIONS_PAGE_SIZE }]);
    expect(outcome).toEqual({ outcome: 'read', readAtIso: READ_AT, questions: [MAPPED_QUESTION] });
  });

  it('maps an answer to its shape and presence only, never the text', async () => {
    const answer = {
      shape: 'reject',
      optionId: null,
      text: 'the answered text',
      reason: 'the answered reason',
      questionRevision: 2,
      answeredVia: 'web',
      answeredAt: '2026-11-03T00:00:00.000Z',
      sessionId: null,
    };
    const { delegate } = recorder(
      () => listedResponse([]),
      () => questionsResponse([questionRecord({ state: 'acknowledged', answer })]),
    );
    const outcome = await adapter(delegate).readQuestions();
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: a plain delegate answer must read');
    }
    expect(outcome.questions[0]).toEqual({ ...MAPPED_QUESTION, state: 'acknowledged', answer: { shape: 'reject', hasOption: false, hasText: true } });
    expect(JSON.stringify(outcome)).not.toContain('the answered text');
    expect(JSON.stringify(outcome)).not.toContain('the answered reason');
  });

  it('reads a question that carries a default answer', async () => {
    const record = questionRecord({
      defaultAnswer: { shape: 'accept', optionId: 'opt-1', text: null, answeredVia: 'default' },
    });
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse([record]));
    const outcome = await adapter(delegate).readQuestions();
    expect(outcome).toEqual({ outcome: 'read', readAtIso: READ_AT, questions: [MAPPED_QUESTION] });
  });
});

describe('OwnerItemsReadAdapter refusals', () => {
  it('returns not-configured when delegate method is missing', async () => {
    expect(await adapter(undefined).readOwnerItems()).toEqual(NOT_CONFIGURED);
    expect(await adapter(undefined).readQuestions()).toEqual(NOT_CONFIGURED);
    const itemsOnly = adapter({ listOwnerItems: () => Promise.resolve(listedResponse([entry(ownerItemRecord())])) });
    expect(await itemsOnly.readQuestions()).toEqual(NOT_CONFIGURED);
    const questionsOnly = adapter({ listOwnerQuestions: () => Promise.resolve(questionsResponse([])) });
    expect(await questionsOnly.readOwnerItems()).toEqual(NOT_CONFIGURED);
  });

  it('returns unavailable when delegate rejects or throws', async () => {
    const boom = new Error('delegate exploded');
    for (const items of [
      (): unknown => Promise.reject(boom),
      (): unknown => {
        throw boom;
      },
    ]) {
      const { delegate } = recorder(items, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    for (const questions of [
      (): unknown => Promise.reject(boom),
      (): unknown => {
        throw boom;
      },
    ]) {
      const { delegate } = recorder(() => listedResponse([]), questions);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable when a delegate call never settles (timed out)', async () => {
    const never = (): Promise<unknown> => new Promise<never>(() => {});
    const started = Date.now();
    expect(await adapter({ listOwnerItems: never }, { delegateDeadlineMs: 20 }).readOwnerItems()).toEqual(UNAVAILABLE);
    expect(await adapter({ listOwnerQuestions: never }, { delegateDeadlineMs: 20 }).readQuestions()).toEqual(UNAVAILABLE);
    const both = adapter({ listOwnerItems: never, listOwnerQuestions: never }, { delegateDeadlineMs: 20 });
    expect(await both.readOwnerItems()).toEqual(UNAVAILABLE);
    expect(await both.readQuestions()).toEqual(UNAVAILABLE);
    // The deadline, not an unbounded wait, ended the reads.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('returns unavailable on supplier refused or unknown outcome', async () => {
    const { delegate } = recorder(
      () => ({ outcome: 'refused', code: 'request', reason: 'no' }),
      () => ({ outcome: 'unknown', reason: 'why' }),
    );
    const adapterUnderTest = adapter(delegate);
    expect(await adapterUnderTest.readOwnerItems()).toEqual(UNAVAILABLE);
    expect(await adapterUnderTest.readQuestions()).toEqual(UNAVAILABLE);
  });

  it('returns unavailable when truncated is true, omitted, or non-boolean', async () => {
    const responses: unknown[] = [
      { ...listedResponse([entry(ownerItemRecord())]), truncated: true },
      { outcome: 'listed', items: [entry(ownerItemRecord())] }, // omitted
      { ...listedResponse([entry(ownerItemRecord())]), truncated: 'false' },
      { ...listedResponse([entry(ownerItemRecord())]), truncated: 0 },
    ];
    for (const response of responses) {
      const { delegate } = recorder(() => response, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on null, undefined, or wrong-primitive response', async () => {
    for (const response of [null, undefined, 42, 'x', true, []]) {
      const { delegate } = recorder(() => response, () => response);
      const adapterUnderTest = adapter(delegate);
      expect(await adapterUnderTest.readOwnerItems()).toEqual(UNAVAILABLE);
      expect(await adapterUnderTest.readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on non-array, sparse array hole, array-like, or enormous length', async () => {
    const holedEntries: unknown[] = [entry(ownerItemRecord()), entry(ownerItemRecord({ itemId: 'oi-2' }))];
    delete holedEntries[0];
    const holedQuestions: unknown[] = [questionRecord(), questionRecord({ questionId: 'q-2' })];
    delete holedQuestions[0];
    const enormous: unknown[] = [];
    enormous.length = 1e9;
    const itemResponses: unknown[] = [
      'nope', // a non-array
      holedEntries, // a sparse array hole
      { length: 1, 0: entry(ownerItemRecord()) }, // an array-like
      enormous, // an enormous length
      [entry(ownerItemRecord({ refs: { length: 1, 0: { kind: 'question', id: 'q-1' } } }))], // an array-like refs
      [entry(ownerItemRecord({ blocks: [undefined] }))], // a hole in blocks
    ];
    for (const response of itemResponses) {
      const { delegate } = recorder(() => listedResponse(response as unknown[]), () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    const questionResponses: unknown[] = [
      'nope',
      holedQuestions,
      { length: 1, 0: questionRecord() },
      enormous,
    ];
    for (const response of questionResponses) {
      const { delegate } = recorder(() => listedResponse([]), () => questionsResponse(response as unknown[]));
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on malformed record or extra keys on exact shapes', async () => {
    const missingItemId = ownerItemRecord();
    delete missingItemId.itemId;
    const itemResponses: unknown[] = [
      [{ item: ownerItemRecord(), revision: 3, gatedBlocks: [] }], // an entry missing gating
      [{ ...entry(ownerItemRecord()), extra: 1 }], // an entry with an extra key
      [entry(missingItemId)], // an item missing itemId
      [entry(ownerItemRecord({ kind: 'nonsense' }))], // a wrong kind
      [entry(ownerItemRecord({ state: 'nonsense' }))], // a wrong state
      [entry(ownerItemRecord({ subject: 42 }))], // a wrong subject
      [entry(ownerItemRecord({ createdAtIso: 'not-a-time' }))], // a non-canonical createdAtIso
      [entry({ ...ownerItemRecord(), surprise: 1 })], // an item with an extra key
      [entry(ownerItemRecord({ refs: [{ kind: 'pr', repository: 'octo/fleet' }] }))], // a ref missing number
      [entry(ownerItemRecord({ refs: [{ kind: 'question', id: null }] }))], // a wrong ref field
      [entry(ownerItemRecord({ blocks: [{ kind: 'lane', ref: 'x', extra: 1 }] }))], // a block with an extra key
      [entry(ownerItemRecord({ blocks: [{ kind: 'nonsense', ref: 'x' }] }))], // a wrong block kind
    ];
    const questionResponses: unknown[] = [
      (() => {
        const record = questionRecord();
        delete record.answer;
        return questionsResponse([record]);
      })(), // a question missing answer
      questionsResponse([questionRecord({ answer: { optionId: null, text: null } })]), // an answer missing shape
      questionsResponse([questionRecord({ answer: { shape: 'nonsense', optionId: null, text: null } })]), // a wrong answer shape
      questionsResponse([questionRecord({ askedAt: 'not-a-time' })]), // a non-canonical askedAt
      questionsResponse([questionRecord({ title: 42 })]), // a wrong title
      questionsResponse([{ ...questionRecord(), surprise: 1 }]), // a question with an extra key
      questionsResponse([questionRecord({ blocks: [{ kind: 'lane', ref: '' }] })]), // an empty block ref
    ];
    for (const response of itemResponses) {
      const { delegate } = recorder(() => listedResponse(response as unknown[]), () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    for (const response of questionResponses) {
      const { delegate } = recorder(() => listedResponse([]), () => response);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('still refuses a question with an unknown extra key', async () => {
    const record = questionRecord({ surprise: 1 });
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse([record]));
    expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
  });

  it('returns unavailable on a secret-shaped, over-long or blank subject or title, or a control-bearing subject', async () => {
    // Credential-shaped fakes are assembled at runtime so this file carries no
    // literal secret (the lane-diff check scans it).
    const secret = ['gh', 'p_', 'x'.repeat(36)].join('');
    const overLongSubject = 'a'.repeat(OWNER_ITEM_LIMITS.subjectChars + 1);
    const overLongTitle = 'b'.repeat(QUESTION_TITLE_MAX_CODE_POINTS + 1);
    const subjectResponses: unknown[][] = [
      [entry(ownerItemRecord({ subject: secret }))], // a secret-shaped subject
      [entry(ownerItemRecord({ subject: overLongSubject }))], // an over-long subject
      [entry(ownerItemRecord({ subject: 'check\u0007 the thing' }))], // a control-bearing subject
      [entry(ownerItemRecord({ subject: '   ' }))], // a blank subject
    ];
    for (const response of subjectResponses) {
      const { delegate } = recorder(() => listedResponse(response), () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    const titleResponses: Record<string, unknown>[] = [
      questionsResponse([questionRecord({ title: secret })]), // a secret-shaped title
      questionsResponse([questionRecord({ title: overLongTitle })]), // an over-long title
      questionsResponse([questionRecord({ title: '\u00e9'.repeat(101) })]), // over the byte bound, under it in code points
      questionsResponse([questionRecord({ title: '  \n ' })]), // a blank title
    ];
    for (const response of titleResponses) {
      const { delegate } = recorder(() => listedResponse([]), () => response);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
    // The refusal is typed: the refused value is never echoed anywhere.
    const { delegate } = recorder(
      () => listedResponse([entry(ownerItemRecord({ subject: secret }))]),
      () => questionsResponse([questionRecord({ title: secret })]),
    );
    const adapterUnderTest = adapter(delegate);
    const serialised = JSON.stringify([await adapterUnderTest.readOwnerItems(), await adapterUnderTest.readQuestions()]);
    expect(serialised).not.toContain(secret);
  });

  it('returns unavailable on Proxy and revoked Proxy responses', async () => {
    const responses: unknown[] = [
      new Proxy(listedResponse([entry(ownerItemRecord())]), {}),
      revokedProxy(listedResponse([entry(ownerItemRecord())])),
      listedResponse([new Proxy(ownerItemRecord(), {})]),
      listedResponse([revokedProxy(ownerItemRecord())]),
    ];
    for (const response of responses) {
      const { delegate } = recorder(() => response, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    const questionResponses: unknown[] = [
      new Proxy(questionsResponse([questionRecord()]), {}),
      revokedProxy(questionsResponse([questionRecord()])),
      questionsResponse([new Proxy(questionRecord(), {})]),
    ];
    for (const response of questionResponses) {
      const { delegate } = recorder(() => listedResponse([]), () => response);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on own getter and inherited getter without invoking them', async () => {
    const runs = { runs: 0 };
    const responseWithGetter = withCountingGetter(listedResponse([entry(ownerItemRecord())]), 'truncated', runs);
    const nestedRuns = { runs: 0 };
    const itemWithGetter = withCountingGetter(ownerItemRecord(), 'itemId', nestedRuns);
    const inheritedGetter = Object.create(
      Object.defineProperty(Object.create(Object.prototype), 'itemId', {
        enumerable: true,
        configurable: true,
        get() {
          nestedRuns.runs += 1;
          return 'getter ran';
        },
      }),
    );
    const responses = [responseWithGetter, listedResponse([entry(itemWithGetter)]), listedResponse([entry(inheritedGetter)])];
    for (const response of responses) {
      const { delegate } = recorder(() => response, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    expect(runs.runs).toBe(0);
    expect(nestedRuns.runs).toBe(0);
  });

  it('returns unavailable on Symbol.iterator override', async () => {
    const responseWithIterator = (() => {
      const response = listedResponse([entry(ownerItemRecord())]);
      Object.defineProperty(response, Symbol.iterator, {
        value: (): IteratorResult<number> => ({ done: true, value: 0 }),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return response;
    })();
    const itemsWithIterator = (() => {
      const items = [entry(ownerItemRecord())];
      Object.defineProperty(items, Symbol.iterator, {
        value: (): IteratorResult<number> => ({ done: true, value: 0 }),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return items;
    })();
    const responses = [responseWithIterator, listedResponse(itemsWithIterator)];
    for (const response of responses) {
      const { delegate } = recorder(() => response, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
  });

  it('returns unavailable on reserved own keys (__proto__, constructor, prototype)', async () => {
    const responseWithProto = (() => {
      const response = listedResponse([entry(ownerItemRecord())]);
      Object.defineProperty(response, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
      return response;
    })();
    const itemResponses: unknown[] = [
      responseWithProto,
      listedResponse([{ ...entry(ownerItemRecord()), constructor: 'polluted' }]),
      listedResponse([{ ...entry(ownerItemRecord()), prototype: 'polluted' }]),
      listedResponse([entry((() => {
        const block = { kind: 'lane', ref: 'x' } as Record<string, unknown>;
        Object.defineProperty(block, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
        return ownerItemRecord({ blocks: [block] });
      })())]),
    ];
    for (const response of itemResponses) {
      const { delegate } = recorder(() => response, () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    const questionWithConstructor = { ...questionRecord(), constructor: 'polluted' };
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse([questionWithConstructor]));
    expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
  });

  it('returns unavailable on an enormous identifier, project id or ref', async () => {
    const huge = 'i'.repeat(100_000);
    const items: unknown[][] = [
      [entry(ownerItemRecord({ itemId: huge }))],
      [entry(ownerItemRecord({ projectId: huge }))],
    ];
    for (const response of items) {
      const { delegate } = recorder(() => listedResponse(response), () => questionsResponse([]));
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
    }
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse([questionRecord({ questionId: huge })]));
    expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
  });

  it('returns unavailable, never rejects, when a delegate method getter throws', async () => {
    const throwing = {};
    for (const key of ['listOwnerItems', 'listOwnerQuestions']) {
      Object.defineProperty(throwing, key, {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      });
    }
    const revoked = revokedProxy({});
    for (const delegate of [throwing, revoked]) {
      expect(await adapter(delegate).readOwnerItems()).toEqual(UNAVAILABLE);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('falls back to the real clock when the injected clock returns a non-canonical value', async () => {
    for (const bad of [Symbol('x'), 'not-a-time', 42, null]) {
      const { delegate } = recorder(() => listedResponse([]), () => questionsResponse([]));
      const subject = new OwnerItemsReadAdapter(delegate as OwnerItemsReadDelegate, (() => bad) as never, {
        isProxy: types.isProxy,
      });
      const result = await subject.readOwnerItems();
      expect(result.outcome).toBe('read');
      expect(Number.isNaN(Date.parse((result as { readAtIso: string }).readAtIso))).toBe(false);
    }
  });
});


describe('OwnerItemsReadAdapter closed questions and the question bound', () => {
  const ACCEPTED = { shape: 'accept', optionId: 'opt-1', text: null };
  const OWN_TEXT = { shape: 'answer', optionId: null, text: 'use main' };

  function closedRecord(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const odd = index % 2 === 1;
    return questionRecord({
      questionId: `q-closed-${index}`,
      state: odd ? 'acknowledged' : 'answered',
      answer: odd ? OWN_TEXT : ACCEPTED,
      ...overrides,
    });
  }

  function closedRecords(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => closedRecord(index));
  }

  function readQuestions(records: unknown[]): ReturnType<OwnerItemsReadAdapter['readQuestions']> {
    return questionsAdapter(records).readQuestions();
  }

  it('reads many records and answers only the ones that are not closed', async () => {
    const live = [
      questionRecord({ questionId: 'q-open-1' }),
      questionRecord({ questionId: 'q-open-2' }),
      questionRecord({ questionId: 'q-open-3' }),
      questionRecord({ questionId: 'q-expired', state: 'expired' }),
    ];
    const rejected = questionRecord({ questionId: 'q-rejected', state: 'rejected', answer: { shape: 'reject', optionId: null, text: null } });
    const outcome = await readQuestions([...closedRecords(1_495), rejected, ...live]);
    expect(outcome.outcome).toBe('read');
    if (outcome.outcome !== 'read') return;
    expect(outcome.questions.map((question) => question.questionId)).toEqual(
      live.map((record) => record.questionId),
    );
  });

  it('reads exactly 10,000 records and refuses 10,001', async () => {
    const records = [...closedRecords(9_999), questionRecord()];
    expect(await readQuestions(records)).toEqual({ outcome: 'read', readAtIso: READ_AT, questions: [MAPPED_QUESTION] });
    expect(await readQuestions([...records, closedRecord(10_000)])).toEqual(UNAVAILABLE);
  });

  it('leaves a closed record out only after validating it: a malformed one is unavailable', async () => {
    expect(await readQuestions([closedRecord(0)])).toEqual({ outcome: 'read', readAtIso: READ_AT, questions: [] });
    expect(await readQuestions([closedRecord(0, { askedAt: 'not-a-time' })])).toEqual(UNAVAILABLE);
  });
});

describe('OwnerItemsReadAdapter paged question walks', () => {
  const ACCEPTED = { shape: 'accept', optionId: 'opt-1', text: null };

  it('returns not-configured when listOwnerQuestions is absent', async () => {
    expect(await adapter(undefined).readQuestions()).toEqual(NOT_CONFIGURED);
    const itemsOnly = adapter({ listOwnerItems: () => Promise.resolve(listedResponse([])) });
    expect(await itemsOnly.readQuestions()).toEqual(NOT_CONFIGURED);
  });

  it('walks multiple pages with limit 500 and before cursor through the real ListOwnerQuestionsUseCase and ReadOwnerTodoUseCase', async () => {
    const ownerQuestionRepo = new OwnerQuestionRepositoryAdapter();
    const count = 1_203;
    for (let index = 0; index < count; index += 1) {
      await ownerQuestionRepo.save(storedQuestion({ questionId: `q-real-${index}` }), 0);
    }
    const useCase = new ListOwnerQuestionsUseCase({ ownerQuestionRepo });
    const requests: unknown[] = [];
    const read = new OwnerItemsReadAdapter(
      {
        listOwnerQuestions: (request: unknown) => {
          requests.push(request);
          return useCase.listOwnerQuestions(request as { limit: number; before?: string });
        },
      } as unknown as OwnerItemsReadDelegate,
      () => READ_AT,
      { isProxy: types.isProxy },
    );
    const outcome = await read.readQuestions();
    expect(outcome.outcome).toBe('read');
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: the real paged walk must read');
    }
    expect(requests.length).toBe(Math.ceil(count / OWNER_QUESTIONS_PAGE_SIZE));
    expect(requests[0]).toEqual({ limit: OWNER_QUESTIONS_PAGE_SIZE });
    expect(requests[1]).toEqual({ limit: OWNER_QUESTIONS_PAGE_SIZE, before: expect.any(String) });
    // Each id appears at most once, and every stored question is answered.
    const ids = outcome.questions.map((question) => question.questionId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ids)).toEqual(new Set(Array.from({ length: count }, (_, index) => `q-real-${index}`)));
    const todo = await new ReadOwnerTodoUseCase({ ownerItemsRead: read, nowIso: () => READ_AT }).readOwnerTodo();
    if (todo.outcome !== 'read') {
      throw new Error('unreachable: the to-do read answers read');
    }
    expect(todo.todo.entries.length).toBe(count);
  });

  it.each([40, OWNER_QUESTION_MAX_BLOCKS])('reads a full page of questions carrying %i blocks each', async (count) => {
    const blocks = blocksOfCount(count);
    const records = Array.from({ length: OWNER_QUESTIONS_PAGE_SIZE }, (_, index) => questionRecord({
      questionId: `q-wide-${index}`,
      blocks,
    }));
    const outcome = await questionsAdapter(records).readQuestions();
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: a full page within the writer limits must read');
    }
    expect(outcome.questions).toHaveLength(OWNER_QUESTIONS_PAGE_SIZE);
    expect(outcome.questions.every((question) => question.blocks.length === count)).toBe(true);
  }, 60_000);

  it('reads short non-final pages up to the record cap, however many pages that takes', async () => {
    // 499 records a page: 21 pages to reach 10,000, one more than full pages need.
    const shortPage = OWNER_QUESTIONS_PAGE_SIZE - 1;
    const serve = (total: number) => {
      let served = 0;
      let pages = 0;
      const delegate = {
        listOwnerQuestions: () => {
          pages += 1;
          const size = Math.min(shortPage, total - served);
          const records = Array.from({ length: size }, (_, index) => questionRecord({
            questionId: `q-short-${served + index}`,
          }));
          served += size;
          return Promise.resolve(questionsResponse(records, served < total ? `cursor-${served}` : null));
        },
      };
      return { delegate, pages: () => pages };
    };
    const atCap = serve(OWNER_QUESTIONS_READ_LIMIT);
    const outcome = await adapter(atCap.delegate, { delegateDeadlineMs: 60_000 }).readQuestions();
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: short pages within the record cap must read');
    }
    expect(outcome.questions).toHaveLength(OWNER_QUESTIONS_READ_LIMIT);
    expect(atCap.pages()).toBe(21);
    const overCap = serve(OWNER_QUESTIONS_READ_LIMIT + 1);
    expect(await adapter(overCap.delegate, { delegateDeadlineMs: 60_000 }).readQuestions()).toEqual(UNAVAILABLE);
  }, 60_000);

  it('refuses a missing, refused, or malformed page envelope as unavailable', async () => {
    const responses: unknown[] = [
      { questions: [] }, // a page missing entirely
      { questions: [], page: { outcome: 'refused', reason: 'invalid-limit' } }, // a refused page
      { questions: [], page: { outcome: 'page' } }, // nextBefore missing
      { questions: [], page: { outcome: 'page', nextBefore: null, extra: 1 } }, // an extra page key
      { questions: [], page: { outcome: 'page', nextBefore: 42 } }, // a number where a string cursor is declared
      { questions: [], page: { outcome: 'page', nextBefore: '   ' } }, // a blank cursor
      { questions: [], page: { outcome: 'page', nextBefore: 'c'.repeat(257) } }, // an over-long cursor
      { questions: [], page: 'nope' }, // a non-object page
      { questions: [], page: { outcome: 'unknown', nextBefore: null } }, // a wrong page outcome
    ];
    for (const response of responses) {
      const { delegate } = recorder(() => listedResponse([]), () => response);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('refuses a repeated cursor or empty continuing page as unavailable', async () => {
    const requests: unknown[] = [];
    let repeated = 0;
    const repeatDelegate = {
      listOwnerQuestions: (request: unknown) => {
        requests.push(request);
        repeated += 1;
        return Promise.resolve(questionsResponse([questionRecord()], 'cursor-same'));
      },
    };
    expect(await adapter(repeatDelegate).readQuestions()).toEqual(UNAVAILABLE);
    expect(requests[0]).toEqual({ limit: OWNER_QUESTIONS_PAGE_SIZE });
    expect(requests[1]).toEqual({ limit: OWNER_QUESTIONS_PAGE_SIZE, before: 'cursor-same' });
    expect(repeated).toBe(2);
    let empty = 0;
    const emptyContinuing = {
      listOwnerQuestions: () => {
        empty += 1;
        return Promise.resolve(questionsResponse([], 'cursor-next'));
      },
    };
    expect(await adapter(emptyContinuing).readQuestions()).toEqual(UNAVAILABLE);
    expect(empty).toBe(1);
  });

  it('refuses when the shared deadline expires across pages or total records exceed the cap', async () => {
    // The deadline is shared: a first page that spends most of it leaves the
    // next page only what is left of the whole budget, never a fresh one.
    vi.useFakeTimers();
    try {
      const deadline = 200;
      let calls = 0;
      const slowThenNever = {
        listOwnerQuestions: () => {
          calls += 1;
          if (calls === 1) {
            return new Promise((resolve) => {
              setTimeout(() => resolve(questionsResponse([questionRecord()], 'cursor-1')), deadline - 50);
            });
          }
          return new Promise<never>(() => {});
        },
      };
      let settled: unknown;
      void adapter(slowThenNever, { delegateDeadlineMs: deadline })
        .readQuestions()
        .then((outcome) => {
          settled = outcome;
        });
      await vi.advanceTimersByTimeAsync(deadline - 50);
      expect(calls).toBe(2);
      expect(settled).toBeUndefined();
      // A fresh deadline per page would still be waiting here.
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toEqual(UNAVAILABLE);
    } finally {
      vi.useRealTimers();
    }
    // Pages of closed records with a continuing cursor break the total cap.
    let pages = 0;
    const endless = {
      listOwnerQuestions: () => {
        pages += 1;
        const records = Array.from({ length: OWNER_QUESTIONS_PAGE_SIZE }, (_, index) => questionRecord({
          questionId: `q-closed-${pages}-${index}`,
          state: 'answered',
          answer: ACCEPTED,
        }));
        return Promise.resolve(questionsResponse(records, `cursor-${pages}`));
      },
    };
    expect(await adapter(endless).readQuestions()).toEqual(UNAVAILABLE);
    expect(pages).toBe(OWNER_QUESTIONS_READ_LIMIT / OWNER_QUESTIONS_PAGE_SIZE);
  });

  it('refuses hostile page envelopes: null, undefined, non-iterable, wrong primitive, throwing getter, Proxy, and prototype-polluting keys', async () => {
    const getterTarget: Record<string, unknown> = { page: { outcome: 'page', nextBefore: null } };
    Object.defineProperty(getterTarget, 'questions', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const withProto: Record<string, unknown> = { questions: [], page: { outcome: 'page', nextBefore: null } };
    Object.defineProperty(withProto, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
    const responses: unknown[] = [
      null,
      undefined,
      { questions: 42, page: { outcome: 'page', nextBefore: null } }, // a number where an array is declared
      { questions: [42], page: { outcome: 'page', nextBefore: null } }, // a number where a record is declared
      { questions: [questionRecord({ questionId: 42 })], page: { outcome: 'page', nextBefore: null } }, // a number where a string is declared
      getterTarget, // a throwing getter
      new Proxy(questionsResponse([questionRecord()]), {}), // a Proxy over a valid-looking envelope
      withProto, // a prototype-polluting own key
      { questions: [], page: { outcome: 'page', nextBefore: null }, constructor: 'polluted' },
    ];
    // The same envelope without the hostility reads, so each refusal is earned.
    const control = recorder(() => listedResponse([]), () => questionsResponse([questionRecord()]));
    expect((await adapter(control.delegate).readQuestions()).outcome).toBe('read');
    for (const response of responses) {
      const { delegate } = recorder(() => listedResponse([]), () => response);
      expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
    }
  });

  it('refuses a sparse questions array as unavailable', async () => {
    const holed: unknown[] = [questionRecord(), questionRecord({ questionId: 'q-2' })];
    expect((await questionsAdapter([...holed]).readQuestions()).outcome).toBe('read');
    delete holed[0];
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse(holed));
    expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
  });

  it('refuses a questions array with enormous length as unavailable', async () => {
    const enormous: unknown[] = [];
    expect((await questionsAdapter([...enormous]).readQuestions()).outcome).toBe('read');
    enormous.length = 1e9;
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse(enormous));
    expect(await adapter(delegate).readQuestions()).toEqual(UNAVAILABLE);
  });
});

/** A record the writer itself accepts: built and validated by the aggregate. */
function storedQuestion(overrides: Partial<OwnerQuestionRecordInput> = {}): OwnerQuestionRecord {
  return OwnerQuestion.fromRecord({
    questionId: 'q-odd',
    revision: 1,
    askedBy: 'fixture-lane',
    title: 'Which base?',
    body: 'Pick the base branch.',
    options: [
      { id: 'approve', label: 'Approve', consequence: 'The lane proceeds.' },
      { id: 'decline', label: 'Decline', consequence: 'The lane stops.' },
    ],
    recommendation: { optionId: 'approve', because: 'Default.' },
    doorKind: 'two-way',
    linkedRequestId: null,
    blocks: [],
    state: 'open',
    askedAt: ASKED_AT,
    expiresAt: null,
    answer: null,
    acknowledgement: null,
    ...overrides,
  }).toRecord();
}

const ANSWERED = {
  state: 'answered' as const,
  answer: {
    shape: 'accept' as const,
    optionId: 'approve',
    text: null,
    reason: null,
    questionRevision: 1,
    answeredVia: 'cli' as const,
    answeredAt: ASKED_AT,
    sessionId: null,
  },
};

function blocksOfCount(count: number): { kind: 'lane'; ref: string }[] {
  return Array.from({ length: count }, (_, index) => ({ kind: 'lane' as const, ref: `r${index}` }));
}

function questionsAdapter(records: readonly unknown[]): OwnerItemsReadAdapter {
  return adapter(recorder(() => listedResponse([]), pagedQuestions([...records])).delegate);
}

async function todoOf(records: readonly unknown[]) {
  const result = await new ReadOwnerTodoUseCase({
    ownerItemsRead: questionsAdapter(records),
    nowIso: () => READ_AT,
  }).readOwnerTodo();
  if (result.outcome !== 'read') throw new Error('unreachable: the to-do read answers read');
  return result.todo;
}

// Assembled at runtime so this file carries no literal the diff check matches.
const PATTERN_ONLY_TITLE = ['antigravity', 'oauth', 'token'].join('-');

describe('a question the writer accepts never makes the read unavailable', () => {
  const neighbours = [storedQuestion({ questionId: 'q-a' }), storedQuestion({ questionId: 'q-b' })];
  const rows: readonly [string, Partial<OwnerQuestionRecordInput>, string][] = [
    ['a title with a line break', { title: 'Which\nbase?' }, 'Owner question'],
    ['a title with a tab', { title: 'Which\tbase?' }, 'Owner question'],
    ['a title with a control character', { title: 'Which\u0007base?' }, 'Owner question'],
    ['a title with a bidi character', { title: 'Which\u202ebase?' }, 'Owner question'],
    ['a title only the diff patterns match', { title: PATTERN_ONLY_TITLE }, 'Owner question'],
    ['more blocks than an owner item takes', { blocks: blocksOfCount(OWNER_ITEM_LIMITS.blocks + 1) }, 'Which base?'],
    ['a thousand blocks', { blocks: blocksOfCount(1_000) }, 'Which base?'],
  ];

  it.each(rows)('reads an open question with %s', async (_name, overrides, shown) => {
    const odd = storedQuestion(overrides);
    const records = [neighbours[0], odd, neighbours[1]];
    const outcome = await questionsAdapter(records).readQuestions();
    if (outcome.outcome !== 'read') throw new Error('the read must answer read');
    expect(outcome.questions.map((question) => question.questionId)).toEqual(['q-a', 'q-odd', 'q-b']);
    expect(outcome.questions[1]).toMatchObject({ title: shown, state: 'open', blocks: odd.blocks });
    const todo = await todoOf(records);
    expect(todo.entries.map((entry) => entry.id).sort()).toEqual(['q-a', 'q-b', 'q-odd']);
    expect(todo.entries.find((entry) => entry.id === 'q-odd')?.subject).toBe(shown);
    if (shown !== odd.title) {
      const title = JSON.stringify(odd.title).slice(1, -1);
      expect(JSON.stringify([outcome, todo])).not.toContain(title);
    }
  });

  it.each(rows)('reads past a closed question with %s', async (_name, overrides) => {
    const records = [neighbours[0], storedQuestion({ ...overrides, ...ANSWERED }), neighbours[1]];
    const todo = await todoOf(records);
    expect(todo.entries.map((entry) => entry.id).sort()).toEqual(['q-a', 'q-b']);
    expect(todo.sources.find((source) => source.source === 'questions')?.status).toBe('read');
  });

  it('refuses more blocks than the writer takes', async () => {
    const record = { ...storedQuestion(), blocks: blocksOfCount(OWNER_QUESTION_MAX_BLOCKS + 1) };
    expect(await questionsAdapter([record]).readQuestions()).toEqual(UNAVAILABLE);
  });

  it('passes a stored question id and block ref on as stored', async () => {
    const record = storedQuestion({ questionId: 'q\nodd', blocks: [{ kind: 'lane', ref: 'r\tx' }] });
    const outcome = await questionsAdapter([record]).readQuestions();
    expect(outcome).toMatchObject({ outcome: 'read', questions: [{ questionId: 'q\nodd', blocks: record.blocks }] });
  });

  it.each([
    ['not a record', 'q-1'],
    ['an unknown key', questionRecord({ extra: true })],
    ['a missing key', { questionId: 'q-1', title: 'Which base?', state: 'open', askedAt: ASKED_AT, blocks: [] }],
    ['a wrong type', questionRecord({ blocks: 'none' })],
    ['an unknown state', questionRecord({ state: 'parked' })],
    ['a bad time', questionRecord({ askedAt: 'yesterday' })],
  ])('still refuses %s', async (_name, record) => {
    expect(await questionsAdapter([record]).readQuestions()).toEqual(UNAVAILABLE);
  });
});

describe('which stored answers close a question', () => {
  const optionOnly = { shape: 'answer', optionId: 'approve', text: null };

  it('closes on an answer that carries only an option and leaves the record out', async () => {
    const fact = { ...MAPPED_QUESTION, answer: { shape: 'answer' as const, hasOption: true, hasText: false } };
    expect(isClosedQuestion({ ...fact, state: 'answered' })).toBe(true);
    const outcome = await questionsAdapter([questionRecord({ state: 'answered', answer: optionOnly })]).readQuestions();
    expect(outcome).toEqual({ outcome: 'read', readAtIso: READ_AT, questions: [] });
  });

  it('keeps an acknowledged record with a reject answer', async () => {
    const reject = { shape: 'reject', optionId: null, text: null };
    const outcome = await questionsAdapter([questionRecord({ state: 'acknowledged', answer: reject })]).readQuestions();
    expect(outcome).toMatchObject({ outcome: 'read', questions: [{ questionId: 'q-1', state: 'acknowledged' }] });
  });

  it('omits a rejected record while returning open neighbours', async () => {
    const outcome = await questionsAdapter([
      questionRecord({ questionId: 'q-open-1', state: 'open' }),
      questionRecord({ questionId: 'q-rejected', state: 'rejected', answer: { shape: 'reject', optionId: null, text: null } }),
      questionRecord({ questionId: 'q-open-2', state: 'open' }),
    ]).readQuestions();
    expect(outcome).toMatchObject({
      outcome: 'read',
      questions: [
        { questionId: 'q-open-1', state: 'open' },
        { questionId: 'q-open-2', state: 'open' },
      ],
    });
  });

  it('keeps an answered record whose answer carries neither option nor text', async () => {
    const empty = { shape: 'answer', optionId: null, text: null };
    const outcome = await questionsAdapter([questionRecord({ state: 'answered', answer: empty })]).readQuestions();
    expect(outcome).toMatchObject({ outcome: 'read', questions: [{ questionId: 'q-1', state: 'answered' }] });
  });
});

describe('asking a question with text that is not plain', () => {
  const NOW = '2026-11-28T12:00:00.000Z';

  function store() {
    const ownerQuestionRepo = new OwnerQuestionRepositoryAdapter();
    const clock = { nowIso: (): string => NOW };
    const ask = new AskOwnerQuestionUseCase({
      ownerQuestionRepo,
      requestRepo: new CoordinationRequestRepositoryAdapter(),
      clock,
    });
    return { ownerQuestionRepo, clock, ask };
  }

  function askRequest(overrides: Partial<AskOwnerQuestionRequest> = {}): AskOwnerQuestionRequest {
    const { questionId, askedBy, title, body, options, recommendation, blocks } = storedQuestion();
    return { questionId, askedBy, title, body, options, recommendation, blocks, doorKind: 'two-way', ...overrides };
  }

  it.each<[string, Partial<AskOwnerQuestionRequest>]>([
    ['a line break in the title', { title: 'Which\nbase?' }],
    ['a tab in the title', { title: 'Which\tbase?' }],
    ['a bidi character in the title', { title: 'Which\u202ebase?' }],
    ['a line separator in the title', { title: 'Which\u2028base?' }],
    ['a control character in the question id', { questionId: 'q\u0007odd' }],
    ['a line break in a block ref', { blocks: [{ kind: 'lane', ref: 'r\nx' }] }],
  ])('refuses %s with a fixed text and stores nothing', async (_name, overrides) => {
    const { ask, ownerQuestionRepo } = store();
    expect(await ask.askOwnerQuestion(askRequest(overrides))).toEqual({
      outcome: 'refused',
      reason: 'OwnerQuestion title, questionId and block refs must not contain control, line break or bidi characters',
    });
    expect(await ownerQuestionRepo.list({})).toEqual([]);
  });

  it('still finds, answers and expires stored questions with such titles', async () => {
    const { ask, ownerQuestionRepo, clock } = store();
    const title = 'Which\nbase?';
    const keyed = storedQuestion({
      title,
      idempotencyKey: 'key-1',
      expiresAt: '2026-12-05T12:00:00.000Z',
      defaultAnswer: { optionId: 'approve', atExpiry: 'escalate' },
    });
    await ownerQuestionRepo.save(keyed, 0);
    await ownerQuestionRepo.save(
      storedQuestion({ questionId: 'q-late', title, expiresAt: '2026-11-03T00:00:00.000Z' }),
      0,
    );
    const again = await ask.askOwnerQuestion(askRequest({ title, idempotencyKey: 'key-1' }));
    expect(again.outcome).toBe('exists');
    const answered = await new AnswerOwnerQuestionUseCase({ ownerQuestionRepo, clock }).answerOwnerQuestion({
      questionId: 'q-odd',
      questionRevision: 1,
      shape: 'accept',
      optionId: 'approve',
      answeredVia: 'cli',
    });
    expect(answered.outcome).toBe('answered');
    await new ExpireOwnerQuestionsUseCase({ ownerQuestionRepo, clock }).expireOwnerQuestions();
    expect((await ownerQuestionRepo.get('q-late'))?.state).toBe('expired');
  });

  it('refuses no park question the conductor raises for its text', async () => {
    const { ask } = store();
    const answers: string[] = [];
    const park = new LaneRunParkNoticeAdapter({
      askOwnerQuestion: async (request: unknown) => {
        const answer = await ask.askOwnerQuestion(request as AskOwnerQuestionRequest);
        answers.push(answer.outcome === 'refused' ? answer.reason : answer.outcome);
        return answer;
      },
    });
    for (const reason of LANE_RUN_PARK_REASONS) {
      await park.askParkQuestion({
        key: `run-01JB0000000000000000000000/r0/park/${reason}`,
        projectId: 'proj',
        workOrderId: 'wo-1',
        runId: 'run-01JB0000000000000000000000',
        reason,
      });
    }
    expect(answers).toContain('asked');
    expect(answers.filter((answer) => answer.includes('control, line break or bidi'))).toEqual([]);
  });
});
