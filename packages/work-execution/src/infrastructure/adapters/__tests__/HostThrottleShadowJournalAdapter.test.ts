/**
 * Tests for the host-throttle shadow journal: a strict row of ids, codes, a zoned ISO time and
 * finite numbers, appended to an append-only JSONL file at mode 0600 under the state directory
 * (in memory when there is none), rotated through numbered generations without losing the newest
 * row, and read back as a typed answer: an unreadable or damaged journal is never an empty list.
 */

import { constants as fsConstants, existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  HostThrottleShadowRow,
  HostThrottleShadowSignals,
} from '../../../application/ports/out/HostThrottleShadowJournalPort.out-port.js';
import { HostThrottleShadowJournalAdapter } from '../HostThrottleShadowJournalAdapter.adapter.js';

const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

const SIGNALS: HostThrottleShadowSignals = {
  memAvailableBytes: 8_589_934_592,
  psiCpuSome10: 1.5,
  psiCpuSome300: 0.25,
  psiCpuFull10: 0.1,
  psiCpuFull300: 0.05,
  psiMemorySome10: 2.5,
  psiMemorySome300: 0.5,
  psiMemoryFull10: 0.2,
  psiMemoryFull300: 0.1,
  psiIoSome10: 0.75,
  psiIoSome300: 0.2,
  psiIoFull10: 0.1,
  psiIoFull300: 0.05,
  worktreeFreeBytes: 107_374_182_400,
  rootFreeBytes: 214_748_364_800,
  btrfsCommitMs: 12,
  gateQueueDepth: 3,
  gateWaitMs: 250,
  gateHeldSlots: 2,
};

function row(over: Record<string, unknown> = {}): HostThrottleShadowRow {
  return {
    kind: 'host-throttle-shadow',
    recordedAtIso: '2026-12-19T10:00:00.000Z',
    hostName: 'lane-a',
    configuredMaxLanes: 4,
    activeRuns: 2,
    continuingPending: 1,
    lookAheadGateDemand: 3,
    reasonCode: 'ok',
    signals: SIGNALS,
    ...over,
  } as HostThrottleShadowRow;
}

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'host-throttle-shadow-'));
  file = join(dir, 'host-throttle', 'shadow.jsonl');
});

afterEach(() => {
  // Every mock is restored even when an assertion failed first: a leaked spy would make the
  // tests after it fail for the wrong reason.
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('HostThrottleShadowJournalAdapter', () => {
  it('appends a row and reads it back as the latest of its host', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row())).toEqual({ outcome: 'appended' });
    const latest = await journal.latestForHost('lane-a');
    expect(latest.outcome).toBe('found');
    expect(latest.outcome === 'found' && latest.row.hostName).toBe('lane-a');
    expect(latest.outcome === 'found' && latest.row.signals.psiCpuSome10).toBe(1.5);
    expect(await journal.latestForHost('lane-b')).toEqual({ outcome: 'not-found' });
    const listed = await journal.list({ max: 64 });
    expect(listed.outcome).toBe('listed');
    expect(listed.outcome === 'listed' && listed.rows).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('refuses a row with an extra key or a path-shaped value', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row({ extra: 1 }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ hostName: '/etc/passwd' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ hostName: 'lane/../../root' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ hostName: `lane-${FAKE_KEY}` }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ reasonCode: 'guessed' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(existsSync(file)).toBe(false);
  });

  it('refuses a row with a non-finite number or a missing signal key', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row({ signals: { ...SIGNALS, psiCpuSome10: Number.NaN } }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(
      await journal.append(row({ signals: { ...SIGNALS, psiCpuSome10: Number.POSITIVE_INFINITY } })),
    ).toEqual({ outcome: 'refused', reasonCode: 'invalid-row' });
    expect(await journal.append(row({ signals: { ...SIGNALS, psiCpuSome10: -0 } }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    const missing: Record<string, unknown> = { ...SIGNALS };
    delete missing.gateHeldSlots;
    expect(await journal.append(row({ signals: missing }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ signals: { ...SIGNALS, extraSignal: 1 } }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ activeRuns: -1 }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T10:00:00' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-row',
    });
    expect(existsSync(file)).toBe(false);
  });

  it('rotates a full journal without losing the newest row', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T10:00:01.000Z' }))).toEqual({
      outcome: 'appended',
    });
    const rowBytes = statSync(file).size;
    const bounded = new HostThrottleShadowJournalAdapter({ stateDir: dir, maxFileBytes: rowBytes * 2 });
    expect(await bounded.append(row({ recordedAtIso: '2026-12-19T10:00:02.000Z' }))).toEqual({
      outcome: 'appended',
    });
    // The journal is full now, so this row rotates it into the first generation.
    expect(await bounded.append(row({ recordedAtIso: '2026-12-19T10:00:03.000Z' }))).toEqual({
      outcome: 'appended',
    });
    const current = readFileSync(file, 'utf8').trim().split('\n');
    expect(current).toHaveLength(1);
    expect((JSON.parse(current[0]) as { recordedAtIso: string }).recordedAtIso).toBe(
      '2026-12-19T10:00:03.000Z',
    );
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    const latest = await bounded.latestForHost('lane-a');
    expect(latest.outcome).toBe('found');
    expect(latest.outcome === 'found' && latest.row.recordedAtIso).toBe('2026-12-19T10:00:03.000Z');
    const listed = await bounded.list({ max: 64 });
    expect(listed.outcome).toBe('listed');
    expect(listed.outcome === 'listed' && listed.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T10:00:03.000Z',
      '2026-12-19T10:00:02.000Z',
      '2026-12-19T10:00:01.000Z',
    ]);
  });

  it('restores an existing eviction generation when a later rotation rename fails', async () => {
    mkdirSync(join(dir, 'host-throttle'), { recursive: true });
    const current = `${JSON.stringify(row({ recordedAtIso: '2026-12-19T10:00:04.000Z' }))}\n`;
    const fifth = `${JSON.stringify(row({ recordedAtIso: '2026-12-19T10:00:05.000Z' }))}\n`;
    const sixth = `${JSON.stringify(row({ recordedAtIso: '2026-12-19T10:00:06.000Z' }))}\n`;
    writeFileSync(file, current);
    writeFileSync(`${file}.5`, fifth);
    writeFileSync(`${file}.6`, sixth);

    const realRename = fsPromises.rename;
    vi.spyOn(fsPromises, 'rename').mockImplementation(async (...args: Parameters<typeof realRename>) => {
      const [from, to] = args as [string, string];
      if (from === `${file}.next` && to === file) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return realRename(...args);
    });

    const journal = new HostThrottleShadowJournalAdapter({
      stateDir: dir,
      maxFileBytes: statSync(file).size,
    });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T10:00:07.000Z' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });
    vi.restoreAllMocks();

    expect(readFileSync(file, 'utf8')).toBe(current);
    expect(readFileSync(`${file}.5`, 'utf8')).toBe(fifth);
    expect(readFileSync(`${file}.6`, 'utf8')).toBe(sixth);
    expect(existsSync(`${file}.1`)).toBe(false);
    expect(existsSync(`${file}.next`)).toBe(false);
  });

  it('treats a damaged row as an unreadable journal and never as an empty one', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row())).toEqual({ outcome: 'appended' });
    mkdirSync(join(dir, 'host-throttle'), { recursive: true });
    writeFileSync(file, 'not json\n');
    expect(await journal.list({ max: 64 })).toEqual({
      outcome: 'unreadable',
      reasonCode: 'malformed-row',
    });
    expect(await journal.latestForHost('lane-a')).toEqual({
      outcome: 'unreadable',
      reasonCode: 'malformed-row',
    });
    // Nothing is appended over a journal that cannot be read back.
    expect(await journal.append(row())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe('not json\n');
  });

  it('keeps rows in memory when no state directory is given', async () => {
    const journal = new HostThrottleShadowJournalAdapter();
    expect(await journal.append(row())).toEqual({ outcome: 'appended' });
    const latest = await journal.latestForHost('lane-a');
    expect(latest.outcome).toBe('found');
    expect(latest.outcome === 'found' && latest.row.hostName).toBe('lane-a');
    const listed = await journal.list({ max: 64 });
    expect(listed.outcome).toBe('listed');
    expect(listed.outcome === 'listed' && listed.rows).toHaveLength(1);
    expect(existsSync(join(dir, 'host-throttle'))).toBe(false);
    const blank = new HostThrottleShadowJournalAdapter({ stateDir: '   ' });
    expect(await blank.append(row())).toEqual({ outcome: 'appended' });
    expect(existsSync(join(dir, 'host-throttle'))).toBe(false);
  });

  it('refuses with a typed reason when the lock cannot be taken in time', async () => {
    mkdirSync(join(dir, 'host-throttle'), { recursive: true });
    writeFileSync(`${file}.lock`, 'held');
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir, lockTimeoutMs: 50 });
    expect(await journal.append(row())).toEqual({ outcome: 'refused', reasonCode: 'lock-timeout' });
    expect(await journal.list({ max: 64 })).toEqual({
      outcome: 'unreadable',
      reasonCode: 'lock-timeout',
    });
    expect(await journal.latestForHost('lane-a')).toEqual({
      outcome: 'unreadable',
      reasonCode: 'lock-timeout',
    });
  });

  it('writes nothing but the journal row itself', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row())).toEqual({ outcome: 'appended' });
    expect(readdirSync(join(dir, 'host-throttle'))).toEqual(['shadow.jsonl']);
  });

  it('filters the listed rows by host and by time and keeps the newest ones', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    await journal.append(row({ recordedAtIso: '2026-12-19T10:00:00.000Z', hostName: 'lane-a' }));
    await journal.append(row({ recordedAtIso: '2026-12-19T11:00:00.000Z', hostName: 'lane-b' }));
    await journal.append(row({ recordedAtIso: '2026-12-19T12:00:00.000Z', hostName: 'lane-a' }));
    const forHost = await journal.list({ hostName: 'lane-a', max: 64 });
    expect(forHost.outcome === 'listed' && forHost.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T12:00:00.000Z',
      '2026-12-19T10:00:00.000Z',
    ]);
    const since = await journal.list({ sinceIso: '2026-12-19T11:00:00.000Z', max: 64 });
    expect(since.outcome === 'listed' && since.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T12:00:00.000Z',
      '2026-12-19T11:00:00.000Z',
    ]);
    const until = await journal.list({ untilIso: '2026-12-19T12:00:00.000Z', max: 64 });
    expect(until.outcome === 'listed' && until.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T11:00:00.000Z',
      '2026-12-19T10:00:00.000Z',
    ]);
  });

  it('restores the previous rows when the write fails so no partial row is left behind', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T10:00:01.000Z' }))).toEqual({
      outcome: 'appended',
    });
    const before = readFileSync(file, 'utf8');
    const realOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const [, flags] = args as [string, number | undefined];
      // Only the append handle writes the row; the restore that follows opens without O_APPEND.
      if (flags !== undefined && (flags & fsConstants.O_APPEND) !== 0) {
        handle.sync = (async () => {
          throw new Error('sync failed');
        }) as typeof handle.sync;
      }
      return handle;
    });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T10:00:02.000Z' }))).toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });
    vi.restoreAllMocks();
    expect(readFileSync(file, 'utf8')).toBe(before);
    const listed = await journal.list({ max: 64 });
    expect(listed.outcome).toBe('listed');
    expect(listed.outcome === 'listed' && listed.rows).toHaveLength(1);
  });

  it('refuses a hostile row and an invalid query', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    const proxy = new Proxy({ ...row() }, {});
    expect(await journal.append(proxy as never)).toEqual({
      outcome: 'refused',
      reasonCode: 'hostile-input',
    });
    expect(await journal.list({ max: 63 } as never)).toEqual({
      outcome: 'unreadable',
      reasonCode: 'invalid-input',
    });
    expect(await journal.list({ unknown: true } as never)).toEqual({
      outcome: 'unreadable',
      reasonCode: 'invalid-input',
    });
    expect(await journal.latestForHost('/etc/passwd')).toEqual({
      outcome: 'unreadable',
      reasonCode: 'invalid-input',
    });
    expect(existsSync(file)).toBe(false);
  });

  describe('heals an interrupted rotation under the next append', () => {
    const at = (n: number) => `2026-12-19T10:00:${String(n).padStart(2, '0')}.000Z`;
    const lineAt = (n: number) => `${JSON.stringify(row({ recordedAtIso: at(n) }))}\n`;
    const lineLength = lineAt(1).length;
    const put = (suffix: string, n: number) => writeFileSync(`${file}${suffix}`, lineAt(n));
    const names = () => readdirSync(join(dir, 'host-throttle')).filter((name) => name !== 'shadow.jsonl.lock').sort();

    // Each case is the file layout a rotation leaves when it stops at one step, or when a cleanup
    // unlink after the last step failed and was ignored.
    const cases: ReadonlyArray<readonly [string, () => void]> = [
      ['the staged file was written and nothing else was moved', () => {
        put('', 9); put('.1', 8); put('.5', 4); writeFileSync(`${file}.next`, 'partial');
      }],
      ['only the oldest generation was set aside', () => {
        put('', 9); put('.1', 8); put('.2', 7); put('.3', 6); put('.4', 5); put('.5.preserved', 4);
        writeFileSync(`${file}.next`, lineAt(10));
      }],
      ['the shift stopped in the middle', () => {
        put('', 9); put('.1', 8); put('.2', 7); put('.3', 6); put('.5', 5); put('.5.preserved', 4);
        writeFileSync(`${file}.next`, lineAt(10));
      }],
      ['the journal was moved to the first generation and the staged file was not yet in place', () => {
        put('.1', 9); put('.2', 8); put('.3', 7); put('.4', 6); put('.5', 5); put('.5.preserved', 4);
        writeFileSync(`${file}.next`, lineAt(10));
      }],
      ['the rotation finished and the set-aside generation could not be removed', () => {
        put('', 10); put('.1', 9); put('.2', 8); put('.3', 7); put('.4', 6); put('.5', 5); put('.5.preserved', 4);
      }],
      ['the rotation finished with no fifth generation and left the set-aside one', () => {
        put('', 10); put('.1', 9); put('.5.preserved', 4);
      }],
    ];

    it.each(cases)('%s', async (_name, build) => {
      mkdirSync(join(dir, 'host-throttle'), { recursive: true });
      build();
      // The journal is never full, so this append does not rotate: the healing alone must clear the way.
      const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir, maxFileBytes: lineLength * 40 });
      expect(await journal.append(row({ recordedAtIso: at(30) }))).toEqual({ outcome: 'appended' });
      expect(names().some((name) => /\.next$|\.preserved$/.test(name))).toBe(false);
      const listed = await journal.list({ max: 100 });
      expect(listed.outcome).toBe('listed');
      const times = listed.outcome === 'listed' ? listed.rows.map((entry) => entry.recordedAtIso) : [];
      expect(times[0]).toBe(at(30));
      expect([...times].sort().reverse()).toEqual(times);
    });

    it('removes a generation beyond the cap only when a rotation worked, never before', async () => {
      mkdirSync(join(dir, 'host-throttle'), { recursive: true });
      put('', 10); put('.1', 9); put('.5', 5); put('.6', 4);
      // An append that does not rotate leaves it alone; the next rotation that worked removes it.
      const roomy = new HostThrottleShadowJournalAdapter({ stateDir: dir, maxFileBytes: lineLength * 40 });
      expect(await roomy.append(row({ recordedAtIso: at(30) }))).toEqual({ outcome: 'appended' });
      expect(existsSync(`${file}.6`)).toBe(true);
      const tight = new HostThrottleShadowJournalAdapter({ stateDir: dir, maxFileBytes: lineLength * 2 });
      expect(await tight.append(row({ recordedAtIso: at(31) }))).toEqual({ outcome: 'appended' });
      expect(existsSync(`${file}.6`)).toBe(false);
    });

    it('keeps rotating after every one of those interruptions', async () => {
      mkdirSync(join(dir, 'host-throttle'), { recursive: true });
      put('', 9); put('.1', 8); put('.5', 5); put('.5.preserved', 4); writeFileSync(`${file}.next`, 'partial');
      const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir, maxFileBytes: lineLength });
      for (let n = 20; n < 28; n += 1) {
        expect(await journal.append(row({ recordedAtIso: at(n) }))).toEqual({ outcome: 'appended' });
      }
      expect(names().some((name) => /\.next$|\.preserved$|\.6$/.test(name))).toBe(false);
      const latest = await journal.latestForHost('lane-a');
      expect(latest.outcome === 'found' && latest.row.recordedAtIso).toBe(at(27));
    });
  });

  it('reads only the end of the current journal when it appends, never the generations', async () => {
    mkdirSync(join(dir, 'host-throttle'), { recursive: true });
    const line = `${JSON.stringify(row())}\n`;
    const fullCount = Math.floor((1_048_576 - line.length * 4) / line.length);
    for (const generation of [1, 2, 3, 4, 5]) {
      writeFileSync(`${file}.${generation}`, line.repeat(fullCount));
    }
    writeFileSync(file, line.repeat(Math.floor(fullCount / 2)));
    const probe = await fsPromises.open(file, 'r');
    const handlePrototype = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> };
    await probe.close();
    const realRead = handlePrototype.read;
    let bytesRead = 0;
    vi.spyOn(handlePrototype, 'read').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const result = await realRead.apply(this, args);
      bytesRead += result.bytesRead;
      return result;
    });
    const realOpen = fsPromises.open;
    const opened: string[] = [];
    vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      opened.push(String(args[0]));
      return realOpen(...args);
    });
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row({ recordedAtIso: '2026-12-19T11:00:00.000Z' }))).toEqual({ outcome: 'appended' });
    vi.restoreAllMocks();
    // The tail window plus the lock token read on release; the six files hold about 6 MiB.
    expect(bytesRead).toBeLessThanOrEqual(16384);
    expect(opened.some((path) => /shadow\.jsonl\.\d/.test(path))).toBe(false);
  });

  it('refuses a linked host-throttle directory for every call and writes nothing through it', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'host-throttle-elsewhere-'));
    try {
      symlinkSync(elsewhere, join(dir, 'host-throttle'));
      const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
      expect(await journal.append(row())).toEqual({ outcome: 'refused', reasonCode: 'unsafe-directory' });
      expect(await journal.list({ max: 64 })).toEqual({ outcome: 'unreadable', reasonCode: 'unsafe-directory' });
      expect(await journal.latestForHost('lane-a')).toEqual({
        outcome: 'unreadable',
        reasonCode: 'unsafe-directory',
      });
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('refuses a linked lock path', async () => {
    mkdirSync(join(dir, 'host-throttle'), { recursive: true });
    symlinkSync(join(dir, 'elsewhere.lock'), `${file}.lock`);
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.append(row())).toEqual({ outcome: 'refused', reasonCode: 'unsafe-directory' });
    expect(existsSync(join(dir, 'elsewhere.lock'))).toBe(false);
  });

  it('a read of a journal that was never written creates nothing', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    expect(await journal.list({ max: 64 })).toEqual({ outcome: 'listed', rows: [], truncated: false });
    expect(await journal.latestForHost('lane-a')).toEqual({ outcome: 'not-found' });
    expect(existsSync(join(dir, 'host-throttle'))).toBe(false);
  });

  const pageAt = (n: number) => `2026-12-19T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`;

  it('pages are complete for rows stored before the first page was read; a row stored later with the border time is not returned', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    const stored: string[] = [];
    const store = async (n: number, hostName: string) => {
      stored.push(`${pageAt(n)}/${hostName}`);
      await journal.append(row({ recordedAtIso: pageAt(n), hostName }));
    };
    for (let n = 1; n <= 70; n += 1) {
      await store(n, 'lane-a');
    }
    // Rows that share a time, below and at the page border.
    await store(3, 'lane-b');
    await store(3, 'lane-c');
    await store(7, 'lane-b');
    const first = await journal.list({ max: 64 });
    expect(first.outcome).toBe('listed');
    if (first.outcome !== 'listed') {
      return;
    }
    expect(first.truncated).toBe(true);
    expect(first.rows[0].recordedAtIso).toBe(pageAt(70));
    // The page ends whole at its oldest time, and the next page starts below it.
    expect(first.nextUntilIso).toBe(first.rows[first.rows.length - 1].recordedAtIso);
    // Rows stored after the first page was read, with the border time and with an older time already read.
    await journal.append(row({ recordedAtIso: first.nextUntilIso as string, hostName: 'lane-late' }));
    await journal.append(row({ recordedAtIso: pageAt(40), hostName: 'lane-late' }));
    const second = await journal.list({ max: 64, untilIso: first.nextUntilIso });
    expect(second.outcome).toBe('listed');
    if (second.outcome !== 'listed') {
      return;
    }
    expect(second.truncated).toBe(false);
    expect(second.nextUntilIso).toBeUndefined();
    const keyOf = (entry: HostThrottleShadowRow) => `${entry.recordedAtIso}/${entry.hostName}`;
    const returned = [...first.rows, ...second.rows].map(keyOf);
    // Half one: every row stored before the first page was read comes back, once, equal times included.
    expect([...returned].sort()).toEqual([...stored].sort());
    // Half two: the rows stored later with a time already passed are not returned by the next page.
    expect(returned.some((key) => key.endsWith('/lane-late'))).toBe(false);
  });

  it('never splits the rows of one time across two pages', async () => {
    const journal = new HostThrottleShadowJournalAdapter();
    await journal.append(row({ recordedAtIso: pageAt(1) }));
    for (const host of ['a', 'b', 'c', 'd']) {
      await journal.append(row({ recordedAtIso: pageAt(2), hostName: `lane-${host}` }));
    }
    for (let n = 3; n <= 63; n += 1) {
      await journal.append(row({ recordedAtIso: pageAt(n) }));
    }
    // 66 rows: the newest 64 end inside the four rows of time 2, so that group moves whole to the next page.
    const first = await journal.list({ max: 64 });
    expect(first.outcome === 'listed' && first.rows).toHaveLength(61);
    expect(first.outcome === 'listed' && first.rows.some((entry) => entry.recordedAtIso === pageAt(2))).toBe(false);
    expect(first.outcome === 'listed' && first.truncated).toBe(true);
    expect(first.outcome === 'listed' && first.nextUntilIso).toBe(pageAt(3));
    const second = await journal.list({ max: 64, untilIso: pageAt(3) });
    expect(second.outcome === 'listed' && second.rows.map((entry) => entry.recordedAtIso)).toEqual(
      [2, 2, 2, 2, 1].map(pageAt),
    );
    expect(second.outcome === 'listed' && second.truncated).toBe(false);
  });

  it('refuses a group of one time larger than the page, and a page smaller than 64', async () => {
    const journal = new HostThrottleShadowJournalAdapter();
    for (let n = 0; n < 65; n += 1) {
      await journal.append(row({ recordedAtIso: pageAt(5), hostName: `lane-${n}` }));
    }
    expect(await journal.list({ max: 64 })).toEqual({ outcome: 'unreadable', reasonCode: 'group-too-large' });
    expect(await journal.list({ max: 500 })).toMatchObject({ outcome: 'listed', truncated: false });
    expect(await journal.list({ max: 63 } as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(await journal.list({ max: 1 } as never)).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    expect(await journal.list({ untilIso: '2026-12-19T09:00:00' } as never)).toEqual({
      outcome: 'unreadable',
      reasonCode: 'invalid-input',
    });
    expect(await journal.list({ skipAtUntil: 1 } as never)).toEqual({
      outcome: 'unreadable',
      reasonCode: 'invalid-input',
    });
  });

  it('refuses a pressure average outside 0 to 100 and a reason code that contradicts the signals', async () => {
    const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir });
    const refused = { outcome: 'refused', reasonCode: 'invalid-row' };
    expect(await journal.append(row({ signals: { ...SIGNALS, psiIoFull300: 100.5 } }))).toEqual(refused);
    expect(await journal.append(row({ signals: { ...SIGNALS, psiCpuSome10: 1000 } }))).toEqual(refused);
    expect(await journal.append(row({ signals: { ...SIGNALS, memAvailableBytes: 2 ** 60 } }))).toEqual(refused);
    // Every signal is null for a sample that could not be read, and not for an `ok` one.
    const none = Object.fromEntries(Object.keys(SIGNALS).map((key) => [key, null]));
    expect(await journal.append(row({ reasonCode: 'ok', signals: none }))).toEqual(refused);
    expect(await journal.append(row({ reasonCode: 'sample-unavailable' }))).toEqual(refused);
    expect(await journal.append(row({ reasonCode: 'sample-unavailable', signals: none }))).toEqual({
      outcome: 'appended',
    });
    expect(await journal.append(row({ signals: { ...SIGNALS, psiIoFull300: 100 } }))).toEqual({
      outcome: 'appended',
    });
  });

  it('refuses every call when a size, generation or lock option is outside its bound', async () => {
    for (const options of [
      { maxFileBytes: 0 },
      { maxFileBytes: 2 ** 40 },
      { maxFileBytes: 1.5 },
      { maxGenerations: 0 },
      { maxGenerations: 21 },
      { lockTimeoutMs: 0 },
      { lockTimeoutMs: Number.NaN },
      { lockTimeoutMs: 600000 },
      { stateDir: 5 as unknown as string },
    ]) {
      const journal = new HostThrottleShadowJournalAdapter({ stateDir: dir, ...options });
      expect(await journal.append(row())).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
      expect(await journal.list({ max: 64 })).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
      expect(await journal.latestForHost('lane-a')).toEqual({ outcome: 'unreadable', reasonCode: 'invalid-input' });
    }
    expect(existsSync(file)).toBe(false);
  });
});
