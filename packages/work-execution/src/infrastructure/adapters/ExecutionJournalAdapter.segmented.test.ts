import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import { DuplicateJournalEntryError } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import {
  ExecutionJournalAdapter,
  parseSegmentedJournalEntryStateRecord,
  parseVersionedJournalEntryStateRecord,
} from './ExecutionJournalAdapter.adapter.js';
import { ReadOnlyStateStoreError, StateFileUnknownVersionError } from './file-store.js';
import {
  appendSegmentedEntry,
  JournalModeError,
  JOURNAL_SENTINEL_SCHEMA_VERSION,
  MANIFEST_FILE_NAME,
  SegmentIndex,
  writeManifest,
} from './journal-segments/index.js';
const ACTIVE = 'active-1.jsonl';

function journalEntry(
  id: string,
  attemptId: string,
  overrides: Partial<ActionJournalEntryRecord> = {},
): ActionJournalEntryRecord {
  return {
    id,
    attemptId,
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'commit-1',
    status: 'intent-recorded',
    recordedAtIso: '2026-10-15T10:00:00.000Z',
    sessionId: null,
    detail: `detail ${id}`,
    ...overrides,
  };
}

function validRawRecord(id = 'e1', attemptId = 'att-1'): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    attemptId,
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'commit-1',
    status: 'completed',
    recordedAtIso: '2026-10-15T10:00:00.000Z',
    sessionId: null,
    detail: 'detail',
  };
}

describe('ExecutionJournalAdapter segmented journal', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-journal-segmented-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  /** Create `<stateDir>/journal/` with an empty active segment, a valid manifest and the sentinel. */
  async function createSegmentedLayout(stateDir: string): Promise<string> {
    const journalDir = path.join(stateDir, 'journal');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, ACTIVE), '');
    await writeManifest(path.join(journalDir, MANIFEST_FILE_NAME), {
      schemaVersion: 1,
      generation: 1,
      active: ACTIVE,
      sealed: [],
    });
    await fs.writeFile(
      path.join(stateDir, 'journal.json'),
      JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]),
    );
    return journalDir;
  }

  async function readActiveLines(stateDir: string): Promise<Record<string, unknown>[]> {
    const text = await fs.readFile(path.join(stateDir, 'journal', ACTIVE), 'utf8');
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  /** The state directory's contents; the `.lock` files taken by an append are not journal state. */
  async function snapshotState(stateDir: string): Promise<string> {
    const names = (await fs.readdir(stateDir)).filter((name) => !name.endsWith('.lock')).sort();
    const parts: string[] = [];
    for (const name of names) {
      const full = path.join(stateDir, name);
      const stat = await fs.stat(full);
      if (stat.isDirectory()) {
        const inner = (await fs.readdir(full)).sort();
        const contents = await Promise.all(inner.map(async (file) => `${file}=${await fs.readFile(path.join(full, file), 'utf8')}`));
        parts.push(`${name}/[${contents.join('|')}]`);
      } else {
        parts.push(`${name}=${await fs.readFile(full, 'utf8')}`);
      }
    }
    return parts.join('\n');
  }

  it('appends and lists segmented entries and refuses duplicate ids', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    await createSegmentedLayout(stateDir);
    const adapter = new ExecutionJournalAdapter({ stateDir });

    await adapter.appendJournalEntry(journalEntry('e1', 'att-1'));
    await adapter.appendJournalEntry(journalEntry('e2', 'att-2'));
    await adapter.appendJournalEntry(journalEntry('e3', 'att-1'));

    expect((await adapter.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual(['e1', 'e3']);
    expect((await adapter.listJournalEntriesForAttempt('att-2')).map((entry) => entry.id)).toEqual(['e2']);
    expect(await adapter.listJournalEntriesForAttempt('att-missing')).toEqual([]);

    const before = await snapshotState(stateDir);
    await expect(adapter.appendJournalEntry(journalEntry('e1', 'att-1'))).rejects.toBeInstanceOf(DuplicateJournalEntryError);
    expect(await snapshotState(stateDir)).toBe(before);
    expect((await readActiveLines(stateDir)).map((line) => line.id)).toEqual(['e1', 'e2', 'e3']);
  });

  it('lets a second adapter instance see appended entries and stamps schemaVersion 1 on disk', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    await createSegmentedLayout(stateDir);
    const adapterA = new ExecutionJournalAdapter({ stateDir });
    const adapterB = new ExecutionJournalAdapter({ stateDir });

    await adapterA.appendJournalEntry(journalEntry('e1', 'att-1'));
    expect((await adapterB.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual(['e1']);

    await adapterB.appendJournalEntry(journalEntry('e2', 'att-1'));
    expect((await adapterA.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual(['e1', 'e2']);

    const lines = await readActiveLines(stateDir);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.schemaVersion).toBe(1);
    }
  });

  it('stores explicit-undefined optional fields without writing those keys and reads them back cleanly', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    await createSegmentedLayout(stateDir);
    const adapter = new ExecutionJournalAdapter({ stateDir });

    await adapter.appendJournalEntry(
      journalEntry('e-undef', 'att-1', {
        stopReason: undefined,
        observedSessionIds: undefined,
        authorizedBy: undefined,
        pullRequest: undefined,
      }),
    );

    const [line] = await readActiveLines(stateDir);
    expect(Object.keys(line as object)).not.toContain('stopReason');
    expect(Object.keys(line as object)).not.toContain('observedSessionIds');
    expect(Object.keys(line as object)).not.toContain('authorizedBy');
    expect(Object.keys(line as object)).not.toContain('pullRequest');

    const [listed] = await adapter.listJournalEntriesForAttempt('att-1');
    expect(listed?.id).toBe('e-undef');
    expect(listed?.schemaVersion).toBe(1);
    expect(Object.keys(listed as object)).not.toContain('stopReason');
  });

  it('keeps legacy single-file journal append and list unchanged and creates no journal directory', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    const adapter = new ExecutionJournalAdapter({ stateDir });

    await adapter.appendJournalEntry(journalEntry('e1', 'att-1'));
    await adapter.appendJournalEntry(journalEntry('e2', 'att-2'));

    const onDisk = JSON.parse(await fs.readFile(path.join(stateDir, 'journal.json'), 'utf8')) as Record<string, unknown>[];
    expect(onDisk.map((entry) => entry.id)).toEqual(['e1', 'e2']);
    expect((await adapter.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual(['e1']);
    await expect(fs.stat(path.join(stateDir, 'journal'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads legacy records over the segmented limits without error or quarantine', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    const legacy = [
      { ...journalEntry('big-detail', 'att-1'), detail: 'x'.repeat(16_385), schemaVersion: 1 },
      {
        ...journalEntry('big-sessions', 'att-1'),
        observedSessionIds: Array.from({ length: 1024 }, (_, index) => `session-${index}`),
        schemaVersion: 1,
      },
    ];
    const original = JSON.stringify(legacy);
    await fs.writeFile(path.join(stateDir, 'journal.json'), original);
    const adapter = new ExecutionJournalAdapter({ stateDir });

    const listed = await adapter.listJournalEntriesForAttempt('att-1');
    expect(listed.map((entry) => entry.id)).toEqual(['big-detail', 'big-sessions']);
    expect(listed[0]?.detail).toHaveLength(16_385);
    expect(listed[1]?.observedSessionIds).toHaveLength(1024);

    await adapter.appendJournalEntry(journalEntry('e3', 'att-1'));
    expect((await adapter.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual([
      'big-detail',
      'big-sessions',
      'e3',
    ]);
    expect((await fs.readdir(stateDir)).filter((name) => !name.endsWith('.lock'))).toEqual(['journal.json']);
  });

  it('refuses mode-unknown journal states without falling back to legacy', async () => {
    const cases: { name: string; code: string; setup: (stateDir: string) => Promise<void> }[] = [
      {
        name: 'journal directory without manifest or legacy file',
        code: 'dir-without-manifest-or-legacy',
        setup: async (stateDir) => {
          await fs.mkdir(path.join(stateDir, 'journal'));
        },
      },
      {
        name: 'invalid MANIFEST.json',
        code: 'manifest-invalid',
        setup: async (stateDir) => {
          await createSegmentedLayout(stateDir);
          await fs.writeFile(path.join(stateDir, 'journal', MANIFEST_FILE_NAME), 'not json');
        },
      },
      {
        name: 'sentinel journal.json without manifest',
        code: 'sentinel-without-manifest',
        setup: async (stateDir) => {
          await fs.writeFile(
            path.join(stateDir, 'journal.json'),
            JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]),
          );
        },
      },
      {
        name: 'manifest naming a missing active segment',
        code: 'manifest-without-active',
        setup: async (stateDir) => {
          await createSegmentedLayout(stateDir);
          await fs.rm(path.join(stateDir, 'journal', ACTIVE));
        },
      },
      {
        name: 'legacy journal.json beside a valid manifest',
        code: 'legacy-file-beside-manifest',
        setup: async (stateDir) => {
          await createSegmentedLayout(stateDir);
          await fs.writeFile(path.join(stateDir, 'journal.json'), JSON.stringify([]));
        },
      },
    ];

    for (const testCase of cases) {
      const stateDir = path.join(tempDir, testCase.code);
      await fs.mkdir(stateDir);
      await testCase.setup(stateDir);
      const adapter = new ExecutionJournalAdapter({ stateDir });
      const before = await snapshotState(stateDir);

      const appended = adapter.appendJournalEntry(journalEntry('e1', 'att-1'));
      await expect(appended, testCase.name).rejects.toBeInstanceOf(JournalModeError);
      await expect(appended, testCase.name).rejects.toMatchObject({ code: testCase.code });
      const listed = adapter.listJournalEntriesForAttempt('att-1');
      await expect(listed, testCase.name).rejects.toBeInstanceOf(JournalModeError);
      await expect(listed, testCase.name).rejects.toMatchObject({ code: testCase.code });

      expect(await snapshotState(stateDir), testCase.name).toBe(before);
    }
  });

  it('refuses segmented appends when readOnly is true but still lists segmented entries', async () => {
    const stateDir = path.join(tempDir, 'state');
    await fs.mkdir(stateDir);
    await createSegmentedLayout(stateDir);
    await new ExecutionJournalAdapter({ stateDir }).appendJournalEntry(journalEntry('e1', 'att-1'));
    const readOnly = new ExecutionJournalAdapter({ stateDir, readOnly: true });
    const before = await snapshotState(stateDir);

    await expect(readOnly.appendJournalEntry(journalEntry('e2', 'att-1'))).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    expect((await readOnly.listJournalEntriesForAttempt('att-1')).map((entry) => entry.id)).toEqual(['e1']);
    expect(await snapshotState(stateDir)).toBe(before);
  });

  it('refuses unknown schemaVersion in segmented journal without quarantining', async () => {
    for (const version of [2, '1', 1.5]) {
      const stateDir = path.join(tempDir, `version-${String(version)}`);
      await fs.mkdir(stateDir);
      const journalDir = await createSegmentedLayout(stateDir);
      await new ExecutionJournalAdapter({ stateDir }).appendJournalEntry(journalEntry('e1', 'att-1'));
      const line = { ...validRawRecord('e2', 'att-1'), schemaVersion: version };
      await fs.appendFile(path.join(journalDir, ACTIVE), `${JSON.stringify(line)}\n`);
      const before = await snapshotState(stateDir);

      const adapter = new ExecutionJournalAdapter({ stateDir });
      await expect(adapter.listJournalEntriesForAttempt('att-1'), String(version)).rejects.toBeInstanceOf(
        StateFileUnknownVersionError,
      );
      expect(await snapshotState(stateDir), String(version)).toBe(before);
    }
  });

  it('refuses an append that encounters an unknown-schemaVersion stored record with StateFileUnknownVersionError', async () => {
    // The append path meets stored records before it writes: the legacy
    // duplicate check reads `journal.json` first, so an unknown-version record
    // already on disk must propagate through the public `appendJournalEntry`
    // (not only through the helper-level `appendSegmentedEntry` check) and the
    // refused append must write nothing.
    for (const version of [2, '1', 1.5]) {
      const stateDir = path.join(tempDir, `append-version-${String(version)}`);
      await fs.mkdir(stateDir);
      const original = JSON.stringify([{ ...validRawRecord('e-old', 'att-1'), schemaVersion: version }]);
      await fs.writeFile(path.join(stateDir, 'journal.json'), original);
      const adapter = new ExecutionJournalAdapter({ stateDir });

      await expect(adapter.appendJournalEntry(journalEntry('e-new', 'att-1')), String(version)).rejects.toBeInstanceOf(
        StateFileUnknownVersionError,
      );
      expect(await fs.readFile(path.join(stateDir, 'journal.json'), 'utf8'), String(version)).toBe(original);
    }
  });
});

describe('parseSegmentedJournalEntryStateRecord hostile input', () => {
  it('accepts a valid segmented record as ok (positive control)', () => {
    const result = parseSegmentedJournalEntryStateRecord(validRawRecord('e1', 'att-1'));
    expect(result).toMatchObject({ status: 'ok', schemaVersion: 1, record: { id: 'e1', attemptId: 'att-1' } });
  });

  it('refuses null and undefined input with a typed invalid result', () => {
    expect(parseSegmentedJournalEntryStateRecord(null)).toEqual({ status: 'invalid' });
    expect(parseSegmentedJournalEntryStateRecord(undefined)).toEqual({ status: 'invalid' });
  });

  it('refuses a non-iterable observedSessionIds (number or plain object) with a typed invalid result', () => {
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: 5 })).toEqual({ status: 'invalid' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: { a: 'x' } })).toEqual({ status: 'invalid' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: ['s-1'] })).toMatchObject({ status: 'ok' });
  });

  it('refuses a sparse observedSessionIds array with a typed invalid result', () => {
    const sparse: unknown[] = ['s-1'];
    sparse[2] = 's-3';
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: sparse })).toEqual({ status: 'invalid' });
  });

  it('refuses wrong primitive id and attemptId types with a typed invalid result', () => {
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), id: 5 })).toEqual({ status: 'invalid' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), attemptId: 5 })).toEqual({ status: 'invalid' });
  });

  it('refuses a non-integer or non-numeric schemaVersion with a typed unknown-version result', () => {
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), schemaVersion: '1' })).toEqual({ status: 'unknown-version' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), schemaVersion: 1.5 })).toEqual({ status: 'unknown-version' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), schemaVersion: 2 })).toEqual({ status: 'unknown-version' });
  });

  it('refuses a throwing getter without invoking it, with a typed invalid result', () => {
    let getterCalls = 0;
    const withGetter = { ...validRawRecord() } as Record<string, unknown>;
    Object.defineProperty(withGetter, 'id', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    expect(parseSegmentedJournalEntryStateRecord(withGetter)).toEqual({ status: 'invalid' });
    expect(getterCalls).toBe(0);
  });

  it('refuses a Proxy without running any Proxy trap, with a typed invalid result', () => {
    const traps: string[] = [];
    const handler = new Proxy({} as ProxyHandler<object>, {
      get(_target, trap) {
        traps.push(String(trap));
        return undefined;
      },
    });
    const proxied = new Proxy(validRawRecord(), handler);
    expect(parseSegmentedJournalEntryStateRecord(proxied)).toEqual({ status: 'invalid' });
    expect(traps).toEqual([]);
  });

  it('refuses a lying or enormous array-like observedSessionIds with a typed invalid result', () => {
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: { length: 1_000_000_000 } })).toEqual({
      status: 'invalid',
    });
    const fakeArray = Object.create(Array.prototype) as unknown[];
    Object.defineProperty(fakeArray, 'length', { value: 1_000_000_000 });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: fakeArray })).toEqual({
      status: 'invalid',
    });
  });

  it('refuses __proto__, constructor and prototype own keys with a typed invalid result', () => {
    const fromJson = JSON.parse(`{ ${JSON.stringify(validRawRecord()).slice(1, -1)}, "__proto__": { "polluted": true } }`) as unknown;
    expect(parseSegmentedJournalEntryStateRecord(fromJson)).toEqual({ status: 'invalid' });
    for (const key of ['constructor', 'prototype']) {
      const record: Record<string, unknown> = { ...validRawRecord() };
      Object.defineProperty(record, key, { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
      expect(parseSegmentedJournalEntryStateRecord(record), key).toEqual({ status: 'invalid' });
    }
    expect(parseSegmentedJournalEntryStateRecord(validRawRecord())).toMatchObject({ status: 'ok' });
  });

  it('refuses over-limit input by its bounded cost, with a typed invalid result', () => {
    expect(
      parseSegmentedJournalEntryStateRecord({
        ...validRawRecord(),
        observedSessionIds: Array.from({ length: 1025 }, (_, index) => `s-${index}`),
      }),
    ).toEqual({ status: 'invalid' });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds: new Array(1_000_000).fill('s') })).toEqual({
      status: 'invalid',
    });
    expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), detail: 'x'.repeat(20_000) })).toEqual({
      status: 'invalid',
    });
  });

  it('refuses empty or whitespace-only id and attemptId', () => {
    for (const field of ['id', 'attemptId']) {
      for (const bad of ['', '  \t\n']) {
        expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), [field]: bad }), field).toEqual({ status: 'invalid' });
      }
    }
  });

  it('refuses a missing or undeclared action', () => {
    const missing = validRawRecord();
    delete missing['action'];
    expect(parseSegmentedJournalEntryStateRecord(missing)).toEqual({ status: 'invalid' });
    for (const action of ['launch', '', 'toString', 5, null]) {
      expect(parseSegmentedJournalEntryStateRecord({ ...validRawRecord(), action }), String(action)).toEqual({ status: 'invalid' });
    }
  });
});

describe('parseVersionedJournalEntryStateRecord', () => {
  const invalid = { status: 'invalid' };

  it('accepts a valid minimal record for every declared action', () => {
    for (const action of ['dispatch', 'reconcile', 'stop', 'collect', 'forge', 'accept', 'release-held']) {
      expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), action }), action).toMatchObject({
        status: 'ok',
        schemaVersion: 1,
        record: { id: 'e1', attemptId: 'att-1', action },
      });
    }
  });

  it('accepts a long stored detail and refuses an over-limit string whatever its schemaVersion', () => {
    expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), detail: 'x'.repeat(20_000) })).toMatchObject({
      status: 'ok',
    });
    const overLimit = 'x'.repeat(1_048_577);
    expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), detail: overLimit })).toEqual(invalid);
    expect(parseVersionedJournalEntryStateRecord({ schemaVersion: 2, detail: overLimit })).toEqual(invalid);
  });

  it('refuses null and undefined', () => {
    expect(parseVersionedJournalEntryStateRecord(null)).toEqual(invalid);
    expect(parseVersionedJournalEntryStateRecord(undefined)).toEqual(invalid);
  });

  it('refuses a Proxy and a throwing getter without running traps or getters', () => {
    let getterCalls = 0;
    const withGetter = validRawRecord();
    Object.defineProperty(withGetter, 'id', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    expect(parseVersionedJournalEntryStateRecord(withGetter)).toEqual(invalid);
    expect(getterCalls).toBe(0);

    const traps: string[] = [];
    const handler = new Proxy({} as ProxyHandler<object>, {
      get(_target, trap) {
        traps.push(String(trap));
        return undefined;
      },
    });
    expect(parseVersionedJournalEntryStateRecord(new Proxy(validRawRecord(), handler))).toEqual(invalid);
    expect(traps).toEqual([]);
  });

  it('refuses empty or non-string id and attemptId', () => {
    for (const field of ['id', 'attemptId']) {
      const missing = validRawRecord();
      delete missing[field];
      expect(parseVersionedJournalEntryStateRecord(missing), field).toEqual(invalid);
      for (const bad of ['', '  \t\n', 5, null]) {
        expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), [field]: bad }), field).toEqual(invalid);
      }
    }
  });

  it('refuses missing or undeclared action', () => {
    const missing = validRawRecord();
    delete missing['action'];
    expect(parseVersionedJournalEntryStateRecord(missing)).toEqual(invalid);
    for (const action of ['launch', '', 'toString', 5, null]) {
      expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), action }), String(action)).toEqual(invalid);
    }
  });

  it('refuses prototype-polluting keys, sparse arrays, and over-limit arrays', () => {
    const fromJson = JSON.parse(`{ ${JSON.stringify(validRawRecord()).slice(1, -1)}, "__proto__": { "polluted": true } }`) as unknown;
    expect(parseVersionedJournalEntryStateRecord(fromJson)).toEqual(invalid);
    for (const key of ['constructor', 'prototype']) {
      expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), [key]: { polluted: true } }), key).toEqual(invalid);
    }
    const sparse: unknown[] = ['s-1'];
    sparse[2] = 's-3';
    const lying = Object.create(Array.prototype) as unknown[];
    Object.defineProperty(lying, 'length', { value: 1_000_000_000 });
    for (const observedSessionIds of [5, { a: 'x' }, { length: 1_000_000_000 }, lying, sparse, new Array(1025).fill('s')]) {
      expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), observedSessionIds })).toEqual(invalid);
    }
  });

  it('refuses non-integer and string schemaVersion as unknown-version', () => {
    for (const schemaVersion of ['1', 1.5, 2]) {
      expect(parseVersionedJournalEntryStateRecord({ ...validRawRecord(), schemaVersion }), String(schemaVersion)).toEqual({
        status: 'unknown-version',
      });
    }
  });
});

describe('segmented append and read refuse hostile raw records', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-journal-hostile-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  async function segmentedLayout(): Promise<{ journalDir: string; stateDir: string }> {
    const stateDir = path.join(tempDir, 'state');
    const journalDir = path.join(stateDir, 'journal');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, ACTIVE), '');
    await writeManifest(path.join(journalDir, MANIFEST_FILE_NAME), { schemaVersion: 1, generation: 1, active: ACTIVE, sealed: [] });
    await fs.writeFile(path.join(stateDir, 'journal.json'), JSON.stringify([{ schemaVersion: JOURNAL_SENTINEL_SCHEMA_VERSION }]));
    return { journalDir, stateDir };
  }

  it('appendSegmentedEntry refuses hostile raw entries with JournalSegmentError invalid-entry and writes nothing', async () => {
    const { journalDir } = await segmentedLayout();
    let getterCalls = 0;
    const throwingGetter = { ...validRawRecord('e-getter') } as Record<string, unknown>;
    Object.defineProperty(throwingGetter, 'id', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    const hostile: unknown[] = [null, undefined, throwingGetter, { ...validRawRecord('e-wrong'), id: 5 }];
    const before = await fs.readFile(path.join(journalDir, ACTIVE), 'utf8');

    const manifest = { schemaVersion: 1 as const, generation: 1, active: ACTIVE, sealed: [] };
    for (const raw of hostile) {
      await expect(
        appendSegmentedEntry({
          journalDir,
          manifest,
          index: new SegmentIndex(),
          entry: raw,
          parseRecord: parseSegmentedJournalEntryStateRecord,
        }),
      ).rejects.toMatchObject({ code: 'invalid-entry' });
    }
    await expect(
      appendSegmentedEntry({
        journalDir,
        manifest,
        index: new SegmentIndex(),
        entry: { ...validRawRecord('e-version'), schemaVersion: 2 },
        parseRecord: parseSegmentedJournalEntryStateRecord,
      }),
    ).rejects.toBeInstanceOf(StateFileUnknownVersionError);

    expect(getterCalls).toBe(0);
    expect(await fs.readFile(path.join(journalDir, ACTIVE), 'utf8')).toBe(before);
  });

  it('listing refuses on-disk records with a non-iterable, lying or prototype-polluting shape', async () => {
    const serialized = [
      JSON.stringify({ ...validRawRecord('e-non-iterable'), observedSessionIds: 5 }),
      JSON.stringify({ ...validRawRecord('e-lying'), observedSessionIds: { length: 1_000_000_000 } }),
      `${JSON.stringify(validRawRecord('e-proto')).slice(0, -1)},"__proto__":{"polluted":true}}`,
    ];
    for (const line of serialized) {
      const { journalDir, stateDir } = await segmentedLayout();
      await fs.writeFile(path.join(journalDir, ACTIVE), `${line}\n`);
      const before = await fs.readFile(path.join(journalDir, ACTIVE), 'utf8');
      const adapter = new ExecutionJournalAdapter({ stateDir });

      await expect(adapter.listJournalEntriesForAttempt('att-1')).rejects.toThrow('is invalid');
      expect(await fs.readFile(path.join(journalDir, ACTIVE), 'utf8')).toBe(before);
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
