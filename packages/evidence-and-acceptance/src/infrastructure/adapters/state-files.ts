/**
 * The JSON state stores evidence-and-acceptance owns, described for `fleet-v2 state`
 * (E1b). Each parser is the one the store's reader uses.
 */
import {
  describeRecordListStore,
  restoreRecordListStore,
  StateFileUnreadableReadOnlyError,
  type RestoreStateFileOutcome,
  type StateFileCheck,
  type StateFileDescriptor,
} from './file-store.js';
import { EvidenceAssessmentRepositoryAdapter, parseAssessmentStateRecord } from './EvidenceAssessmentRepositoryAdapter.adapter.js';
import { keyedDeltaExists } from './keyed-delta.js';
import { join } from 'node:path';

const ASSESSMENTS_DELTA_RESTORE_REFUSAL =
  'assessments.json has a pending delta; run state compact-assessments first, then restore';

/**
 * The `assessments.json` descriptor: the snapshot, plus its pending delta. A delta must relate to the
 * snapshot (the reader's own rule); `restore` refuses while one exists, because a restored snapshot would
 * orphan it.
 */
function describeAssessmentsStore(): StateFileDescriptor {
  const base = describeRecordListStore('assessments.json', parseAssessmentStateRecord);
  const hasDelta = (stateDir: string): Promise<boolean> => keyedDeltaExists(join(stateDir, 'assessments.json'));
  return {
    ...base,
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const snapshot = await base.check(stateDir);
      if (snapshot.result.status !== 'ok' && snapshot.result.status !== 'missing') {
        return snapshot;
      }
      try {
        if (!(await hasDelta(stateDir))) {
          return snapshot;
        }
        await new EvidenceAssessmentRepositoryAdapter({ stateDir, readOnly: true, deltaAppend: false }).findAssessmentById('');
        return snapshot;
      } catch (error: unknown) {
        const detail = error instanceof StateFileUnreadableReadOnlyError ? error.detail : 'the delta could not be inspected';
        return { ...snapshot, result: { status: 'unreadable', detail: `pending delta: ${detail}`, recordIndex: null } };
      }
    },
    // The no-delta check runs inside the lock restore holds, so no save can create a delta between them.
    restore: async (request): Promise<RestoreStateFileOutcome> =>
      restoreRecordListStore('assessments.json', base.inspect, request, async () => {
        try {
          return (await hasDelta(request.stateDir)) ? ASSESSMENTS_DELTA_RESTORE_REFUSAL : null;
        } catch {
          // Only ENOENT is "no delta"; anything else cannot be told apart from a pending one.
          return 'the assessments delta could not be inspected; nothing was written';
        }
      }),
  };
}

export const EVIDENCE_AND_ACCEPTANCE_STATE_FILES: readonly StateFileDescriptor[] = [describeAssessmentsStore()];
