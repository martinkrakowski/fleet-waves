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

/**
 * Deny-by-default for programs that run another program or a command line (reason class: the shell-run refusal).
 * This is a screen against pasted shell strings and launcher chains, not a sandbox: argv[0] stays allow-by-default,
 * and interpreters such as `node --eval` and package scripts still run arbitrary code by design.
 */
const SHELL_BASENAMES: readonly string[] = [
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'ash', 'hush', 'rbash',
  'mksh', 'yash', 'posh', 'oksh', 'sash', 'elvish', 'nu', 'xonsh', 'pwsh',
];

/** Tier A: refused outright as argv[0] (or as the program after a launcher), whatever their arguments. */
const DENIED_BASENAMES: readonly string[] = [
  'script', 'watch', 'xargs', 'find', 'parallel',
  'su', 'sudo', 'doas', 'runuser', 'chroot', 'setpriv', 'unshare', 'nsenter',
  'ssh', 'rsh', 'flock', 'time', 'strace', 'ltrace', 'busybox', 'toybox', 'expect', 'tclsh',
  'command', 'exec', 'builtin', 'unbuffer',
  'perl', 'ruby', 'awk', 'gawk', 'mawk', 'nawk', 'sed', 'php', 'lua', 'make', 'git', 'tar', 'rsync',
  'npx', 'bunx', 'docker',
];
const DENIED_PATTERNS: readonly RegExp[] = [/^python[0-9.]*$/, /^pypy[0-9.]*$/];

/** Tier C: prefix launchers; each may only be followed by its known options and then a program word that passes. */
const LAUNCHER_BASENAMES: readonly string[] = [
  'env', 'nice', 'ionice', 'timeout', 'nohup', 'stdbuf', 'setsid', 'chrt', 'taskset', 'corepack',
];

const PACKAGE_MANAGERS: readonly string[] = ['yarn', 'npm', 'pnpm'];

/** A program word after a launcher: no quote, escape, expansion or metacharacter can appear in it. */
const PROGRAM_WORD = /^[A-Za-z0-9_./@+-]+$/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const INTEGER = /^-?[0-9]+$/;

function basenameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

type LauncherParser = (words: readonly string[]) => number;

const at = (words: readonly string[], index: number): string => words[index] as string;

/** Each parser returns the index just past the launcher's own options, or -1 for an option shape it does not know. */
const parseEnv: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length && ENV_ASSIGNMENT.test(at(words, index))) {
    index += 1;
  }
  return index;
};

const parseNice: LauncherParser = (words) => {
  if (words.length > 1 && at(words, 1) === '-n' && words.length > 2 && INTEGER.test(at(words, 2))) {
    return 3;
  }
  return words.length > 1 && /^-[0-9]+$/.test(at(words, 1)) ? 2 : 1;
};

const parseIonice: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length) {
    if ((at(words, index) === '-c' || at(words, index) === '-n') && index + 1 < words.length && /^[0-9]+$/.test(at(words, index + 1))) {
      index += 2;
    } else if (at(words, index) === '-t') {
      index += 1;
    } else {
      break;
    }
  }
  return index;
};

const parseTimeout: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length && at(words, index).startsWith('-')) {
    const word = at(words, index);
    if ((word === '-s' || word === '-k') && index + 1 < words.length && /^[A-Za-z0-9.]+$/.test(at(words, index + 1))) {
      index += 2;
    } else if (/^--(?:signal|kill-after)=[A-Za-z0-9.]+$/.test(word) || /^--(?:preserve-status|foreground|verbose)$/.test(word) || word === '-v') {
      index += 1;
    } else {
      return -1;
    }
  }
  return index < words.length && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(at(words, index)) ? index + 1 : -1;
};

const parseStdbuf: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length && at(words, index).startsWith('-')) {
    if (/^-[ioe][LB0-9KMG]+$/.test(at(words, index))) {
      index += 1;
    } else if (/^-[ioe]$/.test(at(words, index)) && index + 1 < words.length && /^[LB0-9KMG]+$/.test(at(words, index + 1))) {
      index += 2;
    } else {
      return -1;
    }
  }
  return index;
};

const parseSetsid: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length && /^-[cfw]$/.test(at(words, index))) {
    index += 1;
  }
  return index;
};

const parseChrt: LauncherParser = (words) => {
  let index = 1;
  while (index < words.length && /^-[bfiorRv]$/.test(at(words, index))) {
    index += 1;
  }
  return index < words.length && /^[0-9]+$/.test(at(words, index)) ? index + 1 : -1;
};

const parseTaskset: LauncherParser = (words) => {
  const index = words.length > 1 && at(words, 1) === '-c' ? 2 : 1;
  return index < words.length && /^[0-9a-fA-Fx,-]+$/.test(at(words, index)) ? index + 1 : -1;
};

const LAUNCHER_PARSERS: Readonly<Record<string, LauncherParser>> = {
  env: parseEnv, nice: parseNice, ionice: parseIonice, timeout: parseTimeout, stdbuf: parseStdbuf,
  setsid: parseSetsid, chrt: parseChrt, taskset: parseTaskset,
};

/**
 * Index of the program word in a launcher's words (words[0] is the launcher), parsing only the option shapes above;
 * any other word starting with `-` returns -1 (refuse), as does a launcher with no program.
 */
function programIndexAfterLauncher(words: readonly string[]): number {
  const parse = LAUNCHER_PARSERS[basenameOf(words[0] as string)];
  const index = parse === undefined ? 1 : parse(words);
  if (index === -1 || index >= words.length || at(words, index).startsWith('-')) {
    return -1;
  }
  return index;
}

/** Names an allow-list env assignment may not set: they change which program, shell or library a gate runs. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const ENV_DENIED_NAME = /^(?:PATH|NODE_OPTIONS|SHELL|BASH_ENV|ENV|LD_.*|DYLD_.*|NPM_CONFIG_.*|YARN_.*|COREPACK_.*)$/;

function strictEnvAssignment(word: string): boolean {
  if (!ENV_ASSIGNMENT.test(word)) {
    return false;
  }
  const name = word.slice(0, word.indexOf('='));
  return ENV_NAME.test(name) && !ENV_DENIED_NAME.test(name);
}

/**
 * yarn/npm/pnpm: refuse `exec`/`dlx` anywhere in the arguments, `-c`/`--call` among the leading options, and a
 * subcommand or script named `create` or `env` (`yarn create` is a dlx alias; `npm run env` runs `env` with the
 * passthrough arguments).
 */
function packageManagerRunsCommand(words: readonly string[]): boolean {
  const names: string[] = [];
  let leading = true;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] as string;
    if (word === 'exec' || word === 'dlx') {
      return true;
    }
    if (leading && (word === '-c' || word === '--call' || word.startsWith('--call='))) {
      return true;
    }
    if (!word.startsWith('-')) {
      leading = false;
      names.push(word);
    }
  }
  const script = names[0] === 'run' || names[0] === 'run-script' ? names[1] : names[0];
  return names[0] === 'create' || script === 'create' || script === 'env';
}

/** Second layer: true when a program with its words is a shell, a denied program, or a launcher chain that ends in one. */
function denyListRefuses(words: readonly string[]): boolean {
  const name = basenameOf(words[0] as string);
  if (SHELL_BASENAMES.indexOf(name) !== -1 || DENIED_BASENAMES.indexOf(name) !== -1) {
    return true;
  }
  if (DENIED_PATTERNS.some((pattern) => pattern.test(name))) {
    return true;
  }
  if (PACKAGE_MANAGERS.indexOf(name) !== -1) {
    return packageManagerRunsCommand(words);
  }
  if (LAUNCHER_BASENAMES.indexOf(name) === -1) {
    return false;
  }
  return launcherRunsShell(words);
}

/**
 * True when a launcher chain is refused. Layer one: the launcher's options must match its table and the next word must
 * be a plain program word that itself passes (recursively). Layer two: no word carries `$` or a backtick, and no word,
 * once quotes, backslashes, whitespace, `=` and shell metacharacters (`; & | < > ( )` newline) split it, names a shell.
 */
function launcherRunsShell(words: readonly string[]): boolean {
  if (words.slice(1).some((word) => word.includes('$') || word.includes('`'))) {
    return true;
  }
  const programAt = programIndexAfterLauncher(words);
  if (programAt === -1) {
    return true;
  }
  if (!PROGRAM_WORD.test(words[programAt] as string)) {
    return true;
  }
  for (let index = 1; index < words.length; index += 1) {
    for (const token of (words[index] as string).split(/[\s'"`\\=;&|<>()]+/)) {
      if (token !== '' && SHELL_BASENAMES.indexOf(basenameOf(token)) !== -1) {
        return true;
      }
    }
  }
  return denyListRefuses(words.slice(programAt));
}

const SEMVER_SUFFIX = /^(yarn|npm|pnpm)(?:@[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)?$/;
const NPM_SUBCOMMANDS: readonly string[] = ['run', 'run-script', 'test', 'ci'];
const DURATION = /^[0-9]+(?:\.[0-9]+)?[smhd]?$/;
const SIGNAL = /^[A-Za-z0-9]+$/;

/** Strict option words of the three allowed launchers; returns the program index, or -1 when anything else appears. */
function strictLauncherProgramIndex(words: readonly string[]): number {
  const launcher = basenameOf(words[0] as string);
  const at = (index: number): string => words[index] as string;
  let index = 1;
  if (launcher === 'env') {
    while (index < words.length && strictEnvAssignment(at(index))) {
      index += 1;
    }
  } else if (launcher === 'nice') {
    if (index < words.length && at(index) === '-n') {
      if (index + 1 >= words.length || !INTEGER.test(at(index + 1))) {
        return -1;
      }
      index += 2;
    }
  } else {
    let sawDuration = false;
    while (index < words.length && !sawDuration) {
      const word = at(index);
      if (word === '-s' && index + 1 < words.length && SIGNAL.test(at(index + 1))) {
        index += 2;
      } else if (word === '-k' && index + 1 < words.length && DURATION.test(at(index + 1))) {
        index += 2;
      } else if (/^--signal=[A-Za-z0-9]+$/.test(word) || /^--kill-after=[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(word)) {
        index += 1;
      } else if (DURATION.test(word)) {
        sawDuration = true;
        index += 1;
      } else {
        return -1;
      }
    }
    if (!sawDuration) {
      return -1;
    }
  }
  if (index >= words.length || !PROGRAM_WORD.test(at(index)) || at(index).startsWith('-')) {
    return -1;
  }
  return index;
}

/**
 * Primary check (allow-list): argv[0] must be corepack, yarn, node, npm, pnpm or turbo (run/test only), or env/nice/timeout with strict
 * options followed, recursively, by an allowed program. Everything else is refused; `sh` is handled by the caller
 * only in the opted-in test-script shape. A project needing another program needs a profile allow entry (not built).
 */
function allowListAccepts(words: readonly string[]): boolean {
  const name = basenameOf(words[0] as string);
  switch (name) {
    case 'node':
      return true;
    case 'yarn':
      return !packageManagerRunsCommand(words);
    case 'turbo':
      return words.length >= 2 && (words[1] === 'run' || words[1] === 'test');
    case 'npm':
    case 'pnpm':
      return (
        words.length >= 2 &&
        NPM_SUBCOMMANDS.indexOf(words[1] as string) !== -1 &&
        !words.includes('--') &&
        !packageManagerRunsCommand(words)
      );
    case 'corepack': {
      const manager = words[1];
      const match = manager === undefined ? null : SEMVER_SUFFIX.exec(manager);
      if (match === null) {
        return false;
      }
      return allowListAccepts([match[1] as string, ...words.slice(2)]);
    }
    case 'env':
    case 'nice':
    case 'timeout': {
      const programAt = strictLauncherProgramIndex(words);
      return programAt !== -1 && allowListAccepts(words.slice(programAt));
    }
    default:
      return false;
  }
}

/** True when a command is refused: the allow-list does not accept it, or the deny-list second layer matches. */
function wordsRunShell(words: readonly string[]): boolean {
  return denyListRefuses(words) || !allowListAccepts(words);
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
    (SHELL_BASENAMES.indexOf(lastSegment) === -1 && wordsRunShell(argv as string[]))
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
