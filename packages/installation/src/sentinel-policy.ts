import { containsSecretShape } from '@fleet/shared';

import { hasUnknownKeys, isPlainRecord, readBoundedInteger, readOwnDataProperty } from './policy-read.js';
import { SENTINEL_INVARIANTS_KEYS, SENTINEL_POLICY_KEYS } from './keys.js';
import type {
  ResolvedSentinelInvariantsPolicy,
  ResolvedSentinelPolicy,
  SentinelInvariantsPolicy,
  SentinelPolicy,
} from './types.js';

export { SENTINEL_INVARIANTS_KEYS, SENTINEL_POLICY_KEYS };

// ---------------------------------------------------------------------------
// policy.sentinel (invariant checks)
// ---------------------------------------------------------------------------

/** Inclusive bounds of every `policy.sentinel.invariants` field. */
export const SENTINEL_INVARIANTS_BOUNDS = Object.freeze({
  gatingStallMinutes: Object.freeze({ min: 1, max: 1440 }),
  gatingStallMinCount: Object.freeze({ min: 1, max: 1000 }),
  worktreeMargin: Object.freeze({ min: 0, max: 1000 }),
  creditMinUsd: Object.freeze({ min: 0, max: 1_000_000 }),
  seatErrorRateMax: Object.freeze({ min: 0, max: 1 }),
  driverRestartWindow: Object.freeze({ min: 1, max: 1440 }),
  driverLeaseLapseMinutes: Object.freeze({ min: 1, max: 1440 }),
  seatMinSample: Object.freeze({ min: 1, max: 1000 }),
  missingJobGraceMinutes: Object.freeze({ min: 0, max: 60 }),
  slowPassP50Seconds: Object.freeze({ min: 1, max: 86_400 }),
  slowPassMaxSeconds: Object.freeze({ min: 1, max: 86_400 }),
  slowPassWindow: Object.freeze({ min: 1, max: 32 }),
  blindAfterRuns: Object.freeze({ min: 2, max: 64 }),
  doctorUnchangedDebounceMinutes: Object.freeze({ min: 30, max: 1440 }),
  minFreeDiskGiB: Object.freeze({ min: 0, max: 1_000_000 }),
});

/** At most this many roots are read from `minFreeDiskGiB`. */
export const SENTINEL_MIN_FREE_DISK_ROOTS_MAX = 32;
const SENTINEL_ROOT_PATH_MAX_LENGTH = 256;

export const DEFAULT_SENTINEL_INVARIANTS_POLICY: ResolvedSentinelInvariantsPolicy = Object.freeze({
  gatingStallMinutes: 30,
  gatingStallMinCount: 5,
  worktreeMargin: 2,
  minFreeDiskGiB: Object.freeze({}),
  creditMinUsd: 5,
  seatErrorRateMax: 0.5,
  driverRestartWindow: 60,
  driverLeaseLapseMinutes: 15,
  seatMinSample: 10,
  missingJobGraceMinutes: 2,
  slowPassP50Seconds: 120,
  slowPassMaxSeconds: 900,
  slowPassWindow: 10,
  blindAfterRuns: 6,
  doctorUnchangedDebounceMinutes: 360,
});

export const DEFAULT_SENTINEL_POLICY: ResolvedSentinelPolicy = Object.freeze({
  invariants: DEFAULT_SENTINEL_INVARIANTS_POLICY,
});

export type SentinelPolicyRead =
  | { readonly ok: true; readonly policy: SentinelPolicy }
  | { readonly ok: false; readonly errors: readonly string[] };

function readBoundedFinite(value: unknown, bounds: Readonly<{ min: number; max: number }>): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    return undefined;
  }
  return value >= bounds.min && value <= bounds.max ? value : undefined;
}

function isSafeSentinelRoot(path: string): boolean {
  if (path.length === 0 || path.length > SENTINEL_ROOT_PATH_MAX_LENGTH || !path.startsWith('/')) {
    return false;
  }
  if (path.includes('\0') || path.includes('\\')) {
    return false;
  }
  if (path.split('/').includes('..')) {
    return false;
  }
  return !containsSecretShape(path);
}

/** A plain record of at most 32 safe absolute roots mapped to bounded finite numbers, else undefined. */
function readMinFreeDiskGiB(value: unknown): Readonly<Record<string, number>> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  let count = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    count += 1;
    if (count > SENTINEL_MIN_FREE_DISK_ROOTS_MAX) {
      return undefined;
    }
  }
  const out: Record<string, number> = {};
  for (const key of Object.keys(value)) {
    if (!isSafeSentinelRoot(key)) {
      return undefined;
    }
    const number = readBoundedFinite(readOwnDataProperty(value, key), SENTINEL_INVARIANTS_BOUNDS.minFreeDiskGiB);
    if (number === undefined) {
      return undefined;
    }
    Object.defineProperty(out, key, { value: number, enumerable: true, writable: true, configurable: true });
  }
  return Object.freeze(out);
}

function readSentinelInvariantsBlock(value: unknown): SentinelInvariantsPolicy | readonly string[] {
  if (!isPlainRecord(value)) {
    return ['policy.sentinel.invariants: must be an object'];
  }
  const errors: string[] = [];
  if (hasUnknownKeys(value, SENTINEL_INVARIANTS_KEYS)) {
    errors.push('policy.sentinel.invariants: unknown key');
  }
  const out: { -readonly [K in keyof SentinelInvariantsPolicy]: SentinelInvariantsPolicy[K] } = {};
  const integerFields = [
    'gatingStallMinutes',
    'gatingStallMinCount',
    'worktreeMargin',
    'driverRestartWindow',
    'driverLeaseLapseMinutes',
    'seatMinSample',
    'missingJobGraceMinutes',
    'slowPassP50Seconds',
    'slowPassMaxSeconds',
    'slowPassWindow',
    'blindAfterRuns',
    'doctorUnchangedDebounceMinutes',
  ] as const;
  for (const field of integerFields) {
    const raw = readOwnDataProperty(value, field);
    if (raw === undefined) {
      continue;
    }
    const number = readBoundedInteger(raw, SENTINEL_INVARIANTS_BOUNDS[field]);
    if (number === undefined) {
      errors.push(`policy.sentinel.invariants.${field}: must be an integer from ${SENTINEL_INVARIANTS_BOUNDS[field].min} to ${SENTINEL_INVARIANTS_BOUNDS[field].max}`);
    } else {
      out[field] = number;
    }
  }
  const finiteFields = ['creditMinUsd', 'seatErrorRateMax'] as const;
  for (const field of finiteFields) {
    const raw = readOwnDataProperty(value, field);
    if (raw === undefined) {
      continue;
    }
    const number = readBoundedFinite(raw, SENTINEL_INVARIANTS_BOUNDS[field]);
    if (number === undefined) {
      errors.push(`policy.sentinel.invariants.${field}: must be a number from ${SENTINEL_INVARIANTS_BOUNDS[field].min} to ${SENTINEL_INVARIANTS_BOUNDS[field].max}`);
    } else {
      out[field] = number;
    }
  }
  const disk = readOwnDataProperty(value, 'minFreeDiskGiB');
  if (disk !== undefined) {
    const read = readMinFreeDiskGiB(disk);
    if (read === undefined) {
      errors.push('policy.sentinel.invariants.minFreeDiskGiB: must map at most 32 safe absolute root paths to numbers from 0 to 1000000');
    } else {
      out.minFreeDiskGiB = read;
    }
  }
  return errors.length > 0 ? errors : out;
}

/**
 * The v2 `policy.sentinel` validator. Pure, never throws, reads only own data properties (a getter never
 * runs), and its errors are fixed strings naming a path and a rule, never a value.
 */
export function readSentinelPolicyBlock(value: unknown): SentinelPolicyRead {
  try {
    if (!isPlainRecord(value)) {
      return { ok: false, errors: ['policy.sentinel: must be an object'] };
    }
    if (hasUnknownKeys(value, SENTINEL_POLICY_KEYS)) {
      return { ok: false, errors: ['policy.sentinel: unknown key'] };
    }
    const invariants = readOwnDataProperty(value, 'invariants');
    if (invariants === undefined) {
      return { ok: true, policy: {} };
    }
    const read = readSentinelInvariantsBlock(invariants);
    if (Array.isArray(read)) {
      return { ok: false, errors: read as readonly string[] };
    }
    return { ok: true, policy: { invariants: read as SentinelInvariantsPolicy } };
  } catch {
    return { ok: false, errors: ['policy.sentinel: must be an object'] };
  }
}

function freshDefaultSentinelPolicy(): ResolvedSentinelPolicy {
  return Object.freeze({
    invariants: Object.freeze({
      ...DEFAULT_SENTINEL_INVARIANTS_POLICY,
      minFreeDiskGiB: Object.freeze({}),
    }),
  });
}

/**
 * The effective sentinel policy: the file's values with absent fields defaulted, or the whole default when
 * the block is absent or malformed. A fresh, deeply frozen object.
 */
export function resolveSentinelPolicy(policy: unknown): ResolvedSentinelPolicy {
  try {
    if (!isPlainRecord(policy) || !Object.hasOwn(policy, 'sentinel')) {
      return freshDefaultSentinelPolicy();
    }
    const read = readSentinelPolicyBlock(readOwnDataProperty(policy, 'sentinel'));
    if (!read.ok) {
      return freshDefaultSentinelPolicy();
    }
    const block = read.policy.invariants ?? {};
    const defaults = DEFAULT_SENTINEL_INVARIANTS_POLICY;
    return Object.freeze({
      invariants: Object.freeze({
        gatingStallMinutes: block.gatingStallMinutes ?? defaults.gatingStallMinutes,
        gatingStallMinCount: block.gatingStallMinCount ?? defaults.gatingStallMinCount,
        worktreeMargin: block.worktreeMargin ?? defaults.worktreeMargin,
        minFreeDiskGiB: Object.freeze({ ...(block.minFreeDiskGiB ?? {}) }),
        creditMinUsd: block.creditMinUsd ?? defaults.creditMinUsd,
        seatErrorRateMax: block.seatErrorRateMax ?? defaults.seatErrorRateMax,
        driverRestartWindow: block.driverRestartWindow ?? defaults.driverRestartWindow,
        driverLeaseLapseMinutes: block.driverLeaseLapseMinutes ?? defaults.driverLeaseLapseMinutes,
        seatMinSample: block.seatMinSample ?? defaults.seatMinSample,
        missingJobGraceMinutes: block.missingJobGraceMinutes ?? defaults.missingJobGraceMinutes,
        slowPassP50Seconds: block.slowPassP50Seconds ?? defaults.slowPassP50Seconds,
        slowPassMaxSeconds: block.slowPassMaxSeconds ?? defaults.slowPassMaxSeconds,
        slowPassWindow: block.slowPassWindow ?? defaults.slowPassWindow,
        blindAfterRuns: block.blindAfterRuns ?? defaults.blindAfterRuns,
        doctorUnchangedDebounceMinutes: block.doctorUnchangedDebounceMinutes ?? defaults.doctorUnchangedDebounceMinutes,
      }),
    });
  } catch {
    return freshDefaultSentinelPolicy();
  }
}
