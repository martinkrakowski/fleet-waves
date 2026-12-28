/**
 * RecordForgeObservationUseCase records one forge observation per project the
 * request names: the forge is read once, the observation is stored, and the
 * merge records and owner decisions the sighting implies are written beside
 * it.
 *
 * Every failure is a typed result. A forge that cannot be read, a store that
 * cannot be read and a request that names nothing are never reported as a
 * recorded observation.
 */

import type { IsProxy } from '@fleet/shared';

import type {
  ForgeObservationCiState,
  ForgeObservationPullRequestRecord,
} from '../../domain/entities/ForgeObservation.js';
import {
  ForgeObservation,
  FORGE_OBSERVATION_SCHEMA_VERSION,
} from '../../domain/entities/ForgeObservation.js';
import {
  MERGE_RECORD_SCHEMA_VERSION,
  type MergeRecordRecord,
} from '../../domain/entities/MergeRecord.js';
import {
  PLAN_PROJECT_ID_PATTERN,
  type LanePlanRecord,
  type PullRequestLinkRecord,
} from '../../domain/lane-plan-records.js';
import type {
  RecordedForgeObservation,
  RecordForgeObservationPort,
  RecordForgeObservationRequest,
  RecordForgeObservationResult,
} from '../ports/in/RecordForgeObservationPort.in-port.js';
import type {
  ForgeReadPort,
  ListPullRequestsResult,
  ReadPullRequestResult,
} from '../ports/out/ForgeReadPort.out-port.js';
import type {
  ForgeObservationRepositoryPort,
  ForgeObservationSaveOutcome,
} from '../ports/out/ForgeObservationRepositoryPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type {
  MergeRecordRepositoryPort,
  MergeRecordSaveOutcome,
} from '../ports/out/MergeRecordRepositoryPort.out-port.js';
import type {
  OpenDecisionItemResult,
  OwnerItemsWritePort,
  ResolvePlanDecisionResult,
} from '../ports/out/OwnerItemsWritePort.out-port.js';
import type {
  ProjectProfileReadPort,
  ProjectProfileView,
} from '../ports/out/ProjectProfileReadPort.out-port.js';

export interface RecordForgeObservationDependencies {
  /** The read-only forge read: the pull request listing and the single read. */
  readonly forgeRead: ForgeReadPort;
  /** The observation store; one record per (project, repository). */
  readonly observations: ForgeObservationRepositoryPort;
  /** The merge-record store; a merged pull request is recorded once. */
  readonly mergeRecords: MergeRecordRepositoryPort;
  /** The lane-plan store; it names the lane a pull request belongs to. */
  readonly lanePlans: LanePlanRepositoryPort;
  /** The owner-item writer; a closed pull request opens one owner decision. */
  readonly ownerItems: OwnerItemsWritePort;
  /** The project profiles; they name each project's repository. */
  readonly profiles: ProjectProfileReadPort;
  /** The trusted Proxy detector; the observation record is decoded through it. */
  readonly isProxy: IsProxy;
  /** The clock; one instant per observation, read before the forge is read. */
  readonly nowIso: () => string;
}

/** The earliest instant a listing may name: every open pull request, and every one that ever ended. */
const FORGE_OBSERVATION_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/** `owner/repo`, in a forge's own name characters only. */
const FORGE_OBSERVATION_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

/** The owner decision one closed pull request opens; the key stays the same on every later sync. */
function forgeObservationDecisionId(number: number): string {
  return `pr-closed-${number}`;
}

/** One project, its repository and the pull request the operator named, if any. */
interface ForgeObservationTarget {
  readonly projectId: string;
  readonly repository: string;
  readonly pullRequestNumber: number | undefined;
}

type ForgeObservationTargets =
  | { readonly outcome: 'resolved'; readonly targets: readonly ForgeObservationTarget[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

type ForgeObservationRead =
  | { readonly outcome: 'read'; readonly pullRequests: readonly ForgeObservationPullRequestRecord[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

type ForgeObservationCount =
  | { readonly outcome: 'counted'; readonly count: number }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

/**
 * One pull request as the observation records it. A listing carries the title
 * and the CI state; a single read carries neither, so both stay absent.
 */
function forgeObservationEntryOf(
  pullRequest: {
    readonly number: number;
    readonly state: string;
    readonly headSha: string;
    readonly headRef: string;
    readonly baseRef: string;
    readonly mergedAtIso: string | null;
    readonly closedAtIso: string | null;
  },
  title: string | null,
  ciState: ForgeObservationCiState,
): ForgeObservationPullRequestRecord | null {
  if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) {
    return null;
  }
  if (pullRequest.state !== 'open' && pullRequest.state !== 'merged' && pullRequest.state !== 'closed') {
    return null;
  }
  // A merged pull request carries its merge instant; no other state carries one.
  if ((pullRequest.state === 'merged') !== (pullRequest.mergedAtIso !== null)) {
    return null;
  }
  return {
    number: pullRequest.number,
    state: pullRequest.state,
    headSha: pullRequest.headSha,
    headRef: pullRequest.headRef,
    baseRef: pullRequest.baseRef,
    title,
    mergedAtIso: pullRequest.mergedAtIso,
    closedAtIso: pullRequest.closedAtIso,
    ciState,
  };
}

export class RecordForgeObservationUseCase implements RecordForgeObservationPort {
  constructor(private readonly deps: RecordForgeObservationDependencies) {}

  async recordForgeObservation(request: RecordForgeObservationRequest): Promise<RecordForgeObservationResult> {
    const targets = await this.resolveTargets(request);
    if (targets.outcome !== 'resolved') {
      return targets;
    }
    const observations: RecordedForgeObservation[] = [];
    for (const target of targets.targets) {
      const recorded = await this.recordOne(target);
      if (recorded.outcome !== 'recorded') {
        return recorded;
      }
      observations.push(recorded.observation);
    }
    return { outcome: 'recorded', observations };
  }

  /** The projects the request names, each with the repository to read. */
  private async resolveTargets(request: RecordForgeObservationRequest): Promise<ForgeObservationTargets> {
    if (request.projectId !== undefined) {
      if (!PLAN_PROJECT_ID_PATTERN.test(request.projectId)) {
        return { outcome: 'refused', reason: 'invalid-project' };
      }
      const profile = await this.readProfile(request.projectId);
      if (profile.outcome !== 'found') {
        return profile;
      }
      const repository = request.repository ?? profile.view.repository;
      if (!FORGE_OBSERVATION_REPOSITORY_PATTERN.test(repository)) {
        return { outcome: 'refused', reason: 'invalid-repository' };
      }
      return {
        outcome: 'resolved',
        targets: [
          {
            projectId: request.projectId,
            repository,
            pullRequestNumber: request.pullRequestNumber,
          },
        ],
      };
    }
    const profiles = await this.listActiveProfiles();
    if (profiles.outcome !== 'listed') {
      return profiles;
    }
    if (request.repository !== undefined) {
      const match = profiles.views.find((view) => view.repository === request.repository);
      if (match === undefined) {
        return { outcome: 'refused', reason: 'project-not-found' };
      }
      return {
        outcome: 'resolved',
        targets: [
          {
            projectId: match.projectId,
            repository: request.repository,
            pullRequestNumber: request.pullRequestNumber,
          },
        ],
      };
    }
    const targets: ForgeObservationTarget[] = [];
    for (const view of profiles.views) {
      if (!FORGE_OBSERVATION_REPOSITORY_PATTERN.test(view.repository)) {
        return { outcome: 'refused', reason: 'invalid-repository' };
      }
      targets.push({ projectId: view.projectId, repository: view.repository, pullRequestNumber: undefined });
    }
    return { outcome: 'resolved', targets };
  }

  /** One project's profile; an unreadable profile is unavailable, an absent one is refused. */
  private async readProfile(
    projectId: string,
  ): Promise<
    | { readonly outcome: 'found'; readonly view: ProjectProfileView }
    | { readonly outcome: 'unavailable'; readonly reason: string }
    | { readonly outcome: 'refused'; readonly reason: string }
  > {
    let view: ProjectProfileView | null;
    try {
      view = await this.deps.profiles.readProjectProfile(projectId);
    } catch {
      return { outcome: 'unavailable', reason: 'profile-unreadable' };
    }
    if (view === null) {
      return { outcome: 'refused', reason: 'project-not-found' };
    }
    return { outcome: 'found', view };
  }

  /** Every active profile; a listing that is not configured is unavailable. */
  private async listActiveProfiles(): Promise<
    | { readonly outcome: 'listed'; readonly views: readonly ProjectProfileView[] }
    | { readonly outcome: 'unavailable'; readonly reason: string }
  > {
    const list = this.deps.profiles.listActiveProfiles;
    if (list === undefined) {
      return { outcome: 'unavailable', reason: 'profiles-not-configured' };
    }
    try {
      const views = await list.call(this.deps.profiles);
      return { outcome: 'listed', views };
    } catch {
      return { outcome: 'unavailable', reason: 'profile-unreadable' };
    }
  }

  /** One project's observation: the read, the stored record and its consequences. */
  private async recordOne(target: ForgeObservationTarget): Promise<
    | { readonly outcome: 'recorded'; readonly observation: RecordedForgeObservation }
    | { readonly outcome: 'unavailable'; readonly reason: string }
    | { readonly outcome: 'refused'; readonly reason: string }
  > {
    // The instant is taken before the forge read: a slow reply that carries a
    // stale state must keep its earlier read time and lose the store's
    // compare-and-set to a later sync that already recorded the merge.
    const readAtIso = this.deps.nowIso();
    const read = await this.readPullRequests(target);
    if (read.outcome !== 'read') {
      return read;
    }
    const created = ForgeObservation.create(
      {
        schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
        projectId: target.projectId,
        repository: target.repository,
        readAtIso,
        outcome: 'read',
        pullRequests: read.pullRequests,
      },
      this.deps.isProxy,
    );
    if (!created.success) {
      return { outcome: 'unavailable', reason: 'forge-read-unusable' };
    }
    let saved: ForgeObservationSaveOutcome;
    try {
      saved = await this.deps.observations.saveObservation({ observation: created.value });
    } catch {
      return { outcome: 'unavailable', reason: 'observation-store-unreadable' };
    }
    if (saved.outcome === 'refused') {
      return { outcome: 'refused', reason: 'observation-store-refused' };
    }
    if (saved.outcome === 'conflict') {
      return { outcome: 'refused', reason: 'observation-conflict' };
    }
    const mergeRecords = await this.writeMergeRecords(target, read.pullRequests, readAtIso);
    if (mergeRecords.outcome !== 'counted') {
      return mergeRecords;
    }
    const decisionItems = await this.writeOwnerDecisions(target, read.pullRequests);
    if (decisionItems.outcome !== 'counted') {
      return decisionItems;
    }
    return {
      outcome: 'recorded',
      observation: {
        projectId: target.projectId,
        repository: target.repository,
        pullRequests: read.pullRequests.length,
        mergeRecords: mergeRecords.count,
        decisionItems: decisionItems.count,
      },
    };
  }

  /** The pull requests the observation records: the named one, or the repository's listing. */
  private async readPullRequests(target: ForgeObservationTarget): Promise<ForgeObservationRead> {
    const segments = target.repository.split('/');
    if (segments.length !== 2) {
      return { outcome: 'refused', reason: 'invalid-repository' };
    }
    const repository = { owner: segments[0] as string, repo: segments[1] as string };
    if (target.pullRequestNumber !== undefined) {
      return this.readOnePullRequest(repository, target.pullRequestNumber);
    }
    const list = this.deps.forgeRead.listPullRequests;
    if (list === undefined) {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    let listed: ListPullRequestsResult;
    try {
      listed = await list.call(this.deps.forgeRead, {
        mergedSince: FORGE_OBSERVATION_EPOCH_ISO,
        repository,
      });
    } catch {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    if (listed.outcome === 'unavailable') {
      return { outcome: 'unavailable', reason: listed.reason };
    }
    const pullRequests: ForgeObservationPullRequestRecord[] = [];
    for (const pullRequest of listed.pullRequests) {
      const entry = forgeObservationEntryOf(pullRequest, pullRequest.title, pullRequest.ciState);
      if (entry === null) {
        return { outcome: 'unavailable', reason: 'forge-read-unusable' };
      }
      pullRequests.push(entry);
    }
    return { outcome: 'read', pullRequests };
  }

  /** One pull request by number; a single read carries neither title nor CI state. */
  private async readOnePullRequest(
    repository: { readonly owner: string; readonly repo: string },
    number: number,
  ): Promise<ForgeObservationRead> {
    let result: ReadPullRequestResult;
    try {
      result = await this.deps.forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository });
    } catch {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    if (result.outcome === 'unavailable') {
      return { outcome: 'unavailable', reason: result.reason };
    }
    if (result.outcome === 'not-found') {
      return { outcome: 'refused', reason: 'pull-request-not-found' };
    }
    const entry = forgeObservationEntryOf(result.pullRequest, null, 'unknown');
    if (entry === null) {
      return { outcome: 'unavailable', reason: 'forge-read-unusable' };
    }
    return { outcome: 'read', pullRequests: [entry] };
  }

  /** One merge record per merged pull request; the store keeps the first sighting. */
  private async writeMergeRecords(
    target: ForgeObservationTarget,
    pullRequests: readonly ForgeObservationPullRequestRecord[],
    readAtIso: string,
  ): Promise<ForgeObservationCount> {
    let count = 0;
    for (const pullRequest of pullRequests) {
      if (pullRequest.state !== 'merged' || pullRequest.mergedAtIso === null) {
        continue;
      }
      const record: MergeRecordRecord = {
        schemaVersion: MERGE_RECORD_SCHEMA_VERSION,
        repository: target.repository,
        number: pullRequest.number,
        headSha: pullRequest.headSha,
        mergedAtIso: pullRequest.mergedAtIso,
        firstSeenAtIso: readAtIso,
        source: 'forge-observation',
        merger: 'unknown',
      };
      let saved: MergeRecordSaveOutcome;
      try {
        saved = await this.deps.mergeRecords.saveMergeRecord(record);
      } catch {
        return { outcome: 'unavailable', reason: 'merge-record-store-unreadable' };
      }
      if (saved.outcome === 'refused') {
        return { outcome: 'refused', reason: 'merge-record-store-refused' };
      }
      if (saved.outcome === 'integrity-conflict') {
        return { outcome: 'refused', reason: 'merge-record-integrity-conflict' };
      }
      if (saved.outcome === 'created') {
        count += 1;
      }
    }
    return { outcome: 'counted', count };
  }

  /**
   * One owner decision per pull request that was closed without a merge, and
   * the settlement of that decision once the pull request merges.
   */
  private async writeOwnerDecisions(
    target: ForgeObservationTarget,
    pullRequests: readonly ForgeObservationPullRequestRecord[],
  ): Promise<ForgeObservationCount> {
    let count = 0;
    for (const pullRequest of pullRequests) {
      if (pullRequest.state === 'merged') {
        const settled = await this.settleClosedDecision(target, pullRequest.number);
        if (settled.outcome !== 'counted') {
          return settled;
        }
        continue;
      }
      if (pullRequest.state !== 'closed') {
        continue;
      }
      const opened = await this.openClosedDecision(target, pullRequest.number);
      if (opened.outcome !== 'counted') {
        return opened;
      }
      count += opened.count;
    }
    return { outcome: 'counted', count };
  }

  /** The lane a pull request belongs to, when the plan links one. */
  private async linkOf(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<
    | { readonly outcome: 'found'; readonly link: PullRequestLinkRecord }
    | { readonly outcome: 'absent' }
    | { readonly outcome: 'unavailable'; readonly reason: string }
  > {
    let link: PullRequestLinkRecord | null;
    try {
      link = await this.deps.lanePlans.findPullRequestLink(target.repository, number);
    } catch {
      return { outcome: 'unavailable', reason: 'lane-plan-store-unreadable' };
    }
    return link === null ? { outcome: 'absent' } : { outcome: 'found', link };
  }

  /** The owner decision one closed pull request opens; a repeat opens no second one. */
  private async openClosedDecision(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<ForgeObservationCount> {
    const found = await this.linkOf(target, number);
    if (found.outcome === 'unavailable') {
      return found;
    }
    if (found.outcome === 'absent' || found.link.planId === null) {
      return { outcome: 'counted', count: 0 };
    }
    const planId = found.link.planId;
    let opened: OpenDecisionItemResult;
    try {
      opened = await this.deps.ownerItems.openDecisionItem({
        projectId: target.projectId,
        planId,
        decisionId: forgeObservationDecisionId(number),
        subject: `pull request ${number} was closed without a merge`,
        blocks: [{ kind: 'lane', ref: `${planId}/${found.link.laneId}` }],
      });
    } catch {
      return { outcome: 'unavailable', reason: 'owner-item-store-unreadable' };
    }
    if (opened.outcome === 'refused') {
      return { outcome: 'refused', reason: 'owner-item-store-refused' };
    }
    return { outcome: 'counted', count: opened.outcome === 'opened' ? 1 : 0 };
  }

  /** The owner decision a merged pull request settles. */
  private async settleClosedDecision(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<ForgeObservationCount> {
    const found = await this.linkOf(target, number);
    if (found.outcome === 'unavailable') {
      return found;
    }
    if (found.outcome === 'absent' || found.link.planId === null) {
      return { outcome: 'counted', count: 0 };
    }
    const planId = found.link.planId;
    let plan: LanePlanRecord | null;
    try {
      plan = await this.deps.lanePlans.findLanePlan(target.projectId, planId);
    } catch {
      return { outcome: 'unavailable', reason: 'lane-plan-store-unreadable' };
    }
    if (plan === null) {
      return { outcome: 'counted', count: 0 };
    }
    let resolved: ResolvePlanDecisionResult;
    try {
      resolved = await this.deps.ownerItems.resolvePlanDecision({
        projectId: target.projectId,
        planId,
        decisionId: forgeObservationDecisionId(number),
        outcome: 'decided',
        planRevision: plan.revision,
      });
    } catch {
      return { outcome: 'unavailable', reason: 'owner-item-store-unreadable' };
    }
    if (resolved.outcome === 'refused') {
      return { outcome: 'refused', reason: 'owner-item-store-refused' };
    }
    return { outcome: 'counted', count: 0 };
  }
}
