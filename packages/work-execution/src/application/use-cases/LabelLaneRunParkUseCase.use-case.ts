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
import { latestParkedConductId, parseOperatorParkLabel } from '../../domain/park-label.js';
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

export class LabelLaneRunParkUseCase implements LabelLaneRunParkPort {
  constructor(private readonly deps: LabelLaneRunParkDependencies) {}

  async labelPark(request: LabelLaneRunParkRequest): Promise<LabelLaneRunParkResult> {
    const label = parseOperatorParkLabel(request.label);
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
    // The park is identified by the journal alone: the entry id of its `parked` conduct entry, which must
    // still be the run's latest conduct entry. The record's parkCount is not consulted, since a new park
    // is saved before its conduct entry is appended. Both appends re-check the identity under the
    // journal's guard, so a park that begins after the read refuses `park-changed`.
    const current = latestParkedConductId(await this.deps.runJournal.listForRun(request.runId), request.runId);
    if (current === null || current !== request.parkId) {
      return { outcome: 'refused', reason: 'park-changed' };
    }
    const options = {
      precondition: (entries: readonly LaneRunJournalEntryRecord[]) => latestParkedConductId(entries, request.runId) === request.parkId,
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
