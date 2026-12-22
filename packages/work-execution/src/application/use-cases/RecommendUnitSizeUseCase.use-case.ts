/**
 * RecommendUnitSizeUseCase: resolves the size budget of one planned unit (brief, installation, default), says where
 * the unit is over it, and recommends a size per model from the stored finished runs. It writes nothing; a store
 * that cannot be read throws, so missing evidence is never shown as "too few runs".
 */
import { laneRunJournalState } from '../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import { readBriefSizeBudget, resolveUnitSizeBudget, unitSizeWarnings } from '../../domain/unit-size-budget.js';
import type { UnitSizeSetting } from '../../domain/unit-size-budget.js';
import { recommendUnitSize, unitSizeModelKey } from '../../domain/unit-size-recommendation.js';
import type { FinishedUnitRun } from '../../domain/unit-size-recommendation.js';
import type {
  RecommendUnitSizePort,
  RecommendUnitSizeRequest,
  RecommendUnitSizeResult,
} from '../ports/in/RecommendUnitSizePort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';
import type { RunJournalRunReads } from './run-journal-reads.js';

/** One implementer seat of the installation, as far as its unit size goes. */
export interface UnitSizeSeat {
  readonly model: string;
  readonly contextTokens?: number;
}

export interface RecommendUnitSizeDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: RunJournalRunReads;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  readonly unitSize?: UnitSizeSetting;
  /** The implementer seats in chain order. */
  readonly seats: readonly UnitSizeSeat[];
}

/** Rough tokens of a text: four characters each. */
const CHARS_PER_TOKEN = 4;

export class RecommendUnitSizeUseCase implements RecommendUnitSizePort {
  constructor(private readonly deps?: RecommendUnitSizeDependencies) {}

  async recommendUnitSize(request: RecommendUnitSizeRequest): Promise<RecommendUnitSizeResult> {
    if (!this.deps) {
      throw new Error('Not implemented: RecommendUnitSizeUseCase');
    }
    const brief = request.briefMarkdown === undefined ? undefined : readBriefSizeBudget(request.briefMarkdown);
    if (brief?.ok === false) {
      return { outcome: 'refused', reason: brief.reason };
    }
    const budget = resolveUnitSizeBudget(request.tier, this.deps.unitSize, brief?.budget);
    const needs = {
      ...(request.briefMarkdown === undefined ? {} : { briefTokens: Math.ceil(request.briefMarkdown.length / CHARS_PER_TOKEN) }),
      ...(request.readTokens === undefined ? {} : { readTokens: request.readTokens }),
    };
    const finished = await this.finishedRuns(this.deps);
    return {
      outcome: 'sized',
      tier: request.tier,
      budget,
      warnings: unitSizeWarnings(budget, {
        ownedFiles: request.ownedFiles ?? 0,
        ...(request.changedLines === undefined ? {} : { changedLines: request.changedLines }),
      }),
      recommendations: this.seatsFor(this.deps.seats, request.model).map((seat) =>
        recommendUnitSize({ ...seat, tier: request.tier, budget, finished, needs }),
      ),
    };
  }

  /** One seat per model: the named model (with its declared context when a seat has it), else every implementer seat's. */
  private seatsFor(seats: readonly UnitSizeSeat[], model: string | undefined): readonly UnitSizeSeat[] {
    const byModel = new Map<string, UnitSizeSeat>();
    for (const seat of seats) {
      const key = unitSizeModelKey(seat.model);
      const known = byModel.get(key);
      if (known === undefined) {
        byModel.set(key, seat);
      } else if (known.contextTokens === undefined && seat.contextTokens !== undefined) {
        byModel.set(key, { ...known, contextTokens: seat.contextTokens });
      }
    }
    return model === undefined ? [...byModel.values()] : [byModel.get(unitSizeModelKey(model)) ?? { model }];
  }

  /** Every run that ended merged or stopped, with its first attempt's model; a run with no recorded model is left out. */
  private async finishedRuns(deps: RecommendUnitSizeDependencies): Promise<readonly FinishedUnitRun[]> {
    const [runs, attempts, workOrders] = await Promise.all([
      deps.runRepo.list(),
      deps.attemptRepo.listAllAttempts(),
      deps.workOrderRepo.listWorkOrdersByProject(),
    ]);
    const journals = await journalsForRuns(deps.runJournal, runs.map((run) => run.runId));
    const modelOf = new Map(attempts.map((attempt) => [attempt.id, attempt.seatSelection?.model]));
    const filesOf = new Map(workOrders.map((order) => [order.id, order.ownedPaths.length]));
    return runs.flatMap((run: LaneRunRecord): readonly FinishedUnitRun[] => {
      const state = laneRunJournalState(journals.get(run.runId) ?? [], run.runId);
      const model = modelOf.get(run.attemptIds[0] ?? '');
      const ownedFiles = filesOf.get(run.workOrderId);
      if ((state !== 'merged' && state !== 'stopped') || model === undefined || ownedFiles === undefined) {
        return [];
      }
      return [{ model, tier: run.tier, ownedFiles, merged: state === 'merged' }];
    });
  }
}
