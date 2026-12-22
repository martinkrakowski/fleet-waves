// @generated use-case scaffold — implemented for the ready-units command.
/**
 * ListReadyUnitsUseCase: read the brief folder, main, the records and the pull requests, and let the
 * domain give every unit its reason. Read-only. A record store that cannot be read throws; a pull
 * request read that fails is named in `unread`, and the units that need it are `unknown`.
 */

import { listReadyUnits, type ReadyUnitFacts } from '../../domain/ready-units.js';
import type {
  ListReadyUnitsPort,
  ListReadyUnitsRequest,
  ListReadyUnitsResult,
} from '../ports/in/ListReadyUnitsPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ForgeReadPort } from '../ports/out/ForgeReadPort.out-port.js';
import type { ReadyUnitSourcePort } from '../ports/out/ReadyUnitSourcePort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

const MAIN = 'main';
const MERGED_LIMIT = 500;

export interface ListReadyUnitsDependencies {
  readonly source: ReadyUnitSourcePort;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly forgeRead: Pick<
    ForgeReadPort,
    'listMergedPullRequestsSince' | 'listOpenPullRequestHeads' | 'readPullRequestChangedFiles'
  >;
}

export class ListReadyUnitsUseCase implements ListReadyUnitsPort {
  constructor(private readonly deps?: ListReadyUnitsDependencies) {}

  async execute(input: unknown): Promise<ListReadyUnitsResult> {
    return this.listReadyUnits(input as ListReadyUnitsRequest);
  }

  async listReadyUnits(request: ListReadyUnitsRequest): Promise<ListReadyUnitsResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListReadyUnitsUseCase');
    }
    const { source } = this.deps;
    const folder = await source.readBriefs(request.briefsDirectory, request.lintFile);
    if (folder.outcome !== 'read') {
      return { outcome: 'refused', reason: `${folder.source}-unreadable` };
    }
    const main = await source.readMain(request.checkout, request.ref);
    if (main.outcome !== 'read') {
      return { outcome: 'refused', reason: 'main-unreadable' };
    }
    const orders = await this.deps.workOrderRepo.listWorkOrdersByProject(request.projectId);
    const unread: string[] = [];
    const report = listReadyUnits({
      briefs: folder.briefs,
      workOrders: orders.map(({ id, laneId, state, ownedPaths }) => ({ workOrderId: id, laneId, state, ownedPaths })),
      spendByLane: await this.spendByLane(this.deps, new Map(orders.map(({ id, laneId }) => [id, laneId.toLowerCase()]))),
      unitBudgetUsd: request.unitBudgetUsd ?? null,
      mainSubjects: main.subjects,
      mainPaths: main.paths,
      mergedPullRequests: await this.mergedPullRequests(this.deps, request.mergedSinceIso, unread),
      openPullRequests: await this.openPullRequests(this.deps, unread),
    });
    return { outcome: 'listed', mainCommit: main.commit, mergedSinceIso: request.mergedSinceIso, unread, ...report };
  }

  private async spendByLane(
    deps: ListReadyUnitsDependencies,
    laneByOrder: ReadonlyMap<string, string>,
  ): Promise<ReadyUnitFacts['spendByLane']> {
    const spend = new Map<string, { usd: number; unmeasured: number }>();
    for (const attempt of await deps.attemptRepo.listAllAttempts()) {
      const lane = laneByOrder.get(attempt.workOrderId);
      if (lane !== undefined) {
        const cost = attempt.usage?.costUsd ?? null;
        const { usd, unmeasured } = spend.get(lane) ?? { usd: 0, unmeasured: 0 };
        spend.set(lane, { usd: usd + (cost ?? 0), unmeasured: unmeasured + (cost === null ? 1 : 0) });
      }
    }
    return spend;
  }

  private async mergedPullRequests(
    { forgeRead }: ListReadyUnitsDependencies,
    sinceIso: string,
    unread: string[],
  ): Promise<ReadyUnitFacts['mergedPullRequests']> {
    const merged = await forgeRead.listMergedPullRequestsSince?.({ sinceIso, limit: MERGED_LIMIT });
    if (merged?.outcome !== 'listed') {
      unread.push(`merged pull requests: ${merged?.reason ?? 'forge-not-configured'}`);
      return null;
    }
    return merged.pullRequests.filter((pull) => pull.baseRefName === MAIN);
  }

  private async openPullRequests(
    { forgeRead }: ListReadyUnitsDependencies,
    unread: string[],
  ): Promise<ReadyUnitFacts['openPullRequests']> {
    const open = await forgeRead.listOpenPullRequestHeads?.({});
    if (open?.outcome !== 'listed') {
      unread.push(`open pull requests: ${open?.reason ?? 'forge-not-configured'}`);
      return null;
    }
    const pulls = [];
    for (const { number, headRef } of open.pullRequests) {
      const changed = await forgeRead.readPullRequestChangedFiles?.({ pullRequestNumber: number });
      if (changed?.outcome !== 'found') {
        unread.push(`files of #${number}: ${changed?.reason ?? 'forge-not-configured'}`);
      }
      pulls.push({ number, headRef, files: changed?.outcome === 'found' ? changed.files : null });
    }
    return pulls;
  }
}
