import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { readExactPlainRecord } from '../../domain/plain-record-reads.js';
import { compareLandShadow } from '../../domain/land-shadow-comparator.js';
import { extractShadowShellFacts } from '../../domain/shadow-day-shell-facts.js';
import { parseShellTrainEvents } from '../../domain/shell-train-events.js';
import type {
  CompareLandShadowPort,
  CompareLandShadowRequest,
  CompareLandShadowResult,
  CompareLandShadowUnavailableReason,
} from '../ports/in/CompareLandShadowPort.in-port.js';
import type { LandShadowLandingRowsPort } from '../ports/out/LandShadowLandingRowsPort.out-port.js';
import type { LegacyTrainStateReadPort } from '../ports/out/LegacyTrainStateReadPort.out-port.js';

const REQUEST_KEYS = ['repositoryDigest', 'legacyStateDir', 'nowIso', 'deadlineIso'];
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const SNAPSHOT_LIMITS = Object.freeze({ maxDepth: 4, maxKeys: 16, maxArrayLength: 16, maxNodes: 64, maxStringLength: 4096 });

/** Every read the use case makes; the type has no write of any kind. */
export interface CompareLandShadowDeps {
  readonly landingRows: LandShadowLandingRowsPort;
  readonly legacy: Pick<LegacyTrainStateReadPort, 'readLegacyTrainEvents'>;
  /** The trusted Proxy detector (`types.isProxy`, bound in infrastructure). Required. */
  readonly isProxy: IsProxy;
}

function unavailable(reason: CompareLandShadowUnavailableReason): CompareLandShadowResult {
  return { outcome: 'unavailable', reason };
}

/**
 * Compare the landing rows with the shell train's carry decisions. The shell
 * log is read once, parsed, and reduced to its carry decisions; its parse
 * health (unknown lines, secret-shaped lines, anomalies) goes to the
 * comparator, which keeps the bar closed while any is non-zero. Rows that do
 * not come from the merge pass's journal never meet the bar.
 */
export class CompareLandShadowUseCase implements CompareLandShadowPort {
  constructor(private readonly deps: CompareLandShadowDeps) {}

  async compare(request: CompareLandShadowRequest): Promise<CompareLandShadowResult> {
    const snapshot = snapshotPlainData(request, this.deps.isProxy, SNAPSHOT_LIMITS);
    const record = snapshot.ok ? readExactPlainRecord(snapshot.value, REQUEST_KEYS) : null;
    if (
      record === null ||
      typeof record.repositoryDigest !== 'string' || !HEX_DIGEST.test(record.repositoryDigest) ||
      typeof record.legacyStateDir !== 'string' || record.legacyStateDir.trim() === '' ||
      !isZonedIsoDateTime(record.nowIso) || !isZonedIsoDateTime(record.deadlineIso)
    ) {
      return unavailable('invalid-request');
    }
    const { repositoryDigest, legacyStateDir, nowIso, deadlineIso } = record as {
      repositoryDigest: string; legacyStateDir: string; nowIso: string; deadlineIso: string;
    };
    if (Date.parse(nowIso) >= Date.parse(deadlineIso)) return unavailable('deadline-exceeded');

    const readEvents = this.deps.legacy.readLegacyTrainEvents?.bind(this.deps.legacy);
    if (readEvents === undefined) return unavailable('shell-events-unavailable');
    let events;
    try {
      events = await readEvents({ stateDir: legacyStateDir });
    } catch {
      return unavailable('shell-events-unavailable');
    }
    if (events.status !== 'read') return unavailable('shell-events-unavailable');
    const parsed = parseShellTrainEvents(events.lines);
    if (!parsed.ok) return unavailable('shell-events-invalid');
    const extraction = extractShadowShellFacts(parsed.events);
    if (!extraction.ok) return unavailable('shell-events-invalid');

    let rows;
    try {
      rows = await this.deps.landingRows.read({ repositoryDigest, deadlineIso });
    } catch {
      return unavailable('landing-rows-unavailable');
    }
    if (rows.outcome !== 'found') return unavailable('landing-rows-unavailable');

    const report = compareLandShadow({
      landing: rows.rows,
      shell: extraction.facts.carryDecisions,
      parseHealth: {
        unknownLines: parsed.unknownLines.length,
        secretShapedLines: parsed.secretShapedLines,
        anomalyCount: extraction.facts.anomalies.length,
      },
    });
    if (!report.ok) return unavailable('comparison-invalid');
    if (rows.source === 'journal') return { outcome: 'report', rowsSource: rows.source, report };
    return {
      outcome: 'report',
      rowsSource: rows.source,
      report: { ...report, barEvidence: { ...report.barEvidence, meetsBar: false } },
    };
  }
}
