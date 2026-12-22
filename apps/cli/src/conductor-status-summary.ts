/**
 * `fleet-v2 conductor status --summary`: how many lanes work now, as one small JSON document.
 * Read-only; the grouping of the run states is the domain's (`LANE_RUN_ACTIVITY_OF_STATE`).
 */

import type { LaneHostLimit } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { laneRunnerCandidateHosts } from './conductor-wiring.js';
import type { CliIo } from './index.js';

/** A lane-runner host without a declared limit runs one lane, as the capacity reserve reads it. */
const DEFAULT_MAX_LANES = 1;

export async function statusSummaryCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.length !== 1) {
    io.stderr(`conductor status --summary takes no other argument\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const activityLimits: LaneHostLimit[] = (laneRunnerCandidateHosts(runtime.installation) ?? []).map((host) => ({
    hostName: host.name,
    maxLanes: host.maxLanes ?? DEFAULT_MAX_LANES,
  }));
  const result = await runtime.conductor.listLaneRuns.listLaneRuns({
    nowIso: options.now !== undefined ? options.now() : new Date().toISOString(),
    activityLimits,
  });
  if (result.outcome !== 'listed') {
    io.stdout(`${JSON.stringify(result)}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify({ outcome: 'summary', ...result.activity })}\n`);
  return 0;
}
