/**
 * Pure validator for self-host deployment chart values (Plan FC-16.1).
 *
 * The untrusted input is read exactly once through `snapshotPlainData` from
 * `@fleet/shared`, which deep-copies it into frozen plain data while refusing
 * accessors, Proxies, cycles, sparse arrays and bound overflows without ever
 * running a getter or trap. Every validation refusal carries `path: null`: no
 * rejected key name, value, or snapshot path is ever echoed back.
 *
 * Only the documented self-host MIT keys are accepted. No licence key is
 * required (the empty `{}` configuration is valid), and any key naming a
 * hosted-only package or capability is refused as `hosted-key` before the
 * generic unknown-key check.
 */

import { snapshotPlainData } from '@fleet/shared';
import type {
  IsProxy,
  PlainDataLimits,
  PlainDataRefusalReason,
} from '@fleet/shared';

/** Domain-sized snapshot bounds for chart values (see brief FC16A). */
export const CHART_VALUES_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 64,
  maxNodes: 128,
  maxStringLength: 4096,
});

/**
 * An immutable `ReadonlySet` view over a private `Set`. `Object.freeze` does
 * not freeze `Set` contents (a hostile caller can still `add` through a cast),
 * so the backing set lives in a closure and the frozen view exposes no
 * mutator methods at all. Cost: `O(1)` per `has`.
 */
function frozenSet(values: readonly string[]): ReadonlySet<string> {
  const set = new Set(values);
  return Object.freeze({
    has: (key: string): boolean => set.has(key),
    keys: () => set.keys(),
    entries: () => set.entries(),
    forEach: (
      callback: (value: string, value2: string, collection: ReadonlySet<string>) => void,
      thisArg?: unknown,
    ): void => set.forEach(callback as never, thisArg),
    [Symbol.iterator]: () => set[Symbol.iterator](),
    values: (): SetIterator<string> => set.values(),
    get size(): number {
      return set.size;
    },
  });
}

/** Hosted-only names: never valid in self-host chart values. */
const HOSTED_ONLY_KEYS: ReadonlySet<string> = frozenSet([
  'hosted',
  'cloud',
  'saas',
  'enterprise',
  'billing',
  'multiOrg',
  'multiTenant',
  'licenseKey',
  'licenceKey',
  'hostedApi',
]);

const HOSTED_ONLY_PREFIXES: readonly string[] = ['@fleet/hosted', 'fleet-hosted'];

const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = frozenSet([
  '__proto__',
  'constructor',
  'prototype',
]);

export type ChartValuesRefusalReason =
  | PlainDataRefusalReason
  | 'not-object'
  | 'prototype-polluting-key'
  | 'hosted-key'
  | 'unknown-key'
  | 'invalid-type'
  | 'invalid-value';

export interface ChartValues {
  readonly replicaCount?: number;
  readonly image?: {
    readonly repository?: string;
    readonly tag?: string;
    readonly pullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
  };
  readonly service?: {
    readonly type?: 'ClusterIP' | 'NodePort' | 'LoadBalancer';
    readonly port?: number;
  };
  readonly api?: {
    readonly host?: string;
    readonly port?: number;
    readonly allowRemote?: boolean;
  };
  readonly web?: {
    readonly apiUrl?: string;
  };
  readonly persistence?: {
    readonly enabled?: boolean;
    readonly size?: string;
    readonly storageClass?: string;
  };
  readonly serviceAccount?: {
    readonly create?: boolean;
    readonly name?: string;
  };
  readonly resources?: {
    readonly requests?: {
      readonly cpu?: string;
      readonly memory?: string;
    };
    readonly limits?: {
      readonly cpu?: string;
      readonly memory?: string;
    };
  };
  readonly stateDir?: string;
}

export type ChartValuesValidationResult =
  | { readonly ok: true; readonly values: ChartValues }
  | { readonly ok: false; readonly reason: ChartValuesRefusalReason; readonly path: null };

export type ChartValuesFieldSpec =
  | { readonly kind: 'integer'; readonly min: number; readonly max: number }
  | { readonly kind: 'string'; readonly nonEmpty: true }
  | { readonly kind: 'string'; readonly nonEmpty: false }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'enum'; readonly options: readonly string[] }
  | { readonly kind: 'object'; readonly level: string };

/**
 * The validator's allow-list, level by level. Level names mirror the object
 * properties in `chart/values.schema.json`, so the schema-sync test can assert
 * exact key-set parity between this table and the schema at root and at every
 * nested object level.
 */
export const CHART_VALUES_ALLOWED_KEYS: Readonly<
  Record<string, ReadonlySet<string>>
> = Object.freeze({
  root: frozenSet([
    'replicaCount',
    'image',
    'service',
    'api',
    'web',
    'persistence',
    'serviceAccount',
    'resources',
    'stateDir',
  ]),
  image: frozenSet(['repository', 'tag', 'pullPolicy']),
  service: frozenSet(['type', 'port']),
  api: frozenSet(['host', 'port', 'allowRemote']),
  web: frozenSet(['apiUrl']),
  persistence: frozenSet(['enabled', 'size', 'storageClass']),
  serviceAccount: frozenSet(['create', 'name']),
  resources: frozenSet(['requests', 'limits']),
  resources_requests: frozenSet(['cpu', 'memory']),
  resources_limits: frozenSet(['cpu', 'memory']),
});

type FieldTable = Readonly<Record<string, Readonly<Record<string, ChartValuesFieldSpec>>>>;

const FIELD_TABLE: FieldTable = Object.freeze({
  root: Object.freeze({
    replicaCount: Object.freeze({ kind: 'integer', min: 0, max: 100 }),
    image: Object.freeze({ kind: 'object', level: 'image' }),
    service: Object.freeze({ kind: 'object', level: 'service' }),
    api: Object.freeze({ kind: 'object', level: 'api' }),
    web: Object.freeze({ kind: 'object', level: 'web' }),
    persistence: Object.freeze({ kind: 'object', level: 'persistence' }),
    serviceAccount: Object.freeze({ kind: 'object', level: 'serviceAccount' }),
    resources: Object.freeze({ kind: 'object', level: 'resources' }),
    stateDir: Object.freeze({ kind: 'string', nonEmpty: true }),
  }),
  image: Object.freeze({
    repository: Object.freeze({ kind: 'string', nonEmpty: true }),
    tag: Object.freeze({ kind: 'string', nonEmpty: true }),
    pullPolicy: Object.freeze({
      kind: 'enum',
      options: ['Always', 'IfNotPresent', 'Never'],
    }),
  }),
  service: Object.freeze({
    type: Object.freeze({
      kind: 'enum',
      options: ['ClusterIP', 'NodePort', 'LoadBalancer'],
    }),
    port: Object.freeze({ kind: 'integer', min: 1, max: 65535 }),
  }),
  api: Object.freeze({
    host: Object.freeze({ kind: 'string', nonEmpty: true }),
    port: Object.freeze({ kind: 'integer', min: 1, max: 65535 }),
    allowRemote: Object.freeze({ kind: 'boolean' }),
  }),
  web: Object.freeze({
    apiUrl: Object.freeze({ kind: 'string', nonEmpty: true }),
  }),
  persistence: Object.freeze({
    enabled: Object.freeze({ kind: 'boolean' }),
    size: Object.freeze({ kind: 'string', nonEmpty: true }),
    storageClass: Object.freeze({ kind: 'string', nonEmpty: false }),
  }),
  serviceAccount: Object.freeze({
    create: Object.freeze({ kind: 'boolean' }),
    name: Object.freeze({ kind: 'string', nonEmpty: false }),
  }),
  resources: Object.freeze({
    requests: Object.freeze({ kind: 'object', level: 'resources_requests' }),
    limits: Object.freeze({ kind: 'object', level: 'resources_limits' }),
  }),
  resources_requests: Object.freeze({
    cpu: Object.freeze({ kind: 'string', nonEmpty: false }),
    memory: Object.freeze({ kind: 'string', nonEmpty: false }),
  }),
  resources_limits: Object.freeze({
    cpu: Object.freeze({ kind: 'string', nonEmpty: false }),
    memory: Object.freeze({ kind: 'string', nonEmpty: false }),
  }),
});

function refusal(reason: ChartValuesRefusalReason): ChartValuesValidationResult {
  return { ok: false, reason, path: null };
}

function isHostedKey(key: string): boolean {
  if (HOSTED_ONLY_KEYS.has(key)) {
    return true;
  }
  return HOSTED_ONLY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Walks one object level of the already-bounded frozen snapshot. Cost: O(nodes
 * remaining) time, O(maxDepth) stack, O(1) per key via `Set.has`.
 */
function walkObject(
  record: Readonly<Record<string, unknown>>,
  level: string,
): ChartValuesValidationResult {
  const fields = FIELD_TABLE[level];
  const allowed = CHART_VALUES_ALLOWED_KEYS[level];
  for (const key of Reflect.ownKeys(record) as string[]) {
    if (PROTOTYPE_POLLUTING_KEYS.has(key)) {
      return refusal('prototype-polluting-key');
    }
    if (isHostedKey(key)) {
      return refusal('hosted-key');
    }
    if (!allowed.has(key)) {
      return refusal('unknown-key');
    }
  }
  for (const key of Reflect.ownKeys(record) as string[]) {
    const spec = fields[key];
    const result = checkField(record[key], spec);
    if (!result.ok) {
      return result;
    }
  }
  return { ok: true, values: {} };
}

function checkField(value: unknown, spec: ChartValuesFieldSpec): ChartValuesValidationResult {
  switch (spec.kind) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return refusal('invalid-type');
      }
      return walkObject(value as Readonly<Record<string, unknown>>, spec.level);
    }
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, values: {} } : refusal('invalid-type');
    case 'string':
      if (typeof value !== 'string') {
        return refusal('invalid-type');
      }
      return spec.nonEmpty && value.length === 0 ? refusal('invalid-value') : { ok: true, values: {} };
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return refusal('invalid-type');
      }
      return value < spec.min || value > spec.max ? refusal('invalid-value') : { ok: true, values: {} };
    case 'enum':
      if (typeof value !== 'string') {
        return refusal('invalid-type');
      }
      return spec.options.includes(value) ? { ok: true, values: {} } : refusal('invalid-value');
  }
}

/**
 * Validates untrusted chart values. `input` is read exactly once through
 * `snapshotPlainData`; `isProxy` is a separate positional parameter because
 * `snapshotPlainData` refuses function values. Every refusal returns
 * `path: null` and never echoes any input key, value, or snapshot path.
 */
export function validateChartValues(
  input: unknown,
  isProxy: IsProxy,
  limits?: Partial<PlainDataLimits>,
): ChartValuesValidationResult {
  // `snapshotPlainData` runs the injected detector on a supplied limits
  // argument before reading the input. When the caller omits `limits`, the
  // only candidate is our own frozen `CHART_VALUES_LIMITS` — trusted, never
  // untrusted — but a hostile detector that throws on it would surface as
  // `invalid-limits` instead of the true `detector-threw` refusal of the
  // input. Probe the detector on the trusted limits object first (never on
  // the input) and fall back to `snapshotPlainData`'s own defaults when the
  // detector is hostile. The input is still read exactly once.
  let resolved: Partial<PlainDataLimits> | undefined = limits;
  if (resolved === undefined) {
    try {
      resolved = isProxy(CHART_VALUES_LIMITS) === false ? CHART_VALUES_LIMITS : undefined;
    } catch {
      resolved = undefined;
    }
  }
  const snapshot = snapshotPlainData(input, isProxy, resolved);
  if (!snapshot.ok) {
    return refusal(snapshot.reason);
  }
  const root = snapshot.value;
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    return refusal('not-object');
  }
  const result = walkObject(root as Readonly<Record<string, unknown>>, 'root');
  if (!result.ok) {
    return result;
  }
  // The snapshot is frozen and every key was allow-listed, so the snapshot
  // itself is the normalized, frozen chart values.
  return { ok: true, values: root as ChartValues };
}
