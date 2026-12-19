/**
 * `fleet-v2 conductor refresh-seat-plan <runId>`: rebuilds the remaining seats of one parked run's
 * plan from the installation as it is now (the escalation and review seats a seat change would
 * otherwise never reach). It is explicit: no pass, resume or configuration load runs it. It runs
 * under the driver-lease guard, so it refuses while a live driver lease is held and writes nothing
 * then. It prints one JSON document and exits 0 when refreshed or unchanged, 1 when refused or the
 * run is unknown, 2 on a usage error. Run `conductor resume <runId>` afterwards where the park needs a resume.
 */

import { createHash } from 'node:crypto';

import { isSameModelFamily, underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { RefreshLaneRunSeatPlanUseCase, type RefreshLaneRunSeatPlanResult } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, recordUnderDriverLeaseGuard, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const RUN_ID_PATTERN = /^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export async function refreshSeatPlanCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const [runId, ...rest] = argv;
  if (runId === undefined || rest.length > 0 || !RUN_ID_PATTERN.test(runId)) {
    io.stderr(`conductor refresh-seat-plan takes exactly one run id\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const stateDir = options.stateDir;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr(`conductor refresh-seat-plan needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const conductor = runtime.conductor;
  const useCase = new RefreshLaneRunSeatPlanUseCase({
    runRepo: conductor.laneRunRepository,
    runJournal: conductor.laneRunJournal,
    attemptRepo: runtime.execution.attemptRepository,
    seatCatalog: runtime.execution.seatCatalog,
    freeSeatBar: runtime.execution.freeSeatBar,
    sameModelFamily: (left, right) => isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right)),
    computeDigest: (text) => createHash('sha256').update(text).digest('hex'),
    newUlid: conductor.newUlid,
  });
  const guarded = await recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async (): Promise<RefreshLaneRunSeatPlanResult> =>
    useCase.refresh({ runId, refreshId: conductor.newUlid(), nowIso }),
  );
  if (guarded.refused) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'driver-lease-live' })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify(guarded.result)}\n`);
  return guarded.result.outcome === 'refreshed' || guarded.result.outcome === 'unchanged' ? 0 : 1;
}
