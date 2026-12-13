import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  PROJECT_CAPABILITIES_ACTION_SCOPE,
  PROJECT_CAPABILITIES_CREATE_MARKER,
  PROJECT_CAPABILITIES_DIGEST_PREFIX,
  projectCapabilitiesDigestPayload,
  projectCapabilitiesProposalPayload,
  snapshotRunnerCapabilities,
  type CoordinationRequestRecord,
  type ProjectProfileRecord,
} from '../../../domain/coordination-records.js';
import type { CoordinationRequestRepositoryPort } from '../../ports/out/CoordinationRequestRepositoryPort.out-port.js';
import type { ProjectProfileRepositoryPort } from '../../ports/out/ProjectProfileRepositoryPort.out-port.js';
import { ProjectProfileRevisionConflictError } from '../../ports/out/ProjectProfileRepositoryPort.out-port.js';
import { RegisterProjectProfileUseCase } from '../RegisterProjectProfileUseCase.use-case.js';
import { RequestScopedDecisionUseCase } from '../RequestScopedDecisionUseCase.use-case.js';
import { ResolveActionAuthorizationUseCase } from '../ResolveActionAuthorizationUseCase.use-case.js';
import { UpdateProjectProfileUseCase } from '../UpdateProjectProfileUseCase.use-case.js';
import { createProjectCapabilityGuard } from '../project-capability-guard.js';
import { createSignedDecisionFixture } from './signed-decision-fixture.js';

const digest = (payload: string): string => createHash('sha256').update(payload).digest('hex');
const NOW_ISO = '2026-12-13T12:00:00.000Z';

class RequestRepo implements CoordinationRequestRepositoryPort {
  readonly records = new Map<string, CoordinationRequestRecord>();
  async saveRequest(record: CoordinationRequestRecord): Promise<void> {
    this.records.set(record.id, { ...record });
  }
  async findRequestById(id: string): Promise<CoordinationRequestRecord | null> {
    return this.records.get(id) ?? null;
  }
  async findRequestByGrantId(grantId: string): Promise<CoordinationRequestRecord | null> {
    return [...this.records.values()].find((r) => r.grantId === grantId) ?? null;
  }
  async listRequests(projectId?: string): Promise<readonly CoordinationRequestRecord[]> {
    const all = [...this.records.values()];
    return projectId === undefined ? all : all.filter((r) => r.projectId === projectId);
  }
}

class ProfileRepo implements ProjectProfileRepositoryPort {
  readonly profiles = new Map<string, ProjectProfileRecord>();
  async saveProfile(record: ProjectProfileRecord): Promise<void> {
    const stored = this.profiles.get(record.projectId);
    if ((stored?.revision ?? -1) + 1 !== record.revision && !(stored === undefined && record.revision === 0)) {
      throw new ProjectProfileRevisionConflictError(record.projectId, record.revision, stored?.revision ?? -1);
    }
    this.profiles.set(record.projectId, record);
  }
  async findProfileById(projectId: string): Promise<ProjectProfileRecord | null> {
    return this.profiles.get(projectId) ?? null;
  }
  async listProfiles(): Promise<readonly ProjectProfileRecord[]> {
    return [...this.profiles.values()];
  }
}

const REGISTER_BASE = {
  projectId: 'atlas',
  displayName: 'Atlas',
  repository: 'atlas/repo',
  designatedDispatcherHost: 'dispatcher-01',
  policyRevision: 'policy-7',
  maxConcurrentLanes: 2,
};

function harness(clockIso = NOW_ISO) {
  const requestRepo = new RequestRepo();
  const profileRepo = new ProfileRepo();
  const signer = createSignedDecisionFixture();
  const state = { nowIso: clockIso };
  const clock = { nowIso: () => state.nowIso };
  const requestUseCase = new RequestScopedDecisionUseCase({
    requestRepo,
    computeDigest: digest,
    shadowImportClock: clock,
  });
  const resolve = new ResolveActionAuthorizationUseCase({
    requestRepo,
    ...signer.deps,
    computeDigest: digest,
    shadowImportClock: clock,
  });
  const capabilityGuard = createProjectCapabilityGuard({ resolveActionAuthorization: resolve, computeDigest: digest });
  const register = new RegisterProjectProfileUseCase({ profileRepo, capabilityGuard });
  const update = new UpdateProjectProfileUseCase({ profileRepo, capabilityGuard });

  /** The owner flow: request the decision, sign it, hand back the grant id. */
  async function grant(
    projectId: string,
    capabilities: Record<string, boolean | string>,
    baseRevision: number | typeof PROJECT_CAPABILITIES_CREATE_MARKER,
    options: { sign?: boolean; createdAtIso?: string } = {},
  ): Promise<string> {
    const createdAtIso = options.createdAtIso ?? NOW_ISO;
    const proposalDigest = digest(projectCapabilitiesProposalPayload({ capabilities, baseRevision }));
    const requestId = `${PROJECT_CAPABILITIES_DIGEST_PREFIX}${digest(
      projectCapabilitiesDigestPayload({ projectId, proposalDigest, createdAtIso }),
    )}`;
    const requested = await requestUseCase.execute({
      requestId,
      projectId,
      kind: 'action-decision',
      actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
      expectedHeadSha: null,
      proposalDigest,
      policyRevision: 'pol-1',
      nowIso: createdAtIso,
    } as never);
    expect(requested.outcome).toBe('requested');
    if (options.sign !== false) {
      await signer.writeApprovedAnswer({
        id: requestId,
        projectId,
        actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
        expectedHeadSha: null,
        decisionRevision: 'dec-1',
        grantId: `grant-${requestId}`,
      });
    }
    return `grant-${requestId}`;
  }
  return { state, requestRepo, profileRepo, requestUseCase, resolve, register, update, grant, signer, capabilityGrantGuard: capabilityGuard };
}

const CAPS_A = { shellTestRunner: true, 'openai/gpt-5': true };
const CAPS_B = { shellTestRunner: false, 'openai/gpt-5': true };

describe('project capability grants: registration', () => {
  it('refuses a registration with capabilities and no grant, and persists nothing', async () => {
    const h = harness();
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A });
    expect(result.outcome).toBe('rejected');
    expect(result.outcome === 'rejected' && result.reason).toContain('owner grant');
    expect(h.profileRepo.profiles.size).toBe(0);
  });

  it('registers with a signed grant bound to the create marker and that exact map', async () => {
    const h = harness();
    const grantId = await h.grant('atlas', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER);
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId });
    expect(result.outcome).toBe('registered');
    expect(h.profileRepo.profiles.get('atlas')?.runnerCapabilities).toEqual(CAPS_A);
  });

  it('accepts the same map in another key order under the same grant', async () => {
    const h = harness();
    const grantId = await h.grant('atlas', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER);
    const reordered = { 'openai/gpt-5': true, shellTestRunner: true };
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: reordered, capabilityGrantId: grantId });
    expect(result.outcome).toBe('registered');
  });

  it('refuses a grant approved for a different map', async () => {
    const h = harness();
    const grantId = await h.grant('atlas', CAPS_B, PROJECT_CAPABILITIES_CREATE_MARKER);
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId });
    expect(result.outcome).toBe('rejected');
    expect(h.profileRepo.profiles.size).toBe(0);
  });

  it('refuses a grant that was requested but never signed', async () => {
    const h = harness();
    const grantId = await h.grant('atlas', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER, { sign: false });
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId });
    expect(result.outcome).toBe('rejected');
  });

  it('refuses a grant recorded for another project', async () => {
    const h = harness();
    const grantId = await h.grant('other', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER);
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId });
    expect(result.outcome).toBe('rejected');
  });

  it('refuses a grant a day after it was created (the trusted clock measures the expiry)', async () => {
    const h = harness();
    const grantId = await h.grant('atlas', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER);
    h.state.nowIso = '2026-12-14T12:00:00.000Z';
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId });
    expect(result.outcome).toBe('rejected');
    expect(result.outcome === 'rejected' && result.reason).toContain('grant-expired');
    h.state.nowIso = '2026-12-14T11:59:59.000Z';
    expect(
      (await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: grantId })).outcome,
    ).toBe('registered');
  });

  it('keeps registering an empty capability map with no grant', async () => {
    const h = harness();
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: {} });
    expect(result.outcome).toBe('registered');
  });

  it('refuses a capability registration when no guard is configured', async () => {
    const profileRepo = new ProfileRepo();
    const result = await new RegisterProjectProfileUseCase({ profileRepo }).execute({
      ...REGISTER_BASE,
      runnerCapabilities: CAPS_A,
    });
    expect(result.outcome).toBe('rejected');
    expect(profileRepo.profiles.size).toBe(0);
  });

  it('refuses an accessor-carrying capability map without running the getter', async () => {
    const h = harness();
    let calls = 0;
    const hostile = Object.defineProperty({}, 'shellTestRunner', {
      enumerable: true,
      get: () => {
        calls += 1;
        return true;
      },
    });
    const result = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: hostile as never });
    expect(result.outcome).toBe('rejected');
    expect(calls).toBe(0);
  });
});

describe('project capability grants: update', () => {
  async function registered(h: ReturnType<typeof harness>) {
    const g = await h.grant('atlas', CAPS_A, PROJECT_CAPABILITIES_CREATE_MARKER);
    const r = await h.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: g });
    expect(r.outcome).toBe('registered');
    return g;
  }

  it('refuses a capability change with no grant and keeps the stored map', async () => {
    const h = harness();
    await registered(h);
    const result = await h.update.execute({ projectId: 'atlas', expectedRevision: 0, changes: { runnerCapabilities: CAPS_B } });
    expect(result.outcome).toBe('rejected');
    expect(h.profileRepo.profiles.get('atlas')?.runnerCapabilities).toEqual(CAPS_A);
  });

  it('applies a capability change under a grant bound to the stored revision', async () => {
    const h = harness();
    await registered(h);
    const g = await h.grant('atlas', CAPS_B, 0);
    const result = await h.update.execute({
      projectId: 'atlas',
      expectedRevision: 0,
      changes: { runnerCapabilities: CAPS_B },
      capabilityGrantId: g,
    });
    expect(result.outcome).toBe('updated');
    expect(h.profileRepo.profiles.get('atlas')?.runnerCapabilities).toEqual(CAPS_B);
  });

  it('refuses a replay of an applied grant (the revision moved)', async () => {
    const h = harness();
    await registered(h);
    const g = await h.grant('atlas', CAPS_B, 0);
    await h.update.execute({ projectId: 'atlas', expectedRevision: 0, changes: { runnerCapabilities: CAPS_B }, capabilityGrantId: g });
    // Put the map back under its own grant, then replay the first grant.
    const back = await h.grant('atlas', CAPS_A, 1);
    expect(
      (await h.update.execute({ projectId: 'atlas', expectedRevision: 1, changes: { runnerCapabilities: CAPS_A }, capabilityGrantId: back })).outcome,
    ).toBe('updated');
    const replay = await h.update.execute({
      projectId: 'atlas',
      expectedRevision: 2,
      changes: { runnerCapabilities: CAPS_B },
      capabilityGrantId: g,
    });
    expect(replay.outcome).toBe('rejected');
    expect(h.profileRepo.profiles.get('atlas')?.runnerCapabilities).toEqual(CAPS_A);
  });

  it('refuses a grant that went stale because a probe raised the revision, and says so', async () => {
    const h = harness();
    await registered(h);
    const g = await h.grant('atlas', CAPS_B, 0);
    const stored = h.profileRepo.profiles.get('atlas') as ProjectProfileRecord;
    h.profileRepo.profiles.set('atlas', { ...stored, revision: 1 });
    const result = await h.update.execute({
      projectId: 'atlas',
      expectedRevision: 1,
      changes: { runnerCapabilities: CAPS_B },
      capabilityGrantId: g,
    });
    expect(result.outcome).toBe('rejected');
    expect(result.outcome === 'rejected' && result.reason).toContain('probe raises the revision');
  });

  it('refuses a registration grant on an update, and an update grant on a registration', async () => {
    const h2 = harness();
    await registered(h2);
    const wrong = await h2.update.execute({
      projectId: 'atlas',
      expectedRevision: 0,
      changes: { runnerCapabilities: CAPS_B },
      capabilityGrantId: await h2.grant('atlas', CAPS_B, PROJECT_CAPABILITIES_CREATE_MARKER),
    });
    expect(wrong.outcome).toBe('rejected');
    const h3 = harness();
    const updateGrant = await h3.grant('atlas', CAPS_A, 0);
    const reg = await h3.register.execute({ ...REGISTER_BASE, runnerCapabilities: CAPS_A, capabilityGrantId: updateGrant });
    expect(reg.outcome).toBe('rejected');
  });

  it('leaves every other field editable with no grant, and re-sending the stored map needs none', async () => {
    const h = harness();
    await registered(h);
    const other = await h.update.execute({ projectId: 'atlas', expectedRevision: 0, changes: { displayName: 'Atlas 2', maxConcurrentLanes: 4 } });
    expect(other.outcome).toBe('updated');
    const same = await h.update.execute({ projectId: 'atlas', expectedRevision: 1, changes: { runnerCapabilities: { 'openai/gpt-5': true, shellTestRunner: true } } });
    expect(same.outcome).toBe('updated');
  });

  it('refuses a capability change when no guard is configured', async () => {
    const h = harness();
    await registered(h);
    const result = await new UpdateProjectProfileUseCase({ profileRepo: h.profileRepo }).execute({
      projectId: 'atlas',
      expectedRevision: 0,
      changes: { runnerCapabilities: CAPS_B },
    });
    expect(result.outcome).toBe('rejected');
  });
});

describe('project capabilities request side', () => {
  const proposalDigest = 'a'.repeat(64);
  const idFor = (createdAtIso: string, projectId = 'atlas', digestValue = proposalDigest) =>
    `${PROJECT_CAPABILITIES_DIGEST_PREFIX}${digest(
      projectCapabilitiesDigestPayload({ projectId, proposalDigest: digestValue, createdAtIso }),
    )}`;
  const request = (overrides: Record<string, unknown> = {}) => ({
    requestId: idFor(NOW_ISO),
    projectId: 'atlas',
    kind: 'action-decision',
    actionScope: PROJECT_CAPABILITIES_ACTION_SCOPE,
    expectedHeadSha: null,
    proposalDigest,
    policyRevision: 'pol-1',
    nowIso: NOW_ISO,
    ...overrides,
  });
  const useCase = (clock: { nowIso: () => string } | null = { nowIso: () => NOW_ISO }, withDigest = true) =>
    new RequestScopedDecisionUseCase({
      requestRepo: new RequestRepo(),
      ...(withDigest ? { computeDigest: digest } : {}),
      ...(clock === null ? {} : { shadowImportClock: clock }),
    });

  it('records a digest-bound request inside the clock window', async () => {
    expect((await useCase().execute(request() as never)).outcome).toBe('requested');
  });

  it('refuses a far-future creation instant', async () => {
    const future = '2099-01-01T00:00:00Z';
    const result = await useCase().execute(request({ nowIso: future, requestId: idFor(future) }) as never);
    expect(result).toEqual({ outcome: 'rejected', reason: 'project-capabilities-created-at-out-of-window' });
  });

  it('refuses a request id that does not carry the digest of its coordinates', async () => {
    const result = await useCase().execute(request({ requestId: idFor(NOW_ISO, 'other') }) as never);
    expect(result).toEqual({ outcome: 'rejected', reason: 'project-capabilities-request-digest-mismatch' });
  });

  it('refuses a non-hex proposal digest, a head, a missing clock and a missing digest function', async () => {
    expect(await useCase().execute(request({ proposalDigest: 'nothex', requestId: idFor(NOW_ISO, 'atlas', 'nothex') }) as never)).toEqual({
      outcome: 'rejected',
      reason: 'project-capabilities-proposal-digest-invalid',
    });
    expect(await useCase().execute(request({ expectedHeadSha: 'abc' }) as never)).toEqual({
      outcome: 'rejected',
      reason: 'project-capabilities-head-forbidden',
    });
    expect(await useCase(null).execute(request() as never)).toEqual({
      outcome: 'rejected',
      reason: 'project-capabilities-clock-unavailable',
    });
    expect(await useCase(undefined, false).execute(request() as never)).toEqual({
      outcome: 'rejected',
      reason: 'project-capabilities-digest-unavailable',
    });
  });
});

describe('snapshotRunnerCapabilities', () => {
  it('copies plain data once and refuses everything else', () => {
    expect(snapshotRunnerCapabilities({ a: true, b: 'x' })).toEqual({ a: true, b: 'x' });
    expect(snapshotRunnerCapabilities({ a: 1 })).toBeNull();
    expect(snapshotRunnerCapabilities([])).toBeNull();
    expect(snapshotRunnerCapabilities(JSON.parse('{"__proto__": true}'))).toBeNull();
    expect(Object.isFrozen(snapshotRunnerCapabilities({ a: true }))).toBe(true);
  });
  it('produces a key-order independent proposal payload', () => {
    expect(projectCapabilitiesProposalPayload({ capabilities: { a: true, b: false }, baseRevision: 3 })).toBe(
      projectCapabilitiesProposalPayload({ capabilities: { b: false, a: true }, baseRevision: 3 }),
    );
    expect(projectCapabilitiesProposalPayload({ capabilities: { a: true }, baseRevision: 3 })).not.toBe(
      projectCapabilitiesProposalPayload({ capabilities: { a: true }, baseRevision: 4 }),
    );
  });
});
