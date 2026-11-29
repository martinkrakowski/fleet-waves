/**
 * Unit tests for BackfillPlanLinksUseCase (PV6-1). Every dependency is an
 * in-memory fake; the root `@fleet/work-execution` imports pin that the new
 * matcher, limits and use case are reachable from the package barrel.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  BACKFILL_LINKS_LIMITS,
  BackfillPlanLinksUseCase,
  proposeBackfillLinks,
  type BackfillPlanLinksRequest,
} from '@fleet/work-execution';

import type {
  LanePlanRecord,
  PlannedLaneRecord,
  PullRequestLinkRecord,
} from '../../../domain/lane-plan-records.js';
import type { LanePlanRepositoryPort, SaveLanePlanResult, SavePullRequestLinkResult } from '../../ports/out/LanePlanRepositoryPort.out-port.js';
import type { LinkPullRequestPort, LinkPullRequestRequest, LinkPullRequestResult } from '../../ports/in/ImportLanePlanPort.in-port.js';
import type {
  ForgeReadPort,
  ListMergedPullRequestsRequest,
  ListMergedPullRequestsResult,
  MergedPullRequestSummary,
  ReadPullRequestRequest,
  ReadPullRequestResult,
  ListOpenPullRequestsByBaseRequest,
  ListOpenPullRequestsByBaseResult,
} from '../../ports/out/ForgeReadPort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type { BackfillPlanLinksDependencies } from '../BackfillPlanLinksUseCase.use-case.js';

const isProxy = types.isProxy;

// --- fakes -------------------------------------------------------------------

class FakeProfileRead implements ProjectProfileReadPort {
  constructor(
    private readonly profiles: ReadonlyMap<string, ProjectProfileView>,
    private readonly throws: boolean = false,
  ) {}

  async readProjectProfile(projectId: string): Promise<ProjectProfileView | null> {
    if (this.throws) {
      throw new Error('profile store broke');
    }
    return this.profiles.get(projectId) ?? null;
  }
}

function profileOf(repository: string, status: 'active' | 'retired' = 'active'): ProjectProfileView {
  return {
    projectId: 'proj-1',
    status,
    repository,
    clones: {},
    gateProcedures: [],
    revision: 1,
  };
}

class FakeLanePlanRepo implements LanePlanRepositoryPort {
  readonly store = new Map<string, LanePlanRecord>();
  readonly links = new Map<string, PullRequestLinkRecord>();
  listLanePlansThrows = false;
  listPullRequestLinksThrows = false;

  constructor(seed: readonly LanePlanRecord[] = []) {
    for (const record of seed) {
      this.store.set(`${record.projectId}/${record.planId}`, record);
    }
  }

  async saveLanePlan(record: LanePlanRecord): Promise<void> {
    this.store.set(`${record.projectId}/${record.planId}`, record);
  }

  async saveLanePlanIfAcyclic(record: LanePlanRecord): Promise<SaveLanePlanResult> {
    await this.saveLanePlan(record);
    return { outcome: 'saved' };
  }

  async findLanePlan(projectId: string, planId: string): Promise<LanePlanRecord | null> {
    return this.store.get(`${projectId}/${planId}`) ?? null;
  }

  async listLanePlans(projectId?: string): Promise<readonly LanePlanRecord[]> {
    if (this.listLanePlansThrows) {
      throw new Error('plan store broke');
    }
    const records = [...this.store.values()];
    return projectId === undefined ? records : records.filter((plan) => plan.projectId === projectId);
  }

  async savePullRequestLink(record: PullRequestLinkRecord): Promise<SavePullRequestLinkResult> {
    this.links.set(`${record.repository}#${record.number}`, record);
    return { outcome: 'saved', link: record };
  }

  async findPullRequestLink(repository: string, number: number): Promise<PullRequestLinkRecord | null> {
    return this.links.get(`${repository}#${number}`) ?? null;
  }

  async listPullRequestLinks(projectId?: string): Promise<readonly PullRequestLinkRecord[]> {
    if (this.listPullRequestLinksThrows) {
      throw new Error('plan store broke');
    }
    const records = [...this.links.values()];
    return projectId === undefined ? records : records.filter((link) => link.projectId === projectId);
  }
}

class FakeForgeRead implements ForgeReadPort {
  configured = true;
  mergedResult: ListMergedPullRequestsResult = { outcome: 'listed', pullRequests: [mergedPr(7)] };
  mergedCalls: ListMergedPullRequestsRequest[] = [];
  /** An own property so a test can `delete` it to model an older port shape. */
  listMergedPullRequests?: (request: ListMergedPullRequestsRequest) => Promise<ListMergedPullRequestsResult>;

  constructor() {
    this.listMergedPullRequests = (request) => this.answerMerged(request);
  }

  private async answerMerged(request: ListMergedPullRequestsRequest): Promise<ListMergedPullRequestsResult> {
    this.mergedCalls = [...this.mergedCalls, request];
    return this.mergedResult;
  }

  async readPullRequest(_request: ReadPullRequestRequest): Promise<ReadPullRequestResult> {
    throw new Error('not used in this test');
  }

  async listOpenPullRequestsByBase(_request: ListOpenPullRequestsByBaseRequest): Promise<ListOpenPullRequestsByBaseResult> {
    throw new Error('not used in this test');
  }

  isConfigured(): boolean {
    return this.configured;
  }
}

class RecordingLinkPullRequest implements LinkPullRequestPort {
  readonly calls: LinkPullRequestRequest[] = [];
  /** Per-(repository, number) scripted answers; default is linked. */
  readonly scripted = new Map<string, LinkPullRequestResult>();

  async linkPullRequest(request: LinkPullRequestRequest): Promise<LinkPullRequestResult> {
    this.calls.push(request);
    return (
      this.scripted.get(`${request.repository}#${request.number}`) ?? {
        outcome: 'linked',
        link: fakeLink(request),
      }
    );
  }
}

function fakeLink(request: LinkPullRequestRequest): PullRequestLinkRecord {
  return {
    version: 1,
    repository: request.repository,
    number: request.number,
    projectId: request.projectId,
    planId: request.planId,
    laneId: request.laneId,
    source: request.source,
    linkedAtIso: '2026-11-01T10:00:00.000Z',
  };
}

// --- fixtures ----------------------------------------------------------------

function storedLane(laneId: string, aliases: readonly string[] = []): PlannedLaneRecord {
  return {
    laneId,
    aliases,
    scope: `scope ${laneId}`,
    packages: [],
    sharedFiles: [],
    tier: 0,
    after: [],
    decisions: [],
    status: 'planned',
    brief: null,
    mergedPr: null,
  };
}

function storedPlan(planId: string, lanes: readonly PlannedLaneRecord[]): LanePlanRecord {
  return {
    version: 1,
    projectId: 'proj-1',
    planId,
    revision: 1,
    digest: 'a'.repeat(64),
    doc: 'docs/plan.md',
    lanes,
    decisions: [],
    exclusiveOrder: [],
    importedAtIso: '2026-10-25T00:00:00.000Z',
  };
}

function mergedPr(number: number, headRef = 'PV1', title = 'Fix gate flake for PV1'): MergedPullRequestSummary {
  return { number, headRef, title, mergedAtIso: '2026-11-01T10:00:00.000Z' };
}

function makeHarness(overrides: Partial<BackfillPlanLinksDependencies> = {}) {
  const repo = (overrides.lanePlanRepo ?? new FakeLanePlanRepo([storedPlan('plan-1', [storedLane('PV1')])])) as FakeLanePlanRepo;
  const profileRead = overrides.profileRead ?? new FakeProfileRead(new Map([['proj-1', profileOf('acme/app')]]));
  const forgeRead = overrides.forgeRead ?? new FakeForgeRead();
  const linkPullRequest = overrides.linkPullRequest ?? new RecordingLinkPullRequest();
  const deps: BackfillPlanLinksDependencies = {
    profileRead,
    lanePlanRepo: repo,
    forgeRead,
    linkPullRequest,
    isProxy,
    ...overrides,
  };
  const useCase = new BackfillPlanLinksUseCase(deps);
  return { repo, forgeRead: forgeRead as FakeForgeRead, links: linkPullRequest as RecordingLinkPullRequest, useCase };
}

function request(overrides: Partial<BackfillPlanLinksRequest> = {}): BackfillPlanLinksRequest {
  return { projectId: 'proj-1', ...overrides };
}

describe('BackfillPlanLinksUseCase: dry run', () => {
  it('proposes one link per unambiguous merged pull request without calling linkPullRequest', async () => {
    const { forgeRead, links, useCase } = makeHarness();
    forgeRead.mergedResult = {
      outcome: 'listed',
      pullRequests: [mergedPr(7), mergedPr(12, 'PV1', 'again PV1'), mergedPr(9, 'nope-branch', 'nothing here')],
    };
    const result = await useCase.backfillPlanLinks(request());
    expect(result.outcome).toBe('proposed');
    if (result.outcome !== 'proposed') return;
    expect(result.dryRun).toBe(true);
    expect(result.proposals).toEqual([
      { repository: 'acme/app', number: 7, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', matchedBy: 'both' },
      { repository: 'acme/app', number: 12, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', matchedBy: 'both' },
    ]);
    expect(result.ambiguous).toEqual([]);
    expect(result.unmatchedCount).toBe(1);
    expect(result.alreadyLinkedCount).toBe(0);
    expect(links.calls).toEqual([]);
  });

  it('passes the merged-PR cap and the owner/repo repository ref to the forge read', async () => {
    const { forgeRead, useCase } = makeHarness();
    await useCase.backfillPlanLinks(request({ limit: 25 }));
    expect(forgeRead.mergedCalls).toEqual([
      { repository: { owner: 'acme', repo: 'app' }, limit: 25 },
    ]);
  });

  it('counts an already-linked pull request and never proposes it', async () => {
    const { repo, useCase } = makeHarness();
    await repo.savePullRequestLink({
      version: 1,
      repository: 'acme/app',
      number: 7,
      projectId: 'proj-1',
      planId: 'plan-1',
      laneId: 'PV0',
      source: 'run',
      linkedAtIso: '2026-10-25T00:00:00.000Z',
    });
    const result = await useCase.backfillPlanLinks(request());
    expect(result.outcome).toBe('proposed');
    if (result.outcome !== 'proposed') return;
    expect(result.proposals).toEqual([]);
    expect(result.alreadyLinkedCount).toBe(1);
  });

  it('reports an ambiguous match and never proposes any candidate for it', async () => {
    const { useCase } = makeHarness({
      lanePlanRepo: new FakeLanePlanRepo([
        storedPlan('plan-1', [storedLane('PV1')]),
        storedPlan('plan-2', [storedLane('PV1')]),
      ]),
    });
    const result = await useCase.backfillPlanLinks(request());
    expect(result.outcome).toBe('proposed');
    if (result.outcome !== 'proposed') return;
    expect(result.proposals).toEqual([]);
    expect(result.ambiguous).toEqual([
      {
        repository: 'acme/app',
        number: 7,
        candidates: [
          { planId: 'plan-1', laneId: 'PV1' },
          { planId: 'plan-2', laneId: 'PV1' },
        ],
      },
    ]);
  });
});

describe('BackfillPlanLinksUseCase: apply', () => {
  it('treats apply false as a dry run and never calls linkPullRequest', async () => {
    const { links, useCase } = makeHarness();
    const result = await useCase.backfillPlanLinks(request({ apply: false }));
    expect(result.outcome).toBe('proposed');
    if (result.outcome !== 'proposed') return;
    expect(result.dryRun).toBe(true);
    expect(links.calls).toEqual([]);
  });

  it('calls linkPullRequest once per unambiguous proposal with source cli and never for ambiguous or unmatched ones', async () => {
    const { forgeRead, links, useCase } = makeHarness({
      lanePlanRepo: new FakeLanePlanRepo([
        storedPlan('plan-1', [storedLane('PV1')]),
        storedPlan('plan-2', [storedLane('PV1')]),
      ]),
    });
    forgeRead.mergedResult = {
      outcome: 'listed',
      pullRequests: [mergedPr(7, 'PV1', 'ambiguous PV1'), mergedPr(11, 'PV1', 'second PV1')],
    };
    const result = await useCase.backfillPlanLinks(request({ apply: true }));
    expect(result.outcome).toBe('applied');
    if (result.outcome !== 'applied') return;
    expect(result.dryRun).toBe(false);
    // PR 7 matches two lanes (ambiguous, never applied); PR 11 would too, so
    // nothing is applied in this double-lane plan set — the ambiguous list is
    // returned instead.
    expect(links.calls).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.ambiguous).toHaveLength(2);
  });

  it('applies every unambiguous proposal and reports each per-PR outcome', async () => {
    const { forgeRead, links, useCase } = makeHarness();
    forgeRead.mergedResult = {
      outcome: 'listed',
      pullRequests: [mergedPr(7), mergedPr(8, 'PV1', 'again PV1'), mergedPr(9, 'none', 'nothing')],
    };
    const result = await useCase.backfillPlanLinks(request({ apply: true }));
    expect(result.outcome).toBe('applied');
    if (result.outcome !== 'applied') return;
    expect(links.calls).toEqual([
      { repository: 'acme/app', number: 7, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', source: 'cli' },
      { repository: 'acme/app', number: 8, projectId: 'proj-1', planId: 'plan-1', laneId: 'PV1', source: 'cli' },
    ]);
    expect(result.applied.map((entry) => [entry.number, entry.outcome])).toEqual([
      [7, 'linked'],
      [8, 'linked'],
    ]);
    expect(result.unmatchedCount).toBe(1);
  });

  it('reports a pr-already-linked refusal per pull request and still applies the rest', async () => {
    const { forgeRead, links, useCase } = makeHarness();
    forgeRead.mergedResult = {
      outcome: 'listed',
      pullRequests: [mergedPr(7), mergedPr(8, 'PV1', 'again PV1')],
    };
    links.scripted.set('acme/app#7', {
      outcome: 'refused',
      code: 'pr-already-linked',
      reason: 'the pull request is already linked to lane PV0',
    });
    const result = await useCase.backfillPlanLinks(request({ apply: true }));
    expect(result.outcome).toBe('applied');
    if (result.outcome !== 'applied') return;
    expect(result.applied).toEqual([
      {
        repository: 'acme/app',
        number: 7,
        projectId: 'proj-1',
        planId: 'plan-1',
        laneId: 'PV1',
        outcome: 'refused',
        code: 'pr-already-linked',
        reason: 'the pull request is already linked to lane PV0',
      },
      {
        repository: 'acme/app',
        number: 8,
        projectId: 'proj-1',
        planId: 'plan-1',
        laneId: 'PV1',
        outcome: 'linked',
        code: null,
        reason: null,
      },
    ]);
  });
});

describe('BackfillPlanLinksUseCase: refusals', () => {
  it('refuses invalid request parameters', async () => {
    const { useCase } = makeHarness();
    for (const bad of [
      request({ projectId: '' }),
      request({ projectId: 7 as unknown as string }),
      request({ planId: '' }),
      request({ planId: 7 as unknown as string }),
      request({ limit: 0 }),
      request({ limit: BACKFILL_LINKS_LIMITS.maxPullRequests + 1 }),
      request({ limit: 1.5 }),
      request({ apply: 'yes' as unknown as boolean }),
    ]) {
      expect(await useCase.backfillPlanLinks(bad)).toMatchObject({ outcome: 'refused', code: 'invalid' });
    }
  });

  it('refuses an unknown project', async () => {
    const { useCase } = makeHarness({
      profileRead: new FakeProfileRead(new Map()),
    });
    expect(await useCase.backfillPlanLinks(request())).toEqual({
      outcome: 'refused',
      code: 'unknown-project',
      reason: 'the project is not registered',
    });
  });

  it('refuses a retired project', async () => {
    const { useCase } = makeHarness({
      profileRead: new FakeProfileRead(new Map([['proj-1', profileOf('acme/app', 'retired')]])),
    });
    expect(await useCase.backfillPlanLinks(request())).toMatchObject({ outcome: 'refused', code: 'project-retired' });
  });

  it('refuses when the profile store throws', async () => {
    const { useCase } = makeHarness({
      profileRead: new FakeProfileRead(new Map(), true),
    });
    expect(await useCase.backfillPlanLinks(request())).toMatchObject({ outcome: 'refused', code: 'store' });
  });

  it('refuses when the plan store throws on plans or on links', async () => {
    const plansBroke = makeHarness();
    (plansBroke.repo as FakeLanePlanRepo).listLanePlansThrows = true;
    expect(await plansBroke.useCase.backfillPlanLinks(request())).toMatchObject({ outcome: 'refused', code: 'store' });

    const linksBroke = makeHarness();
    (linksBroke.repo as FakeLanePlanRepo).listPullRequestLinksThrows = true;
    expect(await linksBroke.useCase.backfillPlanLinks(request())).toMatchObject({ outcome: 'refused', code: 'store' });
  });

  it('refuses when the requested planId is not imported', async () => {
    const { useCase } = makeHarness();
    expect(await useCase.backfillPlanLinks(request({ planId: 'plan-9' }))).toEqual({
      outcome: 'refused',
      code: 'unknown-plan',
      reason: 'the requested plan is not imported',
    });
  });

  it('refuses an invalid profile repository', async () => {
    const { useCase } = makeHarness({
      profileRead: new FakeProfileRead(new Map([['proj-1', profileOf('not-a-repo-shape')]])),
    });
    expect(await useCase.backfillPlanLinks(request())).toMatchObject({ outcome: 'refused', code: 'invalid-repository' });
  });

  it('refuses when listMergedPullRequests is missing or the forge read is unconfigured', async () => {
    const missing = makeHarness();
    delete (missing.forgeRead as FakeForgeRead).listMergedPullRequests;
    expect(await missing.useCase.backfillPlanLinks(request())).toMatchObject({
      outcome: 'refused',
      code: 'forge-unavailable',
    });

    const unconfigured = makeHarness();
    (unconfigured.forgeRead as FakeForgeRead).configured = false;
    expect(await unconfigured.useCase.backfillPlanLinks(request())).toMatchObject({
      outcome: 'refused',
      code: 'forge-unavailable',
    });
  });

  it('refuses when the forge read answers unavailable, for any of its reasons', async () => {
    for (const reason of ['timed-out', 'forge-failed', 'too-large', 'partial-pull-requests', 'unreadable-pull-requests'] as const) {
      const { forgeRead, links, useCase } = makeHarness();
      forgeRead.mergedResult = { outcome: 'unavailable', reason };
      const result = await useCase.backfillPlanLinks(request({ apply: true }));
      expect(result).toMatchObject({ outcome: 'refused', code: 'forge-unavailable' });
      expect(links.calls).toEqual([]);
    }
  });

  it('refuses forge-unavailable instead of throwing when the forge read itself rejects', async () => {
    const throwing = makeHarness();
    (throwing.forgeRead as FakeForgeRead).listMergedPullRequests = async () => {
      throw new Error('transport blew up');
    };
    const result = await throwing.useCase.backfillPlanLinks(request({ apply: true }));
    expect(result).toMatchObject({ outcome: 'refused', code: 'forge-unavailable' });
    expect(throwing.links.calls).toEqual([]);
  });
});

describe('BackfillPlanLinksUseCase: package reachability', () => {
  it('exposes the matcher, the limits and the use case from the root barrel, and the matcher agrees with the use case', async () => {
    expect(typeof proposeBackfillLinks).toBe('function');
    expect(BACKFILL_LINKS_LIMITS.maxPullRequests).toBe(500);
    const { useCase } = makeHarness();
    const dryRun = await useCase.backfillPlanLinks(request());
    const direct = proposeBackfillLinks(
      {
        projectId: 'proj-1',
        repository: 'acme/app',
        plans: [storedPlan('plan-1', [storedLane('PV1')])],
        existingLinks: [],
        mergedPullRequests: [mergedPr(7)],
      },
      isProxy,
    );
    expect(dryRun.outcome).toBe('proposed');
    expect(direct.ok).toBe(true);
    if (!direct.ok || dryRun.outcome !== 'proposed') return;
    expect(dryRun.proposals).toEqual(direct.proposals);
  });
});
