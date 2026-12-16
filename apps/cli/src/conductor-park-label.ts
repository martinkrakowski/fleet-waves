/**
 * `fleet-v2 conductor park label <runId> <label>` (CRI C8): records the label of a parked run's current
 * park, one of `true-blocker`, `false-positive`, `stale-base`, `no-op`, `valid-unfixed`. A journal append
 * only: the run record is never written and no run lease is taken, so it works while the driver is live.
 * `conductor status --live` shows the label as `parkLabel`. It prints one JSON line and exits 0 when
 * labelled, 1 when refused or the run is unknown, 2 on a usage error.
 */

import { PARK_LABELS } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

export async function parkLabelCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  // argv is `label <runId> <label>`.
  const [verb, runId, label, ...rest] = argv;
  if (verb !== 'label' || runId === undefined || label === undefined || rest.length > 0 || runId.startsWith('-') || label.startsWith('-')) {
    io.stderr(`conductor park label takes <runId> and one of ${PARK_LABELS.join(', ')}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(`conductor park label needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const conductor = runtime.conductor;
  const result = await conductor.labelLaneRunPark.labelPark({ runId, label, labelId: conductor.newUlid(), nowIso });
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.outcome === 'labelled' ? 0 : 1;
}
