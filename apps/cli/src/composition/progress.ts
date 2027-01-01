/**
 * The CLI's read-only board reads: the feature-progress view and the work-board
 * view. Both are composed over fresh read-only board store adapters, so
 * neither use case shares a run map or can quarantine or rewrite a state file;
 * the command boundary never sees an adapter. Without a state directory the
 * adapters are the in-memory stores the CLI already uses for that case.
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
  ReadFeatureProgressUseCase,
  ReadWorkBoardUseCase,
  WorkOrderRepositoryAdapter,
  laneRunJournalState,
  type LaneRunJournalEntryRecord,
  type OwnerItemsReadPort,
  type ProjectProfileReadPort,
  type ReadFeatureProgressDependencies,
} from '@fleet/work-execution';

export interface ProgressCompositionInputs {
  /** Directory for file-backed state; every store is in-memory when omitted. */
  readonly stateDir?: string;
  /** The project profile read the board's `project-profiles` source uses. */
  readonly profileRead: ProjectProfileReadPort;
  /** The owner item and question reads the board's `owner-items` source uses. */
  readonly ownerItems: OwnerItemsReadPort;
}

/**
 * The read-only dependencies of one board read. Every call builds fresh store
 * adapters and its own journal map, so two reads never share mutable state.
 * The runs source reads the runs and then their journal once per read
 * (`listForRuns` over the run ids) and keeps that map: `runStates` answers
 * from it, `null` without entries. A CLI process reads once, so no async
 * context is needed.
 */
function readBoardDependencies(inputs: ProgressCompositionInputs): ReadFeatureProgressDependencies {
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

  return {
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
  };
}

/** The read-only feature-progress read of one CLI process. */
export function readFeatureProgressOf(inputs: ProgressCompositionInputs): ReadFeatureProgressUseCase {
  return new ReadFeatureProgressUseCase(readBoardDependencies(inputs));
}

/** The read-only work-board read of one CLI process; it never calls a forge. */
export function readWorkBoardOf(inputs: ProgressCompositionInputs): ReadWorkBoardUseCase {
  return new ReadWorkBoardUseCase(readBoardDependencies(inputs));
}
