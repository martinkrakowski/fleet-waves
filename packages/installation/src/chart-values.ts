import { snapshotPlainData } from '@fleet/shared';
import type {
  IsProxy,
  PlainDataLimits,
  PlainDataRefusalReason,
} from '@fleet/shared';

export const CHART_VALUES_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 64,
  maxNodes: 128,
  maxStringLength: 4096,
});

export const CHART_VALUES_ALLOWED_KEYS = Object.freeze({
  root: Object.freeze([
    'replicaCount',
    'image',
    'service',
    'api',
    'web',
    'persistence',
    'serviceAccount',
    'resources',
    'stateDir',
  ] as const),
  image: Object.freeze(['repository', 'tag', 'pullPolicy'] as const),
  service: Object.freeze(['type', 'port'] as const),
  api: Object.freeze(['host', 'port', 'allowRemote'] as const),
  web: Object.freeze(['apiUrl'] as const),
  persistence: Object.freeze(['enabled', 'size', 'storageClass'] as const),
  serviceAccount: Object.freeze(['create', 'name'] as const),
  resources: Object.freeze(['requests', 'limits'] as const),
  'resources.requests': Object.freeze(['cpu', 'memory'] as const),
  'resources.limits': Object.freeze(['cpu', 'memory'] as const),
});

export interface ChartImageValues {
  readonly repository?: string;
  readonly tag?: string;
  readonly pullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
}

export interface ChartServiceValues {
  readonly type?: 'ClusterIP' | 'NodePort' | 'LoadBalancer';
  readonly port?: number;
}

export interface ChartApiValues {
  readonly host?: string;
  readonly port?: number;
  readonly allowRemote?: boolean;
}

export interface ChartWebValues {
  readonly apiUrl?: string;
}

export interface ChartPersistenceValues {
  readonly enabled?: boolean;
  readonly size?: string;
  readonly storageClass?: string;
}

export interface ChartServiceAccountValues {
  readonly create?: boolean;
  readonly name?: string;
}

export interface ChartResourceQuantityValues {
  readonly cpu?: string;
  readonly memory?: string;
}

export interface ChartResourceValues {
  readonly requests?: ChartResourceQuantityValues;
  readonly limits?: ChartResourceQuantityValues;
}

export interface ChartValues {
  readonly replicaCount?: number;
  readonly image?: ChartImageValues;
  readonly service?: ChartServiceValues;
  readonly api?: ChartApiValues;
  readonly web?: ChartWebValues;
  readonly persistence?: ChartPersistenceValues;
  readonly serviceAccount?: ChartServiceAccountValues;
  readonly resources?: ChartResourceValues;
  readonly stateDir?: string;
}

export type ChartValuesRefusalReason =
  | PlainDataRefusalReason
  | 'not-object'
  | 'prototype-polluting-key'
  | 'hosted-key'
  | 'unknown-key'
  | 'invalid-type'
  | 'invalid-value';

export type ChartValuesValidationResult =
  | { readonly ok: true; readonly values: ChartValues }
  | {
      readonly ok: false;
      readonly reason: ChartValuesRefusalReason;
      readonly path: null;
    };

const ROOT_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.root);
const IMAGE_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.image);
const SERVICE_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.service);
const API_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.api);
const WEB_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.web);
const PERSISTENCE_KEYS: ReadonlySet<string> = new Set(
  CHART_VALUES_ALLOWED_KEYS.persistence,
);
const SERVICE_ACCOUNT_KEYS: ReadonlySet<string> = new Set(
  CHART_VALUES_ALLOWED_KEYS.serviceAccount,
);
const RESOURCES_KEYS: ReadonlySet<string> = new Set(CHART_VALUES_ALLOWED_KEYS.resources);
const RESOURCE_QUANTITY_KEYS: ReadonlySet<string> = new Set(
  CHART_VALUES_ALLOWED_KEYS['resources.requests'],
);

const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const HOSTED_ONLY_KEYS: ReadonlySet<string> = new Set([
  'hosted',
  'hostedApi',
  'cloud',
  'saas',
  'enterprise',
  'billing',
  'multiOrg',
  'multiTenant',
  'licenseKey',
  'licenceKey',
]);

const PULL_POLICIES: ReadonlySet<string> = new Set(['Always', 'IfNotPresent', 'Never']);
const SERVICE_TYPES: ReadonlySet<string> = new Set(['ClusterIP', 'NodePort', 'LoadBalancer']);

function refusal(reason: ChartValuesRefusalReason): ChartValuesValidationResult {
  return { ok: false, reason, path: null };
}

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function isHostedOnlyKey(key: string): boolean {
  return (
    HOSTED_ONLY_KEYS.has(key) ||
    key.startsWith('@fleet/hosted') ||
    key.startsWith('fleet-hosted')
  );
}

function findSpecialKey(value: unknown): ChartValuesRefusalReason | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const failure = findSpecialKey(child);
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  }
  if (!isPlainRecord(value)) {
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_POLLUTING_KEYS.has(key)) {
      return 'prototype-polluting-key';
    }
    if (isHostedOnlyKey(key)) {
      return 'hosted-key';
    }
    const failure = findSpecialKey(value[key]);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

function checkAllowedKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): ChartValuesRefusalReason | undefined {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return 'unknown-key';
    }
  }
  return undefined;
}

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
  nonEmpty: boolean,
): ChartValuesRefusalReason | undefined {
  if (!hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'string') {
    return 'invalid-type';
  }
  if (nonEmpty && value.length === 0) {
    return 'invalid-value';
  }
  return undefined;
}

function optionalBoolean(
  record: Readonly<Record<string, unknown>>,
  key: string,
): ChartValuesRefusalReason | undefined {
  if (!hasOwn(record, key)) {
    return undefined;
  }
  return typeof record[key] === 'boolean' ? undefined : 'invalid-type';
}

function optionalInteger(
  record: Readonly<Record<string, unknown>>,
  key: string,
  minimum: number,
  maximum: number,
): ChartValuesRefusalReason | undefined {
  if (!hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'number') {
    return 'invalid-type';
  }
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    return 'invalid-value';
  }
  return undefined;
}

function optionalEnum(
  record: Readonly<Record<string, unknown>>,
  key: string,
  allowed: ReadonlySet<string>,
): ChartValuesRefusalReason | undefined {
  if (!hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== 'string') {
    return 'invalid-type';
  }
  return allowed.has(value) ? undefined : 'invalid-value';
}

function validateImage(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, IMAGE_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalString(value, 'repository', true) ??
    optionalString(value, 'tag', true) ??
    optionalEnum(value, 'pullPolicy', PULL_POLICIES)
  );
}

function validateService(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, SERVICE_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalEnum(value, 'type', SERVICE_TYPES) ??
    optionalInteger(value, 'port', 1, 65_535)
  );
}

function validateApi(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, API_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalString(value, 'host', true) ??
    optionalInteger(value, 'port', 1, 65_535) ??
    optionalBoolean(value, 'allowRemote')
  );
}

function validateWeb(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, WEB_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return optionalString(value, 'apiUrl', true);
}

function validatePersistence(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, PERSISTENCE_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalBoolean(value, 'enabled') ??
    optionalString(value, 'size', true) ??
    optionalString(value, 'storageClass', false)
  );
}

function validateServiceAccount(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, SERVICE_ACCOUNT_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalBoolean(value, 'create') ?? optionalString(value, 'name', false)
  );
}

function validateResourceQuantities(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, RESOURCE_QUANTITY_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  return (
    optionalString(value, 'cpu', false) ?? optionalString(value, 'memory', false)
  );
}

function validateResources(value: unknown): ChartValuesRefusalReason | undefined {
  if (!isPlainRecord(value)) {
    return 'invalid-type';
  }
  const keyFailure = checkAllowedKeys(value, RESOURCES_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }
  if (hasOwn(value, 'requests')) {
    const requestsFailure = validateResourceQuantities(value.requests);
    if (requestsFailure !== undefined) {
      return requestsFailure;
    }
  }
  if (hasOwn(value, 'limits')) {
    const limitsFailure = validateResourceQuantities(value.limits);
    if (limitsFailure !== undefined) {
      return limitsFailure;
    }
  }
  return undefined;
}

function validateRoot(record: Readonly<Record<string, unknown>>): ChartValuesRefusalReason | undefined {
  const keyFailure = checkAllowedKeys(record, ROOT_KEYS);
  if (keyFailure !== undefined) {
    return keyFailure;
  }

  const scalarFailure =
    optionalInteger(record, 'replicaCount', 0, 100) ??
    optionalString(record, 'stateDir', true);
  if (scalarFailure !== undefined) {
    return scalarFailure;
  }

  if (hasOwn(record, 'image')) {
    const failure = validateImage(record.image);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'service')) {
    const failure = validateService(record.service);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'api')) {
    const failure = validateApi(record.api);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'web')) {
    const failure = validateWeb(record.web);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'persistence')) {
    const failure = validatePersistence(record.persistence);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'serviceAccount')) {
    const failure = validateServiceAccount(record.serviceAccount);
    if (failure !== undefined) {
      return failure;
    }
  }
  if (hasOwn(record, 'resources')) {
    const failure = validateResources(record.resources);
    if (failure !== undefined) {
      return failure;
    }
  }
  return undefined;
}

/**
 * Validates self-host chart values after one bounded snapshot. The snapshot owns
 * all untrusted reads; this function only inspects its frozen plain-data copy.
 * Refusals carry a fixed reason and never include a key, value, or input path.
 */
export function validateChartValues(
  input: unknown,
  isProxy: IsProxy,
  limits?: Partial<PlainDataLimits>,
): ChartValuesValidationResult {
  const resolvedLimits = limits ?? CHART_VALUES_LIMITS;
  let detectorCalls = 0;
  let detectorThrew = false;

  // The shared snapshot checks its limits before the input. Preserve a detector
  // fault as `detector-threw` instead of letting the limits probe relabel it.
  const guardedIsProxy: IsProxy = (value) => {
    detectorCalls += 1;
    try {
      return isProxy(value);
    } catch (error) {
      detectorThrew = true;
      if (detectorCalls === 1) {
        return false;
      }
      throw error;
    }
  };

  const snapshot = snapshotPlainData(input, guardedIsProxy, resolvedLimits);
  if (detectorThrew) {
    return refusal('detector-threw');
  }
  if (!snapshot.ok) {
    return refusal(snapshot.reason);
  }
  if (!isPlainRecord(snapshot.value)) {
    return refusal('not-object');
  }

  const specialKeyFailure = findSpecialKey(snapshot.value);
  if (specialKeyFailure !== undefined) {
    return refusal(specialKeyFailure);
  }

  const failure = validateRoot(snapshot.value);
  if (failure !== undefined) {
    return refusal(failure);
  }
  return { ok: true, values: snapshot.value as ChartValues };
}
