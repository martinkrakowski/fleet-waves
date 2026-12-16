/**
 * LabelLaneRunParkUseCase (CRI C8): the operator's park label, journalled as an intent and a
 * `park-labelled` result on a `<runId>/park-label/<ULID>` key. The record is read to prove the run is
 * parked and is never written.
 */

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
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
  readonly runJournal: Pick<LaneRunJournalPort, 'append'>;
  /** A fresh ULID per call (the two journal entry ids). */
  readonly newUlid: () => string;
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
    const intent = await this.deps.runJournal.append(
      laneRunIntentEntry(this.deps.newUlid(), request.runId, key.key, null, request.nowIso),
    );
    if (intent.outcome !== 'appended') {
      return { outcome: 'refused', reason: 'journal-refused' };
    }
    const result = await this.deps.runJournal.append(
      laneRunResultEntry(this.deps.newUlid(), request.runId, key.key, 'completed', 'park-labelled-by-operator', request.nowIso, label),
    );
    if (result.outcome !== 'appended') {
      return { outcome: 'refused', reason: 'journal-refused' };
    }
    // A park that changed between the check and the append leaves the label before the new park's
    // `parked` entry, where the status ignores it; say so instead of reporting it labelled.
    const after = await this.deps.runRepo.get(request.runId);
    if (after === null || after.parked === null || after.parkCount !== request.parkCount) {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    return { outcome: 'labelled', runId: request.runId, label, key: key.key };
  }
}
