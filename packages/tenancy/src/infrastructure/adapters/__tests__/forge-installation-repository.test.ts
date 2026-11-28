import { promises as fs } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import {
  StateFileUnreadableError,
  StateFileUnknownVersionError,
} from '../file-store.js';
import { ForgeInstallationRepositoryAdapter, parseVersionedForgeInstallationStateRecord } from '../ForgeInstallationRepositoryAdapter.adapter.js';
import type { ForgeInstallationRecord } from '../../../domain/entities/ForgeInstallation.js';
import {
  describeForgeInstallationRepositoryContract,
  makeInstallation,
} from '../../../application/ports/out/__tests__/forge-installation-repository.contract.js';

describe('ForgeInstallationRepositoryAdapter (memory mode)', () => {
  describeForgeInstallationRepositoryContract('in-memory', () => new ForgeInstallationRepositoryAdapter());

  it('keeps two adapters over the same process independent in memory mode', async () => {
    const first = new ForgeInstallationRepositoryAdapter();
    const second = new ForgeInstallationRepositoryAdapter();
    await first.createInstallation(makeInstallation());
    expect(await second.findInstallation('org-1', 'inst-1')).toBeNull();
  });
});

describe('ForgeInstallationRepositoryAdapter (file mode)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-fc7d2-forge-installations-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  describeForgeInstallationRepositoryContract('file-backed', () => {
    // A fresh directory per port instance, removed as soon as its own test
    // finishes: no contract case can ever see a store written by an earlier
    // case, and no directory outlives the test that created it.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-fc7d2-forge-installations-contract-'));
    onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
    return new ForgeInstallationRepositoryAdapter({ stateDir: dir });
  });

  it('persists flat envelopes { schemaVersion: 1, revision, ...record } and re-reads them from a second adapter', async () => {
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    await adapter.createInstallation(makeInstallation());
    const saved = await adapter.saveInstallation(makeInstallation({ status: 'suspended' }), 0);
    expect(saved.status).toBe('saved');

    const bytes = await fs.readFile(path.join(stateDir, 'forge-installations.json'), 'utf8');
    const onDisk: unknown[] = JSON.parse(bytes);
    expect(Array.isArray(onDisk)).toBe(true);
    expect(onDisk).toEqual([
      {
        schemaVersion: 1,
        revision: 1,
        installationId: 'inst-1',
        organizationId: 'org-1',
        forge: 'github',
        repositories: ['owner/repo'],
        installedAtIso: '2026-11-01T00:00:00.000Z',
        status: 'suspended',
      },
    ]);

    const second = new ForgeInstallationRepositoryAdapter({ stateDir });
    const found = await second.findInstallation('org-1', 'inst-1');
    expect(found?.record).toEqual(makeInstallation({ status: 'suspended' }));
    expect(found?.revision).toBe(1);
  });

  it('reads an envelope without schemaVersion or revision as schemaVersion 1 and revision 0', async () => {
    const target = path.join(stateDir, 'forge-installations.json');
    await fs.writeFile(target, JSON.stringify([{ ...makeInstallation() }]));
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    const found = await adapter.findInstallation('org-1', 'inst-1');
    expect(found?.record).toEqual(makeInstallation());
    expect(found?.revision).toBe(0);
  });

  it('throws StateFileUnknownVersionError on unknown schemaVersion without quarantining or echoing stored values', async () => {
    const target = path.join(stateDir, 'forge-installations.json');
    await fs.writeFile(
      target,
      JSON.stringify([
        { ...makeInstallation(), organizationId: 'secret-org', revision: 3, schemaVersion: 2 },
      ]),
    );
    const before = await fs.readFile(target, 'utf8');
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    const refused = await adapter
      .findInstallation('secret-org', 'inst-1')
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StateFileUnknownVersionError);
    expect((refused as Error).message).not.toContain('secret-org');
    // The bytes on disk stay untouched and no quarantine copy exists.
    expect(await fs.readFile(target, 'utf8')).toBe(before);
    await expect(fs.readdir(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('throws StateFileUnreadableError and quarantines bytes on invalid JSON, non-array JSON, malformed record, invalid revision, or duplicate (organizationId, installationId)', async () => {
    const target = path.join(stateDir, 'forge-installations.json');
    const cases: readonly string[] = [
      '{ not json',
      JSON.stringify({ installationId: 'inst-1' }),
      JSON.stringify([{ ...makeInstallation(), forge: 'gitlab' }]),
      JSON.stringify([{ ...makeInstallation(), revision: -1 }]),
      JSON.stringify([{ ...makeInstallation(), revision: 1.5 }]),
      JSON.stringify([
        { ...makeInstallation(), revision: 0 },
        { ...makeInstallation(), status: 'suspended', revision: 2 },
      ]),
    ];
    for (const [index, payload] of cases.entries()) {
      await fs.writeFile(target, payload);
      const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
      const refused = await adapter
        .findInstallation('org-1', 'inst-1')
        .catch((error: unknown) => error);
      expect(refused, `case ${index}`).toBeInstanceOf(StateFileUnreadableError);
      // The quarantine directory is emptied after every case (it prunes old
      // copies, so a running count is unreliable): exactly one copy, holding
      // exactly this case's bytes, proves THIS case quarantined them.
      const quarantineDir = path.join(stateDir, 'quarantine');
      const quarantine = await fs.readdir(quarantineDir);
      expect(quarantine, `case ${index} quarantined its bytes exactly once`).toHaveLength(1);
      expect(await fs.readFile(path.join(quarantineDir, quarantine[0]!), 'utf8')).toBe(payload);
      await fs.rm(quarantineDir, { recursive: true, force: true });
    }
  });

  it('refuses symlinked and oversized store files with StateFileUnreadableError and no quarantine copy', async () => {
    const outside = path.join(stateDir, 'outside.json');
    await fs.writeFile(outside, JSON.stringify([makeInstallation()]));
    const target = path.join(stateDir, 'forge-installations.json');
    await fs.symlink(outside, target);
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    const symlinked = await adapter.listInstallations('org-1').catch((error: unknown) => error);
    expect(symlinked).toBeInstanceOf(StateFileUnreadableError);
    expect((symlinked as StateFileUnreadableError).quarantinePath).toBeNull();
    expect((symlinked as StateFileUnreadableError).message).toMatch(/regular file/);
    await fs.unlink(target);
    await fs.writeFile(target, Buffer.alloc(8 * 1024 * 1024 + 1, 32));
    const oversized = await adapter
      .findInstallation('org-1', 'inst-1')
      .catch((error: unknown) => error);
    expect(oversized).toBeInstanceOf(StateFileUnreadableError);
    expect((oversized as StateFileUnreadableError).quarantinePath).toBeNull();
    await expect(fs.stat(path.join(stateDir, 'quarantine'))).rejects.toThrow();
  });

  it('never writes a refused record to disk and leaves the store unchanged', async () => {
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    await adapter.createInstallation(makeInstallation());
    await expect(adapter.createInstallation(makeInstallation())).resolves.toEqual({
      status: 'refused',
      reason: 'already-exists',
    });
    await expect(
      adapter.saveInstallation(makeInstallation({ status: 'removed' }), 99),
    ).resolves.toEqual({ status: 'refused', reason: 'stale-revision' });
    await expect(
      adapter.saveInstallation(
        makeInstallation({ repositories: ['owner/' + 'x'.repeat(5000)] }) as unknown as ForgeInstallationRecord,
        1,
      ),
    ).resolves.toEqual({ status: 'refused', reason: 'invalid-record' });
    const onDisk: unknown[] = JSON.parse(
      await fs.readFile(path.join(stateDir, 'forge-installations.json'), 'utf8'),
    );
    expect(onDisk).toHaveLength(1);
    expect((onDisk[0] as Record<string, unknown>)['status']).toBe('active');
  });

  it('serializes concurrent saves over one stateDir: of many saves at the same expected revision exactly one is saved and the rest are stale', async () => {
    const seed = new ForgeInstallationRepositoryAdapter({ stateDir });
    await seed.createInstallation(makeInstallation());
    const adapters = Array.from(
      { length: 6 },
      () => new ForgeInstallationRepositoryAdapter({ stateDir }),
    );
    const outcomes = await Promise.all(
      adapters.map((adapter, index) =>
        adapter.saveInstallation(
          makeInstallation({ status: 'suspended', repositories: [`owner/repo-${index}`] }),
          0,
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === 'saved')).toHaveLength(1);
    expect(
      outcomes.filter((outcome) => outcome.status === 'refused' && outcome.reason === 'stale-revision'),
    ).toHaveLength(5);
    const stored = await seed.findInstallation('org-1', 'inst-1');
    expect(stored?.revision).toBe(1);
  });

  it('refuses saveInstallation with invalid-record when the stored revision equals Number.MAX_SAFE_INTEGER, after the comparison, and still reads the stored record back', async () => {
    const target = path.join(stateDir, 'forge-installations.json');
    const max = Number.MAX_SAFE_INTEGER;
    await fs.writeFile(
      target,
      JSON.stringify([{ schemaVersion: 1, revision: max, ...makeInstallation() }]),
    );
    const adapter = new ForgeInstallationRepositoryAdapter({ stateDir });
    const found = await adapter.findInstallation('org-1', 'inst-1');
    expect(found?.revision).toBe(max);
    // A mismatched revision reports stale-revision, not the overflow guard.
    await expect(adapter.saveInstallation(makeInstallation(), max - 1)).resolves.toEqual({
      status: 'refused',
      reason: 'stale-revision',
    });
    // A matching revision hits the overflow guard and writes nothing.
    await expect(adapter.saveInstallation(makeInstallation(), max)).resolves.toEqual({
      status: 'refused',
      reason: 'invalid-record',
    });
    const after: Array<Record<string, unknown>> = JSON.parse(
      await fs.readFile(target, 'utf8'),
    );
    expect(after).toHaveLength(1);
    expect(after[0]?.['revision']).toBe(max);
    expect(after[0]?.['status']).toBe('active');
  });
});

describe('ForgeInstallationRepositoryAdapter reads hostile create/save inputs once', () => {
  it('refuses a record carrying a caller-supplied revision key instead of silently dropping it', async () => {
    const adapter = new ForgeInstallationRepositoryAdapter();
    const withRevision = { ...makeInstallation(), revision: 7 } as unknown as ForgeInstallationRecord;
    await expect(adapter.createInstallation(withRevision)).resolves.toEqual({
      status: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.findInstallation('org-1', 'inst-1')).toBeNull();
    await adapter.createInstallation(makeInstallation());
    await expect(adapter.saveInstallation(withRevision, 0)).resolves.toEqual({
      status: 'refused',
      reason: 'invalid-record',
    });
    expect((await adapter.findInstallation('org-1', 'inst-1'))?.revision).toBe(0);
  });

  it('never runs a Proxy get trap and refuses a Proxy-wrapped record on create and save', async () => {
    let getRan = 0;
    const hostile = new Proxy(makeInstallation(), {
      get() {
        getRan += 1;
        throw new Error('get trap ran');
      },
    }) as unknown as ForgeInstallationRecord;
    const adapter = new ForgeInstallationRepositoryAdapter();
    await expect(adapter.createInstallation(hostile)).resolves.toEqual({
      status: 'refused',
      reason: 'invalid-record',
    });
    await adapter.createInstallation(makeInstallation());
    await expect(adapter.saveInstallation(hostile, 0)).resolves.toEqual({
      status: 'refused',
      reason: 'invalid-record',
    });
    expect(getRan).toBe(0);
  });

  it('refuses a Proxy-wrapped store element with invalid without reflecting on it: no getPrototypeOf, getOwnPropertyDescriptor or ownKeys trap runs', () => {
    let trapRan = 0;
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          trapRan += 1;
          return null;
        },
        getOwnPropertyDescriptor: () => {
          trapRan += 1;
          return undefined;
        },
        ownKeys: () => {
          trapRan += 1;
          return [];
        },
        get: () => {
          trapRan += 1;
          return undefined;
        },
      },
    );
    // The parser must answer before `readStoreRecordSchemaVersion` or
    // `splitStoredEnvelope` touch the target reflectively.
    expect(parseVersionedForgeInstallationStateRecord(hostile)).toEqual({ status: 'invalid' });
    expect(trapRan).toBe(0);
  });
});
