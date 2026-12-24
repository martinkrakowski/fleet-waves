/**
 * `fleet-v2 lifecycle status`: one JSON document saying whether the
 * installation is draining, which lifecycle operation was the last for each
 * scope and whether the killall halt and the conductor halt are set. It reads
 * four stores of the state directory read-only, writes nothing and takes no
 * lock; it loads no installation and composes no runtime.
 */

import { existsSync, statSync } from 'node:fs';
import { types } from 'node:util';

import {
  ConductorHaltAdapter,
  DrainMarkerAdapter,
  KillallHaltMarkerAdapter,
  LifecycleOperationRepositoryAdapter,
  LifecycleStatusUseCase,
} from '@fleet/work-execution';

import type { CliIo } from '../index.js';

export interface LifecycleCliOptions {
  /** The resolved state directory (`--state-dir` / `FLEET_STATE_DIR`); undefined = not durable. */
  readonly stateDir?: string;
}

export const LIFECYCLE_HELP = `Usage: fleet-v2 lifecycle status

Print one JSON document: whether the installation is draining, the last
lifecycle operation of each scope, and whether the killall halt and the
conductor halt are set. It writes nothing and takes no lock. A source that
cannot be read is reported as unknown, never as clear. No admission path reads
the drain marker yet, so a drain does not stop new work.
Exit codes: 0 everything could be read (a drain or a halt included), 1 some
source is unknown, 2 usage error.`;

const HELP_WORDS: readonly string[] = ['--help', '-h'];

function isHelpRequest(argv: readonly string[]): boolean {
  const rest = argv[0] === 'status' ? argv.slice(1) : argv;
  return rest.length === 1 && HELP_WORDS.includes(rest[0] as string);
}

/** `fleet-v2 lifecycle` dispatch. `argv` holds everything after the group word. */
export async function lifecycleCommand(
  argv: readonly string[],
  io: CliIo,
  options: LifecycleCliOptions = {},
): Promise<number> {
  if (isHelpRequest(argv)) {
    io.stdout(`${LIFECYCLE_HELP}\n`);
    return 0;
  }
  if (argv.length !== 1 || argv[0] !== 'status') {
    io.stderr(`${LIFECYCLE_HELP}\n`);
    return 2;
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr('lifecycle status requires a durable state directory\n');
    return 2;
  }
  // A path that is not there would read as four absent files, so it is refused.
  if (!(existsSync(stateDir) && statSync(stateDir).isDirectory())) {
    io.stderr('--state-dir must name an existing directory\n');
    return 2;
  }
  const store = { stateDir, readOnly: true };
  const result = await new LifecycleStatusUseCase({
    drainMarker: new DrainMarkerAdapter(store),
    operations: new LifecycleOperationRepositoryAdapter(store),
    killallHalt: new KillallHaltMarkerAdapter(store),
    conductorHalt: new ConductorHaltAdapter(store),
    isProxy: types.isProxy,
  }).readStatus();
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.exitCode;
}
