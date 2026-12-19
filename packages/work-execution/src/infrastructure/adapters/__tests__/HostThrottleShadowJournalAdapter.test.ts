/**
 * Tests for the host-throttle shadow journal: a strict row of ids, codes, a zoned ISO time and
 * finite numbers, appended to an append-only JSONL file at mode 0600 under the state directory
 * (in memory when there is none), rotated through numbered generations without losing the newest
 * row, and read back as a typed answer: an unreadable or damaged journal is never an empty list.
 */

import { constants as fsConstants, existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    const listed = await journal.list({ max: 10 });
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
    const listed = await bounded.list({ max: 10 });
    expect(listed.outcome).toBe('listed');
    expect(listed.outcome === 'listed' && listed.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T10:00:01.000Z',
      '2026-12-19T10:00:02.000Z',
      '2026-12-19T10:00:03.000Z',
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
    expect(await journal.list({ max: 10 })).toEqual({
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
    const listed = await journal.list({ max: 10 });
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
    expect(await journal.list({ max: 10 })).toEqual({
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
    const forHost = await journal.list({ hostName: 'lane-a', max: 10 });
    expect(forHost.outcome === 'listed' && forHost.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T10:00:00.000Z',
      '2026-12-19T12:00:00.000Z',
    ]);
    const since = await journal.list({ sinceIso: '2026-12-19T11:00:00.000Z', max: 10 });
    expect(since.outcome === 'listed' && since.rows.map((entry) => entry.recordedAtIso)).toEqual([
      '2026-12-19T11:00:00.000Z',
      '2026-12-19T12:00:00.000Z',
    ]);
    const newest = await journal.list({ max: 1 });
    expect(newest.outcome === 'listed' && newest.rows.map((entry) => entry.hostName)).toEqual([
      'lane-a',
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
    const listed = await journal.list({ max: 10 });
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
    expect(await journal.list({ max: 0 } as never)).toEqual({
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
});
