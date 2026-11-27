/**
 * Pure validator for self-host deployment chart values (Plan FC-16.1).
 *
 * Untrusted input is read exactly once through `snapshotPlainData` from
 * `@fleet/shared`, which deep-copies plain JSON-like data into frozen objects
 * while refusing Proxies, accessors, cycles, sparse arrays and oversized
 * structures without running a single trap or getter. Every subsequent check
 * walks the already-bounded frozen snapshot, so no input property is ever read
 * again.
 *
 * No-echo rule: `snapshotPlainData` reports dotted key paths, and this module
 * never forwards them. Every refusal returned here carries `path: null` and
 * never interpolates an input key, value or path into any message — there are
 * no messages at all, only typed reasons.
 */

import {
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataRefusalReason,
} from '@fleet/shared';

/** Documented root-level chart values keys (mirrors chart/values.schema.json). */
const ROOT_KEYS: readonly string[] = [
  'replicaCount',
  'image',
  'service',
  'api',
  'web',
  'persistence',
  'serviceAccount',
  'resources',
  'stateDir',
];

/** Keys allowed per nested object level, keyed by that level's name. */
const NESTED_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  image: ['repository', 'tag', 'pullPolicy'],
  service: ['type', 'port'],
  api: ['host', 'port', 'allowRemote'],
  web: ['apiUrl'],
  persistence: ['enabled', 'size', 'storageClass'],
  serviceAccount: ['create', 'name'],
  resources: ['requests', 'limits'],
});

/** Keys of `resources.requests` and `resources.limits` (same shape). */
const RESOURCE_KEYS: readonly string[] = ['cpu', 'memory'];

/**
 * Domain-sized snapshot limits for chart values. The schema is four levels
 * deep (root -> resources -> requests/limits -> cpu/memory), the root holds
 * nine keys and nested objects at most three, no array is valid in chart
 * values, and the full tree is about 25 nodes.
 */
export const CHART_VALUES_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 64,
  maxNodes: 128,
  maxStringLength: 4096,
});

/** Hosted-only package and capability names, refused as `hosted-key`. */
const HOSTED_KEYS: ReadonlySet<string> = new Set([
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

const HOSTED_PREFIXES: readonly string[] = ['@fleet/hosted', 'fleet-hosted'];

const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PULL_POLICIES: ReadonlySet<string> = new Set(['Always', 'IfNotPresent', 'Never']);
const SERVICE_TYPES: ReadonlySet<string> = new Set(['ClusterIP', 'NodePort', 'LoadBalancer']);

export type ChartValuesRefusalReason =
  | PlainDataRefusalReason
  | 'not-object'
  | 'prototype-polluting-key'
  | 'hosted-key'
  | 'unknown-key'
  | 'invalid-type'
  | 'invalid-value';

export interface ChartValuesImage {
  readonly repository?: string;
  readonly tag?: string;
  readonly pullPolicy?: string;
}

export interface ChartValuesService {
  readonly type?: string;
  readonly port?: number;
}

export interface ChartValuesApi {
  readonly host?: string;
  readonly port?: number;
  readonly allowRemote?: boolean;
}

export interface ChartValuesWeb {
  readonly apiUrl?: string;
}

export interface ChartValuesPersistence {
  readonly enabled?: boolean;
  readonly size?: string;
  readonly storageClass?: string;
}

export interface ChartValuesServiceAccount {
  readonly create?: boolean;
  readonly name?: string;
}

export interface ChartValuesResourcePair {
  readonly cpu?: string;
  readonly memory?: string;
}

export interface ChartValuesResources {
  readonly requests?: ChartValuesResourcePair;
  readonly limits?: ChartValuesResourcePair;
}

export interface ChartValues {
  readonly replicaCount?: number;
  readonly image?: ChartValuesImage;
  readonly service?: ChartValuesService;
  readonly api?: ChartValuesApi;
  readonly web?: ChartValuesWeb;
  readonly persistence?: ChartValuesPersistence;
  readonly serviceAccount?: ChartValuesServiceAccount;
  readonly resources?: ChartValuesResources;
  readonly stateDir?: string;
}

export type ChartValuesValidationResult =
  | { readonly ok: true; readonly values: ChartValues }
  | { readonly ok: false; readonly reason: ChartValuesRefusalReason; readonly path: null };

/**
 * The validator's full key allow-list, covering the root level and every
 * nested object level, so a test can assert exact parity against
 * `chart/values.schema.json`.
 */
export const CHART_VALUES_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    '': new Set(ROOT_KEYS),
    image: new Set(NESTED_KEYS.image),
    service: new Set(NESTED_KEYS.service),
    api: new Set(NESTED_KEYS.api),
    web: new Set(NESTED_KEYS.web),
    persistence: new Set(NESTED_KEYS.persistence),
    serviceAccount: new Set(NESTED_KEYS.serviceAccount),
    resources: new Set(NESTED_KEYS.resources),
    'resources.requests': new Set(RESOURCE_KEYS),
    'resources.limits': new Set(RESOURCE_KEYS),
  });

function isHostedKey(key: string): boolean {
  if (HOSTED_KEYS.has(key)) {
    return true;
  }
  for (const prefix of HOSTED_PREFIXES) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
  );
}

function isIntegerIn(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function refuse(reason: ChartValuesRefusalReason): ChartValuesValidationResult {
  return { ok: false, reason, path: null };
}

/** Validates one nested object level against its documented key set and types. */
function validateLevel(
  level: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  checkField: (key: string, value: unknown) => ChartValuesRefusalReason | null,
): ChartValuesRefusalReason | null {
  for (const key of Reflect.ownKeys(level)) {
    // The snapshot only ever produces string keys, so a non-string key is
    // impossible here; the guard exists to satisfy the type system.
    if (typeof key !== 'string') {
      return 'symbol-key';
    }
    if (PROTOTYPE_POLLUTING_KEYS.has(key)) {
      return 'prototype-polluting-key';
    }
    if (isHostedKey(key)) {
      return 'hosted-key';
    }
    if (!allowed.has(key)) {
      return 'unknown-key';
    }
    const failure = checkField(key, level[key]);
    if (failure !== null) {
      return failure;
    }
  }
  return null;
}

function validateResourcePair(value: unknown): ChartValuesRefusalReason | null {
  if (!isPlainObject(value)) {
    return 'invalid-type';
  }
  return validateLevel(
    value,
    CHART_VALUES_ALLOWED_KEYS['resources.requests'] as ReadonlySet<string>,
    (_key, field) => (typeof field === 'string' ? null : 'invalid-type'),
  );
}

function validateNestedField(
  parent: string,
  key: string,
  value: unknown,
): ChartValuesRefusalReason | null {
  if (parent === 'resources') {
    return validateResourcePair(value);
  }
  switch (key) {
    case 'repository':
    case 'tag':
    case 'host':
    case 'apiUrl':
    case 'size':
      if (typeof value !== 'string') {
        return 'invalid-type';
      }
      return value.length > 0 ? null : 'invalid-value';
    case 'pullPolicy':
      if (typeof value !== 'string') {
        return 'invalid-type';
      }
      return PULL_POLICIES.has(value) ? null : 'invalid-value';
    case 'type':
      if (typeof value !== 'string') {
        return 'invalid-type';
      }
      return SERVICE_TYPES.has(value) ? null : 'invalid-value';
    case 'port':
      if (typeof value !== 'number') {
        return 'invalid-type';
      }
      return isIntegerIn(value, 1, 65535) ? null : 'invalid-value';
    case 'allowRemote':
    case 'enabled':
    case 'create':
      return typeof value === 'boolean' ? null : 'invalid-type';
    case 'storageClass':
    case 'name':
      return typeof value === 'string' ? null : 'invalid-type';
    default:
      // Unreachable: the key already passed this level's allow-list.
      return 'unknown-key';
  }
}

function validateRootField(key: string, value: unknown): ChartValuesRefusalReason | null {
  switch (key) {
    case 'replicaCount':
      if (typeof value !== 'number') {
        return 'invalid-type';
      }
      return isIntegerIn(value, 0, 100) ? null : 'invalid-value';
    case 'stateDir':
      if (typeof value !== 'string') {
        return 'invalid-type';
      }
      return value.length > 0 ? null : 'invalid-value';
    default:
      break;
  }
  if (!isPlainObject(value)) {
    return 'invalid-type';
  }
  const allowed = CHART_VALUES_ALLOWED_KEYS[key];
  if (allowed === undefined) {
    // Unreachable: the key already passed the root allow-list.
    return 'unknown-key';
  }
  return validateLevel(value, allowed, (field, item) => validateNestedField(key, field, item));
}

/**
 * Validates untrusted chart values input against the documented self-host
 * schema. `isProxy` is always a separate positional parameter (never a field
 * of an options object, because `snapshotPlainData` refuses function values);
 * infrastructure callers pass `node:util`'s `types.isProxy`.
 */
export function validateChartValues(
  input: unknown,
  isProxy: IsProxy,
  limits?: Partial<PlainDataLimits>,
): ChartValuesValidationResult {
  // The single untrusted read: everything after this point walks the frozen
  // snapshot copy, never the caller's objects. When no caller limits are
  // given, the domain defaults are injected; they are structurally valid
  // frozen constants, so an `invalid-limits` outcome can then only come from
  // the detector itself throwing, which is a detector failure, not malformed
  // limits.
  const injectedDefaults = limits === undefined;
  const snapshot = snapshotPlainData(
    input,
    isProxy,
    injectedDefaults ? CHART_VALUES_LIMITS : limits,
  );
  if (!snapshot.ok) {
    // Never forward snapshot.path: it names input keys.
    const reason: ChartValuesRefusalReason
      = injectedDefaults && snapshot.reason === 'invalid-limits'
        ? 'detector-threw'
        : snapshot.reason;
    return refuse(reason);
  }
  const root = snapshot.value;
  if (!isPlainObject(root)) {
    // `null`, arrays and primitives are all refused as not-an-object.
    return refuse('not-object');
  }
  const failure = validateLevel(
    root,
    CHART_VALUES_ALLOWED_KEYS[''] as ReadonlySet<string>,
    validateRootField,
  );
  if (failure !== null) {
    return refuse(failure);
  }
  // The snapshot is already deeply frozen; return it as the normalized values.
  return { ok: true, values: root as ChartValues };
}
