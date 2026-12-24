/**
 * A state directory can hold rows written by a build with other checks: an id this build does not
 * know, or a journal line without a check it does know. These cases pin what each reader accepts,
 * what it answers apart and what it still refuses.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DoctorFindingRecord } from '../application/ports/out/FindingsLogPort.out-port.js';
import type { InvariantSnapshotPort } from '../application/ports/out/InvariantSnapshotPort.out-port.js';
import { RunInvariantChecksUseCase } from '../application/use-cases/RunInvariantChecksUseCase.use-case.js';
import type { AdvisoryCondition } from '../domain/advisory-condition.js';
import { INVARIANT_IDS, isUnknownInvariantId, type InvariantResult } from '../domain/invariant-checks.js';
import { AdvisoryStoreAdapter } from '../infrastructure/adapters/AdvisoryStoreAdapter.adapter.js';
import { FindingsLogJsonlAdapter } from '../infrastructure/adapters/FindingsLogJsonlAdapter.adapter.js';
import { INVARIANT_JOURNAL_FILE, InvariantJournalAdapter } from '../infrastructure/adapters/InvariantJournalAdapter.adapter.js';

const NOW = '2026-12-02T12:00:00.000Z';
const SINCE = '2026-12-02T00:00:00.000Z';
const BAD_IDS = ['inv24', 'INV0', 'INV024', 'INV1000', 'INV24 ', 'INV24\n', ''];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'unknown-checks-'));
  mkdirSync(join(dir, 'sentinel'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const journalFile = (): string => join(dir, INVARIANT_JOURNAL_FILE);
const findingsFile = (): string => join(dir, 'sentinel', 'findings.jsonl');
const advisoryFile = (): string => join(dir, 'sentinel', 'advisories.json');

function entry(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, verdict: 'ok', evidence: ['count:1'], observedAt: NOW, ...over };
}

const fullLine = (): Record<string, unknown>[] => INVARIANT_IDS.map((id) => entry(id));

function writeJournal(...lines: unknown[]): void {
  writeFileSync(journalFile(), lines.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join(''));
}

async function readBoth(): Promise<{ recent: readonly (readonly InvariantResult[])[]; last: readonly InvariantResult[] | null }> {
  const journal = new InvariantJournalAdapter({ stateDir: dir });
  const recent = await journal.readRecent(64);
  const last = await journal.readLast();
  if (!recent.ok || !last.ok) throw new Error('journal not read');
  return { recent: recent.runs, last: last.results };
}

describe('isUnknownInvariantId', () => {
  it('is true only for a well formed id that this build does not list', () => {
    expect(['INV20', 'INV99', 'INV999'].map(isUnknownInvariantId)).toEqual([true, true, true]);
    expect([...INVARIANT_IDS, ...BAD_IDS].filter(isUnknownInvariantId)).toEqual([]);
  });

  it('answers false for a value that is not a string without running its code', () => {
    const hostile = {
      toString: (): string => {
        throw new Error('ran');
      },
    };
    const trapped = new Proxy({}, {
      get: () => {
        throw new Error('ran');
      },
    });
    expect([undefined, null, 99, ['INV99'], hostile, trapped, Symbol('INV99')].map(isUnknownInvariantId)).toEqual(Array(7).fill(false));
  });
});

describe('invariant journal written by another build', () => {
  it('a journal line without a check of this build is read and the check is left out', async () => {
    writeJournal(fullLine().filter((e) => e.id !== 'INV2'));
    const { recent, last } = await readBoth();
    const expected = INVARIANT_IDS.filter((id) => id !== 'INV2');
    expect(recent[0].map((r) => r.id)).toEqual(expected);
    expect(last?.map((r) => r.id)).toEqual(expected);
  });

  it('a journal line with an unknown check is read without it', async () => {
    const extra = entry('INV1', { note: 'extra' });
    const raw = `${JSON.stringify(extra).slice(0, -1)},"__proto__":{"verdict":"fail"}}`;
    const rest = fullLine().slice(1).reverse();
    writeJournal(`[${JSON.stringify(entry('INV99', { verdict: 'fail' }))},${rest.map((e) => JSON.stringify(e)).join(',')},${raw}]`);
    const { recent, last } = await readBoth();
    for (const run of [recent[0], last ?? []]) {
      expect(run.map((r) => r.id)).toEqual([...INVARIANT_IDS]);
      expect(Object.keys(run[0])).toEqual(['id', 'verdict', 'evidence', 'observedAt']);
      expect(Object.getPrototypeOf(run[0])).toBe(Object.prototype);
      expect(run[0].verdict).toBe('ok');
    }
  });

  it('accepts 64 entries and refuses 65', async () => {
    const unknown = (count: number) => Array.from({ length: count }, (_, i) => entry(`INV${100 + i}`));
    writeJournal([...fullLine(), ...unknown(64 - INVARIANT_IDS.length)]);
    expect((await readBoth()).recent[0]).toHaveLength(INVARIANT_IDS.length);
    writeJournal([...fullLine(), ...unknown(65 - INVARIANT_IDS.length)]);
    expect(await new InvariantJournalAdapter({ stateDir: dir }).readLast()).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a damaged journal line stays malformed beside lines of another build', async () => {
    const other = [...fullLine().slice(1), entry('INV99')];
    const withEntry = (value: unknown): unknown[] => [...other, value];
    const protoOnly = `{"__proto__":${JSON.stringify(entry('INV98'))}}`;
    const damaged: unknown[] = [
      'not json',
      null,
      7,
      'INV1',
      entry('INV1'),
      [],
      [entry('INV99')],
      withEntry(null),
      withEntry(7),
      withEntry('INV98'),
      withEntry([entry('INV98')]),
      `[${other.map((e) => JSON.stringify(e)).join(',')},${protoOnly}]`,
      withEntry({ verdict: 'ok', evidence: [], observedAt: NOW }),
      withEntry({ id: 'INV98', evidence: [], observedAt: NOW }),
      withEntry(entry('INV98', { id: 98 })),
      ...BAD_IDS.map((id) => withEntry(entry(id))),
      withEntry(entry('INV99')),
      withEntry(entry('INV2')),
      withEntry(entry('INV98', { verdict: 'green' })),
      withEntry(entry('INV98', { observedAt: 'x'.repeat(41) })),
      withEntry(entry('INV98', { evidence: Array(9).fill('a') })),
      withEntry(entry('INV98', { evidence: ['a'.repeat(201)] })),
      withEntry(entry('INV98', { evidence: 'a' })),
    ];
    // The line of another build is read when nothing beside it is damaged.
    writeJournal(other);
    expect((await readBoth()).recent).toHaveLength(1);
    for (const line of damaged) {
      writeJournal(other, line);
      const journal = new InvariantJournalAdapter({ stateDir: dir });
      expect([line, await journal.readRecent(64)]).toEqual([line, { ok: false, reason: 'malformed' }]);
      expect([line, await journal.readLast()]).toEqual([line, { ok: false, reason: 'malformed' }]);
    }
  });

  it('the journal still refuses to append a run that lacks a check', async () => {
    const full = fullLine() as unknown as InvariantResult[];
    const journal = new InvariantJournalAdapter({ stateDir: dir });
    const refused = { ok: false, reason: 'invalid-results' };
    expect(await journal.append(full.slice(1))).toEqual(refused);
    expect(await journal.append([...full.slice(1), entry('INV99') as unknown as InvariantResult])).toEqual(refused);
    expect(await journal.append([...full, entry('INV99') as unknown as InvariantResult])).toEqual(refused);
    expect(existsSync(journalFile())).toBe(false);
    expect(await journal.append(full)).toEqual({ ok: true });
  });
});

/** INV1 reads unknown (its probe is unavailable) and the disk check fails. */
function snapshot(): Record<string, unknown> {
  return {
    gatingStalls: { unavailable: true },
    diskFreeGiB: [{ root: '/a', freeGiB: 1 }],
  };
}

describe('streaks over lines of another build', () => {
  it('a run that lacks a check ends its fail streak and its blind streak', async () => {
    const snapshotPort = { read: async () => ({ ok: true, snapshot: snapshot() }) } as unknown as InvariantSnapshotPort;
    const useCase = new RunInvariantChecksUseCase({ snapshotPort, journalPort: new InvariantJournalAdapter({ stateDir: dir }), isProxy: types.isProxy });
    const request = { nowIso: NOW, deadlineMs: 5000, thresholds: { minFreeDiskGiB: { '/a': 10 } }, blindAfterRuns: 3 };
    const probe = await useCase.runInvariantChecks(request);
    if (probe.outcome !== 'ok') throw new Error('refused');
    const failing = probe.results.find((r) => r.verdict === 'fail')?.id;
    if (failing === undefined) throw new Error('no failing check');
    expect(probe.results[0]).toMatchObject({ id: 'INV1', verdict: 'unknown' });

    const verdictOf = (id: unknown): string => {
      if (id === failing) return 'fail';
      return id === 'INV1' ? 'unknown' : 'ok';
    };
    const older = INVARIANT_IDS.map((id) => entry(id, { verdict: verdictOf(id) }));
    writeJournal(older, older.filter((e) => e.id !== failing && e.id !== 'INV1'), older);
    const result = await useCase.runInvariantChecks(request);
    if (result.outcome !== 'ok') throw new Error('refused');
    expect(result.verdictHistory?.[failing]).toEqual(['fail', 'fail']);
    expect(result.verdictHistory?.INV1).toEqual(['unknown', 'unknown']);
    expect(result.verdictHistory?.INV2).toHaveLength(4);
    expect((result.blind ?? []).map((b) => b.id)).not.toContain('INV1');
  });
});

function condition(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV99',
    state: 'open',
    openedAtIso: NOW,
    lastVerdictAtIso: NOW,
    lastFailAtIso: NOW,
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: 'aaaaaaaaaaaaaaaa',
    lastAskedAtIso: NOW,
    lastAskedSignature: 'bbbbbbbbbbbbbbbb',
    askCount: 2,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...over,
  };
}

const known = (over: Record<string, unknown> = {}): AdvisoryCondition => condition({ invariantId: 'INV1', ...over }) as unknown as AdvisoryCondition;

function writeStore(records: unknown, over: Record<string, unknown> = {}): void {
  writeFileSync(advisoryFile(), JSON.stringify({ schemaVersion: 1, revision: 4, records, ...over }));
}

const storedRecords = (): Record<string, unknown>[] =>
  (JSON.parse(readFileSync(advisoryFile(), 'utf8')) as { records: Record<string, unknown>[] }).records;

describe('advisory store written by another build', () => {
  it('an advisory of an unknown check is loaded apart and kept by a save', async () => {
    writeStore([condition(), known()]);
    const store = new AdvisoryStoreAdapter({ stateDir: dir });
    expect(await store.load()).toEqual({ outcome: 'loaded', records: [known()], unknownCheckRecords: [condition()], revision: 4 });

    // Another writer changes the record after the load: the save keeps what it reads under the lock.
    writeStore([condition({ askCount: 3 }), known()]);
    expect(await store.save([known({ consecutiveFails: 4 })], 4)).toEqual({ outcome: 'saved', revision: 5 });
    expect(storedRecords()).toEqual([known({ consecutiveFails: 4 }), condition({ askCount: 3 })]);
    expect(Object.keys(storedRecords()[1])).toEqual(Object.keys(condition()));

    expect(await store.save([], 5)).toEqual({ outcome: 'saved', revision: 6 });
    expect(storedRecords()).toEqual([condition({ askCount: 3 })]);

    const before = readFileSync(advisoryFile(), 'utf8');
    expect(await store.save([condition() as unknown as AdvisoryCondition], 6)).toEqual({ outcome: 'refused', reasonCode: 'invalid-records' });
    expect(readFileSync(advisoryFile(), 'utf8')).toBe(before);
  });

  it('a damaged advisory of an unknown check makes the store unreadable', async () => {
    const missing = condition();
    delete missing.askCount;
    const protoKey = `${JSON.stringify(condition()).slice(0, -1)},"__proto__":{}}`;
    const damaged: unknown[] = [
      null,
      7,
      'INV99',
      [condition()],
      missing,
      condition({ invariantId: 99 }),
      ...BAD_IDS.map((invariantId) => condition({ invariantId })),
      condition({ state: 'closed' }),
      condition({ openedAtIso: 'yesterday' }),
      condition({ askCount: -1 }),
      condition({ materialSignature: 'short' }),
      condition({ extra: 1 }),
    ];
    const texts = [
      ...damaged.map((record) => JSON.stringify([known(), record])),
      `[${JSON.stringify(known())},${protoKey}]`,
      `[${JSON.stringify(known())},${protoKey.replace('"__proto__":{}', '"__proto__":null')}]`,
      JSON.stringify(condition()),
    ];
    const store = new AdvisoryStoreAdapter({ stateDir: dir });
    writeStore([known(), condition()]);
    expect((await store.load()).outcome).toBe('loaded');
    for (const records of texts) {
      const text = `{"schemaVersion":1,"revision":4,"records":${records}}`;
      writeFileSync(advisoryFile(), text);
      expect([records, await store.load()]).toEqual([records, { outcome: 'unreadable', reasonCode: 'invalid-records' }]);
      expect(await store.save([known()], 4)).toEqual({ outcome: 'refused', reasonCode: 'invalid-records' });
      expect(readFileSync(advisoryFile(), 'utf8')).toBe(text);
    }
    writeStore([condition(), condition()]);
    expect(await store.load()).toEqual({ outcome: 'unreadable', reasonCode: 'duplicate-record' });
    writeStore([condition()], { schemaVersion: 2 });
    expect(await store.load()).toEqual({ outcome: 'unknown-version', reasonCode: 'unknown-schema-version' });
  });

  it('advisories of unknown checks count for the record limit', async () => {
    const store = new AdvisoryStoreAdapter({ stateDir: dir, maxRecords: 2 });
    writeStore([known(), condition(), condition({ invariantId: 'INV98' })]);
    expect(await store.load()).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-records' });

    writeStore([condition()]);
    const before = readFileSync(advisoryFile(), 'utf8');
    expect(await store.save([known(), known({ invariantId: 'INV2' })], 4)).toEqual({ outcome: 'refused', reasonCode: 'invalid-records' });
    expect(readFileSync(advisoryFile(), 'utf8')).toBe(before);
    expect(await store.save([known()], 4)).toEqual({ outcome: 'saved', revision: 5 });
    expect(storedRecords()).toHaveLength(2);

    // The byte limit: the caller's records alone would fit, not together with the kept one.
    writeStore([condition()]);
    const kept = readFileSync(advisoryFile(), 'utf8');
    const maxBytes = Math.ceil(JSON.stringify(known(), null, 2).length * 1.8);
    const small = new AdvisoryStoreAdapter({ stateDir: dir, maxBytes });
    expect(await small.save([known()], 4)).toEqual({ outcome: 'refused', reasonCode: 'file-too-large' });
    expect(readFileSync(advisoryFile(), 'utf8')).toBe(kept);
  });
});

function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    invariantId: 'INV1',
    evidenceDigest: 'abcdef0123456789',
    recordedAtIso: NOW,
    category: 'stalled-gate',
    confidence: 0.7,
    action: 'DA-resume',
    summary: 'Gating runs have no job.',
    escalated: false,
    reasonCode: null,
    model: null,
    promptVersion: null,
    ...over,
  };
}

const unknownFinding = (over: Record<string, unknown> = {}): Record<string, unknown> => finding({ invariantId: 'INV99', ...over });
const appendable = (over: Record<string, unknown> = {}): DoctorFindingRecord => finding(over) as unknown as DoctorFindingRecord;

function writeFindings(...rows: unknown[]): string {
  const text = rows.map((row) => `${typeof row === 'string' ? row : JSON.stringify(row)}\n`).join('');
  writeFileSync(findingsFile(), text);
  return text;
}

describe('findings log written by another build', () => {
  it('findings of an unknown check are listed apart and new findings are appended after them', async () => {
    const old = '2026-12-01T12:00:00.000Z';
    const text = writeFindings(finding(), unknownFinding(), unknownFinding({ recordedAtIso: old }));
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.listRecentFindings({ sinceIso: SINCE })).toEqual({ outcome: 'listed', findings: [finding()], unknownCheckFindings: [unknownFinding()] });
    expect(await log.appendFinding(appendable({ invariantId: 'INV99' }))).toEqual({ outcome: 'refused', reasonCode: 'invalid-record' });
    expect(await log.appendFinding(appendable({ invariantId: 'INV2' }))).toEqual({ outcome: 'appended' });
    expect(readFileSync(findingsFile(), 'utf8')).toBe(`${text}${JSON.stringify(finding({ invariantId: 'INV2' }))}\n`);

    writeFindings(finding(), unknownFinding({ recordedAtIso: old }));
    expect(await log.listRecentFindings({ sinceIso: SINCE })).toStrictEqual({ outcome: 'listed', findings: [finding()] });
  });

  it('a rotation keeps a recent finding of an unknown check', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxLines: 2, retainMinutes: 30 });
    const old = '2026-12-02T09:00:00.000Z';
    const text = writeFindings(finding({ recordedAtIso: old }), unknownFinding());
    expect(await log.appendFinding(appendable({ recordedAtIso: '2026-12-02T12:01:00.000Z' }))).toEqual({ outcome: 'appended' });
    expect(readFileSync(`${findingsFile()}.1`, 'utf8')).toBe(text);
    expect(await log.appendFinding(appendable({ recordedAtIso: '2026-12-02T12:02:00.000Z' }))).toEqual({ outcome: 'appended' });
    expect(await log.appendFinding(appendable({ recordedAtIso: '2026-12-02T12:03:00.000Z' }))).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
    expect(readFileSync(`${findingsFile()}.1`, 'utf8')).toBe(text);
  });

  it('counts rows of unknown checks towards the line limit', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxLines: 2 });
    writeFindings(unknownFinding(), unknownFinding({ invariantId: 'INV98' }));
    expect(await log.appendFinding(appendable())).toEqual({ outcome: 'appended' });
    expect(existsSync(`${findingsFile()}.1`)).toBe(true);
    const listed = await log.listRecentFindings({ sinceIso: SINCE });
    expect(listed.outcome === 'listed' && [listed.findings.length, listed.unknownCheckFindings?.length]).toEqual([1, 2]);
  });

  it('a damaged finding of an unknown check makes the log unreadable and is not appended over', async () => {
    const missing = unknownFinding();
    delete missing.summary;
    const secret = `sk-${'a1B2c3D4'.repeat(4)}`;
    const damaged: unknown[] = [
      'null',
      7,
      '"INV99"',
      [unknownFinding()],
      missing,
      unknownFinding({ invariantId: 99 }),
      ...BAD_IDS.map((invariantId) => unknownFinding({ invariantId })),
      `${JSON.stringify(unknownFinding()).slice(0, -1)},"__proto__":{}}`,
      `${JSON.stringify(unknownFinding()).slice(0, -1)},"__proto__":null}`,
      unknownFinding({ extra: 1 }),
      unknownFinding({ summary: secret }),
      unknownFinding({ summary: ['x'] }),
      unknownFinding({ category: '' }),
      unknownFinding({ action: 'DA-other' }),
      unknownFinding({ evidenceDigest: 'xyz' }),
      unknownFinding({ reasonCode: 'Not A Code' }),
    ];
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    writeFindings(finding(), unknownFinding());
    expect((await log.listRecentFindings({ sinceIso: SINCE })).outcome).toBe('listed');
    for (const row of damaged) {
      const text = writeFindings(finding(), row);
      expect([row, await log.listRecentFindings({ sinceIso: SINCE })]).toEqual([row, { outcome: 'unreadable', reasonCode: 'malformed-row' }]);
      expect(await log.appendFinding(appendable())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
      expect(readFileSync(findingsFile(), 'utf8')).toBe(text);
    }
  });
});
