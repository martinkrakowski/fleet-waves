import { describe, expect, it } from 'vitest';

import type { ForgeInstallationRecord } from '../../../../domain/entities/ForgeInstallation.js';
import {
  UnsafeForgeInstallationKeyError,
  type ForgeInstallationRepositoryPort,
  type ForgeInstallationWriteOutcome,
} from '../ForgeInstallationRepositoryPort.out-port.js';

/**
 * The shared contract suite for ForgeInstallationRepositoryPort. It runs
 * against the real adapter in every persistence mode, so no mode can drift
 * from the port. Holds no `.test.ts` suffix: the runners that import it
 * collect it.
 *
 * Every title states what the test asserts and every body proves it; each
 * test here fails against a constant or identity-function implementation
 * because each observes a stored effect (a read-back value, a refusal reason
 * or an unchanged stored record) rather than only the call's own input.
 */
export function describeForgeInstallationRepositoryContract(
  label: string,
  createPort: () => ForgeInstallationRepositoryPort,
): void {
  describe(`ForgeInstallationRepositoryPort contract (${label})`, () => {
    it('stores a new installation at revision 0 and reads it back unchanged', async () => {
      const port = createPort();
      const outcome = await port.createInstallation(makeInstallation());
      expect(outcome.status).toBe('saved');
      if (outcome.status !== 'saved') {
        return;
      }
      expect(outcome.revision).toBe(0);
      expect(outcome.record).toEqual(makeInstallation());
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found).not.toBeNull();
      expect(found?.record).toEqual(outcome.record);
      expect(found?.revision).toBe(0);
    });

    it('refuses createInstallation with already-exists when the (organizationId, installationId) pair is taken and keeps the stored record', async () => {
      const port = createPort();
      expect((await port.createInstallation(makeInstallation())).status).toBe('saved');
      const second = await port.createInstallation(
        makeInstallation({ status: 'suspended' }),
      );
      expect(second).toEqual({ status: 'refused', reason: 'already-exists' });
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found?.record.status).toBe('active');
      expect(found?.revision).toBe(0);
    });

    it('stores the same installationId under distinct organizationIds independently', async () => {
      const port = createPort();
      const orgA = await port.createInstallation(makeInstallation({ organizationId: 'org-a' }));
      const orgB = await port.createInstallation(
        makeInstallation({ organizationId: 'org-b', status: 'suspended' }),
      );
      expect(orgA.status).toBe('saved');
      expect(orgB.status).toBe('saved');
      const inA = await port.findInstallation('org-a', 'inst-1');
      const inB = await port.findInstallation('org-b', 'inst-1');
      expect(inA?.record.status).toBe('active');
      expect(inB?.record.status).toBe('suspended');
      expect((await port.listInstallations('org-a')).map((s) => s.record.organizationId))
        .toEqual(['org-a']);
      expect((await port.listInstallations('org-b')).map((s) => s.record.organizationId))
        .toEqual(['org-b']);
    });

    it('isolates organisations: org-b cannot read, list, or update org-a\'s installation', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation({ organizationId: 'org-a' }));
      expect(await port.findInstallation('org-b', 'inst-1')).toBeNull();
      expect(await port.listInstallations('org-b')).toEqual([]);
      // A save naming org-b with org-a's installationId is not-found and
      // leaves org-a's stored record and revision untouched.
      const crossSave = await port.saveInstallation(
        makeInstallation({ organizationId: 'org-b', status: 'removed' }),
        0,
      );
      expect(crossSave).toEqual({ status: 'refused', reason: 'not-found' });
      const untouched = await port.findInstallation('org-a', 'inst-1');
      expect(untouched?.record.status).toBe('active');
      expect(untouched?.revision).toBe(0);
    });

    it('returns null for a missing installation and lists stored ones in insertion order', async () => {
      const port = createPort();
      expect(await port.findInstallation('org-1', 'inst-absent')).toBeNull();
      expect(await port.listInstallations('org-1')).toEqual([]);
      await port.createInstallation(makeInstallation({ installationId: 'inst-a' }));
      await port.createInstallation(makeInstallation({ installationId: 'inst-b' }));
      const list = await port.listInstallations('org-1');
      expect(list.map((stored) => stored.record.installationId)).toEqual(['inst-a', 'inst-b']);
      expect(list.every((stored) => stored.revision === 0)).toBe(true);
    });

    it('saveInstallation stores at expectedRevision + 1 and reads the new record back', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation());
      const outcome = await port.saveInstallation(
        makeInstallation({ status: 'suspended', repositories: ['owner/other'] }),
        0,
      );
      expect(outcome).toEqual({
        status: 'saved',
        record: makeInstallation({ status: 'suspended', repositories: ['owner/other'] }),
        revision: 1,
      });
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found?.record.status).toBe('suspended');
      expect(found?.record.repositories).toEqual(['owner/other']);
      expect(found?.revision).toBe(1);
    });

    it('refuses saveInstallation with not-found when the pair does not exist', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation());
      const outcome = await port.saveInstallation(
        makeInstallation({ installationId: 'inst-absent' }),
        0,
      );
      expect(outcome).toEqual({ status: 'refused', reason: 'not-found' });
      expect((await port.listInstallations('org-1')).map((s) => s.record.installationId))
        .toEqual(['inst-1']);
    });

    it('refuses saveInstallation with stale-revision when expectedRevision does not match and keeps the stored record', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation());
      await port.saveInstallation(makeInstallation({ status: 'suspended' }), 0);
      const stale = await port.saveInstallation(makeInstallation({ status: 'removed' }), 0);
      expect(stale).toEqual({ status: 'refused', reason: 'stale-revision' });
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found?.record.status).toBe('suspended');
      expect(found?.revision).toBe(1);
    });

    it('refuses saveInstallation with invalid-record when expectedRevision is not a non-negative safe integer', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation());
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        const outcome = await port.saveInstallation(makeInstallation({ status: 'removed' }), bad);
        expect(outcome).toEqual({ status: 'refused', reason: 'invalid-record' });
      }
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found?.record.status).toBe('active');
      expect(found?.revision).toBe(0);
    });

    it('orders saveInstallation refusals: not-found and stale-revision are answered before any overflow guard, and a matching revision saves', async () => {
      const port = createPort();
      const max = Number.MAX_SAFE_INTEGER;
      // An absent pair answers not-found even at the maximum revision.
      const absent = await port.saveInstallation(makeInstallation(), max);
      expect(absent).toEqual({ status: 'refused', reason: 'not-found' });
      await port.createInstallation(makeInstallation());
      // A mismatched revision answers stale-revision, not the overflow guard.
      const mismatched = await port.saveInstallation(makeInstallation(), max);
      expect(mismatched).toEqual({ status: 'refused', reason: 'stale-revision' });
      // A matching revision saves, proving the comparison comes first.
      expect((await port.saveInstallation(makeInstallation(), 0)).status).toBe('saved');
    });

    it('isolates returned and stored records from caller-retained mutable aliases, including the repositories array', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation({ repositories: ['owner/repo'] }));
      const found = (await port.findInstallation('org-1', 'inst-1'))!;
      const mutable = {
        ...found.record,
      } as { -readonly [K in keyof ForgeInstallationRecord]: ForgeInstallationRecord[K] };
      mutable.status = 'removed';
      (mutable.repositories as string[]).push('owner/injected');
      (found as { revision: number }).revision = 99;
      const again = await port.findInstallation('org-1', 'inst-1');
      expect(again?.record).toEqual(makeInstallation({ repositories: ['owner/repo'] }));
      expect(again?.revision).toBe(0);
      expect((await port.listInstallations('org-1'))[0]?.record).toEqual(
        makeInstallation({ repositories: ['owner/repo'] }),
      );
      expect(mutable.status).toBe('removed');
    });

    it('refuses invalid records and hostile inputs (null, undefined, primitives, arrays, array-likes, getters, Proxies, sparse repositories, oversized lists, polluting keys, extra keys, caller-supplied revision) with invalid-record without throwing or invoking getters', async () => {
      const port = createPort();
      let getterCalls = 0;
      const getterRecord = {};
      Object.defineProperty(getterRecord, 'organizationId', {
        enumerable: true,
        get() {
          getterCalls += 1;
          return 'org-1';
        },
      });
      const getterRepo = {};
      Object.defineProperty(getterRepo, '0', {
        enumerable: true,
        get() {
          getterCalls += 1;
          return 'owner/repo';
        },
      });
      Object.defineProperty(getterRepo, 'length', { value: 1 });
      const pollutingKey = ['__', 'proto', '__'].join('');
      const withPollutingKey: Record<string, unknown> = { ...makeInstallation() };
      Object.defineProperty(withPollutingKey, pollutingKey, {
        value: {},
        enumerable: true,
        writable: true,
        configurable: true,
      });
      const holey: unknown[] = new Array(3);
      holey[1] = 'owner/repo';
      const withSymbol = { ...makeInstallation() };
      (withSymbol as Record<PropertyKey, unknown>)[Symbol('extra')] = 'x';
      const oversized = makeInstallation({
        repositories: Array.from({ length: 501 }, (_, i) => `owner/repo-${i}`),
      });
      const proxyRecord = new Proxy({ ...makeInstallation() }, {
        get(target, key) {
          getterCalls += 1;
          return Reflect.get(target, key);
        },
      });
      const arrayLike: Record<string, unknown> = { 0: 'x', length: 1 };
      const badInputs: readonly unknown[] = [
        null,
        undefined,
        'inst-1',
        7,
        [],
        [makeInstallation()],
        arrayLike,
        getterRecord,
        proxyRecord,
        withPollutingKey,
        holey,
        oversized,
        withSymbol,
        { ...makeInstallation(), revision: 7 },
        { ...makeInstallation(), installationId: '' },
        { ...makeInstallation(), forge: 'gitlab' },
        { ...makeInstallation(), status: 'paused' },
        { ...makeInstallation(), repositories: [getterRepo] },
        { ...makeInstallation(), extraKey: 'x' },
      ];
      for (const bad of badInputs) {
        const created = await port.createInstallation(bad as ForgeInstallationRecord);
        expect(created.status).toBe('refused');
        if (created.status === 'refused') {
          expect(created.reason).toBe('invalid-record');
        }
        const saved = await port.saveInstallation(bad as ForgeInstallationRecord, 0);
        expect(saved.status).toBe('refused');
        if (saved.status === 'refused') {
          expect(saved.reason).toBe('invalid-record');
        }
      }
      // Neither the getter properties nor the Proxy's get trap was ever invoked.
      expect(getterCalls).toBe(0);
      expect(await port.listInstallations('org-1')).toEqual([]);
    });

    it('strips a caller-supplied schemaVersion identically in every mode: create, find, list and save all return the record without it', async () => {
      const port = createPort();
      const withVersion = { ...makeInstallation(), schemaVersion: 1 } as ForgeInstallationRecord;
      const created = await port.createInstallation(withVersion);
      expect(created).toEqual({
        status: 'saved',
        record: makeInstallation(),
        revision: 0,
      });
      const found = await port.findInstallation('org-1', 'inst-1');
      expect(found).toEqual({ record: makeInstallation(), revision: 0 });
      expect(Object.hasOwn(found!.record, 'schemaVersion')).toBe(false);
      const listed = await port.listInstallations('org-1');
      expect(listed.every((entry) => !Object.hasOwn(entry.record, 'schemaVersion'))).toBe(true);
      const saved = await port.saveInstallation(
        { ...makeInstallation({ status: 'suspended' }), schemaVersion: 1 } as ForgeInstallationRecord,
        0,
      );
      expect(saved).toEqual({
        status: 'saved',
        record: makeInstallation({ status: 'suspended' }),
        revision: 1,
      });
      expect(Object.hasOwn((await port.findInstallation('org-1', 'inst-1'))!.record, 'schemaVersion'))
        .toBe(false);
    });

    it('rejects findInstallation and listInstallations with UnsafeForgeInstallationKeyError for a non-string or empty organizationId or installationId instead of answering absence', async () => {
      const port = createPort();
      await port.createInstallation(makeInstallation());
      for (const bad of [null, undefined, 7, ['org-1'], '']) {
        await expect(
          port.findInstallation(bad as string, 'inst-1'),
        ).rejects.toBeInstanceOf(UnsafeForgeInstallationKeyError);
        await expect(
          port.findInstallation('org-1', bad as string),
        ).rejects.toBeInstanceOf(UnsafeForgeInstallationKeyError);
        await expect(
          port.listInstallations(bad as string),
        ).rejects.toBeInstanceOf(UnsafeForgeInstallationKeyError);
      }
      expect(await port.findInstallation('org-1', 'inst-1')).not.toBeNull();
    });
  });
}

export function makeInstallation(
  overrides: Partial<ForgeInstallationRecord> = {},
): ForgeInstallationRecord {
  return {
    installationId: 'inst-1',
    organizationId: 'org-1',
    forge: 'github',
    repositories: ['owner/repo'],
    installedAtIso: '2026-11-01T00:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}

/** Type guard helper for outcomes in tests that assert a refusal shape. */
export function expectRefused(
  outcome: ForgeInstallationWriteOutcome,
  reason: 'already-exists' | 'not-found' | 'stale-revision' | 'invalid-record',
): void {
  expect(outcome).toEqual({ status: 'refused', reason });
}
