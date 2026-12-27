import { types } from 'node:util';

import { createCodec, type RootCodecSchema } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import type {
  OrchestratorTickRecord,
} from '../../ports/out/OrchestratorTickJournalPort.out-port.js';
import {
  createOrchestratorTicksQueryCodec,
  ReadOrchestratorTicksUseCase,
  type OrchestratorTickReadJournal,
} from '../ReadOrchestratorTicksUseCase.use-case.js';

const HOSTILE = 'MARK-' + 'HOSTILE-INPUT';
const SECRET = ['sk', '-', 'a'.repeat(24)].join('');
const REDACTED = '[withheld: credential-shaped text]';
const ID_A = 'tick-' + 'A'.repeat(26);
const ID_B = 'tick-' + 'A'.repeat(25) + 'B';
const ID_C = 'tick-' + 'A'.repeat(25) + 'C';
const START = '2026-12-19T10:00:00.000Z';
const isProxy = (value: unknown): boolean => types.isProxy(value);
const QUERY_CODEC = createOrchestratorTicksQueryCodec(isProxy);

interface FakeJournalOptions {
  readonly records?: readonly OrchestratorTickRecord[];
  readonly onList?: (query: { limit: number }) => void;
  readonly onGet?: (tickId: string) => void;
  readonly listThrows?: boolean;
  readonly getThrows?: boolean;
  readonly skippedMalformedLines?: number;
}

function fakeJournal(options: FakeJournalOptions = {}): OrchestratorTickReadJournal {
  const records = options.records ?? [];
  const skippedMalformedLines = options.skippedMalformedLines ?? 0;
  return {
    listWithDiagnostics: async (query) => {
      options.onList?.(query);
      if (options.listThrows) {
        throw new Error(`MARK-JOURNAL-IO ${HOSTILE}`);
      }
      return { records: records.slice(0, query.limit), skippedMalformedLines };
    },
    getWithDiagnostics: async (tickId) => {
      options.onGet?.(tickId);
      if (options.getThrows) {
        throw new Error(`MARK-JOURNAL-IO ${HOSTILE}`);
      }
      return { record: records.find((record) => record.tickId === tickId) ?? null, skippedMalformedLines };
    },
  };
}

function tick(overrides: Partial<OrchestratorTickRecord> = {}): OrchestratorTickRecord {
  return {
    tickId: ID_A,
    startedAt: START,
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: 'a'.repeat(64),
    snapshotBytes: 1_024,
    seatId: 'seat-a',
    outcome: 'no-op',
    reasoning: 'plain reasoning text',
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

function summaryOf(record: OrchestratorTickRecord) {
  return {
    tickId: record.tickId,
    startedAt: record.startedAt,
    modeConfigured: record.modeConfigured,
    modeApplied: record.modeApplied,
    outcome: record.outcome,
    snapshotHash: record.snapshotHash,
    snapshotBytes: record.snapshotBytes,
    seatId: record.seatId,
    appliedFor: record.appliedFor,
  };
}

describe('ReadOrchestratorTicksUseCase', () => {
  it('lists the newest tick summaries without reasoning', async () => {
    const newest = tick({
      tickId: ID_C,
      startedAt: '2026-12-19T12:00:00.000Z',
      outcome: 'proposed',
      reasoning: `reason ${SECRET} newest`,
    });
    const middle = tick({
      tickId: ID_B,
      startedAt: '2026-12-19T11:00:00.000Z',
      outcome: 'no-op',
      reasoning: 'reason middle',
    });
    const oldest = tick({
      tickId: ID_A,
      startedAt: START,
      outcome: 'failed',
      reasoning: 'reason oldest',
    });
    const calls: Array<{ limit: number }> = [];
    const useCase = new ReadOrchestratorTicksUseCase({
      isProxy,
      journal: fakeJournal({ records: [newest, middle, oldest], onList: (query) => calls.push(query) }),
    });

    const all = await useCase.execute({});
    expect(all).toEqual({
      outcome: 'ok',
      kind: 'list',
      summaries: [summaryOf(newest), summaryOf(middle), summaryOf(oldest)],
      complete: true,
    });
    expect(calls).toEqual([{ limit: 50 }]);
    expect(JSON.stringify(all)).not.toContain('reasoning');
    expect(JSON.stringify(all)).not.toContain('reason ');
    expect(JSON.stringify(all)).not.toContain(SECRET);

    const bounded = await useCase.execute({ limit: '2' });
    expect(bounded).toEqual({
      outcome: 'ok',
      kind: 'list',
      summaries: [summaryOf(newest), summaryOf(middle)],
      complete: true,
    });
    expect(calls).toEqual([{ limit: 50 }, { limit: 2 }]);
  });

  it('returns one tick with its redacted reasoning by id', async () => {
    const record = tick({
      tickId: ID_B,
      outcome: 'proposed',
      reasoning: `consider ${SECRET} then act`,
      appliedFor: '2026-12-19T11:00:00.000Z',
    });
    const gets: string[] = [];
    const useCase = new ReadOrchestratorTicksUseCase({
      isProxy,
      journal: fakeJournal({ records: [record], onGet: (id) => gets.push(id) }),
    });

    const one = await useCase.execute({ id: ID_B });
    expect(gets).toEqual([ID_B]);
    expect(one).toEqual({
      outcome: 'ok',
      kind: 'tick',
      tick: { ...record, reasoning: `consider ${REDACTED} then act` },
      complete: true,
    });
    expect(JSON.stringify(one)).not.toContain(SECRET);

    const missing = await useCase.execute({ id: ID_C });
    expect(missing).toEqual({ outcome: 'not-found', complete: true });
    expect(gets).toEqual([ID_B, ID_C]);
  });

  it('marks a list, a found tick and a missing tick as not complete when journal lines were skipped', async () => {
    const useCase = new ReadOrchestratorTicksUseCase({
      isProxy,
      journal: fakeJournal({ records: [tick()], skippedMalformedLines: 1 }),
    });
    expect(await useCase.execute({})).toEqual({
      outcome: 'ok',
      kind: 'list',
      summaries: [summaryOf(tick())],
      complete: false,
    });
    expect(await useCase.execute({ id: ID_C })).toEqual({ outcome: 'not-found', complete: false });
    expect(await useCase.execute({ id: ID_A })).toEqual({
      outcome: 'ok',
      kind: 'tick',
      tick: tick(),
      complete: false,
    });
  });

  it('refuses a malformed id, limit or unknown key without echoing input', async () => {
    let reads = 0;
    const useCase = new ReadOrchestratorTicksUseCase({
      isProxy,
      journal: fakeJournal({
        records: [tick()],
        onList: () => {
          reads += 1;
        },
        onGet: () => {
          reads += 1;
        },
      }),
    });
    const invalid: unknown[] = [
      { id: `tick-${HOSTILE}` },
      { id: 'tick-' + 'a'.repeat(26) },
      { id: 'tick-' + 'A'.repeat(60) },
      { id: '' },
      { limit: '0' },
      { limit: '101' },
      { limit: '1'.repeat(20) },
      { limit: 'abc' },
      { limit: '' },
      { id: ID_A, limit: '2' },
      { [HOSTILE]: '1' },
      { ['__proto__']: 'x' },
      { constructor: 'x' },
      { prototype: 'x' },
      { id: 123 },
      { limit: 10 },
      { limit: ['2'] },
      { 0: 'x', length: 1 },
      null,
      [],
      HOSTILE,
    ];
    for (const input of invalid) {
      const result = await useCase.execute(input);
      expect(result, String(JSON.stringify(input))).toEqual({
        outcome: 'unknown',
        reason: 'invalid-request',
      });
      expect(JSON.stringify(result)).not.toContain(HOSTILE);
    }
    expect(reads).toBe(0);
  });

  it('answers absent when no durable journal is configured', async () => {
    const cases = [
      new ReadOrchestratorTicksUseCase({ isProxy, journal: null }),
      new ReadOrchestratorTicksUseCase(),
    ];
    for (const useCase of cases) {
      expect(await useCase.execute({})).toEqual({ outcome: 'absent' });
      expect(await useCase.execute({ id: ID_A })).toEqual({ outcome: 'absent' });
    }
  });

  it('answers unknown with io when the journal cannot be read', async () => {
    for (const options of [{ listThrows: true }, { getThrows: true }]) {
      const useCase = new ReadOrchestratorTicksUseCase({
        isProxy,
        journal: fakeJournal({ records: [tick()], ...options }),
      });
      const result = await useCase.execute(options.getThrows ? { id: ID_A } : {});
      expect(result).toEqual({ outcome: 'unknown', reason: 'io' });
      expect(JSON.stringify(result)).not.toContain(HOSTILE);
    }
  });
});

/**
 * Hostile input is decoded once, at this boundary, through one `createCodec`
 * schema. Every refusal below is a typed result (`DecodeResult`, never a thrown
 * named error); no later read observes raw query text.
 */
describe('hostile input at the query boundary', () => {
  it('bounded bytes: over-long id and limit are refused by a typed result before pattern parsing', () => {
    expect(QUERY_CODEC.decode({ id: 'tick-' + 'A'.repeat(40) })).toEqual({
      ok: false,
      reason: 'out-of-bounds',
      path: 'id',
    });
    expect(QUERY_CODEC.decode({ limit: '10'.repeat(4) })).toEqual({
      ok: false,
      reason: 'out-of-bounds',
      path: 'limit',
    });
  });

  it('schema validation: unparsable text, a missing field, a null and a wrong type are typed refusals', () => {
    expect(QUERY_CODEC.decode({ id: 'tick-short' })).toEqual({
      ok: false,
      reason: 'pattern-mismatch',
      path: 'id',
    });
    // The ticks query has no required field (no query lists); a required-field
    // schema pins the codec's missing-field refusal as a typed result.
    const required = createCodec('test.required', {
      kind: 'object',
      exact: true,
      fields: { id: { kind: 'string', maxLength: 31 } },
    } as const satisfies RootCodecSchema, { isProxy: types.isProxy });
    expect(required.decode({})).toEqual({ ok: false, reason: 'missing-key', path: 'id' });
    expect(QUERY_CODEC.decode(null)).toEqual({
      ok: false,
      reason: 'wrong-type',
      path: null,
    });
    expect(QUERY_CODEC.decode({ limit: 5 })).toEqual({
      ok: false,
      reason: 'wrong-type',
      path: 'limit',
    });
  });

  it('exact keys: an unknown key is a typed refusal', () => {
    expect(QUERY_CODEC.decode({ [HOSTILE]: '1' })).toEqual({
      ok: false,
      reason: 'unknown-key',
      path: null,
    });
  });

  it('reserved keys: __proto__, constructor and prototype are typed refusals', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(QUERY_CODEC.decode({ [key]: 'x' })).toEqual({
        ok: false,
        reason: 'reserved-key',
        path: null,
      });
    }
  });

  it('an array-like object where an array is declared is a typed refusal', () => {
    // The ticks query declares no array; a local array schema pins the codec's
    // refusal of an array-like object as a typed result.
    const arrayCodec = createCodec('test.array', {
      kind: 'object',
      exact: true,
      fields: {
        items: { kind: 'array', items: { kind: 'string', maxLength: 8 }, maxItems: 2 },
      },
    } as const satisfies RootCodecSchema, { isProxy: types.isProxy });
    expect(arrayCodec.decode({ items: { 0: 'a', length: 1 } })).toEqual({
      ok: false,
      reason: 'wrong-type',
      path: 'items',
    });
  });
});
