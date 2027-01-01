/**
 * Merge grants, owner items and the shadow-import check accept either
 * repository name. A grant or item recorded under the earlier name
 * authorizes the same pull request under the current one and the other way
 * round, while a look-alike owner or name and a different repository stay
 * blocked. The clock and id source are always injected; the in-memory
 * CoordinationRequestRepositoryAdapter backs every issue and resolve.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  SHADOW_IMPORT_ACTION_SCOPE,
  SHADOW_IMPORT_DIGEST_PREFIX,
  shadowImportDigestPayload,
} from '../../../domain/coordination-records.js';
import type {
  AuthorizationConsumptionRecord,
  CoordinationRequestRecord,
} from '../../../domain/coordination-records.js';
import type { ProjectProfileRecord } from '../../../domain/coordination-records.js';
import {
  ownerItemKeys,
  ownerItemMergeKey,
  OwnerItem,
} from '../../../domain/entities/OwnerItem.js';
import type { OwnerItemRecord } from '../../../domain/owner-item-records.js';
import { CoordinationRequestRepositoryAdapter } from '../../../infrastructure/adapters/CoordinationRequestRepositoryAdapter.adapter.js';
import type { ProjectProfileRepositoryPort } from '../../ports/out/ProjectProfileRepositoryPort.out-port.js';
import type {
  IssueMergeGrantRequest,
  PolicyGrantClock,
  PolicyGrantIdSource,
} from '../../ports/in/IssueMergeGrantPort.in-port.js';
import type { CoordinationRequestRepositoryPort } from '../../ports/out/CoordinationRequestRepositoryPort.out-port.js';
import { IssueMergeGrantUseCase } from '../IssueMergeGrantUseCase.use-case.js';
import { ResolveActionAuthorizationUseCase } from '../ResolveActionAuthorizationUseCase.use-case.js';
import { createSignedDecisionFixture } from './signed-decision-fixture.js';

const NOW_ISO = '2026-11-02T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
const REV = '309ab8c40bf2';
const NUMBER = 12;
const EARLIER = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const CURRENT = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const LOOK_ALIKE = { owner: 'martinkrakowski2', repo: 'fleet-waves' };
const OTHER = { owner: 'other-owner', repo: 'fleet-waves' };

/** The real port the composition root injects, stubbed here for the revision. */
class StubProfileRepository implements ProjectProfileRepositoryPort {
  constructor(private readonly revision: string | null) {}

  async saveProfile(): Promise<void> {}

  async findProfileById(): Promise<ProjectProfileRecord | null> {
    if (this.revision === null) {
      return null;
    }
    return {
      projectId: 'project-example',
      policyRevision: this.revision,
    } as ProjectProfileRecord;
  }

  async listProfiles(): Promise<readonly ProjectProfileRecord[]> {
    return [];
  }
}

function countingClock(): PolicyGrantClock {
  const state = { calls: 0 };
  return {
    nowIso() {
      state.calls += 1;
      return new Date(new Date(NOW_ISO).getTime() + (state.calls - 1) * 1000).toISOString();
    },
  };
}

function countingIds(): PolicyGrantIdSource {
  const state = { requestCalls: 0, grantCalls: 0 };
  return {
    newRequestId() {
      state.requestCalls += 1;
      return `request-example-${state.requestCalls}`;
    },
    newGrantId() {
      state.grantCalls += 1;
      return `grant-example-${state.grantCalls}`;
    },
  };
}

function issueMergeRequest(
  repository: { owner: string; repo: string },
  overrides: Partial<IssueMergeGrantRequest> = {},
): IssueMergeGrantRequest {
  return {
    projectId: 'project-example',
    repository,
    pullRequestNumber: NUMBER,
    expectedHeadSha: HEAD,
    forgeKind: 'merge-pr',
    settingRevision: REV,
    deadlineIso: '2026-11-02T10:00:10.000Z',
    ...overrides,
  };
}

function mergeGrantRecord(
  repository: { owner: string; repo: string },
  overrides: Partial<CoordinationRequestRecord> = {},
): CoordinationRequestRecord {
  return {
    id: 'request-merge-a',
    projectId: 'project-example',
    kind: 'action-decision',
    state: 'approved',
    actionScope: 'forge:merge-pr',
    expectedHeadSha: HEAD,
    proposalDigest: 'digest-merge-a',
    policyRevision: REV,
    decisionRevision: 'policy:merge@' + REV,
    grantId: 'grant-merge-a',
    consumptions: [],
    acknowledgements: [],
    deliveryStatus: 'delivered',
    deliveryGapReason: null,
    revision: 1,
    createdAtIso: '2026-11-02T09:59:00.000Z',
    updatedAtIso: '2026-11-02T09:59:00.000Z',
    mergeGrant: { repository, pullRequestNumber: NUMBER },
    ...overrides,
  };
}

/** An owner record that carries a merge grant on a non-policy revision, so the no-id resolve path runs. */
function ownerMergeGrantRecord(
  repository: { owner: string; repo: string },
  overrides: Partial<CoordinationRequestRecord> = {},
): CoordinationRequestRecord {
  return mergeGrantRecord(repository, {
    id: 'request-owner-merge',
    decisionRevision: 'dec-owner-1',
    grantId: 'grant-owner-merge',
    ...overrides,
  });
}

function consumptionRecord(): AuthorizationConsumptionRecord {
  return {
    consumptionId: 'consumption-merge-a',
    grantId: 'grant-merge-a',
    requestId: 'request-merge-a',
    actionId: 'action-example-1',
    attemptId: 'attempt-example-1',
    expectedHeadSha: HEAD,
    consumedAtIso: '2026-11-02T10:01:00.000Z',
  };
}

function resolveMergeGrant(
  requestRepo: CoordinationRequestRepositoryPort,
  repository: { owner: string; repo: string },
  overrides: { expectedHeadSha?: string; authorizationGrantId?: string } = {},
) {
  return new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
    projectId: 'project-example',
    actionScope: 'forge:merge-pr',
    expectedHeadSha: overrides.expectedHeadSha ?? HEAD,
    authorizationGrantId: overrides.authorizationGrantId ?? 'grant-merge-a',
    repository: { ...repository },
    pullRequestNumber: NUMBER,
  });
}

function inMemoryRepository(): CoordinationRequestRepositoryPort {
  const records = new Map<string, CoordinationRequestRecord>();
  return {
    async saveRequest(record: CoordinationRequestRecord): Promise<void> {
      records.set(record.id, { ...record });
    },
    async findRequestById(id: string): Promise<CoordinationRequestRecord | null> {
      const found = records.get(id);
      return found ? { ...found } : null;
    },
    async findRequestByGrantId(grantId: string): Promise<CoordinationRequestRecord | null> {
      for (const record of records.values()) {
        if (record.grantId === grantId) {
          return { ...record };
        }
      }
      return null;
    },
    async listRequests(projectId?: string): Promise<readonly CoordinationRequestRecord[]> {
      const all = Array.from(records.values());
      return projectId === undefined ? all : all.filter((r) => r.projectId === projectId);
    },
  };
}

describe('repository-name merge grants', () => {
  it('a grant under the earlier name authorizes the current one', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    const result = await new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      authorizationGrantId: 'grant-merge-a',
      repository: { ...CURRENT },
      pullRequestNumber: NUMBER,
    });
    expect(result.outcome).toBe('authorized');
    if (result.outcome === 'authorized') {
      expect(result.grantId).toBe('grant-merge-a');
    }
  });

  it('a grant under the current name authorizes the earlier one', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(CURRENT));
    const result = await new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      authorizationGrantId: 'grant-merge-a',
      repository: { ...EARLIER },
      pullRequestNumber: NUMBER,
    });
    expect(result.outcome).toBe('authorized');
  });

  it('a consumed, cancelled or expired grant authorizes nothing under the other name', async () => {
    const untouched = inMemoryRepository();
    await untouched.saveRequest(mergeGrantRecord(EARLIER));
    expect((await resolveMergeGrant(untouched, CURRENT)).outcome).toBe('authorized');

    for (const state of ['cancelled', 'expired'] as const) {
      const requestRepo = inMemoryRepository();
      await requestRepo.saveRequest(mergeGrantRecord(EARLIER, { state }));
      const result = await resolveMergeGrant(requestRepo, CURRENT);
      expect(result).toMatchObject({
        outcome: 'blocked',
        reason: `recorded request request-merge-a is ${state}, which does not authorize an action`,
      });
    }

    const consumed = inMemoryRepository();
    await consumed.saveRequest(mergeGrantRecord(EARLIER, { consumptions: [consumptionRecord()] }));
    expect(await resolveMergeGrant(consumed, CURRENT)).toMatchObject({
      outcome: 'blocked',
      reason: 'grant grant-merge-a is already consumed by another action',
    });
  });

  it('a grant for another head authorizes nothing under the other name', async () => {
    const otherHead = 'b'.repeat(40);
    const untouched = inMemoryRepository();
    await untouched.saveRequest(mergeGrantRecord(EARLIER));
    expect((await resolveMergeGrant(untouched, CURRENT)).outcome).toBe('authorized');

    const movedHead = inMemoryRepository();
    await movedHead.saveRequest(mergeGrantRecord(EARLIER, { expectedHeadSha: otherHead }));
    expect(await resolveMergeGrant(movedHead, CURRENT)).toMatchObject({
      outcome: 'blocked',
      reason: `grant grant-merge-a authorizes forge:merge-pr at ${otherHead}, not forge:merge-pr at ${HEAD}`,
    });

    const requestRepo = inMemoryRepository();
    const grant = ownerMergeGrantRecord(EARLIER, { expectedHeadSha: otherHead });
    await requestRepo.saveRequest(grant);
    const signer = createSignedDecisionFixture();
    await signer.writeApprovedAnswer(grant);
    const withoutGrantId = await new ResolveActionAuthorizationUseCase({
      requestRepo,
      ...signer.deps,
    }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      repository: { ...CURRENT },
      pullRequestNumber: NUMBER,
    });
    expect(withoutGrantId.outcome).toBe('blocked');
  });

  it('the name match accepts letter case and one .git ending', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    for (const repository of [
      { owner: 'MartinKrakowski', repo: 'Fleet-Waves' },
      { owner: 'martinkrakowski', repo: 'fleet-waves.git' },
      { owner: 'martinkrakowski', repo: 'fleet-waves.GIT' },
    ]) {
      expect((await resolveMergeGrant(requestRepo, repository)).outcome).toBe('authorized');
    }
  });

  it('a name with anything else added is another repository', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    for (const repository of [
      { owner: 'martinkrakowski', repo: 'fleet-waves.git.git' },
      { owner: 'martinkrakowski', repo: 'fleet-waves.' },
      { owner: 'martinkrakowski', repo: 'fleet_waves' },
      { owner: 'martinkrakowski', repo: '.git' },
    ]) {
      expect(await resolveMergeGrant(requestRepo, repository)).toMatchObject({
        outcome: 'blocked',
        reason: 'grant grant-merge-a authorizes martinkrakowski/fleet-v2 pull request 12',
      });
    }
  });

  it('a second grant under the other name is issued and cancels the first', async () => {
    const repository = new CoordinationRequestRepositoryAdapter();
    const useCase = new IssueMergeGrantUseCase({
      requestRepo: repository,
      clock: countingClock(),
      ids: countingIds(),
      profileRepo: new StubProfileRepository(REV),
    });
    const first = await useCase.issueMergeGrant(issueMergeRequest(EARLIER));
    expect(first).toMatchObject({ outcome: 'issued', grantId: 'grant-example-1' });
    const second = await useCase.issueMergeGrant(issueMergeRequest(CURRENT));
    expect(second).toMatchObject({
      outcome: 'issued',
      grantId: 'grant-example-2',
      cancelledGrantIds: ['grant-example-1'],
    });
    expect((await repository.findRequestById('request-example-1'))?.state).toBe('cancelled');
    expect((await repository.findRequestById('request-example-2'))?.state).toBe('approved');
  });

  it('a grant for another pull request number is still blocked', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    const result = await new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      authorizationGrantId: 'grant-merge-a',
      repository: { ...CURRENT },
      pullRequestNumber: NUMBER + 1,
    });
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason: 'grant grant-merge-a authorizes martinkrakowski/fleet-v2 pull request 12',
    });
  });

  it('a grant for another repository is still blocked', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    const result = await new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      authorizationGrantId: 'grant-merge-a',
      repository: { ...OTHER },
      pullRequestNumber: NUMBER,
    });
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason: 'grant grant-merge-a authorizes martinkrakowski/fleet-v2 pull request 12',
    });
  });

  it('a look-alike name is blocked', async () => {
    const requestRepo = inMemoryRepository();
    await requestRepo.saveRequest(mergeGrantRecord(EARLIER));
    for (const repository of [LOOK_ALIKE, { owner: 'martinkrakowski/fleet-v2', repo: 'x' }]) {
      const result = await new ResolveActionAuthorizationUseCase({ requestRepo }).resolveActionAuthorization({
        projectId: 'project-example',
        actionScope: 'forge:merge-pr',
        expectedHeadSha: HEAD,
        authorizationGrantId: 'grant-merge-a',
        repository: { ...repository },
        pullRequestNumber: NUMBER,
      });
      expect(result.outcome).toBe('blocked');
    }
  });

  it('an owner record carrying a merge grant resolves under the other name without a grant id', async () => {
    const requestRepo = inMemoryRepository();
    const grant = ownerMergeGrantRecord(EARLIER);
    await requestRepo.saveRequest(grant);
    const signer = createSignedDecisionFixture();
    await signer.writeApprovedAnswer(grant);
    const result = await new ResolveActionAuthorizationUseCase({
      requestRepo,
      ...signer.deps,
    }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      repository: { ...CURRENT },
      pullRequestNumber: NUMBER,
    });
    expect(result.outcome).toBe('authorized');
    const lookAlike = await new ResolveActionAuthorizationUseCase({
      requestRepo,
      ...signer.deps,
    }).resolveActionAuthorization({
      projectId: 'project-example',
      actionScope: 'forge:merge-pr',
      expectedHeadSha: HEAD,
      repository: { ...LOOK_ALIKE },
      pullRequestNumber: NUMBER,
    });
    expect(lookAlike.outcome).toBe('blocked');
  });
});

describe('repository-name shadow import grants', () => {
  const EXPIRES_AT_ISO = '2026-12-16T00:00:00Z';

  function digest(payload: string): string {
    return createHash('sha256').update(payload).digest('hex');
  }

  function shadowGrantRecord(
    repository: { owner: string; repo: string },
    overrides: Partial<CoordinationRequestRecord> = {},
  ): CoordinationRequestRecord {
    const payload = shadowImportDigestPayload({ repository, expiresAtIso: EXPIRES_AT_ISO });
    if (!payload.ok) {
      throw new Error('expected the shadow grant coordinates to parse');
    }
    const requestId = `${SHADOW_IMPORT_DIGEST_PREFIX}${digest(payload.value)}`;
    return {
      id: requestId,
      projectId: 'project-example',
      kind: 'action-decision',
      state: 'approved',
      actionScope: SHADOW_IMPORT_ACTION_SCOPE,
      expectedHeadSha: null,
      proposalDigest: 'sha256-proposal',
      policyRevision: REV,
      decisionRevision: 'dec-shadow-1',
      grantId: 'grant-shadow',
      consumptions: [],
      acknowledgements: [],
      deliveryStatus: 'delivered',
      deliveryGapReason: null,
      revision: 1,
      createdAtIso: NOW_ISO,
      updatedAtIso: NOW_ISO,
      shadowImportGrant: { repository, expiresAtIso: EXPIRES_AT_ISO },
      ...overrides,
    };
  }

  function shadowUseCase(
    requestRepo: CoordinationRequestRepositoryPort,
    transport: ReturnType<typeof createSignedDecisionFixture>['deps']['decisionTransport'],
  ): ResolveActionAuthorizationUseCase {
    return new ResolveActionAuthorizationUseCase({
      requestRepo,
      decisionTransport: transport,
      computeDigest: digest,
      shadowImportClock: { nowIso: () => NOW_ISO },
    });
  }

  it('a standing grant under the earlier name imports the current one', async () => {
    const requestRepo = inMemoryRepository();
    const grant = shadowGrantRecord(EARLIER);
    await requestRepo.saveRequest(grant);
    const signer = createSignedDecisionFixture();
    await signer.writeApprovedAnswer(grant);
    const result = await shadowUseCase(requestRepo, signer.deps.decisionTransport)
      .resolveActionAuthorization({
        projectId: 'project-example',
        actionScope: SHADOW_IMPORT_ACTION_SCOPE,
        expectedHeadSha: '',
        authorizationGrantId: 'grant-shadow',
        repository: { ...CURRENT },
      });
    expect(result).toMatchObject({ outcome: 'authorized', grantId: 'grant-shadow' });
  });

  it('a look-alike name is still refused for a shadow import', async () => {
    const requestRepo = inMemoryRepository();
    const grant = shadowGrantRecord(EARLIER);
    await requestRepo.saveRequest(grant);
    const signer = createSignedDecisionFixture();
    await signer.writeApprovedAnswer(grant);
    const result = await shadowUseCase(requestRepo, signer.deps.decisionTransport)
      .resolveActionAuthorization({
        projectId: 'project-example',
        actionScope: SHADOW_IMPORT_ACTION_SCOPE,
        expectedHeadSha: '',
        authorizationGrantId: 'grant-shadow',
        repository: { ...LOOK_ALIKE },
      });
    expect(result).toEqual({ outcome: 'blocked', reason: 'grant-wrong-repository' });
  });
});

describe('repository-name owner items', () => {
  const ITEM_NOW = '2026-10-27T10:00:00.000Z';

  function mergeItem(repository: { owner: string; repo: string }): OwnerItemRecord {
    const result = OwnerItem.open(
      {
        itemId: 'oi-example-1',
        projectId: 'example-project',
        kind: 'merge',
        subject: null,
        refs: [{ kind: 'pr', repository: `${repository.owner}/${repository.repo}`, number: 251 }],
        blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
        createdBy: 'orch-example-1',
      },
      ITEM_NOW,
    );
    if (!result.success) {
      throw new Error('expected the owner item to open');
    }
    return result.value.toRecord();
  }

  it('a merge item recorded under one name is found and closed under the other', () => {
    const underEarlier = mergeItem(EARLIER);
    const underCurrent = mergeItem(CURRENT);
    // The store keys each item by its natural merge key, computed on read, so
    // both names land on one key and the item is found under either name.
    expect(ownerItemKeys(underEarlier)).toEqual(ownerItemKeys(underCurrent));
    expect(ownerItemMergeKey('example-project', 'martinkrakowski/fleet-v2', 251)).toBe(
      ownerItemMergeKey('example-project', 'martinkrakowski/fleet-waves', 251),
    );
    const item = OwnerItem.create(JSON.parse(JSON.stringify(underEarlier)));
    expect(item.success).toBe(true);
    if (!item.success) {
      return;
    }
    const closed = item.value.observePullRequest({
      repository: `${CURRENT.owner}/${CURRENT.repo}`,
      number: 251,
      state: 'closed',
      source: 'forge-observation',
      observedAtIso: '2026-10-27T10:05:00.000Z',
    });
    expect(closed.success).toBe(true);
    if (closed.success) {
      expect(closed.value.toRecord().state).toBe('closed');
    }
  });

  it('an item holding both names as refs stays readable', () => {
    const opened = OwnerItem.open(
      {
        itemId: 'oi-example-2',
        projectId: 'example-project',
        kind: 'decision',
        subject: null,
        refs: [
          { kind: 'question', id: 'q-example-1' },
          { kind: 'pr', repository: `${EARLIER.owner}/${EARLIER.repo}`, number: 251 },
          { kind: 'pr', repository: `${CURRENT.owner}/${CURRENT.repo}`, number: 251 },
        ],
        blocks: [{ kind: 'lane', ref: '2026-10-27_example/A1' }],
        createdBy: 'orch-example-1',
      },
      ITEM_NOW,
    );
    if (!opened.success) {
      throw new Error('expected the owner item with both names as refs to open');
    }
    const record = opened.value.toRecord();
    expect(record.refs).toHaveLength(3);
    const read = OwnerItem.create(JSON.parse(JSON.stringify(record)));
    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.value.toRecord()).toEqual(record);
    }
  });
});
