/**
 * `fleet-v2 conductor halt --new-work-only`: a halt that stops only new model work (lanes, fix rounds, reviews and
 * queued starts). It prints one JSON line with the `scope` in force and exits 0 when a halt is recorded, 1 when it is
 * refused and 2 on a usage error. A halt already in force keeps its scope, so this never narrows a full halt.
 * Also the setting that gives the balance floor's halt the same scope.
 */

import { haltScopeOf, NEW_MODEL_WORK_SCOPE, type ConductorHaltScope } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

export const NEW_WORK_ONLY_FLAG = '--new-work-only';

/** `FLEET_CREDIT_FLOOR_NEW_WORK_ONLY`: exactly `1` narrows the balance floor's halt; anything else keeps the full one. */
export function creditFloorHaltScope(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly haltScope?: ConductorHaltScope } {
  return env['FLEET_CREDIT_FLOOR_NEW_WORK_ONLY'] === '1' ? { haltScope: NEW_MODEL_WORK_SCOPE } : {};
}

export async function haltNewWorkCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.length !== 1 || argv[0] !== NEW_WORK_ONLY_FLAG) {
    io.stderr(`conductor halt: ${NEW_WORK_ONLY_FLAG} takes no other argument\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(`conductor halt needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const { halt } = runtime.conductor;
  const result = await halt.haltNewModelWork(options.now?.() ?? new Date().toISOString());
  if (result.outcome === 'refused') {
    io.stdout(`${JSON.stringify(result)}\n`);
    return 1;
  }
  const { record } = result;
  io.stdout(
    `${JSON.stringify({
      outcome: 'recorded',
      halted: record.halted,
      changed: result.outcome === 'changed',
      changedAtIso: record.changedAtIso,
      scope: await haltScopeOf(halt, { state: 'halted', record }),
    })}\n`,
  );
  return 0;
}
