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
  parseVersionedSeatTicketStateRecord,
  SeatTicketRepositoryAdapter,
} from '../SeatTicketRepositoryAdapter.adapter.js';
import { SEAT_TICKET_ROLES, type SeatTicketRecord } from '../../../domain/execution-records.js';

function ticket(
  projectId: string,
  role: SeatTicketRecord['role'],
  overrides: Partial<SeatTicketRecord> = {},
): SeatTicketRecord {
  return {
    version: 1,
    projectId,
    role,
    ticket: 1,
    revision: 1,
    updatedAtIso: '2026-11-06T00:00:00.000Z',
    ...overrides,
  };
}

describe('SeatTicketRepositoryAdapter (memory mode)', () => {
  let adapter: SeatTicketRepositoryAdapter;

  beforeEach(() => {
    adapter = new SeatTicketRepositoryAdapter();
  });

  it('finds nothing for an unknown (project, role)', async () => {
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toBeNull();
    expect(await adapter.listSeatTickets()).toEqual([]);
  });

  it('isolates a saved record from a caller-retained mutable alias', async () => {
    const record = ticket('project-a', 'first-pass');
    expect(await adapter.saveSeatTicket(record)).toBe('saved');
    const alias = { ...record } as {
      -readonly [K in keyof SeatTicketRecord]: SeatTicketRecord[K];
    };
    alias.ticket = 0;
    alias.revision = 99;
    const stored = await adapter.findSeatTicket('project-a', 'first-pass');
    expect(stored).toEqual({ ...ticket('project-a', 'first-pass') });
    expect(await adapter.listSeatTickets()).toEqual([{ ...ticket('project-a', 'first-pass') }]);
    // A lower ticket through the port itself still conflicts.
    expect(
      await adapter.saveSeatTicket(ticket('project-a', 'first-pass', { ticket: 0, revision: 5 })),
    ).toBe('conflict');
  });

  it('reads back a saved ticket and narrows lists by project', async () => {
    const record = ticket('project-a', 'first-pass');
    expect(await adapter.saveSeatTicket(record)).toBe('saved');
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toEqual(record);
    expect(await adapter.listSeatTickets()).toHaveLength(1);
    expect(await adapter.listSeatTickets('other-project')).toEqual([]);
  });

  it('keeps the same role under two projects as two records', async () => {
    await adapter.saveSeatTicket(ticket('project-a', 'first-pass'));
    await adapter.saveSeatTicket(ticket('project-b', 'first-pass'));
    const list = await adapter.listSeatTickets();
    expect(list).toHaveLength(2);
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toEqual(ticket('project-a', 'first-pass'));
    expect(await adapter.findSeatTicket('project-b', 'first-pass')).toEqual(ticket('project-b', 'first-pass'));
  });

  it('compare-and-swaps on revision: a stale save conflicts and changes nothing', async () => {
    const first = ticket('project-a', 'first-pass', { ticket: 1, revision: 1 });
    expect(await adapter.saveSeatTicket(first)).toBe('saved');
    expect(await adapter.saveSeatTicket(ticket('project-a', 'first-pass', { ticket: 2, revision: 1 }))).toBe('conflict');
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toEqual(first);
    const next = ticket('project-a', 'first-pass', { ticket: 2, revision: 2 });
    expect(await adapter.saveSeatTicket(next)).toBe('saved');
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toEqual(next);
  });

  it('refuses a save whose ticket is lower than the stored one', async () => {
    const stored = ticket('project-a', 'first-pass', { ticket: 3, revision: 1 });
    await adapter.saveSeatTicket(stored);
    const lowerTicket = ticket('project-a', 'first-pass', { ticket: 2, revision: 2 });
    expect(await adapter.saveSeatTicket(lowerTicket)).toBe('conflict');
    expect(await adapter.findSeatTicket('project-a', 'first-pass')).toEqual(stored);
  });

  it('refuses a malformed record (negative ticket, bad date) without storing it', async () => {
    await expect(
      adapter.saveSeatTicket(ticket('project-a', 'first-pass', { ticket: -1, revision: -1, updatedAtIso: 'bad' })),
    ).rejects.toThrow();
    expect(await adapter.listSeatTickets()).toEqual([]);
  });

  it('refuses an unsafe project id or role', async () => {
    await expect(adapter.saveSeatTicket(ticket('.', 'first-pass'))).rejects.toThrow(
      'SeatTicketRepositoryAdapter refuses an unsafe project id or role',
    );
    await expect(adapter.saveSeatTicket(ticket('..', 'first-pass'))).rejects.toThrow(
      'SeatTicketRepositoryAdapter refuses an unsafe project id or role',
    );
    await expect(adapter.saveSeatTicket(ticket('', 'first-pass'))).rejects.toThrow(
      'SeatTicketRepositoryAdapter refuses an unsafe project id or role',
    );
    for (const role of ['bogus-role', '']) {
      await expect(
        adapter.saveSeatTicket({ ...ticket('project-a', 'first-pass'), role: role as SeatTicketRecord['role'] }),
      ).rejects.toThrow('SeatTicketRepositoryAdapter refuses an unsafe project id or role');
    }
    expect(SEAT_TICKET_ROLES.length).toBeGreaterThan(0);
  });
});

describe('SeatTicketRepositoryAdapter (file mode)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-sr3-seat-tickets-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  it('persists to seat-tickets.json with schemaVersion 1 and re-reads from a second adapter', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    const record = ticket('project-a', 'first-pass', { ticket: 4, revision: 1 });
    expect(await adapter.saveSeatTicket(record)).toBe('saved');
    const bytes = await fs.readFile(path.join(stateDir, 'seat-tickets.json'), 'utf8');
    const onDisk: unknown[] = JSON.parse(bytes);
    expect(Array.isArray(onDisk)).toBe(true);
    expect(onDisk).toHaveLength(1);
    expect((onDisk[0] as Record<string, unknown>).schemaVersion).toBe(1);

    const second = new SeatTicketRepositoryAdapter({ stateDir });
    expect(await second.findSeatTicket('project-a', 'first-pass')).toEqual(record);
    expect(await second.listSeatTickets()).toHaveLength(1);
  });

  it('reads a record written without schemaVersion (absent reads as 1)', async () => {
    const raw = ticket('project-a', 'fix', { ticket: 2, revision: 1 });
    await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), JSON.stringify([raw]));
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    expect(await adapter.findSeatTicket('project-a', 'fix')).toEqual(raw);
  });

  it('does not write a malformed record to disk', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    await expect(
      adapter.saveSeatTicket(ticket('project-a', 'first-pass', { ticket: -1 })),
    ).rejects.toThrow();
    await expect(fs.stat(path.join(stateDir, 'seat-tickets.json'))).rejects.toThrow();
  });

  it('treats duplicate (project, role) records as unreadable instead of letting the last win', async () => {
    const target = path.join(stateDir, 'seat-tickets.json');
    await fs.writeFile(
      target,
      JSON.stringify([
        { ...ticket('project-a', 'first-pass', { ticket: 10, revision: 1 }), schemaVersion: 1 },
        { ...ticket('project-a', 'first-pass', { ticket: 5, revision: 2 }), schemaVersion: 1 },
      ]),
    );
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    await expect(
      adapter.saveSeatTicket(ticket('project-a', 'first-pass', { ticket: 6, revision: 3 })),
    ).rejects.toBeInstanceOf(StateFileUnreadableError);
  });

  it('refuses a symlinked store file, dangling or not, instead of reading it or calling it absent', async () => {
    const outside = path.join(stateDir, 'outside.json');
    await fs.writeFile(outside, JSON.stringify([]));
    const target = path.join(stateDir, 'seat-tickets.json');
    await fs.symlink(outside, target);
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    const live = await adapter.listSeatTickets().catch((error: unknown) => error);
    expect(live).toBeInstanceOf(StateFileUnreadableError);
    expect((live as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((live as StateFileUnreadableError).message).toMatch(/regular file/);
    await fs.unlink(target);
    await fs.symlink(path.join(stateDir, 'nowhere.json'), target);
    const dangling = await adapter.findSeatTicket('project-a', 'first-pass').catch((error: unknown) => error);
    expect(dangling).toBeInstanceOf(StateFileUnreadableError);
    expect((dangling as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((dangling as StateFileUnreadableError).message).toMatch(/regular file/);
    await expect(fs.stat(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses an oversized store file', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), Buffer.alloc(8 * 1024 * 1024 + 1, 32));
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    const refused = await adapter.listSeatTickets().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StateFileUnreadableError);
    expect((refused as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((refused as StateFileUnreadableError).message).toMatch(/bytes/);
    await expect(fs.stat(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('rejects a null or non-object record with the fixed adapter message, not a raw TypeError', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    for (const bad of [null, undefined, 'x', 7, []]) {
      await expect(adapter.saveSeatTicket(bad as unknown as SeatTicketRecord)).rejects.toThrow(
        'SeatTicketRepositoryAdapter refuses an invalid seat ticket record',
      );
    }
    await expect(fs.stat(path.join(stateDir, 'seat-tickets.json'))).rejects.toThrow();
  });

  it('parseVersionedSeatTicketStateRecord returns invalid, never throws, on a throwing getter', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile getter');
        },
      },
    );
    expect(parseVersionedSeatTicketStateRecord(hostile)).toEqual({ status: 'invalid' });
    const getterRecord = {
      schemaVersion: 1,
      version: 1,
      get projectId(): string {
        throw new Error('hostile getter');
      },
    };
    expect(parseVersionedSeatTicketStateRecord(getterRecord)).toEqual({ status: 'invalid' });
  });

  it('throws StateFileUnknownVersionError on schemaVersion 2 and writes no quarantine copy', async () => {
    await fs.writeFile(
      path.join(stateDir, 'seat-tickets.json'),
      JSON.stringify([{ ...ticket('project-a', 'first-pass'), schemaVersion: 2 }]),
    );
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    await expect(adapter.findSeatTicket('project-a', 'first-pass')).rejects.toBeInstanceOf(
      StateFileUnknownVersionError,
    );
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('throws StateFileUnreadableError on invalid JSON and keeps a quarantine copy', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), '{ not json');
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    await expect(adapter.findSeatTicket('project-a', 'first-pass')).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
    const quarantine = await fs.readdir(path.join(stateDir, 'quarantine'));
    expect(quarantine.length).toBeGreaterThan(0);
  });

  it('serialize two adapters over one stateDir: one saves, the other conflicts', async () => {
    const first = new SeatTicketRepositoryAdapter({ stateDir });
    const second = new SeatTicketRepositoryAdapter({ stateDir });
    const record = ticket('project-a', 'review', { ticket: 1, revision: 1 });
    expect(await first.saveSeatTicket(record)).toBe('saved');
    expect(await second.saveSeatTicket(record)).toBe('conflict');
    expect(await second.saveSeatTicket(ticket('project-a', 'review', { ticket: 2, revision: 2 }))).toBe('saved');
    expect(await first.findSeatTicket('project-a', 'review')).toEqual(
      ticket('project-a', 'review', { ticket: 2, revision: 2 }),
    );
  });
});

describe('SeatTicketRepositoryAdapter (readOnly mode)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seat-ticket-readonly-'));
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
    const storePath = path.join(stateDir, 'seat-tickets.json');
    await fs.writeFile(storePath, '{ not json');
    const before = await snapshot(stateDir);
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    const error = await adapter.findSeatTicket('project-a', 'first-pass').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(error).not.toBeInstanceOf(StateFileUnreadableError);

    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses malformed record on readOnly without quarantining or locking', async () => {
    const storePath = path.join(stateDir, 'seat-tickets.json');
    await fs.writeFile(storePath, '[{"schemaVersion": 1, "version": 1, "projectId": "p", "role": "bogus"}]');
    const before = await snapshot(stateDir);
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses duplicate (projectId, role) records on readOnly without quarantining or locking', async () => {
    const record = { ...ticket('project-a', 'first-pass'), schemaVersion: 1 };
    await fs.writeFile(
      path.join(stateDir, 'seat-tickets.json'),
      JSON.stringify([record, record]),
    );
    const before = await snapshot(stateDir);
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await snapshot(stateDir)).toEqual(before);
  });

  it('refuses non-array JSON body on readOnly without quarantining or locking', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });
    for (const body of ['{}', '"str"', 'null']) {
      await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), body);
      const before = await snapshot(stateDir);
      await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
      expect(await snapshot(stateDir)).toEqual(before);
    }
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses unreadable (symlinked or oversized) store file on readOnly without quarantining or locking', async () => {
    const { STORE_FILE_MAX_BYTES } = await import('../file-store.js');
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    // Symlinked store file.
    const realFile = path.join(stateDir, 'real.json');
    await fs.writeFile(realFile, '[]');
    await fs.symlink(realFile, path.join(stateDir, 'seat-tickets.json'));
    const before = await snapshot(stateDir);
    await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    expect(await snapshot(stateDir)).toEqual(before);
    await fs.unlink(path.join(stateDir, 'seat-tickets.json'));

    // Oversized store file.
    await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), 'x'.repeat(STORE_FILE_MAX_BYTES + 1));
    await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableReadOnlyError);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('reads a healthy and a missing seat-tickets.json cleanly without creating a lock or quarantine', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    // Missing file.
    await expect(adapter.listSeatTickets()).resolves.toEqual([]);
    expect(await fs.readdir(stateDir)).toEqual([]);

    // Healthy file.
    await fs.writeFile(
      path.join(stateDir, 'seat-tickets.json'),
      JSON.stringify([{ ...ticket('project-a', 'first-pass'), schemaVersion: 1 }]),
    );
    await expect(adapter.listSeatTickets()).resolves.toEqual([ticket('project-a', 'first-pass')]);
    expect((await fs.readdir(stateDir)).sort()).toEqual(['seat-tickets.json']);
  });

  it('refuses saveSeatTicket with ReadOnlyStateStoreError when stateDir is configured and leaves file byte-identical', async () => {
    const storePath = path.join(stateDir, 'seat-tickets.json');
    await fs.writeFile(storePath, '[]');
    const before = await snapshot(stateDir);
    const adapter = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });

    await expect(adapter.saveSeatTicket(ticket('project-a', 'first-pass'))).rejects.toBeInstanceOf(
      ReadOnlyStateStoreError,
    );
    expect(await snapshot(stateDir)).toEqual(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('refuses saveSeatTicket with ReadOnlyStateStoreError in memory mode before validation', async () => {
    const adapter = new SeatTicketRepositoryAdapter({ readOnly: true });
    await expect(adapter.saveSeatTicket(null as unknown as SeatTicketRecord)).rejects.toBeInstanceOf(
      ReadOnlyStateStoreError,
    );
    await expect(adapter.saveSeatTicket(ticket('project-a', 'first-pass'))).rejects.toBeInstanceOf(
      ReadOnlyStateStoreError,
    );
    await expect(adapter.listSeatTickets()).resolves.toEqual([]);
  });

  it('without readOnly still quarantines malformed files as before', async () => {
    await fs.writeFile(path.join(stateDir, 'seat-tickets.json'), '{ not json');
    const adapter = new SeatTicketRepositoryAdapter({ stateDir });
    await expect(adapter.listSeatTickets()).rejects.toBeInstanceOf(StateFileUnreadableError);
    const quarantine = await fs.readdir(path.join(stateDir, 'quarantine'));
    expect(quarantine.length).toBeGreaterThan(0);
  });
});
