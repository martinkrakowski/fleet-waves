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
    expect(saved[0]).toEqual({ outcome: 'saved', record: { ...rule, claimedAtIso: T0 } });
    expect(refused).toEqual([{ outcome: 'refused', reason: 'already-claimed' }]);
    expect(rawStoredRecords(dir)).toEqual([{ ...rule, claimedAtIso: T0 }]);
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-race',
        claimedAtIso: T0,
        expiresAtIso: isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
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
    expect(await adapter.claim('stop-race', recoveredAt)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
    });
    expect(await new StopWhenRepositoryAdapter({ stateDir: dir }).list()).toEqual([
      { ...rule, claimedAtIso: recoveredAt },
    ]);

    const customDir = tempDir();
    const customAdapter = new StopWhenRepositoryAdapter({ stateDir: customDir });
    expect(await customAdapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await customAdapter.claim('stop-race', T0, 1000)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
    });
    expect(await customAdapter.claim('stop-race', isoAt(999), 1000)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(await customAdapter.claim('stop-race', isoAt(1000), 1000)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: isoAt(1000) },
    });
  });

  it('keeps the original claim TTL when a retry asks for a shorter one', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-ttl');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(
      await adapter.claim('stop-ttl', T0, MAX_STOP_WHEN_CLAIM_TTL_MS),
    ).toEqual({ outcome: 'saved', record: { ...rule, claimedAtIso: T0 } });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-ttl',
        claimedAtIso: T0,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS),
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
    expect(await adapter.claim('stop-ttl', recoveredAt, 1)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
    });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-ttl',
        claimedAtIso: recoveredAt,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS + 1),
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
    expect(await adapter.claim('stop-unknown-window', recoveredAt, 1)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: recoveredAt },
    });
    expect(rawStoredLeases(dir)).toEqual([
      {
        id: 'stop-unknown-window',
        claimedAtIso: recoveredAt,
        expiresAtIso: isoAt(MAX_STOP_WHEN_CLAIM_TTL_MS + 1),
      },
    ]);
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

  it('releases a claim only for the matching token and makes the rule immediately claimable', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-release');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await adapter.claim('stop-release', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
    });
    const claimedBytes = readFileSync(storedFile(dir));

    expect(await adapter.releaseClaim('stop-release', isoAt(1))).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(readFileSync(storedFile(dir)).equals(claimedBytes)).toBe(true);

    expect(await adapter.releaseClaim('stop-release', T0)).toEqual({
      outcome: 'saved',
      record: rule,
    });
    expect(Object.hasOwn(rawStoredRecords(dir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(dir)).toEqual([]);
    expect(await adapter.claim('stop-release', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
    });
    expect(await adapter.releaseClaim('missing', T0)).toEqual({
      outcome: 'refused',
      reason: 'not-found',
    });
    expect(
      await new StopWhenRepositoryAdapter({ stateDir: dir, readOnly: true }).releaseClaim(
        'stop-release',
        T0,
      ),
    ).toEqual({ outcome: 'refused', reason: 'read-only' });
  });

  it('refuses to release a claim of a terminal rule or of a rule without one', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-release-refused');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });

    // A rule without a claim holds nothing to release.
    expect(await adapter.releaseClaim('stop-release-refused', T0)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });

    const nullClaimDir = tempDir();
    const nullClaimAdapter = new StopWhenRepositoryAdapter({ stateDir: nullClaimDir });
    writeFileSync(
      storedFile(nullClaimDir),
      JSON.stringify([{ ...rule, claimedAtIso: null }]),
    );
    expect(await nullClaimAdapter.releaseClaim('stop-release-refused', T0)).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });

    expect(await adapter.markFired('stop-release-refused', T0)).toEqual({
      outcome: 'saved',
      record: { ...rule, state: 'fired', firedAtIso: T0 },
    });
    expect(await adapter.releaseClaim('stop-release-refused', T0)).toEqual({
      outcome: 'refused',
      reason: 'already-terminal',
    });
  });

  it('refuses a release without a valid claim time and leaves the file bytes unchanged', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    expect((await adapter.add(pendingRecord('stop-release-invalid'))).outcome).toBe('saved');
    const bytes = readFileSync(storedFile(dir));

    for (const claimedAtIso of [undefined, null, '', 'yesterday', 5]) {
      expect(
        await adapter.releaseClaim('stop-release-invalid', claimedAtIso as unknown as string),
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
    });
    expect(
      await cancelAdapter.cancel('stop-terminal', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS)),
    ).toEqual({ outcome: 'saved', record: { ...rule, state: 'cancelled' } });
    expect(Object.hasOwn(rawStoredRecords(cancelDir)[0], 'claimedAtIso')).toBe(false);
    expect(rawStoredLeases(cancelDir)).toEqual([]);
  });

  it('cancels a claimed rule once the claim is the default window old', async () => {
    const dir = tempDir();
    const adapter = new StopWhenRepositoryAdapter({ stateDir: dir });
    const rule = pendingRecord('stop-cancel-old');
    expect(await adapter.add(rule)).toEqual({ outcome: 'saved', record: rule });
    expect(await adapter.claim('stop-cancel-old', T0, MAX_STOP_WHEN_CLAIM_TTL_MS)).toEqual({
      outcome: 'saved',
      record: { ...rule, claimedAtIso: T0 },
    });

    // The claim holds for a whole day, but it may be cancelled once it is the
    // default five-minute window old.
    expect(
      await adapter.cancel('stop-cancel-old', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS - 1)),
    ).toEqual({
      outcome: 'refused',
      reason: 'already-claimed',
    });
    expect(
      await adapter.cancel('stop-cancel-old', isoAt(DEFAULT_STOP_WHEN_CLAIM_TTL_MS)),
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
});
