/**
 * ADV2 tests for the persistent advisory store: a missing store is empty, writes are atomic and
 * owner-only, the doctor's lock serialises compare-and-swap writes, and every malformed or
 * hostile input is a typed refusal that never guesses empty or overwrites a store.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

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
    expect(await adapter.save([record], 0)).toEqual({ outcome: 'saved', revision: 1 });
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

    expect(await adapter.save([record], 0)).toEqual({ outcome: 'saved', revision: 1 });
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
      expect(await held.save([condition()])).toEqual({ outcome: 'saved', revision: 1 });
      expect(await independent.save([condition()])).toEqual({ outcome: 'refused', reasonCode: 'lock-timeout' });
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
    expect(await new AdvisoryStoreAdapter({ stateDir: readOnlyDir, readOnly: true }).save([condition()])).toEqual({
      outcome: 'refused',
      reasonCode: 'read-only',
    });
    expect(existsSync(join(readOnlyDir, 'sentinel', 'advisories.json'))).toBe(false);

    const lockDir = dir();
    mkdirSync(join(lockDir, 'sentinel'), { recursive: true });
    writeFileSync(join(lockDir, 'sentinel', 'doctor.lock'), 'held');
    expect(await new AdvisoryStoreAdapter({ stateDir: lockDir, lockTimeoutMs: 20 }).save([condition()])).toEqual({
      outcome: 'refused',
      reasonCode: 'lock-timeout',
    });
    expect(existsSync(join(lockDir, 'sentinel', 'advisories.json'))).toBe(false);

    const conflictDir = dir();
    const adapter = new AdvisoryStoreAdapter({ stateDir: conflictDir });
    expect(await adapter.save([condition()], 0)).toEqual({ outcome: 'saved', revision: 1 });
    const target = join(conflictDir, 'sentinel', 'advisories.json');
    const before = readFileSync(target, 'utf8');
    expect(await adapter.save([condition({ invariantId: 'INV2' })], 0)).toEqual({ outcome: 'conflict' });
    expect(readFileSync(target, 'utf8')).toBe(before);

    // An unreadable or unknown-version store is refused, and its file is never clobbered.
    const brokenDir = dir();
    mkdirSync(join(brokenDir, 'sentinel'), { recursive: true });
    const broken = join(brokenDir, 'sentinel', 'advisories.json');
    writeFileSync(broken, '{not-json');
    expect(await new AdvisoryStoreAdapter({ stateDir: brokenDir }).save([condition()])).toEqual({
      outcome: 'refused',
      reasonCode: 'malformed-json',
    });
    expect(readFileSync(broken, 'utf8')).toBe('{not-json');

    const futureDir = dir();
    mkdirSync(join(futureDir, 'sentinel'), { recursive: true });
    const future = join(futureDir, 'sentinel', 'advisories.json');
    writeFileSync(future, JSON.stringify({ schemaVersion: 99, revision: 4, records: [] }));
    expect(await new AdvisoryStoreAdapter({ stateDir: futureDir }).save([condition()])).toEqual({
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
      const result = await adapter.save(value as readonly AdvisoryCondition[]);
      expect(result.outcome).toBe('refused');
      if (result.outcome === 'refused') {
        expect(['hostile-input', 'invalid-records']).toContain(result.reasonCode);
      }
    }
    // The snapshot runs before the length is read, so a throwing length trap and a revoked
    // Proxy are typed refusals instead of an escaped throw.
    for (const hostile of [throwingLength, revoked.proxy]) {
      expect(await adapter.save(hostile as readonly AdvisoryCondition[])).toEqual({
        outcome: 'refused',
        reasonCode: 'hostile-input',
      });
    }
    expect(await adapter.load()).toEqual({ outcome: 'loaded', records: [], revision: 0 });
  });
});
