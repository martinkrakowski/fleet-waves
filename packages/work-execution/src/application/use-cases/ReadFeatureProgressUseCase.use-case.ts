// Implemented for lane UI-PV3a (the feature-progress read; feature-progress view plan §3, §4).
/**
 * ReadFeatureProgressUseCase: gather the board facts once, keep only the
 * requested projects, and derive their feature progress with the pure domain
 * rule. The request is read once through the plain-data snapshot; every later
 * read uses that snapshot. Reading writes nothing and invokes no forge.
 */

import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import { deriveFeatureProgress } from '../../domain/feature-progress.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { PLAN_PROJECT_ID_PATTERN } from '../../domain/lane-plan-records.js';
import type { BoardFacts } from '../../domain/work-board-facts.js';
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

/**
 * Keeps the records attributable to the requested projects. Owner items and
 * questions stay whole because an item of another project can block a
 * requested lane; source readings and the installation's slot budget stay
 * whole for the same honesty reasons.
 */
function filterFactsForProjects(facts: BoardFacts, projectIds: ReadonlySet<string>): BoardFacts {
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
    plans: facts.plans.filter((plan) => projectIds.has(plan.projectId)),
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
    const filtered = filterFactsForProjects(facts, parsed.projectIds);
    const derived = deriveFeatureProgress(filtered, parsed.nowIso, this.deps.isProxy);
    if (!derived.ok) {
      return { outcome: 'rejected', reason: derived.reason };
    }
    return { outcome: 'read', progress: derived.progress };
  }
}
