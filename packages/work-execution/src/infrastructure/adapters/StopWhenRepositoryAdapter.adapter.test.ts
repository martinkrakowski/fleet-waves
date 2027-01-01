import {
  promises as fsPromises,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_RECORDS,
  type StopWhenRecord,
} from '../../domain/stop-when-records.js';
import { StopWhenRepositoryAdapter } from './StopWhenRepositoryAdapter.adapter.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stop-when-'));
  dirs.push(dir);
  return dir;
}

function pendingRecord(
  id: string,
  over: Partial<StopWhenRecord> = {},
): StopWhenRecord {
  return {
    version: 1,
    id,
    target: { kind: 'run', runId: `run-${id}` },
    condition: {
      kind: 'pr-merged',
      repository: { owner: 'fleet', repo: 'v2' },
      pullRequest: 7,
    },
    state: 'pending',
    createdAtIso: '2026-12-31T10:00:00.000Z',
    firedAtIso: null,
    ...over,
  };
}

function storedFile(dir: string): string {
  return join(dir, 'stop-when.json');
}

function claimsFile(dir: string): string {
  return join(dir, 'stop-when-claims.json');
}

const T0 = '2026-12-31T10:00:00.000Z';
const isoAt = (offsetMs: number): string => new Date(Date.parse(T0) + offsetMs).toISOString();

function rawStoredRecords(dir: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(storedFile(dir), 'utf8')) as Record<string, unknown>[];
}

function rawStoredLeases(dir: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(claimsFile(dir), 'utf8')) as Record<string, unknown>[];
}

describe('StopWhenRepositoryAdapter', () => {
  it('persists StopWhen records across restart and enforces markFired, cancel, and readOnly', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    expect(await adapter.list()).toEqual([]);

    const first = pendingRecord('stop-1');
    expect(await adapter.add(first)).toEqual({ outcome: 'saved', record: first });
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([first]);

    // Idempotent retry returns the stored record, while a changed target or condition conflicts.
    const firedStored = { ...first, state: 'fired' as const, firedAtIso: '2026-12-31T12:00:00.000Z' };
    await adapter.markFired('stop-1', '2026-12-31T12:00:00.000Z');
    expect(await adapter.add(first)).toEqual({ outcome: 'duplicate', record: firedStored });
    expect(
      await adapter.add(pendingRecord('stop-1', { target: { kind: 'driver' } })),
    ).toEqual({ outcome: 'refused', reason: 'id-conflict' });
    expect(
      await adapter.add(
        pendingRecord('stop-1', {
          condition: {
            kind: 'pr-merged',
            repository: { owner: 'fleet', repo: 'other' },
            pullRequest: 7,
          },
        }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'id-conflict' });

    expect(
      await adapter.add({ ...pendingRecord('stop-new'), state: 'fired', firedAtIso: '2026-12-31T12:00:00.000Z' }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-record' });

    expect(await adapter.markFired('missing', '2026-12-31T12:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(await adapter.markFired('stop-1', 'not-a-zoned-time')).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.markFired('stop-1', '2026-12-31T13:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.cancel('stop-1')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });

    const freshAfterFire = await new StopWhenRepositoryAdapter({ stateDir: dir }).list();
    expect(freshAfterFire).toEqual([firedStored]);

    const second = pendingRecord('stop-2', { target: { kind: 'driver' } });
    expect(await adapter.add(second)).toEqual({ outcome: 'saved', record: second });
    expect(await adapter.cancel('stop-2')).toEqual({
      outcome: 'saved',
      record: { ...second, state: 'cancelled' },
    });
    expect(await adapter.cancel('stop-2')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.markFired('stop-2', '2026-12-31T14:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    expect(await adapter.cancel('missing')).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([
      firedStored,
      { ...second, state: 'cancelled' },
    ]);

    const readOnlyDir = tempDir();
    const readOnly = new StopWhenRepositoryAdapter({ stateDir: readOnlyDir, readOnly: true });
    expect(await readOnly.add(pendingRecord('ro-1'))).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(await readOnly.markFired('ro-1', '2026-12-31T12:00:00.000Z')).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(await readOnly.cancel('ro-1')).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(existsSync(storedFile(readOnlyDir))).toBe(false);
    expect(existsSync(claimsFile(readOnlyDir))).toBe(false);
    expect(existsSync(`${storedFile(readOnlyDir)}.lock`)).toBe(false);

    // A read-only adapter still reads what a writable one persisted.
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true }).list()).toEqual([
      firedStored,
      { ...second, state: 'cancelled' },
    ]);
  });

  it('a stored rule with a dot name keeps the store readable and can be cancelled', async () => {
    const repositories = [
      { owner: '.', repo: 'v2' },
      { owner: 'fleet', repo: '.' },
      { owner: '..', repo: 'v2' },
      { owner: 'fleet', repo: '..' },
    ];
    for (const repository of repositories) {
      const dir = tempDir();
      const stored = pendingRecord('stop-dot', {
        condition: { kind: 'pr-merged', repository, pullRequest: 7 },
      });
      writeFileSync(storedFile(dir), JSON.stringify([stored]));
      const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });

      expect(await adapter.list()).toEqual([stored]);
      expect(
        await adapter.add(
          pendingRecord('stop-dot-new', {
            condition: { kind: 'pr-merged', repository, pullRequest: 8 },
          }),
        ),
      ).toEqual({ outcome: 'refused', reason: 'invalid-record' });
      expect(await adapter.cancel('stop-dot')).toEqual({
        outcome: 'saved',
        record: { ...stored, state: 'cancelled' },
      });
      expect(await adapter.list()).toEqual([{ ...stored, state: 'cancelled' }]);
    }
  });

  it('refuses corrupt files and symlinks and leaves the file bytes unchanged', async () => {
    const corruptDir = tempDir();
    const stopFile = storedFile(corruptDir);
    const corruptBytes = Buffer.from('{"not":"a list"', 'utf8');
    writeFileSync(stopFile, corruptBytes);
    const corruptAdapter = new StopWhenRepositoryAdapter({ stateDir: corruptDir });
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    await expect(corruptAdapter.add(pendingRecord('stop-x'))).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
    });
    await expect(corruptAdapter.claim('stop-x', T0)).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
    });
    expect(readFileSync(stopFile).equals(corruptBytes)).toBe(true);

    const badRecordBytes = Buffer.from(
      JSON.stringify([{ ...pendingRecord('stop-bad'), target: { kind: 'unknown' } }]),
      'utf8',
    );
    writeFileSync(stopFile, badRecordBytes);
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    expect(readFileSync(stopFile).equals(badRecordBytes)).toBe(true);

    const oversizedBytes = Buffer.alloc(1024 * 1024 + 1, 0x20);
    writeFileSync(stopFile, oversizedBytes);
    await expect(corruptAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    expect(readFileSync(stopFile).equals(oversizedBytes)).toBe(true);

    const readOnlyCorrupt = new StopWhenRepositoryAdapter({ stateDir: corruptDir, readOnly: true });
    await expect(readOnlyCorrupt.list()).rejects.toMatchObject({
      name: 'StateFileUnreadableReadOnlyError',
    });
    expect(readFileSync(stopFile).equals(oversizedBytes)).toBe(true);

    const linkDir = tempDir();
    const targetFile = join(linkDir, 'target.json');
    const targetBytes = Buffer.from(JSON.stringify([pendingRecord('stop-link')]), 'utf8');
    writeFileSync(targetFile, targetBytes);
    symlinkSync(targetFile, storedFile(linkDir));
    const linkAdapter = new StopWhenRepositoryAdapter({ stateDir: linkDir });
    await expect(linkAdapter.list()).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
    await expect(linkAdapter.add(pendingRecord('stop-link-2'))).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
    });
    expect(lstatSync(storedFile(linkDir)).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetFile).equals(targetBytes)).toBe(true);
  });

  it('throws a typed unreadable error when the store read fails with a filesystem error', async () => {
    const dir = tempDir();
    writeFileSync(storedFile(dir), JSON.stringify([pendingRecord('stop-io')]));
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const lstat = vi.spyOn(fsPromises, 'lstat').mockRejectedValue(denied);
    try {
      const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
      await expect(adapter.list()).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
        detail: 'read failed (EACCES)',
      });
      await expect(adapter.add(pendingRecord('stop-io-2'))).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
        detail: 'read failed (EACCES)',
      });
      const readOnly = new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true });
      await expect(readOnly.list()).rejects.toMatchObject({
        name: 'StateFileUnreadableReadOnlyError',
        detail: 'read failed (EACCES)',
      });
    } finally {
      lstat.mockRestore();
    }
  });

  it('drops the oldest finished record at the limit and refuses only when every record is pending', async () => {
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const isoAt = (index: number): string => new Date(baseMs + index * 60_000).toISOString();

    const dropDir = tempDir();
    const dropRecords: StopWhenRecord[] = [];
    for (let index = 0; index < MAX_STOP_WHEN_RECORDS; index += 1) {
      const state = index === 0 ? 'fired' : index === 1 ? 'cancelled' : 'pending';
      dropRecords.push(
        pendingRecord(`stop-${index}`, {
          state,
          firedAtIso: state === 'fired' ? isoAt(index + 1000) : null,
          createdAtIso: isoAt(index),
        }),
      );
    }
    writeFileSync(storedFile(dropDir), JSON.stringify(dropRecords));
    const dropAdapter = new StopWhenRepositoryAdapter({ stateDir: dropDir });
    const added = pendingRecord('stop-added', { createdAtIso: isoAt(2000) });
    expect(await dropAdapter.add(added)).toEqual({ outcome: 'saved', record: added });
    const afterDrop = await new StopWhenRepositoryAdapter({ stateDir: dropDir }).list();
    expect(afterDrop).toHaveLength(MAX_STOP_WHEN_RECORDS);
    expect(afterDrop.some((record) => record.id === 'stop-0')).toBe(false);
    expect(afterDrop.some((record) => record.id === 'stop-1')).toBe(true);
    expect(afterDrop.some((record) => record.id === 'stop-added')).toBe(true);

    const fullDir = tempDir();
    const fullRecords: StopWhenRecord[] = [];
    for (let index = 0; index < MAX_STOP_WHEN_RECORDS; index += 1) {
      fullRecords.push(pendingRecord(`pending-${index}`, { createdAtIso: isoAt(index) }));
    }
    writeFileSync(storedFile(fullDir), JSON.stringify(fullRecords));
    const fullAdapter = new StopWhenRepositoryAdapter({ stateDir: fullDir });
    expect(await fullAdapter.add(pendingRecord('pending-new'))).toEqual({
      outcome: 'refused',
      reason: 'store-full',
    });
    const afterFull = await new StopWhenRepositoryAdapter({ stateDir: fullDir }).list();
    expect(afterFull).toHaveLength(MAX_STOP_WHEN_RECORDS);
    expect(afterFull.some((record) => record.id === 'pending-new')).toBe(false);
  });

  it('lets exactly one concurrent claim win and recovers an expired claim', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-race');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });

    const results = await Promise.all([
      adapter.claim('stop-race', T0),
      adapter.claim('stop-race', T0),
    ]);
    const saved = results.filter((result) => result.outcome === 'saved');
    const refused = results.filter((result) => result.outcome === 'refused');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const firstToken = saved[0].outcome === 'saved' ? saved[0].claimToken : undefined;
    expect(refused).toEqual([{ outcome: 'refused', reason: 'already-claimed' }]);
    expect(rawStoredRecords(dir)).toEqual([{ ...rule, claimedAtIso: T0 }]);
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-race',
        claimedAtIso: T0,
        expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
        token: firstToken,
      },
    ]);

    const ttl = DEFAULT_STOP_WHEN_CLAIM_TTL_MS;
    expect(await adapter.claim('stop-race', isoAt(ttl - 1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.claim('stop-race', isoAt(-1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });

    const recoveredAt = isoAt(ttl);
    const recovered = await adapter.claim('stop-race', recoveredAt);
    expect(recovered).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
      claimToken: expect.any(String),
    });
    if (recovered.outcome === 'saved') {
      expect(recovered.claimToken).not.toBe(firstToken);
      expect(rawStoredLeases(dir)).toEqual([
        {
          id: 'stop-race',
          claimedAtIso: recoveredAt,
          expiresAtIso: isoAt(ttl + DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
          token: recovered.claimToken,
        },
      ]);
    }
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([
      { ...rule, claimedAtIso: recoveredAt },
    ]);

    const customDir = tempDir();
    const customAdapter = new StopWhenRepositoryAdapter({ stateDir: customDir });
    expect(await customAdapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await customAdapter.claim('stop-race', T0, 1000)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    expect(await customAdapter.claim('stop-race', isoAt(999), 1000)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await customAdapter.claim('stop-race', isoAt(1000), 1000)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: isoAt(1000) },
      claimToken: expect.any(String),
    });
  });

  it('keeps the original claim TTL when a retry asks for a shorter one', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-ttl');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    const first = await adapter.claim('stop-ttl', T0, MAX_STOP_WHEN_CLAIM_TTL_MS);
    expect(first).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const firstToken = first.outcome === 'saved' ? first.claimToken : undefined;
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-ttl',
        claimedAtIso: T0,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS),
        token: firstToken,
      },
    ]);

    expect(await adapter.claim('stop-ttl', isoAt(1), 1)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.claim('stop-ttl', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1), 1)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    const recoveredAt = isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS);
    const recovered = await adapter.claim('stop-ttl', recoveredAt, 1);
    expect(recovered).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
      claimToken: expect.any(String),
    });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-ttl',
        claimedAtIso: recoveredAt,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS + 1),
        token: recovered.outcome === 'saved' ? recovered.claimToken : undefined,
      },
    ]);
  });

  it('holds a claim whose window is unknown for the longest window a claim may have', async () => {
    const dir = tempDir();
    const rule = pendingRecord('stop-unknown-window');
    // A store written before claim windows were remembered: the rule carries
    // the claim time and nothing else, so its window cannot be known.
    writeFileSync(storedFile(dir), JSON.stringify([{ ...rule, claimedAtIso: T0 }]));
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });

    expect(await adapter.claim('stop-unknown-window', isoAt(1), 1)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(
      await adapter.claim('stop-unknown-window', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1), 1),
    ).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(rawStoredRecords(dir)).toEqual([{ ...rule, claimedAtIso: T0 }]);

    const recoveredAt = isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS);
    const recovered = await adapter.claim('stop-unknown-window', recoveredAt, 1);
    expect(recovered).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
      claimToken: expect.any(String),
    });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-unknown-window',
        claimedAtIso: recoveredAt,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS + 1),
        token: recovered.outcome === 'saved' ? recovered.claimToken : undefined,
      },
    ]);
  });

  describe('a claim whose recorded end is far ahead', () => {
    const MAX = MAX_STOP_WHEN_CLAIM_TTL_MS;
    const ID = 'stop-far';
    const RULE = pendingRecord(ID);
    const FAR = '2099-01-01T00:00:00.000Z';
    const HELD = { outcome: 'refused', reason: 'already-claimed' };
    const TERMINAL = { outcome: 'refused', reason: 'already-terminal' };
    const SAVED = { outcome: 'saved' };

    /** A store with one rule claimed at that time; its lease names the same time unless told otherwise. */
    function claimedStore(claimedAtIso: string, lease?: { expiresAtIso: string; claimedAtIso?: string }) {
      const dir = tempDir();
      writeFileSync(storedFile(dir), JSON.stringify([{ ...RULE, claimedAtIso }]));
      if (lease !== undefined) {
        writeFileSync(claimsFile(dir), JSON.stringify([{ id: ID, claimedAtIso, token: 'late', ...lease }]));
      }
      return { dir, adapter: new StopWhenRepositoryAdapter({ stateDir: dir }) };
    }

    const bytes = (dir: string): string[] =>
      [storedFile(dir), claimsFile(dir)].map((file) => readFileSync(file, 'utf8'));

    /** The claim is free at T0 for a claim, which gets the normal end, and for a cancel. */
    async function expectFree(open: () => ReturnType<typeof claimedStore>): Promise<void> {
      const claimed = open();
      expect(await claimed.adapter.claim(ID, T0)).toMatchObject({ outcome: 'saved', record: { claimedAtIso: T0 } });
      expect(rawStoredLeases(claimed.dir)).toMatchObject([
        { id: ID, claimedAtIso: T0, expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS) },
      ]);
      const cancelled = open();
      expect(await cancelled.adapter.cancel(ID, T0)).toEqual({ outcome: 'saved', record: { ...RULE, state: 'cancelled' } });
    }

    /** The claim holds at that time against a claim and a cancel, and neither writes anything. */
    async function expectHeld({ dir, adapter }: ReturnType<typeof claimedStore>, nowIso = T0): Promise<void> {
      const before = readFileSync(storedFile(dir), 'utf8');
      expect(await adapter.claim(ID, nowIso, 1)).toEqual(HELD);
      expect(await adapter.cancel(ID, nowIso)).toEqual(HELD);
      expect(await adapter.cancel(ID)).toEqual(HELD);
      expect(readFileSync(storedFile(dir), 'utf8')).toBe(before);
    }

    it.each([
      ['a lease one millisecond past twice the longest window', isoAt(MAX), { expiresAtIso: isoAt(2 * MAX + 1) }],
      ['a lease that ends in 2099', '2098-12-31T00:00:00.000Z', { expiresAtIso: FAR }],
      ['no lease', isoAt(MAX + 1), undefined],
      ['a lease of another claim time', isoAt(MAX + 1), { claimedAtIso: T0, expiresAtIso: isoAt(1) }],
    ])('a claim that ends too far ahead is taken over: %s', async (_case, claimedAtIso, lease) => {
      const { adapter } = claimedStore(claimedAtIso, lease);
      expect(await adapter.cancel(ID)).toEqual(HELD);
      await expectFree(() => claimedStore(claimedAtIso, lease));
    });

    it.each([
      ['a lease that ends in one millisecond', isoAt(-1), { expiresAtIso: isoAt(1) }],
      ['a lease of exactly twice the longest window', isoAt(MAX), { expiresAtIso: isoAt(2 * MAX) }],
      ['no lease, claimed now', T0, undefined],
      ['no lease, claimed exactly the longest window ahead', isoAt(MAX), undefined],
    ])('a claim within twice the longest window stays held: %s', async (_case, claimedAtIso, lease) => {
      await expectHeld(claimedStore(claimedAtIso, lease));
    });

    it('a claim renewed past the longest window stays readable and held', async () => {
      const { dir, adapter } = claimedStore(T0, { expiresAtIso: isoAt(MAX) });
      expect(await adapter.renewClaim(ID, 'late', isoAt(MAX - 1), MAX)).toMatchObject(SAVED);
      expect(rawStoredLeases(dir)).toMatchObject([{ claimedAtIso: T0, expiresAtIso: isoAt(2 * MAX - 1) }]);
      expect(await adapter.list()).toEqual([{ ...RULE, claimedAtIso: T0 }]);
      await expectHeld({ dir, adapter }, isoAt(MAX));
      expect(await adapter.renewClaim(ID, 'late', isoAt(MAX), MAX)).toMatchObject(SAVED);
    });

    const farClaim = () => claimedStore('2098-12-31T00:00:00.000Z', { expiresAtIso: FAR });

    /** A claim that ended too far ahead, taken over at T0; the token is the one of the newer holder. */
    async function takenOver() {
      const { dir, adapter } = farClaim();
      const newer = await adapter.claim(ID, T0);
      expect(newer).toMatchObject(SAVED);
      return { dir, adapter, token: (newer.outcome === 'saved' && newer.claimToken) || '' };
    }

    it('the holder of a claim that ends too far ahead can still renew and release it', async () => {
      const { dir, adapter } = farClaim();
      expect(await adapter.renewClaim(ID, 'late', T0)).toMatchObject({ outcome: 'saved', claimToken: 'late' });
      expect(rawStoredLeases(dir)).toMatchObject([{ expiresAtIso: FAR, token: 'late' }]);
      expect(await adapter.releaseClaim(ID, 'late')).toEqual({ outcome: 'saved', record: RULE });
    });

    it('a late holder changes nothing of the newer claim', async () => {
      const { dir, adapter, token } = await takenOver();
      const before = bytes(dir);
      expect(await adapter.renewClaim(ID, 'late', isoAt(1))).toEqual(HELD);
      expect(await adapter.releaseClaim(ID, 'late')).toEqual(HELD);
      expect(bytes(dir)).toEqual(before);
      expect(await adapter.renewClaim(ID, token, isoAt(1))).toMatchObject(SAVED);
      expect(await adapter.releaseClaim(ID, token)).toEqual({ outcome: 'saved', record: RULE });
    });

    it('a late holder does not bring a cancelled rule back', async () => {
      const { dir, adapter } = farClaim();
      expect(await adapter.cancel(ID, T0)).toMatchObject(SAVED);
      for (let pass = 0; pass < 2; pass += 1) {
        expect(await adapter.renewClaim(ID, 'late', T0)).toEqual(TERMINAL);
        expect(await adapter.releaseClaim(ID, 'late')).toEqual(TERMINAL);
        expect(await adapter.markFired(ID, T0)).toEqual(TERMINAL);
      }
      expect(rawStoredRecords(dir)).toEqual([{ ...RULE, state: 'cancelled' }]);
    });

    it('a late fired mark ends the rule for the newer holder', async () => {
      const { dir, adapter, token } = await takenOver();
      const fired = { ...RULE, state: 'fired', firedAtIso: isoAt(1) };
      expect(await adapter.markFired(ID, isoAt(1))).toEqual({ outcome: 'saved', record: fired });
      expect(await adapter.renewClaim(ID, token, isoAt(2))).toEqual(TERMINAL);
      expect(rawStoredRecords(dir)).toEqual([fired]);
      expect(rawStoredLeases(dir)).toEqual([]);
    });

    it('a claim that was taken over ends at its own normal end', async () => {
      const { dir, adapter } = await takenOver();
      await expectHeld({ dir, adapter }, isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS - 1));
      expect(await adapter.claim(ID, isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS))).toMatchObject(SAVED);
    });

    // A takeover stores its lease first and a cancel removes the lease first; the rule follows in a second write.
    const HALF_DONE = [
      ['claim', { claimedAtIso: T0, expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS) }],
      ['cancel', undefined],
    ] as const;

    it.each(HALF_DONE)('a takeover that stopped between the two files can be repeated (%s)', async (_by, lease) => {
      await expectFree(() => claimedStore(isoAt(MAX + 1), lease));
    });

    it.each(HALF_DONE)(
      'a takeover that stopped between the two files holds the rule for one window at most (%s)',
      async (_by, lease) => {
        const claimedAtIso = isoAt(MAX);
        await expectHeld(claimedStore(claimedAtIso, lease));
        await expectHeld(claimedStore(claimedAtIso, lease), isoAt(2 * MAX - 1));
        expect(await claimedStore(claimedAtIso, lease).adapter.claim(ID, isoAt(2 * MAX))).toMatchObject(SAVED);
        expect(await claimedStore(claimedAtIso, lease).adapter.cancel(ID, isoAt(2 * MAX))).toMatchObject(SAVED);
      },
    );
  });

  it('does not persist a null claimedAtIso when adding an unclaimed record', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-null-claim');
    const withNullClaim = { ...rule, claimedAtIso: null };
    const added = await adapter.add(withNullClaim);
    expect(added).toEqual({ outcome: 'saved', record: rule });
    if (added.outcome === 'saved') {
      expect(Object.hasOwn(added.record, 'claimedAtIso')).toBe(false);
    }
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimedAtIso')).toBe(false);
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimExpiresAtIso')).toBe(false);
    expect(existsSync(claimsFile(dir))).toBe(false);
    expect(await adapter.list()).toEqual([rule]);
  });

  it('releases a claim only with its own token and makes the rule immediately claimable', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-release');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    const claimed = await adapter.claim('stop-release', T0);
    expect(claimed).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const token = claimed.outcome === 'saved' ? claimed.claimToken : undefined;
    const claimedBytes = readFileSync(storedFile(dir));

    expect(await adapter.releaseClaim('stop-release', 'other-valid-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(readFileSync(storedFile(dir)).equals(claimedBytes)).toBe(true);

    expect(await adapter.releaseClaim('stop-release', token as string)).toEqual({
      outcome: 'saved',
      record: rule,
    });
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(dir)).toEqual([]);
    const reclaimed = await adapter.claim('stop-release', T0);
    expect(reclaimed).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    expect(reclaimed.outcome === 'saved' ? reclaimed.claimToken : undefined).not.toBe(token);
    expect(await adapter.releaseClaim('missing', token as string)).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(
      await new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true }).releaseClaim(
        'stop-release',
        token as string,
      ),
    ).toEqual({ outcome: 'refused', reason: 'read-only' });
  });

  it('refuses a previous claim token even when two claims share the exact same timestamp', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-same-time');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    const first = await adapter.claim('stop-same-time', T0, 1000);
    expect(first).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const firstToken = first.outcome === 'saved' ? first.claimToken : undefined;
    expect(await adapter.releaseClaim('stop-same-time', firstToken as string)).toEqual({
      outcome: 'saved',
      record: rule,
    });

    const second = await adapter.claim('stop-same-time', T0, 1000);
    expect(second).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const secondToken = second.outcome === 'saved' ? second.claimToken : undefined;
    expect(secondToken).not.toBe(firstToken);
    expect(rawStoredLeases(dir)).toEqual([
      { id: 'stop-same-time', claimedAtIso: T0, expiresAtIso: isoAt(1000), token: secondToken },
    ]);
    expect(await adapter.releaseClaim('stop-same-time', firstToken as string)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(rawStoredRecords(dir)).toEqual([{ ...rule, claimedAtIso: T0 }]);
    expect(rawStoredLeases(dir)[0]?.token).toBe(secondToken);
    expect(await adapter.releaseClaim('stop-same-time', secondToken as string)).toEqual({
      outcome: 'saved',
      record: rule,
    });
  });

  it('a renewal changes only the end of the claim window', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-renew');
    await adapter.add(rule);
    const first = await adapter.claim('stop-renew', T0);
    const firstToken = first.outcome === 'saved' ? first.claimToken : undefined;
    await adapter.releaseClaim('stop-renew', firstToken as string);
    const second = await adapter.claim('stop-renew', T0);
    const secondToken = second.outcome === 'saved' ? second.claimToken : undefined;
    const before = [readFileSync(storedFile(dir), 'utf8'), readFileSync(claimsFile(dir), 'utf8')];

    expect(await adapter.renewClaim('stop-renew', firstToken as string, T0)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect([readFileSync(storedFile(dir), 'utf8'), readFileSync(claimsFile(dir), 'utf8')]).toEqual(before);

    expect(await adapter.renewClaim('stop-renew', secondToken as string, isoAt(60_000))).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: secondToken,
    });
    expect(rawStoredRecords(dir)).toEqual([{ ...rule, claimedAtIso: T0 }]);
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-renew',
        claimedAtIso: T0,
        expiresAtIso: isoAt(60_000 + DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
        token: secondToken,
      },
    ]);
    // The renewed window holds past the end of the first one.
    expect(await adapter.claim('stop-renew', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
  });

  it('a renewal never shortens the claim window', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-renew-short');
    await adapter.add(rule);
    const claimed = await adapter.claim('stop-renew-short', T0, 60_000);
    const token = claimed.outcome === 'saved' ? claimed.claimToken : undefined;

    expect(await adapter.renewClaim('stop-renew-short', token as string, isoAt(1_000), 1)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: token,
    });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-renew-short',
        claimedAtIso: T0,
        expiresAtIso: isoAt(60_000),
        token,
      },
    ]);
    expect(await adapter.claim('stop-renew-short', isoAt(59_999))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.claim('stop-renew-short', isoAt(60_000))).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: isoAt(60_000) },
      claimToken: expect.any(String),
    });
  });

  it('a renewal written only to the claims file still ends at its own expiry', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-renew-partial');
    await adapter.add(rule);
    const claimed = await adapter.claim('stop-renew-partial', T0);
    const token = claimed.outcome === 'saved' ? claimed.claimToken : undefined;
    const earlierRuleFile = readFileSync(storedFile(dir));

    const renewed = await adapter.renewClaim(
      'stop-renew-partial',
      token as string,
      isoAt(1_000),
    );
    expect(renewed.outcome).toBe('saved');
    const renewedExpiry = isoAt(1_000 + DEFAULT_STOP_WHEN_CLAIM_TTL_MS);
    // Keep the renewed claims file, but restore the earlier rule file to model
    // a stop after the first of the two writes.
    writeFileSync(storedFile(dir), earlierRuleFile);

    expect(await adapter.claim('stop-renew-partial', isoAt(1_000 + DEFAULT_STOP_WHEN_CLAIM_TTL_MS - 1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.claim('stop-renew-partial', renewedExpiry)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: renewedExpiry },
      claimToken: expect.any(String),
    });
  });

  it('refuses to renew a claim at the end of its window and a rule that was cancelled', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    await adapter.add(pendingRecord('stop-late'));
    const claimed = await adapter.claim('stop-late', T0);
    const token = (claimed.outcome === 'saved' ? claimed.claimToken : undefined) as string;
    const end = isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS);

    expect(await adapter.renewClaim('stop-late', token, end)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect((await adapter.cancel('stop-late', end)).outcome).toBe('saved');
    expect(await adapter.renewClaim('stop-late', token, T0)).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
  });

  it('refuses to renew with invalid input or a read-only store', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    await adapter.add(pendingRecord('stop-input'));
    const claimed = await adapter.claim('stop-input', T0);
    const token = (claimed.outcome === 'saved' ? claimed.claimToken : undefined) as string;
    const invalid = { outcome: 'refused', reason: 'invalid-record' };

    expect(await adapter.renewClaim('stop-input', 'not a token', T0)).toEqual(invalid);
    expect(await adapter.renewClaim('stop-input', token, 'not-a-time')).toEqual(invalid);
    expect(await adapter.renewClaim('stop-input', token, T0, 0)).toEqual(invalid);
    expect(
      await new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true }).renewClaim('stop-input', token, T0),
    ).toEqual({ outcome: 'refused', reason: 'read-only' });
  });

  it('refuses to release a claim of a terminal rule or of a rule without one', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-release-refused');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });

    // A rule without a claim holds nothing to release.
    expect(await adapter.releaseClaim('stop-release-refused', 'some-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });

    const nullClaimDir = tempDir();
    const nullClaimAdapter = new StopWhenRepositoryAdapter({ stateDir: nullClaimDir });
    writeFileSync(
      storedFile(nullClaimDir),
      JSON.stringify([{ ...rule, claimedAtIso: null }]),
    );
    expect(await nullClaimAdapter.releaseClaim('stop-release-refused', 'some-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });

    expect(await adapter.markFired('stop-release-refused', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'fired', firedAtIso: T0 },
    });
    expect(await adapter.releaseClaim('stop-release-refused', 'some-token')).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
  });

  it.each([
    ['without a token', [{ id: 'stop-no-token', claimedAtIso: T0, expiresAtIso: isoAt(1000) }]],
    ['without a remembered window', []],
  ])('refuses to release a claim %s and changes nothing', async (_what, leases) => {
    const dir = tempDir();
    writeFileSync(storedFile(dir), JSON.stringify([{ ...pendingRecord('stop-no-token'), claimedAtIso: T0 }]));
    writeFileSync(claimsFile(dir), JSON.stringify(leases));
    const before = [readFileSync(storedFile(dir), 'utf8'), readFileSync(claimsFile(dir), 'utf8')];

    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).releaseClaim('stop-no-token', 'some-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect([readFileSync(storedFile(dir), 'utf8'), readFileSync(claimsFile(dir), 'utf8')]).toEqual(before);
  });

  it('stores the claims by the character codes of their ids, whatever the order of claiming', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    for (const id of ['b', 'B', 'a', 'a-1']) {
      await adapter.add(pendingRecord(id));
      expect((await adapter.claim(id, T0)).outcome).toBe('saved');
    }
    // A locale would put 'B' next to 'b'.
    expect(rawStoredLeases(dir).map((lease) => lease.id)).toEqual(['B', 'a', 'a-1', 'b']);
  });

  it('refuses a release without a valid token and leaves the file bytes unchanged', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    expect((await adapter.add(pendingRecord('stop-release-invalid'))).outcome).toBe('saved');
    const bytes = readFileSync(storedFile(dir));

    for (const token of [
      undefined,
      null,
      '',
      'bad token with spaces',
      'bad/token',
      5,
      T0,
      'x'.repeat(129),
    ]) {
      expect(
        await adapter.releaseClaim('stop-release-invalid', token as unknown as string),
      ).toEqual({ outcome: 'refused', reason: 'invalid-record' });
    }
    expect(readFileSync(storedFile(dir)).equals(bytes)).toBe(true);
  });

  it('guards cancel on a live claim while markFired always clears the claim key', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-terminal');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await adapter.claim('stop-terminal', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const claimedBytes = readFileSync(storedFile(dir));

    expect(await adapter.cancel('stop-terminal')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.cancel('stop-terminal', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS - 1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.cancel('stop-terminal', 'not-a-zoned-time')).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(readFileSync(storedFile(dir)).equals(claimedBytes)).toBe(true);

    const firedAt = isoAt(1000);
    expect(await adapter.markFired('stop-terminal', firedAt)).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'fired', firedAtIso: firedAt },
    });
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(dir)).toEqual([]);

    const cancelDir = tempDir();
    const cancelAdapter = new StopWhenRepositoryAdapter({ stateDir: cancelDir });
    expect(await cancelAdapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await cancelAdapter.claim('stop-terminal', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    expect(
      await cancelAdapter.cancel('stop-terminal', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS)),
    ).toEqual({ outcome: 'saved', record: { ...rule, state: 'cancelled' } });
    expect(Object.hasOwn(rawStoredRecords(cancelDir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(cancelDir)).toEqual([]);
  });

  it('cancels a claimed rule only once its remembered claim window has passed', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-cancel-old');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await adapter.claim('stop-cancel-old', T0, MAX_STOP_WHEN_CLAIM_TTL_MS)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });

    // The claim holds for a whole day, not just the default five-minute window.
    expect(
      await adapter.cancel('stop-cancel-old', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS)),
    ).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(
      await adapter.cancel('stop-cancel-old', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1)),
    ).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(
      await adapter.cancel('stop-cancel-old', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS)),
    ).toEqual({ outcome: 'saved', record: { ...rule, state: 'cancelled' } });
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(dir)).toEqual([]);
  });

  it('refuses claim on terminal, unknown, read-only, and invalid inputs', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    expect(await adapter.claim('missing', T0)).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });

    const rule = pendingRecord('stop-refuse');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    const invalidClaims: [string, number][] = [
      ['not-a-zoned-time', DEFAULT_STOP_WHEN_CLAIM_TTL_MS],
      [T0, 0],
      [T0, -1],
      [T0, 1.5],
      [T0, Number.MAX_SAFE_INTEGER],
      [T0, MAX_STOP_WHEN_CLAIM_TTL_MS + 1],
    ];
    for (const [nowIso, ttl] of invalidClaims) {
      expect(await adapter.claim('stop-refuse', nowIso, ttl)).toEqual({
        outcome: 'refused',
        reason: 'invalid-record',
      });
    }
    expect(rawStoredRecords(dir)).toEqual([rule]);

    expect(await adapter.markFired('stop-refuse', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'fired', firedAtIso: T0 },
    });
    expect(await adapter.claim('stop-refuse', T0)).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
    const toCancel = pendingRecord('stop-cancelled');
    expect(await adapter.add(toCancel)).toEqual({ outcome: 'saved', record: toCancel });
    expect(await adapter.cancel('stop-cancelled')).toEqual({
      outcome: 'saved',
      record: { ...toCancel, state: 'cancelled' },
    });
    expect(await adapter.claim('stop-cancelled', T0)).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });

    const readOnly = new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true });
    expect(await readOnly.claim('stop-refuse', T0)).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    expect(await readOnly.cancel('stop-refuse', T0)).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
  });

  it('honours shorter and longer remembered claim windows in cancel', async () => {
    const shortDir = tempDir();
    const shortAdapter = new StopWhenRepositoryAdapter({ stateDir: shortDir });
    const shortRule = pendingRecord('stop-cancel-short');
    expect(await shortAdapter.add(shortRule)).toEqual({ outcome: 'saved', record: shortRule });
    expect(await shortAdapter.claim('stop-cancel-short', T0, 60_000)).toEqual({
      outcome: 'saved',
      record: { ...shortRule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    expect(await shortAdapter.cancel('stop-cancel-short', isoAt(59_999))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await shortAdapter.cancel('stop-cancel-short', isoAt(60_000))).toEqual({
      outcome: 'saved',
      record: { ...shortRule, state: 'cancelled' },
    });
    expect(rawStoredLeases(shortDir)).toEqual([]);

    const longDir = tempDir();
    const longAdapter = new StopWhenRepositoryAdapter({ stateDir: longDir });
    const longRule = pendingRecord('stop-cancel-long');
    expect(await longAdapter.add(longRule)).toEqual({ outcome: 'saved', record: longRule });
    expect(await longAdapter.claim('stop-cancel-long', T0, 600_000)).toEqual({
      outcome: 'saved',
      record: { ...longRule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    expect(await longAdapter.cancel('stop-cancel-long', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await longAdapter.cancel('stop-cancel-long', isoAt(600_000))).toEqual({
      outcome: 'saved',
      record: { ...longRule, state: 'cancelled' },
    });
    expect(rawStoredLeases(longDir)).toEqual([]);
  });

  it('replaces an orphaned lease when the crash happened between the two file writes', async () => {
    const dir = tempDir();
    const rule = pendingRecord('stop-orphan-lease');
    // Crash after writing claims, before writing the record's claimedAtIso.
    writeFileSync(storedFile(dir), JSON.stringify([rule]));
    writeFileSync(
      claimsFile(dir),
      JSON.stringify([
        {
          id: 'stop-orphan-lease',
          claimedAtIso: T0,
          expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
          token: 'orphaned-token',
        },
      ]),
    );
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });

    const claimed = await adapter.claim('stop-orphan-lease', T0);
    expect(claimed).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
      claimToken: expect.any(String),
    });
    const token = claimed.outcome === 'saved' ? claimed.claimToken : undefined;
    expect(token).not.toBe('orphaned-token');
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-orphan-lease',
        claimedAtIso: T0,
        expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
        token,
      },
    ]);
    expect(await adapter.releaseClaim('stop-orphan-lease', 'orphaned-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.releaseClaim('stop-orphan-lease', token as string)).toEqual({
      outcome: 'saved',
      record: rule,
    });
    expect(rawStoredLeases(dir)).toEqual([]);
  });

  it('holds a claimed rule without a claims file for the longest window against claim and cancel', async () => {
    const dir = tempDir();
    const rule = pendingRecord('stop-crash-records-only');
    // Crash after writing the record's claimedAtIso, before writing the claims file.
    writeFileSync(storedFile(dir), JSON.stringify([{ ...rule, claimedAtIso: T0 }]));
    expect(existsSync(claimsFile(dir))).toBe(false);
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });

    expect(await adapter.claim('stop-crash-records-only', isoAt(1), 1)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(
      await adapter.claim('stop-crash-records-only', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1), 1),
    ).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.cancel('stop-crash-records-only', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.cancel('stop-crash-records-only', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.releaseClaim('stop-crash-records-only', 'some-token')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await adapter.cancel('stop-crash-records-only', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'cancelled' },
    });
    expect(existsSync(claimsFile(dir))).toBe(false);
  });

  it('fails closed on a damaged claims file and leaves both files untouched', async () => {
    const rule = pendingRecord('stop-bad-claims');
    const damaged: [string, string][] = [
      ['corrupt JSON', '{"not":"a list"'],
      [
        'missing expiresAtIso',
        JSON.stringify([{ id: 'stop-bad-claims', claimedAtIso: T0, token: 'valid-token' }]),
      ],
      [
        'invalid token',
        JSON.stringify([
          {
            id: 'stop-bad-claims',
            claimedAtIso: T0,
            expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
            token: 'bad token with spaces',
          },
        ]),
      ],
    ];
    for (const [label, claimsBytes] of damaged) {
      const dir = tempDir();
      const recordsBytes = Buffer.from(JSON.stringify([{ ...rule, claimedAtIso: T0 }]), 'utf8');
      const claimsBuffer = Buffer.from(claimsBytes, 'utf8');
      writeFileSync(storedFile(dir), recordsBytes);
      writeFileSync(claimsFile(dir), claimsBuffer);
      const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
      const readOnly = new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true });

      await expect(adapter.list(), label).rejects.toMatchObject({ name: 'StateFileUnreadableError' });
      await expect(readOnly.list(), label).rejects.toMatchObject({
        name: 'StateFileUnreadableReadOnlyError',
      });
      await expect(adapter.add(pendingRecord('stop-other')), label).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
      });
      await expect(adapter.claim('stop-bad-claims', T0), label).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
      });
      await expect(adapter.releaseClaim('stop-bad-claims', 'valid-token'), label).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
      });
      await expect(adapter.cancel('stop-bad-claims', T0), label).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
      });
      await expect(adapter.markFired('stop-bad-claims', T0), label).rejects.toMatchObject({
        name: 'StateFileUnreadableError',
      });
      expect(readFileSync(storedFile(dir)).equals(recordsBytes), label).toBe(true);
      expect(readFileSync(claimsFile(dir)).equals(claimsBuffer), label).toBe(true);
    }
  });

  it('ignores a lease whose claim time does not match its claim', async () => {
    const rule = pendingRecord('stop-mismatched-lease');
    const lease = {
      id: 'stop-mismatched-lease',
      claimedAtIso: isoAt(1000),
      expiresAtIso: isoAt(1000 + DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
      token: 'mismatched-tok',
    };
    const setup = (): { readonly dir: string; readonly bytes: Buffer } => {
      const dir = tempDir();
      const recordsBytes = Buffer.from(JSON.stringify([{ ...rule, claimedAtIso: T0 }]), 'utf8');
      writeFileSync(storedFile(dir), recordsBytes);
      writeFileSync(claimsFile(dir), JSON.stringify([lease]));
      return { dir, bytes: recordsBytes };
    };

    const cancelDir = setup();
    const cancelAdapter = new StopWhenRepositoryAdapter({ stateDir: cancelDir.dir });
    expect(await cancelAdapter.claim('stop-mismatched-lease', isoAt(1), 1)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await cancelAdapter.cancel('stop-mismatched-lease', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await cancelAdapter.releaseClaim('stop-mismatched-lease', 'mismatched-tok')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(readFileSync(storedFile(cancelDir.dir)).equals(cancelDir.bytes)).toBe(true);
    expect(await cancelAdapter.cancel('stop-mismatched-lease', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS - 1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await cancelAdapter.cancel('stop-mismatched-lease', isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS))).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'cancelled' },
    });
    expect(rawStoredLeases(cancelDir.dir)).toEqual([]);

    const claimDir = setup();
    const claimAdapter = new StopWhenRepositoryAdapter({ stateDir: claimDir.dir });
    expect(await claimAdapter.releaseClaim('stop-mismatched-lease', 'mismatched-tok')).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    const recoveredAt = isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS);
    const recovered = await claimAdapter.claim('stop-mismatched-lease', recoveredAt, 1);
    expect(recovered).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
      claimToken: expect.any(String),
    });
    expect(rawStoredLeases(claimDir.dir)).toEqual([
      {
        id: 'stop-mismatched-lease',
        claimedAtIso: recoveredAt,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS + 1),
        token: recovered.outcome === 'saved' ? recovered.claimToken : undefined,
      },
    ]);
  });
});
