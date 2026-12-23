import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IncidentStoreRecord } from '../../../application/ports/out/IncidentStorePort.out-port.js';
import { INCIDENT_COUNT_KEYS } from '../../../domain/incident-record.js';
import { INVARIANT_IDS } from '../../../domain/invariant-checks.js';
import { IncidentStoreAdapter } from '../IncidentStoreAdapter.adapter.js';
import { withFileLock } from '../file-store.js';

const invariantId = INVARIANT_IDS[0];
if (invariantId === undefined) {
  throw new Error('the incident store test needs at least one invariant id');
}

function makeRecord(overrides: Partial<IncidentStoreRecord> = {}): IncidentStoreRecord {
  return {
    invariantId,
    recordedAtIso: '2026-12-18T12:00:00.000Z',
    summary: 'invariant check failed',
    detail: 'one bounded observation',
    reason: 'the invariant did not hold',
    reasonCode: 'probe-failed',
    counts: [{ code: 'checks', count: 1 }],
    ...overrides,
  };
}

/** A lock wait no loaded host reaches: a test that queues for the lock must not depend on how fast the disk syncs. */
const PATIENT_LOCK_TIMEOUT_MS = 60_000;
const PATIENT_TEST_TIMEOUT_MS = 90_000;

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Resolves once the lock is held, so the caller never races the acquisition. */
async function holdLock(lockPath: string): Promise<{ readonly release: () => Promise<void> }> {
  const acquired = deferred();
  const released = deferred();
  const held = withFileLock(
    lockPath,
    async () => {
      acquired.resolve();
      await released.promise;
    },
    { timeoutMs: 2_000 },
  );
  await Promise.race([acquired.promise, held]);
  return {
    release: async () => {
      released.resolve();
      await held;
    },
  };
}

describe('IncidentStoreAdapter', () => {
  let stateDir: string;
  let sentinelDir: string;
  let activePath: string;
  let indexPath: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-store-'));
    sentinelDir = join(stateDir, 'sentinel');
    activePath = join(sentinelDir, 'incidents.jsonl');
    indexPath = join(sentinelDir, 'incidents.index.json');
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('appends and lists a record in append order', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const first = makeRecord({ summary: 'first' });
    const second = makeRecord({ summary: 'second' });

    await expect(adapter.appendIncident(first)).resolves.toEqual({ outcome: 'appended' });
    await expect(adapter.appendIncident(second)).resolves.toEqual({ outcome: 'appended' });

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({
      outcome: 'listed',
      incidents: [first, second],
    });
    const mode = (await fs.stat(activePath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('concurrent append preserves every record under doctor.lock without interleaving, across rotations', async () => {
    const probe = JSON.stringify(makeRecord({ summary: 'concurrent-00', detail: 'detail-00' })).length + 1;
    const adapter = new IncidentStoreAdapter({ stateDir, lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS, maxFileBytes: probe * 3 + 8 });
    const records = Array.from({ length: 20 }, (_, index) =>
      makeRecord({ summary: `concurrent-${String(index).padStart(2, '0')}`, detail: `detail-${String(index).padStart(2, '0')}` }),
    );

    const results = await Promise.all(records.map((record) => adapter.appendIncident(record)));
    expect(results).toEqual(records.map(() => ({ outcome: 'appended' })));

    const names = await fs.readdir(sentinelDir);
    const sealed = names.filter((name) => /^incidents\.jsonl\.\d+$/.test(name));
    expect(sealed.length).toBeGreaterThanOrEqual(1);

    const listed = await adapter.listIncidents({});
    expect(listed.outcome).toBe('listed');
    if (listed.outcome !== 'listed') {
      return;
    }
    const summaries = listed.incidents.map((record) => record.summary);
    expect(summaries).toHaveLength(records.length);
    expect(new Set(summaries).size).toBe(records.length);
    expect(new Set(summaries)).toEqual(new Set(records.map((record) => record.summary)));

    for (const name of ['incidents.jsonl', ...sealed]) {
      const raw = await fs.readFile(join(sentinelDir, name), 'utf8');
      for (const line of raw.split('\n').filter((entry) => entry.length > 0)) {
        expect(() => JSON.parse(line) as unknown).not.toThrow();
      }
    }
  }, PATIENT_TEST_TIMEOUT_MS);

  it('an append succeeds while a list is still reading a slow sealed segment', async () => {
    const probe = JSON.stringify(makeRecord({ summary: 'row-0' })).length + 1;
    const adapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: probe + 8, lockTimeoutMs: 1_000 });
    for (let index = 0; index < 4; index += 1) {
      await expect(adapter.appendIncident(makeRecord({ summary: `row-${index}` }))).resolves.toEqual({ outcome: 'appended' });
    }
    const original = fs.open.bind(fs);
    let slowReads = 0;
    const reading = deferred();
    const finishReading = deferred();
    const spy = vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      if (/incidents\.jsonl\.\d+$/.test(String(args[0]))) {
        slowReads += 1;
        reading.resolve();
        await finishReading.promise;
      }
      return await (original as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.open);
    const listing = adapter.listIncidents({});
    // the segment read stays open until the append has answered: a list that kept the lock would refuse it with lock-timeout
    await Promise.race([reading.promise, listing]);
    const appended = await adapter.appendIncident(makeRecord({ summary: 'row-4' }));
    finishReading.resolve();
    const listed = await listing;
    spy.mockRestore();
    expect(appended).toEqual({ outcome: 'appended' });
    expect(slowReads).toBeGreaterThan(0);
    expect(listed.outcome === 'listed' && listed.incidents.slice(0, 4).map((row) => row.summary)).toEqual(['row-0', 'row-1', 'row-2', 'row-3']);
  });

  it('lists under doctor.lock: a held lock makes the listing unavailable, never a partial list', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir, lockTimeoutMs: 20 });
    await adapter.appendIncident(makeRecord({ summary: 'one' }));
    const lockPath = join(sentinelDir, 'doctor.lock');
    const held = await holdLock(lockPath);
    await expect(adapter.listIncidents({})).resolves.toEqual({ outcome: 'unreadable', reasonCode: 'store-unreadable' });
    await held.release();
    const after = await adapter.listIncidents({});
    expect(after.outcome === 'listed' && after.incidents.length).toBe(1);
  });

  it('a rotation between the directory read and the active read cannot produce an incomplete list', async () => {
    const probe = JSON.stringify(makeRecord({ summary: 'row-0' })).length + 1;
    const adapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: probe * 2 + 8, lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS });
    await adapter.appendIncident(makeRecord({ summary: 'row-0' }));
    await adapter.appendIncident(makeRecord({ summary: 'row-1' }));
    const original = fs.readdir.bind(fs);
    let armed = true;
    let rotation: Promise<unknown> = Promise.resolve();
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      const result = await (original as (...a: unknown[]) => Promise<unknown>)(...args);
      if (armed) {
        armed = false;
        // the third row rotates the full active file right after this listing read the directory
        rotation = adapter.appendIncident(makeRecord({ summary: 'row-2' }));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return result;
    }) as unknown as typeof fs.readdir);
    const listed = await adapter.listIncidents({});
    spy.mockRestore();
    await rotation;
    expect(listed.outcome).toBe('listed');
    if (listed.outcome === 'listed') {
      expect(listed.incidents.map((row) => row.summary)).toEqual(['row-0', 'row-1']);
    }
    const final = await adapter.listIncidents({});
    expect(final.outcome === 'listed' && final.incidents.map((row) => row.summary)).toEqual(['row-0', 'row-1', 'row-2']);
  });

  it('a FIFO, an unreadable file or a wrong-length file in place of a sealed segment is refused by list and append', async () => {
    const make = async (kind: 'fifo' | 'eacces' | 'length'): Promise<string> => {
      const dir = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-sealed-kind-'));
      const sentinel = join(dir, 'sentinel');
      await fs.mkdir(sentinel, { recursive: true });
      const row = `${JSON.stringify(makeRecord())}\n`;
      await fs.writeFile(
        join(sentinel, 'incidents.index.json'),
        JSON.stringify({ schemaVersion: 1, segments: [{ sequence: 1, fileName: 'incidents.jsonl.1', bytes: Buffer.byteLength(row) }] }),
      );
      const segment = join(sentinel, 'incidents.jsonl.1');
      if (kind === 'fifo') {
        execFileSync('mkfifo', [segment]);
      } else {
        await fs.writeFile(segment, kind === 'length' ? `${row}${row}` : row);
        if (kind === 'eacces') {
          await fs.chmod(segment, 0o000);
        }
      }
      return dir;
    };
    for (const kind of ['fifo', 'eacces', 'length'] as const) {
      const dir = await make(kind);
      try {
        const sealed = new IncidentStoreAdapter({ stateDir: dir });
        const listed = await sealed.listIncidents({});
        expect(listed.outcome).toBe('unreadable');
        await expect(sealed.appendIncident(makeRecord())).resolves.toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('run counts codes pass the same screening as the other text fields', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const token = ['ghp', '_', 'abcdefghij0123456789'].join('');
    await expect(adapter.appendIncident(makeRecord({ counts: [{ code: token, count: 2 }] }))).resolves.toEqual({ outcome: 'appended' });
    const raw = await fs.readFile(activePath, 'utf8');
    expect(raw).not.toContain(token);
    const listed = await adapter.listIncidents({});
    expect(listed.outcome === 'listed' && listed.incidents[0]?.counts).toEqual([{ code: 'redacted:github-token', count: 2 }]);
    // a hand-written row left by an older writer is screened on read too
    await fs.appendFile(activePath, `${JSON.stringify({ ...makeRecord(), counts: [{ code: token, count: 1 }] })}\n`);
    const again = await adapter.listIncidents({});
    expect(again.outcome === 'listed' && again.incidents[1]?.counts).toEqual([{ code: 'redacted:github-token', count: 1 }]);
  });

  it('every count key the domain can emit is appended and listed unchanged', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const counts = INCIDENT_COUNT_KEYS.map((code, index) => ({ code, count: index }));
    await expect(adapter.appendIncident(makeRecord({ counts }))).resolves.toEqual({ outcome: 'appended' });
    const listed = await adapter.listIncidents({});
    expect(listed.outcome === 'listed' && listed.incidents[0]?.counts).toEqual(counts);
  });

  it('appends re-check sealed segments by size without re-reading them', async () => {
    const probe = JSON.stringify(makeRecord()).length + 1;
    const adapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: probe + 8 });
    for (let index = 0; index < 4; index += 1) {
      await expect(adapter.appendIncident(makeRecord({ summary: `s-${index}` }))).resolves.toEqual({ outcome: 'appended' });
    }
    const opened: string[] = [];
    const original = fs.open.bind(fs);
    const spy = vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      opened.push(String(args[0]));
      return await (original as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.open);
    await adapter.appendIncident(makeRecord({ summary: 's-4' }));
    spy.mockRestore();
    expect(opened.filter((path) => /incidents\.jsonl\.\d+$/.test(path))).toEqual([]);
  });

  it('crash mid-write ignores the partial trailing line and truncates it before the next append', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    await adapter.appendIncident(makeRecord({ summary: 'complete' }));
    await fs.appendFile(activePath, '{"summary":"torn');

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({
      outcome: 'listed',
      incidents: [makeRecord({ summary: 'complete' })],
    });

    await expect(
      adapter.appendIncident(makeRecord({ summary: 'after-crash' })),
    ).resolves.toEqual({ outcome: 'appended' });

    const raw = await fs.readFile(activePath, 'utf8');
    expect(raw).not.toContain('torn');
    expect(raw.endsWith('\n')).toBe(true);
    const after = await adapter.listIncidents({});
    expect(after).toEqual({
      outcome: 'listed',
      incidents: [makeRecord({ summary: 'complete' }), makeRecord({ summary: 'after-crash' })],
    });
  });

  it('rotation preserves order across multiple segments and the segment index', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: 1_000 });
    const records = ['one', 'two', 'three'].map((summary) =>
      makeRecord({ summary, detail: 'd'.repeat(500) }),
    );

    for (const record of records) {
      await expect(adapter.appendIncident(record)).resolves.toEqual({ outcome: 'appended' });
    }

    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      schemaVersion: number;
      segments: { sequence: number; fileName: string; bytes: number }[];
    };
    expect(index.schemaVersion).toBe(1);
    expect(index.segments.map((segment) => segment.sequence)).toEqual([1, 2]);
    expect(index.segments.map((segment) => segment.fileName)).toEqual([
      'incidents.jsonl.1',
      'incidents.jsonl.2',
    ]);
    await expect(fs.stat(join(sentinelDir, 'incidents.jsonl.1'))).resolves.toBeDefined();
    await expect(fs.stat(join(sentinelDir, 'incidents.jsonl.2'))).resolves.toBeDefined();

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({ outcome: 'listed', incidents: records });
  });

  it('recovers a sealed segment left unindexed by a crash between rename and index update', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: 1_000 });
    const first = makeRecord({ summary: 'sealed-one', detail: 'd'.repeat(500) });
    const second = makeRecord({ summary: 'sealed-two', detail: 'd'.repeat(500) });
    const third = makeRecord({ summary: 'active-three', detail: 'd'.repeat(500) });

    await expect(adapter.appendIncident(first)).resolves.toEqual({ outcome: 'appended' });
    await expect(adapter.appendIncident(second)).resolves.toEqual({ outcome: 'appended' });

    const beforeCrash = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      segments: { sequence: number }[];
    };
    expect(beforeCrash.segments.map((segment) => segment.sequence)).toEqual([1]);
    await fs.rename(activePath, join(sentinelDir, 'incidents.jsonl.2'));

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({ outcome: 'listed', incidents: [first, second] });
    const afterRead = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      segments: { sequence: number }[];
    };
    expect(afterRead.segments.map((segment) => segment.sequence)).toEqual([1]);

    await expect(adapter.appendIncident(third)).resolves.toEqual({ outcome: 'appended' });
    const repaired = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      segments: { sequence: number }[];
    };
    expect(repaired.segments.map((segment) => segment.sequence)).toEqual([1, 2]);
    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'listed',
      incidents: [first, second, third],
    });
  });

  it('recovers the first sealed segment when the crash happened before an index existed', async () => {
    const first = makeRecord({ summary: 'first-crash' });
    const second = makeRecord({ summary: 'after-first-crash' });
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(
      join(sentinelDir, 'incidents.jsonl.1'),
      `${JSON.stringify(first)}\n`,
    );
    const adapter = new IncidentStoreAdapter({ stateDir });

    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'listed',
      incidents: [first],
    });
    await expect(adapter.appendIncident(second)).resolves.toEqual({ outcome: 'appended' });
    const repaired = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      segments: { sequence: number }[];
    };
    expect(repaired.segments.map((segment) => segment.sequence)).toEqual([1]);
    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'listed',
      incidents: [first, second],
    });
  });

  it('secret-shaped field never reaches disk', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const secret = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const result = await adapter.appendIncident(makeRecord({ summary: secret }));

    expect(result).toEqual({ outcome: 'appended' });
    expect(JSON.stringify(result)).not.toContain(secret);
    const raw = await fs.readFile(activePath, 'utf8');
    expect(raw).not.toContain(secret);
    expect(raw).toContain('redacted:aws-access-key');
    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({
      outcome: 'listed',
      incidents: [makeRecord({ summary: 'redacted:aws-access-key' })],
    });
  });

  it('screens free text again when a valid-shaped row is read from disk', async () => {
    const accessKey = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const githubToken = ['ghp_', 'abcdefghijklmnopqrstuvwx'].join('');
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(
      activePath,
      `${JSON.stringify(
        makeRecord({ summary: accessKey, detail: githubToken, reason: accessKey }),
      )}\n`,
    );
    const adapter = new IncidentStoreAdapter({ stateDir });

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({
      outcome: 'listed',
      incidents: [
        makeRecord({
          summary: 'redacted:aws-access-key',
          detail: 'redacted:github-token',
          reason: 'redacted:aws-access-key',
        }),
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(accessKey);
    expect(JSON.stringify(listed)).not.toContain(githubToken);
  });

  it('caps every free-text field before serialization', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    await adapter.appendIncident(
      makeRecord({ summary: 's'.repeat(700), detail: 'd'.repeat(2_100), reason: 'r'.repeat(1_100) }),
    );

    const listed = await adapter.listIncidents({});
    expect(listed).toEqual({
      outcome: 'listed',
      incidents: [
        makeRecord({ summary: 's'.repeat(600), detail: 'd'.repeat(2_000), reason: 'r'.repeat(1_000) }),
      ],
    });
  });

  it('screens a control-obfuscated secret shape before storing free text', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const strippedSecret = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const obfuscated = `AKIA${String.fromCharCode(1)}ABCDEFGHIJKLMNOP`;
    await expect(adapter.appendIncident(makeRecord({ summary: obfuscated }))).resolves.toEqual({
      outcome: 'appended',
    });

    const raw = await fs.readFile(activePath, 'utf8');
    expect(raw).not.toContain(strippedSecret);
    expect(raw).toContain('redacted:aws-access-key');
  });

  it('returns an empty list when the incident store does not exist yet', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    await expect(adapter.listIncidents({})).resolves.toEqual({ outcome: 'listed', incidents: [] });
  });

  it('refuses malformed JSONL rows and corrupt segment index without overwriting them', async () => {
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(activePath, '{not-json}\n');
    const adapter = new IncidentStoreAdapter({ stateDir });

    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'malformed-row',
    });
    await expect(adapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });
    await expect(fs.readFile(activePath, 'utf8')).resolves.toBe('{not-json}\n');
  });

  it('refuses a corrupt segment index without overwriting or rotating it', async () => {
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(indexPath, '{not-json}\n');
    await fs.writeFile(activePath, '');
    const adapter = new IncidentStoreAdapter({ stateDir });

    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'malformed-index',
    });
    await expect(adapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });
    await expect(fs.readFile(indexPath, 'utf8')).resolves.toBe('{not-json}\n');
  });

  it('refuses null, undefined, non-arrays, sparse arrays, wrong primitives, and prototype-polluting keys', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const valid = makeRecord();
    const sparse = new Array(3);
    const polluted = Object.defineProperty({ ...valid }, '__proto__', {
      value: { polluted: true },
      enumerable: true,
    });
    const nestedPolluted = Object.defineProperty(
      { code: 'checks', count: 1 },
      'constructor',
      { value: { polluted: true }, enumerable: true },
    );
    const invalidValues: unknown[] = [
      null,
      undefined,
      42,
      'record',
      [],
      { ...valid, counts: {} },
      { ...valid, counts: sparse },
      { ...valid, summary: 42 },
      { ...valid, unexpected: true },
      polluted,
      { ...valid, counts: [nestedPolluted] },
    ];

    for (const invalid of invalidValues) {
      await expect(adapter.appendIncident(invalid)).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'invalid-input',
      });
      await expect(adapter.listIncidents(invalid)).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'invalid-input',
      });
    }
  });

  it('refuses a throwing getter and a Proxy without invoking traps', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir });
    const getter = vi.fn(() => {
      throw new Error('must not run');
    });
    const withGetter = Object.defineProperty(makeRecord(), 'summary', {
      enumerable: true,
      get: getter,
    });
    const trap = vi.fn(() => {
      throw new Error('must not run');
    });
    const proxy = new Proxy(makeRecord(), {
      get: trap,
      ownKeys: trap,
    });

    await expect(adapter.appendIncident(withGetter)).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'hostile-input',
    });
    await expect(adapter.listIncidents(withGetter)).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'hostile-input',
    });
    await expect(adapter.appendIncident(proxy)).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'hostile-input',
    });
    await expect(adapter.listIncidents(proxy)).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'hostile-input',
    });
    expect(getter).not.toHaveBeenCalled();
    expect(trap).not.toHaveBeenCalled();
  });

  it('returns lock-timeout when doctor.lock is held past lockTimeoutMs', async () => {
    const adapter = new IncidentStoreAdapter({ stateDir, lockTimeoutMs: 20 });
    const lockPath = join(sentinelDir, 'doctor.lock');
    const held = await holdLock(lockPath);

    await expect(adapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'lock-timeout',
    });

    await held.release();
  });

  it('refuses symlinks and unreadable segment or index files', async () => {
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.symlink(join(stateDir, 'outside'), activePath);
    const symlinkAdapter = new IncidentStoreAdapter({ stateDir });
    await expect(symlinkAdapter.listIncidents({})).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'store-unreadable',
    });
    await expect(symlinkAdapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });

    const directoryState = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-directory-'));
    try {
      const directorySentinel = join(directoryState, 'sentinel');
      await fs.mkdir(directorySentinel, { recursive: true });
      await fs.mkdir(join(directorySentinel, 'incidents.jsonl'));
      const directoryAdapter = new IncidentStoreAdapter({ stateDir: directoryState });
      await expect(directoryAdapter.listIncidents({})).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'store-unreadable',
      });
      await expect(directoryAdapter.appendIncident(makeRecord())).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    } finally {
      await fs.rm(directoryState, { recursive: true, force: true });
    }

    const indexState = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-index-'));
    try {
      const indexSentinel = join(indexState, 'sentinel');
      await fs.mkdir(indexSentinel, { recursive: true });
      await fs.symlink(join(indexState, 'outside-index'), join(indexSentinel, 'incidents.index.json'));
      const indexAdapter = new IncidentStoreAdapter({ stateDir: indexState });
      await expect(indexAdapter.listIncidents({})).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'store-unreadable',
      });
      await expect(indexAdapter.appendIncident(makeRecord())).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    } finally {
      await fs.rm(indexState, { recursive: true, force: true });
    }
  });

  it('refuses an unreadable sealed segment and a non-regular segment index', async () => {
    const sealedState = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-sealed-'));
    try {
      const sealedSentinel = join(sealedState, 'sentinel');
      await fs.mkdir(sealedSentinel, { recursive: true });
      await fs.writeFile(
        join(sealedSentinel, 'incidents.index.json'),
        JSON.stringify({
          schemaVersion: 1,
          segments: [{ sequence: 1, fileName: 'incidents.jsonl.1', bytes: 1 }],
        }),
      );
      await fs.symlink(join(sealedState, 'outside-segment'), join(sealedSentinel, 'incidents.jsonl.1'));
      const sealedAdapter = new IncidentStoreAdapter({ stateDir: sealedState });
      await expect(sealedAdapter.listIncidents({})).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'store-unreadable',
      });
      await expect(sealedAdapter.appendIncident(makeRecord())).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    } finally {
      await fs.rm(sealedState, { recursive: true, force: true });
    }

    const directoryIndexState = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-index-directory-'));
    try {
      const directoryIndexSentinel = join(directoryIndexState, 'sentinel');
      await fs.mkdir(directoryIndexSentinel, { recursive: true });
      await fs.mkdir(join(directoryIndexSentinel, 'incidents.index.json'));
      const directoryIndexAdapter = new IncidentStoreAdapter({ stateDir: directoryIndexState });
      await expect(directoryIndexAdapter.listIncidents({})).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'store-unreadable',
      });
      await expect(directoryIndexAdapter.appendIncident(makeRecord())).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    } finally {
      await fs.rm(directoryIndexState, { recursive: true, force: true });
    }
  });

  it('does not treat a present empty index and missing active file as an empty store', async () => {
    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(indexPath, '{"schemaVersion":1,"segments":[]}\n');
    const adapter = new IncidentStoreAdapter({ stateDir });

    await expect(adapter.listIncidents({})).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'malformed-index',
    });
    await expect(adapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
    });
  });

  it('refuses a rotation before it writes an index larger than the reader cap', async () => {
    await fs.mkdir(sentinelDir, { recursive: true });
    const row = `${JSON.stringify(makeRecord())}\n`;
    const rowBytes = Buffer.byteLength(row);
    const existingIndex = `${JSON.stringify({
      schemaVersion: 1,
      segments: [{ sequence: 1, fileName: 'incidents.jsonl.1', bytes: rowBytes }],
    })}\n`;
    const nextIndex = `${JSON.stringify({
      schemaVersion: 1,
      segments: [
        { sequence: 1, fileName: 'incidents.jsonl.1', bytes: rowBytes },
        { sequence: 2, fileName: 'incidents.jsonl.2', bytes: rowBytes },
      ],
    })}\n`;
    expect(Buffer.byteLength(existingIndex)).toBeLessThanOrEqual(140);
    expect(Buffer.byteLength(nextIndex)).toBeGreaterThan(140);

    await fs.writeFile(join(sentinelDir, 'incidents.jsonl.1'), row);
    await fs.writeFile(indexPath, existingIndex);
    await fs.writeFile(activePath, row);
    const adapter = new IncidentStoreAdapter({
      stateDir,
      maxFileBytes: rowBytes + 1,
      indexMaxBytes: 140,
    });

    await expect(adapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'log-budget-exhausted',
    });
    await expect(fs.readFile(indexPath, 'utf8')).resolves.toBe(existingIndex);
    await expect(fs.readFile(activePath, 'utf8')).resolves.toBe(row);
    await expect(fs.stat(join(sentinelDir, 'incidents.jsonl.2'))).rejects.toThrow();
  });

  it('refuses an oversized record and an oversized segment', async () => {
    const smallAdapter = new IncidentStoreAdapter({ stateDir, maxFileBytes: 64 });
    await expect(smallAdapter.appendIncident(makeRecord())).resolves.toEqual({
      outcome: 'refused',
      reasonCode: 'log-budget-exhausted',
    });

    await fs.mkdir(sentinelDir, { recursive: true });
    await fs.writeFile(activePath, 'x'.repeat(65));
    await expect(smallAdapter.listIncidents({})).resolves.toEqual({
      outcome: 'unreadable',
      reasonCode: 'store-too-large',
    });

    const sealedState = await fs.mkdtemp(join(tmpdir(), 'fleet-incident-oversized-sealed-'));
    try {
      const sealedSentinel = join(sealedState, 'sentinel');
      await fs.mkdir(sealedSentinel, { recursive: true });
      await fs.writeFile(join(sealedSentinel, 'incidents.jsonl.1'), 'x'.repeat(513));
      await fs.writeFile(
        join(sealedSentinel, 'incidents.index.json'),
        JSON.stringify({
          schemaVersion: 1,
          segments: [{ sequence: 1, fileName: 'incidents.jsonl.1', bytes: 513 }],
        }),
      );
      const sealedAdapter = new IncidentStoreAdapter({ stateDir: sealedState, maxFileBytes: 512 });
      await expect(sealedAdapter.listIncidents({})).resolves.toEqual({
        outcome: 'unreadable',
        reasonCode: 'store-too-large',
      });
      await expect(sealedAdapter.appendIncident(makeRecord())).resolves.toEqual({
        outcome: 'refused',
        reasonCode: 'store-unreadable',
      });
    } finally {
      await fs.rm(sealedState, { recursive: true, force: true });
    }
  });

  it('keeps multiple in-memory rotations queryable', async () => {
    const adapter = new IncidentStoreAdapter({ maxFileBytes: 700 });
    const records = ['one', 'two', 'three'].map((summary) =>
      makeRecord({ summary, detail: 'd'.repeat(300) }),
    );
    for (const record of records) {
      await expect(adapter.appendIncident(record)).resolves.toEqual({ outcome: 'appended' });
    }

    await expect(adapter.listIncidents()).resolves.toEqual({
      outcome: 'listed',
      incidents: records,
    });
  });
});
