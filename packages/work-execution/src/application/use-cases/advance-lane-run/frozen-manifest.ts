/** Frozen brief manifest readers shared by AdvanceLaneRunUseCase's acts and the class (AL-1). */
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import { conductedRunnerOf } from './conducted-host.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';

/**
 * A conducted attempt's frozen brief manifest read with its digest verified
 * (SEC-5b): `verified` carries the manifest; `absent` means there is nothing
 * to read (no recorded brief package path, or no manifest reader on the
 * port); `unverified` means the read was made and failed to verify — no or
 * empty recorded digest, no brief reader, no recorded host, a null or
 * throwing read, a digest mismatch, or non-object JSON. Callers fail closed
 * on everything but `verified`.
 */
export type FrozenManifestRead =
  | { readonly kind: 'verified'; readonly manifest: Record<string, unknown> }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unverified' };

/**
 * A conducted attempt's frozen brief read with its digest verified (SEC-3b):
 * like `FrozenManifestRead`, but `verified` also carries the exact prose bytes
 * and the raw manifest bytes the digest covered, so a caller needs only this
 * one read for both the manifest's required checks and the brief text and
 * manifest handed to a reviewer for digest binding (BL04).
 */
export type FrozenBriefRead =
  | { readonly kind: 'verified'; readonly prose: string; readonly manifestRaw: string; readonly manifest: Record<string, unknown> }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unverified' };

/** `name` of the error an artifact adapter throws for a recorded host the installation cannot resolve. */
export const UNRESOLVABLE_HOST_ERROR_NAME = 'UnresolvableRecordedHostError';

export type FrozenBriefArtifactPort = Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'>;

function hasNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseManifestObject(manifestRaw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * The classified read of a frozen brief: `verified` carries the bytes the
 * digest covered; `absent` means nothing is recorded to read; `manifest-unreadable`
 * means a read threw or returned null (transient: the same read may succeed
 * later); `digest-mismatch` means both reads returned strings whose digest is
 * not the recorded one (permanent); `other` is every remaining failure.
 */
type ClassifiedBriefRead =
  | { readonly kind: 'verified'; readonly prose: string; readonly manifestRaw: string; readonly manifest: Record<string, unknown> }
  | { readonly kind: 'absent' }
  | { readonly kind: 'manifest-unreadable'; readonly cause: 'threw' | 'null'; readonly unresolvableHost?: true }
  | { readonly kind: 'digest-mismatch' }
  | { readonly kind: 'other' };

async function classifyFrozenBriefAtHost(
  attempt: AttemptRecord,
  artifactPort: FrozenBriefArtifactPort | undefined,
  recordedHost: AttemptRunnerRecord | null,
  computeDigest: (content: string) => string,
): Promise<ClassifiedBriefRead> {
  // Fail closed: a missing or empty brief path (the exact no-trim test of
  // today, so a whitespace-only path is attempted and fails unverified, never
  // skipped as absent), or a port without the manifest reader, reads "absent"
  // — there is nothing recorded to read.
  if (
    typeof attempt.briefPackagePath !== 'string' ||
    attempt.briefPackagePath.length === 0 ||
    artifactPort?.readBriefManifest === undefined
  ) {
    return { kind: 'absent' };
  }
  if (!hasNonEmptyText(attempt.briefDigest) || artifactPort.readBriefFile === undefined) {
    return { kind: 'other' };
  }
  let prose: string | null;
  let manifestRaw: string | null;
  try {
    prose = await artifactPort.readBriefFile(attempt.worktreePath, attempt.briefPackagePath, recordedHost);
    manifestRaw = await artifactPort.readBriefManifest(
      attempt.worktreePath,
      attempt.briefPackagePath.replace(/\.md$/, '-manifest.json'),
      recordedHost,
    );
  } catch (error) {
    // The class stays `manifest-unreadable` for every caller (collect journals
    // it unchanged); the flag only lets the dispatch retry tell an
    // unresolvable recorded host (permanent) from a read failure on a known host.
    return error instanceof Error && error.name === UNRESOLVABLE_HOST_ERROR_NAME
      ? { kind: 'manifest-unreadable', cause: 'threw', unresolvableHost: true }
      : { kind: 'manifest-unreadable', cause: 'threw' };
  }
  if (prose === null || manifestRaw === null) {
    return { kind: 'manifest-unreadable', cause: 'null' };
  }
  if (computeDigest(prose + '\n' + manifestRaw) !== attempt.briefDigest) {
    return { kind: 'digest-mismatch' };
  }
  const manifest = parseManifestObject(manifestRaw);
  if (manifest === null) {
    return { kind: 'other' };
  }
  // BL04: the raw manifest bytes travel with the prose so the caller can bind
  // the brief text to the frozen package digest without a second read.
  return { kind: 'verified', prose, manifestRaw, manifest };
}

/**
 * Reads an attempt's frozen brief (prose and `-manifest.json` sibling) through
 * the supplied `recordedHost` and verifies `computeDigest(prose + '\n' +
 * manifestRaw) === attempt.briefDigest` before parsing the manifest object
 * (SEC-5b-3). Shared by conducted readers (after `conductedRunnerOf`) and
 * `resolveImplementerSeat` (which passes `attempt.runner ?? null`).
 */
export async function readFrozenBriefAtHostVerified(
  attempt: AttemptRecord,
  artifactPort: FrozenBriefArtifactPort | undefined,
  recordedHost: AttemptRunnerRecord | null,
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<FrozenBriefRead> {
  const read = await classifyFrozenBriefAtHost(attempt, artifactPort, recordedHost, computeDigest);
  if (read.kind === 'verified') {
    return read;
  }
  return read.kind === 'absent' ? { kind: 'absent' } : { kind: 'unverified' };
}

/**
 * The classification of a conducted attempt's frozen manifest read for the
 * collect step. `manifest-unreadable` (a read threw, or returned null, which
 * an ssh exit 255 does) is transient: the same read may succeed later.
 * `digest-mismatch` (both reads returned strings whose digest is not the
 * recorded one) is permanent. `other` covers every remaining failure
 * (nothing recorded to read, no reader, no digest, no recorded host, a
 * manifest that is not a JSON object). The digest check is the same compare
 * as the verified readers. Never throws.
 */
export type CollectManifestClassification =
  | { readonly kind: 'verified'; readonly manifest: Record<string, unknown> }
  | { readonly kind: 'manifest-unreadable'; readonly cause: 'threw' | 'null'; readonly unresolvableHost?: true }
  | { readonly kind: 'digest-mismatch' }
  | { readonly kind: 'other' };

export async function classifyCollectManifestRead(
  attempt: AttemptRecord,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'],
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<CollectManifestClassification> {
  try {
    if (
      typeof attempt.briefPackagePath !== 'string' ||
      attempt.briefPackagePath.length === 0 ||
      artifactPort.readBriefManifest === undefined ||
      !hasNonEmptyText(attempt.briefDigest) ||
      artifactPort.readBriefFile === undefined
    ) {
      return { kind: 'other' };
    }
    const recordedHost = conductedRunnerOf(attempt);
    if (recordedHost === null) {
      return { kind: 'other' };
    }
    const read = await classifyFrozenBriefAtHost(attempt, artifactPort, recordedHost, computeDigest);
    switch (read.kind) {
      case 'verified':
        return { kind: 'verified', manifest: read.manifest };
      case 'manifest-unreadable':
        return read.unresolvableHost === true
          ? { kind: 'manifest-unreadable', cause: read.cause, unresolvableHost: true }
          : { kind: 'manifest-unreadable', cause: read.cause };
      case 'digest-mismatch':
        return { kind: 'digest-mismatch' };
      default:
        return { kind: 'other' };
    }
  } catch {
    return { kind: 'other' };
  }
}

/**
 * The bound on dispatch waits for an unreadable frozen manifest (two passes, then park). Two waits
 * span the driver's default pass cadence, drive-runs.sh:21 (SLEEP=${FLEET_DRIVE_SLEEP:-20}), so a
 * transient ssh failure has about two sleeps to clear before the park.
 */
export const FROZEN_MANIFEST_UNREADABLE_MAX_RETRIES = 2;

/** The execution-journal detail of one counted wait for an unreadable frozen manifest. */
export const FROZEN_MANIFEST_UNREADABLE_DETAIL = 'frozen-manifest-unreadable';

const RETRY_ENTRIES_LIMITS = {
  maxDepth: 4,
  maxKeys: 32,
  maxArrayLength: 4096,
  maxNodes: 65536,
  maxStringLength: 65536,
} as const;

/**
 * Whether an unreadable frozen manifest may wait one more pass. Counts the
 * journalled waits (`refused` entries of `action` carrying
 * `FROZEN_MANIFEST_UNREADABLE_DETAIL`, under `idPrefix` when given) in a
 * journal list read ONCE through `snapshotPlainData`. A list that is not a
 * plain array, or a count already at the bound, answers `park`. Never throws.
 */
export function frozenManifestUnreadableRetryOf(
  entries: unknown,
  action: 'dispatch' | 'collect',
  isProxy: IsProxy,
  idPrefix?: string,
): { readonly kind: 'wait'; readonly count: number } | { readonly kind: 'park' } {
  try {
    const snapshot = snapshotPlainData(entries, isProxy, RETRY_ENTRIES_LIMITS);
    if (!snapshot.ok || !Array.isArray(snapshot.value)) {
      return { kind: 'park' };
    }
    let count = 0;
    for (const entry of snapshot.value as readonly unknown[]) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (
        record.action === action &&
        record.status === 'refused' &&
        record.detail === FROZEN_MANIFEST_UNREADABLE_DETAIL &&
        (idPrefix === undefined || (typeof record.id === 'string' && record.id.startsWith(idPrefix)))
      ) {
        count += 1;
      }
    }
    return count >= FROZEN_MANIFEST_UNREADABLE_MAX_RETRIES ? { kind: 'park' } : { kind: 'wait', count };
  } catch {
    return { kind: 'park' };
  }
}

/** CB26: the detail of a journalled refusal of an already-spent intent key. */
export const INTENT_KEY_SPENT_DETAIL = 'intent-key-spent';
/** CB26: the detail of the marker that ends a run of consecutive duplicate-key refusals of one key. */
export const INTENT_KEY_SPENT_RESET_DETAIL = 'intent-key-spent-reset';
/** CB26: consecutive duplicate-key refusals of one key after which the run parks. */
export const INTENT_KEY_SPENT_MAX_REFUSALS = 3;

/** CB26: the journalled refusals of one key: all of them, and those since the last reset marker. */
export interface IntentKeySpentCount {
  readonly total: number;
  readonly sinceReset: number;
}

/**
 * CB26: counts the duplicate-key refusals of the intent key behind `idPrefix`
 * in a journal list read ONCE through `snapshotPlainData`. A refusal id ends in
 * its ordinal; a reset marker (`<prefix>reset:<total at reset>`) ends the run
 * of consecutive refusals, so `sinceReset` counts only refusals with an
 * ordinal above the highest marker. Fails closed: an unreadable list answers
 * the bound, so the run parks on its first refusal rather than looping.
 * Never throws.
 */
export function intentKeySpentCountOf(entries: unknown, isProxy: IsProxy, idPrefix: string): IntentKeySpentCount {
  const closed: IntentKeySpentCount = { total: INTENT_KEY_SPENT_MAX_REFUSALS, sinceReset: INTENT_KEY_SPENT_MAX_REFUSALS };
  try {
    const snapshot = snapshotPlainData(entries, isProxy, RETRY_ENTRIES_LIMITS);
    if (!snapshot.ok || !Array.isArray(snapshot.value)) {
      return closed;
    }
    let total = 0;
    let lastReset = 0;
    const resetPrefix = `${idPrefix}reset:`;
    for (const entry of snapshot.value as readonly unknown[]) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== 'string' || !record.id.startsWith(idPrefix)) {
        continue;
      }
      if (record.detail === INTENT_KEY_SPENT_DETAIL) {
        total += 1;
      } else if (record.detail === INTENT_KEY_SPENT_RESET_DETAIL && record.id.startsWith(resetPrefix)) {
        const at = Number(record.id.slice(resetPrefix.length));
        if (Number.isSafeInteger(at) && at > lastReset) {
          lastReset = at;
        }
      }
    }
    return { total, sinceReset: Math.max(0, total - lastReset) };
  } catch {
    return closed;
  }
}

/**
 * Host-parameterized sibling of `readFrozenManifestVerified` (SEC-5b-3): drops
 * the prose on `verified` and preserves `absent` vs `unverified`.
 */
export async function readFrozenManifestAtHostVerified(
  attempt: AttemptRecord,
  artifactPort: FrozenBriefArtifactPort | undefined,
  recordedHost: AttemptRunnerRecord | null,
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<FrozenManifestRead> {
  const read = await readFrozenBriefAtHostVerified(attempt, artifactPort, recordedHost, computeDigest);
  return read.kind === 'verified' ? { kind: 'verified', manifest: read.manifest } : read;
}

/**
 * Reads a conducted attempt's frozen brief (prose and manifest) and verifies
 * it against the attempt's recorded `briefDigest` before anything is taken
 * from it. The digest compared is exactly the one the gate uses: `compute(prose + '\n' +
 * manifestRaw)` against `attempt.briefDigest`, the prose read at
 * `briefPackagePath` and the manifest at its `-manifest.json` sibling, both
 * through the recorded host.
 */
export async function readFrozenBriefVerified(
  attempt: AttemptRecord,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'],
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<FrozenBriefRead> {
  // Fail closed: a missing or empty brief path (the exact no-trim test of
  // today, so a whitespace-only path is attempted and fails unverified, never
  // skipped as absent), or a port without the manifest reader, reads "absent"
  // — there is nothing recorded to read.
  if (
    typeof attempt.briefPackagePath !== 'string' ||
    attempt.briefPackagePath.length === 0 ||
    artifactPort.readBriefManifest === undefined
  ) {
    return { kind: 'absent' };
  }
  // Fail closed: a missing or empty recorded digest or a port without the
  // brief reader reads "not verified" (never the unverified read).
  if (!hasNonEmptyText(attempt.briefDigest) || artifactPort.readBriefFile === undefined) {
    return { kind: 'unverified' };
  }
  // Q2a-2: a conducted attempt's read goes through its recorded host or is not
  // made; a missing host never falls back to the local executor.
  const recordedHost = conductedRunnerOf(attempt);
  if (recordedHost === null) {
    return { kind: 'unverified' };
  }
  return readFrozenBriefAtHostVerified(attempt, artifactPort, recordedHost, computeDigest);
}

/**
 * Reads a conducted attempt's frozen brief manifest and verifies it against
 * the attempt's recorded `briefDigest` before anything is taken from it
 * (SEC-5b). A wrapper over `readFrozenBriefVerified` that drops the prose:
 * there is one implementation of the read-and-compare.
 */
export async function readFrozenManifestVerified(
  attempt: AttemptRecord,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'],
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<FrozenManifestRead> {
  const read = await readFrozenBriefVerified(attempt, artifactPort, computeDigest);
  return read.kind === 'verified' ? { kind: 'verified', manifest: read.manifest } : read;
}

/**
 * The frozen brief manifest of a conducted attempt, digest-verified against
 * the attempt's recorded `briefDigest` before anything is taken from it
 * (SEC-5a); null when absent or not verified. Callers treat null as
 * fail-closed.
 */
export async function readVerifiedFrozenManifest(
  attempt: AttemptRecord,
  artifactPort: AdvanceLaneRunDependencies['artifactPort'],
  computeDigest: (content: string) => string = simpleDeterministicHexDigest,
): Promise<Record<string, unknown> | null> {
  const read = await readFrozenManifestVerified(attempt, artifactPort, computeDigest);
  return read.kind === 'verified' ? read.manifest : null;
}

/**
 * The conductor-owned fallback lane time limit (SEC-5c): 60 minutes. Used
 * when neither a recorded dispatch limit nor a verified manifest limit
 * exists; no project profile, installation or policy field holds a default
 * lane time limit, so this is a named constant.
 */
export const CONDUCTOR_FALLBACK_TIME_LIMIT_SECONDS = 3600;

/**
 * The conductor's lane time limit in seconds (SEC-5c): precedence is the
 * limit dispatch recorded on the attempt (`recorded`) over a verified frozen
 * manifest limit (`manifestLimit`) over the conductor-owned fallback. A
 * recorded value counts only when it is a positive safe integer; anything
 * else is absent.
 */
export function conductorTimeLimitSeconds(
  recorded: unknown,
  manifestLimit: number | null,
): { seconds: number; source: 'recorded' | 'manifest' | 'fallback' } {
  if (typeof recorded === 'number' && Number.isSafeInteger(recorded) && recorded > 0) {
    return { seconds: recorded, source: 'recorded' };
  }
  if (manifestLimit !== null) {
    return { seconds: manifestLimit, source: 'manifest' };
  }
  return { seconds: CONDUCTOR_FALLBACK_TIME_LIMIT_SECONDS, source: 'fallback' };
}

/** A positive safe-integer field of a frozen manifest; null when absent or invalid. */
export function manifestPositiveInteger(manifest: Record<string, unknown> | null, field: string): number | null {
  if (manifest === null) {
    return null;
  }
  const value = manifest[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

/** Positive safe-integer `timeLimitSeconds` of a frozen manifest; null when absent or invalid. */
export function manifestTimeLimitSeconds(manifest: Record<string, unknown> | null): number | null {
  return manifestPositiveInteger(manifest, 'timeLimitSeconds');
}

/** `expectedArtifacts` of a frozen manifest: the field absent reads `[]`; present but not a string array is unreadable (null). */
export function manifestExpectedArtifacts(manifest: Record<string, unknown> | null): readonly string[] | null {
  if (manifest === null || !Object.prototype.hasOwnProperty.call(manifest, 'expectedArtifacts')) {
    return [];
  }
  const value = manifest.expectedArtifacts;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    return null;
  }
  return value as readonly string[];
}
