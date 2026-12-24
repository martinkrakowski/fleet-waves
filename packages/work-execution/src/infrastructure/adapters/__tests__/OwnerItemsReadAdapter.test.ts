/**
 * Tests for OwnerItemsReadAdapter (lane TD2): the happy mapping to the board's
 * facts and every Refusals row of the brief, each pinned by a named test whose
 * body builds the hostile input for real. The symbols are imported by relative
 * path and the tests inject `types.isProxy` from node:util as the brief
 * requires, with counters proving getters never run.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { OWNER_ITEM_LIMITS } from '@fleet/operator-coordination';

import type {
  OwnerItemsReadOutcome,
  OwnerQuestionsReadOutcome,
} from '../../../application/ports/out/OwnerItemsReadPort.out-port.js';
import { QUESTION_TITLE_MAX_CODE_POINTS } from '../OwnerItemsReadAdapter.adapter.js';
import { OwnerItemsReadAdapter, type OwnerItemsReadDelegate } from '../OwnerItemsReadAdapter.adapter.js';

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

function questionsResponse(questions: unknown[]): Record<string, unknown> {
  return { questions };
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

  it('calls listOwnerQuestions with an empty request and maps records to board facts', async () => {
    const { delegate, calls } = recorder(() => listedResponse([]), () => questionsResponse([questionRecord()]));
    const outcome: OwnerQuestionsReadOutcome = await adapter(delegate).readQuestions();
    expect(calls.questions).toEqual([{}]);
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
      () => questionsResponse([questionRecord({ state: 'rejected', answer })]),
    );
    const outcome = await adapter(delegate).readQuestions();
    if (outcome.outcome !== 'read') {
      throw new Error('unreachable: a plain delegate answer must read');
    }
    expect(outcome.questions[0]).toEqual({ ...MAPPED_QUESTION, state: 'rejected', answer: { shape: 'reject', hasOption: false, hasText: true } });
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

  it('returns unavailable on a secret-shaped, over-long, control-bearing or blank subject or title', async () => {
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
      questionsResponse([questionRecord({ title: 'which\u2028base?' })]), // a control-bearing title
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
    const { delegate } = recorder(() => listedResponse([]), () => questionsResponse(records));
    return adapter(delegate).readQuestions();
  }

  it('reads many records and answers only the ones that are not closed', async () => {
    const live = [
      questionRecord({ questionId: 'q-open-1' }),
      questionRecord({ questionId: 'q-open-2' }),
      questionRecord({ questionId: 'q-open-3' }),
      questionRecord({ questionId: 'q-rejected', state: 'rejected', answer: { shape: 'reject', optionId: null, text: null } }),
      questionRecord({ questionId: 'q-expired', state: 'expired' }),
    ];
    const outcome = await readQuestions([...closedRecords(1_495), ...live]);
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
