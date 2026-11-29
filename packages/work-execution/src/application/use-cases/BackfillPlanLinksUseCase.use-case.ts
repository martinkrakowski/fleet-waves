// Implemented for lane PV6-1 — BackfillPlanLinksUseCase (`plan backfill-links`).
/**
 * BackfillPlanLinksUseCase proposes lane links for a project's merged pull
 * requests (feature-progress view plan §5): a dry run lists every unambiguous
 * proposal, every ambiguous match and the counts, and writes nothing.
 * Applying goes one proposal at a time through the existing
 * `LinkPullRequestPort` rules — never an ambiguous or unmatched pull request,
 * never more than one proposal per pull request. Failures before any write are
 * a typed refusal; a failure while applying is reported per pull request.
 */

import type { IsProxy } from '@fleet/shared';

import type { LanePlanRecord, PullRequestLinkRecord } from '../../domain/lane-plan-records.js';
import { proposeBackfillLinks } from '../../domain/backfill-links.js';
import type {
  BackfillAppliedLink,
  BackfillPlanLinksPort,
  BackfillPlanLinksRefusalCode,
  BackfillPlanLinksRequest,
  BackfillPlanLinksResult,
} from '../ports/in/BackfillPlanLinksPort.in-port.js';
import type { LinkPullRequestPort, LinkPullRequestResult } from '../ports/in/ImportLanePlanPort.in-port.js';
import type { ForgeReadPort, ListMergedPullRequestsResult } from '../ports/out/ForgeReadPort.out-port.js';
import { MAX_MERGED_PULL_REQUESTS } from '../ports/out/ForgeReadPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../ports/out/ProjectProfileReadPort.out-port.js';

export interface BackfillPlanLinksDependencies {
  readonly profileRead: ProjectProfileReadPort;
  readonly lanePlanRepo: LanePlanRepositoryPort;
  readonly forgeRead: ForgeReadPort;
  readonly linkPullRequest: LinkPullRequestPort;
  /**
   * The trusted Proxy detector the domain matcher requires. Required: the
   * detector that never reports a Proxy would silently accept hostile
   * input, so no default exists. Callers pass `types.isProxy` from
   * `node:util`.
   */
  readonly isProxy: IsProxy;
}

function refusal(code: BackfillPlanLinksRefusalCode, reason: string): BackfillPlanLinksResult {
  return { outcome: 'refused', code, reason };
}

/** The profile's `owner/repo` repository as the forge read's ref; null when it is not that shape. */
function forgeRepositoryRef(repository: string): { readonly owner: string; readonly repo: string } | null {
  const parts = repository.split('/');
  if (parts.length !== 2 || parts[0]!.length === 0 || parts[1]!.length === 0) {
    return null;
  }
  return { owner: parts[0]!, repo: parts[1]! };
}

export class BackfillPlanLinksUseCase implements BackfillPlanLinksPort {
  constructor(private readonly deps: BackfillPlanLinksDependencies) {}

  async backfillPlanLinks(request: BackfillPlanLinksRequest): Promise<BackfillPlanLinksResult> {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      return refusal('invalid', 'the request must be a record');
    }
    const projectId = request.projectId;
    if (typeof projectId !== 'string' || projectId.length === 0) {
      return refusal('invalid', 'projectId must be a non-empty string');
    }
    const planId = request.planId;
    if (planId !== undefined && (typeof planId !== 'string' || planId.length === 0)) {
      return refusal('invalid', 'planId must be a non-empty string when provided');
    }
    const apply = request.apply;
    if (apply !== undefined && typeof apply !== 'boolean') {
      return refusal('invalid', 'apply must be a boolean when provided');
    }
    const limit = request.limit;
    if (
      limit !== undefined &&
      (typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_MERGED_PULL_REQUESTS)
    ) {
      return refusal(
        'invalid',
        'limit must be a safe integer between 1 and MAX_MERGED_PULL_REQUESTS when provided',
      );
    }

    let profile: ProjectProfileView | null;
    try {
      profile = await this.deps.profileRead.readProjectProfile(projectId);
    } catch {
      return refusal('store', 'the project profile store refused the read');
    }
    if (profile === null) {
      return refusal('unknown-project', 'the project is not registered');
    }
    if (profile.status === 'retired') {
      return refusal('project-retired', 'the project is retired');
    }
    const repository = profile.repository;
    const forgeRepository = typeof repository === 'string' ? forgeRepositoryRef(repository) : null;
    if (forgeRepository === null) {
      return refusal('invalid-repository', 'the project profile declares a repository that is not owner/repo');
    }

    const listMergedPullRequests = this.deps.forgeRead.listMergedPullRequests;
    if (typeof listMergedPullRequests !== 'function' || !this.deps.forgeRead.isConfigured()) {
      return refusal('forge-unavailable', 'the forge read cannot list merged pull requests');
    }

    let storedPlans: readonly LanePlanRecord[];
    try {
      storedPlans = await this.deps.lanePlanRepo.listLanePlans(projectId);
    } catch {
      return refusal('store', 'the plan store refused the read');
    }
    const plans = planId === undefined ? storedPlans : storedPlans.filter((plan) => plan.planId === planId);
    if (planId !== undefined && plans.length === 0) {
      return refusal('unknown-plan', 'the requested plan is not imported');
    }

    let existingLinks: readonly PullRequestLinkRecord[];
    try {
      existingLinks = await this.deps.lanePlanRepo.listPullRequestLinks(projectId);
    } catch {
      return refusal('store', 'the plan store refused the read');
    }

    // The forge read is a port boundary: even a port implementation that
    // throws must not escape the use case — every failure is the typed
    // `forge-unavailable` refusal, never a throw.
    let merged: ListMergedPullRequestsResult;
    try {
      merged = await listMergedPullRequests.call(this.deps.forgeRead, {
        repository: forgeRepository,
        limit,
      });
    } catch {
      return refusal('forge-unavailable', 'the merged pull request read refused to complete');
    }
    if (merged.outcome !== 'listed') {
      return refusal('forge-unavailable', `the merged pull request read is unavailable (${merged.reason})`);
    }

    const proposed = proposeBackfillLinks(
      {
        projectId,
        repository,
        plans,
        existingLinks,
        mergedPullRequests: merged.pullRequests,
      },
      this.deps.isProxy,
    );
    if (!proposed.ok) {
      return refusal('invalid', proposed.reason);
    }

    if (apply !== true) {
      return {
        outcome: 'proposed',
        dryRun: true,
        proposals: proposed.proposals,
        ambiguous: proposed.ambiguous,
        unmatchedCount: proposed.unmatched.length,
        alreadyLinkedCount: proposed.alreadyLinked.length,
      };
    }

    const applied: BackfillAppliedLink[] = [];
    for (const proposal of proposed.proposals) {
      let result: LinkPullRequestResult;
      try {
        result = await this.deps.linkPullRequest.linkPullRequest({
          repository: proposal.repository,
          number: proposal.number,
          projectId: proposal.projectId,
          planId: proposal.planId,
          laneId: proposal.laneId,
          source: 'cli',
        });
      } catch {
        applied.push({
          repository: proposal.repository,
          number: proposal.number,
          projectId: proposal.projectId,
          planId: proposal.planId,
          laneId: proposal.laneId,
          outcome: 'refused',
          code: null,
          reason: 'the link store refused the write',
        });
        continue;
      }
      if (result.outcome === 'linked' || result.outcome === 'unchanged') {
        applied.push({
          repository: proposal.repository,
          number: proposal.number,
          projectId: proposal.projectId,
          planId: proposal.planId,
          laneId: proposal.laneId,
          outcome: result.outcome,
          code: null,
          reason: null,
        });
        continue;
      }
      applied.push({
        repository: proposal.repository,
        number: proposal.number,
        projectId: proposal.projectId,
        planId: proposal.planId,
        laneId: proposal.laneId,
        outcome: 'refused',
        code: result.code === 'pr-already-linked' ? 'pr-already-linked' : null,
        reason: result.reason,
      });
    }
    return {
      outcome: 'applied',
      dryRun: false,
      applied,
      ambiguous: proposed.ambiguous,
      unmatchedCount: proposed.unmatched.length,
      alreadyLinkedCount: proposed.alreadyLinked.length,
    };
  }
}
