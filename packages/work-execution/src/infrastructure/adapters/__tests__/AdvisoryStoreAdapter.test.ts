/**
 * ADV2 tests for the persistent advisory store: a missing store is empty, writes are atomic and
 * owner-only, the doctor's lock serialises compare-and-swap writes, and every malformed or
 * hostile input is a typed refusal that never guesses empty or overwrites a store.
 */

import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdvisoryCondition } from '../../../domain/advisory-condition.js';
import { withFileLock } from '../file-store.js';
import { AdvisoryStoreAdapter } from '../AdvisoryStoreAdapter.adapter.js';

const NOW = '2026-12-18T12:00:00.000Z';

function condition(over: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV1',
    state: 'open',
    openedAtIso: NOW,
    lastVerdictAtIso: NOW,
    lastFailAtIso: NOW,
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: '0123456789abcdef',
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...over,
  };
}

describe('AdvisoryStoreAdapter', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function dir(): string {
    const value = mkdtempSync(join(tmpdir(), 'advisory-store-'));
    dirs.push(value);
    return value;
  }

  it('loads empty when sentinel/advisories.json is absent and persists round-trip at mode 0600', async () => {
    const stateDir = dir();
    const adapter = new AdvisoryStoreAdapter({ stateDir });

    expect(await adapter.load()).toEqual({ outcome: 'loaded', records: [], revision: 0 });
    expect(existsSync(join(stateDir, 'sentinel'))).toBe(false);

    const record = condition();
    expect(await adapter.save([record], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
    const target = join(stateDir, 'sentinel', 'advisories.json');
    expect(statSync(target).mode & 0o777).toBe(0o600);

    const loaded = await adapter.load();
    expect(loaded).toEqual({ outcome: 'loaded', records: [record], revision: 1 });
    if (loaded.outcome !== 'loaded') throw new Error('advisory store did not load');
    expect(Object.isFrozen(loaded.records)).toBe(true);
    expect(Object.isFrozen(loaded.records[0])).toBe(true);
  });

  it('works in memory when stateDir is omitted', async () => {
    const adapter = new AdvisoryStoreAdapter();
    const record = condition();

    const initial = await adapter.load();
    expect(initial).toEqual({ outcome: 'loaded', records: [], revision: 0 });
    if (initial.outcome !== 'loaded') throw new Error('advisory store did not load');
    expect(Object.isFrozen(initial.records)).toBe(true);

    expect(await adapter.save([record], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
    const loaded = await adapter.load();
    expect(loaded).toEqual({ outcome: 'loaded', records: [record], revision: 1 });
    if (loaded.outcome !== 'loaded') throw new Error('advisory store did not load');
    expect(Object.isFrozen(loaded.records)).toBe(true);
    expect(Object.isFrozen(loaded.records[0])).toBe(true);

    expect(await adapter.save([record], 0)).toEqual({ outcome: 'conflict' });
  });

  it('acquires sentinel/doctor.lock when lockHeld is false and skips lock when lockHeld is true', async () => {
    const stateDir = dir();
    const lockPath = join(stateDir, 'sentinel', 'doctor.lock');
    const held = new AdvisoryStoreAdapter({ stateDir, lockHeld: true });
    const independent = new AdvisoryStoreAdapter({ stateDir, lockTimeoutMs: 20 });

    await withFileLock(lockPath, async () => {
      expect(await held.save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
      expect(await independent.save([condition()], 'absent')).toEqual({ outcome: 'refused', reasonCode: 'lock-timeout' });
    });

    expect(await independent.load()).toMatchObject({ outcome: 'loaded', revision: 1 });
  });

  it('refuses symlink, non-regular file, oversized file, malformed JSON, and unknown schemaVersion without guessing empty', async () => {
    const symlinkDir = dir();
    const elsewhere = join(symlinkDir, 'elsewhere.json');
    writeFileSync(elsewhere, 'kept');
    symlinkSync(elsewhere, join(symlinkDir, 'advisories.json'));
    mkdirSync(join(symlinkDir, 'sentinel'), { recursive: true });
    symlinkSync(elsewhere, join(symlinkDir, 'sentinel', 'advisories.json'));
    expect(await new AdvisoryStoreAdapter({ stateDir: symlinkDir }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'not-regular-file',
    });
    expect(readFileSync(elsewhere, 'utf8')).toBe('kept');

    const directoryDir = dir();
    mkdirSync(join(directoryDir, 'sentinel', 'advisories.json'), { recursive: true });
    expect(await new AdvisoryStoreAdapter({ stateDir: directoryDir }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'not-regular-file',
    });

    const largeDir = dir();
    mkdirSync(join(largeDir, 'sentinel'), { recursive: true });
    writeFileSync(join(largeDir, 'sentinel', 'advisories.json'), 'x'.repeat(100));
    expect(await new AdvisoryStoreAdapter({ stateDir: largeDir, maxBytes: 10 }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'file-too-large',
    });

    const malformedDir = dir();
    mkdirSync(join(malformedDir, 'sentinel'), { recursive: true });
    const malformed = join(malformedDir, 'sentinel', 'advisories.json');
    writeFileSync(malformed, '{not-json');
    expect(await new AdvisoryStoreAdapter({ stateDir: malformedDir }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'malformed-json',
    });
    expect(readFileSync(malformed, 'utf8')).toBe('{not-json');

    const versionDir = dir();
    mkdirSync(join(versionDir, 'sentinel'), { recursive: true });
    const versioned = join(versionDir, 'sentinel', 'advisories.json');
    writeFileSync(versioned, JSON.stringify({ schemaVersion: 99, revision: 1, records: [] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: versionDir }).load()).toEqual({
      outcome: 'unknown-version',
      reasonCode: 'unknown-schema-version',
    });
    expect(readFileSync(versioned, 'utf8')).toContain('"schemaVersion":99');

    // An invalid record, a duplicate key and too many records are unreadable, never empty.
    const invalidDir = dir();
    mkdirSync(join(invalidDir, 'sentinel'), { recursive: true });
    const invalid = join(invalidDir, 'sentinel', 'advisories.json');
    writeFileSync(invalid, JSON.stringify({ schemaVersion: 1, revision: 1, records: [{ ...condition(), state: 'invented' }] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: invalidDir }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'invalid-records',
    });

    const duplicateDir = dir();
    mkdirSync(join(duplicateDir, 'sentinel'), { recursive: true });
    const duplicate = join(duplicateDir, 'sentinel', 'advisories.json');
    writeFileSync(duplicate, JSON.stringify({ schemaVersion: 1, revision: 1, records: [condition(), condition()] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: duplicateDir }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'duplicate-record',
    });

    const crowdedDir = dir();
    mkdirSync(join(crowdedDir, 'sentinel'), { recursive: true });
    const crowded = join(crowdedDir, 'sentinel', 'advisories.json');
    writeFileSync(crowded, JSON.stringify({ schemaVersion: 1, revision: 1, records: [condition(), condition({ invariantId: 'INV2' })] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: crowdedDir, maxRecords: 1 }).load()).toMatchObject({
      outcome: 'unreadable',
      reasonCode: 'invalid-records',
    });
    expect(readFileSync(invalid, 'utf8')).toContain('invented');
    expect(readFileSync(duplicate, 'utf8')).toContain('INV1');
  });

  it('refuses save when readOnly, on lock-timeout, or on revision conflict', async () => {
    const readOnlyDir = dir();
    expect(await new AdvisoryStoreAdapter({ stateDir: readOnlyDir, readOnly: true }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'read-only',
    });
    expect(existsSync(join(readOnlyDir, 'sentinel', 'advisories.json'))).toBe(false);

    const lockDir = dir();
    mkdirSync(join(lockDir, 'sentinel'), { recursive: true });
    writeFileSync(join(lockDir, 'sentinel', 'doctor.lock'), 'held');
    expect(await new AdvisoryStoreAdapter({ stateDir: lockDir, lockTimeoutMs: 20 }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'lock-timeout',
    });
    expect(existsSync(join(lockDir, 'sentinel', 'advisories.json'))).toBe(false);

    const conflictDir = dir();
    const adapter = new AdvisoryStoreAdapter({ stateDir: conflictDir });
    expect(await adapter.save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
    const target = join(conflictDir, 'sentinel', 'advisories.json');
    const before = readFileSync(target, 'utf8');
    expect(await adapter.save([condition({ invariantId: 'INV2' })], 0)).toEqual({ outcome: 'conflict' });
    expect(readFileSync(target, 'utf8')).toBe(before);

    // An unreadable or unknown-version store is refused, and its file is never clobbered.
    const brokenDir = dir();
    mkdirSync(join(brokenDir, 'sentinel'), { recursive: true });
    const broken = join(brokenDir, 'sentinel', 'advisories.json');
    writeFileSync(broken, '{not-json');
    expect(await new AdvisoryStoreAdapter({ stateDir: brokenDir }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'malformed-json',
    });
    expect(readFileSync(broken, 'utf8')).toBe('{not-json');

    const futureDir = dir();
    mkdirSync(join(futureDir, 'sentinel'), { recursive: true });
    const future = join(futureDir, 'sentinel', 'advisories.json');
    writeFileSync(future, JSON.stringify({ schemaVersion: 99, revision: 4, records: [] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: futureDir }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'unknown-schema-version',
    });
    expect(readFileSync(future, 'utf8')).toContain('"schemaVersion":99');
  });

  it('refuses null, undefined, wrong primitive, array holes, throwing getter, Proxy, lying length, polluting keys, and large input', async () => {
    const adapter = new AdvisoryStoreAdapter({ maxRecords: 2 });
    const getter: Record<string, unknown> = {};
    Object.defineProperty(getter, 'projectId', { enumerable: true, get() { throw new Error('boom'); } });
    const polluted = condition() as AdvisoryCondition & Record<string, unknown>;
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: {}, configurable: true });
    const sparse = new Array<unknown>(3);
    sparse[0] = condition();
    sparse[2] = condition({ invariantId: 'INV2' });
    // A Proxy array whose length trap throws, and a revoked Proxy: reading the length of
    // either before the snapshot would let the throw escape `save()`.
    const throwingLength = new Proxy([condition()], {
      get(target, key, receiver) {
        if (key === 'length') throw new Error('boom');
        return Reflect.get(target, key, receiver);
      },
    });
    const revoked = Proxy.revocable([condition()], {});
    revoked.revoke();
    const badValues: unknown[] = [
      null,
      undefined,
      1,
      true,
      'records',
      sparse,
      getter,
      new Proxy([condition()], {}),
      { length: 1e9, 0: condition() },
      polluted,
      [condition(), condition({ invariantId: 'INV2' }), condition({ invariantId: 'INV3' })],
      [{ ...condition(), state: 'invented' }],
      [condition(), condition()],
    ];

    for (const value of badValues) {
      const result = await adapter.save(value as readonly AdvisoryCondition[], 'absent');
      expect(result.outcome).toBe('refused');
      if (result.outcome === 'refused') {
        expect(['hostile-input', 'invalid-records']).toContain(result.reasonCode);
      }
    }
    // The snapshot runs before the length is read, so a throwing length trap and a revoked
    // Proxy are typed refusals instead of an escaped throw.
    for (const hostile of [throwingLength, revoked.proxy]) {
      expect(await adapter.save(hostile as readonly AdvisoryCondition[], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'hostile-input',
      });
    }
    expect(await adapter.load()).toEqual({ outcome: 'loaded', records: [], revision: 0 });
  });

  it('refuses a write without a stated revision and lets only one of two writers holding the same revision win', async () => {
    for (const stateDir of [undefined, dir()]) {
      const adapter = new AdvisoryStoreAdapter(stateDir === undefined ? {} : { stateDir });
      expect(await adapter.save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
      // Two writers both loaded revision 1.
      const writerA = [condition({ consecutiveFails: 4 })];
      const writerB = [condition({ consecutiveFails: 9 })];
      expect(await adapter.save(writerA, 1)).toEqual({ outcome: 'saved', revision: 2 });
      expect(await adapter.save(writerB, 1)).toEqual({ outcome: 'conflict' });
      // A caller that leaves the guard out (an untyped caller) never overwrites revision 2.
      for (const missing of [undefined, null, -1, 1.5, '1', NaN]) {
        expect(await adapter.save(writerB, missing as unknown as number)).toEqual({
          outcome: 'refused',
          reasonCode: 'invalid-expected-revision',
        });
      }
      // 'absent' is a claim that nothing is stored: it conflicts once a revision exists.
      expect(await adapter.save(writerB, 'absent')).toEqual({ outcome: 'conflict' });
      expect(await adapter.load()).toEqual({ outcome: 'loaded', records: writerA, revision: 2 });
    }
  });

  it('follows no link below the state directory: a linked sentinel directory, lock file or store file is refused', async () => {
    // A linked sentinel directory: read, write and lock all refuse; the link target stays untouched.
    const linkedDir = dir();
    const outside = dir();
    symlinkSync(outside, join(linkedDir, 'sentinel'));
    writeFileSync(
      join(outside, 'advisories.json'),
      JSON.stringify({ schemaVersion: 1, revision: 0, records: [] }),
    );
    const before = readFileSync(join(outside, 'advisories.json'), 'utf8');
    for (const lockHeld of [false, true]) {
      const adapter = new AdvisoryStoreAdapter({ stateDir: linkedDir, lockHeld });
      expect(await adapter.load()).toEqual({ outcome: 'unreadable', reasonCode: 'unsafe-directory' });
      expect(await adapter.save([condition()], 'absent')).toEqual({ outcome: 'refused', reasonCode: 'unsafe-target' });
    }
    expect(readFileSync(join(outside, 'advisories.json'), 'utf8')).toBe(before);
    expect(existsSync(join(outside, 'doctor.lock'))).toBe(false);
    expect(readdirSync(outside)).toEqual(['advisories.json']);

    // A linked lock file.
    const lockLinked = dir();
    mkdirSync(join(lockLinked, 'sentinel'), { recursive: true });
    const lockTarget = join(lockLinked, 'lock-target');
    writeFileSync(lockTarget, 'kept');
    symlinkSync(lockTarget, join(lockLinked, 'sentinel', 'doctor.lock'));
    expect(await new AdvisoryStoreAdapter({ stateDir: lockLinked }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'unsafe-target',
    });
    expect(readFileSync(lockTarget, 'utf8')).toBe('kept');

    // A linked store file: a write refuses and the target stays as it was.
    const fileLinked = dir();
    mkdirSync(join(fileLinked, 'sentinel'), { recursive: true });
    const fileTarget = join(fileLinked, 'file-target');
    writeFileSync(fileTarget, 'kept');
    symlinkSync(fileTarget, join(fileLinked, 'sentinel', 'advisories.json'));
    expect(await new AdvisoryStoreAdapter({ stateDir: fileLinked }).save([condition()], 'absent')).toMatchObject({
      outcome: 'refused',
    });
    expect(readFileSync(fileTarget, 'utf8')).toBe('kept');
  });

  it('refuses a save whose bytes exceed maxBytes and leaves the old file, so load never refuses what save reported saved', async () => {
    const stateDir = dir();
    const target = join(stateDir, 'sentinel', 'advisories.json');
    const small = new AdvisoryStoreAdapter({ stateDir, maxBytes: 1500 });
    expect(await small.save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
    const before = readFileSync(target, 'utf8');
    const many = [1, 2, 3, 4, 5].map((n) => condition({ invariantId: `INV${n}` as AdvisoryCondition['invariantId'] }));
    expect(await small.save(many, 1)).toEqual({ outcome: 'refused', reasonCode: 'file-too-large' });
    expect(readFileSync(target, 'utf8')).toBe(before);
    expect(await small.load()).toMatchObject({ outcome: 'loaded', revision: 1 });
    const memory = new AdvisoryStoreAdapter({ maxBytes: 1500 });
    expect(await memory.save(many, 'absent')).toEqual({ outcome: 'refused', reasonCode: 'file-too-large' });
    expect(await memory.load()).toEqual({ outcome: 'loaded', records: [], revision: 0 });
  });

  it('with two adapter instances on one directory, the second loads before the first saves and then conflicts', async () => {
    const stateDir = dir();
    const first = new AdvisoryStoreAdapter({ stateDir });
    const second = new AdvisoryStoreAdapter({ stateDir });
    expect(await first.save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });
    const loadedByFirst = await first.load();
    const loadedBySecond = await second.load();
    if (loadedByFirst.outcome !== 'loaded' || loadedBySecond.outcome !== 'loaded') throw new Error('not loaded');
    expect(loadedBySecond.revision).toBe(1);
    expect(await first.save([condition({ consecutiveFails: 4 })], loadedByFirst.revision)).toEqual({
      outcome: 'saved',
      revision: 2,
    });
    expect(await second.save([condition({ consecutiveFails: 9 })], loadedBySecond.revision)).toEqual({
      outcome: 'conflict',
    });
    expect(await second.load()).toMatchObject({ outcome: 'loaded', revision: 2 });
    // Concurrent: both write at the same revision at once; exactly one wins.
    const results = await Promise.all([
      first.save([condition({ consecutiveFails: 5 })], 2),
      second.save([condition({ consecutiveFails: 6 })], 2),
    ]);
    expect(results.filter((r) => r.outcome === 'saved')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'conflict' || r.outcome === 'refused')).toHaveLength(1);
  });

  it('refuses missing state or sentinel directory as unreadable when requireDirectory is set and loads empty when the directory exists', async () => {
    // An in-memory store has no directory to require.
    expect(await new AdvisoryStoreAdapter({ requireDirectory: true }).load()).toEqual({
      outcome: 'loaded',
      records: [],
      revision: 0,
    });

    for (const lockHeld of [false, true]) {
      const absentStateDir = join(dir(), 'absent-state');
      expect(await new AdvisoryStoreAdapter({ stateDir: absentStateDir, readOnly: true, requireDirectory: true }).load()).toEqual({
        outcome: 'unreadable',
        reasonCode: 'missing-directory',
      });
      expect(await new AdvisoryStoreAdapter({ stateDir: absentStateDir, requireDirectory: true, lockHeld }).save([condition()], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'missing-directory',
      });
      expect(existsSync(absentStateDir)).toBe(false);

      const absentSentinelDir = dir();
      expect(await new AdvisoryStoreAdapter({ stateDir: absentSentinelDir, readOnly: true, requireDirectory: true }).load()).toEqual({
        outcome: 'unreadable',
        reasonCode: 'missing-directory',
      });
      expect(await new AdvisoryStoreAdapter({ stateDir: absentSentinelDir, requireDirectory: true, lockHeld }).save([condition()], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'missing-directory',
      });
      expect(readdirSync(absentSentinelDir)).toEqual([]);
    }

    const readOnlyDir = join(dir(), 'absent-read-only');
    expect(await new AdvisoryStoreAdapter({ stateDir: readOnlyDir, readOnly: true, requireDirectory: true }).save([condition()], 'absent')).toEqual({
      outcome: 'refused',
      reasonCode: 'read-only',
    });
    expect(existsSync(readOnlyDir)).toBe(false);

    const presentDir = dir();
    mkdirSync(join(presentDir, 'sentinel'), { recursive: true });
    const present = new AdvisoryStoreAdapter({ stateDir: presentDir, readOnly: true, requireDirectory: true });
    expect(await present.load()).toEqual({ outcome: 'loaded', records: [], revision: 0 });
    expect(readdirSync(join(presentDir, 'sentinel'))).toEqual([]);

    const linkedDir = dir();
    const outside = dir();
    symlinkSync(outside, join(linkedDir, 'sentinel'));
    expect(await new AdvisoryStoreAdapter({ stateDir: linkedDir, readOnly: true, requireDirectory: true }).load()).toEqual({
      outcome: 'unreadable',
      reasonCode: 'unsafe-directory',
    });
    for (const lockHeld of [false, true]) {
      expect(await new AdvisoryStoreAdapter({ stateDir: linkedDir, requireDirectory: true, lockHeld }).save([condition()], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'unsafe-target',
      });
    }
    expect(readdirSync(outside)).toEqual([]);

    const fileState = join(dir(), 'state-file');
    writeFileSync(fileState, 'kept');
    expect(await new AdvisoryStoreAdapter({ stateDir: fileState, readOnly: true, requireDirectory: true }).load()).toEqual({
      outcome: 'unreadable',
      reasonCode: 'unsafe-directory',
    });
    expect(readFileSync(fileState, 'utf8')).toBe('kept');
  });

  it('refuses a save when the required sentinel directory disappears before the lock is taken', async () => {
    for (const lockHeld of [false, true]) {
      const stateDir = dir();
      const sentinelDir = join(stateDir, 'sentinel');
      mkdirSync(sentinelDir, { recursive: true });
      const adapter = new AdvisoryStoreAdapter({ stateDir, requireDirectory: true, lockHeld });
      const internals = adapter as unknown as {
        sentinelIdentity: () => Promise<{ dev: number; ino: number; birthtimeMs: number } | null>;
      };
      const original = internals.sentinelIdentity.bind(adapter);
      let removed = false;
      vi.spyOn(internals, 'sentinelIdentity').mockImplementation(async () => {
        const identity = await original();
        if (!removed) {
          removed = true;
          rmSync(sentinelDir, { recursive: true, force: true });
        }
        return identity;
      });
      expect(await adapter.save([condition()], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'missing-directory',
      });
      expect(existsSync(join(sentinelDir, 'advisories.json'))).toBe(false);
      // The lock helper creates the directory it locks in, so the refusal must leave the
      // directory gone: neither the store file nor a lock file, nor the directory itself.
      expect(existsSync(sentinelDir)).toBe(false);
      expect(existsSync(join(sentinelDir, 'doctor.lock'))).toBe(false);
      expect(readdirSync(stateDir)).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('removes the sentinel directory the lock helper recreated when it disappeared between the last check and the lock', async () => {
    for (const lockHeld of [false, true]) {
      const stateDir = dir();
      const sentinelDir = join(stateDir, 'sentinel');
      mkdirSync(sentinelDir, { recursive: true });
      const adapter = new AdvisoryStoreAdapter({ stateDir, requireDirectory: true, lockHeld });
      const internals = adapter as unknown as {
        sentinelIdentity: () => Promise<{ dev: number; ino: number; birthtimeMs: number } | null>;
      };
      const original = internals.sentinelIdentity.bind(adapter);
      let calls = 0;
      vi.spyOn(internals, 'sentinelIdentity').mockImplementation(async () => {
        calls += 1;
        const identity = await original();
        // The directory disappears after the last check that saw it and before the lock
        // helper creates the directory it locks in.
        if (calls === 2) {
          rmSync(sentinelDir, { recursive: true, force: true });
        }
        return identity;
      });
      expect(await adapter.save([condition()], 'absent')).toEqual({
        outcome: 'refused',
        reasonCode: 'missing-directory',
      });
      expect(existsSync(sentinelDir)).toBe(false);
      expect(existsSync(join(sentinelDir, 'doctor.lock'))).toBe(false);
      expect(readdirSync(stateDir)).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});
