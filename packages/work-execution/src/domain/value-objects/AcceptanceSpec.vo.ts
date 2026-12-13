// @generated value-object stub — refined for migration step 2.
/**
 * AcceptanceSpec is the gate a lane must pass, frozen into the brief manifest
 * and covered by its digest: a commit since the base, a clean lane diff check,
 * and fixed argv commands, each optionally declaring the coverage it must
 * show. Each command is an argv array; no shell string.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

export type GateCoverageReader = 'vitest-summary' | 'hexagen-lint-json' | 'eslint-json';
export type GateCoverageUnitKind = 'tests' | 'files' | 'checks';

/** Mirrors evidence-and-acceptance's COVERAGE_READER_UNIT_KINDS (V2a); S2b adds a parity test. */
export const GATE_COVERAGE_READER_UNIT_KINDS: Readonly<Record<GateCoverageReader, GateCoverageUnitKind>> = {
  'vitest-summary': 'tests',
  'hexagen-lint-json': 'files',
  'eslint-json': 'files',
};

export interface GateCommandCoverage {
  readonly reader: GateCoverageReader;
  readonly unitKind: GateCoverageUnitKind;
  readonly minUnits: number;
}

export interface GateCommand {
  readonly argv: readonly string[];
  readonly coverage?: GateCommandCoverage;
}

export interface AcceptanceSpecProps {
  readonly commitRequired: true;
  readonly diffCheck: true;
  readonly commands: readonly GateCommand[];
}

/**
 * The name a command predicate carries in results and journals: its position
 * and its argv joined, cut to 120 characters. An argv with secret-shaped text
 * (before or after the cut) is never echoed: the name says it was withheld.
 * The gate adapter and the gate use case share this one function so the names
 * they compare always agree.
 */
export function gateCommandPredicateName(argv: readonly string[], index: number): string {
  const prefix = 'command ' + String(index + 1) + ': ';
  const joined = argv.join(' ');
  const cut = (prefix + joined).slice(0, 120);
  const shaped = (text: string): boolean =>
    containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
  if (shaped(joined) || shaped(cut)) {
    return prefix + '[argv withheld: secret-shaped text]';
  }
  return cut;
}

export const MAX_GATE_COMMANDS = 20;
export const MAX_GATE_ARGV_ENTRIES = 64;
export const MAX_GATE_ARG_CHARACTERS = 4096;

/** Guards against a pasted shell string (word splitting), not a sandbox: env, interpreters with -c/-e and package scripts still reach a shell. */
const SHELL_BASENAMES: readonly string[] = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'ash', 'hush', 'rbash'];

/** Programs that execute another program named later in argv; a shell named after one is still a shell run. */
const LAUNCHER_BASENAMES: readonly string[] = [
  'env', 'nice', 'ionice', 'timeout', 'nohup', 'stdbuf', 'xargs', 'busybox', 'setsid', 'chrt', 'taskset',
  'unbuffer', 'script', 'sudo', 'doas', 'su', 'command', 'exec', 'builtin', 'flock', 'time', 'watch', 'chroot',
  'unshare', 'nsenter', 'runuser', 'setpriv', 'strace', 'ltrace', 'find', 'parallel',
];

function basenameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * An `env` word list (words[0] is env) is allowed only as zero or more NAME=VALUE words and then a program: any word
 * starting with `-` is refused, so no env option in any spelling or abbreviation (`-S`, `--split=...`, `-i`, `--`)
 * gets through. The program that follows is checked by the same rules.
 */
function envRunsShell(words: readonly string[]): boolean {
  let index = 1;
  while (index < words.length && ENV_ASSIGNMENT.test(words[index] as string)) {
    index += 1;
  }
  if (index >= words.length) {
    return false;
  }
  const program = words[index] as string;
  if (program.startsWith('-')) {
    return true;
  }
  return wordsRunShell(words.slice(index));
}

/** True when a program with its words runs a shell directly, or through launchers, under the rules above. */
function wordsRunShell(words: readonly string[]): boolean {
  const name = basenameOf(words[0] as string);
  if (SHELL_BASENAMES.indexOf(name) !== -1) {
    return true;
  }
  if (LAUNCHER_BASENAMES.indexOf(name) === -1) {
    return false;
  }
  return launcherRunsShell(words);
}

/**
 * True when a launcher's words name a shell once quotes and backslashes are dropped and the word is split on
 * whitespace, quotes, backslashes and `=` (so `'sh`, `"sh"`, `sh\` and `--x=sh` all count), when any word carries a
 * `$` or a backtick (no variable or command expansion), or when an `env` inside it breaks the env rule.
 */
function launcherRunsShell(words: readonly string[]): boolean {
  if (words.slice(1).some((word) => word.includes('$') || word.includes('`'))) {
    return true;
  }
  if (basenameOf(words[0] as string) === 'env') {
    if (envRunsShell(words)) {
      return true;
    }
  } else {
    const envAt = words.findIndex((word, position) => position > 0 && basenameOf(word) === 'env');
    if (envAt !== -1 && envRunsShell(words.slice(envAt))) {
      return true;
    }
  }
  for (let index = 1; index < words.length; index += 1) {
    for (const token of (words[index] as string).split(/[\s'"`\\=]+/)) {
      if (token !== '' && SHELL_BASENAMES.indexOf(basenameOf(token)) !== -1) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The one shell-run shape a project may opt into (profile runner capability `shellTestRunner`):
 * exactly `sh <tests/...test.sh>` with no further argument. Every path segment starts with a letter, digit,
 * underscore or hyphen, so `..`, a leading `/` or `-` (`-c`, `-s`) and shell metacharacters cannot match.
 */
const SHELL_TEST_SCRIPT = /^tests\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.test\.sh$/;

export function isShellTestRunnerArgv(argv: readonly string[]): boolean {
  return argv.length === 2 && argv[0] === 'sh' && SHELL_TEST_SCRIPT.test(argv[1] as string);
}

export interface AcceptanceSpecOptions {
  /** Default false. Set only from the project profile's installation-side runner capability, never from a brief or manifest. */
  readonly shellTestRunner?: boolean;
}

export const ACCEPTANCE_SHELL_STRING_TAIL = 'looks like a shell string; give each argument its own argv entry';
export const ACCEPTANCE_SHELL_RUN_TAIL = 'must not run a shell';

/** True exactly for the two fixed, value-free shell rejections of a command. */
export function isAcceptanceSpecShellError(message: string): boolean {
  return message.endsWith(ACCEPTANCE_SHELL_STRING_TAIL) || message.endsWith(ACCEPTANCE_SHELL_RUN_TAIL);
}

function coverageError(value: unknown, n: number): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `AcceptanceSpec command ${n} coverage must be { reader, unitKind, minUnits }`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3 || keys.indexOf('reader') === -1 || keys.indexOf('unitKind') === -1 || keys.indexOf('minUnits') === -1) {
    return `AcceptanceSpec command ${n} coverage must be { reader, unitKind, minUnits }`;
  }
  const reader = record.reader;
  if (
    typeof reader !== 'string' ||
    !Object.prototype.hasOwnProperty.call(GATE_COVERAGE_READER_UNIT_KINDS, reader)
  ) {
    return `AcceptanceSpec command ${n} names an unknown coverage reader`;
  }
  if (record.unitKind !== GATE_COVERAGE_READER_UNIT_KINDS[reader as GateCoverageReader]) {
    return `AcceptanceSpec command ${n} coverage unitKind does not match its reader`;
  }
  const minUnits = record.minUnits;
  if (typeof minUnits !== 'number' || !Number.isSafeInteger(minUnits) || minUnits < 1) {
    return `AcceptanceSpec command ${n} coverage minUnits must be a whole number of at least 1`;
  }
  return null;
}

function commandError(value: unknown, n: number, shellTestRunner: boolean): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `AcceptanceSpec command ${n} must be an object with argv and optional coverage`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
    const key = keys[keyIndex];
    if (key !== 'argv' && key !== 'coverage') {
      return `AcceptanceSpec command ${n} has an unknown key: ${key}`;
    }
  }
  const argv = record.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_GATE_ARGV_ENTRIES) {
    return `AcceptanceSpec command ${n} argv must hold 1 to 64 strings`;
  }
  for (let entryIndex = 0; entryIndex < argv.length; entryIndex += 1) {
    const entry = argv[entryIndex];
    if (
      typeof entry !== 'string' ||
      entry.length > MAX_GATE_ARG_CHARACTERS ||
      entry.includes(String.fromCodePoint(0))
    ) {
      return `AcceptanceSpec command ${n} argv entries must be strings of at most 4096 characters without NUL`;
    }
  }
  const program = argv[0] as string;
  if (program === '' || program !== program.trim() || program.startsWith('-')) {
    return `AcceptanceSpec command ${n} argv[0] must name a program`;
  }
  const shellTestShape = shellTestRunner && isShellTestRunnerArgv(argv as string[]);
  if (argv.length === 1 && program.includes(' ')) {
    return `AcceptanceSpec command ${n} ${ACCEPTANCE_SHELL_STRING_TAIL}`;
  }
  const lastSegment = basenameOf(program);
  if (
    (SHELL_BASENAMES.indexOf(lastSegment) !== -1 && !shellTestShape) ||
    (LAUNCHER_BASENAMES.indexOf(lastSegment) !== -1 && launcherRunsShell(argv as string[]))
  ) {
    return `AcceptanceSpec command ${n} ${ACCEPTANCE_SHELL_RUN_TAIL}`;
  }
  if (record.coverage !== undefined) {
    return coverageError(record.coverage, n);
  }
  return null;
}

export class AcceptanceSpec {
  private constructor(private readonly props: AcceptanceSpecProps) {}

  /** Validates untyped input (CLI and stored manifests); never throws. */
  static create(input: unknown, options?: AcceptanceSpecOptions): { success: boolean; value?: AcceptanceSpec; error?: Error } {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { success: false, error: new Error('AcceptanceSpec must be an object') };
    }
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
      const key = keys[keyIndex];
      if (key !== 'commitRequired' && key !== 'diffCheck' && key !== 'commands') {
        return { success: false, error: new Error(`AcceptanceSpec has an unknown key: ${key}`) };
      }
    }
    if (record.commitRequired !== true) {
      return { success: false, error: new Error('AcceptanceSpec requires commitRequired: true') };
    }
    if (record.diffCheck !== true) {
      return { success: false, error: new Error('AcceptanceSpec requires diffCheck: true') };
    }
    if (!Array.isArray(record.commands) || record.commands.length < 1 || record.commands.length > MAX_GATE_COMMANDS) {
      return { success: false, error: new Error('AcceptanceSpec requires 1 to 20 commands') };
    }
    const commands: GateCommand[] = [];
    for (let index = 0; index < record.commands.length; index += 1) {
      const n = index + 1;
      const error = commandError(record.commands[index], n, options?.shellTestRunner === true);
      if (error !== null) {
        return { success: false, error: new Error(error) };
      }
      const rawCommand = record.commands[index] as Record<string, unknown>;
      const argv = [...(rawCommand.argv as string[])];
      const command: GateCommand =
        rawCommand.coverage === undefined
          ? { argv }
          : {
              argv,
              coverage: {
                reader: (rawCommand.coverage as Record<string, unknown>).reader as GateCoverageReader,
                unitKind: (rawCommand.coverage as Record<string, unknown>).unitKind as GateCoverageUnitKind,
                minUnits: (rawCommand.coverage as Record<string, unknown>).minUnits as number,
              },
            };
      commands.push(command);
    }
    const props: AcceptanceSpecProps = { commitRequired: true, diffCheck: true, commands };
    return { success: true, value: new AcceptanceSpec(props) };
  }

  getCommitRequired(): true {
    return this.props.commitRequired;
  }

  getDiffCheck(): true {
    return this.props.diffCheck;
  }

  /** Fresh copies, so a caller cannot change the validated spec through the getter. */
  getCommands(): readonly GateCommand[] {
    return this.toJSON().commands;
  }

  /** Canonical plain form: key order commitRequired, diffCheck, commands; each command argv then coverage (reader, unitKind, minUnits); fresh arrays. */
  toJSON(): AcceptanceSpecProps {
    return {
      commitRequired: this.props.commitRequired,
      diffCheck: this.props.diffCheck,
      commands: this.props.commands.map((command) => ({
        argv: [...command.argv],
        ...(command.coverage === undefined ? {} : { coverage: { ...command.coverage } }),
      })),
    };
  }

  getProps(): AcceptanceSpecProps {
    return this.toJSON();
  }

  equals(other: AcceptanceSpec): boolean {
    return JSON.stringify(this.toJSON()) === JSON.stringify(other.toJSON());
  }
}
