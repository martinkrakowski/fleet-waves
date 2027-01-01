/**
 * The `progress` command group: the read-only feature-progress view over the
 * imported lane plans. It parses its own flags, calls the composed
 * `ReadFeatureProgressUseCase` once and prints the typed result. It performs
 * no write and never calls a forge.
 */

import {
  isPlainText,
  READ_FEATURE_PROGRESS_MAX_PROJECTS,
  type FeatureProgressView,
  type ReadFeatureProgressResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import type { CliIo } from '../index.js';
import { terminalJson } from '../terminal-json.js';
import { CliUsageError } from './payload.js';

export const PROGRESS_HELP = `Usage: fleet-v2 progress [--project <id>]... [--now <iso>] [--json]

The read-only feature-progress view: the imported lane plans' feature sets
with percent done, lane counts and the plans of each set. Without --project
the ids of every registered project profile are read, the first 100 by display
name. It writes nothing and never calls a forge.

  --project <id>  only this project's rows (may be repeated, at most 100 ids)
  --now <iso>     the read instant; default is the current time
  --json          print one JSON line of the typed result

Exit codes: 0 read, 1 rejected, 2 usage error.`;

/** True when argv is exactly one help token, so help is answered before a runtime is composed. */
export function progressHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length !== 1) return false;
    const token: unknown = argv[0];
    return token === '--help' || token === '-h' || token === 'help';
  } catch {
    return false;
  }
}

interface ProgressFlags {
  readonly help: boolean;
  readonly json: boolean;
  readonly now?: string;
  readonly projects: readonly string[];
}

const SWITCHES: ReadonlySet<string> = new Set(['--json', '--help', '-h']);
const VALUE_FLAGS: ReadonlySet<string> = new Set(['--now', '--project']);

/** One decoder of the command line; an unknown option, a positional or a missing or empty value refuses. */
function parseProgressFlags(argv: readonly string[]): ProgressFlags {
  const switches = new Set<string>();
  let now: string | undefined;
  const projects: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const separator = token.indexOf('=');
    const name = separator === -1 ? token : token.slice(0, separator);
    if (SWITCHES.has(name)) {
      if (separator !== -1) {
        throw new CliUsageError(`Option ${name} takes no value`);
      }
      if (switches.has(name)) {
        throw new CliUsageError(`Option ${name} must not be specified more than once.`);
      }
      switches.add(name);
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      const value = separator === -1 ? argv[index + 1] : token.slice(separator + 1);
      if (separator === -1) {
        index += 1;
      }
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new CliUsageError(`Option ${name} requires a non-empty value`);
      }
      if (name === '--now') {
        if (now !== undefined) {
          throw new CliUsageError('Option --now must not be specified more than once.');
        }
        now = value;
      } else {
        projects.push(value);
      }
      continue;
    }
    if (token.startsWith('--')) {
      throw new CliUsageError(`Unknown option: ${name}`);
    }
    throw new CliUsageError(`Unexpected argument: ${token}`);
  }
  return {
    help: switches.has('--help') || switches.has('-h'),
    json: switches.has('--json'),
    ...(now !== undefined ? { now } : {}),
    projects,
  };
}

/** Store-supplied text reaches a terminal, so only plain text is printed. */
function printable(text: string): string {
  return isPlainText(text) ? text : '(unprintable)';
}

function progressText(progress: FeatureProgressView): string {
  const lines: string[] = [];
  if (!progress.complete) {
    const unread = progress.sources
      .filter((source) => source.status !== 'read')
      .map((source) => printable(source.source));
    lines.push(`Incomplete: not read: ${unread.length === 0 ? 'some sources' : unread.join(', ')}`);
  }
  if (progress.featureSets.length === 0) {
    lines.push('No feature sets for the selected projects.');
    return lines.join('\n');
  }
  for (const row of progress.featureSets) {
    const title = row.title === '' ? (row.featureSetId ?? 'Ungrouped') : row.title;
    const percent = row.percentDone === null ? '-' : `${row.percentDone}%`;
    const counts =
      row.counts === null
        ? ''
        : ` (merged ${row.counts.merged}, in flight ${row.counts.inFlight}, parked ${row.counts.parked}, queued ${row.counts.queued})`;
    lines.push(
      `${printable(title)}  ${printable(row.status)}  ${percent}${counts}  plans: ${row.planIds.map(printable).join(', ') || '-'}`,
    );
  }
  return lines.join('\n');
}

type DefaultProjectIds =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false };

/** All registered project profiles, the first 100 by display name; the leftovers are said on stderr. */
async function defaultProjectIds(runtime: FleetCliRuntime, io: CliIo): Promise<DefaultProjectIds> {
  let listed: Awaited<
    ReturnType<FleetCliRuntime['coordination']['listProjectProfilesReadOnly']['listProjectProfiles']>
  >;
  try {
    listed = await runtime.coordination.listProjectProfilesReadOnly.listProjectProfiles({});
  } catch {
    return { ok: false };
  }
  if (listed.outcome !== 'listed') {
    return { ok: false };
  }
  const ordered = [...listed.profiles].sort(
    (left, right) =>
      left.displayName.localeCompare(right.displayName) ||
      left.projectId.localeCompare(right.projectId),
  );
  const ids = ordered.map((profile) => profile.projectId);
  if (ids.length > READ_FEATURE_PROGRESS_MAX_PROJECTS) {
    const leftOut = ids.length - READ_FEATURE_PROGRESS_MAX_PROJECTS;
    io.stderr(
      `progress shows the first ${READ_FEATURE_PROGRESS_MAX_PROJECTS} project profiles by name; ${leftOut} were left out\n`,
    );
    return { ok: true, ids: ids.slice(0, READ_FEATURE_PROGRESS_MAX_PROJECTS) };
  }
  return { ok: true, ids };
}

/** Prints one typed result and answers its exit code: 0 for a read, 1 for a rejection. */
function printResult(result: ReadFeatureProgressResult, json: boolean, io: CliIo): number {
  if (result.outcome === 'rejected') {
    io.stdout(json ? `${terminalJson(result)}\n` : `progress was refused: ${result.reason}\n`);
    return 1;
  }
  io.stdout(`${json ? terminalJson(result) : progressText(result.progress)}\n`);
  return 0;
}

export async function progressCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
): Promise<number> {
  const flags = parseProgressFlags(argv);
  if (flags.help) {
    io.stdout(`${PROGRESS_HELP}\n`);
    return 0;
  }
  let projectIds: readonly string[];
  if (flags.projects.length > 0) {
    projectIds = flags.projects;
  } else {
    const defaults = await defaultProjectIds(runtime, io);
    if (!defaults.ok) {
      return printResult({ outcome: 'rejected', reason: 'unreadable-facts' }, flags.json, io);
    }
    projectIds = defaults.ids;
  }
  if (projectIds.length > READ_FEATURE_PROGRESS_MAX_PROJECTS) {
    throw new CliUsageError(
      `progress accepts at most ${READ_FEATURE_PROGRESS_MAX_PROJECTS} --project values`,
    );
  }
  const nowIso = flags.now ?? new Date().toISOString();
  const result = await runtime.execution.readFeatureProgress.readFeatureProgress({
    nowIso,
    projectIds,
  });
  return printResult(result, flags.json, io);
}
