// The feature-progress read (feature-progress view plan §3, §4).
/**
 * ReadFeatureProgressUseCase: gather the board facts once, derive the feature
 * progress from all of them with the pure domain rule, and show only the
 * requested projects. The request is read once through the plain-data snapshot;
 * every later read uses that snapshot. Reading writes nothing and invokes no
 * forge.
 *
 * The facts are never filtered or rewritten here: a requested lane can depend
 * on a lane, an owner item or a linked merge of another project, so it reads
 * the same as on the full board only when the derivation sees every fact. The
 * derivation's size limits (`FEATURE_PROGRESS_LIMITS`) therefore count the
 * whole installation; past them the answer is a typed rejection, never a row
 * from partial facts.
 */

import type { IsProxy } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import { deriveFeatureProgress } from '../../domain/feature-progress.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { PLAN_PROJECT_ID_PATTERN } from '../../domain/lane-plan-records.js';
import { DEFAULT_BOARD_POLICY } from '../../domain/work-board-facts.js';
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
  readonly projectIds: readonly string[];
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
  return { nowIso, projectIds: [...projectIds] };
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
    const derived = deriveFeatureProgress(facts, parsed.nowIso, this.deps.isProxy, DEFAULT_BOARD_POLICY, {
      projectIds: parsed.projectIds,
    });
    if (!derived.ok) {
      return { outcome: 'rejected', reason: derived.reason };
    }
    return { outcome: 'read', progress: derived.progress };
  }
}
