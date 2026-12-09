/**
 * The opt-in v2 `policy.ordering` block (WO3): one entry per project id, with a bounded parser and a
 * fail-closed resolver. Pure and deterministic: no model call, no I/O, no clock access. Every record is
 * read through its own data properties only, so a getter or a Proxy never runs, and nothing throws.
 * Errors and warnings are fixed strings naming a path and a rule, never a value.
 */

import { containsSecretShape } from '@fleet/shared';

import {
  ORDERING_BANDS_KEYS,
  ORDERING_THROTTLE_KEYS,
  ORDERING_WEIGHTS_KEYS,
  PROJECT_ORDERING_KEYS,
} from './keys.js';
import { hasUnknownKeys, isPlainRecord, readBoundedInteger, readOwnDataProperty } from './policy-read.js';
import type {
  OrderingMode,
  OrderingPolicySection,
  ProjectOrderingPolicy,
  ResolvedOrderingBandsPolicy,
  ResolvedOrderingPolicySection,
  ResolvedOrderingThrottlePolicy,
  ResolvedOrderingWeightsPolicy,
  ResolvedProjectOrderingPolicy,
} from './types.js';

export { ORDERING_BANDS_KEYS, ORDERING_THROTTLE_KEYS, ORDERING_WEIGHTS_KEYS, PROJECT_ORDERING_KEYS };

/** The modes an explicit `mode` string must name to count; anything else resolves to `off`. */
export const ORDERING_MODES: readonly OrderingMode[] = Object.freeze(['off', 'shadow', 'live']);

/** The largest number of projects one `policy.ordering` block may declare. */
export const ORDERING_MAX_PROJECTS = 64;

/** The largest project id this parser accepts, in characters. */
const MAX_PROJECT_ID_LENGTH = 128;

/** Inclusive bounds for every bounded integer field, grouped by field role. */
export const ORDERING_BOUNDS = Object.freeze({
  staleAfterMinutes: Object.freeze({ min: 1, max: 1440 }),
  weight: Object.freeze({ min: 0, max: 1000 }),
  bandStep: Object.freeze({ min: 0, max: 100 }),
  bandMinutes: Object.freeze({ min: 0, max: 1440 }),
  maxWavesPassedOver: Object.freeze({ min: 0, max: 100 }),
  slowPassSeconds: Object.freeze({ min: 0, max: 3600 }),
  gateQueueDepth: Object.freeze({ min: 0, max: 1000 }),
  maxStartsWhenThrottled: Object.freeze({ min: 0, max: 64 }),
});

/** Project ids no `policy.ordering` entry may use. */
const FORBIDDEN_PROJECT_IDS: readonly string[] = Object.freeze(['__proto__', 'constructor', 'prototype']);

export const DEFAULT_PROJECT_ORDERING_POLICY: ResolvedProjectOrderingPolicy = freshDefaultProjectOrderingPolicy();

export type OrderingPolicyRead =
  | { readonly ok: true; readonly policy: OrderingPolicySection; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] };

/** A bounded integer: finite, not `-0`, an integer within the inclusive bounds, else undefined. */
function readBoundedCount(value: unknown, bounds: Readonly<{ min: number; max: number }>): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    return undefined;
  }
  return readBoundedInteger(value, bounds);
}

/** A fresh, deeply frozen default: mode `off`, 60-minute staleness, unit weights and steps. */
function freshDefaultProjectOrderingPolicy(): ResolvedProjectOrderingPolicy {
  return deepFreezeProject({
    mode: 'off',
    staleAfterMinutes: 60,
    weights: { relief: 1, criticalPath: 1, unblocks: 1, cost: 1, age: 1 },
    bands: { reliefStep: 1, criticalPathMinutes: 15, unblocksStep: 1, costMinutes: 15, maxWavesPassedOver: 3 },
    throttle: { slowPassSeconds: 120, gateQueueDepth: 5, maxStartsWhenThrottled: 1 },
  });
}

function deepFreezeProject(policy: {
  mode: OrderingMode;
  staleAfterMinutes: number;
  weights: ResolvedOrderingWeightsPolicy;
  bands: ResolvedOrderingBandsPolicy;
  throttle: ResolvedOrderingThrottlePolicy;
}): ResolvedProjectOrderingPolicy {
  return Object.freeze({
    mode: policy.mode,
    staleAfterMinutes: policy.staleAfterMinutes,
    weights: Object.freeze({ ...policy.weights }),
    bands: Object.freeze({ ...policy.bands }),
    throttle: Object.freeze({ ...policy.throttle }),
  });
}

/** A project id the parser accepts: a bounded, non-blank, non-reserved, non-secret-shaped string. */
function isValidProjectId(projectId: string): boolean {
  if (projectId.length === 0 || projectId.length > MAX_PROJECT_ID_LENGTH) {
    return false;
  }
  if (projectId.trim().length === 0) {
    return false;
  }
  if (FORBIDDEN_PROJECT_IDS.includes(projectId)) {
    return false;
  }
  return !containsSecretShape(projectId);
}

/** Reads one bounded integer field, pushing a fixed error when present and invalid. */
function readBoundedField(
  entry: Record<string, unknown>,
  key: string,
  path: string,
  bounds: Readonly<{ min: number; max: number }>,
  errors: string[],
): number | undefined {
  const value = readOwnDataProperty(entry, key);
  if (value === undefined) {
    return undefined;
  }
  const bounded = readBoundedCount(value, bounds);
  if (bounded === undefined) {
    errors.push(`${path}: out of bounds`);
    return undefined;
  }
  return bounded;
}

/** Reads one sub-block of bounded integer fields; unknown keys or bad values push errors. */
function readBoundedSubBlock(
  entry: Record<string, unknown>,
  key: string,
  keys: readonly string[],
  boundByField: Readonly<Record<string, Readonly<{ min: number; max: number }>>>,
  errors: string[],
): void {
  const path = `policy.ordering.${key}`;
  const value = readOwnDataProperty(entry, key);
  if (value === undefined) {
    return;
  }
  if (!isPlainRecord(value)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  if (hasUnknownKeys(value, keys)) {
    errors.push(`${path}: unknown key`);
    return;
  }
  for (const field of keys) {
    readBoundedField(value, field, `${path}.${field}`, boundByField[field], errors);
  }
}

const WEIGHT_BOUNDS: Readonly<Record<string, Readonly<{ min: number; max: number }>>> = Object.freeze({
  relief: ORDERING_BOUNDS.weight,
  criticalPath: ORDERING_BOUNDS.weight,
  unblocks: ORDERING_BOUNDS.weight,
  cost: ORDERING_BOUNDS.weight,
  age: ORDERING_BOUNDS.weight,
});

const BAND_BOUNDS: Readonly<Record<string, Readonly<{ min: number; max: number }>>> = Object.freeze({
  reliefStep: ORDERING_BOUNDS.bandStep,
  criticalPathMinutes: ORDERING_BOUNDS.bandMinutes,
  unblocksStep: ORDERING_BOUNDS.bandStep,
  costMinutes: ORDERING_BOUNDS.bandMinutes,
  maxWavesPassedOver: ORDERING_BOUNDS.maxWavesPassedOver,
});

const THROTTLE_BOUNDS: Readonly<Record<string, Readonly<{ min: number; max: number }>>> = Object.freeze({
  slowPassSeconds: ORDERING_BOUNDS.slowPassSeconds,
  gateQueueDepth: ORDERING_BOUNDS.gateQueueDepth,
  maxStartsWhenThrottled: ORDERING_BOUNDS.maxStartsWhenThrottled,
});

/**
 * The v2 `policy.ordering` validator. Never throws. Its errors and warnings are fixed strings naming a
 * path and a rule, never a value; an unknown `mode` string is kept verbatim for round-tripping with one
 * warning that names the project id and the rule but never echoes the value.
 */
export function readOrderingPolicyBlock(value: unknown): OrderingPolicyRead {
  try {
    if (!isPlainRecord(value)) {
      return { ok: false, errors: ['policy.ordering: must be an object'] };
    }
    const errors: string[] = [];
    const warnings: string[] = [];
    const projectIds = Object.keys(value).filter((projectId) => readOwnDataProperty(value, projectId) !== undefined);
    if (projectIds.length > ORDERING_MAX_PROJECTS) {
      return { ok: false, errors: ['policy.ordering: at most 64 projects'] };
    }
    for (const projectId of projectIds) {
      if (FORBIDDEN_PROJECT_IDS.includes(projectId)) {
        errors.push('policy.ordering: project id is not allowed');
        continue;
      }
      if (!isValidProjectId(projectId)) {
        errors.push('policy.ordering: invalid project id');
        continue;
      }
      const entry = readOwnDataProperty(value, projectId);
      if (!isPlainRecord(entry)) {
        errors.push(`policy.ordering.${projectId}: must be an object`);
        continue;
      }
      if (hasUnknownKeys(entry, PROJECT_ORDERING_KEYS)) {
        errors.push(`policy.ordering.${projectId}: unknown key`);
      }
      const mode = readOwnDataProperty(entry, 'mode');
      if (mode !== undefined) {
        if (typeof mode !== 'string') {
          errors.push(`policy.ordering.${projectId}.mode: must be a string`);
        } else if (!ORDERING_MODES.includes(mode as OrderingMode)) {
          warnings.push(`policy.ordering.${projectId}.mode: unknown-mode`);
        }
      }
      readBoundedField(entry, 'staleAfterMinutes', `policy.ordering.${projectId}.staleAfterMinutes`, ORDERING_BOUNDS.staleAfterMinutes, errors);
      readBoundedSubBlock(entry, 'weights', ORDERING_WEIGHTS_KEYS, WEIGHT_BOUNDS, errors);
      readBoundedSubBlock(entry, 'bands', ORDERING_BANDS_KEYS, BAND_BOUNDS, errors);
      readBoundedSubBlock(entry, 'throttle', ORDERING_THROTTLE_KEYS, THROTTLE_BOUNDS, errors);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    const policy: Record<string, ProjectOrderingPolicy> = {};
    for (const projectId of projectIds) {
      const entry = readOwnDataProperty(value, projectId);
      if (!isPlainRecord(entry)) {
        continue;
      }
      const project: { -readonly [K in keyof ProjectOrderingPolicy]: ProjectOrderingPolicy[K] } = {};
      const mode = readOwnDataProperty(entry, 'mode');
      if (mode !== undefined && typeof mode === 'string') {
        project.mode = mode;
      }
      const staleAfterMinutes = readBoundedCount(readOwnDataProperty(entry, 'staleAfterMinutes'), ORDERING_BOUNDS.staleAfterMinutes);
      if (staleAfterMinutes !== undefined) {
        project.staleAfterMinutes = staleAfterMinutes;
      }
      const weights = copyBoundedSubBlock(entry, 'weights', ORDERING_WEIGHTS_KEYS, WEIGHT_BOUNDS);
      if (weights !== undefined) {
        project.weights = weights;
      }
      const bands = copyBoundedSubBlock(entry, 'bands', ORDERING_BANDS_KEYS, BAND_BOUNDS);
      if (bands !== undefined) {
        project.bands = bands;
      }
      const throttle = copyBoundedSubBlock(entry, 'throttle', ORDERING_THROTTLE_KEYS, THROTTLE_BOUNDS);
      if (throttle !== undefined) {
        project.throttle = throttle;
      }
      policy[projectId] = project;
    }
    return { ok: true, policy, warnings };
  } catch {
    return { ok: false, errors: ['policy.ordering: must be an object'] };
  }
}

/** Copies a validated sub-block's own bounded fields, or undefined when absent or not a plain record. */
function copyBoundedSubBlock(
  entry: Record<string, unknown>,
  key: string,
  keys: readonly string[],
  boundByField: Readonly<Record<string, Readonly<{ min: number; max: number }>>>,
): Record<string, number> | undefined {
  const value = readOwnDataProperty(entry, key);
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  for (const field of keys) {
    const bounded = readBoundedCount(readOwnDataProperty(value, field), boundByField[field]);
    if (bounded !== undefined) {
      out[field] = bounded;
    }
  }
  return out;
}

/**
 * The effective `policy.ordering` section. Never throws. An absent or malformed block yields an empty
 * frozen map; each present project resolves through `resolveProjectOrderingPolicy`.
 */
export function resolveOrderingPolicy(policy: unknown): ResolvedOrderingPolicySection {
  try {
    if (!isPlainRecord(policy)) {
      return Object.freeze({});
    }
    const ordering = readOwnDataProperty(policy, 'ordering');
    const read = readOrderingPolicyBlock(ordering);
    if (!read.ok) {
      return Object.freeze({});
    }
    const out: Record<string, ResolvedProjectOrderingPolicy> = {};
    if (isPlainRecord(ordering)) {
      for (const projectId of Object.keys(read.policy)) {
        try {
          const resolved = resolveProjectEntry(readOwnDataProperty(ordering, projectId));
          if (resolved !== undefined) {
            out[projectId] = resolved;
          }
        } catch {
          // One hostile entry drops itself, not the whole section.
        }
      }
    }
    return Object.freeze(out);
  } catch {
    // A Proxy whose prototype or ownKeys trap throws still resolves, never throws.
    return Object.freeze({});
  }
}

/** Reads one bounded field for the resolver, falling back to the default when absent or invalid. */
function resolveField(value: unknown, bounds: Readonly<{ min: number; max: number }>, fallback: number): number {
  const bounded = readBoundedCount(value, bounds);
  return bounded === undefined ? fallback : bounded;
}

/** Resolves one bounded sub-field from a plain-record parent, or the fallback when absent or invalid. */
function resolveSubField(parent: unknown, field: string, bounds: Readonly<{ min: number; max: number }>, fallback: number): number {
  if (!isPlainRecord(parent)) {
    return fallback;
  }
  return resolveField(readOwnDataProperty(parent, field), bounds, fallback);
}

/** Resolves one raw project entry; a malformed entry resolves fail-closed to the default. */
function resolveProjectEntry(entry: unknown): ResolvedProjectOrderingPolicy | undefined {
  if (!isPlainRecord(entry)) {
    return entry === undefined ? undefined : freshDefaultProjectOrderingPolicy();
  }
  // An unknown key or an invalid `staleAfterMinutes` makes the whole entry malformed: fail closed.
  if (hasUnknownKeys(entry, PROJECT_ORDERING_KEYS)) {
    return freshDefaultProjectOrderingPolicy();
  }
  const staleAfterMinutes = readOwnDataProperty(entry, 'staleAfterMinutes');
  if (staleAfterMinutes !== undefined && readBoundedCount(staleAfterMinutes, ORDERING_BOUNDS.staleAfterMinutes) === undefined) {
    return freshDefaultProjectOrderingPolicy();
  }
  const hasInvalidSubBlock =
    isInvalidSubBlock(entry, 'weights', ORDERING_WEIGHTS_KEYS, WEIGHT_BOUNDS) ||
    isInvalidSubBlock(entry, 'bands', ORDERING_BANDS_KEYS, BAND_BOUNDS) ||
    isInvalidSubBlock(entry, 'throttle', ORDERING_THROTTLE_KEYS, THROTTLE_BOUNDS);
  if (hasInvalidSubBlock) {
    return freshDefaultProjectOrderingPolicy();
  }
  const defaultPolicy = DEFAULT_PROJECT_ORDERING_POLICY;
  const mode = readOwnDataProperty(entry, 'mode');
  const resolvedMode: OrderingMode =
    typeof mode === 'string' && ORDERING_MODES.includes(mode as OrderingMode) ? (mode as OrderingMode) : 'off';
  const weights = readOwnDataProperty(entry, 'weights');
  const bands = readOwnDataProperty(entry, 'bands');
  const throttle = readOwnDataProperty(entry, 'throttle');
  return deepFreezeProject({
    mode: resolvedMode,
    staleAfterMinutes: resolveField(readOwnDataProperty(entry, 'staleAfterMinutes'), ORDERING_BOUNDS.staleAfterMinutes, defaultPolicy.staleAfterMinutes),
    weights: {
      relief: resolveSubField(weights, 'relief', ORDERING_BOUNDS.weight, defaultPolicy.weights.relief),
      criticalPath: resolveSubField(weights, 'criticalPath', ORDERING_BOUNDS.weight, defaultPolicy.weights.criticalPath),
      unblocks: resolveSubField(weights, 'unblocks', ORDERING_BOUNDS.weight, defaultPolicy.weights.unblocks),
      cost: resolveSubField(weights, 'cost', ORDERING_BOUNDS.weight, defaultPolicy.weights.cost),
      age: resolveSubField(weights, 'age', ORDERING_BOUNDS.weight, defaultPolicy.weights.age),
    },
    bands: {
      reliefStep: resolveSubField(bands, 'reliefStep', ORDERING_BOUNDS.bandStep, defaultPolicy.bands.reliefStep),
      criticalPathMinutes: resolveSubField(bands, 'criticalPathMinutes', ORDERING_BOUNDS.bandMinutes, defaultPolicy.bands.criticalPathMinutes),
      unblocksStep: resolveSubField(bands, 'unblocksStep', ORDERING_BOUNDS.bandStep, defaultPolicy.bands.unblocksStep),
      costMinutes: resolveSubField(bands, 'costMinutes', ORDERING_BOUNDS.bandMinutes, defaultPolicy.bands.costMinutes),
      maxWavesPassedOver: resolveSubField(bands, 'maxWavesPassedOver', ORDERING_BOUNDS.maxWavesPassedOver, defaultPolicy.bands.maxWavesPassedOver),
    },
    throttle: {
      slowPassSeconds: resolveSubField(throttle, 'slowPassSeconds', ORDERING_BOUNDS.slowPassSeconds, defaultPolicy.throttle.slowPassSeconds),
      gateQueueDepth: resolveSubField(throttle, 'gateQueueDepth', ORDERING_BOUNDS.gateQueueDepth, defaultPolicy.throttle.gateQueueDepth),
      maxStartsWhenThrottled: resolveSubField(throttle, 'maxStartsWhenThrottled', ORDERING_BOUNDS.maxStartsWhenThrottled, defaultPolicy.throttle.maxStartsWhenThrottled),
    },
  });
}

/** True when a sub-block is present but not a plain record or names an unknown key or a bad value. */
function isInvalidSubBlock(
  entry: Record<string, unknown>,
  key: string,
  keys: readonly string[],
  boundByField: Readonly<Record<string, Readonly<{ min: number; max: number }>>>,
): boolean {
  const value = readOwnDataProperty(entry, key);
  if (value === undefined) {
    return false;
  }
  if (!isPlainRecord(value)) {
    return true;
  }
  if (hasUnknownKeys(value, keys)) {
    return true;
  }
  for (const field of keys) {
    const raw = readOwnDataProperty(value, field);
    if (raw !== undefined && readBoundedCount(raw, boundByField[field]) === undefined) {
      return true;
    }
  }
  return false;
}

/**
 * The effective ordering policy for one project (WO3). Never throws. An absent block, an absent
 * project, a malformed entry, or an unknown `mode` resolves fail-closed to
 * `DEFAULT_PROJECT_ORDERING_POLICY` (`mode: 'off'`).
 */
export function resolveProjectOrderingPolicy(policy: unknown, projectId: string): ResolvedProjectOrderingPolicy {
  try {
    if (!isPlainRecord(policy)) {
      return freshDefaultProjectOrderingPolicy();
    }
    const ordering = readOwnDataProperty(policy, 'ordering');
    if (!isPlainRecord(ordering)) {
      return freshDefaultProjectOrderingPolicy();
    }
    // The whole block must be valid, not just the requested entry: a malformed block or one over
    // `ORDERING_MAX_PROJECTS` fails closed to the default, even when the target entry looks valid.
    const read = readOrderingPolicyBlock(ordering);
    if (!read.ok) {
      return freshDefaultProjectOrderingPolicy();
    }
    const resolved = resolveProjectEntry(readOwnDataProperty(ordering, projectId));
    return resolved === undefined ? freshDefaultProjectOrderingPolicy() : resolved;
  } catch {
    // A Proxy whose prototype or ownKeys trap throws still resolves, never throws.
    return freshDefaultProjectOrderingPolicy();
  }
}
