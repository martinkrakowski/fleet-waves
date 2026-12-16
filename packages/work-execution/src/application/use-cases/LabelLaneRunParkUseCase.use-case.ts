/**
 * LabelLaneRunParkUseCase (CRI C8): the operator's park label, journalled as an intent and a
 * `park-labelled` result on a `<runId>/park-label/<ULID>` key. The record is read to prove the run is
 * parked and is never written.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { laneRunParkLabelKey } from '../../domain/lane-run-keys.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../domain/lane-run-step-facts.js';
import { parseParkLabel } from '../../domain/park-label.js';
import type {
  LabelLaneRunParkPort,
  LabelLaneRunParkRequest,
  LabelLaneRunParkResult,
} from '../ports/in/LabelLaneRunParkPort.in-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';

export interface LabelLaneRunParkDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'get'>;
  readonly runJournal: Pick<LaneRunJournalPort, 'append' | 'listForRun'>;
  /** A fresh ULID per call (the two journal entry ids). */
  readonly newUlid: () => string;
}

/** The entry id of the run's latest conduct entry when it is a `parked` one, else null. */
function latestConductParkedId(entries: readonly LaneRunJournalEntryRecord[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === 'conduct') {
      return entry.state === 'parked' ? entry.entryId : null;
    }
  }
  return null;
}

export class LabelLaneRunParkUseCase implements LabelLaneRunParkPort {
  constructor(private readonly deps: LabelLaneRunParkDependencies) {}

  async labelPark(request: LabelLaneRunParkRequest): Promise<LabelLaneRunParkResult> {
    const label = parseParkLabel(request.label);
    const key = typeof request.runId === 'string' && LANE_RUN_ID_PATTERN.test(request.runId)
      ? laneRunParkLabelKey(request.runId, request.labelId)
      : null;
    if (label === null || key === null || !key.ok || typeof request.nowIso !== 'string' || !isZonedIsoDateTime(request.nowIso)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const record = await this.deps.runRepo.get(request.runId);
    if (record === null) {
      return { outcome: 'not-found', runId: request.runId };
    }
    if (record.parked === null) {
      return { outcome: 'refused', reason: 'not-parked' };
    }
    // CAS on the park's identity: a run that resumed and parked again is a different park.
    if (record.parkCount !== request.parkCount) {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    // The park is identified in the journal by its `parked` conduct entry, which must be the run's latest
    // conduct entry. Both appends re-check that under the journal's guard, so a park that begins after
    // this read refuses `park-changed` instead of taking a label meant for the one before it.
    const parkedEntryId = latestConductParkedId(await this.deps.runJournal.listForRun(request.runId));
    if (parkedEntryId === null) {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    const options = {
      precondition: (entries: readonly LaneRunJournalEntryRecord[]) => latestConductParkedId(entries.filter((entry) => entry.runId === request.runId)) === parkedEntryId,
    };
    const intent = await this.deps.runJournal.append(
      laneRunIntentEntry(this.deps.newUlid(), request.runId, key.key, null, request.nowIso),
      undefined,
      options,
    );
    if (intent.outcome === 'refused' && intent.reason === 'precondition-failed') {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    if (intent.outcome !== 'appended') {
      return { outcome: 'refused', reason: 'journal-refused' };
    }
    const result = await this.deps.runJournal.append(
      laneRunResultEntry(this.deps.newUlid(), request.runId, key.key, 'completed', 'park-labelled-by-operator', request.nowIso, label),
      undefined,
      options,
    );
    if (result.outcome === 'refused' && result.reason === 'precondition-failed') {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    if (result.outcome !== 'appended') {
      return { outcome: 'refused', reason: 'journal-refused' };
    }
    return { outcome: 'labelled', runId: request.runId, label, key: key.key };
  }
}
