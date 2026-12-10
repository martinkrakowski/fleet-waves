/**
 * Contrast tests for `buildWorkOrderingGraph`: each readiness, serialization and
 * cycle case compares two inputs that differ in one fact. Also covers the
 * refusals for symbol keys, non-enumerable properties and self-referencing
 * values.
 */

import * as types from 'node:util/types';
import { describe, expect, it } from 'vitest';

import { buildWorkOrderingGraph } from '../work-ordering.js';
import type { WorkOrderingGraph } from '../work-ordering.js';

const isProxy = types.isProxy;

function unit(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, repository: 'repo-a', state: 'approved', tier: 0, ...extra };
}

function build(units: readonly unknown[]) {
  return buildWorkOrderingGraph({ units }, isProxy);
}

function graphOf(units: readonly unknown[]): WorkOrderingGraph {
  const result = build(units);
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.reason}`);
  }
  return result.graph;
}

function nodeOf(graph: WorkOrderingGraph, id: string) {
  return graph.units.find((node) => node.id === id);
}

describe('buildWorkOrderingGraph hidden and self-referencing values', () => {
  it('refuses a unit with a symbol key as hostile-input at the unit', () => {
    const hostile = { ...unit('a'), [Symbol('extra')]: 1 };
    expect(build([hostile])).toEqual({ ok: false, reason: 'hostile-input', path: 'units[0]' });
  });

  it('refuses a non-enumerable sharedFiles property as hostile-input at that property', () => {
    const hostile = unit('a');
    Object.defineProperty(hostile, 'sharedFiles', { enumerable: false, value: ['docs/plan.md'] });
    expect(build([hostile])).toEqual({
      ok: false,
      reason: 'hostile-input',
      path: 'units[0].sharedFiles',
    });
  });

  it('refuses an after array containing itself as hostile-input at the self reference', () => {
    const after: unknown[] = [];
    after.push(after);
    expect(build([unit('a', { after })])).toEqual({
      ok: false,
      reason: 'hostile-input',
      path: 'units[0].after[0]',
    });
  });
});

describe('buildWorkOrderingGraph proof by contrast', () => {
  it('flips ready and blockers when the after target goes from implementing to merged', () => {
    const withPredecessor = (state: string) =>
      nodeOf(graphOf([unit('base', { state }), unit('next', { after: ['base'] })]), 'next');

    expect(withPredecessor('implementing')).toMatchObject({
      ready: false,
      readyKnown: true,
      blockers: ['after-not-merged'],
    });
    expect(withPredecessor('merged')).toMatchObject({
      ready: true,
      readyKnown: true,
      blockers: [],
    });
  });

  it('adds the shared-file edge and blocker for a Tier 2 pair but not for a Tier 1 pair', () => {
    const pair = (tier: number) =>
      graphOf([
        unit('a', { tier, sharedFiles: ['yarn.lock'] }),
        unit('b', { tier, sharedFiles: ['yarn.lock'] }),
      ]);
    const tier2 = pair(2);
    const tier1 = pair(1);

    expect(tier2.edges).toEqual([{ from: 'b', to: 'a', kind: 'tier2-shared-file' }]);
    expect(nodeOf(tier2, 'b')).toMatchObject({
      ready: false,
      blockers: ['tier2-shared-file-not-merged'],
    });
    expect(tier1.edges).toEqual([]);
    expect(nodeOf(tier1, 'b')).toMatchObject({ ready: true, blockers: [] });
  });

  it('accepts an acyclic after pair and refuses the same pair once it closes a cycle', () => {
    expect(build([unit('a'), unit('b', { after: ['a'] })])).toMatchObject({ ok: true });
    expect(build([unit('a', { after: ['b'] }), unit('b', { after: ['a'] })])).toEqual({
      ok: false,
      reason: 'cycle-in-records',
      path: null,
      cycle: 'a -> b -> a',
    });
  });

  it('accepts a two-lane exclusive order and refuses one that returns to its first lane', () => {
    const ordered = (lanes: string[]) =>
      build([unit('a', { exclusiveOrder: [{ lanes }] }), unit('b')]);

    expect(ordered(['a', 'b'])).toMatchObject({ ok: true });
    expect(ordered(['a', 'b', 'a'])).toEqual({
      ok: false,
      reason: 'cycle-in-records',
      path: null,
      cycle: 'a -> b -> a',
    });
  });
});
