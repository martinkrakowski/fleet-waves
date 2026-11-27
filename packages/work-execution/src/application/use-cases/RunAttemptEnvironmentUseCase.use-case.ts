// Lane FC8J: per-attempt isolated-environment lifecycle through the fake driver.
/**
 * DISCLAIMER: A green run against the fake driver is NOT evidence of
 * isolation: the environment under test is an in-memory fake, no host or
 * kernel boundary was exercised, and no result of this port may be read as a
 * verified isolation claim.
 *
 * Drives one attempt's isolated environment through the injected
 * `MicroVmDriverPort`: a fresh implementation environment
 * (`${attemptId}.impl`: create -> injectWorktree -> seal -> optional runWork
 * -> destroy) and a fresh, distinct gate environment (`${attemptId}.gate`:
 * create -> injectWorktree -> seal -> runGate -> destroy), each phase inside
 * a `try { ... } finally { destroy(handle) }` so the created handle is
 * destroyed exactly once on every path. The `environmentId` is issued by the
 * driver, never supplied; every handle returned by `driver.create` is
 * validated in full before it is recorded or used. Pure application code: no
 * filesystem, no subprocess, no network, no clock and no randomness —
 * timestamps, ids and digests are inputs. Every failure is a typed refusal
 * with a fixed reason; a rejected value is never echoed. The declared
 * isolation is reported as a label only (`source: 'declared'`), never as a
 * verified claim.
 *
 * Cost bound: the request is snapshotted once with at most 8 nodes,
 * `maxDepth: 2`, `maxKeys: 8`, `maxArrayLength: 0`, `maxStringLength: 512`,
 * behind an O(1) `isProxy`/type pre-gate and an O(K) `Reflect.ownKeys` engine
 * bound; the key-set check is O(maxKeys) (at most 8 keys); the `attemptId`,
 * `worktreeRef` and `nowIso` checks are O(1) (length-checked before the
 * bounded regex/split runs). Each handle is snapshotted with at most 4 nodes,
 * `maxDepth: 1`, `maxKeys: 3`, `maxArrayLength: 0`, `maxStringLength: 128`.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type {
  MicroVmDriverPort,
  MicroVmHandle,
  MicroVmIsolation,
} from '../ports/out/MicroVmDriverPort.out-port.js';
import {
  DISCLAIMER,
  type DeclaredIsolationLabel,
  type RunAttemptEnvironmentFailureReason,
  type RunAttemptEnvironmentRequest,
  type RunAttemptEnvironmentResult,
} from '../ports/in/RunAttemptEnvironmentPort.in-port.js';

export { DISCLAIMER } from '../ports/in/RunAttemptEnvironmentPort.in-port.js';

/** A step callback outcome: ok, or a fixed reason string. */
export type RunAttemptEnvironmentStepOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const REQUEST_KEYS = ['attemptId', 'worktreeRef', 'isolation', 'nowIso'] as const;
const HANDLE_KEYS = ['environmentId', 'attemptId', 'isolation'] as const;
const POLLUTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ATTEMPT_ID_LENGTH = 123;
const MAX_HANDLE_ID_LENGTH = 128;
const MAX_WORKTREE_REF_LENGTH = 512;
const MAX_NOW_ISO_LENGTH = 64;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._-]{1,123}$/;
const HANDLE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- the validator's job is refusing control characters, not matching text containing them
const CONTROL_CHARACTER_PATTERN = /[\x00-\x1f\x7f]/;
const ISOLATIONS: ReadonlySet<string> = new Set(['microvm', 'user-space-kernel']);

type StepOutcome = RunAttemptEnvironmentStepOutcome;

/** Shape-validate one step callback outcome before any read of `.ok`: a
 * plain object whose `ok` is exactly a boolean (and, on refusal, whose
 * `reason` is a string). Anything else — null, undefined, a primitive, a
 * malformed object, or a hostile Proxy read — must become the phase's
 * failure reason, never a throw and never a silent success.
 * Cost: O(1) type pre-gate; the plain-record read is O(maxKeys) over the
 * two allowed keys.
 */
function isStepOutcome(value: unknown): value is StepOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = readPlainRecord(value, ['ok', 'reason']);
  if (record === null) {
    return false;
  }
  if (record['ok'] === true) {
    return true;
  }
  return record['ok'] === false && typeof record['reason'] === 'string';
}

/** A non-empty string of 1..123 characters matching the bounded attempt id
 * pattern, so the phase ids `${attemptId}.impl` and `${attemptId}.gate` stay
 * within the 128-character handle id bound.
 */
function isValidAttemptId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const length = value.length;
  if (length < 1 || length > MAX_ATTEMPT_ID_LENGTH) {
    return false;
  }
  return ATTEMPT_ID_PATTERN.test(value);
}

/** A non-empty string of 1..128 characters matching the bounded handle id pattern. */
function isValidHandleId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const length = value.length;
  if (length < 1 || length > MAX_HANDLE_ID_LENGTH) {
    return false;
  }
  return HANDLE_ID_PATTERN.test(value);
}

/** A non-empty relative string of at most 512 characters with no control
 * character and no `..` path segment on either separator.
 */
function isValidWorktreeRef(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const length = value.length;
  if (length < 1 || length > MAX_WORKTREE_REF_LENGTH) {
    return false;
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    return false;
  }
  // A worktree reference is relative: an absolute host path (POSIX root, a
  // backslash root or a drive letter) must never cross the port.
  if (/^(?:[\\/]|[A-Za-z]:)/.test(value)) {
    return false;
  }
  const segments = value.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === '..') {
      return false;
    }
  }
  return true;
}

/** A non-empty string of 1..64 characters with no control character. */
function isValidNowIso(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const length = value.length;
  if (length < 1 || length > MAX_NOW_ISO_LENGTH) {
    return false;
  }
  return !CONTROL_CHARACTER_PATTERN.test(value);
}

/**
 * Read a plain non-null non-array object whose own enumerable string data
 * keys are all in `allowedKeys`, values taken from their own descriptors so
 * no getter ever runs; null for anything else (wrong type, array, key count
 * over the bound, a polluting, extra, symbol or non-enumerable key, or a
 * getter or a setter). The caller checks which required keys are present.
 * Cost: O(maxKeys) after the snapshot's O(maxNodes) copy; every key set here
 * is at most 8 entries.
 */
function readPlainRecord(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return null;
    }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length > allowedKeys.length) {
      return null;
    }
    const out: Record<string, unknown> = {};
    for (const key of ownKeys) {
      if (typeof key !== 'string' || POLLUTING_KEYS.has(key) || !allowedKeys.includes(key)) {
        return null;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || descriptor.get !== undefined || descriptor.set !== undefined) {
        return null;
      }
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

export class RunAttemptEnvironmentUseCase {
  /** Positional, never inside an options object: infrastructure passes
   * `types.isProxy`; the snapshot refuses function values, so the detector
   * cannot travel as request data.
   */
  private readonly isProxy: IsProxy;
  /** Every environmentId this use case has ever accepted, across phases and
   * attempts: a driver that reuses an id is refused, never trusted.
   */
  private readonly seenEnvironmentIds = new Set<string>();

  constructor(
    private readonly driver: MicroVmDriverPort,
    private readonly runGate: (handle: MicroVmHandle) => Promise<StepOutcome>,
    private readonly runWork?: (handle: MicroVmHandle) => Promise<StepOutcome>,
    isProxy: IsProxy = () => false,
  ) {
    this.isProxy = isProxy;
  }

  async runAttemptEnvironment(request: unknown): Promise<RunAttemptEnvironmentResult> {
    // A missing required port method at runtime is unavailable, never a throw.
    if (this.driver === null || this.driver === undefined
      || typeof this.driver.create !== 'function'
      || typeof this.driver.injectWorktree !== 'function'
      || typeof this.driver.seal !== 'function'
      || typeof this.driver.destroy !== 'function'
      || typeof this.runGate !== 'function') {
      return {
        ok: false,
        reason: 'unavailable',
        isolation: { source: 'declared', label: 'fake-driver' },
        disclaimer: DISCLAIMER,
      };
    }
    const validated = this.validateRequest(request);
    if (!validated.ok) {
      return validated.result;
    }
    // Every later read uses the validated copy taken from the snapshot, never
    // the original request: a Proxy accepted when the default detector is
    // used may return different values on each read.
    const { attemptId, worktreeRef, isolation } = validated.request;
    const declaration: DeclaredIsolationLabel = { source: 'declared', label: 'fake-driver' };
    const refuse = (reason: RunAttemptEnvironmentFailureReason): RunAttemptEnvironmentResult => ({
      ok: false,
      reason,
      isolation: declaration,
      disclaimer: DISCLAIMER,
    });

    // Implementation phase: `${attemptId}.impl`.
    const implAttemptId = `${attemptId}.impl`;
    const implCreated = await this.createValidatedHandle(implAttemptId, isolation, this.seenEnvironmentIds);
    if (!implCreated.ok) {
      return refuse(implCreated.reason);
    }
    const stepResult = await this.runPhase(implCreated.handle, worktreeRef, this.runWork);
    if (stepResult !== null) {
      return refuse(stepResult);
    }

    // Gate phase: `${attemptId}.gate`, a fresh environment with its own id.
    const gateAttemptId = `${attemptId}.gate`;
    const gateCreated = await this.createValidatedHandle(gateAttemptId, isolation, this.seenEnvironmentIds);
    if (!gateCreated.ok) {
      return refuse(gateCreated.reason);
    }
    return await this.runGatePhase(gateCreated.handle, worktreeRef, implCreated.handle.environmentId, attemptId, refuse);
  }

  /**
   * Validate the request once through the bounded snapshot, then the plain
   * record checks. On success returns the validated field values taken from
   * the snapshot copy, so later reads never touch the original request. No
   * rejected value is ever echoed.
   */
  private validateRequest(request: unknown):
    | { readonly ok: true; readonly request: RunAttemptEnvironmentRequest }
    | { readonly ok: false; readonly result: RunAttemptEnvironmentResult }
  {
    const declaration: DeclaredIsolationLabel = { source: 'declared', label: 'fake-driver' };
    const refuse = (reason: RunAttemptEnvironmentFailureReason): RunAttemptEnvironmentResult => ({
      ok: false,
      reason,
      isolation: declaration,
      disclaimer: DISCLAIMER,
    });
    const snapshot = snapshotPlainData(request, this.isProxy, {
      maxDepth: 2,
      maxKeys: 8,
      maxArrayLength: 0,
      maxNodes: 8,
      maxStringLength: 512,
    });
    if (!snapshot.ok) {
      return { ok: false, result: refuse(this.reasonForPath(snapshot.path)) };
    }
    const record = readPlainRecord(snapshot.value, REQUEST_KEYS);
    if (record === null) {
      return { ok: false, result: refuse('invalid-input') };
    }
    for (const key of REQUEST_KEYS) {
      if (!Object.hasOwn(record, key)) {
        return { ok: false, result: refuse(this.reasonForMissing(key)) };
      }
    }
    if (!isValidAttemptId(record['attemptId'])) {
      return { ok: false, result: refuse('invalid-attempt-id') };
    }
    if (!isValidWorktreeRef(record['worktreeRef'])) {
      return { ok: false, result: refuse('invalid-worktree-ref') };
    }
    const isolationValue = record['isolation'];
    if (typeof isolationValue !== 'string' || !ISOLATIONS.has(isolationValue)) {
      return { ok: false, result: refuse('unsupported-isolation') };
    }
    if (!isValidNowIso(record['nowIso'])) {
      return { ok: false, result: refuse('invalid-now-iso') };
    }
    // Values reconstructed from the validated snapshot copy; every read is a
    // plain data read with no getter behind it.
    return {
      ok: true,
      request: {
        attemptId: record['attemptId'],
        worktreeRef: record['worktreeRef'],
        // Validated against the ISOLATIONS set above; the declared set is
        // exactly the MicroVmIsolation union.
        isolation: isolationValue as MicroVmIsolation,
        nowIso: record['nowIso'],
      } satisfies RunAttemptEnvironmentRequest,
    };
  }

  /** Map a snapshot refusal path to the field-specific reason; the root
   * level (null path) is `invalid-input`.
   */
  private reasonForPath(path: string | null): RunAttemptEnvironmentFailureReason {
    if (path === null || path === '') {
      return 'invalid-input';
    }
    if (path === 'attemptId' || path.startsWith('attemptId.')) {
      return 'invalid-attempt-id';
    }
    if (path === 'worktreeRef' || path.startsWith('worktreeRef.')) {
      return 'invalid-worktree-ref';
    }
    if (path === 'isolation' || path.startsWith('isolation.')) {
      return 'unsupported-isolation';
    }
    if (path === 'nowIso' || path.startsWith('nowIso.')) {
      return 'invalid-now-iso';
    }
    return 'invalid-input';
  }

  private reasonForMissing(key: string): RunAttemptEnvironmentFailureReason {
    switch (key) {
      case 'attemptId':
        return 'invalid-attempt-id';
      case 'worktreeRef':
        return 'invalid-worktree-ref';
      case 'isolation':
        return 'unsupported-isolation';
      case 'nowIso':
        return 'invalid-now-iso';
      default:
        return 'invalid-input';
    }
  }

  /**
   * Create one phase environment and validate the full `create` result and
   * its handle before recording the `environmentId` or entering any
   * `try/finally`. On any failure the uncreated or invalid handle is never
   * passed to `injectWorktree`, `seal`, `runWork`, `runGate` or `destroy`.
   */
  private async createValidatedHandle(
    expectedAttemptId: string,
    isolation: MicroVmIsolation,
    seen: Set<string>,
  ): Promise<
    | { readonly ok: true; readonly handle: MicroVmHandle }
    | { readonly ok: false; readonly reason: RunAttemptEnvironmentFailureReason }
  > {
    let createResult: unknown;
    try {
      createResult = await this.driver.create({ attemptId: expectedAttemptId, isolation });
    } catch {
      return { ok: false, reason: 'create-failed' };
    }
    if (typeof createResult !== 'object' || createResult === null || Array.isArray(createResult)) {
      return { ok: false, reason: 'create-failed' };
    }
    // A revoked or throwing Proxy must become a typed refusal, not a
    // rejection: inspect the prototype inside the same guard as every other
    // hostile read.
    let prototype: object | null;
    try {
      prototype = Object.getPrototypeOf(createResult);
    } catch {
      return { ok: false, reason: 'create-failed' };
    }
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, reason: 'create-failed' };
    }
    const record = readPlainRecord(createResult, ['ok', 'handle', 'reason']);
    if (record === null || record['ok'] !== true || !Object.hasOwn(record, 'handle')) {
      return { ok: false, reason: 'create-failed' };
    }
    // Snapshot the handle with its own tighter bounds; the accessor and
    // Proxy refusals apply here too.
    const handleSnapshot = snapshotPlainData(record['handle'], this.isProxy, {
      maxDepth: 1,
      maxKeys: 3,
      maxArrayLength: 0,
      maxNodes: 4,
      maxStringLength: 128,
    });
    if (!handleSnapshot.ok) {
      return { ok: false, reason: 'create-failed' };
    }
    const handleRecord = readPlainRecord(handleSnapshot.value, HANDLE_KEYS);
    if (handleRecord === null) {
      return { ok: false, reason: 'create-failed' };
    }
    for (const key of HANDLE_KEYS) {
      if (!Object.hasOwn(handleRecord, key)) {
        return { ok: false, reason: 'create-failed' };
      }
    }
    const environmentId = handleRecord['environmentId'];
    const handleAttemptId = handleRecord['attemptId'];
    const handleIsolation = handleRecord['isolation'];
    if (!isValidHandleId(environmentId) || !isValidHandleId(handleAttemptId)) {
      return { ok: false, reason: 'create-failed' };
    }
    if (handleAttemptId !== expectedAttemptId) {
      return { ok: false, reason: 'create-failed' };
    }
    if (typeof handleIsolation !== 'string' || handleIsolation !== isolation) {
      return { ok: false, reason: 'create-failed' };
    }
    if (seen.has(environmentId)) {
      return { ok: false, reason: 'environment-id-reused' };
    }
    seen.add(environmentId);
    // Reconstruct a clean handle from the validated fields only.
    const handle: MicroVmHandle = { environmentId, attemptId: handleAttemptId, isolation };
    return { ok: true, handle };
  }

  /**
   * Run inject -> seal -> optional work for one phase, destroying the handle
   * exactly once in the `finally` on every path. Returns the refusal reason,
   * or null on success.
   */
  private async runPhase(handle: MicroVmHandle, worktreeRef: string, runWork?: (handle: MicroVmHandle) => Promise<StepOutcome>):
    Promise<RunAttemptEnvironmentFailureReason | null> {
    let outcome: StepOutcome = { ok: true };
    try {
      try {
        outcome = await this.driver.injectWorktree(handle, { worktreeRef });
      } catch {
        outcome = { ok: false, reason: 'inject-failed' };
      }
      if (!outcome.ok) {
        return 'inject-failed';
      }
      try {
        outcome = await this.driver.seal(handle);
      } catch {
        outcome = { ok: false, reason: 'seal-failed' };
      }
      if (!outcome.ok) {
        return 'seal-failed';
      }
      if (runWork !== undefined) {
        if (typeof runWork !== 'function') {
          return 'unavailable';
        }
        try {
          outcome = await runWork(handle);
        } catch {
          outcome = { ok: false, reason: 'run-failed' };
        }
        if (!outcome.ok) {
          return 'gate-failed';
        }
      }
      return null;
    } finally {
      await this.destroyHandle(handle);
    }
  }

  /** The gate phase: inject -> seal -> runGate, with the guaranteed destroy. */
  private async runGatePhase(
    handle: MicroVmHandle,
    worktreeRef: string,
    implementationEnvironmentId: string,
    attemptId: string,
    refuse: (reason: RunAttemptEnvironmentFailureReason) => RunAttemptEnvironmentResult,
  ): Promise<RunAttemptEnvironmentResult> {
    let outcome: StepOutcome = { ok: true };
    let failure: RunAttemptEnvironmentFailureReason | null = null;
    try {
      try {
        outcome = await this.driver.injectWorktree(handle, { worktreeRef });
      } catch {
        outcome = { ok: false, reason: 'inject-failed' };
      }
      if (!outcome.ok) {
        failure = 'inject-failed';
      } else {
        try {
          outcome = await this.driver.seal(handle);
        } catch {
          outcome = { ok: false, reason: 'seal-failed' };
        }
        if (!outcome.ok) {
          failure = 'seal-failed';
        } else {
          try {
            outcome = await this.runGate(handle);
          } catch {
            outcome = { ok: false, reason: 'gate-failed' };
          }
          // Shape-validate before any read of `.ok`: a null/undefined or
          // malformed result is a gate failure, never a throw, and a
          // malformed object with a truthy `ok` is never treated as success.
          if (!isStepOutcome(outcome) || !outcome.ok) {
            failure = 'gate-failed';
          }
        }
      }
    } finally {
      await this.destroyHandle(handle);
    }
    return failure !== null ? refuse(failure) : {
      ok: true as const,
      attemptId,
      implementationEnvironmentId,
      gateEnvironmentId: handle.environmentId,
      isolation: { source: 'declared' as const, label: 'fake-driver' as const },
      disclaimer: DISCLAIMER,
    };
  }

  /** Destroy once, tolerating a failing or throwing destroy so the phase
   * refusal is preserved; destroy itself is idempotent by contract.
   */
  private async destroyHandle(handle: MicroVmHandle): Promise<void> {
    try {
      await this.driver.destroy(handle);
    } catch {
      // The environment destruction outcome is recorded by the driver; the
      // lifecycle refusal already carries the phase's own failure reason.
    }
  }
}
