import { createHash } from 'node:crypto';
import { promises as fs, writeFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import type { StatusEventRecord, StatusSnapshotIndex } from '../../domain/status-projection.js';
import { withFileLock } from './file-store.js';
import {
  LaneRunStatusIndexAdapter,
  STATUS_EVENTS_FILE_NAME,
  STATUS_INDEX_FILE_NAME,
} from './LaneRunStatusIndexAdapter.adapter.js';

const NOW = 1_760_000_000_000;
const RUNS = 'lane-runs.json';
const JOURNAL = 'run-journal.json';
const TAIL = `${JOURNAL}.tail`;
const MARKER = `${STATUS_INDEX_FILE_NAME}.publish.json`;
const LOG_HEADER = '{"version":1}\n';

function runId(index: number): string {
  return `run-0${String(index).padStart(25, '0')}`;
}

function runRecord(index: number, overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: runId(index),
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
    ...overrides,
  };
}

function journalEntry(
  sequence: number,
  overrides: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `0${String(sequence).padStart(25, '0')}`,
    kind: 'conduct',
    key: null,
    runId: runId(1),
    recordedAtIso: '2026-10-27T00:00:00.000Z',
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'running',
    schemaVersion: 1,
    ...overrides,
  };
}

function created(index: number): StatusEventRecord {
  return {
    version: 1,
    runId: runId(index),
    revision: 1,
    recordedAtMs: NOW,
    kind: 'run-created',
    state: 'ready',
    round: 0,
    tier: 1,
    baseBranch: 'main',
    stopMode: null,
    prNumber: null,
  };
}

function removed(index: number): StatusEventRecord {
  const cleared = { state: null, round: null, tier: null, baseBranch: null };
  return { ...created(index), ...cleared, kind: 'run-removed' };
}

function stateChanged(index: number, revision = 1): StatusEventRecord {
  const cleared = { round: null, tier: null, baseBranch: null };
  return { ...created(index), ...cleared, kind: 'state-changed', state: 'running', revision };
}

let stateDir: string;
let otherDir: string;

const at = (name: string): string => path.join(stateDir, name);

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'status-index-rebuild-'));
  otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'status-index-rebuild-next-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.rm(otherDir, { recursive: true, force: true });
});

function adapter(
  options: Partial<ConstructorParameters<typeof LaneRunStatusIndexAdapter>[0]> = {},
): LaneRunStatusIndexAdapter {
  return new LaneRunStatusIndexAdapter({ stateDir, nowMs: () => NOW, ...options });
}

const writeSource = (name: string, value: unknown): Promise<void> =>
  fs.writeFile(at(name), typeof value === 'string' ? value : JSON.stringify(value));

function tailText(
  base: readonly LaneRunJournalEntryRecord[],
  records: readonly object[],
): string {
  const header = {
    tailVersion: 1,
    baseCount: base.length,
    baseLastEntryId: base.at(-1)?.entryId ?? null,
  };
  return [header, ...records].map((line) => `${JSON.stringify(line)}\n`).join('');
}

/** Every entry of the state directory with its content, a link by its target. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await fs.readdir(stateDir)).sort()) {
    const stat = await fs.lstat(at(name));
    out[name] = stat.isSymbolicLink() ? `link:${await fs.readlink(at(name))}` : await fs.readFile(at(name), 'utf8');
  }
  return out;
}

/** The two projection files and the names of anything else that is a status file. */
async function projection(): Promise<Record<string, string>> {
  const all = await snapshot();
  return Object.fromEntries(Object.entries(all).filter(([name]) => name.startsWith('status-') && !name.endsWith('.lock')));
}

async function seedOldPair(): Promise<Record<string, string>> {
  await adapter().appendEvents([created(9)]);
  return projection();
}

async function readRuns(): Promise<StatusSnapshotIndex['runs']> {
  const read = await adapter().readIndex();
  if (read.outcome !== 'read') {
    throw new Error(`index not read: ${read.outcome}`);
  }
  return read.index.runs;
}

async function expectRefusal(reason: string, options: Parameters<typeof adapter>[0] = {}): Promise<void> {
  const before = await projection();
  expect(Object.keys(before)).toEqual([STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME]);
  expect(await adapter(options).rebuildFromStores()).toEqual({ outcome: 'refused', reason });
  expect(await projection()).toEqual(before);
}

/** Leaves a publication of the pair for runs 9 and 2 that stopped before either replacement. */
async function makePending(): Promise<void> {
  await seedOldPair();
  const next = new LaneRunStatusIndexAdapter({ stateDir: otherDir });
  await next.appendEvents([created(9), created(2)]);
  const staged = async (target: string, suffix: string) => {
    const bytes = await fs.readFile(path.join(otherDir, target));
    const name = `${target}.1-${suffix}.tmp`;
    await fs.writeFile(at(name), bytes, { mode: 0o600 });
    return { name, identity: { size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') } };
  };
  const events = await staged(STATUS_EVENTS_FILE_NAME, '0123456789abcdef');
  const index = await staged(STATUS_INDEX_FILE_NAME, 'fedcba9876543210');
  await writeSource(MARKER, {
    version: 2,
    generation: 1,
    eventsTemp: events.name,
    indexTemp: index.name,
    events: events.identity,
    index: index.identity,
  });
}

/** A marker nothing can finish. */
async function makeBlocked(): Promise<void> {
  await seedOldPair();
  await writeSource(MARKER, '{}');
}

/** Runs `change` once, when the named store is first opened. */
function onOpen(name: string, change: () => void): void {
  const open = fs.open.bind(fs);
  let done = false;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    if (!done && String(args[0]) === at(name)) {
      done = true;
      change();
    }
    return open(...args);
  });
}

function failRenameOnto(name: string): void {
  const rename = fs.rename.bind(fs);
  let failed = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (!failed && String(to) === at(name)) {
      failed = true;
      throw new Error('rename failed');
    }
    await rename(from, to);
  });
}

describe('rebuilding the status index from the stores', () => {
  it('rebuilds status index in a streaming chunked pass from lane-runs.json and run-journal.json across more than 1024 events', async () => {
    const runs = Array.from({ length: 600 }, (_, i) => runRecord(i + 1, { prNumber: i + 1 }));
    await writeSource(RUNS, runs);
    await writeSource(JOURNAL, [journalEntry(1), journalEntry(2, { runId: runId(600), state: 'parked' })]);
    await seedOldPair();

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', runCount: 600, eventCount: 1202, markerRemoved: true, updatedAtMs: NOW });
    const entries = await readRuns();
    expect(Object.keys(entries)).toHaveLength(600);
    expect(entries[runId(1)]).toMatchObject({ state: 'running', prNumber: 1, tier: 2 });
    expect(entries[runId(600)]).toMatchObject({ state: 'parked', prNumber: 600 });
    expect(entries[runId(9)]).toMatchObject({ state: 'ready', prNumber: 9 });
    const log = await fs.readFile(at(STATUS_EVENTS_FILE_NAME), 'utf8');
    expect(log.startsWith(LOG_HEADER)).toBe(true);
    expect(log.split('\n')).toHaveLength(1202 + 2);
    expect((await fs.stat(at(STATUS_EVENTS_FILE_NAME))).mode & 0o777).toBe(0o600);
    const appended = await adapter().appendEvents([created(700)]);
    expect(appended).toMatchObject({ outcome: 'appended', applied: 1 });
    expect(Object.keys(await readRuns())).toHaveLength(601);
  });

  it('rebuilds an empty projection when neither source exists', async () => {
    await seedOldPair();

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', runCount: 0, eventCount: 0, markerRemoved: true });
    expect(await readRuns()).toEqual({});
    expect(await fs.readFile(at(STATUS_EVENTS_FILE_NAME), 'utf8')).toBe(LOG_HEADER);
    expect(Object.keys(await projection())).toEqual([STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME]);
  });

  it('aborts streaming rebuild cleanly on corrupt JSON, unknown schemaVersion, or oversized element without clobbering existing index', async () => {
    await seedOldPair();
    await writeSource(RUNS, `[${JSON.stringify(runRecord(1))},{"broken`);
    await expectRefusal('malformed');
    await writeSource(RUNS, [runRecord(1), { ...runRecord(2), schemaVersion: 99 }]);
    await expectRefusal('unknown-version');
    await writeSource(RUNS, [runRecord(1), { ...runRecord(2), workOrderId: 'x'.repeat(1024 * 1024) }]);
    await expectRefusal('too-large');
    await fs.rm(at(RUNS));
    await writeSource(JOURNAL, '[{');
    await expectRefusal('malformed');
    await writeSource(JOURNAL, [{ ...journalEntry(1), schemaVersion: 99 }]);
    await expectRefusal('unknown-version');
    await fs.rm(at(JOURNAL));
    await writeSource('elsewhere.json', [runRecord(1)]);
    await fs.symlink(at('elsewhere.json'), at(RUNS));
    await expectRefusal('store-unreadable');
  });

  it('refuses an oversized source, a malformed record and an array-like store and leaves both files untouched', async () => {
    await seedOldPair();
    await writeSource(RUNS, [runRecord(1)]);
    await expectRefusal('too-large', { maxSourceBytes: 20 });
    const missing: Record<string, unknown> = { ...runRecord(1) };
    delete missing['round'];
    const rows = [missing, { ...runRecord(1), round: null }, { ...runRecord(1), tier: 'two' }, null];
    for (const row of rows) {
      await writeSource(RUNS, [row]);
      await expectRefusal('malformed');
    }
    await writeSource(RUNS, { 0: runRecord(1), length: 1 });
    await expectRefusal('malformed');
  });

  it('folds the run journal tail into the rebuilt index', async () => {
    const base = [journalEntry(1)];
    await writeSource(RUNS, [runRecord(1)]);
    await writeSource(JOURNAL, base);
    await writeSource(TAIL, tailText(base, [journalEntry(2, { state: 'parked' })]));

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', eventCount: 3 });
    expect((await readRuns())[runId(1)]).toMatchObject({ state: 'parked' });
  });

  it('does not fold a consumed tail a second time', async () => {
    const base = [journalEntry(1)];
    const tailed = journalEntry(2, { state: 'parked' });
    await writeSource(RUNS, [runRecord(1)]);
    await writeSource(JOURNAL, [...base, tailed, journalEntry(3, { state: 'running' })]);
    await writeSource(TAIL, tailText(base, [tailed]));

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', eventCount: 4 });
    expect((await readRuns())[runId(1)]).toMatchObject({ state: 'running', revision: 4 });
  });

  it('refuses a tail that does not match the snapshot and leaves the existing index untouched', async () => {
    await seedOldPair();
    await writeSource(RUNS, [runRecord(1)]);
    await writeSource(JOURNAL, [journalEntry(1)]);
    await writeSource(TAIL, tailText([journalEntry(7)], [journalEntry(8)]));

    await expectRefusal('store-unreadable');
  });

  it('refuses a tail that appears or changes while the snapshot is streamed', async () => {
    const base = [journalEntry(1)];
    const first = tailText(base, [journalEntry(2, { state: 'parked' })]);
    // Another valid record of the same length, so only the content differs.
    const sameSize = tailText(base, [journalEntry(3, { state: 'parked' })]);
    const otherHeader = tailText([journalEntry(1), journalEntry(2)], []);
    expect(sameSize).toHaveLength(first.length);
    await seedOldPair();
    await writeSource(RUNS, [runRecord(1)]);
    await writeSource(JOURNAL, base);

    const changes: readonly [string | null, () => void][] = [
      [null, () => writeFileSync(at(TAIL), first)],
      [first, () => rmSync(at(TAIL))],
      [first, () => writeFileSync(at(TAIL), sameSize)],
      [first, () => writeFileSync(at(TAIL), otherHeader)],
      [first, () => writeFileSync(at(TAIL), `${first}{"torn`)],
    ];
    for (const [initial, change] of changes) {
      await fs.rm(at(TAIL), { force: true });
      if (initial !== null) {
        await writeSource(TAIL, initial);
      }
      onOpen(JOURNAL, change);
      await expectRefusal('store-unreadable');
      vi.restoreAllMocks();
    }
  });

  it('refuses an unreadable tail and leaves the existing index untouched', async () => {
    await seedOldPair();
    await writeSource(TAIL, 'not a header\n');
    await expectRefusal('store-unreadable');
    await fs.rm(at(TAIL));
    await writeSource('elsewhere.tail', tailText([], []));
    await fs.symlink(at('elsewhere.tail'), at(TAIL));
    await expectRefusal('store-unreadable');
  });

  it('refuses a tail record of an unknown version', async () => {
    await seedOldPair();
    await writeSource(TAIL, tailText([], [{ ...journalEntry(1), schemaVersion: 99 }]));

    await expectRefusal('unknown-version');
  });

  it('leaves the existing projection untouched when publication fails', async () => {
    await writeSource(RUNS, [runRecord(1)]);
    await seedOldPair();
    failRenameOnto(STATUS_INDEX_FILE_NAME);

    await expectRefusal('write-failed');
  });

  it('finishes an interrupted publication before an append and keeps the appended event', async () => {
    await makePending();

    const appended = await adapter().appendEvents([created(3)]);

    expect(appended).toMatchObject({ outcome: 'appended', applied: 1 });
    expect(Object.keys(await readRuns()).sort()).toEqual([runId(2), runId(3), runId(9)]);
    expect(Object.keys(await projection())).toEqual([STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME]);
  });

  it('answers unreadable while a publication is pending and writes nothing', async () => {
    await makePending();
    const before = await snapshot();
    const unreadable = { outcome: 'unreadable', reason: 'io-error' };

    for (const reader of [adapter(), adapter({ readOnly: true })]) {
      expect(await reader.readIndex()).toEqual(unreadable);
      expect(await reader.readRun(runId(9))).toEqual(unreadable);
    }

    expect(await snapshot()).toEqual(before);
  });

  it('refuses append and replace while a publication is blocked', async () => {
    await makeBlocked();
    const before = await snapshot();
    const refused = { outcome: 'refused', reason: 'store-unreadable' };
    const index = { version: 1, indexRevision: 50, updatedAtMs: NOW, runs: {}, removedRevisions: {} } as const;

    expect(await adapter().appendEvents([created(3)])).toEqual(refused);
    expect(await adapter().replaceIndex(index, 1)).toEqual(refused);

    expect(await snapshot()).toEqual(before);
  });

  it('supersedes a blocked publication with a rebuild, after which reads and appends work again', async () => {
    await makeBlocked();
    await writeSource(RUNS, [runRecord(1)]);

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', runCount: 1, markerRemoved: true });
    expect(Object.keys(await readRuns())).toEqual([runId(1)]);
    expect(await adapter().appendEvents([created(3)])).toMatchObject({ outcome: 'appended', applied: 1 });
    expect(Object.keys(await projection())).toEqual([STATUS_EVENTS_FILE_NAME, STATUS_INDEX_FILE_NAME]);
  });

  it('keeps the publication blocked when the superseding rebuild fails', async () => {
    await makeBlocked();
    await writeSource(RUNS, [runRecord(1)]);
    const before = await projection();
    expect(before[MARKER]).toBe('{}');
    failRenameOnto(STATUS_INDEX_FILE_NAME);

    expect(await adapter().rebuildFromStores()).toEqual({ outcome: 'refused', reason: 'write-failed' });
    expect(await projection()).toEqual(before);

    await writeSource(RUNS, '[{');
    expect(await adapter().rebuildFromStores()).toEqual({ outcome: 'refused', reason: 'malformed' });
    expect(await projection()).toEqual(before);
  });

  it('reports a marker that could not be removed after a good rebuild', async () => {
    await writeSource(RUNS, [runRecord(1)]);
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === at(MARKER)) {
        throw new Error('marker removal failed');
      }
      await rm(target, options);
    });

    const result = await adapter().rebuildFromStores();

    expect(result).toMatchObject({ outcome: 'rebuilt', runCount: 1, markerRemoved: false });
    expect(await adapter().readIndex()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    vi.restoreAllMocks();
    expect(await adapter().appendEvents([created(3)])).toMatchObject({ outcome: 'appended' });
    expect(Object.keys(await readRuns()).sort()).toEqual([runId(1), runId(3)]);
  });

  it('keeps removed runs and run revisions of a readable old index across a rebuild', async () => {
    await writeSource(RUNS, [runRecord(1)]);
    await adapter().appendEvents([created(1), created(2), removed(2)]);
    await adapter().appendEvents([stateChanged(1, 20)]);

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt', runCount: 1 });

    expect((await readRuns())[runId(1)]).toMatchObject({ revision: 20 });
    const late = await adapter().appendEvents([stateChanged(2), created(3)]);
    expect(late).toMatchObject({ outcome: 'appended', applied: 1, ignored: 1 });
    expect(await adapter().appendEvents([created(2)])).toMatchObject({ outcome: 'appended', applied: 0, ignored: 1 });
    expect(Object.keys(await readRuns()).sort()).toEqual([runId(1), runId(3)]);
  });

  it('keeps a removal that was logged but not yet indexed', async () => {
    await seedOldPair();
    const lines = [created(4), removed(4)].map((event) => `${JSON.stringify(event)}\n`).join('');
    await fs.appendFile(at(STATUS_EVENTS_FILE_NAME), lines);

    await adapter().rebuildFromStores();

    expect(await adapter().appendEvents([stateChanged(4)])).toMatchObject({ outcome: 'appended', ignored: 1 });
  });

  it('keeps removed runs when the old event log cannot be read', async () => {
    await adapter().appendEvents([created(2), removed(2)]);
    await fs.chmod(at(STATUS_EVENTS_FILE_NAME), 0o000);

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt' });

    expect(await adapter().appendEvents([stateChanged(2)])).toMatchObject({ outcome: 'appended', ignored: 1 });
  });

  it('forgets removed runs when the old index cannot be read', async () => {
    await adapter().appendEvents([created(2), removed(2)]);
    await writeSource(STATUS_INDEX_FILE_NAME, 'not an index');

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt', runCount: 0 });

    const update = await adapter().appendEvents([created(3), stateChanged(2)]);
    expect(update).toEqual({ outcome: 'refused', reason: 'malformed' });
    expect(await readRuns()).toEqual({});
    expect(await adapter().appendEvents([created(2)])).toMatchObject({ outcome: 'appended', applied: 1 });
    expect(Object.keys(await readRuns())).toEqual([runId(2)]);
  });

  /** An old index written directly, with `runs` live runs and `gone` removals, oldest first. */
  async function seedIndex(runs: readonly number[], gone: readonly number[]): Promise<void> {
    const entry = { updatedAtMs: NOW, state: 'ready', round: 0, tier: 1, baseBranch: 'main', stopMode: null, prNumber: null };
    await writeSource(STATUS_INDEX_FILE_NAME, {
      version: 1,
      indexRevision: 5,
      updatedAtMs: NOW,
      runs: Object.fromEntries(runs.map((n) => [runId(n), { ...entry, runId: runId(n), revision: 1 }])),
      removedRevisions: Object.fromEntries(gone.map((n) => [runId(n), 2])),
    });
  }

  async function removedIds(): Promise<string[]> {
    const index = JSON.parse(await fs.readFile(at(STATUS_INDEX_FILE_NAME), 'utf8')) as StatusSnapshotIndex;
    return Object.keys(index.removedRevisions);
  }

  const numbered = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

  it('lets runs be removed after a rebuild of an index at the removal cap', async () => {
    await seedIndex([], numbered(4096));
    await writeSource(RUNS, [runRecord(5000)]);

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt', runCount: 1 });

    const kept = await removedIds();
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([3072, runId(1025), runId(4096)]);
    const batch = [removed(5000), created(5001), removed(5001)];
    expect(await adapter().appendEvents(batch)).toMatchObject({ outcome: 'appended', applied: 3 });
  });

  it('keeps the runs the stores no longer hold as the newest removals at the cap', async () => {
    await seedIndex([5000], numbered(4096));

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt', runCount: 0 });

    const kept = await removedIds();
    expect([kept.length, kept.at(-1)]).toEqual([3072, runId(5000)]);
    expect(await adapter().appendEvents([stateChanged(5000)])).toMatchObject({ outcome: 'appended', ignored: 1 });
  });

  it('stays under the removal cap when every run of a full index is gone', async () => {
    await seedIndex(numbered(4096), []);

    expect(await adapter().rebuildFromStores()).toMatchObject({ outcome: 'rebuilt' });

    expect(await removedIds()).toHaveLength(3072);
    const batch = [created(5001), removed(5001)];
    expect(await adapter().appendEvents(batch)).toMatchObject({ outcome: 'appended', applied: 2 });
  });

  it('refuses a rebuild with lock-busy while another writer holds the lock', async () => {
    await writeSource(RUNS, [runRecord(1)]);
    await seedOldPair();
    let release = (): void => undefined;
    let acquired = (): void => undefined;
    const held = new Promise<void>((resolve) => (acquired = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = withFileLock(`${at(STATUS_INDEX_FILE_NAME)}.lock`, async () => {
      acquired();
      await released;
    });
    await held;

    try {
      await expectRefusal('lock-busy', { lockTimeoutMs: 50 });
    } finally {
      release();
      await holder;
    }
  });

  it('readOnly adapter refuses a rebuild without modifying disk', async () => {
    await writeSource(RUNS, [runRecord(1)]);
    await makePending();
    const before = await snapshot();
    const opened = vi.spyOn(fs, 'open');

    const result = await adapter({ readOnly: true }).rebuildFromStores();

    expect(result).toEqual({ outcome: 'refused', reason: 'read-only' });
    expect(opened).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });
});
