/**
 * Test-only object-graph walker for FC4B: it walks a composed tenant root
 * and reports every repository instance reachable from it, so a test can
 * prove that two organisations' composed roots share no repository instance.
 *
 * Hostile-input posture: `options` is read exactly once through a bounded
 * `snapshotPlainData` pass (never a getter, never a Proxy trap) and screened
 * for exact keys afterwards; every node is checked with the injected
 * `isProxy` before any reflection, and every property is read through
 * `Object.getOwnPropertyDescriptor` — an accessor returns a typed refusal
 * with its getter never invoked. `visited` is a `Set<object>`, so cycles
 * terminate and each node is inspected at most once.
 *
 * Cost bounds: the options snapshot is O(1) (`maxDepth: 1`, `maxKeys: 4`,
 * `maxArrayLength: 0`, `maxNodes: 8`, `maxStringLength: 64`); the walk itself
 * is bounded by `maxDepth` (default 6), `maxNodes` (default 1024) visited
 * nodes, and an edge budget of `maxNodes * 16` examined edges, so the total
 * examination work is O(min(nodes, maxNodes) * 16) edges. The one cost the
 * budget cannot cap is the engine materialising a single node's own-key
 * list in `Reflect.ownKeys`: that is O(keys of that one node), already
 * resident in memory, and this helper is test-only over in-memory roots, so
 * no further bound is claimed. The edge budget is gated BEFORE every
 * enumeration, so once spent the walk refuses without enumerating any
 * further node.
 * Sparse
 * arrays are walked through `Reflect.ownKeys` (only present indices), never
 * by iterating `length`. No input value is ever echoed into a refusal
 * result. Pure test helper: no Node built-ins, no I/O, no clock, no
 * randomness, no `console.*`.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { MembershipRepositoryPort } from '../../../application/ports/out/MembershipRepositoryPort.out-port.js';
import type { OrganizationRepositoryPort } from '../../../application/ports/out/OrganizationRepositoryPort.out-port.js';
import { MembershipRepositoryAdapter } from '../MembershipRepositoryAdapter.adapter.js';
import { OrganizationRepositoryAdapter } from '../OrganizationRepositoryAdapter.adapter.js';

/** Any composed-root repository handle the walker can recognise. */
export type RepositoryInstance = OrganizationRepositoryPort | MembershipRepositoryPort;

/** One node-matching predicate; a node matching any predicate is reported. */
export type RepositoryPredicate = (node: unknown) => boolean;

/** Optional walk bounds; validated through `snapshotPlainData` before use. */
export interface WalkGraphOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

/**
 * The walker's typed result. A successful walk reports the distinct
 * repository instances found, how many nodes were visited, and whether any
 * object/function child existed beyond `maxDepth`. A refusal never echoes
 * the offending value.
 */
export type WalkGraphResult =
  | {
      readonly ok: true;
      readonly instances: readonly unknown[];
      readonly visitedCount: number;
      readonly truncatedAtDepth: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid-root'
        | 'invalid-bounds'
        | 'proxy-detected'
        | 'accessor-property'
        | 'node-budget-exhausted';
    };

/** Fixed default walk bounds: a 6-level ceiling over at most 1024 nodes. */
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_NODES = 1024;

/**
 * Edge budget factor: every visited node may contribute at most this many
 * examined edges (own keys, Map entries, Set values), so a single hostile
 * node exposing millions of primitive-valued keys or a sparse array with a
 * huge `length` cannot make the walk unbounded. Exceeding the budget is a
 * typed refusal, never a silent pass.
 */
const MAX_EDGES_PER_VISITED_NODE = 16;

/**
 * The predicates every composed root is screened against by default: both
 * adapter classes, so a shared membership repository is caught alongside a
 * shared organisation repository.
 */
export const DEFAULT_REPOSITORY_PREDICATES: readonly RepositoryPredicate[] = [
  (node: unknown): boolean => node instanceof OrganizationRepositoryAdapter,
  (node: unknown): boolean => node instanceof MembershipRepositoryAdapter,
];

interface WalkBounds {
  readonly maxDepth: number;
  readonly maxNodes: number;
}

/**
 * Resolve and bound-check `options` with a single bounded snapshot pass.
 * Cost bound: O(1). Returns null for any hostile or out-of-range shape:
 * a non-object, an array, a `__proto__` own key, an unknown key, or a
 * `maxDepth` outside 0..32 (non-integer, NaN, Infinity, -0) or a `maxNodes`
 * outside 1..4096.
 */
function resolveWalkBounds(options: unknown, isProxy: IsProxy): WalkBounds | null {
  const snapshot = snapshotPlainData(options, isProxy, {
    maxDepth: 1,
    maxKeys: 4,
    maxArrayLength: 0,
    maxNodes: 8,
    maxStringLength: 64,
  });
  if (!snapshot.ok) {
    return null;
  }
  const snapped = snapshot.value;
  if (typeof snapped !== 'object' || snapped === null || Array.isArray(snapped)) {
    return null;
  }
  // `snapshotPlainData` copies an own `__proto__` key as data; screen it here.
  if (Object.hasOwn(snapped, '__proto__')) {
    return null;
  }
  const record = snapped as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (key !== 'maxDepth' && key !== 'maxNodes') {
      return null;
    }
  }
  let maxDepth = DEFAULT_MAX_DEPTH;
  if (Object.hasOwn(record, 'maxDepth')) {
    const value = record.maxDepth;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      Object.is(value, -0) ||
      value < 0 ||
      value > 32
    ) {
      return null;
    }
    maxDepth = value;
  }
  let maxNodes = DEFAULT_MAX_NODES;
  if (Object.hasOwn(record, 'maxNodes')) {
    const value = record.maxNodes;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      Object.is(value, -0) ||
      value < 1 ||
      value > 4096
    ) {
      return null;
    }
    maxNodes = value;
  }
  return { maxDepth, maxNodes };
}

interface WalkQueueEntry {
  readonly node: object;
  readonly depth: number;
}

/** Longest prototype chain the screen will follow. */
const MAX_PROTOTYPE_CHAIN = 64;

/**
 * True when a node's prototype chain holds a Proxy (or is longer than
 * `MAX_PROTOTYPE_CHAIN`), which `instanceof` would otherwise reach through a
 * `getPrototypeOf` trap. The node itself is already known not to be a Proxy,
 * so reading its prototype runs no trap; each link is checked with `isProxy`
 * before it is read in turn. Cost bound: O(MAX_PROTOTYPE_CHAIN).
 */
function hasHostilePrototypeChain(node: object, isProxy: IsProxy): boolean {
  let current: object | null = Object.getPrototypeOf(node);
  for (let hops = 0; current !== null; hops += 1) {
    if (hops >= MAX_PROTOTYPE_CHAIN || isProxy(current)) {
      return true;
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}

/** True only for a node with a genuine Map internal slot; never throws. */
function isRealMap(node: object): node is Map<unknown, unknown> {
  try {
    Map.prototype.has.call(node, undefined);
    return true;
  } catch {
    return false;
  }
}

/** True only for a node with a genuine Set internal slot; never throws. */
function isRealSet(node: object): node is Set<unknown> {
  try {
    Set.prototype.has.call(node, undefined);
    return true;
  } catch {
    return false;
  }
}

/** A walkable node is a non-null object or function. Cost bound: O(1). */
function isNode(candidate: unknown): candidate is object {
  return (
    candidate !== null &&
    (typeof candidate === 'object' || typeof candidate === 'function')
  );
}

type EnqueueOutcome = 'ok' | 'proxy-detected' | 'node-budget-exhausted';

/**
 * Walk the object graph rooted at `root` and report every node matching a
 * predicate (by default both repository adapters). Never throws: every
 * hostile or malformed input is a typed refusal. `isProxy` is a REQUIRED
 * separate positional parameter — it is itself validated as a function —
 * so the walk can refuse a Proxy before any reflection on it.
 */
export function walkRepositoryInstances(
  root: unknown,
  isProxy: IsProxy,
  options?: WalkGraphOptions,
  predicates?: readonly RepositoryPredicate[],
): WalkGraphResult {
  if (typeof isProxy !== 'function') {
    return { ok: false, reason: 'invalid-bounds' };
  }
  let bounds: WalkBounds = { maxDepth: DEFAULT_MAX_DEPTH, maxNodes: DEFAULT_MAX_NODES };
  if (options !== undefined) {
    const resolved = resolveWalkBounds(options, isProxy);
    if (resolved === null) {
      return { ok: false, reason: 'invalid-bounds' };
    }
    bounds = resolved;
  }
  if (root === null || root === undefined || typeof root !== 'object') {
    return { ok: false, reason: 'invalid-root' };
  }
  if (isProxy(root)) {
    return { ok: false, reason: 'proxy-detected' };
  }

  const activePredicates = predicates ?? DEFAULT_REPOSITORY_PREDICATES;
  const visited = new Set<object>();
  const instances: unknown[] = [];
  let truncatedAtDepth = false;
  const queue: WalkQueueEntry[] = [{ node: root, depth: 0 }];
  visited.add(root);

  /** Check, mark and queue one candidate child. Cost bound: O(1). */
  const enqueue = (candidate: unknown, depth: number): EnqueueOutcome => {
    if (!isNode(candidate)) {
      return 'ok';
    }
    if (isProxy(candidate)) {
      return 'proxy-detected';
    }
    if (visited.has(candidate)) {
      return 'ok';
    }
    if (visited.size >= bounds.maxNodes) {
      return 'node-budget-exhausted';
    }
    visited.add(candidate);
    queue.push({ node: candidate, depth });
    return 'ok';
  };

  /** Offer one descriptor value as a child, honouring the depth bound. */
  const offer = (candidate: unknown, childDepth: number): EnqueueOutcome => {
    if (!isNode(candidate)) {
      return 'ok';
    }
    if (childDepth > bounds.maxDepth) {
      truncatedAtDepth = true;
      return 'ok';
    }
    return enqueue(candidate, childDepth);
  };

  // Every examined edge (own key, Map entry, Set value) is charged against
  // a budget derived from `maxNodes`, so the walk's cost stays bounded even
  // when one node exposes millions of keys, indices or entries.
  const edgesBudget = bounds.maxNodes * MAX_EDGES_PER_VISITED_NODE;
  let edgesExamined = 0;
  const chargeEdge = (): boolean => {
    if (edgesExamined >= edgesBudget) {
      return false;
    }
    edgesExamined += 1;
    return true;
  };

  while (queue.length > 0) {
    const entry = queue.shift() as WalkQueueEntry;
    const { node, depth } = entry;
    if (hasHostilePrototypeChain(node, isProxy)) {
      return { ok: false, reason: 'proxy-detected' };
    }
    if (activePredicates.some((predicate) => predicate(node) === true)) {
      instances.push(node);
    }
    const childDepth = depth + 1;

    // Edge-budget gate, evaluated BEFORE any enumeration of this node:
    // `Reflect.ownKeys` eagerly enumerates and materialises the node's
    // entire own-key list before a single edge can be charged, so once the
    // budget is spent the walk must refuse without enumerating another
    // node's keys, Map entries or Set values. Nothing is materialised for
    // a node the budget can no longer pay to scan, and the charge inside
    // each scan below still stops a scan whose own key list exhausts the
    // remaining budget midway.
    if (edgesExamined >= edgesBudget) {
      return { ok: false, reason: 'node-budget-exhausted' };
    }

    // Every node's own properties are examined through descriptors first —
    // array indices, `length`, and any extra own property attached beside
    // an array's elements or a Map/Set's entries — so a repository
    // reference or accessor stored as an own property is never missed.
    // Sparse arrays appear here as only their present indices: `length` is
    // never iterated, so holes are skipped, never read.
    for (const key of Reflect.ownKeys(node)) {
      if (!chargeEdge()) {
        return { ok: false, reason: 'node-budget-exhausted' };
      }
      const desc = Object.getOwnPropertyDescriptor(node, key);
      if (desc === undefined) {
        continue;
      }
      if ('get' in desc || 'set' in desc) {
        return { ok: false, reason: 'accessor-property' };
      }
      const outcome = offer(desc.value, childDepth);
      if (outcome !== 'ok') {
        return { ok: false, reason: outcome };
      }
    }

    // Collection entries live in internal slots with no descriptors: Map
    // keys and values, and Set values, are offered through the same depth,
    // Proxy and budget guards as descriptor values.
    if (isRealMap(node)) {
      // Built-in iterator, so an own `Symbol.iterator` on the node never runs.
      for (const [key, value] of Map.prototype.entries.call(node)) {
        for (const candidate of [key, value]) {
          if (!chargeEdge()) {
            return { ok: false, reason: 'node-budget-exhausted' };
          }
          const outcome = offer(candidate, childDepth);
          if (outcome !== 'ok') {
            return { ok: false, reason: outcome };
          }
        }
      }
    } else if (isRealSet(node)) {
      for (const value of Set.prototype.values.call(node)) {
        if (!chargeEdge()) {
          return { ok: false, reason: 'node-budget-exhausted' };
        }
        const outcome = offer(value, childDepth);
        if (outcome !== 'ok') {
          return { ok: false, reason: outcome };
        }
      }
    }
  }

  return { ok: true, instances, visitedCount: visited.size, truncatedAtDepth };
}

/**
 * The identity intersection of two instance lists: every element of `b`
 * that is the same object (SameValueZero) as an element of `a`, each
 * reported once. Cost bound: O(a + b) Set operations.
 */
export function findSharedRepositoryIdentities(
  a: readonly unknown[],
  b: readonly unknown[],
): readonly unknown[] {
  const inA = new Set(a);
  const reported = new Set<unknown>();
  const shared: unknown[] = [];
  for (const item of b) {
    if (inA.has(item) && !reported.has(item)) {
      reported.add(item);
      shared.push(item);
    }
  }
  return shared;
}
