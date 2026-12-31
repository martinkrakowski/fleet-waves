/**
 * The full test command of this platform's own repository as groups that run side by side, each behind a
 * gate slot of its own, on a large host. CI splits `yarn test` the same way (`scripts/test-groups.mjs`).
 *
 * One command first puts the stored build output back; no suite may read that output meanwhile. Each group
 * then runs its test tasks alone (`--only`), so that none of them writes build output under the others.
 * With `--only` turbo's cache key of a test task no longer covers the packages it depends on, so a stored
 * pass could be an old one: a group never reads the cache and never writes to it (`--force --no-cache`).
 *
 * The groups are jobs of the declared command: their results become one result, which passes only when the
 * restore and every group passed.
 */
import type { GatePredicateResult } from '../../application/ports/out/GatePredicatePort.out-port.js';
import { FIRST_TEST_PART_JOB, endsBeforeReadOnlySuites, isWholeTestCommandOfSecondPhase } from '../../domain/gate-phases.js';
import type { GateCommand } from '../../domain/value-objects/AcceptanceSpec.vo.js';

const RESTORE_COMMAND: GateCommand = { argv: ['yarn', 'turbo', 'run', 'build'] };

/** The two slowest workspaces alone; the rest is an exclusion, so a new workspace is in it without an edit. */
export const TEST_GROUP_FILTERS: readonly (readonly string[])[] = [
  ['--filter=@fleet/work-execution'],
  ['--filter=@fleet/cli'],
  ['--filter=!@fleet/work-execution', '--filter=!@fleet/cli'],
];

const GROUP_COMMANDS: readonly GateCommand[] = TEST_GROUP_FILTERS.map((filters) => ({
  argv: ['yarn', 'turbo', 'run', 'test', '--only', '--force', '--no-cache', ...filters],
}));

/** One job of a gate: a declared command, or a part of the full test command. */
export interface GateEntry {
  readonly command: GateCommand;
  /** The job number. */
  readonly index: number;
  /** The position of the declared command this job belongs to. */
  readonly declared: number;
  /** Whether it must pass before the other jobs start. */
  readonly isStatic: boolean;
}

/** Whether a job puts the build output into this checkout: a pass recorded elsewhere cannot stand in for it. */
export function restoresBuildOutput(command: GateCommand): boolean {
  return command === RESTORE_COMMAND;
}

/**
 * The jobs of a command list. The full test command is split when `maySplit`, unless this gate already
 * started it whole; a gate that already started a part goes on in parts, whatever `maySplit` says now.
 */
export function gateEntries(
  commands: readonly GateCommand[],
  isStatic: (command: GateCommand) => boolean,
  maySplit: boolean,
  isStarted: (index: number) => boolean,
): readonly GateEntry[] {
  const testIndex = commands.findIndex((command) => command.coverage === undefined && isWholeTestCommandOfSecondPhase(command, commands));
  const parts = [RESTORE_COMMAND, ...GROUP_COMMANDS].map((command, offset) => ({
    command,
    index: FIRST_TEST_PART_JOB + offset,
    declared: testIndex,
    isStatic: offset === 0,
  }));
  const splits = testIndex !== -1 && !isStarted(testIndex) && (maySplit || parts.some(({ index }) => isStarted(index)));
  return commands.flatMap((command, index): GateEntry[] => {
    if (!splits) {
      return [{ command, index, declared: index, isStatic: isStatic(command) || endsBeforeReadOnlySuites(command, commands) }];
    }
    // The other commands of the second phase read the checkout only, so they wait for the restore alone.
    return index === testIndex ? parts : [{ command, index, declared: index, isStatic: false }];
  });
}

/** The one result of a declared command whose parts gave `results`: the restore first, then the groups. */
export function mergedTestResult(name: string, results: readonly GatePredicateResult[]): GatePredicateResult {
  const [restore, ...groups] = results;
  if (restore === undefined || groups.length !== GROUP_COMMANDS.length) {
    return { name, kind: 'command', verdict: 'unknown', exitCode: null, durationMs: 0, detail: 'a test group has no result' };
  }
  const durationMs = restore.durationMs + Math.max(...groups.map((group) => group.durationMs));
  const failed = results.filter((result) => result.verdict === 'fail');
  const changed = results.find((result) => result.cause === 'git-folder-changed');
  if (changed !== undefined) {
    return { ...changed, name, durationMs };
  }
  const decisive =
    failed[0] ??
    results.find((result) => result.verdict === 'unknown') ??
    results.find((result) => result.verdict !== 'pass') ??
    restore;
  if (failed.length === 0) {
    return { ...decisive, name, durationMs };
  }
  const failingFiles = [...new Set(failed.flatMap((result) => result.failingFiles ?? []))];
  return {
    ...decisive,
    name,
    durationMs,
    failingFiles,
    failingFile: failingFiles[0] ?? null,
    ...(failed.some((result) => result.failingFilesTruncated === true) ? { failingFilesTruncated: true as const } : {}),
  };
}
