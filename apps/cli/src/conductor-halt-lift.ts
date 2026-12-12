/**
 * `fleet-v2 conductor halt --lift --if-changed-at <iso>`: a compare-and-lift of the halt marker. It lifts the
 * halt only while the record still carries the stamp the caller was given when its own `conductor halt` changed
 * the record, under the same lock the marker is written with. It prints one JSON line:
 * `recorded` (lifted, exit 0), `already-clear` (exit 0), `halt-not-ours` (exit 1, nothing written) or
 * `refused` (exit 1). A usage error exits 2. No JSON line means the halt state is unknown: never assume lifted.
 * A caller whose `conductor halt` reported `changed: false` does not own the halt and must not call this.
 */

import { isZonedIsoDateTime } from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const MAX_ISO_LENGTH = 64;

type Parsed = { readonly ok: true; readonly expected: string } | { readonly ok: false };

/** Exactly `--lift` once and `--if-changed-at <iso>` once, in either order; the `=` form is a usage error. */
function parseArgs(argv: readonly string[]): Parsed {
  let lift = false;
  let expected: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--lift' && !lift) {
      lift = true;
    } else if (token === '--if-changed-at' && expected === undefined) {
      i += 1;
      const value = argv[i];
      if (value === undefined || value.length > MAX_ISO_LENGTH || !isZonedIsoDateTime(value)) {
        return { ok: false };
      }
      expected = value;
    } else {
      return { ok: false };
    }
  }
  return lift && expected !== undefined ? { ok: true, expected } : { ok: false };
}

/** Read-only count of the live runs parked `halted`; `null` when the listing is not available. */
async function countHaltedParkedRuns(conductor: FleetCliRuntime['conductor'], nowIso: string): Promise<number | null> {
  try {
    const inspected = await conductor.inspectLaneRuns.inspectLaneRuns({ nowIso, live: true });
    if (inspected.outcome !== 'listed' || !Array.isArray(inspected.runs)) {
      return null;
    }
    return inspected.runs.filter((run) => run.state === 'parked' && run.parked?.reason === 'halted').length;
  } catch {
    return null;
  }
}

export async function haltLiftIfCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    io.stderr(`conductor halt: --if-changed-at takes --lift and one zoned ISO time\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(`conductor halt needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const conductor = runtime.conductor;
  const result = await conductor.halt.liftIfChangedAt({ expectedChangedAtIso: parsed.expected, nowIso });
  switch (result.outcome) {
    case 'lifted':
      io.stdout(
        `${JSON.stringify({
          outcome: 'recorded',
          halted: false,
          changed: true,
          changedAtIso: result.record.changedAtIso,
          haltedParkedRuns: await countHaltedParkedRuns(conductor, nowIso),
        })}\n`,
      );
      return 0;
    case 'already-clear':
      io.stdout(`${JSON.stringify({ outcome: 'already-clear', halted: false, changed: false })}\n`);
      return 0;
    case 'halt-not-ours':
      io.stdout(
        `${JSON.stringify({ outcome: 'halt-not-ours', halted: true, changedAtIso: result.record.changedAtIso })}\n`,
      );
      return 1;
    default:
      io.stdout(`${JSON.stringify(result)}\n`);
      return 1;
  }
}
