/**
 * WO1 tests for `buildWorkOrderingGraph`: hostile input refusal, strict
 * validation, H1 readiness, H2 serial groups, H3 Tier 2 shared-file
 * serialization, cycle refusal and unknown terms. Every title states what its
 * body asserts.
 */

import { readFileSync } from 'node:fs';
import * as types from 'node:util/types';
import { describe, expect, it } from 'vitest';

import {
  MAX_ORDERING_UNITS,
  WORK_ORDERING_SNAPSHOT_LIMITS,
  buildWorkOrderingGraph,
} from '../work-ordering.js';

const isProxy = types.isProxy;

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
