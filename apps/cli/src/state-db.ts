/**
 * `fleet-v2 state db`: start the shadow copy of a store in the state database,
 * compare the two, switch the store to the database and roll it back. Output is
 * reason codes, counts and ids; never a path or record text.
 */
import {
  compareAttemptStores,
  rollbackAttemptStoreToFile,
  startAttemptShadow,
  switchAttemptStoreToDatabase,
  type AttemptIdSet,
  type AttemptStoreComparison,
} from '@fleet/work-execution';

import { confirmFromStdin } from './hosts.js';
import type { CliIo } from './index.js';

const USAGE =
  'Usage: fleet-v2 --state-dir <path> state db shadow attempts | state db verify attempts | ' +
  'state db switch attempts [--yes] | state db rollback attempts [--yes]\n';
const ARGS_MAX = 4;
const ARG_MAX_BYTES = 128;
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

/** Why the comparison did not cover both sides, or `undefined` when it did. */
function incompleteReason(result: Compared): string | undefined {
  if (result.fileMissing) return 'file-missing';
  return result.shadowErrorLines === null ? 'shadow-errors-unreadable' : undefined;
}

async function verify(io: CliIo, stateDir: string): Promise<number> {
  const result = await compareAttemptStores(stateDir);
  if (!result.ok) return refused(io, 'verify', result.reason);
  io.stdout(report(result));
  const gap = incompleteReason(result);
  if (gap !== undefined) {
    io.stderr(`state db verify: incomplete (${gap})\n`);
    return 1;
  }
  // A switch refuses on these even when both sides are equal.
  if (result.shadowErrorLines !== 0) return refused(io, 'verify', 'shadow-errors-present');
  const differences = result.differing.count + result.onlyInFile.count + result.onlyInDatabase.count;
  return differences === 0 ? 0 : 1;
}

async function switchStore(io: CliIo, stateDir: string): Promise<number> {
  const result = await switchAttemptStoreToDatabase(stateDir);
  if (!result.ok) return refused(io, 'switch', result.reason);
  const backup = result.backupName === null ? 'no file to back up' : 'file backed up';
  io.stdout(
    `state db switch: attempts in the database, ${result.records} records, ` +
      `generation ${result.generation.slice(0, 8)}, ${backup}\n`,
  );
  return 0;
}

async function rollback(io: CliIo, stateDir: string): Promise<number> {
  const result = await rollbackAttemptStoreToFile(stateDir);
  if (!result.ok) return refused(io, 'rollback', result.reason);
  io.stdout(`state db rollback: attempts in attempts.json, ${result.records} records\n`);
  return 0;
}

interface Request {
  readonly action: string;
  readonly run: (io: CliIo, stateDir: string) => Promise<number>;
  /** The question to answer before `run`, or `undefined` when none is asked. */
  readonly question?: string;
}

const SWITCH_QUESTION = 'state db switch attempts: make the state database hold the attempt records? [y/N]';
const ROLLBACK_QUESTION = 'state db rollback attempts: write the attempt records back to attempts.json? [y/N]';

/** Every accepted argument list, keyed by its JSON form so that no word can stand for two. */
const REQUESTS: ReadonlyMap<string, Request> = new Map(
  (
    [
      [['shadow', 'attempts'], { action: 'shadow', run: shadow }],
      [['verify', 'attempts'], { action: 'verify', run: verify }],
      [['switch', 'attempts'], { action: 'switch', run: switchStore, question: SWITCH_QUESTION }],
      [['switch', 'attempts', '--yes'], { action: 'switch', run: switchStore }],
      [['rollback', 'attempts'], { action: 'rollback', run: rollback, question: ROLLBACK_QUESTION }],
      [['rollback', 'attempts', '--yes'], { action: 'rollback', run: rollback }],
    ] satisfies [string[], Request][]
  ).map(([words, request]) => [JSON.stringify(words), request]),
);

function decode(argv: unknown): Request | undefined {
  if (!Array.isArray(argv) || argv.length > ARGS_MAX) return undefined;
  const bounded = argv.every((word) => typeof word === 'string' && Buffer.byteLength(word) <= ARG_MAX_BYTES);
  return bounded ? REQUESTS.get(JSON.stringify(argv)) : undefined;
}

/** Only a `true` answer goes on; a confirmation that fails counts as no. */
async function accepted(confirm: (question: string) => Promise<boolean>, question: string): Promise<boolean> {
  try {
    return (await confirm(question)) === true;
  } catch {
    return false;
  }
}

export async function stateDbCommand(
  argv: readonly string[],
  io: CliIo,
  stateDir: string,
  options: { readonly confirm?: (question: string) => Promise<boolean> } = {},
): Promise<number> {
  const request = decode(argv);
  if (request === undefined) {
    io.stderr(USAGE);
    return 2;
  }
  const { action, question, run } = request;
  if (question !== undefined && !(await accepted(options.confirm ?? confirmFromStdin(io), question))) {
    io.stderr(`state db ${action}: declined\n`);
    return 1;
  }
  return run(io, stateDir);
}
