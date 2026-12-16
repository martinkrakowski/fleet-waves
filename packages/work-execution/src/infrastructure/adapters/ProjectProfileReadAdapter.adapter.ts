/**
 * ProjectProfileReadAdapter implements ProjectProfileReadPort by delegating
 * in-process to operator-coordination's InspectProjectProfilePort, bound by
 * the composition root (same delegate pattern as ActionAuthorizationAdapter).
 * Without a delegate it throws. The supplier's `found` answer is mapped to a
 * ProjectProfileView copying the view fields — including the project's lane
 * cap (`maxConcurrentLanes`, AD-1) — validating their
 * types; `not-found` maps to null; `rejected` throws with its reason; any
 * other or malformed answer throws a malformed-profile error.
 */

import { isValidHostName } from '@fleet/shared';
import type { ListProjectProfilesPort } from '@fleet/operator-coordination';

import { isSafeWorkOrderBranchName } from '../../domain/base-branch.js';

import type {
  ProjectProfileReadPort,
  ProjectProfileView,
} from '../../application/ports/out/ProjectProfileReadPort.out-port.js';

export interface ProjectProfileReadDelegate {
  readonly inspect?: (req: { projectId: string }) => Promise<unknown>;
  /** The coordination context's profile list (WB6); optional. */
  readonly list?: ListProjectProfilesPort['listProjectProfiles'];
}

function malformed(projectId: string): Error {
  return new Error(`ProjectProfileReadAdapter received a malformed profile for ${projectId}`);
}

/**
 * True when `value` is a plain object. Every check — including
 * `Array.isArray`, which throws on a revoked Proxy — runs inside the
 * try/catch, so a hostile Proxy is reported as not plain instead of letting
 * its own TypeError escape the caller.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.startsWith('/');
}

/** True when `value` holds a C0 control character or DEL. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const charCode = value.charCodeAt(index);
    if (charCode < 32 || charCode === 127) {
      return true;
    }
  }
  return false;
}

/**
 * A relay path: a normalised absolute path of bounded length (2..512) with no
 * control character. The length gate runs before the segment split, so an
 * enormous string never pays for one.
 */
function isRelayPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 512) {
    return false;
  }
  if (!value.startsWith('/') || hasControlCharacter(value)) {
    return false;
  }
  const segments = value.split('/').slice(1);
  return (
    segments.length > 0 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  );
}

/** True when either path equals the other or extends it below a `/` boundary. */
function pathsCollide(first: string, second: string): boolean {
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

/**
 * Reads one field of a clone as a data property: missing omits, an accessor or
 * a thrown reflection is malformed, and no getter ever runs.
 */
function readOwnCloneDataProperty(
  projectId: string,
  holder: object,
  name: string,
): { present: boolean; value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(holder, name);
    if (descriptor === undefined) {
      return { present: false, value: undefined };
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw malformed(projectId);
    }
    return { present: true, value: descriptor.value };
  } catch {
    throw malformed(projectId);
  }
}

/** Refuses a clone with more than 8 own keys; a thrown enumeration is malformed. */
function assertBoundedCloneKeys(projectId: string, holder: object): void {
  let ownKeys: PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(holder);
  } catch {
    throw malformed(projectId);
  }
  if (ownKeys.length > 8) {
    throw malformed(projectId);
  }
}

/** Validates an optional `barePath` read: a relay path that collides with neither root. */
function validateOptionalBarePath(
  projectId: string,
  bareRead: { present: boolean; value: unknown },
  path: string,
  worktreeRoot: string,
): void {
  if (!bareRead.present) {
    return;
  }
  if (!isRelayPath(bareRead.value)) {
    throw malformed(projectId);
  }
  const barePath = bareRead.value;
  if (pathsCollide(barePath, path) || pathsCollide(barePath, worktreeRoot)) {
    throw malformed(projectId);
  }
}

/**
 * Reads one clone's paths from an untrusted value. Every reflection on the
 * clone — the prototype read, the own-key enumeration and each descriptor
 * read — is wrapped, so any thrown trap becomes a malformed-profile error
 * and no getter or `get` trap ever runs. Own-key enumeration is the accepted
 * cost: `Reflect.ownKeys` materializes all own keys before the per-clone
 * count limit can be applied, so the bound is each clone's own-key count
 * (refused past 8) times a constant.
 */
function readClone(
  projectId: string,
  clone: unknown,
): { path: string; worktreeRoot: string; barePath?: string } {
  if (!isPlainObject(clone)) {
    throw malformed(projectId);
  }
  const holder = clone as object;
  assertBoundedCloneKeys(projectId, holder);
  const pathRead = readOwnCloneDataProperty(projectId, holder, 'path');
  const worktreeRead = readOwnCloneDataProperty(projectId, holder, 'worktreeRoot');
  if (!isAbsolutePath(pathRead.value) || !isAbsolutePath(worktreeRead.value)) {
    throw malformed(projectId);
  }
  const path = pathRead.value;
  const worktreeRoot = worktreeRead.value;
  // The domain rule: worktreeRoot is neither the clone nor nested under it.
  // A clone nested under its worktreeRoot stays allowed, as in the domain.
  if (worktreeRoot === path || worktreeRoot.startsWith(path + '/')) {
    throw malformed(projectId);
  }
  const bareRead = readOwnCloneDataProperty(projectId, holder, 'barePath');
  validateOptionalBarePath(projectId, bareRead, path, worktreeRoot);
  return {
    path,
    worktreeRoot,
    ...(bareRead.present ? { barePath: bareRead.value as string } : {}),
  };
}

function readClones(
  projectId: string,
  value: unknown,
): Readonly<Record<string, { path: string; worktreeRoot: string; barePath?: string }>> {
  if (!isPlainObject(value)) {
    throw malformed(projectId);
  }
  const copy: Record<string, { path: string; worktreeRoot: string; barePath?: string }> = {};
  let ownKeys: PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    throw malformed(projectId);
  }
  for (const key of ownKeys) {
    if (typeof key !== 'string') {
      continue;
    }
    if (!isValidHostName(key)) {
      throw malformed(projectId);
    }
    let cloneValue: unknown;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value as object, key);
      if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
        throw malformed(projectId);
      }
      cloneValue = descriptor.value;
    } catch {
      throw malformed(projectId);
    }
    Object.defineProperty(copy, key, {
      value: readClone(projectId, cloneValue),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function readShellTestRunner(capabilities: unknown): boolean {
  if (!isPlainObject(capabilities)) {
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(capabilities, 'shellTestRunner');
  return descriptor !== undefined && 'value' in descriptor && descriptor.value === true;
}

function readAllowFreeSeats(profile: Record<string, unknown>): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(profile, 'allowFreeSeats');
  return descriptor !== undefined && 'value' in descriptor && descriptor.value === true;
}

function mapProfile(projectId: string, profile: Record<string, unknown>): ProjectProfileView {
  if (typeof profile.projectId !== 'string' || profile.projectId !== projectId) {
    throw malformed(projectId);
  }
  if (profile.status !== 'active' && profile.status !== 'retired') {
    throw malformed(projectId);
  }
  if (typeof profile.repository !== 'string') {
    throw malformed(projectId);
  }
  // The clones property is read through its own descriptor, wrapped, so a
  // throwing reflection or an accessor on it becomes a malformed-profile
  // error and the getter never runs.
  let clonesValue: unknown;
  try {
    const clonesDescriptor = Object.getOwnPropertyDescriptor(profile, 'clones');
    if (clonesDescriptor === undefined || clonesDescriptor.get !== undefined || clonesDescriptor.set !== undefined) {
      throw malformed(projectId);
    }
    clonesValue = clonesDescriptor.value;
  } catch {
    throw malformed(projectId);
  }
  const clones = readClones(projectId, clonesValue);
  if (!isStringArray(profile.gateProcedures)) {
    throw malformed(projectId);
  }
  if (!Number.isInteger(profile.revision) || (profile.revision as number) < 0) {
    throw malformed(projectId);
  }
  if (
    profile.maxConcurrentLanes !== undefined &&
    profile.maxConcurrentLanes !== null &&
    (!Number.isInteger(profile.maxConcurrentLanes) || (profile.maxConcurrentLanes as number) < 1)
  ) {
    throw malformed(projectId);
  }
  const laneCap = profile.maxConcurrentLanes;
  let defaultBranch: string | null = null;
  for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
    if (Object.getOwnPropertyDescriptor(profile, key) !== undefined) {
      throw malformed(projectId);
    }
  }
  const branchDescriptor = Object.getOwnPropertyDescriptor(profile, 'defaultBranch');
  if (branchDescriptor !== undefined) {
    if (!('value' in branchDescriptor)) {
      throw malformed(projectId);
    }
    if (branchDescriptor.value !== undefined && branchDescriptor.value !== null) {
      if (!isSafeWorkOrderBranchName(branchDescriptor.value)) {
        throw malformed(projectId);
      }
      defaultBranch = branchDescriptor.value;
    }
  }
  return {
    projectId: profile.projectId,
    status: profile.status,
    repository: profile.repository,
    clones,
    gateProcedures: profile.gateProcedures,
    revision: profile.revision as number,
    defaultBranch,
    ...(readShellTestRunner(profile.runnerCapabilities) ? { shellTestRunner: true } : {}),
    ...(readAllowFreeSeats(profile) ? { allowFreeSeats: true } : {}),
    ...(laneCap !== undefined && laneCap !== null ? { maxConcurrentLanes: laneCap as number } : {}),
  };
}

export class ProjectProfileReadAdapter implements ProjectProfileReadPort {
  /**
   * Present only when the delegate declares the list, so the board reports
   * `project-profiles` as `not-configured` (the port contract) otherwise.
   */
  readonly listActiveProfiles?: () => Promise<readonly ProjectProfileView[]>;

  constructor(private readonly delegate?: ProjectProfileReadDelegate) {
    if (delegate?.list) {
      this.listActiveProfiles = () => this.listActive();
    }
  }

  async readProjectProfile(projectId: string): Promise<ProjectProfileView | null> {
    const inspect = this.delegate?.inspect;
    if (!inspect) {
      throw new Error('Not implemented: ProjectProfileReadAdapter');
    }

    const answer = await inspect({ projectId });
    if (answer === null || typeof answer !== 'object') {
      throw malformed(projectId);
    }
    const record = answer as Record<string, unknown>;

    switch (record.outcome) {
      case 'found': {
        const profile = record.profile;
        if (profile === null || typeof profile !== 'object') {
          throw malformed(projectId);
        }
        return mapProfile(projectId, profile as Record<string, unknown>);
      }
      case 'not-found':
        return null;
      case 'rejected':
        throw new Error(String(record.reason ?? 'profile read rejected'));
      default:
        throw malformed(projectId);
    }
  }

  /**
   * Every active profile (WB6). The supplier's `listed` answer is mapped
   * profile by profile through the same `mapProfile` validation as the
   * single read; `rejected` throws with its reason and any other or
   * malformed answer throws a malformed-profile error.
   */
  private async listActive(): Promise<readonly ProjectProfileView[]> {
    const list = this.delegate?.list;
    if (!list) {
      throw new Error('Not implemented: ProjectProfileReadAdapter.listActiveProfiles');
    }

    const answer = await list({ status: 'active' });
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      throw malformed('active');
    }
    const record = answer as Record<string, unknown>;
    if (record.outcome === 'rejected') {
      throw new Error(String(record.reason ?? 'profile list rejected'));
    }
    if (record.outcome !== 'listed' || !Array.isArray(record.profiles)) {
      throw malformed('active');
    }
    return record.profiles.map((entry) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw malformed('active');
      }
      const projectId = (entry as Record<string, unknown>).projectId;
      if (typeof projectId !== 'string') {
        throw malformed('active');
      }
      return mapProfile(projectId, entry as Record<string, unknown>);
    });
  }
}
