/**
 * UpdateProjectProfileUseCase implements UpdateProjectProfilePort. It edits an
 * active profile only when the caller names the revision it read and refuses
 * any change that would move the profile off the installation's hosts, gate
 * procedures or safe keys. Changing the repository or clones clears the last
 * probe because the old probe no longer describes the current checkout.
 */

import {
  snapshotRunnerCapabilities,
  type ProjectProfileRecord,
} from '../../domain/coordination-records.js';
import { sameCapabilities, type ProjectCapabilityGuard } from './project-capability-guard.js';
import type { InstallationReferencePort } from '../ports/out/InstallationReferencePort.out-port.js';
import type { ProjectProfileRepositoryPort } from '../ports/out/ProjectProfileRepositoryPort.out-port.js';
import type {
  UpdateProjectProfilePort,
  UpdateProjectProfileRequest,
  UpdateProjectProfileResult,
} from '../ports/in/UpdateProjectProfilePort.in-port.js';
import {
  checkInstallationNames,
  isFilled,
  isPlainObject,
  parseProfileRecord,
  saveProfileWithConflictCheck,
  trimString,
  trimStringArray,
} from './profile-write-checks.js';

export interface UpdateProjectProfileDependencies {
  readonly profileRepo: ProjectProfileRepositoryPort;
  readonly installationRefs?: InstallationReferencePort;
  /** The owner-grant check for a `runnerCapabilities` change; without it a capability change is refused. */
  readonly capabilityGuard?: ProjectCapabilityGuard;
}

const ALLOWED_CHANGE_FIELDS = new Set([
  'displayName',
  'repository',
  'designatedDispatcherHost',
  'policyRevision',
  'maxConcurrentLanes',
  'runnerCapabilities',
  'defaultBranch',
  'allowFreeSeats',
  'clones',
  'gateProcedures',
  'defaultAllowedPathPrefixes',
]);

function pickTrimmedString<T>(changed: T | undefined, fallback: T): T {
  return changed !== undefined ? trimString(changed) : fallback;
}

function pickTrimmedStringArray<T>(changed: T | undefined, fallback: T): T {
  return changed !== undefined ? trimStringArray(changed) : fallback;
}

export class UpdateProjectProfileUseCase implements UpdateProjectProfilePort {
  constructor(private readonly deps?: UpdateProjectProfileDependencies) {}

  async updateProjectProfile(
    request: UpdateProjectProfileRequest,
  ): Promise<UpdateProjectProfileResult> {
    return this.execute(request);
  }

  async execute(input: unknown): Promise<UpdateProjectProfileResult> {
    if (!this.deps) {
      throw new Error('Not implemented: UpdateProjectProfileUseCase');
    }
    if (!isPlainObject(input)) {
      return { outcome: 'rejected', reason: 'request must be an object' };
    }
    const request = input as UpdateProjectProfileRequest;
    const projectId = typeof request.projectId === 'string' ? trimString(request.projectId) : '';
    const stored = await this.deps.profileRepo.findProfileById(projectId);
    if (stored === null) {
      return { outcome: 'rejected', reason: `project ${projectId} is not registered` };
    }
    const editableError = this.checkEditableProfile(projectId, stored, request.expectedRevision);
    if (editableError !== null) {
      return { outcome: 'rejected', reason: editableError };
    }
    const changesError = this.validateChanges(request.changes);
    if (changesError !== null) {
      return { outcome: 'rejected', reason: changesError };
    }
    // One descriptor-safe snapshot of the proposed map feeds both the grant
    // digest and the persisted write.
    let capabilities: Readonly<Record<string, boolean | string>> | undefined;
    if (request.changes.runnerCapabilities !== undefined) {
      const snapshot = snapshotRunnerCapabilities(request.changes.runnerCapabilities);
      if (snapshot === null) {
        return { outcome: 'rejected', reason: 'runnerCapabilities must be a map of boolean or string values' };
      }
      capabilities = snapshot;
    }
    // The composition root supplies the clock; no authority depends on it here.
    const nowIso = isFilled(request.nowIso) ? request.nowIso : new Date().toISOString();
    const merged = this.buildMergedRecord(stored, request.changes, nowIso, capabilities);
    const grantCheck =
      capabilities !== undefined && !sameCapabilities(capabilities, stored.runnerCapabilities)
        ? (persisted: Readonly<Record<string, boolean | string>>) =>
          this.checkCapabilityGrant(projectId, stored.revision, persisted, request)
        : undefined;
    return this.persistUpdatedProfile(this.deps, projectId, merged, grantCheck);
  }

  private async checkCapabilityGrant(
    projectId: string,
    baseRevision: number,
    capabilities: Readonly<Record<string, boolean | string>>,
    request: UpdateProjectProfileRequest,
  ): Promise<string | null> {
    const guard = this.deps?.capabilityGuard;
    if (guard === undefined) {
      return 'runnerCapabilities change needs an owner grant (project:capabilities); no grant check is configured';
    }
    const grantId = typeof request.capabilityGrantId === 'string' ? request.capabilityGrantId : undefined;
    const verdict = await guard({ projectId, capabilities, baseRevision, grantId });
    return verdict.outcome === 'authorized' ? null : verdict.reason;
  }

  private checkEditableProfile(
    projectId: string,
    stored: ProjectProfileRecord,
    expectedRevision: number,
  ): string | null {
    if (stored.status === 'retired') {
      return `project ${projectId} is retired; a retired profile is not edited`;
    }
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      return 'expectedRevision must be a non-negative integer';
    }
    if (expectedRevision !== stored.revision) {
      return `project ${projectId} is at revision ${stored.revision}, not ${expectedRevision}; read it again`;
    }
    return null;
  }

  private validateChanges(changes: unknown): string | null {
    if (!isPlainObject(changes)) {
      return 'changes must name at least one field';
    }
    const changeMap = changes as Record<string, unknown>;
    const changeKeys = Object.keys(changeMap);
    if (changeKeys.length === 0) {
      return 'changes must name at least one field';
    }
    for (const key of changeKeys) {
      if (!ALLOWED_CHANGE_FIELDS.has(key)) {
        return `change ${key} is not allowed`;
      }
      if (changeMap[key] === undefined) {
        return `change ${key} has no value`;
      }
    }
    return null;
  }

  private buildMergedRecord(
    stored: ProjectProfileRecord,
    changes: UpdateProjectProfileRequest['changes'],
    nowIso: string,
    capabilities: Readonly<Record<string, boolean | string>> | undefined,
  ): ProjectProfileRecord {
    return {
      ...stored,
      ...changes,
      displayName: pickTrimmedString(changes.displayName, stored.displayName),
      repository: pickTrimmedString(changes.repository, stored.repository),
      designatedDispatcherHost: pickTrimmedString(
        changes.designatedDispatcherHost,
        stored.designatedDispatcherHost,
      ),
      policyRevision: pickTrimmedString(changes.policyRevision, stored.policyRevision),
      defaultBranch: pickTrimmedString(changes.defaultBranch, stored.defaultBranch),
      gateProcedures: pickTrimmedStringArray(changes.gateProcedures, stored.gateProcedures),
      defaultAllowedPathPrefixes: pickTrimmedStringArray(
        changes.defaultAllowedPathPrefixes,
        stored.defaultAllowedPathPrefixes,
      ),
      runnerCapabilities: capabilities !== undefined ? capabilities : stored.runnerCapabilities,
      lastProbe:
        changes.repository !== undefined || changes.clones !== undefined ? null : stored.lastProbe,
      revision: stored.revision + 1,
      updatedAtIso: nowIso,
    };
  }

  private async persistUpdatedProfile(
    deps: UpdateProjectProfileDependencies,
    projectId: string,
    merged: ProjectProfileRecord,
    grantCheck: ((persisted: Readonly<Record<string, boolean | string>>) => Promise<string | null>) | undefined,
  ): Promise<UpdateProjectProfileResult> {
    const parsed = parseProfileRecord(merged, 'profile update was refused');
    if ('reason' in parsed) {
      return { outcome: 'rejected', reason: parsed.reason };
    }
    // Every other validation answers first; the owner-grant check is the last
    // gate before the write.
    const refusal =
      checkInstallationNames(deps.installationRefs, parsed.profile) ??
      (grantCheck !== undefined ? await grantCheck(parsed.profile.runnerCapabilities) : null) ??
      (await saveProfileWithConflictCheck(deps.profileRepo, parsed.profile, projectId));
    if (refusal !== null) {
      return { outcome: 'rejected', reason: refusal };
    }
    return { outcome: 'updated', profile: parsed.profile };
  }
}
