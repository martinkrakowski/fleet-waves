/**
 * FC4B — composed organisation root isolation tests.
 *
 * Proves structurally (object-graph walk) and behaviourally (writes) that
 * composing organisation roots for two organisations through
 * `createTenantCompositionCache` leaves no handle from one organisation's
 * root onto the other's repository instance, and that a write through one
 * is invisible through the other. A failing-first negative control shows
 * the same walker catching a deliberately shared-instance compose function.
 *
 * Every hostile input (null, Proxy, accessor, prototype-polluting key,
 * array hole, oversized string, malformed id) is a typed refusal: nothing
 * throws, no getter or Proxy trap ever runs, and no rejected value is ever
 * echoed. All inputs are deterministic literals — no clock, no randomness,
 * no network, no `console.*`.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { UnsafeOrganizationIdError } from '../../../application/ports/out/OrganizationRepositoryPort.out-port.js';
import type { OrganizationWriteOutcome } from '../../../application/ports/out/OrganizationRepositoryPort.out-port.js';
import { makeOrg } from '../../../application/ports/out/__tests__/organization-repository.contract.js';
import {
  createTenantCompositionCache,
  type CacheResult,
} from '../../../application/tenant-composition-cache.js';
import { MembershipRepositoryAdapter } from '../MembershipRepositoryAdapter.adapter.js';
import { OrganizationRepositoryAdapter } from '../OrganizationRepositoryAdapter.adapter.js';
import {
  findSharedRepositoryIdentities,
  walkRepositoryInstances,
  type WalkGraphResult,
} from './object-graph-walker.js';

const isProxy = (value: unknown): boolean => types.isProxy(value as object);

/** A deterministic principal matching the domain's ACTOR_PATTERN. */
const PRINCIPAL = 'agent-1';

interface ComposedTenantRoot {
  readonly organizationId: string;
  readonly organizationRepository: OrganizationRepositoryAdapter;
  readonly membershipRepository: MembershipRepositoryAdapter;
}

/**
 * The composition under test: one cache whose compose function creates a
 * fresh pair of repository instances per (principal, organisation) — the
 * FC3H shape under test.
 */
function createComposedRootCache(): ReturnType<
  typeof createTenantCompositionCache<ComposedTenantRoot>
> {
  return createTenantCompositionCache<ComposedTenantRoot>(
    ({ organizationId }) => ({
      organizationId,
      organizationRepository: new OrganizationRepositoryAdapter(),
      membershipRepository: new MembershipRepositoryAdapter(),
    }),
    isProxy,
  );
}

/** Narrow a composition result after asserting it succeeded. */
function expectComposed(result: CacheResult<ComposedTenantRoot>): ComposedTenantRoot {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error('expected the composition to succeed');
  }
  return result.value;
}

/** Narrow a walk result after asserting it succeeded. */
function expectWalkOk(
  walk: WalkGraphResult,
): Extract<WalkGraphResult, { ok: true }> {
  expect(walk.ok).toBe(true);
  if (!walk.ok) {
    throw new Error('expected the walk to succeed');
  }
  return walk;
}

/** Assert one write was saved at the given revision. */
function expectSaved(outcome: OrganizationWriteOutcome, revision: number): void {
  expect(outcome.status).toBe('saved');
  if (outcome.status !== 'saved') {
    throw new Error('expected the write to be saved');
  }
  expect(outcome.revision).toBe(revision);
}

describe('composed organisation root isolation (FC4B)', () => {
  it('catches a deliberately shared-instance compose function by reporting the shared repository identity', () => {
    // Negative control: a compose function that hands BOTH organisations the
    // same OrganizationRepositoryAdapter instance. The walker must report
    // exactly that shared identity across the two roots.
    const sharedOrganizationRepository = new OrganizationRepositoryAdapter();
    const sharedCompose = ({
      organizationId,
    }: {
      readonly principal: string;
      readonly organizationId: string;
    }): ComposedTenantRoot => ({
      organizationId,
      organizationRepository: sharedOrganizationRepository,
      membershipRepository: new MembershipRepositoryAdapter(),
    });
    const cache = createTenantCompositionCache<ComposedTenantRoot>(
      sharedCompose,
      isProxy,
    );
    const rootA = expectComposed(cache.get(PRINCIPAL, 'org-a'));
    const rootB = expectComposed(cache.get(PRINCIPAL, 'org-b'));

    const walkA = expectWalkOk(walkRepositoryInstances(rootA, isProxy, { maxDepth: 6 }));
    const walkB = expectWalkOk(walkRepositoryInstances(rootB, isProxy, { maxDepth: 6 }));

    const shared = findSharedRepositoryIdentities(walkA.instances, walkB.instances);
    expect(shared).toHaveLength(1);
    expect(Object.is(shared[0], sharedOrganizationRepository)).toBe(true);
  });

  it('composed root for org A exposes no property path reaching org B repository instance within depth 6', () => {
    const cache = createComposedRootCache();
    const rootA = expectComposed(cache.get(PRINCIPAL, 'org-a'));
    const rootB = expectComposed(cache.get(PRINCIPAL, 'org-b'));

    const walkA = expectWalkOk(walkRepositoryInstances(rootA, isProxy, { maxDepth: 6 }));
    const walkB = expectWalkOk(walkRepositoryInstances(rootB, isProxy, { maxDepth: 6 }));

    // A missing repository handle is never treated as a vacuous success.
    expect(walkA.instances.length).toBeGreaterThanOrEqual(1);
    expect(walkB.instances.length).toBeGreaterThanOrEqual(1);
    expect(findSharedRepositoryIdentities(walkA.instances, walkB.instances)).toEqual([]);
  });

  it('composed repository instances for org A and org B have distinct object identities', () => {
    const cache = createComposedRootCache();
    const rootA = expectComposed(cache.get(PRINCIPAL, 'org-a'));
    const rootB = expectComposed(cache.get(PRINCIPAL, 'org-b'));

    const walkA = expectWalkOk(walkRepositoryInstances(rootA, isProxy, { maxDepth: 6 }));
    const walkB = expectWalkOk(walkRepositoryInstances(rootB, isProxy, { maxDepth: 6 }));

    // The composed root of this test holds exactly two adapter handles.
    expect(walkA.instances).toHaveLength(2);
    expect(walkB.instances).toHaveLength(2);
    for (const instanceA of walkA.instances) {
      for (const instanceB of walkB.instances) {
        expect(Object.is(instanceA, instanceB)).toBe(false);
      }
    }
  });

  it('a write through org A repository is invisible through org B repository', async () => {
    const cache = createComposedRootCache();
    const rootA = expectComposed(cache.get(PRINCIPAL, 'org-a'));
    const rootB = expectComposed(cache.get(PRINCIPAL, 'org-b'));

    const outcome = await rootA.organizationRepository.createOrganization(
      makeOrg({ organizationId: 'org-a', displayName: 'Org A' }),
    );
    expectSaved(outcome, 0);

    const foundOnA = await rootA.organizationRepository.findOrganization('org-a');
    expect(foundOnA).not.toBeNull();
    expect(foundOnA?.revision).toBe(0);
    expect(foundOnA?.record.organizationId).toBe('org-a');
    expect(foundOnA?.record.displayName).toBe('Org A');

    expect(await rootB.organizationRepository.findOrganization('org-a')).toBeNull();
    expect(await rootB.organizationRepository.listOrganizations()).toEqual([]);
  });

  it('refuses null, undefined, and primitive roots with invalid-root without throwing', () => {
    for (const root of [null, undefined, 42, 'org-a', true, 3.14]) {
      expect(walkRepositoryInstances(root, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-root',
      });
    }
  });

  it('refuses malformed or hostile walker options with invalid-bounds without invoking getters', () => {
    const root = { marker: 1 };

    let trapCalls = 0;
    const proxyOptions = new Proxy(
      { maxDepth: 6 },
      {
        get: () => {
          trapCalls++;
          return 6;
        },
      },
    );

    let getterCalls = 0;
    const getterOptions: Record<string, unknown> = {};
    Object.defineProperty(getterOptions, 'maxDepth', {
      enumerable: true,
      get() {
        getterCalls++;
        return 6;
      },
    });

    const protoOptions: Record<string, unknown> = JSON.parse('{"maxDepth": 6}');
    Object.defineProperty(protoOptions, '__proto__', {
      value: { maxDepth: 1 },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const hostileOptions: readonly unknown[] = [
      null,
      [],
      [{ maxDepth: 6 }],
      proxyOptions,
      getterOptions,
      protoOptions,
      { maxDepth: -1 },
      { maxDepth: -0 },
      { maxDepth: 1.5 },
      { maxDepth: 33 },
      { maxDepth: Number.NaN },
      { maxDepth: Number.POSITIVE_INFINITY },
      { maxNodes: 0 },
      { maxNodes: -1 },
      { maxNodes: 4097 },
      { maxDepth: 6, unknownKey: 1 },
    ];

    for (const options of hostileOptions) {
      expect(
        walkRepositoryInstances(root, isProxy, options as { maxDepth?: number }),
      ).toEqual({ ok: false, reason: 'invalid-bounds' });
    }
    expect(trapCalls).toBe(0);
    expect(getterCalls).toBe(0);
  });

  it('refuses a Proxy in the walked graph with proxy-detected without invoking get traps', () => {
    let trapCalls = 0;
    const hostileProxy = new Proxy(
      { marker: 1 },
      {
        get: () => {
          trapCalls++;
          return 1;
        },
      },
    );

    // A Proxy at the root.
    expect(walkRepositoryInstances(hostileProxy, isProxy)).toEqual({
      ok: false,
      reason: 'proxy-detected',
    });
    expect(trapCalls).toBe(0);

    // A Proxy nested in a plain object.
    expect(walkRepositoryInstances({ nested: hostileProxy }, isProxy)).toEqual({
      ok: false,
      reason: 'proxy-detected',
    });
    expect(trapCalls).toBe(0);

    // A Proxy nested in an array.
    expect(walkRepositoryInstances([hostileProxy], isProxy)).toEqual({
      ok: false,
      reason: 'proxy-detected',
    });
    expect(trapCalls).toBe(0);
  });

  it('refuses an accessor property in the walked graph with accessor-property without invoking the getter', () => {
    let getterCalls = 0;
    const withGetter: Record<string, unknown> = { plain: 1 };
    Object.defineProperty(withGetter, 'dangerous', {
      enumerable: true,
      get() {
        getterCalls++;
        return { deeper: true };
      },
    });

    expect(walkRepositoryInstances(withGetter, isProxy)).toEqual({
      ok: false,
      reason: 'accessor-property',
    });
    expect(getterCalls).toBe(0);

    // Also when the accessor sits on a nested object.
    let nestedGetterCalls = 0;
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, 'dangerous', {
      enumerable: true,
      set() {
        nestedGetterCalls++;
      },
    });
    expect(walkRepositoryInstances({ outer: nested }, isProxy)).toEqual({
      ok: false,
      reason: 'accessor-property',
    });
    expect(nestedGetterCalls).toBe(0);
  });

  it('reports a node reachable only through an own property on an array, Map, or Set', () => {
    const sentinel = { handle: true };
    const predicate = (node: unknown): boolean => node === sentinel;

    // An own property attached beside an array's elements.
    const attachedToArray: unknown[] = [1, 2, 3];
    (attachedToArray as unknown as Record<string, unknown>)['repository'] = sentinel;
    expect(
      walkRepositoryInstances(attachedToArray, isProxy, undefined, [predicate]),
    ).toEqual({
      ok: true,
      instances: [sentinel],
      visitedCount: 2,
      truncatedAtDepth: false,
    });

    // An own property attached to a Map instance.
    const attachedToMap = new Map<unknown, unknown>([['k', 1]]);
    (attachedToMap as unknown as Record<string, unknown>)['repository'] = sentinel;
    expect(
      walkRepositoryInstances(attachedToMap, isProxy, undefined, [predicate]),
    ).toEqual({
      ok: true,
      instances: [sentinel],
      visitedCount: 2,
      truncatedAtDepth: false,
    });

    // An own property attached to a Set instance.
    const attachedToSet = new Set<unknown>([1]);
    (attachedToSet as unknown as Record<string, unknown>)['repository'] = sentinel;
    expect(
      walkRepositoryInstances(attachedToSet, isProxy, undefined, [predicate]),
    ).toEqual({
      ok: true,
      instances: [sentinel],
      visitedCount: 2,
      truncatedAtDepth: false,
    });
  });

  it('refuses an accessor property attached to a Map or Set with accessor-property without invoking the getter', () => {
    let mapGetterCalls = 0;
    const attachedToMap = new Map<unknown, unknown>([['k', 1]]);
    Object.defineProperty(attachedToMap, 'dangerous', {
      enumerable: true,
      get() {
        mapGetterCalls++;
        return null;
      },
    });
    expect(walkRepositoryInstances(attachedToMap, isProxy)).toEqual({
      ok: false,
      reason: 'accessor-property',
    });
    expect(mapGetterCalls).toBe(0);

    let setGetterCalls = 0;
    const attachedToSet = new Set<unknown>([1]);
    Object.defineProperty(attachedToSet, 'dangerous', {
      enumerable: true,
      get() {
        setGetterCalls++;
        return null;
      },
    });
    expect(walkRepositoryInstances(attachedToSet, isProxy)).toEqual({
      ok: false,
      reason: 'accessor-property',
    });
    expect(setGetterCalls).toBe(0);
  });

  it('refuses a Proxy used as a prototype with proxy-detected without running its getPrototypeOf trap', () => {
    let trapCalls = 0;
    const hostilePrototype = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          trapCalls += 1;
          return null;
        },
        get: () => {
          trapCalls += 1;
          return undefined;
        },
      },
    );
    const child = Object.create(hostilePrototype) as object;
    expect(walkRepositoryInstances({ child }, isProxy)).toEqual({
      ok: false,
      reason: 'proxy-detected',
    });
    expect(trapCalls).toBe(0);
  });

  it('walks an object inheriting Map.prototype without a Map slot as a plain node instead of throwing', () => {
    const impostor = Object.create(Map.prototype) as object;
    expect(walkRepositoryInstances({ impostor }, isProxy)).toEqual({
      ok: true,
      instances: [],
      visitedCount: 2,
      truncatedAtDepth: false,
    });
  });

  it('walks a Map and a Set with throwing own Symbol.iterator properties without invoking them', () => {
    let iteratorCalls = 0;
    const hostile = (): never => {
      iteratorCalls += 1;
      throw new Error('hostile iterator');
    };
    const map = new Map([['k', { v: 1 }]]);
    Object.defineProperty(map, Symbol.iterator, { value: hostile });
    const set = new Set([{ v: 2 }]);
    Object.defineProperty(set, Symbol.iterator, { value: hostile });
    const result = walkRepositoryInstances({ map, set }, isProxy);
    expect(result.ok).toBe(true);
    expect(iteratorCalls).toBe(0);
  });

  it('terminates cleanly on cyclic object graphs using the visited set', () => {
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b' };
    a['peer'] = b;
    b['peer'] = a;

    const twoNodeCycle = walkRepositoryInstances(a, isProxy);
    expect(twoNodeCycle).toEqual({
      ok: true,
      instances: [],
      visitedCount: 2,
      truncatedAtDepth: false,
    });

    const self: Record<string, unknown> = {};
    self['self'] = self;
    expect(walkRepositoryInstances(self, isProxy)).toEqual({
      ok: true,
      instances: [],
      visitedCount: 1,
      truncatedAtDepth: false,
    });
  });

  it('bounds traversal at maxDepth 6 and reports truncatedAtDepth', () => {
    // A chain of 9 objects: a0 (root) through a8. With the default depth
    // bound of 6 exactly a0..a6 are visited (7 nodes) and a7 is not.
    const chain: Record<string, unknown> = {};
    let current: Record<string, unknown> = chain;
    for (let index = 1; index <= 8; index++) {
      const next: Record<string, unknown> = {};
      current['next'] = next;
      current = next;
    }

    const walk = walkRepositoryInstances(chain, isProxy);
    expect(walk).toEqual({
      ok: true,
      instances: [],
      visitedCount: 7,
      truncatedAtDepth: true,
    });

    // A shallow graph is not reported as truncated.
    const shallow = walkRepositoryInstances({ leaf: {} }, isProxy);
    expect(shallow).toEqual({
      ok: true,
      instances: [],
      visitedCount: 2,
      truncatedAtDepth: false,
    });
  });

  it('refuses graphs exceeding maxNodes with node-budget-exhausted', () => {
    // 1100 plain objects under an array root exceed the default 1024 budget.
    const many = Array.from({ length: 1100 }, () => ({}));
    expect(walkRepositoryInstances(many, isProxy)).toEqual({
      ok: false,
      reason: 'node-budget-exhausted',
    });

    // The same refusal with an explicit small budget over a 10-node graph.
    const ten = Array.from({ length: 10 }, () => ({}));
    expect(walkRepositoryInstances(ten, isProxy, { maxNodes: 4 })).toEqual({
      ok: false,
      reason: 'node-budget-exhausted',
    });
  });

  it('bounds edge scanning so a sparse huge-length array and a primitive-heavy node stay within cost', () => {
    // A sparse array with a huge `length` is walked through its present own
    // indices only; `length` itself is never iterated and holes are skipped.
    const sparse: unknown[] = new Array(1000000);
    sparse[0] = 1;
    sparse[500000] = 2;
    sparse[999999] = 3;
    expect(walkRepositoryInstances(sparse, isProxy)).toEqual({
      ok: true,
      instances: [],
      visitedCount: 1,
      truncatedAtDepth: false,
    });

    // A single node exposing more edges than the budget (maxNodes * 16)
    // allows is a typed refusal, never a silent unbounded scan.
    const wide: Record<string, number> = {};
    for (let index = 0; index < 200; index++) {
      wide[`k${index}`] = index;
    }
    expect(walkRepositoryInstances(wide, isProxy, { maxNodes: 4 })).toEqual({
      ok: false,
      reason: 'node-budget-exhausted',
    });

    // The same graph fits comfortably under a budget sized for it.
    expect(walkRepositoryInstances(wide, isProxy, { maxNodes: 16 })).toEqual({
      ok: true,
      instances: [],
      visitedCount: 1,
      truncatedAtDepth: false,
    });
  });

  it('checks the edge budget before enumerating a node, materialising no key list after it is spent', () => {
    // Budget with maxNodes 4: 4 * 16 = 64 examined edges. The root scan
    // charges 2 edges (two keys) and the wide node charges exactly the
    // remaining 62, so the budget is spent precisely between queue
    // entries. The node after it has no own keys, so enumerating it would
    // charge nothing and the walk would succeed; only the gate evaluated
    // before enumeration turns it into the budget refusal.
    const wide: Record<string, number> = {};
    for (let index = 0; index < 62; index += 1) {
      wide[`k${index}`] = index;
    }
    const empty = {};
    const root = { wide, empty };
    expect(walkRepositoryInstances(root, isProxy, { maxNodes: 4 })).toEqual({
      ok: false,
      reason: 'node-budget-exhausted',
    });
  });

  it('refuses hostile organization records on composed repository without echoing values or invoking getters', async () => {
    const cache = createComposedRootCache();
    const repo = expectComposed(cache.get(PRINCIPAL, 'org-a')).organizationRepository;

    const refusal = { status: 'refused', reason: 'invalid-record' } as const;

    // Null record.
    await expect(repo.createOrganization(null as never)).resolves.toEqual(refusal);

    // Proxy record: the get trap must never run.
    let trapCalls = 0;
    const hostileProxy = new Proxy(
      { ...makeOrg() },
      {
        get: () => {
          trapCalls++;
          return 'hostile';
        },
      },
    );
    await expect(repo.createOrganization(hostileProxy as never)).resolves.toEqual(refusal);
    expect(trapCalls).toBe(0);

    // Accessor record: the getter must never run.
    let getterCalls = 0;
    const getterRecord: Record<string, unknown> = { ...makeOrg() };
    Object.defineProperty(getterRecord, 'displayName', {
      enumerable: true,
      get() {
        getterCalls++;
        return 'Hostile';
      },
    });
    await expect(repo.createOrganization(getterRecord as never)).resolves.toEqual(refusal);
    expect(getterCalls).toBe(0);

    // Prototype-polluting own key.
    const polluting: Record<string, unknown> = { ...makeOrg() };
    Object.defineProperty(polluting, '__proto__', {
      value: { admin: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    await expect(repo.createOrganization(polluting as never)).resolves.toEqual(refusal);

    // Array with a hole (never a valid record).
    const holed: unknown[] = new Array(3);
    holed[1] = { ...makeOrg() };
    await expect(repo.createOrganization(holed as never)).resolves.toEqual(refusal);

    // Oversized string field (over the 4096-character snapshot bound).
    await expect(
      repo.createOrganization(makeOrg({ displayName: 'X'.repeat(5000) })),
    ).resolves.toEqual(refusal);
  });

  it('rejects non-string or empty id on composed repository findOrganization with UnsafeOrganizationIdError', async () => {
    const cache = createComposedRootCache();
    const repo = expectComposed(cache.get(PRINCIPAL, 'org-a')).organizationRepository;

    for (const hostileId of [42, null, undefined, {}, '']) {
      await expect(repo.findOrganization(hostileId as never)).rejects.toBeInstanceOf(
        UnsafeOrganizationIdError,
      );
    }

    // The fixed refusal message never echoes the offending value.
    const error = await repo.findOrganization(42 as never).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(UnsafeOrganizationIdError);
    expect((error as Error).message).toBe('organization id must be a non-empty string');
  });
});
