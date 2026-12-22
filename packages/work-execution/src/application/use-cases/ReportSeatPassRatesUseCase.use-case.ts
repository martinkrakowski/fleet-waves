/**
 * ReportSeatPassRatesUseCase reads the run records, their journals and the attempt records and returns pass
 * rates by seat and tier. It writes nothing.
 */

import { PROMOTION_MIN_GATE_RATE, PROMOTION_MIN_REVIEW_RATE, seatPassRates } from '../../domain/seat-pass-rates.js';
import type {
  ReportSeatPassRatesPort,
  ReportSeatPassRatesRequest,
  ReportSeatPassRatesResult,
} from '../ports/in/ReportSeatPassRatesPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import { journalsForRuns } from './run-journal-reads.js';

export const DEFAULT_SEAT_REPORT_MIN_SAMPLE = 20;

export interface ReportSeatPassRatesDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'listForRun' | 'listForRuns'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAllAttempts'>;
}

export class ReportSeatPassRatesUseCase implements ReportSeatPassRatesPort {
  constructor(private readonly deps: ReportSeatPassRatesDependencies) {}

  async reportSeatPassRates(request: ReportSeatPassRatesRequest): Promise<ReportSeatPassRatesResult> {
    const minSample = request.minSample ?? DEFAULT_SEAT_REPORT_MIN_SAMPLE;
    if (!Number.isSafeInteger(minSample) || minSample < 1) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    try {
      const runs = await this.deps.runRepo.list();
      const journals = await journalsForRuns(this.deps.runJournal, runs.map((run) => run.runId));
      const attempts = await this.deps.attemptRepo.listAllAttempts();
      return {
        outcome: 'reported',
        minSample,
        runCount: runs.length,
        rule: { minSample, minGateRate: PROMOTION_MIN_GATE_RATE, minReviewRate: PROMOTION_MIN_REVIEW_RATE },
        seats: seatPassRates({ runs, journals, attempts, minSample }),
      };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }
}
