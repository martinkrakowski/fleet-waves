/**
 * Reads one work order, its runs and the repository's merged pull requests, then asks `judgeDoneEvidence` once.
 * Read-only. The request and every port answer are read once through `snapshotPlainData`; a throw, a refused
 * snapshot or an answer that cannot be read in full is `unknown`, never an empty or shorter list.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { resolveWorkOrderBaseBranch } from '../../domain/base-branch.js';
import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
import {
  DONE_EVIDENCE_MAX_TEXT,
  doneEvidenceDecision,
  isEligibleMerge,
  isOwnedPathText,
  judgeDoneEvidence,
  matchesLaneToken,
} from '../../domain/done-evidence.js';
import type { DoneEvidenceCandidate, DoneEvidenceDecision } from '../../domain/done-evidence.js';
import { MAX_PULL_REQUEST_CHANGED_FILES, parseForgeRepositoryCoordinates } from '../../domain/held-work-order.js';
import type { JudgeDoneEvidencePort, JudgeDoneEvidenceRequest } from '../ports/in/JudgeDoneEvidencePort.in-port.js';
import { MAX_MERGED_PULL_REQUESTS } from '../ports/out/ForgeReadPort.out-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export interface JudgeDoneEvidenceDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly forgeRead: Pick<ForgeReadPort, 'listMergedPullRequests' | 'readPullRequest' | 'readPullRequestChangedFiles'>;
  readonly laneRunRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly isProxy: IsProxy;
}

const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1, maxKeys: 1, maxArrayLength: 1, maxNodes: 2, maxStringLength: 4096,
});
const WORK_ORDER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5, maxKeys: 32, maxArrayLength: 512, maxNodes: 2048, maxStringLength: 16_384,
});
const LIST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3, maxKeys: 8, maxArrayLength: MAX_MERGED_PULL_REQUESTS, maxNodes: 8192, maxStringLength: 16_384,
});
const PULL_REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4, maxKeys: 24, maxArrayLength: 64, maxNodes: 256, maxStringLength: 262_144,
});
const FILES_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3, maxKeys: 8, maxArrayLength: MAX_PULL_REQUEST_CHANGED_FILES, maxNodes: 8192, maxStringLength: 4096,
});
/** A store keeps every run, so the row bound is far above the other list bounds. */
const RUN_LIST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 9, maxKeys: 64, maxArrayLength: 20_000, maxNodes: 2_000_000, maxStringLength: 262_144,
});

type Fields = Readonly<Record<string, unknown>>;

interface WorkOrderFacts {
  readonly id: string;
  readonly laneId: string;
  readonly state: string;
  readonly baseBranch: string;
  readonly ownedPaths: readonly string[];
  readonly hasMergeEvidence: boolean;
  readonly createdAtIso: string;
  readonly repository: { readonly owner: string; readonly repo: string };
}

interface RunNumbers {
  readonly bound: ReadonlySet<number>;
  /** The other work orders whose runs carry each number. */
  readonly claimants: ReadonlyMap<number, ReadonlySet<string>>;
}

/** Thrown for any read that could not be finished; `execute` turns it into `unknown`. */
class Unreadable extends Error {}

function fields(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Unreadable();
  }
  return value as Fields;
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Unreadable();
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length > DONE_EVIDENCE_MAX_TEXT) {
    throw new Unreadable();
  }
  return value;
}

function ownedPath(value: unknown): string {
  if (!isOwnedPathText(value)) {
    throw new Unreadable();
  }
  return text(value);
}

/** Lower-cased `owner/repo`, with the platform's two slugs as one repository. */
function repositoryKey(repository: { readonly owner: string; readonly repo: string }): string {
  const key = `${repository.owner}/${repository.repo}`.toLowerCase();
  return isPlatformRepository(`https://github.com/${key}`) ? 'platform' : key;
}

function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Unreadable();
  }
  return value as number;
}

export class JudgeDoneEvidenceUseCase implements JudgeDoneEvidencePort {
  constructor(private readonly deps: JudgeDoneEvidenceDependencies) {}

  async execute(request: JudgeDoneEvidenceRequest): Promise<DoneEvidenceDecision> {
    const workOrderId = this.requestedId(request);
    if (workOrderId === null) {
      return doneEvidenceDecision('unknown', 'invalid-input');
    }
    try {
      return await this.judge(workOrderId);
    } catch {
      return doneEvidenceDecision('unknown', 'evidence-unreadable');
    }
  }

  private requestedId(request: unknown): string | null {
    const snapshot = snapshotPlainData(request, this.deps?.isProxy, REQUEST_LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null) {
      return null;
    }
    // `maxKeys` is 1, so a record that holds `workOrderId` holds nothing else.
    const { workOrderId } = snapshot.value as Fields;
    return typeof workOrderId === 'string' && workOrderId.length > 0 ? workOrderId : null;
  }

  private async judge(workOrderId: string): Promise<DoneEvidenceDecision> {
    const workOrder = await this.readWorkOrder(workOrderId);
    const numbers = await this.readRunNumbers(workOrderId);
    const candidates: DoneEvidenceCandidate[] = [];
    for (const number of await this.listNumbers(workOrder, numbers.bound)) {
      const candidate = await this.readCandidate(workOrder, number);
      if (candidate !== null) {
        candidates.push(candidate);
      }
    }
    const { laneId, state, baseBranch, ownedPaths, hasMergeEvidence, createdAtIso } = workOrder;
    const read = candidates.map((candidate) => candidate.number);
    return judgeDoneEvidence({
      workOrder: { laneId, state, baseBranch, ownedPaths, hasMergeEvidence, createdAtIso },
      candidates,
      boundNumbers: read.filter((number) => numbers.bound.has(number)),
      claimedNumbers: await this.claimedHere(workOrder, numbers, read),
    }, this.deps.isProxy);
  }

  private decode(raw: unknown, limits: PlainDataLimits): unknown {
    const snapshot = snapshotPlainData(raw, this.deps.isProxy, limits);
    if (!snapshot.ok) {
      throw new Unreadable();
    }
    return snapshot.value;
  }

  private async readWorkOrder(workOrderId: string): Promise<WorkOrderFacts> {
    const raw = await this.deps.workOrderRepo.findWorkOrderById(workOrderId);
    const record = fields(this.decode(raw, WORK_ORDER_LIMITS));
    const repository = parseForgeRepositoryCoordinates(text(record.repository));
    if (record.id !== workOrderId || repository === null) {
      throw new Unreadable();
    }
    return {
      id: workOrderId,
      laneId: text(record.laneId),
      state: text(record.state),
      baseBranch: text(resolveWorkOrderBaseBranch(record)),
      ownedPaths: list(record.ownedPaths).map(ownedPath),
      hasMergeEvidence: record.mergeEvidence !== undefined && record.mergeEvidence !== null,
      createdAtIso: text(record.createdAtIso),
      repository,
    };
  }

  private async readRunNumbers(workOrderId: string): Promise<RunNumbers> {
    const rows = list(this.decode(await this.deps.laneRunRepo.list(), RUN_LIST_LIMITS));
    const bound = new Set<number>();
    const claimants = new Map<number, Set<string>>();
    for (const row of rows) {
      const run = fields(row);
      const owner = text(run.workOrderId);
      if (run.prNumber === null) {
        continue;
      }
      const number = positive(run.prNumber);
      if (owner === workOrderId) {
        bound.add(number);
      } else {
        claimants.set(number, (claimants.get(number) ?? new Set<string>()).add(owner));
      }
    }
    return { bound, claimants };
  }

  /** The read numbers carried by a run of another work order of this repository. */
  private async claimedHere(
    workOrder: WorkOrderFacts,
    numbers: RunNumbers,
    read: readonly number[],
  ): Promise<readonly number[]> {
    const here = repositoryKey(workOrder.repository);
    const known = new Map<string, boolean>();
    const claimed: number[] = [];
    for (const number of read) {
      for (const owner of numbers.claimants.get(number) ?? []) {
        const same = known.get(owner) ?? await this.isOfRepository(owner, here);
        known.set(owner, same);
        if (same) {
          claimed.push(number);
          break;
        }
      }
    }
    return claimed;
  }

  /** A work order that is gone or names no readable repository cannot be ruled out, so it counts. */
  private async isOfRepository(workOrderId: string, key: string): Promise<boolean> {
    const raw = await this.deps.workOrderRepo.findWorkOrderById(workOrderId);
    if (raw === null) {
      return true;
    }
    const record = fields(this.decode(raw, WORK_ORDER_LIMITS));
    const repository = parseForgeRepositoryCoordinates(text(record.repository));
    return repository === null || repositoryKey(repository) === key;
  }

  /**
   * The numbers to read: every one a run of this work order carries, listed or not, and every listed one whose head
   * carries the lane token. More than the listing bound is unreadable, never a shorter set.
   */
  private async listNumbers(workOrder: WorkOrderFacts, bound: ReadonlySet<number>): Promise<ReadonlySet<number>> {
    const raw = await this.deps.forgeRead.listMergedPullRequests?.({ repository: workOrder.repository });
    const answer = fields(this.decode(raw, LIST_LIMITS));
    if (answer.outcome !== 'listed') {
      throw new Unreadable();
    }
    const numbers = new Set<number>(bound);
    for (const entry of list(answer.pullRequests)) {
      const summary = fields(entry);
      const number = positive(summary.number);
      if (matchesLaneToken(workOrder.laneId, text(summary.headRef))) {
        numbers.add(number);
      }
    }
    if (numbers.size > MAX_MERGED_PULL_REQUESTS) {
      throw new Unreadable();
    }
    return numbers;
  }

  /** `null` for a pull request that does not exist or cannot count; its files are not read. */
  private async readCandidate(workOrder: WorkOrderFacts, number: number): Promise<DoneEvidenceCandidate | null> {
    const { repository } = workOrder;
    const raw = await this.deps.forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository });
    const answer = fields(this.decode(raw, PULL_REQUEST_LIMITS));
    if (answer.outcome === 'not-found') {
      return null;
    }
    const pullRequest = fields(answer.pullRequest);
    if (answer.outcome !== 'found' || pullRequest.number !== number
      || typeof pullRequest.isCrossRepository !== 'boolean') {
      throw new Unreadable();
    }
    const merge = {
      state: text(pullRequest.state),
      isCrossRepository: pullRequest.isCrossRepository,
      mergeCommitSha: pullRequest.mergeCommitSha === null ? null : text(pullRequest.mergeCommitSha),
      baseRef: text(pullRequest.baseRef),
    };
    if (!isEligibleMerge(merge, workOrder.baseBranch)) {
      return null;
    }
    return {
      ...merge,
      number,
      headRef: text(pullRequest.headRef),
      mergedAtIso: pullRequest.mergedAtIso === null ? null : text(pullRequest.mergedAtIso),
      files: await this.readFiles(workOrder, number),
    };
  }

  private async readFiles(workOrder: WorkOrderFacts, number: number): Promise<readonly string[]> {
    const raw = await this.deps.forgeRead.readPullRequestChangedFiles?.({
      pullRequestNumber: number,
      repository: workOrder.repository,
    });
    const answer = fields(this.decode(raw, FILES_LIMITS));
    if (answer.outcome !== 'found') {
      throw new Unreadable();
    }
    return list(answer.files).map(text);
  }
}
