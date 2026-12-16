/**
 * `fleet-v2 conductor park label <runId> <label> --park <n>` (CRI C8): records the label of a parked run's
 * current park (`--park` is the `parkCount` `conductor status` shows; a run that has parked again since is refused), one of `true-blocker`, `false-positive`, `stale-base`, `no-op`, `valid-unfixed`. A journal append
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
  // argv is `label <runId> <label> --park <n>`.
  const [verb, runId, label, parkFlag, parkValue, ...rest] = argv;
  const parkCount = parkValue !== undefined && /^[0-9]{1,9}$/.test(parkValue) ? Number(parkValue) : null;
  if (
    verb !== 'label' || runId === undefined || label === undefined || parkFlag !== '--park' || parkCount === null ||
    rest.length > 0 || runId.startsWith('-') || label.startsWith('-')
  ) {
    io.stderr(`conductor park label takes <runId>, one of ${PARK_LABELS.join(', ')} and --park <n> (the parkCount of conductor status)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(`conductor park label needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const conductor = runtime.conductor;
  const result = await conductor.labelLaneRunPark.labelPark({ runId, label, parkCount, labelId: conductor.newUlid(), nowIso });
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.outcome === 'labelled' ? 0 : 1;
}
