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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.startsWith('/');
}

function isClone(value: unknown): value is { path: string; worktreeRoot: string } {
  if (!isPlainObject(value)) {
    return false;
  }
  return isAbsolutePath(value.path) && isAbsolutePath(value.worktreeRoot);
}

function readClones(
  projectId: string,
  value: unknown,
): Readonly<Record<string, { path: string; worktreeRoot: string }>> {
  if (!isPlainObject(value)) {
    throw malformed(projectId);
  }
  const copy: Record<string, { path: string; worktreeRoot: string }> = {};
  for (const [key, clone] of Object.entries(value)) {
    if (!isValidHostName(key) || !isClone(clone)) {
      throw malformed(projectId);
    }
    Object.defineProperty(copy, key, {
      value: { path: clone.path, worktreeRoot: clone.worktreeRoot },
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
  const clones = readClones(projectId, profile.clones);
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
