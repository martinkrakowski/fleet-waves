// ReadReaperSummaryUseCase tests.
/**
 * The reaper summary validates its request first, screens both store answers,
 * counts from stored data only and answers with counts and fixed codes.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ReadReaperSummaryUseCase } from '../ReadReaperSummaryUseCase.use-case.js';

const NOW = '2026-12-10T12:00:00.000Z';
const FID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const FID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

function record(kind: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    findingId: FID_1,
    revision: 1,
    state: 'open',
    finding: { schemaVersion: 1, kind, subject: 'wt-0123456789ab' },
    ...overrides,
  };
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'result',
    key: `reaper/wt-0123456789ab/merged-worktree@${FID_1}`,
    outcome: 'completed',
    reasonCode: null,
    recordedAtIso: '2026-12-10T11:00:00.000Z',
    ...overrides,
  };
}

interface Setup {
  readonly findings?: () => unknown;
  readonly journal?: (() => unknown) | null;
}

function setup(options: Setup = {}) {
  const calls = { findings: 0, journal: 0, prefixes: [] as string[] };
  const { findings = async () => [], journal = async () => [] } = options;
  const useCase = new ReadReaperSummaryUseCase({
    findings: {
      listOpenFindings: () => {
        calls.findings += 1;
        return findings() as never;
      },
    },
    journal:
      journal === null
        ? {}
        : {
            listForKeyPrefix: (prefix: string) => {
              calls.journal += 1;
              calls.prefixes.push(prefix);
              return journal() as never;
            },
          },
    isProxy: types.isProxy,
  });
  return { useCase, calls };
}

const read = (options: Setup) => setup(options).useCase.readReaperSummary({ nowIso: NOW });

function summary(
  openMergedWorktreeCount: number,
  openDiskPressureCount: number,
  removed: number,
  unresolved = 0,
) {
  return {
    outcome: 'read',
    store: 'readable',
    summary: {
      openMergedWorktreeCount,
      openDiskPressureCount,
      removed24h: { count: removed, unresolvedCount: unresolved },
    },
  };
}

function unreadable(reason: string) {
  return { outcome: 'read', store: 'unreadable', summary: null, reason };
}

/** Values no store answer or store item may be; `ran` counts any getter or trap that runs. */
function hostileValues(ran: { count: number }): ReadonlyArray<readonly [string, unknown]> {
  const trap = (): never => {
    ran.count += 1;
    throw new Error('trap ran');
  };
  const getter = Object.defineProperty({}, 'finding', { enumerable: true, get: trap });
  const trapped = new Proxy([], { get: trap, getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
  return [
    ['null', null],
    ['undefined', undefined],
    ['a wrong primitive', 7],
    ['a non-iterable', {}],
    ['an array hole', new Array(1)],
    ['an array-like', { length: 1, 0: entry() }],
    ['a getter', getter],
    ['a Proxy', trapped],
    ['an own __proto__ key', JSON.parse('{"__proto__": 1}')],
    ['an own constructor key', { ...entry(), ...record('merged-worktree'), constructor: 1 }],
    ['an own prototype key', { ...entry(), ...record('merged-worktree'), prototype: 1 }],
  ];
}

const HOSTILE_NAMES = hostileValues({ count: 0 }).map(([name]) => name);

function hostile(name: string, ran: { count: number }): unknown {
  return hostileValues(ran).find(([candidate]) => candidate === name)?.[1];
}

describe('ReadReaperSummaryUseCase', () => {
  it('counts the open findings of the two kinds and asks the journal for reaper keys', async () => {
    const { useCase, calls } = setup({
      findings: async () => [
        record('merged-worktree'),
        record('merged-worktree', { findingId: FID_2 }),
        record('disk-pressure'),
        record('orphan-session'),
      ],
      journal: async () => [entry()],
    });
    await expect(useCase.readReaperSummary({ nowIso: NOW })).resolves.toEqual(summary(2, 1, 1));
    await expect(useCase.execute({ nowIso: NOW })).resolves.toEqual(summary(2, 1, 1));
    expect(calls.prefixes).toEqual(['reaper/', 'reaper/']);
  });

  it('throws without dependencies', async () => {
    await expect(new ReadReaperSummaryUseCase().execute({ nowIso: NOW })).rejects.toThrow('Not implemented');
  });

  it('rejects an invalid time without reading a store', async () => {
    const { useCase, calls } = setup();
    for (const nowIso of ['2026-12-10', '2026-02-30T00:00:00Z', 'now', 5, null]) {
      await expect(useCase.execute({ nowIso })).resolves.toEqual({ outcome: 'rejected', reason: 'invalid-time' });
    }
    await expect(useCase.execute({})).resolves.toEqual({ outcome: 'rejected', reason: 'invalid-time' });
    await expect(useCase.execute({ nowIso: undefined })).resolves.toEqual({
      outcome: 'rejected',
      reason: 'invalid-request',
    });
    expect(calls).toEqual({ findings: 0, journal: 0, prefixes: [] });
  });

  it.each([
    ...HOSTILE_NAMES,
    'an enormous length',
    'an extra key',
    'a getter for the time',
  ])('rejects %s as a request without reading a store', async (name) => {
    const ran = { count: 0 };
    const extra: Record<string, unknown> = {
      'an enormous length': new Array(4_000_000_000),
      'an extra key': { nowIso: NOW, limit: 1 },
      'a getter for the time': Object.defineProperty({}, 'nowIso', {
        enumerable: true,
        get: () => {
          ran.count += 1;
          return NOW;
        },
      }),
      'an own __proto__ key': JSON.parse(`{"nowIso": "${NOW}", "__proto__": 1}`),
      'an own constructor key': { nowIso: NOW, constructor: 1 },
      'an own prototype key': { nowIso: NOW, prototype: 1 },
    };
    const { useCase, calls } = setup();
    const result = await useCase.execute(Object.hasOwn(extra, name) ? extra[name] : hostile(name, ran));
    expect(result).toMatchObject({ outcome: 'rejected' });
    expect(ran.count).toBe(0);
    expect(calls).toEqual({ findings: 0, journal: 0, prefixes: [] });
  });

  it('never reports zeros for an unreadable store', async () => {
    const failing = [
      () => Promise.reject(new Error('disk path /x')),
      () => {
        throw new Error('disk path /x');
      },
    ];
    for (const fail of failing) {
      await expect(read({ findings: fail })).resolves.toEqual(unreadable('unreadable'));
      await expect(read({ journal: fail })).resolves.toEqual(unreadable('unreadable'));
    }
    await expect(read({ journal: null })).resolves.toEqual(unreadable('unreadable'));
  });

  it.each(HOSTILE_NAMES)('reports %s as a store answer or item as malformed', async (name) => {
    const ran = { count: 0 };
    // A fresh value for each call, as a store would answer.
    const answers = [() => hostile(name, ran), () => [hostile(name, ran)]];
    // The same value as an entry inside and outside the window.
    for (const recordedAtIso of ['2026-12-10T11:00:00.000Z', '2026-12-01T00:00:00.000Z']) {
      const timed = (): unknown => {
        const value = hostile(name, ran);
        const prototypeKey = name.startsWith('an own ');
        return prototypeKey ? Object.assign(value as object, { recordedAtIso }) : value;
      };
      await expect(read({ journal: () => [entry({ recordedAtIso }), timed()] })).resolves.toEqual(
        unreadable('malformed'),
      );
    }
    for (const answer of answers) {
      await expect(read({ findings: answer })).resolves.toEqual(unreadable('malformed'));
      await expect(read({ journal: answer })).resolves.toEqual(unreadable('malformed'));
    }
    expect(ran.count).toBe(0);
  });

  it.each([
    ['a finding of an unknown schema version', record('merged-worktree', { finding: { schemaVersion: 2, kind: 'merged-worktree' } })],
    ['a finding of an unknown kind', record('other')],
    ['a closed finding', record('merged-worktree', { state: 'closed' })],
    ['a Proxy finding', record('merged-worktree', { finding: new Proxy({}, {}) })],
  ])('reports %s as malformed', async (_name, item) => {
    await expect(read({ findings: async () => [item] })).resolves.toEqual(unreadable('malformed'));
  });

  it.each([
    ['an entry of an unknown kind', entry({ kind: 'other' })],
    ['a result of an unknown outcome', entry({ outcome: 'done' })],
    ['an entry without a zoned time', entry({ recordedAtIso: '2026-12-10' })],
    ['an entry whose key is no reaper key', entry({ key: 'reaper/merged-worktree' })],
  ])('reports %s as malformed', async (_name, item) => {
    await expect(read({ journal: async () => [item] })).resolves.toEqual(unreadable('malformed'));
  });

  it('reads at most 1,000 findings', async () => {
    const findings = (length: number) => async () => new Array(length).fill(record('disk-pressure'));
    await expect(read({ findings: findings(1000) })).resolves.toEqual(summary(0, 1000, 0));
    await expect(read({ findings: findings(1001) })).resolves.toEqual(unreadable('oversized'));
  });

  it('limits the entries of the window and not those of the whole journal', async () => {
    const old = entry({ recordedAtIso: '2026-12-01T00:00:00.000Z' });
    const journal = (inside: number, outside: number) => async () => [
      ...new Array(outside).fill(old),
      ...new Array(inside).fill(entry()),
    ];
    await expect(read({ journal: journal(50_000, 60_000) })).resolves.toEqual(summary(0, 0, 1));
    await expect(read({ journal: journal(50_001, 0) })).resolves.toEqual(unreadable('oversized'));
    await expect(read({ journal: async () => new Array(1_000_001).fill(old) })).resolves.toEqual(
      unreadable('oversized'),
    );
    await expect(read({ journal: () => new Array(4_000_000_000) })).resolves.toEqual(unreadable('oversized'));
  });

  it('refuses an entry without a readable time wherever it stands', async () => {
    const old = entry({ recordedAtIso: '2026-12-01T00:00:00.000Z' });
    for (const recordedAtIso of [undefined, null, 7, '2026-12-01', 'then']) {
      const untimed = entry({ recordedAtIso });
      for (const items of [[untimed], [old, untimed], [untimed, entry()]]) {
        await expect(read({ journal: async () => items })).resolves.toEqual(unreadable('malformed'));
      }
    }
    let ran = 0;
    const getter = Object.defineProperty(entry(), 'recordedAtIso', {
      enumerable: true,
      get: () => {
        ran += 1;
        return NOW;
      },
    });
    await expect(read({ journal: async () => [getter] })).resolves.toEqual(unreadable('malformed'));
    expect(ran).toBe(0);
  });

  it('checks the other fields of an entry only inside the window', async () => {
    for (const fields of [{ outcome: 'done' }, { reasonCode: 7 }, { reasonCode: undefined }]) {
      const outside = entry({ ...fields, recordedAtIso: '2026-12-01T00:00:00.000Z' });
      await expect(read({ journal: async () => [entry(fields)] })).resolves.toEqual(unreadable('malformed'));
      await expect(read({ journal: async () => [outside] })).resolves.toEqual(summary(0, 0, 0));
    }
  });

  /** A result as the reaper writes it, with every field of a journal entry. */
  function written(outcome: string, reasonCode: string | null, overrides: Record<string, unknown> = {}) {
    return entry({
      version: 1,
      entryId: FID_2,
      runId: null,
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome,
      reasonCode,
      detail: null,
      grantId: null,
      state: null,
      ...overrides,
    });
  }

  const journalOf = (...items: Record<string, unknown>[]) => read({ journal: async () => items });

  it('counts a removal that was found done after a crash', async () => {
    const other = { key: `reaper/wt-0123456789ab/merged-worktree@${FID_2}` };
    await expect(journalOf(written('reconciled', null))).resolves.toEqual(summary(0, 0, 1));
    await expect(journalOf(written('completed', null), written('reconciled', null, other))).resolves.toEqual(
      summary(0, 0, 2),
    );
  });

  it('does not count a reconciled result that says the worktree is still there', async () => {
    await expect(journalOf(written('reconciled', 'not-removed'))).resolves.toEqual(summary(0, 0, 0));
  });

  it('reports a removal with an unknown end apart from the removals', async () => {
    const done = { key: `reaper/wt-0123456789ab/merged-worktree@${FID_2}` };
    const unknown = written('ambiguous', 'remove-ambiguous');
    await expect(journalOf(unknown, unknown, written('completed', null, done))).resolves.toEqual(
      summary(0, 0, 1, 1),
    );
    const orphan = { key: `reaper/wt-0123456789ab/orphan-worktree@${FID_1}` };
    await expect(journalOf(written('ambiguous', 'remove-ambiguous', orphan))).resolves.toEqual(summary(0, 0, 0));
  });

  it('an unknown end settled by a later result is no longer unresolved', async () => {
    const unknown = written('ambiguous', 'remove-ambiguous');
    const later = { recordedAtIso: '2026-12-10T11:30:00.000Z' };
    // The settling entry stands first: the time decides, not the place.
    await expect(journalOf(written('reconciled', null, later), unknown)).resolves.toEqual(summary(0, 0, 1));
    await expect(journalOf(written('reconciled', 'not-removed', later), unknown)).resolves.toEqual(
      summary(0, 0, 0),
    );
    // At the same time the later entry decides.
    await expect(journalOf(unknown, written('reconciled', null))).resolves.toEqual(summary(0, 0, 1));
    await expect(journalOf(written('reconciled', null), unknown)).resolves.toEqual(summary(0, 0, 0, 1));
  });

  it('counts only completed removals inside the window', async () => {
    const at = (recordedAtIso: string) => entry({ recordedAtIso });
    const count = async (item: Record<string, unknown>) => read({ journal: async () => [item] });
    await expect(count(at('2026-12-09T12:00:00.000Z'))).resolves.toEqual(summary(0, 0, 1));
    await expect(count(at(NOW))).resolves.toEqual(summary(0, 0, 1));
    for (const excluded of [
      at('2026-12-09T11:59:59.999Z'),
      at('2026-12-10T12:00:00.001Z'),
      entry({ outcome: 'refused' }),
      entry({ outcome: 'reconciled', reasonCode: 'not-removed' }),
      entry({ kind: 'intent', outcome: null }),
      entry({ key: `reaper/wt-0123456789ab/orphan-worktree@${FID_1}` }),
    ]) {
      await expect(count(excluded)).resolves.toEqual(summary(0, 0, 0));
    }
  });

  it('counts a key once', async () => {
    const other = entry({ key: `reaper/wt-0123456789ab/merged-worktree@${FID_2}` });
    await expect(read({ journal: async () => [entry(), entry(), other] })).resolves.toEqual(summary(0, 0, 2));
  });

  it('takes the kind from the key and not from the subject', async () => {
    const item = entry({ key: `reaper/merged-worktree/orphan-session@${FID_1}` });
    await expect(read({ journal: async () => [item] })).resolves.toEqual(summary(0, 0, 0));
  });

  it('returns counts and fixed codes only', async () => {
    const marker = 'marker-text';
    const item = record('merged-worktree', {
      finding: { schemaVersion: 1, kind: 'merged-worktree', subject: marker, message: marker },
    });
    const removal = entry({ key: `reaper/${marker}/merged-worktree@${FID_1}`, detail: marker });
    const results = [
      await read({ findings: async () => [item], journal: async () => [removal] }),
      await read({ findings: () => Promise.reject(new Error(marker)) }),
    ];
    expect(results).toEqual([summary(1, 0, 1), unreadable('unreadable')]);
    expect(JSON.stringify(results)).not.toContain(marker);
  });
});
