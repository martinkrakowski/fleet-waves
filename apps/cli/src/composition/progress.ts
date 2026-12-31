/**
 * The CLI's read-only feature-progress read: builds the read-only board store
 * adapters the CLI has no board command for yet and composes the
 * `ReadFeatureProgressUseCase` over them. Called once by the composition root;
 * the command boundary never sees an adapter.
 *
 * Every store is opened `{ stateDir, readOnly: true }`, so a read never
 * quarantines or rewrites a state file; without a state directory the adapters
 * are the in-memory stores the CLI already uses for that case, and the answer
 * is a progress view without rows.
 */
import { types } from 'node:util';

import {
  AttemptRepositoryAdapter,
  BriefReadRepositoryAdapter,
  DeclarationRepositoryAdapter,
  ExecutionJournalAdapter,
  ForgeObservationRepositoryAdapter,
  LanePlanRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  MergeRecordRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  laneRunJournalState,
  type LaneRunJournalEntryRecord,
  type OwnerItemsReadPort,
  type ProjectProfileReadPort,
} from '@fleet/work-execution';
import { ReadFeatureProgressUseCase } from '@fleet/work-execution';

export interface ProgressCompositionInputs {
  /** Directory for file-backed state; every store is in-memory when omitted. */
  readonly stateDir?: string;
  /** The project profile read the board's `project-profiles` source uses. */
  readonly profileRead: ProjectProfileReadPort;
  /** The owner item and question reads the board's `owner-items` source uses. */
  readonly ownerItems: OwnerItemsReadPort;
}

/**
 * The read-only feature-progress read of one CLI process. The runs source
 * reads the runs and then their journal once per read (`listForRuns` over the
 * run ids) and keeps that map: `runStates` answers from it, `null` without
 * entries. A CLI process reads once, so no async context is needed.
 */
export function readFeatureProgressOf(inputs: ProgressCompositionInputs): ReadFeatureProgressUseCase {
  const { stateDir, profileRead, ownerItems } = inputs;
  const readOnly = { stateDir, readOnly: true } as const;
  const laneRunRepository = new LaneRunRepositoryAdapter(readOnly);
  const laneRunJournal = new LaneRunJournalAdapter(readOnly);
  const forgeObservationRepository = new ForgeObservationRepositoryAdapter(readOnly);

  let journalByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> | null = null;
  const runs = {
    list: async () => {
      const records = await laneRunRepository.list();
      if (records.length === 0) {
        // `listForRuns([])` answers without opening the store; this read
        // rejects on an unreadable journal, and a missing file reads as empty.
        await laneRunJournal.listForRun('');
      }
      journalByRun = await laneRunJournal.listForRuns(records.map((record) => record.runId));
      return records;
    },
  };
  const runStates = async (runId: string) => {
    const entries = journalByRun?.get(runId);
    if (entries === undefined || entries.length === 0) {
      return null;
    }
    const last = entries[entries.length - 1];
    return {
      state: laneRunJournalState(entries, runId),
      updatedAtIso: last.recordedAtIso,
    };
  };

  return new ReadFeatureProgressUseCase({
    plans: new LanePlanRepositoryAdapter(readOnly),
    workOrders: new WorkOrderRepositoryAdapter(readOnly),
    attempts: new AttemptRepositoryAdapter(readOnly),
    executionJournal: new ExecutionJournalAdapter(readOnly),
    merges: new MergeRecordRepositoryAdapter(readOnly),
    profiles: profileRead,
    runs,
    runStates,
    declarations: new DeclarationRepositoryAdapter(readOnly),
    briefReads: new BriefReadRepositoryAdapter(readOnly),
    ownerItems,
    forgeObservations: () => forgeObservationRepository.listObservations(),
    isProxy: types.isProxy,
  });
}
