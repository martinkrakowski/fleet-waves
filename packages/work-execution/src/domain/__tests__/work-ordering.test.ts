/**
 * WO1 tests for `buildWorkOrderingGraph`: hostile input refusal, strict
 * validation, H1 readiness, H2 serial groups, H3 Tier 2 shared-file
 * serialization, cycle refusal and unknown terms. WO2 tests for
 * `deriveWorkOrdering`: hostile input refusal, relief derivation, scoring
 * bands, wave scheduling and the 2026-12-05 worked example fixture. Every
 * title states what its body asserts.
 */

import { readFileSync } from 'node:fs';
import * as types from 'node:util/types';
import { describe, expect, it, vi } from 'vitest';

import {
  MAX_ORDERING_HELD_UNITS,
  MAX_ORDERING_PARKED_RUNS,
  MAX_ORDERING_RELIEVES,
  MAX_ORDERING_UNITS,
  WORK_ORDERING_SNAPSHOT_LIMITS,
  buildWorkOrderingGraph,
  buildWorkOrderingSerialPeerIndex,
  deriveWorkOrdering,
} from '../work-ordering.js';

const isProxy = types.isProxy;

// Counts the package-key derivations the module makes, as a measure of work.
const packageKeyCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('../lane-run-packages.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../lane-run-packages.js')>();
  return {
    ...original,
    laneRunPackageKeys: (...args: Parameters<typeof original.laneRunPackageKeys>) => {
      packageKeyCalls.count += 1;
      return original.laneRunPackageKeys(...args);
    },
  };
});

const NOW = '2026-12-05T10:00:00Z';

function dunit(spec: Record<string, unknown>): Record<string, unknown> {
  return { repository: 'repo-a', state: 'approved', tier: 0, ...spec };
}

function dinput(units: readonly unknown[], extra: Record<string, unknown> = {}): unknown {
  return { nowIso: NOW, freeSlots: 4, units, ...extra };
}

interface UnitSpec {
  readonly id: string;
  readonly repository?: string;
  readonly state?: string;
  readonly tier?: number;
  readonly ownedPaths?: string[];
  readonly sharedFiles?: string[];
  readonly packages?: string[];
  readonly after?: string[];
  readonly exclusiveOrder?: { lanes: string[] }[];
  readonly prerequisiteWorkOrderIds?: string[];
  readonly sources?: { source: string; status: 'read' | 'not-read'; reason?: string }[];
  // Wrong-typed and extra keys are injected deliberately in hostile-input tests.
  [key: string]: unknown;
}

function unit(spec: UnitSpec): Record<string, unknown> {
  return {
    repository: 'repo-a',
    state: 'approved',
    tier: 0,
    ...spec,
  };
}

function facts(units: readonly unknown[]): unknown {
  return { units };
}

interface PlannedLaneSpec {
  readonly id: string;
  readonly repository?: string;
  readonly status?: string;
  readonly tier?: number;
  readonly ownedPaths?: string[];
  readonly sharedFiles?: string[];
  readonly packages?: string[];
  readonly after?: string[];
  readonly sources?: { source: string; status: 'read' | 'not-read'; reason?: string }[];
  [key: string]: unknown;
}

function lane(spec: PlannedLaneSpec): Record<string, unknown> {
  return {
    repository: 'repo-a',
    status: 'planned',
    tier: 1,
    ...spec,
  };
}

function factsWithPlannedLanes(units: readonly unknown[], plannedLanes: readonly unknown[]): unknown {
  return { units, plannedLanes };
}

function expectRefusal(result: unknown, reason: string, path: string | null): void {
  expect(result).toMatchObject({ ok: false, reason, path });
}

describe('buildWorkOrderingGraph', () => {
  describe('hostile and malformed input', () => {
    it('refuses null, undefined, wrong primitives, non-arrays, and a constructor key', () => {
      expectRefusal(buildWorkOrderingGraph(null, isProxy), 'invalid-input', null);
      expectRefusal(buildWorkOrderingGraph(undefined, isProxy), 'invalid-input', null);
      expectRefusal(buildWorkOrderingGraph(facts([unit({ id: 42 } as never)]), isProxy), 'invalid-input', 'units[0].id');
      expectRefusal(buildWorkOrderingGraph({ units: 'x' }, isProxy), 'invalid-input', 'units');
      expectRefusal(buildWorkOrderingGraph(facts([unit({ id: 'a', constructor: 'x' })]), isProxy), 'invalid-input', 'units[0].constructor');
    });

    it('refuses a non-object root (string, number, boolean)', () => {
      expectRefusal(buildWorkOrderingGraph('units', isProxy), 'invalid-input', null);
      expectRefusal(buildWorkOrderingGraph(7, isProxy), 'invalid-input', null);
      expectRefusal(buildWorkOrderingGraph(true, isProxy), 'invalid-input', null);
    });

    it('refuses a non-array units collection', () => {
      expectRefusal(buildWorkOrderingGraph({ units: { length: 1 } }, isProxy), 'invalid-input', 'units');
      expectRefusal(buildWorkOrderingGraph({ units: 'x' }, isProxy), 'invalid-input', 'units');
      expectRefusal(buildWorkOrderingGraph({}, isProxy), 'invalid-input', 'units');
    });

    it('refuses a non-array { length: ... } object as invalid-input, not as an array', () => {
      const lie = { length: 1e9, 0: unit({ id: 'a' }) };
      expectRefusal(buildWorkOrderingGraph({ units: lie }, isProxy), 'invalid-input', 'units');
    });

    it('refuses an oversized Array with input-too-large before walking it', () => {
      const oversized: unknown[] = new Array(70_000);
      oversized.fill(unit({ id: 'a' }));
      // Walking the array would reach this getter and refuse at units[0] instead.
      let runs = 0;
      Object.defineProperty(oversized, 0, {
        enumerable: true,
        configurable: true,
        get() { runs += 1; throw new Error('no'); },
      });
      expectRefusal(buildWorkOrderingGraph({ units: oversized }, isProxy), 'input-too-large', 'units');
      expect(runs).toBe(0);
    });

    it('refuses a units array longer than MAX_ORDERING_UNITS with input-too-large', () => {
      const many: unknown[] = [];
      for (let i = 0; i < 501; i += 1) {
        many.push(unit({ id: `u${String(i).padStart(4, '0')}` }));
      }
      expectRefusal(buildWorkOrderingGraph({ units: many }, isProxy), 'input-too-large', 'units');
    });

    it('refuses a sparse array inside a collection field as hostile-input', () => {
      const sparse: unknown[] = [unit({ id: 'a' })];
      sparse[2] = unit({ id: 'c' });
      expectRefusal(buildWorkOrderingGraph(facts(sparse), isProxy), 'hostile-input', 'units[1]');
    });

    it('refuses a wrong primitive type (number where string declared, string where number declared)', () => {
      const wrongId = [unit({ id: 42 } as never)];
      expectRefusal(buildWorkOrderingGraph(facts(wrongId), isProxy), 'invalid-input', 'units[0].id');
      const wrongTier = [unit({ id: 'a', tier: '2' } as never)];
      expectRefusal(buildWorkOrderingGraph(facts(wrongTier), isProxy), 'invalid-input', 'units[0].tier');
      const wrongState = [unit({ id: 'a', state: 3 } as never)];
      expectRefusal(buildWorkOrderingGraph(facts(wrongState), isProxy), 'invalid-input', 'units[0].state');
      const badAfter = [unit({ id: 'a', after: [7] } as never)];
      expectRefusal(buildWorkOrderingGraph(facts(badAfter), isProxy), 'invalid-input', 'units[0].after');
    });

    it('refuses invalid tier and state values', () => {
      expectRefusal(buildWorkOrderingGraph(facts([unit({ id: 'a', tier: 3 })]), isProxy), 'invalid-input', 'units[0].tier');
      expectRefusal(buildWorkOrderingGraph(facts([unit({ id: 'a', state: 'queued' })]), isProxy), 'invalid-input', 'units[0].state');
    });

    it('refuses a throwing getter as hostile-input without running it', () => {
      let runs = 0;
      const hostileUnit: Record<string, unknown> = { ...unit({ id: 'a' }) };
      Object.defineProperty(hostileUnit, 'sharedFiles', {
        enumerable: true,
        configurable: true,
        get() { runs += 1; throw new Error('no'); },
      });
      const hostile = facts([hostileUnit]);
      const result = buildWorkOrderingGraph(hostile, isProxy);
      expect(result).toMatchObject({ ok: false, reason: 'hostile-input' });
      expect(result).not.toHaveProperty('ok', true);
      expect(runs).toBe(0);
    });

    it('refuses a Proxy with zero trap invocations', () => {
      let traps = 0;
      const target = facts([unit({ id: 'a' })]) as object;
      const proxy = new Proxy(target, {
        get() { traps += 1; return undefined; },
        has() { traps += 1; return false; },
        ownKeys() { traps += 1; return []; },
        getOwnPropertyDescriptor() { traps += 1; return undefined; },
      });
      const result = buildWorkOrderingGraph(proxy, isProxy);
      expectRefusal(result, 'hostile-input', null);
      expect(traps).toBe(0);
    });

    it('refuses Proxy, throwing getter, sparse array, and throwing detector without invoking traps', () => {
      let traps = 0;
      const proxy = new Proxy(facts([unit({ id: 'a' })]) as object, {
        get() { traps += 1; return undefined; },
        ownKeys() { traps += 1; return []; },
      });
      expectRefusal(buildWorkOrderingGraph(proxy, isProxy), 'hostile-input', null);
      let getterRuns = 0;
      const getter: Record<string, unknown> = { ...unit({ id: 'a' }) };
      Object.defineProperty(getter, 'state', { enumerable: true, configurable: true, get() { getterRuns += 1; throw new Error('no'); } });
      expectRefusal(buildWorkOrderingGraph(facts([getter]), isProxy), 'hostile-input', 'units[0].state');
      const sparse: unknown[] = [unit({ id: 'a' })];
      sparse[2] = unit({ id: 'c' });
      expectRefusal(buildWorkOrderingGraph(facts(sparse), isProxy), 'hostile-input', 'units[1]');
      let detectorCalls = 0;
      const throwingDetector = (value: unknown): boolean => {
        detectorCalls += 1;
        if (value === WORK_ORDERING_SNAPSHOT_LIMITS) {
          return false;
        }
        throw new Error('detector');
      };
      expectRefusal(buildWorkOrderingGraph(facts([unit({ id: 'a' })]), throwingDetector), 'hostile-input', null);
      expect(detectorCalls).toBeGreaterThan(0);
      expect(traps).toBe(0);
      expect(getterRuns).toBe(0);
    });

    it('refuses excess edges as input-too-large before traversal can report a cycle', () => {
      const chain: unknown[] = [];
      for (let i = 0; i < 489; i += 1) {
        const after: string[] = [];
        for (let j = i + 1; j <= i + 11; j += 1) {
          after.push(`u${String(j).padStart(4, '0')}`);
        }
        chain.push(unit({ id: `u${String(i).padStart(4, '0')}`, after }));
      }
      for (let j = 489; j < 498; j += 1) {
        chain.push(unit({ id: `u${String(j).padStart(4, '0')}` }));
      }
      // A cycle whose edges come after the cap in id order.
      chain.push(unit({ id: 'u0498', after: ['u0499'] }));
      chain.push(unit({ id: 'u0499', after: ['u0498'] }));
      expectRefusal(buildWorkOrderingGraph(facts(chain), isProxy), 'input-too-large', 'edges');
    });

    it('refuses prototype-polluting keys as invalid-input', () => {
      const polluting: Record<string, unknown> = { units: [] };
      Object.defineProperty(polluting, '__proto__', { value: [], enumerable: true, configurable: true, writable: true });
      expectRefusal(buildWorkOrderingGraph(polluting, isProxy), 'invalid-input', '.__proto__');
      const unitKey = [unit({ id: 'a', constructor: 'x' })];
      expectRefusal(buildWorkOrderingGraph(facts(unitKey), isProxy), 'invalid-input', 'units[0].constructor');
      const unitProto = [unit({ id: 'a', prototype: 'x' })];
      expectRefusal(buildWorkOrderingGraph(facts(unitProto), isProxy), 'invalid-input', 'units[0].prototype');
    });

    it('refuses an unknown key and a missing unit id', () => {
      expectRefusal(
        buildWorkOrderingGraph(facts([unit({ id: 'a', extra: 1 })]), isProxy),
        'invalid-input',
        'units[0].extra',
      );
      expectRefusal(buildWorkOrderingGraph(facts([{ repository: 'r', state: 'approved', tier: 0 }]), isProxy), 'invalid-input', 'units[0].id');
    });

    it('refuses duplicate unit ids as invalid-input', () => {
      const duplicated = facts([unit({ id: 'a' }), unit({ id: 'a', repository: 'repo-b' })]);
      expectRefusal(buildWorkOrderingGraph(duplicated, isProxy), 'invalid-input', 'units.id');
    });

    it('accepts a single valid unit and names it in the graph', () => {
      const result = buildWorkOrderingGraph(facts([unit({ id: 'a' })]), isProxy);
      expect(result).toMatchObject({ ok: true });
      if (result.ok) {
        expect(result.graph.units).toHaveLength(1);
        expect(result.graph.units[0]).toMatchObject({ id: 'a', ready: true, readyKnown: true, blockers: [] });
        expect(result.graph.edges).toHaveLength(0);
        expect(result.graph.serialGroups).toHaveLength(0);
      }
    });
  });

  describe('H1 readiness', () => {
    it('marks a unit ready when its after and prerequisite targets are merged', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'base', state: 'merged' }),
        unit({ id: 'next', after: ['base'], prerequisiteWorkOrderIds: ['base'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const next = result.graph.units.find((n) => n.id === 'next');
      expect(next).toMatchObject({ ready: true, blockers: [] });
      expect(result.graph.edges).toEqual(
        expect.arrayContaining([
          { from: 'next', to: 'base', kind: 'after' },
          { from: 'next', to: 'base', kind: 'prerequisite' },
        ]),
      );
    });

    it('keeps a unit not ready with after-not-merged when its target is not merged', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'base', state: 'implementing' }),
        unit({ id: 'next', after: ['base'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const next = result.graph.units.find((n) => n.id === 'next');
      expect(next).toMatchObject({ ready: false, blockers: ['after-not-merged'] });
    });

    it('keeps a unit not ready with prerequisite-not-merged for an unmerged prerequisite', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'base', state: 'verifying' }),
        unit({ id: 'next', prerequisiteWorkOrderIds: ['base'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.units.find((n) => n.id === 'next')).toMatchObject({
        ready: false,
        blockers: ['prerequisite-not-merged'],
      });
    });

    it('keeps units with unresolved after or prerequisite references not-ready', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', after: ['ghost'], prerequisiteWorkOrderIds: ['phantom'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const a = result.graph.units.find((n) => n.id === 'a');
      expect(a).toMatchObject({ ready: false, blockers: ['after-unresolved', 'prerequisite-unresolved'] });
      // An unresolved reference adds no edge.
      expect(result.graph.edges).toHaveLength(0);
    });

    it('adds exclusive-order edges from each lane to its predecessor', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', exclusiveOrder: [{ lanes: ['a', 'b', 'c'] }] }),
        unit({ id: 'b' }),
        unit({ id: 'c' }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.edges).toEqual(
        expect.arrayContaining([
          { from: 'b', to: 'a', kind: 'exclusive-order' },
          { from: 'c', to: 'b', kind: 'exclusive-order' },
        ]),
      );
    });

    it('keeps a unit not ready with exclusive-order-not-merged when its exclusive-order predecessor is not merged', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', state: 'implementing', exclusiveOrder: [{ lanes: ['a', 'b'] }] }),
        unit({ id: 'b' }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.units.find((n) => n.id === 'b')).toMatchObject({
        ready: false,
        blockers: ['exclusive-order-not-merged'],
      });
    });

    it('keeps a unit blocked through a chained exclusive order until the first predecessor is merged', () => {
      const blocked = buildWorkOrderingGraph(facts([
        unit({ id: 'a', state: 'implementing', exclusiveOrder: [{ lanes: ['a', 'b', 'c'] }] }),
        unit({ id: 'b' }),
        unit({ id: 'c' }),
      ]), isProxy);
      if (!blocked.ok) {
        throw new Error('expected ok');
      }
      expect(blocked.graph.units.find((n) => n.id === 'c')).toMatchObject({
        ready: false,
        blockers: ['exclusive-order-not-merged'],
      });
      const ready = buildWorkOrderingGraph(facts([
        unit({ id: 'a', state: 'merged', exclusiveOrder: [{ lanes: ['a', 'b', 'c'] }] }),
        unit({ id: 'b', state: 'merged' }),
        unit({ id: 'c' }),
      ]), isProxy);
      if (!ready.ok) {
        throw new Error('expected ok');
      }
      expect(ready.graph.units.find((n) => n.id === 'c')).toMatchObject({ ready: true, blockers: [] });
    });
  });

  describe('H2 overlap serial groups', () => {
    it('groups two units in the same repository with overlapping ownedPaths', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['packages/core/src'] }),
        unit({ id: 'b', ownedPaths: ['packages/core/src/x.ts'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]).toMatchObject({ repository: 'repo-a', unitIds: ['a', 'b'] });
      expect(result.graph.units.map((n) => n.serialGroupIds)).toEqual([['serial:repo-a:0'], ['serial:repo-a:0']]);
    });

    it('groups two units in the same repository with overlapping package keys', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', packages: ['packages/core'] }),
        unit({ id: 'b', packages: ['packages/core'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('groups two units in the same repository sharing an exact shared file', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', sharedFiles: ['docs/plan.md'] }),
        unit({ id: 'b', sharedFiles: ['docs/plan.md'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('does not group units in different repositories, while the same path in one repository does group', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', repository: 'repo-a', ownedPaths: ['packages/core'] }),
        unit({ id: 'b', repository: 'repo-b', ownedPaths: ['packages/core'] }),
        unit({ id: 'c', repository: 'repo-a', ownedPaths: ['packages/core'] }),
        unit({ id: 'd', repository: 'repo-b', ownedPaths: ['packages/core'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(2);
      expect(result.graph.serialGroups.map((g) => g.unitIds)).toEqual([['a', 'c'], ['b', 'd']]);
      expect(result.graph.serialGroups.map((g) => g.repository)).toEqual(['repo-a', 'repo-b']);
    });

    it('does not group units in the same repository without overlap, while an overlapping pair does group', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['packages/alpha/src/x.ts'], packages: ['packages/alpha'] }),
        unit({ id: 'b', ownedPaths: ['packages/beta/src/y.ts'], packages: ['packages/beta'] }),
        unit({ id: 'c', ownedPaths: ['packages/beta/src/z.ts'], packages: ['packages/beta'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]).toMatchObject({ unitIds: ['b', 'c'] });
      expect(result.graph.units.find((n) => n.id === 'a')?.serialGroupIds).toEqual([]);
    });

    it('records overlap-unknown for a unit without ownedPaths while still grouping on shared files', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', sharedFiles: ['docs/plan.md'] }),
        unit({ id: 'b', sharedFiles: ['docs/plan.md'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.unknownTerms).toContain('overlap-unknown:a');
      expect(result.graph.unknownTerms).toContain('overlap-unknown:b');
      expect(result.graph.serialGroups).toHaveLength(1);
    });
  });

  describe('H3 Tier 2 shared-file serialization', () => {
    it('adds a merge-to-merge edge from the greater id to the lesser id for Tier 2 units sharing a file', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'zeta', tier: 2, sharedFiles: ['.architecture/manifest.yaml'] }),
        unit({ id: 'alpha', tier: 2, sharedFiles: ['.architecture/manifest.yaml'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.edges).toEqual([{ from: 'zeta', to: 'alpha', kind: 'tier2-shared-file' }]);
    });

    it('does not refuse a Tier 2 unit that lists the same shared file twice as a cycle', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'alpha', tier: 2, sharedFiles: ['yarn.lock', 'yarn.lock'] }),
        unit({ id: 'zeta', tier: 2, sharedFiles: ['yarn.lock'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error(`expected ok, got ${result.reason}: ${'cycle' in result ? result.cycle : ''}`);
      }
      expect(result.graph.edges).toEqual([{ from: 'zeta', to: 'alpha', kind: 'tier2-shared-file' }]);
      expect(result.graph.units.find((n) => n.id === 'alpha')).toMatchObject({ ready: true, blockers: [] });
    });

    it('blocks the successor until the predecessor is merged, not merely inactive or in flight', () => {
      const notMergedStates = ['approved', 'implementing', 'verifying', 'reviewing', 'fixing', 'ready-to-merge', 'stopped'];
      for (const state of notMergedStates) {
        const result = buildWorkOrderingGraph(facts([
          unit({ id: 'alpha', tier: 2, sharedFiles: ['yarn.lock'], state }),
          unit({ id: 'zeta', tier: 2, sharedFiles: ['yarn.lock'] }),
        ]), isProxy);
        if (!result.ok) {
          throw new Error(`expected ok for state ${state}`);
        }
        expect(result.graph.units.find((n) => n.id === 'zeta')).toMatchObject({
          ready: false,
          blockers: ['tier2-shared-file-not-merged'],
        });
      }
      const merged = buildWorkOrderingGraph(facts([
        unit({ id: 'alpha', tier: 2, sharedFiles: ['yarn.lock'], state: 'merged' }),
        unit({ id: 'zeta', tier: 2, sharedFiles: ['yarn.lock'] }),
      ]), isProxy);
      if (!merged.ok) {
        throw new Error('expected ok');
      }
      expect(merged.graph.units.find((n) => n.id === 'zeta')).toMatchObject({ ready: true, blockers: [] });
    });

    it('does not add a Tier 2 shared-file edge for Tier 0 or Tier 1 units sharing a file', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'alpha', tier: 1, sharedFiles: ['yarn.lock'] }),
        unit({ id: 'zeta', tier: 1, sharedFiles: ['yarn.lock'] }),
        unit({ id: 'beta', tier: 0, sharedFiles: ['docs/x.md'] }),
        unit({ id: 'gamma', tier: 0, sharedFiles: ['docs/x.md'] }),
        unit({ id: 'omega', tier: 2, sharedFiles: ['docs/y.md'] }),
        unit({ id: 'pi', tier: 2, sharedFiles: ['docs/y.md'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.edges).toEqual([{ from: 'pi', to: 'omega', kind: 'tier2-shared-file' }]);
      expect(result.graph.units.find((n) => n.id === 'zeta')).toMatchObject({ ready: true });
      expect(result.graph.units.find((n) => n.id === 'gamma')).toMatchObject({ ready: true });
    });
  });

  describe('cycle refusal', () => {
    it('refuses an H1 dependency cycle naming the cycle in dependency order', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', after: ['c'] }),
        unit({ id: 'b', after: ['a'] }),
        unit({ id: 'c', after: ['b'] }),
      ]), isProxy);
      expect(result).toMatchObject({
        ok: false,
        reason: 'cycle-in-records',
        path: null,
        cycle: 'a -> c -> b -> a',
      });
    });

    it('refuses a two-node H1 cycle through after and prerequisite', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', prerequisiteWorkOrderIds: ['b'] }),
        unit({ id: 'b', after: ['a'] }),
      ]), isProxy);
      expect(result).toMatchObject({
        ok: false,
        reason: 'cycle-in-records',
        cycle: 'a -> b -> a',
      });
    });

    it('refuses an H1+H3 combined cycle with the cycle path named', () => {
      // H1: beta waits on gamma; H3: gamma (greater id) merges after beta.
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'beta', tier: 2, sharedFiles: ['yarn.lock'], after: ['gamma'] }),
        unit({ id: 'gamma', tier: 2, sharedFiles: ['yarn.lock'] }),
      ]), isProxy);
      expect(result).toMatchObject({
        ok: false,
        reason: 'cycle-in-records',
        cycle: 'beta -> gamma -> beta',
      });
    });

    it('refuses a self-referencing after as a cycle', () => {
      const result = buildWorkOrderingGraph(facts([unit({ id: 'a', after: ['a'] })]), isProxy);
      expect(result).toMatchObject({ ok: false, reason: 'cycle-in-records', cycle: 'a -> a' });
    });

    it('produces no graph for the affected units when a cycle exists', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', after: ['b'] }),
        unit({ id: 'b', after: ['a'] }),
      ]), isProxy);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result).not.toHaveProperty('graph');
      }
    });
  });

  describe('unreadable sources', () => {
    it('marks affected terms unknown and names unreadable sources instead of treating them as clear', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({
          id: 'a',
          state: 'merged',
          sources: [{ source: 'forge-observation', status: 'not-read', reason: 'unavailable' }],
        }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.unknownTerms).toContain('source-not-read:forge-observation');
      const a = result.graph.units.find((n) => n.id === 'a');
      expect(a).toMatchObject({ readyKnown: false, ready: false });
    });

    it('marks dependents and same-repository overlap unknown when a source is not read', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({
          id: 'base',
          state: 'merged',
          sources: [{ source: 'forge-observation', status: 'not-read', reason: 'unavailable' }],
        }),
        unit({ id: 'next', after: ['base'] }),
        unit({ id: 'other', repository: 'repo-b' }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const byName = (name: string) => result.graph.units.find((n) => n.id === name);
      expect(byName('next')).toMatchObject({ ready: false, readyKnown: false });
      expect(byName('other')).toMatchObject({ ready: true, readyKnown: true });
      expect(result.graph.unknownTerms).toContain('overlap-unknown:next');
      expect(result.graph.unknownTerms).toContain('overlap-unknown:base');
      expect(result.graph.unknownTerms).not.toContain('overlap-unknown:other');
    });

    it('keeps readiness known and ready when every source reads', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({
          id: 'a',
          sources: [{ source: 'forge-observation', status: 'read' }],
        }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.unknownTerms).toHaveLength(0);
      expect(result.graph.units[0]).toMatchObject({ ready: true, readyKnown: true });
    });
  });

  describe('planned lanes', () => {
    it('covers planned lanes as graph nodes with their plan status and tier', () => {
      const result = buildWorkOrderingGraph(factsWithPlannedLanes(
        [unit({ id: 'a', state: 'merged' })],
        [lane({ id: 'lane-1', tier: 2 })],
      ), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const planned = result.graph.units.find((n) => n.id === 'lane-1');
      expect(planned).toMatchObject({ id: 'lane-1', repository: 'repo-a', state: 'planned', tier: 2 });
      expect(result.graph.units).toHaveLength(2);
    });

    it('keeps a work order waiting on a planned lane not-ready with after-not-merged', () => {
      const result = buildWorkOrderingGraph(factsWithPlannedLanes(
        [unit({ id: 'a', after: ['lane-1'] })],
        [lane({ id: 'lane-1' })],
      ), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      const a = result.graph.units.find((n) => n.id === 'a');
      expect(a).toMatchObject({ ready: false, blockers: ['after-not-merged'] });
      expect(result.graph.edges).toEqual([{ from: 'a', to: 'lane-1', kind: 'after' }]);
    });

    it('groups a planned lane with a work order sharing a package key into one serial group', () => {
      const result = buildWorkOrderingGraph(factsWithPlannedLanes(
        [unit({ id: 'a', packages: ['packages/core'] })],
        [lane({ id: 'lane-1', packages: ['packages/core/src'] })],
      ), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]).toMatchObject({ repository: 'repo-a', unitIds: ['a', 'lane-1'] });
    });

    it('records overlap-unknown for a planned lane without owned paths while still grouping on shared files', () => {
      const result = buildWorkOrderingGraph(factsWithPlannedLanes(
        [unit({ id: 'a', sharedFiles: ['docs/plan.md'] })],
        [lane({ id: 'lane-1', sharedFiles: ['docs/plan.md'] })],
      ), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.unknownTerms).toContain('overlap-unknown:lane-1');
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('refuses a cycle through planned-lane after references with the cycle named', () => {
      const result = buildWorkOrderingGraph(factsWithPlannedLanes(
        [unit({ id: 'a', after: ['lane-1'] })],
        [lane({ id: 'lane-1', after: ['a'] })],
      ), isProxy);
      expect(result).toMatchObject({
        ok: false,
        reason: 'cycle-in-records',
        cycle: 'a -> lane-1 -> a',
      });
    });

    it('refuses an unknown planned-lane status and an invalid planned-lane tier', () => {
      expectRefusal(
        buildWorkOrderingGraph(factsWithPlannedLanes([], [lane({ id: 'l1', status: 'queued' })]), isProxy),
        'invalid-input',
        'plannedLanes[0].status',
      );
      expectRefusal(
        buildWorkOrderingGraph(factsWithPlannedLanes([], [lane({ id: 'l1', tier: 3 })]), isProxy),
        'invalid-input',
        'plannedLanes[0].tier',
      );
    });

    it('refuses a planned-lane id colliding with a work-order id', () => {
      expectRefusal(
        buildWorkOrderingGraph(factsWithPlannedLanes([unit({ id: 'a' })], [lane({ id: 'a' })]), isProxy),
        'invalid-input',
        'plannedLanes.id',
      );
    });

    it('refuses an extra key and a missing id on a planned lane', () => {
      expectRefusal(
        buildWorkOrderingGraph(factsWithPlannedLanes([], [lane({ id: 'l1', extra: 1 })]), isProxy),
        'invalid-input',
        'plannedLanes[0].extra',
      );
      expectRefusal(
        buildWorkOrderingGraph(factsWithPlannedLanes([], [{ repository: 'r', status: 'planned', tier: 1 }]), isProxy),
        'invalid-input',
        'plannedLanes[0].id',
      );
    });
  });

  describe('H2 overlap index (no pairwise scan)', () => {
    it('groups the maximum unit count on one owned root with no id-list includes scan in the source', () => {
      const source = readFileSync(new URL('../work-ordering.ts', import.meta.url), 'utf8');
      expect(source).not.toMatch(/(ids|nonSharedIds)\.includes\(/);

      const ids = Array.from({ length: MAX_ORDERING_UNITS }, (_, i) => `u${String(i).padStart(4, '0')}`);
      const result = buildWorkOrderingGraph(
        facts(ids.map((id) => unit({ id, ownedPaths: ['packages/core'] }))),
        isProxy,
      );
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]?.unitIds).toEqual(ids);
    });

    it('groups units through a bare packages tree key over its child keys', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', packages: ['packages'] }),
        unit({ id: 'b', packages: ['packages/core'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('fails closed: a unit with an empty ownedPaths list overlaps every owned-path unit of its repository', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: [] }),
        unit({ id: 'b', ownedPaths: ['packages/other/src'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('fails closed: a unit with a dot segment in an owned path overlaps every owned-path unit of its repository', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['packages/../core'] }),
        unit({ id: 'b', ownedPaths: ['packages/other/src'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('does not group two units whose only shared root is a shared append file used only as shared', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['yarn.lock'] }),
        unit({ id: 'b', ownedPaths: ['yarn.lock'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(0);
    });

    it('groups shared-only units at a root with a deeper unit whose root is a strict descendant', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['yarn.lock'] }),
        unit({ id: 'b', ownedPaths: ['yarn.lock'] }),
        unit({ id: 'v', ownedPaths: ['yarn.lock/sub/x.ts'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]?.unitIds).toEqual(['a', 'b', 'v']);
    });

    it('groups units when one side uses the shared root from a non-shared path', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['yarn.lock'] }),
        unit({ id: 'b', ownedPaths: ['yarn.lock*'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
    });

    it('groups a chain of three units sharing one file into a single serial group', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', sharedFiles: ['docs/plan.md'] }),
        unit({ id: 'b', sharedFiles: ['docs/plan.md'] }),
        unit({ id: 'c', sharedFiles: ['docs/plan.md'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.serialGroups).toHaveLength(1);
      expect(result.graph.serialGroups[0]).toMatchObject({ unitIds: ['a', 'b', 'c'] });
      expect(result.graph.units.map((n) => n.serialGroupIds)).toEqual([
        ['serial:repo-a:0'],
        ['serial:repo-a:0'],
        ['serial:repo-a:0'],
      ]);
    });

    it('serializes a chain of three Tier 2 units sharing one file without creating a cycle', () => {
      const result = buildWorkOrderingGraph(facts([
        unit({ id: 'a', tier: 2, sharedFiles: ['yarn.lock'] }),
        unit({ id: 'm', tier: 2, sharedFiles: ['yarn.lock'] }),
        unit({ id: 'z', tier: 2, sharedFiles: ['yarn.lock'] }),
      ]), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.graph.edges).toEqual([
        { from: 'm', to: 'a', kind: 'tier2-shared-file' },
        { from: 'z', to: 'm', kind: 'tier2-shared-file' },
      ]);
      expect(result.graph.units.find((n) => n.id === 'z')).toMatchObject({
        ready: false,
        blockers: ['tier2-shared-file-not-merged'],
      });
    });

    it('groups many units sharing one file once and forms no group when every file differs', () => {
      const shared: unknown[] = [];
      const separate: unknown[] = [];
      for (let i = 0; i < 60; i += 1) {
        const id = `u${String(i).padStart(2, '0')}`;
        shared.push(unit({ id, sharedFiles: ['docs/plan.md'] }));
        separate.push(unit({ id, sharedFiles: [`docs/plan-${id}.md`] }));
      }
      const grouped = buildWorkOrderingGraph(facts(shared), isProxy);
      const ungrouped = buildWorkOrderingGraph(facts(separate), isProxy);
      if (!grouped.ok || !ungrouped.ok) {
        throw new Error('expected ok');
      }
      expect(grouped.graph.serialGroups).toHaveLength(1);
      expect(grouped.graph.serialGroups[0]?.unitIds).toHaveLength(60);
      expect(ungrouped.graph.serialGroups).toHaveLength(0);
    });
  });

  describe('implementation sensitivity (no constant or identity implementation passes)', () => {
    it('distinguishes merged from unmerged targets rather than always-ready or never-ready', () => {
      const ready = buildWorkOrderingGraph(facts([
        unit({ id: 'base', state: 'merged' }),
        unit({ id: 'next', after: ['base'] }),
      ]), isProxy);
      const blocked = buildWorkOrderingGraph(facts([
        unit({ id: 'base', state: 'implementing' }),
        unit({ id: 'next', after: ['base'] }),
      ]), isProxy);
      if (!ready.ok || !blocked.ok) {
        throw new Error('expected ok');
      }
      const readyNext = ready.graph.units.find((n) => n.id === 'next');
      const blockedNext = blocked.graph.units.find((n) => n.id === 'next');
      expect(readyNext?.ready).toBe(true);
      expect(blockedNext?.ready).toBe(false);
      expect(readyNext).not.toEqual(blockedNext);
    });

    it('builds different serial groups for different overlaps rather than a constant group', () => {
      const grouped = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['packages/core'] }),
        unit({ id: 'b', ownedPaths: ['packages/core'] }),
      ]), isProxy);
      const separated = buildWorkOrderingGraph(facts([
        unit({ id: 'a', ownedPaths: ['packages/core'] }),
        unit({ id: 'b', ownedPaths: ['packages/other'] }),
      ]), isProxy);
      if (!grouped.ok || !separated.ok) {
        throw new Error('expected ok');
      }
      expect(grouped.graph.serialGroups).toHaveLength(1);
      expect(separated.graph.serialGroups).toHaveLength(0);
    });
  });
});

const TIER_RATES = {
  '0': { medianMinutes: 2, fixRoundRate: 0, parkRate: 0, medianParkDelayMinutes: 0 },
  '1': { medianMinutes: 10, fixRoundRate: 0, parkRate: 0.5, medianParkDelayMinutes: 20 },
  '2': { medianMinutes: 1, fixRoundRate: 0, parkRate: 0, medianParkDelayMinutes: 0 },
};

function numbersOf(row: { numbers: readonly { code: string; value: number }[] }, code: string): number | undefined {
  return row.numbers.find((entry) => entry.code === code)?.value;
}

function unitIdsInOrder(result: Extract<ReturnType<typeof deriveWorkOrdering>, { ok: true }>): string[] {
  return result.ordering.flatRows.map((row) => row.unitId);
}

describe('deriveWorkOrdering', () => {
  describe('hostile and malformed input', () => {
    it('refuses null, undefined, wrong primitives, sparse array holes, throwing getters, Proxy, lying length, prototype-polluting keys, and oversized input without running traps', () => {
      // null, undefined and wrong primitives
      expectRefusal(deriveWorkOrdering(null, isProxy), 'invalid-input', null);
      expectRefusal(deriveWorkOrdering(undefined, isProxy), 'invalid-input', null);
      expectRefusal(deriveWorkOrdering('units', isProxy), 'invalid-input', null);
      expectRefusal(deriveWorkOrdering(7, isProxy), 'invalid-input', null);
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 42 })]), isProxy), 'invalid-input', 'units[0].id');
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a', featureSetPriority: 'x' })]), isProxy), 'invalid-input', 'units[0].featureSetPriority');
      expectRefusal(deriveWorkOrdering({ nowIso: 7, freeSlots: 1, units: [] }, isProxy), 'invalid-input', 'nowIso');
      expectRefusal(deriveWorkOrdering({ nowIso: NOW, freeSlots: '1', units: [] }, isProxy), 'invalid-input', 'freeSlots');
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a' })], { tierRates: 'x' }), isProxy), 'invalid-input', 'tierRates');
      // sparse array hole
      const sparse: unknown[] = [dunit({ id: 'a' })];
      sparse[2] = dunit({ id: 'c' });
      expectRefusal(deriveWorkOrdering(dinput(sparse), isProxy), 'hostile-input', 'units[1]');
      // throwing getter, never run
      let getterRuns = 0;
      const getter: Record<string, unknown> = { ...dunit({ id: 'a' }) };
      Object.defineProperty(getter, 'state', {
        enumerable: true,
        configurable: true,
        get() { getterRuns += 1; throw new Error('no'); },
      });
      expectRefusal(deriveWorkOrdering(dinput([getter]), isProxy), 'hostile-input', 'units[0].state');
      expect(getterRuns).toBe(0);
      // Proxy, zero traps
      let traps = 0;
      const proxy = new Proxy(dinput([dunit({ id: 'a' })]) as object, {
        get() { traps += 1; return undefined; },
        ownKeys() { traps += 1; return []; },
        getOwnPropertyDescriptor() { traps += 1; return undefined; },
      });
      expectRefusal(deriveWorkOrdering(proxy, isProxy), 'hostile-input', null);
      expect(traps).toBe(0);
      // lying length
      expectRefusal(
        deriveWorkOrdering({ nowIso: NOW, freeSlots: 1, units: { length: 1e9, 0: dunit({ id: 'a' }) } }, isProxy),
        'invalid-input',
        'units',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a', relieves: { length: 1e9, 0: 'b' } })]), isProxy),
        'invalid-input',
        'units[0].relieves',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { heldUnits: { length: 1e9, 0: { workOrderId: 'a' } } }), isProxy),
        'invalid-input',
        'heldUnits',
      );
      // prototype-polluting keys, value never echoed
      const polluting: Record<string, unknown> = { nowIso: NOW, freeSlots: 1, units: [] };
      Object.defineProperty(polluting, '__proto__', { value: [], enumerable: true, configurable: true, writable: true });
      expectRefusal(deriveWorkOrdering(polluting, isProxy), 'invalid-input', '.__proto__');
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a', constructor: 'x' })]), isProxy), 'invalid-input', 'units[0].constructor');
      // oversized input, refused before walking
      const many: unknown[] = [];
      for (let i = 0; i <= MAX_ORDERING_UNITS; i += 1) {
        many.push(dunit({ id: `u${String(i).padStart(4, '0')}` }));
      }
      expectRefusal(deriveWorkOrdering(dinput(many), isProxy), 'input-too-large', 'units');
      const held: unknown[] = [];
      for (let i = 0; i <= MAX_ORDERING_HELD_UNITS; i += 1) {
        held.push({ workOrderId: 'a', blockerKind: 'open-pr', blockerId: 'b' });
      }
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a' })], { heldUnits: held }), isProxy), 'input-too-large', 'heldUnits');
      const parked: unknown[] = [];
      for (let i = 0; i <= MAX_ORDERING_PARKED_RUNS; i += 1) {
        parked.push({ workOrderId: 'a', parkClass: 'other' });
      }
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a' })], { parkedRuns: parked }), isProxy), 'input-too-large', 'parkedRuns');
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a', relieves: Array.from({ length: MAX_ORDERING_RELIEVES + 1 }, () => 'b') })]), isProxy),
        'input-too-large',
        'units[0].relieves',
      );
      // throwing detector
      const throwingDetector = (value: unknown): boolean => {
        if (value === WORK_ORDERING_SNAPSHOT_LIMITS) {
          return false;
        }
        throw new Error('detector');
      };
      expectRefusal(deriveWorkOrdering(dinput([dunit({ id: 'a' })]), throwingDetector), 'hostile-input', null);
    });

    it('refuses an invalid nowIso and an out-of-bounds, fractional, or negative-zero policy value', () => {
      expectRefusal(deriveWorkOrdering({ nowIso: '2026-12-05T10:00:00', freeSlots: 1, units: [] }, isProxy), 'invalid-input', 'nowIso');
      expectRefusal(deriveWorkOrdering({ nowIso: '2026-13-05T10:00:00Z', freeSlots: 1, units: [] }, isProxy), 'invalid-input', 'nowIso');
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { policy: { weights: { relief: 101, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }, bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }, throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 } } }), isProxy),
        'invalid-input',
        'policy.weights.relief',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { policy: { weights: { relief: 1.5, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }, bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }, throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 } } }), isProxy),
        'invalid-input',
        'policy.weights.relief',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { policy: { weights: { relief: -0, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }, bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }, throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 } } }), isProxy),
        'invalid-input',
        'policy.weights.relief',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { policy: { weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }, bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 }, throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 0 } } }), isProxy),
        'invalid-input',
        'policy.throttle.maxStartsWhenThrottled',
      );
    });

    it('refuses an invalid parkClass, a traversing gateFailingFile, and an invalid blockerKind', () => {
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { parkedRuns: [{ workOrderId: 'a', parkClass: 'nope' }] }), isProxy),
        'invalid-input',
        'parkedRuns[0].parkClass',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { parkedRuns: [{ workOrderId: 'a', parkClass: 'gate-outside-owned', gateFailingFile: '../escape.ts' }] }), isProxy),
        'invalid-input',
        'parkedRuns[0].gateFailingFile',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { parkedRuns: [{ workOrderId: 'a', parkClass: 'gate-outside-owned', gateFailingFile: '/absolute.ts' }] }), isProxy),
        'invalid-input',
        'parkedRuns[0].gateFailingFile',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { parkedRuns: [{ workOrderId: 'a', parkClass: 'gate-outside-owned', gateFailingFile: '..\\escape.ts' }] }), isProxy),
        'invalid-input',
        'parkedRuns[0].gateFailingFile',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], { heldUnits: [{ workOrderId: 'a', blockerKind: 'ghost', blockerId: 'b' }] }), isProxy),
        'invalid-input',
        'heldUnits[0].blockerKind',
      );
    });

    it('refuses an H1 dependency cycle with the cycle named and no waves emitted', () => {
      const result = deriveWorkOrdering(dinput([
        dunit({ id: 'a', after: ['b'] }),
        dunit({ id: 'b', after: ['a'] }),
      ]), isProxy);
      expect(result).toMatchObject({ ok: false, reason: 'cycle-in-records', path: null, cycle: 'a -> b -> a' });
      expect(result).not.toHaveProperty('ordering');
    });

    it('returns ok with no waves and every ready candidate unscheduled with no-free-slots when freeSlots is 0', () => {
      const result = deriveWorkOrdering(dinput([dunit({ id: 'a' })], { freeSlots: 0 }), isProxy);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      expect(result.ordering.waves).toEqual([]);
      expect(result.ordering.flatRows).toEqual([]);
      expect(result.ordering.unscheduled).toHaveLength(1);
      expect(result.ordering.unscheduled[0]).toMatchObject({ unitId: 'a', reasonCodes: ['no-free-slots'] });
    });

    it('refuses an oversized unit total and an oversized relieves list before validating their entries', () => {
      const badUnits: unknown[] = Array.from({ length: 300 }, () => dunit({ id: 42 }));
      const badLanes: unknown[] = Array.from({ length: 201 }, () => ({}));
      expectRefusal(
        deriveWorkOrdering({ nowIso: NOW, freeSlots: 1, units: badUnits, plannedLanes: badLanes }, isProxy),
        'input-too-large',
        'units',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a', relieves: Array.from({ length: MAX_ORDERING_RELIEVES + 1 }, () => 42) })]), isProxy),
        'input-too-large',
        'units[0].relieves',
      );
    });

    it('refuses a policy block that omits a required field as invalid-input', () => {
      const bands = { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 };
      const throttle = { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 };
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], {
          policy: { weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1 }, bands, throttle },
        }), isProxy),
        'invalid-input',
        'policy.weights.age',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a' })], {
          policy: { weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }, bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15 }, throttle },
        }), isProxy),
        'invalid-input',
        'policy.bands.maxWavesPassedOver',
      );
    });

    it('refuses a tier rate or expected minutes whose cost would leave the finite minutes ceiling', () => {
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a', tier: 0 })], {
          tierRates: { '0': { medianMinutes: Number.MAX_VALUE, fixRoundRate: 1, parkRate: 0, medianParkDelayMinutes: 0 } },
        }), isProxy),
        'invalid-input',
        'tierRates.0',
      );
      expectRefusal(
        deriveWorkOrdering(dinput([dunit({ id: 'a', expectedMinutes: 2_000_000_000 })]), isProxy),
        'invalid-input',
        'units[0].expectedMinutes',
      );
    });
  });

  it('derives relief from held records and gate-outside-owned failing files, preferring derived over declared reliefs', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'B', ownedPaths: ['packages/core/src'], relieves: ['H', 'x', 'minor-only-fail'] }),
      dunit({ id: 'H' }),
      dunit({ id: 'H2' }),
      dunit({ id: 'H3' }),
    ], {
      freeSlots: 4,
      tierRates: TIER_RATES,
      heldUnits: [{ workOrderId: 'H', blockerKind: 'active-work-order', blockerId: 'B' }],
      parkedRuns: [
        { workOrderId: 'H2', parkClass: 'gate-outside-owned', gateFailingFile: 'packages/core/src/fix.ts' },
        { workOrderId: 'H3', parkClass: 'minor-only-fail' },
      ],
    }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const row = result.ordering.flatRows.find((entry) => entry.unitId === 'B');
    if (!row) {
      throw new Error('expected B placed');
    }
    // H and H2 are derived, H3 is declared by park class, x is declared by id;
    // the declared duplicate of H adds nothing.
    expect(numbersOf(row, 'reliefCount')).toBe(4);
    expect(row.reasonCodes).toEqual(
      expect.arrayContaining([
        'relieves-held-unit',
        'relieves-gate-outside-owned',
        'relieves-declared-park',
        'relieves-declared-unit',
      ]),
    );
    expect(result.ordering.flatRows[0]?.unitId).toBe('B');
  });

  it('gives critical-path unit priority over an overlapping relief unit and records the overlap reason', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a', tier: 1, sharedFiles: ['docs/x.md'] }),
      dunit({ id: 'c', tier: 1, featureSetPriority: 10, after: ['a'] }),
      dunit({ id: 'b', tier: 1, sharedFiles: ['docs/x.md'], relieves: ['z'] }),
      dunit({ id: 'd', tier: 1, sharedFiles: ['docs/other.md'] }),
    ], { freeSlots: 2, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(unitIdsInOrder(result)).toEqual(['a', 'd', 'c', 'b']);
    expect(result.ordering.waves[0]?.rows[0]).toMatchObject({ unitId: 'a', placementKind: 'critical-chain' });
    expect(result.ordering.skippedInWaves[0]).toMatchObject({
      unitId: 'b',
      wave: 1,
      reasonCode: 'overlap-with-critical-path',
      blockedByUnitId: 'a',
    });
    const b = result.ordering.flatRows.find((row) => row.unitId === 'b');
    expect(b?.reasonCodes).toContain('deferred-for-critical-path-overlap');
    expect(numbersOf(b as { numbers: readonly { code: string; value: number }[] }, 'reliefCount')).toBe(1);
  });

  it('computes criticalPath within the highest-priority open feature set and ranks lower-priority chains last', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'p', tier: 1, featureSetPriority: 10 }),
      dunit({ id: 'c1', tier: 1, featureSetPriority: 10, after: ['p'] }),
      dunit({ id: 'q', tier: 1, featureSetPriority: 2 }),
      dunit({ id: 'r', tier: 1 }),
    ], { freeSlots: 3, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(unitIdsInOrder(result)).toEqual(['p', 'q', 'r', 'c1']);
    expect(result.ordering.waves[0]?.rows[0]).toMatchObject({ unitId: 'p', placementKind: 'critical-chain' });
    const q = result.ordering.flatRows.find((row) => row.unitId === 'q');
    const r = result.ordering.flatRows.find((row) => row.unitId === 'r');
    // Units below the highest open priority have criticalPath 0.
    expect(numbersOf(q as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(0);
    expect(numbersOf(r as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(0);
    expect(numbersOf(result.ordering.waves[0]?.rows[0] as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(40);
  });

  it('ranks higher unblocks count ahead of lower unblocks and breaks ties by ascending expectedMinutes cost', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'x1', tier: 1 }),
      dunit({ id: 'x2', tier: 1 }),
      dunit({ id: 'x3', tier: 1 }),
      dunit({ id: 'x4', tier: 0 }),
      dunit({ id: 'm1', tier: 1, after: ['x1'] }),
      dunit({ id: 'm2', tier: 1, after: ['x1'] }),
      dunit({ id: 'n1', tier: 1, after: ['x2'] }),
    ], { freeSlots: 7, tierRates: { ...TIER_RATES, '1': { status: 'not-read', reason: 'unavailable' } } }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const order = unitIdsInOrder(result);
    expect(order.indexOf('x1')).toBeLessThan(order.indexOf('x2'));
    // x1 and x2 start on the critical chain; x4's known cost sorts before x3's unknown cost.
    expect(order).toEqual(['x1', 'x2', 'x4', 'x3', 'm1', 'm2', 'n1']);
    expect(result.ordering.unknownTerms).toContain('cost-unknown:x3');
    expect(result.ordering.unknownTerms).toContain('tier-rates-unknown:1');
    const x3 = result.ordering.flatRows.find((row) => row.unitId === 'x3');
    expect(x3?.numbers.find((entry) => entry.code === 'expectedMinutes')).toBeUndefined();
  });

  it('promotes a ready unit passed over for maxWavesPassedOver waves', () => {
    const units: unknown[] = [
      dunit({ id: 'b1', tier: 1, relieves: ['y9'] }),
      dunit({ id: 't', tier: 1 }),
      dunit({ id: 'r', tier: 1, relieves: ['x9'] }),
      dunit({ id: 'r2', tier: 1, relieves: ['v9'] }),
      dunit({ id: 'r3', tier: 1, relieves: ['u9'] }),
    ];
    const result = deriveWorkOrdering(dinput(units, {
      freeSlots: 1,
      tierRates: TIER_RATES,
      heldUnits: [{ workOrderId: 'r3', blockerKind: 'active-work-order', blockerId: 'b1' }],
    }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const order = unitIdsInOrder(result);
    // Relief units fill the first three waves; t waits until it is promoted
    // over the wave-4 relief candidate r3.
    expect(order).toEqual(['b1', 'r', 'r2', 't', 'r3']);
    const t = result.ordering.flatRows.find((row) => row.unitId === 't');
    expect(t).toMatchObject({ wave: 4, placementKind: 'starvation-promoted', reasonCodes: ['starvation-promoted'] });
  });

  it('serializes overlapping H2 and Tier 2 H3 units across consecutive waves one per wave', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a1', tier: 1, sharedFiles: ['docs/plan.md'] }),
      dunit({ id: 'a2', tier: 1, sharedFiles: ['docs/plan.md'] }),
      dunit({ id: 't1', tier: 2, sharedFiles: ['yarn.lock'] }),
      dunit({ id: 't2', tier: 2, sharedFiles: ['yarn.lock'] }),
    ], { freeSlots: 10, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.waves).toHaveLength(2);
    expect(result.ordering.waves[0]?.rows.map((row) => row.unitId)).toEqual(['a1', 't1']);
    expect(result.ordering.waves[1]?.rows.map((row) => row.unitId)).toEqual(['t2', 'a2']);
    expect(result.ordering.skippedInWaves[0]).toMatchObject({
      unitId: 'a2',
      wave: 1,
      reasonCode: 'overlap-with-critical-path',
      blockedByUnitId: 'a1',
    });
    expect(result.ordering.waves[1]?.rows[1]?.reasonCodes).toContain('deferred-for-critical-path-overlap');
  });

  it('keeps unknown tier rates and unreadable sources as unknown without reading them as zero', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'u', tier: 1, sources: [{ source: 'forge-observation', status: 'not-read', reason: 'unavailable' }] }),
      dunit({ id: 'v', tier: 0, expectedMinutes: 5 }),
      dunit({ id: 'w', tier: 0 }),
    ], { freeSlots: 2 }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.unknownTerms).toContain('source-not-read:forge-observation');
    expect(result.ordering.unknownTerms).toContain('tier-rates-unknown:0');
    expect(result.ordering.unknownTerms).toContain('cost-unknown:w');
    expect(result.ordering.unknownTerms).toContain('cost-unknown:u');
    const order = unitIdsInOrder(result);
    expect(order).toEqual(['v', 'w']);
    expect(result.ordering.unscheduled.map((entry) => entry.unitId)).toEqual(['u']);
    const w = result.ordering.flatRows.find((row) => row.unitId === 'w');
    expect(w?.numbers.find((entry) => entry.code === 'expectedMinutes')).toBeUndefined();
  });

  it('reproduces the 2026-12-05 worked example fixture across waves', () => {
    // Fixture: worked example of 2026-12-05 (work-board plan, ordering section).
    // base is merged; core (tier 1) relieves the hold on h1 both by derived
    // proof (it is the active work-order blocker) and by declared park class;
    // ui (tier 0) waits on core. Two free slots spread the start across waves.
    const fixture = dinput([
      dunit({ id: 'base', state: 'merged' }),
      dunit({
        id: 'core',
        tier: 1,
        after: ['base'],
        relieves: ['minor-only-fail'],
        registeredAtIso: '2026-12-04T10:00:00Z',
      }),
      dunit({ id: 'ui', tier: 0, after: ['core'] }),
      dunit({ id: 'h1', tier: 1 }),
    ], {
      freeSlots: 2,
      tierRates: TIER_RATES,
      heldUnits: [{ workOrderId: 'h1', blockerKind: 'active-work-order', blockerId: 'core' }],
      parkedRuns: [{ workOrderId: 'h1', parkClass: 'minor-only-fail' }],
    });
    const result = deriveWorkOrdering(fixture, isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.computedAtIso).toBe(NOW);
    expect(result.ordering.waves).toHaveLength(2);
    const core = result.ordering.waves[0]?.rows[0];
    expect(core).toMatchObject({ unitId: 'core', wave: 1, position: 1, kind: 'work-order', placementKind: 'critical-chain' });
    expect(numbersOf(core as { numbers: readonly { code: string; value: number }[] }, 'reliefCount')).toBe(1);
    expect(numbersOf(core as { numbers: readonly { code: string; value: number }[] }, 'expectedMinutes')).toBe(20);
    expect(numbersOf(core as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(22);
    expect(numbersOf(core as { numbers: readonly { code: string; value: number }[] }, 'ageMinutes')).toBe(1440);
    expect(core?.reasonCodes).toContain('relieves-held-unit');
    expect(result.ordering.waves[1]?.rows.map((row) => row.unitId)).toEqual(['ui', 'h1']);
    expect(result.ordering.waves[1]?.rows[0]).toMatchObject({ unitId: 'ui', placementKind: 'critical-chain' });
    expect(result.ordering.unscheduled).toEqual([]);
  });

  it('breaks an equal-age tie by the earlier registration time, then by id', () => {
    // Both are under a minute old, so both have age 0; the earlier registration
    // must win although its id sorts last.
    const result = deriveWorkOrdering(
      dinput(
        [
          dunit({ id: 'a-late', registeredAtIso: '2026-12-05T09:59:59Z' }),
          dunit({ id: 'z-early', registeredAtIso: '2026-12-05T09:59:01Z' }),
          dunit({ id: 'm-unknown' }),
        ],
        { freeSlots: 1, tierRates: TIER_RATES },
      ),
      isProxy,
    );
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(unitIdsInOrder(result)).toEqual(['z-early', 'a-late', 'm-unknown']);
  });

  it('handles MAX_ORDERING_UNITS within bounded work without quadratic pair scans', () => {
    const ids = Array.from({ length: MAX_ORDERING_UNITS }, (_, i) => `u${String(i).padStart(4, '0')}`);
    const result = deriveWorkOrdering(dinput(ids.map((id) => dunit({ id, tier: 0 })), {
      freeSlots: MAX_ORDERING_UNITS,
      tierRates: TIER_RATES,
    }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.waves).toHaveLength(1);
    expect(result.ordering.waves[0]?.rows).toHaveLength(MAX_ORDERING_UNITS);
    expect(unitIdsInOrder(result)).toEqual(ids);

    // The work is counted, not timed: sort comparisons and package-key
    // derivations must stay near-linear in the unit count (a pair scan over
    // 500 units would make 124,750 comparisons or more).
    const owned = ids.map((id, index) => dunit({
      id,
      tier: 0,
      ownedPaths: [`packages/p${index}/src`],
      packages: [`packages/p${index}`],
    }));
    const originalSort = Array.prototype.sort;
    let comparisons = 0;
    packageKeyCalls.count = 0;
    type Compare = (a: unknown, b: unknown) => number;
    const countedSort = function (this: unknown[], compare?: Compare): unknown[] {
      if (compare === undefined) {
        return originalSort.call(this);
      }
      const counting: Compare = (a, b) => {
        comparisons += 1;
        return compare(a, b);
      };
      return originalSort.call(this, counting);
    };
    Array.prototype.sort = countedSort;
    let counted: ReturnType<typeof deriveWorkOrdering>;
    try {
      counted = deriveWorkOrdering(dinput(owned, { freeSlots: MAX_ORDERING_UNITS, tierRates: TIER_RATES }), isProxy);
    } finally {
      Array.prototype.sort = originalSort;
    }
    expect(counted.ok).toBe(true);
    expect(packageKeyCalls.count).toBeGreaterThan(0);
    expect(packageKeyCalls.count).toBeLessThanOrEqual(4 * MAX_ORDERING_UNITS);
    expect(comparisons).toBeLessThanOrEqual(8 * MAX_ORDERING_UNITS);
  });

  it('schedules a MAX_ORDERING_UNITS dependency chain one unit per wave with exact unblocks counts', () => {
    const ids = Array.from({ length: MAX_ORDERING_UNITS }, (_, i) => `c${String(i).padStart(4, '0')}`);
    const chain = ids.map((id, i) => dunit(i === 0 ? { id, tier: 0 } : { id, tier: 0, after: [ids[i - 1]] }));
    const result = deriveWorkOrdering(dinput(chain, { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.waves).toHaveLength(MAX_ORDERING_UNITS);
    expect(unitIdsInOrder(result)).toEqual(ids);
    const head = result.ordering.waves[0]?.rows[0];
    expect(head?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(MAX_ORDERING_UNITS - 1);
    const second = result.ordering.waves[1]?.rows[0];
    expect(second?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(MAX_ORDERING_UNITS - 2);
  });

  it('runs a MAX_ORDERING_UNITS serial group with linear peer bookkeeping and no per-peer arrays', () => {
    const ids = Array.from({ length: MAX_ORDERING_UNITS }, (_, i) => `g${String(i).padStart(4, '0')}`);
    // One shared file puts every unit in one H2 serial group; the chain keeps
    // exactly one unit ready per wave, so the wave output stays linear too.
    const group = ids.map((id, i) => dunit({
      id,
      tier: 0,
      sharedFiles: ['docs/shared.md'],
      ...(i === 0 ? {} : { after: [ids[i - 1]] }),
    }));
    const result = deriveWorkOrdering(dinput(group, { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    // One unit per wave, in dependency order: the group serializes them.
    expect(result.ordering.waves).toHaveLength(MAX_ORDERING_UNITS);
    expect(unitIdsInOrder(result)).toEqual(ids);
    expect(result.ordering.skippedInWaves).toEqual([]);
    // The first unit unblocks every other member of its group (499 peers) and
    // the last one unblocks nobody: the peer count falls as peers retire.
    const head = result.ordering.waves[0]?.rows[0];
    expect(numbersOf(head as { numbers: readonly { code: string; value: number }[] }, 'unblocksCount')).toBe(MAX_ORDERING_UNITS - 1);
    const tail = result.ordering.waves[MAX_ORDERING_UNITS - 1]?.rows[0];
    expect(numbersOf(tail as { numbers: readonly { code: string; value: number }[] }, 'unblocksCount')).toBe(0);
    // The serial index stores each group's open members once and each unit's
    // group id once: linear entries, and one inspection per open unit, never
    // a per-peer array of the group's other members.
    const index = buildWorkOrderingSerialPeerIndex(result.ordering.graph.serialGroups, ids);
    expect(index.openMembersByGroup.size).toBe(1);
    const members = [...index.openMembersByGroup.values()][0] ?? [];
    expect(members).toHaveLength(MAX_ORDERING_UNITS);
    expect(index.groupOfUnit.size).toBe(MAX_ORDERING_UNITS);
    expect(index.peerComparisons).toBe(MAX_ORDERING_UNITS);
    // The per-unit entry is a group id, never a list of the group's peers.
    expect(typeof [...index.groupOfUnit.values()][0]).toBe('string');
    const storedEntries = members.length + index.groupOfUnit.size;
    expect(storedEntries).toBeLessThanOrEqual(2 * MAX_ORDERING_UNITS);
  });

  it('counts a dependent that is also a serial peer once in unblocks', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a', tier: 1, sharedFiles: ['docs/x.md'] }),
      dunit({ id: 'b', tier: 1, sharedFiles: ['docs/x.md'], after: ['a'] }),
    ], { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const a = result.ordering.waves[0]?.rows[0];
    expect(a).toMatchObject({ unitId: 'a' });
    expect(a?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(1);
  });

  it('derives a planned lane\'s declared park-class relief from matching parked runs', () => {
    const result = deriveWorkOrdering({
      nowIso: NOW,
      freeSlots: 4,
      units: [],
      plannedLanes: [
        { id: 'lane-a', repository: 'repo-a', status: 'planned', tier: 1, relieves: ['minor-only-fail', 'gate-outside-owned'] },
      ],
      parkedRuns: [
        { workOrderId: 'h9', parkClass: 'minor-only-fail' },
        { workOrderId: 'h8', parkClass: 'other' },
      ],
      tierRates: TIER_RATES,
    }, isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const laneRow = result.ordering.flatRows.find((row) => row.unitId === 'lane-a');
    if (!laneRow) {
      throw new Error('expected lane-a placed');
    }
    // Only the declared park class with a matching parked run relieves; the
    // class without a parked run and the 'other' run add nothing.
    expect(numbersOf(laneRow, 'reliefCount')).toBe(1);
    expect(laneRow.reasonCodes).toContain('relieves-declared-park');
    expect(laneRow.reasonCodes).not.toContain('relieves-declared-unit');
  });

  it('counts an in-flight dependent\'s own minutes in the critical path through it', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'p', tier: 1 }),
      dunit({ id: 'v', tier: 1, state: 'verifying', after: ['p'], expectedMinutes: 30 }),
    ], { freeSlots: 4, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const p = result.ordering.waves[0]?.rows[0];
    expect(p).toMatchObject({ unitId: 'p', placementKind: 'critical-chain' });
    // p's own 20 minutes plus the in-flight dependent v's 30 minutes.
    expect(numbersOf(p as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(50);
  });

  it('keeps a blocked in-flight unit unmerged until its prerequisite merges', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'p1', tier: 0 }),
      dunit({ id: 'p2', tier: 0, after: ['p1'] }),
      dunit({ id: 'v', tier: 0, state: 'verifying', after: ['p2'], expectedMinutes: 30 }),
    ], { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    // v stays open through wave 1 (p2 unmerged), so p2 still counts it in
    // wave 2 and its critical path runs through v's 30 minutes.
    expect(result.ordering.waves).toHaveLength(2);
    expect(result.ordering.flatRows.map((row) => row.unitId)).toEqual(['p1', 'p2']);
    const p2 = result.ordering.waves[1]?.rows[0];
    expect(p2?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(1);
    expect(numbersOf(p2 as { numbers: readonly { code: string; value: number }[] }, 'criticalPathMinutes')).toBe(32);
  });

  it('keeps unblocks counts exact through a diamond across waves', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a', tier: 0 }),
      dunit({ id: 'b', tier: 0, after: ['a'] }),
      dunit({ id: 'c', tier: 0, after: ['a'] }),
      dunit({ id: 'd', tier: 0, after: ['b', 'c'] }),
    ], { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    // d is reachable from a through both branches and counted once; each
    // retirement decrements only the prerequisites that still wait on it.
    expect(result.ordering.waves.map((wave) => wave.rows[0]?.unitId)).toEqual(['a', 'b', 'c', 'd']);
    expect(result.ordering.flatRows.map((row) => numbersOf(row, 'unblocksCount'))).toEqual([3, 1, 1, 0]);
  });

  it('decrements an unblock counted both as dependent and serial peer exactly once on retirement', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a', tier: 1, sharedFiles: ['docs/x.md'] }),
      dunit({ id: 'b', tier: 1, sharedFiles: ['docs/x.md'], after: ['a'] }),
    ], { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const b = result.ordering.waves[1]?.rows[0];
    expect(b?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(0);
  });

  it('decrements a serial peer\'s unblocks count when the occupying peer is placed', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'a', tier: 1, sharedFiles: ['docs/x.md'] }),
      dunit({ id: 'b', tier: 1, sharedFiles: ['docs/x.md'] }),
    ], { freeSlots: 1, tierRates: TIER_RATES }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    // a is placed in wave 1; b loses a from its unblocks before wave 2.
    expect(result.ordering.waves[0]?.rows[0]).toMatchObject({ unitId: 'a' });
    const b = result.ordering.waves[1]?.rows[0];
    expect(b?.numbers.find((entry) => entry.code === 'unblocksCount')?.value).toBe(0);
  });

  it('keeps every derived relief target beyond MAX_ORDERING_RELIEVES', () => {
    const held = Array.from({ length: MAX_ORDERING_RELIEVES + 6 }, (_, i) => ({
      workOrderId: `H${String(i).padStart(2, '0')}`,
      blockerKind: 'active-work-order',
      blockerId: 'B',
    }));
    const units = [dunit({ id: 'B', tier: 1 }), ...held.map((entry) => dunit({ id: entry.workOrderId, tier: 1 }))];
    const result = deriveWorkOrdering(dinput(units, { freeSlots: 1, tierRates: TIER_RATES, heldUnits: held }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    const b = result.ordering.waves[0]?.rows[0];
    expect(b).toMatchObject({ unitId: 'B' });
    expect(numbersOf(b as { numbers: readonly { code: string; value: number }[] }, 'reliefCount')).toBe(held.length);
  });

  it('lets relief-positive ties continue to the critical-path and score bands, not effective priority', () => {
    const result = deriveWorkOrdering(dinput([
      dunit({ id: 'x', tier: 1, expectedMinutes: 1, relieves: ['ghost-x'] }),
      dunit({ id: 'w', tier: 1, after: ['x'] }),
      dunit({ id: 'y', tier: 1, featureSetPriority: 5, expectedMinutes: 1, relieves: ['ghost-y'] }),
    ], { freeSlots: 2 }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.waves[0]?.rows.map((row) => row.unitId)).toEqual(['x', 'y']);
    expect(unitIdsInOrder(result)).toEqual(['x', 'y', 'w']);
  });

  it('refuses to schedule any candidate when a top-level source is not read', () => {
    const result = deriveWorkOrdering(dinput([dunit({ id: 'a' }), dunit({ id: 'b' })], {
      freeSlots: 2,
      sources: [{ source: 'forge-observation', status: 'not-read', reason: 'unavailable' }],
    }), isProxy);
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.ordering.waves).toEqual([]);
    expect(result.ordering.unknownTerms).toContain('source-not-read:forge-observation');
    expect(result.ordering.unscheduled.map((entry) => entry.unitId)).toEqual(['a', 'b']);
    expect(result.ordering.unscheduled[0]?.blockers).toContain('source-not-read:forge-observation');
  });
});
