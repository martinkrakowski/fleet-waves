/**
 * `fleet-v2 state db`: start the shadow copy of a store in the state database
 * and compare the two. Output is reason codes, counts and ids; never a path or
 * record text.
 */
import {
  compareAttemptStores,
  startAttemptShadow,
  type AttemptIdSet,
  type AttemptStoreComparison,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';

const USAGE = 'Usage: fleet-v2 --state-dir <path> state db shadow attempts | state db verify attempts\n';
const ID_MAX_CHARS = 128;

/** An id comes from disk: it is cut, and control and line characters are replaced. */
function printableId(id: string): string {
  return id.slice(0, ID_MAX_CHARS).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');
}

function refused(io: CliIo, action: string, reason: string): number {
  io.stderr(`state db ${action}: refused (${reason})\n`);
  return 1;
}

async function shadow(io: CliIo, stateDir: string): Promise<number> {
  const result = await startAttemptShadow(stateDir);
  if (!result.ok) return refused(io, 'shadow', result.reason);
  io.stdout(`state db shadow: attempts in shadow, ${result.records} records imported\n`);
  return 0;
}

type Compared = Extract<AttemptStoreComparison, { ok: true }>;

function idLines(label: string, set: AttemptIdSet): string {
  return set.ids.map((id) => `${label}: ${printableId(id)}\n`).join('');
}

function report(result: Compared): string {
  const { equal, differing, onlyInFile, onlyInDatabase, shadowErrorLines } = result;
  const summary =
    `state db verify: ${equal} equal, ${differing.count} differing, ${onlyInFile.count} only in the file, ` +
    `${onlyInDatabase.count} only in the database, ${shadowErrorLines ?? 'unknown'} shadow error lines\n`;
  return (
    summary +
    idLines('differing', differing) +
    idLines('only in the file', onlyInFile) +
    idLines('only in the database', onlyInDatabase)
  );
}

async function verify(io: CliIo, stateDir: string): Promise<number> {
  const result = await compareAttemptStores(stateDir);
  if (!result.ok) return refused(io, 'verify', result.reason);
  io.stdout(report(result));
  const differences = result.differing.count + result.onlyInFile.count + result.onlyInDatabase.count;
  return differences === 0 ? 0 : 1;
}

const ACTIONS: ReadonlyMap<string, (io: CliIo, stateDir: string) => Promise<number>> = new Map([
  ['shadow', shadow],
  ['verify', verify],
]);

export async function stateDbCommand(argv: readonly string[], io: CliIo, stateDir: string): Promise<number> {
  const [action = '', store, ...rest] = argv;
  const run = ACTIONS.get(action);
  if (run === undefined || store !== 'attempts' || rest.length > 0) {
    io.stderr(USAGE);
    return 2;
  }
  return run(io, stateDir);
}
