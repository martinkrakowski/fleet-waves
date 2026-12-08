import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ReadOnlyStateStoreError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  StateFileUnknownVersionError,
} from '../file-store.js';
import {
  parseVersionedSeatObservationStateRecord,
  SeatObservationRepositoryAdapter,
} from '../SeatObservationRepositoryAdapter.adapter.js';
import type { SeatObservationRecord } from '../../../domain/execution-records.js';

function observation(
  observationId: string,
  overrides: Partial<SeatObservationRecord> = {},
): SeatObservationRecord {
  return {
    version: 1,
    observationId,
    seatId: 'seat-1',
    outcome: 'rate-limited',
    observedAtIso: '2026-11-06T00:00:00.000Z',
    subject: { attemptId: 'attempt-1' },
    via: 'cli',
    ...overrides,
  };
}

describe('SeatObservationRepositoryAdapter (memory mode)', () => {
  let adapter: SeatObservationRepositoryAdapter;

  beforeEach(() => {
    adapter = new SeatObservationRepositoryAdapter();
  });

  it('appends and lists in append order, narrowed by seatId', async () => {
    expect(await adapter.listSeatObservations()).toEqual([]);
    const first = observation('obs-1', { seatId: 'seat-1' });
    const second = observation('obs-2', { seatId: 'seat-2', subject: { reviewRequestId: 'rr-1' } });
    expect(await adapter.appendSeatObservation(first)).toBe('appended');
    expect(await adapter.appendSeatObservation(second)).toBe('appended');
    expect(await adapter.listSeatObservations()).toEqual([first, second]);
    expect(await adapter.listSeatObservations('seat-1')).toEqual([first]);
    expect(await adapter.listSeatObservations('other-seat')).toEqual([]);
  });

  it('is append-only: stored records are never rewritten or removed', async () => {
    const first = observation('obs-1');
    await adapter.appendSeatObservation(first);
    await adapter.appendSeatObservation(observation('obs-2', { outcome: 'timeout' }));
    const list = await adapter.listSeatObservations();
    expect(list[0]).toEqual(first);
    expect(list).toHaveLength(2);
  });

  it('refuses a repeated observationId as duplicate without writing', async () => {
    const first = observation('obs-1', { outcome: 'rate-limited' });
    expect(await adapter.appendSeatObservation(first)).toBe('appended');
    expect(await adapter.appendSeatObservation(observation('obs-1', { outcome: 'timeout' }))).toBe('duplicate');
    const list = await adapter.listSeatObservations();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(first);
  });

  it('refuses an unsafe observation id or seat id', async () => {
    for (const observationId of ['.', '..', '']) {
      await expect(adapter.appendSeatObservation(observation(observationId))).rejects.toThrow(
        'SeatObservationRepositoryAdapter refuses an unsafe observation id or seat id',
      );
    }
    for (const seatId of ['.', '..', '']) {
      await expect(adapter.appendSeatObservation(observation('obs-1', { seatId }))).rejects.toThrow(
        'SeatObservationRepositoryAdapter refuses an unsafe observation id or seat id',
      );
    }
  });

  it('refuses a record the reader would reject (extra subject property, bad date) without storing it', async () => {
    const extra = observation('obs-x', {
      subject: { attemptId: 'a1', extra: true } as unknown as SeatObservationRecord['subject'],
    });
    await expect(adapter.appendSeatObservation(extra)).rejects.toThrow();
    await expect(
      adapter.appendSeatObservation(observation('obs-y', { observedAtIso: 'not-a-date' })),
    ).rejects.toThrow();
    expect(await adapter.listSeatObservations()).toEqual([]);
  });

  it('parses into a record whose subject is a fresh object, not the caller\'s', () => {
    const input = { ...observation('obs-1'), schemaVersion: 1 };
    const parsed = parseVersionedSeatObservationStateRecord(input);
    expect(parsed.status).toBe('ok');
    if (parsed.status === 'ok') {
      expect(parsed.record.subject).toEqual(input.subject);
      expect(parsed.record.subject).not.toBe(input.subject);
    }
  });

  it('validates the same values it stores when a subject getter changes between reads', async () => {
    let reads = 0;
    const subject = {
      get attemptId(): string {
        reads += 1;
        return reads === 1 ? 'a1' : '';
      },
    };
    const outcome = await adapter
      .appendSeatObservation(observation('obs-g', { subject: subject as SeatObservationRecord['subject'] }))
      .catch(() => 'refused');
    const stored = await adapter.listSeatObservations();
    for (const item of stored) {
      expect((item.subject as { attemptId: string }).attemptId).not.toBe('');
    }
    expect(['appended', 'refused']).toContain(outcome);
  });

  it('applies the unsafe-id guard to the snapshot, not to a getter that changes', async () => {
    let reads = 0;
    const tricky = {
      ...observation('obs-t'),
      get seatId(): string {
        reads += 1;
        return reads === 1 ? 'seat-1' : '..';
      },
    } as SeatObservationRecord;
    await adapter.appendSeatObservation(tricky).catch(() => 'refused');
    for (const item of await adapter.listSeatObservations()) {
      expect(['.', '..']).not.toContain(item.seatId);
    }
  });

  it('refuses an unknown outcome or via', async () => {
    await expect(
      adapter.appendSeatObservation({ ...observation('obs-1'), outcome: 'bogus' as SeatObservationRecord['outcome'] }),
    ).rejects.toThrow();
    await expect(
      adapter.appendSeatObservation({ ...observation('obs-1'), via: 'web' as SeatObservationRecord['via'] }),
    ).rejects.toThrow();
  });

  it('isolates stored records from caller-retained aliases', async () => {
    const record = observation('obs-1');
    await adapter.appendSeatObservation(record);
    // Mutating the original object after append must not change the store.
    (record.subject as { attemptId: string }).attemptId = 'mutated';
    let list = await adapter.listSeatObservations();
    expect(list[0]).toEqual(observation('obs-1'));
    // Mutating a listed object must not change the store either.
    (list[0].subject as { attemptId: string }).attemptId = 'mutated-via-list';
    list = await adapter.listSeatObservations();
    expect(list[0]).toEqual(observation('obs-1'));
  });
});

describe('SeatObservationRepositoryAdapter (file mode)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-sr3-seat-observations-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  it('persists to seat-observations.json with schemaVersion 1 and re-reads from a second adapter', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    const record = observation('obs-1');
    expect(await adapter.appendSeatObservation(record)).toBe('appended');
    const onDisk: unknown[] = JSON.parse(await fs.readFile(path.join(stateDir, 'seat-observations.json'), 'utf8'));
    expect(onDisk).toHaveLength(1);
    expect((onDisk[0] as Record<string, unknown>).schemaVersion).toBe(1);

    const second = new SeatObservationRepositoryAdapter({ stateDir });
    expect(await second.listSeatObservations()).toEqual([record]);
  });

  it('does not write an invalid record to disk, so the store stays readable', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    await adapter.appendSeatObservation(observation('obs-1'));
    await expect(
      adapter.appendSeatObservation(
        observation('obs-2', {
          subject: { attemptId: 'a1', extra: true } as unknown as SeatObservationRecord['subject'],
        }),
      ),
    ).rejects.toThrow();
    const list = await new SeatObservationRepositoryAdapter({ stateDir }).listSeatObservations();
    expect(list.map((r) => r.observationId)).toEqual(['obs-1']);
  });

  it('refuses a symlinked store file, dangling or not, instead of reading it or calling it absent', async () => {
    const outside = path.join(stateDir, 'outside.json');
    await fs.writeFile(outside, JSON.stringify([]));
    const target = path.join(stateDir, 'seat-observations.json');
    await fs.symlink(outside, target);
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    const live = await adapter.listSeatObservations().catch((error: unknown) => error);
    expect(live).toBeInstanceOf(StateFileUnreadableError);
    expect((live as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((live as StateFileUnreadableError).message).toMatch(/regular file/);
    await fs.unlink(target);
    await fs.symlink(path.join(stateDir, 'nowhere.json'), target);
    const dangling = await adapter.listSeatObservations().catch((error: unknown) => error);
    expect(dangling).toBeInstanceOf(StateFileUnreadableError);
    expect((dangling as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((dangling as StateFileUnreadableError).message).toMatch(/regular file/);
    await expect(fs.stat(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses an oversized store file', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-observations.json'), Buffer.alloc(8 * 1024 * 1024 + 1, 32));
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    const refused = await adapter.listSeatObservations().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StateFileUnreadableError);
    expect((refused as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((refused as StateFileUnreadableError).message).toMatch(/bytes/);
    await expect(fs.stat(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('rejects a null or non-object record with the fixed adapter message, not a raw TypeError', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    for (const bad of [null, undefined, 'x', 7, []]) {
      await expect(adapter.appendSeatObservation(bad as unknown as SeatObservationRecord)).rejects.toThrow(
        'SeatObservationRepositoryAdapter refuses an invalid observation record',
      );
    }
    await expect(fs.stat(path.join(stateDir, 'seat-observations.json'))).rejects.toThrow();
  });

  it('parseVersionedSeatObservationStateRecord returns invalid, never throws, on a throwing getter', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile getter');
        },
      },
    );
    expect(parseVersionedSeatObservationStateRecord(hostile)).toEqual({ status: 'invalid' });
    const getterRecord = {
      schemaVersion: 1,
      version: 1,
      get observationId(): string {
        throw new Error('hostile getter');
      },
    };
    expect(parseVersionedSeatObservationStateRecord(getterRecord)).toEqual({ status: 'invalid' });
  });

  it('throws StateFileUnknownVersionError on schemaVersion 2 with no quarantine copy', async () => {
    await fs.writeFile(
      path.join(stateDir, 'seat-observations.json'),
      JSON.stringify([{ ...observation('obs-1'), schemaVersion: 2 }]),
    );
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnknownVersionError);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('throws StateFileUnreadableError on invalid JSON and keeps a quarantine copy', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-observations.json'), '{ not json');
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableError);
    const quarantine = await fs.readdir(path.join(stateDir, 'quarantine'));
    expect(quarantine.length).toBeGreaterThan(0);
  });
});

describe('parseVersionedSeatObservationStateRecord subject validation', () => {
  const base = {
    version: 1,
    observationId: 'obs-1',
    seatId: 'seat-1',
    outcome: 'rate-limited',
    observedAtIso: '2026-11-06T00:00:00.000Z',
    via: 'cli',
  } as const;

  it('accepts exactly { attemptId } or { reviewRequestId }', () => {
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { attemptId: 'a1' } }).status,
    ).toBe('ok');
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { reviewRequestId: 'rr1' } }).status,
    ).toBe('ok');
  });

  it('rejects subjects with extra properties', () => {
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { attemptId: 'a1', extra: true } })
        .status,
    ).toBe('invalid');
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { reviewRequestId: 'rr1', extra: true } })
        .status,
    ).toBe('invalid');
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { attemptId: 'a1', reviewRequestId: undefined } })
        .status,
    ).toBe('invalid');
  });

  it('rejects empty or both-key subjects', () => {
    expect(parseVersionedSeatObservationStateRecord({ ...base, subject: { attemptId: '' } }).status).toBe(
      'invalid',
    );
    expect(
      parseVersionedSeatObservationStateRecord({ ...base, subject: { attemptId: 'a1', reviewRequestId: 'rr1' } })
        .status,
    ).toBe('invalid');
    expect(parseVersionedSeatObservationStateRecord({ ...base, subject: {} }).status).toBe('invalid');
  });
});

describe('SeatObservationRepositoryAdapter (readOnly mode)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seat-observation-readonly-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  /** Every file under dir (recursive) with its sha256: the whole on-disk state. */
  async function snapshot(dir: string): Promise<Record<string, string>> {
    const { createHash } = await import('node:crypto');
    const names = await fs.readdir(dir, { recursive: true });
    const entries = await Promise.all(
      names.map(async (name) => {
        const full = path.join(dir, name);
        const stat = await fs.lstat(full);
        if (stat.isFile()) {
          const digest = createHash('sha256').update(await fs.readFile(full)).digest('hex');
          return [name, digest] as const;
        }
        return [`${name}/`, 'dir'] as const;
      }),
    );
    return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  }

  it('refuses malformed JSON on readOnly without quarantining or locking and keeps bytes unchanged', async () => {
    const storePath = path.join(stateDir, 'seat-observations.json');
    await fs.writeFile(storePath, '{ not json');
    const before = await snapshot(stateDir);
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });

    const error = await adapter.listSeatObservations().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(error).not.toBeInstanceOf(StateFileUnreadableError);

    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses malformed record on readOnly without quarantining or locking', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-observations.json'), '[{"schemaVersion": 1, "version": 1}]');
    const before = await snapshot(stateDir);
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });

    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses non-array JSON body on readOnly without quarantining or locking', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });
    for (const body of ['{}', '"str"', 'null']) {
      await fs.writeFile(path.join(stateDir, 'seat-observations.json'), body);
      const before = await snapshot(stateDir);
      await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(await snapshot(stateDir)).toEqual(before);
    }
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses unreadable (symlinked or oversized) store file on readOnly without quarantining or locking', async () => {
    const { STORE_FILE_MAX_BYTES } = await import('../file-store.js');
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });

    // Symlinked store file.
    const realFile = path.join(stateDir, 'real.json');
    await fs.writeFile(realFile, '[]');
    await fs.symlink(realFile, path.join(stateDir, 'seat-observations.json'));
    const before = await snapshot(stateDir);
    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await snapshot(stateDir)).toEqual(before);
    await fs.unlink(path.join(stateDir, 'seat-observations.json'));

    // Oversized store file.
    await fs.writeFile(path.join(stateDir, 'seat-observations.json'), 'x'.repeat(STORE_FILE_MAX_BYTES + 1));
    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('reads a healthy and a missing seat-observations.json cleanly without creating a lock or quarantine', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });

    // Missing file.
    await expect(adapter.listSeatObservations()).resolves.toEqual([]);
    expect(await fs.readdir(stateDir)).toEqual([]);

    // Healthy file.
    await fs.writeFile(
      path.join(stateDir, 'seat-observations.json'),
      JSON.stringify([{ ...observation('obs-1'), schemaVersion: 1 }]),
    );
    await expect(adapter.listSeatObservations()).resolves.toEqual([observation('obs-1')]);
    expect((await fs.readdir(stateDir)).sort()).toEqual(['seat-observations.json']);
  });

  it('refuses appendSeatObservation with ReadOnlyStateStoreError when stateDir is configured and leaves file byte-identical', async () => {
    const storePath = path.join(stateDir, 'seat-observations.json');
    await fs.writeFile(storePath, '[]');
    const before = await snapshot(stateDir);
    const adapter = new SeatObservationRepositoryAdapter({ stateDir, readOnly: true });

    await expect(adapter.appendSeatObservation(observation('obs-1'))).rejects.toBeInstanceOf(
      ReadOnlyStateStoreError,
    );
    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses appendSeatObservation with ReadOnlyStateStoreError in memory mode before validation', async () => {
    const adapter = new SeatObservationRepositoryAdapter({ readOnly: true });
    await expect(
      adapter.appendSeatObservation(null as unknown as SeatObservationRecord),
    ).rejects.toBeInstanceOf(ReadOnlyStateStoreError);
    await expect(adapter.appendSeatObservation(observation('obs-1'))).rejects.toBeInstanceOf(
      ReadOnlyStateStoreError,
    );
    await expect(adapter.listSeatObservations()).resolves.toEqual([]);
  });

  it('without readOnly still quarantines malformed files as before', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-observations.json'), '{ not json');
    const adapter = new SeatObservationRepositoryAdapter({ stateDir });
    await expect(adapter.listSeatObservations()).rejects.toBeInstanceOf(StateFileUnreadableError);
    const quarantine = await fs.readdir(path.join(stateDir, 'quarantine'));
    expect(quarantine.length).toBeGreaterThan(0);
  });
});
