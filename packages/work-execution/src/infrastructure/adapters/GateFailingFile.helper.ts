/**
 * PT1a: the repo-relative file a failing gate command names, read from its
 * output. The output itself never leaves this function: only a screened path
 * does (no absolute path, no `..`, bounded, secret-free), or null when no
 * file could be determined. Recognised shapes, in this order:
 *
 *  1. vitest: ` FAIL  <path> > suite > test`, or ` FAIL  |<project>| <path> > ...` in a workspace with projects;
 *  2. vitest stack frames: ` ❯ <path>:<line>:<col>`;
 *  3. tsc: `<path>(<line>,<col>): error TS...`;
 *  4. eslint (stylish): a bare `<path>` header line followed by `  <l>:<c>  error ...`;
 *  5. the shell test runner (`scripts/test-bin.sh` running files side by side), for a command that runs `test:bin`:
 *     `test-bin: FAILED tests/<name>.test.sh (exit <n>)`, where `<n>` is a test's own failure. When any file of the run
 *     failed in another way, the run names no file at all.
 *
 * A workspace test or typecheck prints paths relative to the workspace, so a
 * path is made repo-relative with the workspace directory, read from the
 * turbo line prefix (`@fleet/<name>:<task>: `) or the command's own
 * `workspace @fleet/<name>` argument. An absolute path is made relative to the
 * worktree when it lies inside it, and is refused otherwise. A candidate that
 * fails the screen is skipped and the next is tried. Pure: no I/O, never throws.
 */

import { screenFailingFile } from '@fleet/evidence-and-acceptance';
import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

import { invokesPackageScript } from '../../domain/ci-gate-parity.js';

/** Output beyond this many characters is not scanned (the cap bounds the work). */
const SCAN_LIMIT_CHARS = 1_000_000;

/** Terminal colour sequences, stripped before matching. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

const EXT = '(?:[cm]?[jt]sx?|json|mjs|cjs)';
const VITEST_FAIL = new RegExp(`^\\s*FAIL\\s+(?:\\|[^|\\s]{1,100}\\|\\s+)?(\\S+\\.${EXT})(?:\\s|$)`);
const VITEST_FRAME = new RegExp(`^\\s*[❯>]\\s+(\\S+\\.${EXT}):\\d+(?::\\d+)?`);
const TSC_ERROR = new RegExp(`^(\\S+\\.${EXT})\\(\\d+,\\d+\\):\\s+error\\s+TS\\d+`);
const ESLINT_HEADER = new RegExp(`^(\\S+\\.${EXT})\\s*$`);
/** Any report of the shell test runner that a file failed, and the one form that is a test's own failure. */
const SHELL_TEST_REPORT = /^test-bin: FAILED /;
const SHELL_TEST_FAILED = /^test-bin: FAILED (tests\/[^/\s]+\.test\.sh) \(exit ([1-9]\d{0,2})\)\s*$/;
/** Exit codes that are no test result: a wait limit (75), a time limit (124, 125) and a command that cannot run (126, 127). */
const NO_RESULT_EXITS: ReadonlySet<number> = new Set([75, 124, 125, 126, 127]);
const ESLINT_ROW = /^\s+\d+:\d+\s+(?:error|warning)\s/;
/** A turbo log prefix: `@fleet/<name>:<task>: `. */
const TURBO_PREFIX = /^(@fleet\/[a-z0-9-]+):[a-z0-9:_-]+:\s?/;

/** The workspaces that live under `apps/`; every other `@fleet/<name>` is under `packages/`. */
const APP_WORKSPACES: ReadonlySet<string> = new Set(['api', 'cli', 'hostd', 'mcp', 'web']);

function isSecretShaped(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
}

/** The repo directory of an `@fleet/<name>` workspace, or null for any other name. */
function workspaceDirOf(packageName: string): string | null {
  const match = /^@fleet\/([a-z0-9-]+)$/.exec(packageName);
  if (match === null) {
    return null;
  }
  const name = match[1] as string;
  return (APP_WORKSPACES.has(name) ? 'apps/' : 'packages/') + name;
}

/**
 * The workspace a command runs in, from its `workspace <name>` argument, or null when it names none. In this
 * platform's own repository the root `test:e2e` script runs in `apps/cli`; elsewhere nothing is known about it.
 */
function commandWorkspaceDir(argv: unknown, platformRepository: boolean): string | null {
  if (!Array.isArray(argv)) {
    return null;
  }
  if (platformRepository && invokesPackageScript(argv, 'test:e2e')) {
    return 'apps/cli';
  }
  const at = argv.indexOf('workspace');
  const name: unknown = at === -1 ? undefined : argv[at + 1];
  return typeof name === 'string' ? workspaceDirOf(name) : null;
}

/** The repo-relative candidate: relative to the worktree when inside it, then under the workspace directory. */
function resolveCandidate(candidate: string, worktreePath: string, workspaceDir: string | null): string {
  const root = worktreePath.endsWith('/') ? worktreePath : worktreePath + '/';
  const relative = worktreePath !== '' && candidate.startsWith(root) ? candidate.slice(root.length) : candidate;
  if (
    workspaceDir === null ||
    relative.startsWith('/') ||
    relative.startsWith('packages/') ||
    relative.startsWith('apps/')
  ) {
    return relative;
  }
  return workspaceDir + '/' + relative;
}

interface OutputLine {
  readonly text: string;
  readonly workspaceDir: string | null;
}

function linesOf(text: string, defaultDir: string | null): OutputLine[] {
  return text.split(/\r?\n/).map((raw) => {
    const prefix = TURBO_PREFIX.exec(raw);
    if (prefix === null) {
      return { text: raw, workspaceDir: defaultDir };
    }
    return { text: raw.slice(prefix[0].length), workspaceDir: workspaceDirOf(prefix[1] as string) ?? defaultDir };
  });
}

interface FailingFileRule {
  readonly pattern: RegExp;
  readonly followedBy?: RegExp;
}

const FAILING_FILE_RULES: readonly FailingFileRule[] = [
  { pattern: VITEST_FAIL },
  { pattern: VITEST_FRAME },
  { pattern: TSC_ERROR },
  { pattern: ESLINT_HEADER, followedBy: ESLINT_ROW },
];
const SHELL_TEST_RULES: readonly FailingFileRule[] = [...FAILING_FILE_RULES, { pattern: SHELL_TEST_FAILED }];

/**
 * Output order is the contract: each line is read once, and the first rule that names a file on it wins. Answers
 * whether a line that reports a failure (any rule but a stack frame) named a file the screen refused.
 */
function collectScreened(
  found: string[],
  lines: readonly OutputLine[],
  worktreePath: string,
  rules: readonly FailingFileRule[],
): boolean {
  let unplaced = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as OutputLine;
    for (const rule of rules) {
      const match = rule.pattern.exec(line.text);
      if (match === null || match[1] === undefined) {
        continue;
      }
      if (rule.followedBy !== undefined && !rule.followedBy.test(lines[index + 1]?.text ?? '')) {
        continue;
      }
      const screened = screenFailingFile(resolveCandidate(match[1], worktreePath, line.workspaceDir));
      if (screened === null || isSecretShaped(screened)) {
        unplaced ||= rule.pattern !== VITEST_FRAME;
      } else if (!found.includes(screened)) {
        found.push(screened);
      }
      break;
    }
  }
  return unplaced;
}

/** Whether the shell test runner reports a file that failed otherwise than by its own test: killed, or without a result. */
function hasShellFaultReport(lines: readonly OutputLine[]): boolean {
  return lines.some(({ text }) => {
    if (!SHELL_TEST_REPORT.test(text)) {
      return false;
    }
    const exit = Number(SHELL_TEST_FAILED.exec(text)?.[2] ?? Number.NaN);
    // From 128 on a signal ended the test. A line of any other form gives NaN, which is a fault too.
    return !(exit < 128) || NO_RESULT_EXITS.has(exit);
  });
}

export interface FailingFiles {
  readonly files: readonly string[];
  /**
   * `files` is incomplete: a reported failure named a file that could not be made a repo-relative path, or the
   * output was longer than what is scanned.
   */
  readonly unplaced: boolean;
}

/** Every distinct screened failing file named by `stdout` and `stderr` of the command `argv`, first-seen order. */
export function readFailingFiles(
  stdout: unknown,
  stderr: unknown,
  worktreePath: unknown,
  argv?: unknown,
  platformRepository = false,
): FailingFiles {
  // Malformed inputs are refused, not tolerated: a non-string stream, a
  // non-string worktree path or a non-array argv stops extraction outright,
  // even when the remaining inputs look valid, so a partial call can never
  // report a path it half-understood.
  if (
    typeof stdout !== 'string' ||
    typeof stderr !== 'string' ||
    typeof worktreePath !== 'string' ||
    !Array.isArray(argv)
  ) {
    return { files: [], unplaced: false };
  }
  try {
    const output = stdout + '\n' + stderr;
    const text = output.slice(0, SCAN_LIMIT_CHARS).replace(ANSI, '');
    const lines = linesOf(text, commandWorkspaceDir(argv, platformRepository));
    const found: string[] = [];
    const shellTests = invokesPackageScript(argv, 'test:bin');
    if (shellTests && hasShellFaultReport(lines)) {
      return { files: [], unplaced: false };
    }
    const unplaced = collectScreened(found, lines, worktreePath, shellTests ? SHELL_TEST_RULES : FAILING_FILE_RULES);
    // Without any file the failure is unknown already; with one, the part that was cut off may name another.
    const cut = found.length > 0 && output.length > SCAN_LIMIT_CHARS;
    return { files: found, unplaced: unplaced || cut };
  } catch {
    return { files: [], unplaced: false };
  }
}

/** The files of {@link readFailingFiles}; `[]` when none. */
export function extractFailingFiles(
  stdout: unknown,
  stderr: unknown,
  worktreePath: unknown,
  argv?: unknown,
  platformRepository = false,
): readonly string[] {
  return readFailingFiles(stdout, stderr, worktreePath, argv, platformRepository).files;
}

/** The first screened failing file named by `stdout` and `stderr` of the command `argv`, or null. */
export function extractFailingFile(
  stdout: unknown,
  stderr: unknown,
  worktreePath: unknown,
  argv?: unknown,
  platformRepository = false,
): string | null {
  return extractFailingFiles(stdout, stderr, worktreePath, argv, platformRepository)[0] ?? null;
}
