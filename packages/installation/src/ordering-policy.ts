import { containsSecretShape } from '@fleet/shared';
import { hasUnknownKeys, isPlainRecord, readBoundedInteger, readOwnDataProperty } from './policy-read.js';
import {
  ORDERING_BANDS_KEYS,
  ORDERING_THROTTLE_KEYS,
  ORDERING_WEIGHTS_KEYS,
  PROJECT_ORDERING_KEYS,
} from './keys.js';
import type {
  OrderingMode,
  OrderingPolicySection,
  ProjectOrderingPolicy,
  ResolvedOrderingPolicySection,
  ResolvedProjectOrderingPolicy,
} from './types.js';

export { PROJECT_ORDERING_KEYS, ORDERING_WEIGHTS_KEYS, ORDERING_BANDS_KEYS, ORDERING_THROTTLE_KEYS };

export const ORDERING_MODES: readonly OrderingMode[] = Object.freeze(['off', 'shadow', 'live']);
export const ORDERING_MAX_PROJECTS = 64;
export const ORDERING_PROJECT_ID_MAX_LENGTH = 128;
export const ORDERING_BOUNDS = Object.freeze({
  staleAfterMinutes: Object.freeze({ min: 1, max: 1440 }),
  relief: Object.freeze({ min: 0, max: 100 }),
  criticalPath: Object.freeze({ min: 0, max: 100 }),
  unblocks: Object.freeze({ min: 0, max: 100 }),
  cost: Object.freeze({ min: 0, max: 100 }),
  age: Object.freeze({ min: 0, max: 100 }),
  reliefStep: Object.freeze({ min: 1, max: 100 }),
  criticalPathMinutes: Object.freeze({ min: 1, max: 1440 }),
  unblocksStep: Object.freeze({ min: 1, max: 100 }),
  costMinutes: Object.freeze({ min: 1, max: 1440 }),
  maxWavesPassedOver: Object.freeze({ min: 0, max: 100 }),
  slowPassSeconds: Object.freeze({ min: 1, max: 86400 }),
  gateQueueDepth: Object.freeze({ min: 1, max: 1000 }),
  maxStartsWhenThrottled: Object.freeze({ min: 1, max: 64 }),
});

type OrderingField = keyof typeof ORDERING_BOUNDS;
type OrderingBounds = Readonly<{ min: number; max: number }>;

export type OrderingPolicyRead =
  | { readonly ok: true; readonly policy: OrderingPolicySection; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] };

const FORBIDDEN_PROJECT_IDS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function freshDefaultProjectOrderingPolicy(): ResolvedProjectOrderingPolicy {
  return Object.freeze({
    mode: 'off',
    staleAfterMinutes: 60,
    weights: Object.freeze({ relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 }),
    bands: Object.freeze({
      reliefStep: 1,
      criticalPathMinutes: 15,
      unblocksStep: 1,
      costMinutes: 15,
      maxWavesPassedOver: 3,
    }),
    throttle: Object.freeze({ slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 }),
  });
}

/** Mode `off`, 60-minute staleness and unit weights: what a project resolves to when nothing is configured. */
export const DEFAULT_PROJECT_ORDERING_POLICY: ResolvedProjectOrderingPolicy = freshDefaultProjectOrderingPolicy();

function isOrderingMode(value: unknown): value is OrderingMode {
  return typeof value === 'string' && (ORDERING_MODES as readonly string[]).includes(value);
}

/** An integer within bounds; `-0` is refused even though it is an integer equal to 0. */
function readOrderingInteger(value: unknown, bounds: OrderingBounds): number | undefined {
  if (Object.is(value, -0)) {
    return undefined;
  }
  return readBoundedInteger(value, bounds);
}

function readProjectIdError(projectId: string): string | undefined {
  if (projectId.trim() === '' || projectId.length > ORDERING_PROJECT_ID_MAX_LENGTH) {
    return `policy.ordering: project id must be non-blank and at most ${ORDERING_PROJECT_ID_MAX_LENGTH} characters`;
  }
  if (FORBIDDEN_PROJECT_IDS.includes(projectId)) {
    return 'policy.ordering: project id is a reserved name';
  }
  if (containsSecretShape(projectId)) {
    return 'policy.ordering: project id is secret-shaped';
  }
  return undefined;
}

function readOrderingField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): number | undefined {
  const raw = readOwnDataProperty(record, key);
  if (raw === undefined) {
    return undefined;
  }
  const bounds = ORDERING_BOUNDS[key as OrderingField];
  const value = readOrderingInteger(raw, bounds);
  if (value === undefined) {
    errors.push(`${path}.${key}: must be an integer from ${bounds.min} to ${bounds.max}`);
  }
  return value;
}

function readNestedOrderingBlock(
  record: Record<string, unknown>,
  key: 'weights' | 'bands' | 'throttle',
  keys: readonly string[],
  path: string,
  errors: string[],
): Record<string, number> | undefined {
  const raw = readOwnDataProperty(record, key);
  if (raw === undefined) {
    return undefined;
  }
  const blockPath = `${path}.${key}`;
  if (!isPlainRecord(raw)) {
    errors.push(`${blockPath}: must be an object`);
    return undefined;
  }
  if (hasUnknownKeys(raw, keys)) {
    errors.push(`${blockPath}: unknown key`);
  }
  const block: Record<string, number> = {};
  for (const field of keys) {
    const value = readOrderingField(raw, field, blockPath, errors);
    if (value !== undefined) {
      block[field] = value;
    }
  }
  return block;
}

function readProjectOrderingPolicy(
  projectId: string,
  value: unknown,
  errors: string[],
  warnings: string[],
): ProjectOrderingPolicy | undefined {
  const path = `policy.ordering.${projectId}`;
  if (!isPlainRecord(value)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  if (hasUnknownKeys(value, PROJECT_ORDERING_KEYS)) {
    errors.push(`${path}: unknown key`);
  }
  const policy: { -readonly [K in keyof ProjectOrderingPolicy]: ProjectOrderingPolicy[K] } = {};
  if (Object.hasOwn(value, 'mode')) {
    const mode = readOwnDataProperty(value, 'mode');
    if (typeof mode !== 'string') {
      errors.push(`${path}.mode: must be a string`);
    } else {
      policy.mode = mode;
      if (!isOrderingMode(mode)) {
        warnings.push(`${path}.mode: unknown-mode`);
      }
    }
  }
  const staleAfterMinutes = readOrderingField(value, 'staleAfterMinutes', path, errors);
  if (staleAfterMinutes !== undefined) {
    policy.staleAfterMinutes = staleAfterMinutes;
  }
  const weights = readNestedOrderingBlock(value, 'weights', ORDERING_WEIGHTS_KEYS, path, errors);
  if (weights !== undefined) {
    policy.weights = weights;
  }
  const bands = readNestedOrderingBlock(value, 'bands', ORDERING_BANDS_KEYS, path, errors);
  if (bands !== undefined) {
    policy.bands = bands;
  }
  const throttle = readNestedOrderingBlock(value, 'throttle', ORDERING_THROTTLE_KEYS, path, errors);
  if (throttle !== undefined) {
    policy.throttle = throttle;
  }
  return policy;
}

/**
 * The v2 `policy.ordering` validator, keyed by project id. Never throws. Its errors and warnings are fixed
 * strings naming a path and a rule; a project id appears only when it is not secret-shaped and never a value.
 */
export function readOrderingPolicyBlock(value: unknown): OrderingPolicyRead {
  try {
    if (!isPlainRecord(value)) {
      return { ok: false, errors: ['policy.ordering: must be an object'] };
    }
    const projectIds = Object.keys(value);
    if (projectIds.length > ORDERING_MAX_PROJECTS) {
      return { ok: false, errors: [`policy.ordering: at most ${ORDERING_MAX_PROJECTS} projects`] };
    }
    const errors: string[] = [];
    const warnings: string[] = [];
    const policy: Record<string, ProjectOrderingPolicy> = {};
    for (const projectId of projectIds) {
      const idError = readProjectIdError(projectId);
      if (idError !== undefined) {
        errors.push(idError);
        continue;
      }
      const entry = readProjectOrderingPolicy(projectId, readOwnDataProperty(value, projectId), errors, warnings);
      if (entry !== undefined) {
        policy[projectId] = entry;
      }
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return { ok: true, policy, warnings };
  } catch {
    return { ok: false, errors: ['policy.ordering: must be an object'] };
  }
}

function resolveEntry(entry: ProjectOrderingPolicy): ResolvedProjectOrderingPolicy {
  const defaults = DEFAULT_PROJECT_ORDERING_POLICY;
  if (!isOrderingMode(entry.mode)) {
    return freshDefaultProjectOrderingPolicy();
  }
  return Object.freeze({
    mode: entry.mode,
    staleAfterMinutes: entry.staleAfterMinutes ?? defaults.staleAfterMinutes,
    weights: Object.freeze({
      relief: entry.weights?.relief ?? defaults.weights.relief,
      criticalPath: entry.weights?.criticalPath ?? defaults.weights.criticalPath,
      unblocks: entry.weights?.unblocks ?? defaults.weights.unblocks,
      cost: entry.weights?.cost ?? defaults.weights.cost,
      age: entry.weights?.age ?? defaults.weights.age,
    }),
    bands: Object.freeze({
      reliefStep: entry.bands?.reliefStep ?? defaults.bands.reliefStep,
      criticalPathMinutes: entry.bands?.criticalPathMinutes ?? defaults.bands.criticalPathMinutes,
      unblocksStep: entry.bands?.unblocksStep ?? defaults.bands.unblocksStep,
      costMinutes: entry.bands?.costMinutes ?? defaults.bands.costMinutes,
      maxWavesPassedOver: entry.bands?.maxWavesPassedOver ?? defaults.bands.maxWavesPassedOver,
    }),
    throttle: Object.freeze({
      slowPassSeconds: entry.throttle?.slowPassSeconds ?? defaults.throttle.slowPassSeconds,
      gateQueueDepth: entry.throttle?.gateQueueDepth ?? defaults.throttle.gateQueueDepth,
      maxStartsWhenThrottled: entry.throttle?.maxStartsWhenThrottled ?? defaults.throttle.maxStartsWhenThrottled,
    }),
  });
}

/**
 * The effective ordering policy for every configured project. An empty frozen map when the block is absent,
 * not an object, or malformed (fail-closed: nothing is ordered).
 */
export function resolveOrderingPolicy(policy: unknown): ResolvedOrderingPolicySection {
  try {
    if (!isPlainRecord(policy)) {
      return Object.freeze({});
    }
    const read = readOrderingPolicyBlock(readOwnDataProperty(policy, 'ordering'));
    if (!read.ok) {
      return Object.freeze({});
    }
    const resolved: Record<string, ResolvedProjectOrderingPolicy> = {};
    for (const projectId of Object.keys(read.policy)) {
      resolved[projectId] = resolveEntry(read.policy[projectId]);
    }
    return Object.freeze(resolved);
  } catch {
    return Object.freeze({});
  }
}

/**
 * The effective ordering policy for one project. `DEFAULT_PROJECT_ORDERING_POLICY` (mode `off`) when the block
 * is absent or malformed, the project is absent, or its `mode` is not a known mode.
 */
export function resolveProjectOrderingPolicy(policy: unknown, projectId: string): ResolvedProjectOrderingPolicy {
  try {
    if (!isPlainRecord(policy)) {
      return freshDefaultProjectOrderingPolicy();
    }
    const read = readOrderingPolicyBlock(readOwnDataProperty(policy, 'ordering'));
    if (!read.ok || !Object.hasOwn(read.policy, projectId)) {
      return freshDefaultProjectOrderingPolicy();
    }
    return resolveEntry(read.policy[projectId]);
  } catch {
    return freshDefaultProjectOrderingPolicy();
  }
}
