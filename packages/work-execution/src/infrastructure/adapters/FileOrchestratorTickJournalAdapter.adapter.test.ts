import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  OrchestratorTickActionRecord,
  OrchestratorTickRecord,
} from '../../application/ports/out/OrchestratorTickJournalPort.out-port.js';
import {
  FileOrchestratorTickJournalAdapter,
  ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES,
  ORCHESTRATOR_TICK_LIST_MAX,
  ORCHESTRATOR_TICK_RECORD_MAX_BYTES,
  OrchestratorTickJournalLimitError,
  OrchestratorTickJournalUnreadableError,
  ORCHESTRATOR_TICK_REDACTION_MARKER,
  ORCHESTRATOR_TICK_SCAN_MAX_FILES,
} from './FileOrchestratorTickJournalAdapter.adapter.js';

const JOURNAL_DIRECTORY = 'orchestrator-ticks';
const DAY_FILE = 'ticks-2026-12-18.jsonl';
const NEXT_DAY_FILE = 'ticks-2026-12-19.jsonl';

const tempDirectories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'fleet-orchestrator-ticks-'));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function tickId(last = 'A'): string {
  return `tick-${'A'.repeat(25)}${last}`;
}

function tick(
  overrides: Partial<OrchestratorTickRecord> = {},
): OrchestratorTickRecord {
  return {
    tickId: tickId(),
    startedAt: '2026-12-18T10:00:00.000Z',
    modeConfigured: 'shadow',
    modeApplied: 'shadow',
    snapshotHash: 'a'.repeat(64),
    snapshotBytes: 1_024,
    seatId: 'seat-a',
    outcome: 'no-op',
    reasoning: 'The snapshot needs no change.',
    proposals: [],
    verdicts: [],
    actions: [],
    usage: null,
    appliedFor: null,
    ...overrides,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const MINIMUM_BUDGET = ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1;

/** A valid record of about 6.5 MB (fifty proposals of two 64 KB texts), so a few of them reach a 32 MiB budget. */
function largeTick(last: string, startedAt: string): OrchestratorTickRecord {
  return tick({
    tickId: tickId(last),
    startedAt,
    proposals: Array.from({ length: 50 }, () => ({
      kind: 'dispatch',
      lane: 'l'.repeat(65_535),
      reason: 'r'.repeat(65_535),
    })),
  });
}

const LARGE_LINE_TIME = '2000-01-01T00:00:00.000Z';
let largeLineBase: string | null = null;

/**
 * The stored line of `largeTick(last, startedAt)`, made by editing the two changing fields of one
 * cached serialisation instead of serialising about 6.5 MB again for every record. The result is
 * byte for byte the line `line(largeTick(last, startedAt))` would be.
 */
function largeLine(last: string, startedAt: string): string {
  largeLineBase ??= line(largeTick('A', LARGE_LINE_TIME));
  return largeLineBase.replace(tickId('A'), tickId(last)).replace(LARGE_LINE_TIME, startedAt);
}

function line(record: OrchestratorTickRecord): string {
  return `${JSON.stringify(record)}\n`;
}

describe('FileOrchestratorTickJournalAdapter', () => {
  it('appends one line per tick and reads it back newest first', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const older = tick({
      tickId: tickId('A'),
      startedAt: '2026-12-18T09:00:00.000Z',
    });
    const newer = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    const nextDay = tick({
      tickId: tickId('C'),
      startedAt: '2026-12-19T00:30:00.000Z',
    });

    expect(await adapter.append(older)).toEqual({ ok: true });
    expect(await adapter.append(newer)).toEqual({ ok: true });
    expect(await adapter.append(nextDay)).toEqual({ ok: true });

    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    const dayFile = join(journalDirectory, DAY_FILE);
    const nextDayFile = join(journalDirectory, NEXT_DAY_FILE);
    const contents = await readFile(dayFile, 'utf8');
    expect(contents.endsWith('\n')).toBe(true);
    expect(contents.split('\n').filter((line) => line.length > 0)).toHaveLength(
      2,
    );
    expect((await readFile(nextDayFile, 'utf8')).split('\n')).toHaveLength(2);
    expect((await stat(journalDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(dayFile)).mode & 0o777).toBe(0o600);
    expect((await stat(nextDayFile)).mode & 0o777).toBe(0o600);

    expect(await adapter.list({ limit: 10 })).toEqual([nextDay, newer, older]);
    expect(await adapter.list({ since: newer.startedAt, limit: 10 })).toEqual([
      nextDay,
      newer,
    ]);
    expect(await adapter.list({ limit: 1 })).toEqual([nextDay]);
    expect(await adapter.get(nextDay.tickId)).toEqual(nextDay);
    expect(await adapter.get(newer.tickId)).toEqual(newer);
    expect(await adapter.get(older.tickId)).toEqual(older);
  });

  it('accepts the snapshot source page size and refuses a larger or invalid limit instead of cutting', async () => {
    const adapter = new FileOrchestratorTickJournalAdapter();
    expect(ORCHESTRATOR_TICK_LIST_MAX).toBe(4_096);
    for (let index = 0; index < 3; index += 1) {
      expect(await adapter.append(tick({ tickId: tickId(String.fromCharCode(65 + index)) }))).toEqual({ ok: true });
    }
    expect(await adapter.list({ limit: ORCHESTRATOR_TICK_LIST_MAX })).toHaveLength(3);
    expect(await adapter.list({ limit: 2 })).toHaveLength(2);
    expect(await adapter.list({ limit: 0 })).toEqual([]);
    for (const limit of [ORCHESTRATOR_TICK_LIST_MAX + 1, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const error = await adapter.list({ limit }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OrchestratorTickJournalLimitError);
    }
    expect(
      ((await adapter.list({ limit: ORCHESTRATOR_TICK_LIST_MAX + 1 }).catch((e: unknown) => e)) as OrchestratorTickJournalLimitError).reason,
    ).toBe('limit-too-large');
  });

  /** One file: six large old records (about 39 MB), then three small new ones. */
  async function writeLargeOldThenSmall(): Promise<{
    stateDir: string;
    journalDirectory: string;
    small: OrchestratorTickRecord[];
  }> {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const largeOld = Array.from({ length: 6 }, (_, index) =>
      largeLine(String.fromCharCode(65 + index), `2026-12-18T08:0${index}:00.000Z`),
    );
    const small = Array.from({ length: 3 }, (_, index) =>
      tick({ tickId: tickId(String.fromCharCode(80 + index)), startedAt: `2026-12-18T10:0${index}:00.000Z` }),
    );
    await writeFile(join(journalDirectory, DAY_FILE), [...largeOld, ...small.map(line)].join(''), 'utf8');
    return { stateDir, journalDirectory, small };
  }

  // The next three tests were one test that wrote the 39 MB file and scanned it twice; each now
  // does one scan, so none of them is near the 5 s limit on a loaded runner. The assertions are
  // unchanged.
  it('counts the byte budget over the chosen page only: old large records do not reject a page of newer small ones', async () => {
    const { stateDir, small } = await writeLargeOldThenSmall();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, listOutputMaxBytes: MINIMUM_BUDGET });

    const newest = await adapter.list({ limit: 3 });
    expect(newest.map((record) => record.tickId)).toEqual([small[2], small[1], small[0]].map((record) => record.tickId));
  });

  it('counts the byte budget over the chosen page only: the page that includes the large records is too big, and says so', async () => {
    const { stateDir } = await writeLargeOldThenSmall();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, listOutputMaxBytes: MINIMUM_BUDGET });

    const error = await adapter.list({ limit: 9 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OrchestratorTickJournalLimitError);
    expect((error as OrchestratorTickJournalLimitError).reason).toBe('output-too-large');
  });

  it('counts the byte budget over the chosen page only: limit 1 always makes progress, even for a large record', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    await writeFile(join(journalDirectory, DAY_FILE), largeLine('A', '2026-12-18T08:00:00.000Z'), 'utf8');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, listOutputMaxBytes: MINIMUM_BUDGET });
    expect(await adapter.list({ limit: 1 })).toHaveLength(1);
  });

  it('chooses the page newest file first: a full page never reads an older file', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const largeOld = Array.from({ length: 6 }, (_, index) =>
      largeLine(String.fromCharCode(65 + index), `2026-12-17T08:0${index}:00.000Z`),
    );
    const small = Array.from({ length: 3 }, (_, index) =>
      tick({ tickId: tickId(String.fromCharCode(80 + index)), startedAt: `2026-12-18T10:0${index}:00.000Z` }),
    );
    await writeFile(join(journalDirectory, 'ticks-2026-12-17.jsonl'), largeOld.join(''), 'utf8');
    await writeFile(join(journalDirectory, DAY_FILE), small.map(line).join(''), 'utf8');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, listOutputMaxBytes: MINIMUM_BUDGET });

    expect((await adapter.list({ limit: 3 })).map((record) => record.tickId)).toEqual(
      [small[2], small[1], small[0]].map((record) => record.tickId),
    );
    // `since` ends the scan at the first file older than it.
    expect(await adapter.list({ since: '2026-12-18T00:00:00.000Z', limit: 100 })).toHaveLength(3);
    // The older file is not read while the page is full, so even foreign content there cannot break the page.
    await writeFile(join(journalDirectory, 'ticks-2026-12-17.jsonl'), 'foreign\n', 'utf8');
    expect(await adapter.list({ limit: 3 })).toHaveLength(3);
    expect(await adapter.get(small[0].tickId)).toEqual(small[0]);
    await expect(adapter.list({ limit: 4 })).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    // Across two files the large records still count once the page reaches them.
    await writeFile(join(journalDirectory, 'ticks-2026-12-17.jsonl'), largeOld.join(''), 'utf8');
    const error = await adapter.list({ limit: 9 }).catch((caught: unknown) => caught);
    expect((error as OrchestratorTickJournalLimitError).reason).toBe('output-too-large');
  });

  it('counts the stored bytes of a line, whitespace included, not those of its re-serialisation', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const padded = (record: OrchestratorTickRecord): string =>
      `${JSON.stringify(record).replace('{', `{${' '.repeat(20_000_000)}`)}\n`;
    const first = tick({ tickId: tickId('A'), startedAt: '2026-12-18T09:00:00.000Z' });
    const second = tick({ tickId: tickId('B'), startedAt: '2026-12-18T10:00:00.000Z' });
    await writeFile(join(journalDirectory, DAY_FILE), padded(first) + padded(second), 'utf8');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, listOutputMaxBytes: MINIMUM_BUDGET });

    // Two re-serialised records are a few hundred bytes; two stored lines are 40 MB.
    expect(await adapter.list({ limit: 1 })).toHaveLength(1);
    const error = await adapter.list({ limit: 2 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OrchestratorTickJournalLimitError);
    expect((error as OrchestratorTickJournalLimitError).reason).toBe('output-too-large');
  });

  it('refuses a numeric option that is not whole, finite and large enough, when the adapter is built', () => {
    const bad: ReadonlyArray<Record<string, number>> = [
      { listOutputMaxBytes: 0 },
      { listOutputMaxBytes: Number.NaN },
      { listOutputMaxBytes: Number.POSITIVE_INFINITY },
      { listOutputMaxBytes: 1.5 },
      { listOutputMaxBytes: -1 },
      { listOutputMaxBytes: ORCHESTRATOR_TICK_RECORD_MAX_BYTES },
      { dayFileMaxBytes: 0 },
      { dayFileMaxBytes: Number.NaN },
      { dayFileMaxBytes: Number.POSITIVE_INFINITY },
      { dayFileMaxBytes: 1_000 },
      { dayFileMaxBytes: ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES + 1 },
      { lockTimeoutMs: 0 },
      { lockTimeoutMs: Number.NaN },
      { lockTimeoutMs: Number.POSITIVE_INFINITY },
      { lockTimeoutMs: 2.5 },
    ];
    for (const options of bad) {
      expect(() => new FileOrchestratorTickJournalAdapter(options), JSON.stringify(options)).toThrow(RangeError);
    }
    expect(
      () =>
        new FileOrchestratorTickJournalAdapter({
          listOutputMaxBytes: MINIMUM_BUDGET,
          dayFileMaxBytes: MINIMUM_BUDGET,
          lockTimeoutMs: 1,
        }),
    ).not.toThrow();
  });

  it('rejects a record whose UTC day is not that of its file name', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const misplaced = tick({ tickId: tickId('M'), startedAt: '2026-12-19T00:00:01.000Z' });
    await writeFile(join(journalDirectory, DAY_FILE), line(misplaced), 'utf8');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    await expect(adapter.list({ limit: 10 })).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    await expect(adapter.get(misplaced.tickId)).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
  });

  it('refuses a scan over more day files than it will read, with its own typed answer', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const start = Date.parse('2024-01-01T00:00:00.000Z');
    await Promise.all(
      Array.from({ length: ORCHESTRATOR_TICK_SCAN_MAX_FILES + 1 }, (_, index) =>
        writeFile(
          join(journalDirectory, `ticks-${new Date(start + index * 86_400_000).toISOString().slice(0, 10)}.jsonl`),
          '',
          'utf8',
        ),
      ),
    );
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const error = await adapter.list({ limit: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OrchestratorTickJournalLimitError);
    expect((error as OrchestratorTickJournalLimitError).reason).toBe('scan-too-large');
    expect(await adapter.prune('2026-12-18T00:00:00.000Z', 7)).toBeGreaterThan(0);
  });

  it('returns frozen copies from the in-memory store, so a caller cannot change or alias stored records', async () => {
    const adapter = new FileOrchestratorTickJournalAdapter();
    const source = tick({ proposals: [{ kind: 'dispatch', lane: 'lane-a', reason: 'first' }] });
    expect(await adapter.append(source)).toEqual({ ok: true });
    const [first] = await adapter.list({ limit: 1 });
    const second = await adapter.get(source.tickId);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.proposals)).toBe(true);
    expect(Object.isFrozen(first.proposals[0])).toBe(true);
    expect(first).not.toBe(second);
    expect(first.proposals).not.toBe(second?.proposals);
    expect(() => {
      (first as { reasoning: string }).reasoning = 'changed';
    }).toThrow();
    // Neither the caller's source object nor a prior result aliases the stored record.
    (source as { reasoning: string }).reasoning = 'changed after append';
    expect((await adapter.get(source.tickId))?.reasoning).toBe('The snapshot needs no change.');
  });

  it('bounds the aggregate bytes retained by the in-memory store', async () => {
    const adapter = new FileOrchestratorTickJournalAdapter();
    const largeRecord = tick({
      proposals: Array.from({ length: 50 }, () => ({
        kind: 'dispatch',
        lane: 'l'.repeat(65_535),
        reason: 'r'.repeat(65_535),
      })),
    });
    expect(await adapter.append(largeRecord)).toEqual({ ok: true });
    expect(await adapter.append(largeRecord)).toEqual({ ok: true });
    expect(await adapter.append(largeRecord)).toEqual({
      ok: false,
      reason: 'io',
    });
  });

  it('refuses an append that would exceed the day file byte budget', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.append(tick())).toEqual({ ok: true });
    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await truncate(dayFile, ORCHESTRATOR_TICK_DAY_FILE_MAX_BYTES);

    expect(await adapter.append(tick({ tickId: tickId('B') }))).toEqual({
      ok: false,
      reason: 'io',
    });
  });

  it('skips a torn last line and counts it', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const record = tick();
    expect(await adapter.append(record)).toEqual({ ok: true });

    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await appendFile(dayFile, '{"torn":', 'utf8');

    const torn = await adapter.listWithDiagnostics({ limit: 10 });
    expect(torn.records).toEqual([record]);
    expect(torn.skippedMalformedLines).toBe(1);

    // The next append removes the torn bytes, so nothing malformed is left behind.
    const later = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    expect(await adapter.append(later)).toEqual({ ok: true });
    const recovered = await adapter.listWithDiagnostics({ limit: 10 });
    expect(recovered.records).toEqual([later, record]);
    expect(recovered.skippedMalformedLines).toBe(0);
    const lines = (await readFile(dayFile, 'utf8')).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(lines.slice(0, 2).map((line) => (JSON.parse(line) as { tickId: string }).tickId)).toEqual([
      record.tickId,
      later.tickId,
    ]);
  });

  it('skips a complete record left without its newline and counts it', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const record = tick();
    expect(await adapter.append(record)).toEqual({ ok: true });

    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    const torn = tick({
      tickId: tickId('B'),
      startedAt: '2026-12-18T11:00:00.000Z',
    });
    await appendFile(dayFile, JSON.stringify(torn), 'utf8');

    const tornRead = await adapter.listWithDiagnostics({ limit: 10 });
    expect(tornRead.records).toEqual([record]);
    expect(tornRead.skippedMalformedLines).toBe(1);
    expect(await adapter.get(torn.tickId)).toBeNull();

    const later = tick({
      tickId: tickId('C'),
      startedAt: '2026-12-18T12:00:00.000Z',
    });
    expect(await adapter.append(later)).toEqual({ ok: true });
    const recovered = await adapter.listWithDiagnostics({ limit: 10 });
    expect(recovered.records).toEqual([later, record]);
    expect(recovered.skippedMalformedLines).toBe(0);
    expect(await adapter.get(torn.tickId)).toBeNull();
  });

  it('rejects an overlong line instead of reading it as an empty journal', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.append(tick())).toEqual({ ok: true });
    const dayFile = join(stateDir, JOURNAL_DIRECTORY, DAY_FILE);
    await writeFile(dayFile, '', 'utf8');
    await truncate(dayFile, ORCHESTRATOR_TICK_RECORD_MAX_BYTES + 1_048_576);

    await expect(adapter.list({ limit: 10 })).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    await expect(adapter.get(tickId())).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    // The same overlong bytes ending in a line feed are a complete, oversized line.
    await appendFile(dayFile, '\n', 'utf8');
    await expect(adapter.list({ limit: 10 })).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
  });

  it('rejects list and get for malformed, foreign, unknown-version or blank content in a terminated line', async () => {
    const good = tick();
    const futureVersion = JSON.stringify({ ...good, tickId: tickId('B'), schemaVersion: 2 });
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['malformed json', `${JSON.stringify(good)}\n{"torn":\n${JSON.stringify(tick({ tickId: tickId('C') }))}\n`],
      ['foreign text', 'not a journal\n'],
      ['unknown version (extra key)', `${JSON.stringify(good)}\n${futureVersion}\n`],
      ['blank line', `${JSON.stringify(good)}\n\n`],
      ['wrong shape', '{"tickId":"x"}\n'],
      ['array', '[]\n'],
    ];
    for (const [name, content] of cases) {
      const stateDir = await tempDirectory();
      const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
      await mkdir(journalDirectory, { mode: 0o700 });
      await writeFile(join(journalDirectory, DAY_FILE), content, 'utf8');
      const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
      await expect(adapter.list({ limit: 10 }), name).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
      await expect(adapter.get(good.tickId), name).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    }
  });

  it('rejects a terminated line with damaged UTF-8 or a byte order mark, and skips a character cut in half in a torn tail', async () => {
    const good = tick({ tickId: tickId('A') });
    const next = tick({ tickId: tickId('B'), startedAt: '2026-12-18T11:00:00.000Z', reasoning: 'text é end' });
    const goodLine = Buffer.from(`${JSON.stringify(good)}\n`, 'utf8');
    const damaged = Buffer.from(`${JSON.stringify(tick({ tickId: tickId('C'), reasoning: 'damaged XX here' }))}\n`, 'utf8');
    const at = damaged.indexOf('XX');
    damaged[at] = 0xff;
    damaged[at + 1] = 0xfe;
    const cases: ReadonlyArray<readonly [string, Buffer]> = [
      ['0xFF inside a string', Buffer.concat([goodLine, damaged])],
      ['a lone continuation byte', Buffer.concat([goodLine, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0x80, 0x22, 0x7d, 0x0a])])],
      ['a byte order mark before the line', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), goodLine])],
    ];
    for (const [name, content] of cases) {
      const stateDir = await tempDirectory();
      const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
      await mkdir(journalDirectory, { mode: 0o700 });
      await writeFile(join(journalDirectory, DAY_FILE), content);
      const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
      await expect(adapter.list({ limit: 10 }), name).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
      await expect(adapter.get(good.tickId), name).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
    }

    // A multi-byte character cut in half at the end of an unterminated line is a torn tail: skipped and counted.
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const torn = Buffer.from(JSON.stringify(next).slice(0, -2), 'utf8');
    const half = Buffer.concat([torn, Buffer.from('é', 'utf8').subarray(0, 1)]);
    await writeFile(join(journalDirectory, DAY_FILE), Buffer.concat([goodLine, half]));
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const listed = await adapter.listWithDiagnostics({ limit: 10 });
    expect(listed.records).toEqual([good]);
    expect(listed.skippedMalformedLines).toBe(1);
    // A valid multi-byte character in a terminated line still reads back intact.
    expect(await adapter.append(next)).toEqual({ ok: true });
    expect((await adapter.get(next.tickId))?.reasoning).toBe('text é end');
  });

  it('treats a missing journal directory as an empty journal and an empty day file as no records', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.list({ limit: 10 })).toEqual([]);
    expect(await adapter.get(tickId())).toBeNull();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    await writeFile(join(journalDirectory, DAY_FILE), '', 'utf8');
    expect(await adapter.list({ limit: 10 })).toEqual([]);
  });

  it('skips an unterminated last line in every day file and counts each', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const older = tick({ tickId: tickId('A') });
    const newer = tick({ tickId: tickId('B'), startedAt: '2026-12-19T10:00:00.000Z' });
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });

    // Yesterday's file ends in a torn line and there is no file of today.
    await writeFile(join(journalDirectory, DAY_FILE), `${JSON.stringify(older)}\n{"torn":`, 'utf8');
    const alone = await adapter.listWithDiagnostics({ limit: 10 });
    expect(alone.records).toEqual([older]);
    expect(alone.skippedMalformedLines).toBe(1);

    // With a file of today, both tails are skipped and counted.
    await writeFile(join(journalDirectory, NEXT_DAY_FILE), `${JSON.stringify(newer)}\n{"torn2":`, 'utf8');
    const both = await adapter.listWithDiagnostics({ limit: 10 });
    expect(both.records).toEqual([newer, older]);
    expect(both.skippedMalformedLines).toBe(2);
    expect(await adapter.get(older.tickId)).toEqual(older);

    // A terminated malformed line still rejects, in either file.
    await writeFile(join(journalDirectory, DAY_FILE), `${JSON.stringify(older)}\n{"torn":\n`, 'utf8');
    await expect(adapter.list({ limit: 10 })).rejects.toBeInstanceOf(OrchestratorTickJournalUnreadableError);
  });

  it('repairs the newest older day file at the first append of a new day, with or without a file of today', async () => {
    const cases = ['no file of today', 'an empty file of today', 'a file of today that already holds a record'] as const;
    for (const name of cases) {
      const stateDir = await tempDirectory();
      const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
      await mkdir(journalDirectory, { mode: 0o700 });
      const older = tick({ tickId: tickId('A') });
      const yesterday = join(journalDirectory, DAY_FILE);
      const tornContent = `${JSON.stringify(older)}\n{"torn":`;
      await writeFile(yesterday, tornContent, 'utf8');
      const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
      const first = tick({ tickId: tickId('F'), startedAt: '2026-12-19T00:10:00.000Z' });
      const today = tick({ tickId: tickId('B'), startedAt: '2026-12-19T00:30:00.000Z' });
      const records = [older];
      if (name === 'an empty file of today') {
        await writeFile(join(journalDirectory, NEXT_DAY_FILE), '', 'utf8');
      }
      if (name === 'a file of today that already holds a record') {
        await writeFile(join(journalDirectory, NEXT_DAY_FILE), `${JSON.stringify(first)}\n`, 'utf8');
        records.push(first);
      }
      expect(await adapter.append(today), name).toEqual({ ok: true });
      records.push(today);
      const listed = await adapter.listWithDiagnostics({ limit: 10 });
      expect(listed.records.map((record) => record.tickId).sort(), name).toEqual(
        records.map((record) => record.tickId).sort(),
      );
      const yesterdayContent = await readFile(yesterday, 'utf8');
      if (name === 'a file of today that already holds a record') {
        // Not the first append of the day: yesterday is left as it was, and reads still skip its tail.
        expect(yesterdayContent, name).toBe(tornContent);
        expect(listed.skippedMalformedLines, name).toBe(1);
      } else {
        expect(yesterdayContent, name).toBe(`${JSON.stringify(older)}\n`);
        expect(listed.skippedMalformedLines, name).toBe(0);
      }
    }
  });

  it('returns an old record with each credential-shaped text replaced by a marker and counts it', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const shaped = `${'ghp'}_${'a'.repeat(30)}`;
    const stored = tick({
      tickId: tickId('S'),
      reasoning: `before ${shaped} after`,
      proposals: [{ kind: 'dispatch', lane: 'lane-a', reason: `note ${shaped}` }],
    });
    const clean = tick({ tickId: tickId('C'), startedAt: '2026-12-18T11:00:00.000Z' });
    await writeFile(join(journalDirectory, DAY_FILE), `${JSON.stringify(stored)}\n${JSON.stringify(clean)}\n`, 'utf8');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });

    const listed = await adapter.listWithDiagnostics({ limit: 10 });
    expect(listed.redactedRecords).toBe(1);
    expect(listed.skippedMalformedLines).toBe(0);
    expect(listed.records).toHaveLength(2);
    const returned = listed.records.find((record) => record.tickId === stored.tickId);
    expect(returned?.reasoning).toBe(ORCHESTRATOR_TICK_REDACTION_MARKER);
    expect(returned?.proposals).toEqual([{ kind: 'dispatch', lane: 'lane-a', reason: ORCHESTRATOR_TICK_REDACTION_MARKER }]);
    expect(returned?.outcome).toBe(stored.outcome);
    expect(JSON.stringify(listed.records)).not.toContain(shaped);
    expect(listed.records.find((record) => record.tickId === clean.tickId)).toEqual(clean);
    expect((await adapter.get(stored.tickId))?.reasoning).toBe(ORCHESTRATOR_TICK_REDACTION_MARKER);
    // Appending the same text is still refused.
    expect(await adapter.append(tick({ tickId: tickId('N'), reasoning: shaped }))).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
  });

  it('serialises appends of two adapter instances: every line intact, none lost', async () => {
    const stateDir = await tempDirectory();
    // A generous lock wait: twenty queued appends must not time out on a loaded host.
    const first = new FileOrchestratorTickJournalAdapter({ stateDir, lockTimeoutMs: 60_000 });
    const second = new FileOrchestratorTickJournalAdapter({ stateDir, lockTimeoutMs: 60_000 });
    const letters = 'ABCDEFGHIJKLMNOPQRST'.split('');
    const results = await Promise.all(
      letters.map((letter, index) =>
        (index % 2 === 0 ? first : second).append(
          tick({
            tickId: tickId(letter),
            startedAt: `2026-12-18T10:${String(index).padStart(2, '0')}:00.000Z`,
            reasoning: `${letter}`.repeat(20_000),
          }),
        ),
      ),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    const contents = await readFile(join(stateDir, JOURNAL_DIRECTORY, DAY_FILE), 'utf8');
    const lines = contents.split('\n');
    expect(lines.pop()).toBe('');
    expect(lines).toHaveLength(letters.length);
    expect(new Set(lines.map((line) => (JSON.parse(line) as { tickId: string }).tickId)).size).toBe(letters.length);
    const listed = await second.listWithDiagnostics({ limit: 100 });
    expect(listed.records).toHaveLength(letters.length);
    expect(listed.skippedMalformedLines).toBe(0);
  });

  it('keeps the day byte budget under a race: exactly one of two writers fits the last slot', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const contender = (last: string): OrchestratorTickRecord => largeTick(last, '2026-12-18T12:00:00.000Z');
    const lineBytes = Buffer.byteLength(line(contender('B')), 'utf8');
    const budget = MINIMUM_BUDGET;
    // Fill the file so that exactly one more contender fits: the remaining space is in [one line, two lines).
    const prefill = Math.floor(budget / lineBytes) - 1;
    const filler = Array.from({ length: prefill }, (_, index) =>
      largeTick(String.fromCharCode(67 + index), `2026-12-18T0${index}:00:00.000Z`),
    );
    await writeFile(join(journalDirectory, DAY_FILE), filler.map(line).join(''), 'utf8');
    const remaining = budget - (await stat(join(journalDirectory, DAY_FILE))).size;
    expect(remaining).toBeGreaterThanOrEqual(lineBytes);
    expect(remaining).toBeLessThan(lineBytes * 2);
    const first = new FileOrchestratorTickJournalAdapter({ stateDir, dayFileMaxBytes: budget, lockTimeoutMs: 60_000 });
    const second = new FileOrchestratorTickJournalAdapter({ stateDir, dayFileMaxBytes: budget, lockTimeoutMs: 60_000 });
    const results = await Promise.all([first.append(contender('B')), second.append(contender('A'))]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, reason: 'io' }]);
    expect((await stat(join(journalDirectory, DAY_FILE))).size).toBeLessThanOrEqual(budget);
  });

  describe('append recovers from a crash at each point', () => {
    // Above every id Linux gives out, and the largest a lock record may carry: no test worker has it.
    const DEAD_PID = 4_194_304;
    const probes = {
      hostTag: 'test.host',
      readBootId: (): string => 'boot-current',
      isPidAlive: (pid: number): boolean => pid !== DEAD_PID,
      bootStartMs: Date.now() - 3_600_000,
    };
    const crashPoints: ReadonlyArray<readonly [string, (journalDirectory: string, dayFile: string) => Promise<void>]> = [
      ['after the lock was taken, before any write', async (directory) => {
        await writeFile(
          join(directory, 'ticks.lock'),
          JSON.stringify({ pid: DEAD_PID, nonce: 'n', time: Date.now() - 5_000, host: 'test.host', bootId: 'boot-current' }),
          'utf8',
        );
      }],
      ['after the file was created, before any write', async (_directory, dayFile) => {
        await writeFile(dayFile, '', { encoding: 'utf8', mode: 0o600 });
      }],
      ['in the middle of the line write', async (_directory, dayFile) => {
        await writeFile(dayFile, `${JSON.stringify(tick({ tickId: tickId('X') })).slice(0, 40)}`, { encoding: 'utf8', mode: 0o600 });
      }],
      ['after the full line was written, before its newline', async (_directory, dayFile) => {
        await writeFile(dayFile, JSON.stringify(tick({ tickId: tickId('X') })), { encoding: 'utf8', mode: 0o600 });
      }],
      ['after the torn tail was cut, before the new line', async (_directory, dayFile) => {
        await writeFile(dayFile, `${JSON.stringify(tick({ tickId: tickId('Y') }))}\n`, { encoding: 'utf8', mode: 0o600 });
      }],
    ];
    for (const [name, crash] of crashPoints) {
      it(`leaves a clean journal ${name}`, async () => {
        const stateDir = await tempDirectory();
        const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
        await mkdir(journalDirectory, { mode: 0o700 });
        await crash(journalDirectory, join(journalDirectory, DAY_FILE));
        const adapter = new FileOrchestratorTickJournalAdapter({ stateDir, lockProbes: probes, lockTimeoutMs: 500 });
        const record = tick({ tickId: tickId('Z'), startedAt: '2026-12-18T12:00:00.000Z' });
        expect(await adapter.append(record)).toEqual({ ok: true });
        const listed = await adapter.listWithDiagnostics({ limit: 10 });
        expect(listed.skippedMalformedLines).toBe(0);
        expect(listed.records.map((entry) => entry.tickId)).toContain(record.tickId);
        const contents = await readFile(join(journalDirectory, DAY_FILE), 'utf8');
        expect(contents.endsWith('\n')).toBe(true);
        for (const line of contents.split('\n').filter((entry) => entry.length > 0)) {
          expect(() => JSON.parse(line) as unknown).not.toThrow();
        }
      });
    }

    it('refuses a link at the lock path without following it', async () => {
      const stateDir = await tempDirectory();
      const outside = join(await tempDirectory(), 'outside.lock');
      await writeFile(outside, 'outside', 'utf8');
      const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
      await mkdir(journalDirectory, { mode: 0o700 });
      await symlink(outside, join(journalDirectory, 'ticks.lock'), 'file');
      const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
      expect(await adapter.append(tick())).toEqual({ ok: false, reason: 'io' });
      expect(await readFile(outside, 'utf8')).toBe('outside');
    });
  });

  it('refuses a symlinked journal directory or day file', async () => {
    const linkedState = await tempDirectory();
    const outsideDirectory = await tempDirectory();
    await symlink(
      outsideDirectory,
      join(linkedState, JOURNAL_DIRECTORY),
      'dir',
    );
    const linkedDirectoryAdapter = new FileOrchestratorTickJournalAdapter({
      stateDir: linkedState,
    });

    expect(await linkedDirectoryAdapter.append(tick())).toEqual({
      ok: false,
      reason: 'io',
    });
    await expect(linkedDirectoryAdapter.list({ limit: 10 })).rejects.toThrow(
      'unreadable',
    );
    expect(await readdir(outsideDirectory)).toEqual([]);

    const stateDir = await tempDirectory();
    const outsideFileState = await tempDirectory();
    const outsideFile = join(outsideFileState, 'outside.jsonl');
    await writeFile(outsideFile, 'outside\n', 'utf8');
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    await symlink(outsideFile, join(journalDirectory, DAY_FILE), 'file');
    const linkedFileAdapter = new FileOrchestratorTickJournalAdapter({
      stateDir,
    });

    expect(await linkedFileAdapter.append(tick())).toEqual({
      ok: false,
      reason: 'io',
    });
    expect(await readFile(outsideFile, 'utf8')).toBe('outside\n');

    await symlink(
      outsideFile,
      join(journalDirectory, 'ticks-2026-12-10.jsonl'),
      'file',
    );
    await expect(
      linkedFileAdapter.prune('2026-12-18T00:00:00.000Z', 7),
    ).rejects.toThrow('unreadable');
    expect(await readFile(outsideFile, 'utf8')).toBe('outside\n');
  });

  it('prunes only expired day files named by the exact pattern', async () => {
    const stateDir = await tempDirectory();
    const journalDirectory = join(stateDir, JOURNAL_DIRECTORY);
    await mkdir(journalDirectory, { mode: 0o700 });
    const expired = join(journalDirectory, 'ticks-2026-12-10.jsonl');
    const boundary = join(journalDirectory, 'ticks-2026-12-11.jsonl');
    const current = join(journalDirectory, DAY_FILE);
    const foreign = join(journalDirectory, 'notes.txt');
    const nearMatch = join(journalDirectory, 'ticks-2026-12-09.jsonl.bak');
    await Promise.all(
      [expired, boundary, current, foreign, nearMatch].map((path) =>
        writeFile(path, '', 'utf8'),
      ),
    );

    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    expect(await adapter.prune('0099-12-18T00:00:00.000Z', 0)).toBe(0);
    expect(
      await adapter.prune('2026-12-18T00:00:00.000Z', Number.MAX_SAFE_INTEGER),
    ).toBe(0);
    expect(await adapter.prune('2026-12-18T00:00:00.000Z')).toBe(1);
    expect(await exists(expired)).toBe(false);
    expect(await exists(boundary)).toBe(true);
    expect(await exists(current)).toBe(true);
    expect(await exists(foreign)).toBe(true);
    expect(await exists(nearMatch)).toBe(true);
  });

  it('returns null for a tick id that does not match the pattern', async () => {
    const stateDir = await tempDirectory();
    const outside = join(stateDir, 'outside.jsonl');
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });

    expect(await adapter.get('../../outside')).toBeNull();
    expect(await adapter.get('tick-short')).toBeNull();
    expect(await adapter.get(tickId('B'))).toBeNull();
    expect(await exists(outside)).toBe(false);
    expect(await readdir(stateDir)).toEqual([]);
  });

  it('refuses an invalid record and one holding a credential-shaped string', async () => {
    const stateDir = await tempDirectory();
    const adapter = new FileOrchestratorTickJournalAdapter({ stateDir });
    const withExtraKey = {
      ...tick(),
      extra: 'not-allowed',
    } as unknown as OrchestratorTickRecord;
    const oversizedReasoning = tick({ reasoning: 'x'.repeat(65_537) });
    const tooManyProposals = tick({
      proposals: Array.from({ length: 51 }, () => ({
        kind: 'dispatch',
        lane: 'lane-a',
        reason: 'bounded',
      })),
    });
    const tooManyVerdicts = tick({
      verdicts: Array.from({ length: 51 }, (_, index) => ({
        index,
        accepted: false,
        code: 'bounded',
      })),
    });
    const tooManyActions = tick({
      actions: Array.from({ length: 51 }, (_, index) => ({
        index,
        kind: 'dispatch',
        ref: 'lane-a',
        result: 'queued',
        entryId: null,
      })),
    });
    const credentialShapedReasoning = tick({
      reasoning: `${'ghp'}_${'a'.repeat(30)}`,
    });
    const utcYearOverflow = tick({
      startedAt: '9999-12-31T23:30:00-14:00',
    });
    const unsupportedYear = tick({
      startedAt: '0099-12-18T00:00:00.000Z',
    });
    const malformedAction = {
      index: 0,
      kind: 'dispatch',
      ref: 'lane-a',
      result: 'queued',
      entryId: null,
      extra: true,
    } as unknown as OrchestratorTickActionRecord;

    expect(await adapter.append(withExtraKey)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(oversizedReasoning)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyProposals)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyVerdicts)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tooManyActions)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(credentialShapedReasoning)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(utcYearOverflow)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(unsupportedYear)).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await adapter.append(tick({ actions: [malformedAction] }))).toEqual({
      ok: false,
      reason: 'invalid-record',
    });
    expect(await readdir(stateDir)).toEqual([]);
  });
});
