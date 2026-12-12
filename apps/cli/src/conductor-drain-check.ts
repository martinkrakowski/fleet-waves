/**
 * `fleet-v2 conductor drain-check`: a read-only check of whether it is safe to
 * stop the conductor driver or move the control plane. It prints one JSON
 * document naming each blocker (ids, states, relative paths, store names) and
 * exits 0 only when drained, 1 when not drained or when anything could not be
 * read, 2 on a usage error. It never writes, constructs every store read-only,
 * never takes the driver lease and never holds a lock: the lock probe is a
 * passive read of `/proc/locks`.
 */

import { join } from 'node:path';

import {
  CheckDrainUseCase,
  DrainFactsAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  type CheckDrainPort,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';

const USAGE = 'Usage: fleet-v2 conductor drain-check (takes no arguments; needs --state-dir or FLEET_STATE_DIR)\n';

/** Test seams; production builds read-only adapters over the state directory. */
export interface DrainCheckOptions {
  readonly stateDir?: string;
  readonly now?: () => string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly check?: CheckDrainPort;
}

export async function drainCheckCommand(argv: readonly string[], io: CliIo, options: DrainCheckOptions = {}): Promise<number> {
  const stateDir = options.stateDir;
  if (argv.length > 0 || stateDir === undefined || stateDir.trim() === '') {
    io.stderr(USAGE);
    return 2;
  }
  const started = Date.now();
  const env = options.env ?? process.env;
  const configured = env.FLEET_CONDUCTOR_LOCK;
  const conductorLockPath = configured !== undefined && configured !== '' ? configured : join(stateDir, '..', 'conductor.lock');
  const check =
    options.check ??
    new CheckDrainUseCase({
      facts: new DrainFactsAdapter({ stateDir, conductorLockPath }),
      runRepo: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
      runJournal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
      workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir, readOnly: true }),
    });
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  let result;
  try {
    result = await check.checkDrain({ nowIso });
  } catch {
    io.stdout(`${JSON.stringify({ outcome: 'not-drained', checkedAtIso: nowIso, blockers: [{ kind: 'unreadable', store: 'drain-check' }], unverified: [], driverRunning: 'unknown', durationMs: Date.now() - started })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify({ ...result, durationMs: Date.now() - started })}\n`);
  return result.outcome === 'drained' ? 0 : 1;
}
