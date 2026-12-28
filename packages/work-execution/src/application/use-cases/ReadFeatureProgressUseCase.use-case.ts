// Implemented for lane UI-PV3a (the feature-progress read; feature-progress view plan §3, §4).
/**
 * ReadFeatureProgressUseCase: gather the board facts once, keep only the
 * requested projects, and derive their feature progress with the pure domain
 * rule. The request is read once through the plain-data snapshot; every later
 * read uses that snapshot. Reading writes nothing and invokes no forge.
 *
 * The scope keeps the requested projects' lanes whole. A lane of another
 * project can still be a predecessor of a requested lane; such a dependency is
 * resolved against the whole installation, so a predecessor that has merged
 * does not block the requested lane.
 */

import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import { deriveFeatureProgress } from '../../domain/feature-progress.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { PLAN_PROJECT_ID_PATTERN } from '../../domain/lane-plan-records.js';
import type {
  BoardFacts,
  BoardPlanFact,
  BoardPullRequestLinkFact,
  BoardWorkOrderFact,
} from '../../domain/work-board-facts.js';
import {
  READ_FEATURE_PROGRESS_MAX_PROJECTS,
  type ReadFeatureProgressPort,
  type ReadFeatureProgressRequest,
  type ReadFeatureProgressResult,
} from '../ports/in/ReadFeatureProgressPort.in-port.js';
import { gatherBoardFacts, type GatherBoardFactsDependencies } from './gather-board-facts.js';

export interface ReadFeatureProgressDependencies extends GatherBoardFactsDependencies {
  /** The trusted Proxy detector used for the request snapshot and derivation. */
  readonly isProxy: IsProxy;
}

/** The request has two own keys and at most 100 project ids. */
const REQUEST_LIMITS = Object.freeze({
  maxArrayLength: READ_FEATURE_PROGRESS_MAX_PROJECTS,
  maxKeys: 2,
});

/** Prototype-polluting names are refused by name, never matched dynamically. */
const POLLUTING_NAMES = ['__proto__', 'constructor', 'prototype'] as const;

interface ParsedRequest {
  readonly nowIso: string;
  readonly projectIds: ReadonlySet<string>;
}

function isPollutingName(value: string): boolean {
  return (POLLUTING_NAMES as readonly string[]).includes(value);
}

/**
 * Reads the untrusted request once through the snapshot. The snapshot rejects
 * accessors, Proxies, sparse arrays, array-like objects and oversized inputs
 * without invoking them; this check then applies the request's own rules.
 */
function parseRequest(input: unknown, isProxy: IsProxy): ParsedRequest | null {
  const snapshot = snapshotPlainData(input, isProxy, REQUEST_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, 'nowIso') || !Object.hasOwn(record, 'projectIds')) {
    return null;
  }
  for (const name of POLLUTING_NAMES) {
    if (Object.hasOwn(record, name)) {
      return null;
    }
  }

  const nowIso = record['nowIso'];
  if (!isCanonicalIso(nowIso)) {
    return null;
  }
  const rawProjectIds = record['projectIds'];
  if (!Array.isArray(rawProjectIds)) {
    return null;
  }

  const projectIds = new Set<string>();
  for (const projectId of rawProjectIds as readonly unknown[]) {
    if (typeof projectId !== 'string' || isPollutingName(projectId)) {
      return null;
    }
    const patternMatch = PLAN_PROJECT_ID_PATTERN.exec(projectId);
    if (patternMatch === null || patternMatch[0] !== projectId) {
      return null;
    }
    projectIds.add(projectId);
  }
  return { nowIso, projectIds };
}

function mergeKey(repository: string, number: number): string {
  return repository + '#' + String(number);
}

/** The plan facts of the whole installation, by `projectId/planId`. */
type PlanIndex = ReadonlyMap<string, BoardPlanFact>;

/**
 * The lane key of a plan lane: the plan's own lane id, with an alias resolved
 * to it, or the id as given when the plan or the lane is unknown. The board
 * resolves a lane the same way, so a link, a work order and an `after` entry
 * that name one lane share one key.
 */
function planLaneKey(plans: PlanIndex, projectId: string, planId: string, laneId: string): string {
  const plan = plans.get(projectId + '/' + planId);
  const lane = plan?.lanes.find((candidate) => candidate.laneId === laneId || candidate.aliases.includes(laneId));
  return projectId + '/' + planId + '/' + (lane === undefined ? laneId : lane.laneId);
}

/**
 * The installation's lanes, indexed for the done-ness rule: the merge records
 * by pull request, and the links and the work orders by the lane they belong
 * to. A link to a work order belongs to the lane that work order implements.
 */
interface InstallationIndex {
  readonly plans: PlanIndex;
  readonly merges: ReadonlySet<string>;
  readonly linksByLane: ReadonlyMap<string, readonly BoardPullRequestLinkFact[]>;
  readonly workOrdersByLane: ReadonlyMap<string, readonly BoardWorkOrderFact[]>;
}

function indexInstallation(facts: BoardFacts): InstallationIndex {
  const plans = new Map<string, BoardPlanFact>();
  for (const plan of facts.plans) plans.set(plan.projectId + '/' + plan.planId, plan);

  const workOrdersById = new Map<string, BoardWorkOrderFact>();
  for (const workOrder of facts.workOrders) workOrdersById.set(workOrder.id, workOrder);

  const linksByLane = new Map<string, BoardPullRequestLinkFact[]>();
  const workOrdersByLane = new Map<string, BoardWorkOrderFact[]>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T): void => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [value]);
    else list.push(value);
  };

  for (const workOrder of facts.workOrders) {
    const ref = workOrder.planRef;
    if (ref === null) continue;
    add(workOrdersByLane, planLaneKey(plans, ref.projectId, ref.planId, ref.laneId), workOrder);
  }
  for (const link of facts.links) {
    if (link.lane.kind === 'plan') {
      add(linksByLane, planLaneKey(plans, link.lane.projectId, link.lane.planId, link.lane.laneId), link);
      continue;
    }
    const workOrder = workOrdersById.get(link.lane.workOrderId);
    if (workOrder === undefined) continue;
    const ref = workOrder.planRef;
    if (ref === null) continue;
    add(linksByLane, planLaneKey(plans, ref.projectId, ref.planId, ref.laneId), link);
  }

  return {
    plans,
    merges: new Set(facts.merges.map((merge) => mergeKey(merge.repository, merge.number))),
    linksByLane,
    workOrdersByLane,
  };
}

/**
 * Whether a lane of the whole installation has merged: one of its linked pull
 * requests has a merge record, or one of its work orders is recorded as
 * merged. This is the board's own rule for a done lane.
 */
function laneHasMerged(index: InstallationIndex, laneKey: string): boolean {
  for (const link of index.linksByLane.get(laneKey) ?? []) {
    if (index.merges.has(mergeKey(link.repository, link.number))) return true;
  }
  for (const workOrder of index.workOrdersByLane.get(laneKey) ?? []) {
    if (workOrder.state === 'merged') return true;
  }
  return false;
}

/**
 * The requested projects' plans, with the cross-project dependencies the whole
 * installation has already satisfied removed. A dependency on a lane of
 * another project cannot be resolved inside the request, because that plan is
 * not among these facts: the board would read the requested lane as
 * `after-unresolved`, that is blocked, even when the predecessor has merged.
 * A predecessor that has merged satisfies the dependency, so it is not carried
 * into the request and the requested lane reads as queued; a predecessor that
 * has not keeps its entry, because the requested lane really waits for it.
 */
function scopedPlans(facts: BoardFacts, projectIds: ReadonlySet<string>, index: InstallationIndex): BoardPlanFact[] {
  return facts.plans
    .filter((plan) => projectIds.has(plan.projectId))
    .map((plan) => ({
      ...plan,
      lanes: plan.lanes.map((lane) => ({
        ...lane,
        after: lane.after.filter(
          (entry) =>
            projectIds.has(entry.projectId) ||
            !laneHasMerged(index, planLaneKey(index.plans, entry.projectId, entry.planId, entry.laneId)),
        ),
      })),
    }));
}

/**
 * The board facts of the requested projects. The records of another project
 * are left out, and so are the cross-project dependencies the installation has
 * already satisfied. `sources`, `questions`, `ownerItems` and `slotBudget`
 * stay whole: an item of another project can block a requested lane, and
 * items and questions make no cards, so the others have no effect. Exported so
 * the scoping can be read and proved on its own; the use case is its caller.
 */
export function scopeFeatureProgressFacts(facts: BoardFacts, projectIds: ReadonlySet<string>): BoardFacts {
  const index = indexInstallation(facts);
  const projects = facts.projects.filter((project) => projectIds.has(project.projectId));
  const repositories = new Set(projects.map((project) => project.repository));
  const workOrders = facts.workOrders.filter((order) => projectIds.has(order.projectId));
  const workOrderIds = new Set(workOrders.map((order) => order.id));
  const attempts = facts.attempts.filter((attempt) => workOrderIds.has(attempt.workOrderId));
  const attemptIds = new Set(attempts.map((attempt) => attempt.id));
  const headCommits = new Set(
    attempts.flatMap((attempt) => (attempt.headCommit === null ? [] : [attempt.headCommit])),
  );

  // A merge in a kept repository may be linked to a lane of another project.
  // Remove that merge with the foreign link so it is not reported as unlinked.
  const foreignLinkedMerges = new Set(
    facts.links
      .filter((link) => !projectIds.has(link.lane.projectId))
      .map((link) => mergeKey(link.repository, link.number)),
  );

  return {
    ...facts,
    projects,
    plans: scopedPlans(facts, projectIds, index),
    workOrders,
    attempts,
    runs: facts.runs.filter((run) => workOrderIds.has(run.workOrderId)),
    declarations: facts.declarations.filter((declaration) =>
      projectIds.has(declaration.lane.projectId),
    ),
    links: facts.links.filter((link) => projectIds.has(link.lane.projectId)),
    linkConflicts: facts.linkConflicts.filter(
      (conflict) =>
        projectIds.has(conflict.linkedLane.projectId) &&
        projectIds.has(conflict.refusedLane.projectId),
    ),
    // Merges are counted per repository.
    merges: facts.merges.filter(
      (merge) =>
        repositories.has(merge.repository) &&
        !foreignLinkedMerges.has(mergeKey(merge.repository, merge.number)),
    ),
    mergeIntegrity: facts.mergeIntegrity.filter((integrity) => repositories.has(integrity.repository)),
    forgeObservations: facts.forgeObservations.filter((observation) =>
      projectIds.has(observation.projectId),
    ),
    reviewCounts: facts.reviewCounts.filter((review) => headCommits.has(review.headSha)),
    reservations: facts.reservations.filter((reservation) => attemptIds.has(reservation.attemptId)),
    briefReads: facts.briefReads.filter((read) => projectIds.has(read.lane.projectId)),
  };
}

export class ReadFeatureProgressUseCase implements ReadFeatureProgressPort {
  constructor(private readonly deps?: ReadFeatureProgressDependencies) {}

  async execute(input: unknown): Promise<ReadFeatureProgressResult> {
    return this.readFeatureProgress(input as ReadFeatureProgressRequest);
  }

  async readFeatureProgress(request: ReadFeatureProgressRequest): Promise<ReadFeatureProgressResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReadFeatureProgressUseCase');
    }

    const parsed = parseRequest(request, this.deps.isProxy);
    if (parsed === null) {
      return { outcome: 'rejected', reason: 'invalid-request' };
    }

    const facts = await gatherBoardFacts(this.deps, { nowIso: parsed.nowIso, slotBudget: null });
    const filtered = scopeFeatureProgressFacts(facts, parsed.projectIds);
    const derived = deriveFeatureProgress(filtered, parsed.nowIso, this.deps.isProxy);
    if (!derived.ok) {
      return { outcome: 'rejected', reason: derived.reason };
    }
    return { outcome: 'read', progress: derived.progress };
  }
}
