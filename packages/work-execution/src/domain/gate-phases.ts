// Unit GATEPHASE1: the pure two-phase split of a conducted gate command list.
/**
 * A conducted gate runs the frozen acceptance commands. Most of the wall
 * time is the slow tail (the full test suites, the shell tests, the e2e
 * scenarios and the duplication scan), and a review that fails makes that
 * time wasted. This module owns the typed classification of one command
 * argv into a phase and the plan that splits a command list:
 *
 * - `fast`: build, typecheck, lint, lint:arch and the cheap repository
 *   checks. They run before review, exactly as the single gate did.
 * - `slow`: `yarn test`, `yarn test:bin`, `yarn test:e2e` and the duplication
 *   scan. They run only after the reviews pass, before the pull request.
 *
 * Fail safe: an argv with no classification is `fast` (it keeps running
 * before review, as it always did), and a list with no `slow` command, or
 * with nothing left for phase one, keeps today's single phase.
 *
 * When the slow suites are taken from CI (`slowInCi`), `slow` holds exactly the
 * suites CI's `gate` runs whole (`CI_COVERED_SUITE_ARGV`); every other command,
 * the duplication scan included, is `fast` and stays on the lane host. Everything
 * here is pure: no I/O, no process access, no environment reads.
 */

import {
  CI_PARITY_GATE_ARGV,
  gateArgvEquals,
  invokesPackageScript,
  isCiOrderedGateCommandList,
} from './ci-gate-parity.js';
import type { GateCommand } from './value-objects/AcceptanceSpec.vo.js';

export type GatePhase = 'fast' | 'slow';

/** The phase a gate request asks for: one phase, or the whole gate (`all`). */
export type GatePhaseRequest = GatePhase | 'all';

/** Root package scripts that are unconditionally slow: the shell tests and the e2e scenarios. */
const SLOW_PACKAGE_SCRIPTS: readonly string[] = ['test:bin', 'test:e2e'];

/** Package runners whose direct `test` script may name test files. */
const DIRECT_PACKAGE_RUNNERS: readonly string[] = ['yarn', 'npm', 'pnpm', 'bun'];

/** A test file argument: no glob, a non-empty stem and a recognised test extension. */
const TEST_FILE_ARGUMENT = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const GLOB_CHARACTERS = /[*?[\]{}]/;

/** Repository check scripts that are slow: the duplication scan over the lane's own changes. */
const SLOW_NODE_SCRIPTS: readonly string[] = ['scripts/check-duplication.mjs'];

/** Root package scripts that are fast. */
const FAST_PACKAGE_SCRIPTS: readonly string[] = [
  'build',
  'typecheck',
  'lint',
  'lint:arch',
  'sync:check',
  'check:model-family-fixtures',
];

/** Repository check scripts that are fast. */
const FAST_NODE_SCRIPTS: readonly string[] = [
  'scripts/check-turbo-env.mjs',
  'scripts/check-hostile-input-ratchet.mjs',
  'scripts/check-matcherless-expect.mjs',
];

function isOptionValue(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !value.startsWith('-');
}

interface PackageScriptInvocation {
  readonly script: string;
  readonly args: readonly string[];
}

/**
 * The direct package-runner script invocation and its trailing arguments, or
 * null when argv is not a direct runner. Accepts an optional `corepack` front,
 * optional `workspace <pkg>` or `--cwd <dir>` / `--cwd=<dir>`, and an optional
 * `run` before the script name.
 */
function packageScriptInvocation(argv: readonly string[]): PackageScriptInvocation | null {
  let cursor = argv[0] === 'corepack' && DIRECT_PACKAGE_RUNNERS.includes(argv[1] ?? '') ? 1 : 0;
  if (!DIRECT_PACKAGE_RUNNERS.includes(argv[cursor] ?? '')) {
    return null;
  }
  cursor += 1;
  for (;;) {
    if (argv[cursor] === 'workspace' && isOptionValue(argv[cursor + 1])) {
      cursor += 2;
      continue;
    }
    if (argv[cursor] === '--cwd' && isOptionValue(argv[cursor + 1])) {
      cursor += 2;
      continue;
    }
    if (argv[cursor]?.startsWith('--cwd=') && isOptionValue(argv[cursor]?.slice(6))) {
      cursor += 1;
      continue;
    }
    break;
  }
  if (argv[cursor] === 'run') {
    cursor += 1;
  }
  const script = argv[cursor];
  return script === undefined ? null : { script, args: argv.slice(cursor + 1) };
}

function isNamedTestFileArgument(arg: string): boolean {
  return !arg.startsWith('-') && !GLOB_CHARACTERS.test(arg) && TEST_FILE_ARGUMENT.test(arg);
}

/** A direct `test` invocation is fast only when every trailing argument names a test file. */
function namedTestFilesPhase(args: readonly string[]): GatePhase {
  const files = args[0] === '--' ? args.slice(1) : args;
  const allNamedTestFiles = files.length > 0 && files.every(isNamedTestFileArgument);
  return allNamedTestFiles ? 'fast' : 'slow';
}

/**
 * The phase of one command argv, or `undefined` when it has no
 * classification. A `yarn test` with named test files is fast; a suite with no
 * files or with flags, globs, directories or other arguments is slow. A `node`
 * script is matched by its script path (argument 1); extra arguments (such as
 * the gate's `--base`) do not change the class.
 */
export function classifyGateCommandPhase(argv: readonly string[]): GatePhase | undefined {
  if (argv[0] === 'node' && typeof argv[1] === 'string') {
    if (SLOW_NODE_SCRIPTS.includes(argv[1])) return 'slow';
    if (FAST_NODE_SCRIPTS.includes(argv[1])) return 'fast';
    return undefined;
  }
  const invocation = packageScriptInvocation(argv);
  if (invocation !== null) {
    if (SLOW_PACKAGE_SCRIPTS.includes(invocation.script)) return 'slow';
    if (invocation.script === 'test') return namedTestFilesPhase(invocation.args);
  }
  // Any remaining package-runner chain that runs `test` (such as `turbo test`) is a whole suite.
  if (invokesPackageScript(argv, 'test')) return 'slow';
  if (FAST_PACKAGE_SCRIPTS.some((script) => invokesPackageScript(argv, script))) return 'fast';
  return undefined;
}

export type GatePhasePlan =
  | { readonly kind: 'single' }
  | {
      readonly kind: 'two-phase';
      /** Indexes into the command list, ascending: run before review. */
      readonly fast: readonly number[];
      /** Indexes into the command list, ascending: run after the reviews pass. */
      readonly slow: readonly number[];
    };

export const SINGLE_GATE_PHASE_PLAN: GatePhasePlan = Object.freeze({ kind: 'single' });

/**
 * The suites CI's required `gate` runs whole at the pull request's head (`.github/workflows/gate.yml`: jobs
 * `build-test` and `tests`, `shell`, `e2e`). An argv with any other argument is not the whole suite.
 */
export const CI_COVERED_SUITE_ARGV: readonly (readonly string[])[] = [
  ['yarn', 'test'],
  ['yarn', 'test:bin'],
  ['yarn', 'test:e2e'],
];

export function isCiCoveredSuite(argv: readonly string[]): boolean {
  return CI_COVERED_SUITE_ARGV.some((suite) => gateArgvEquals(argv, suite));
}

/**
 * The plan for one command list. Two-phase only when at least one command is
 * classified `slow` and at least one command stays in phase one; an
 * unclassified command stays in phase one. Any other list is single-phase.
 * With `slowInCi` only the suites CI covers are slow.
 */
export function planGatePhases(commands: readonly GateCommand[], slowInCi = false): GatePhasePlan {
  const fast: number[] = [];
  const slow: number[] = [];
  commands.forEach((command, index) => {
    if (slowInCi ? isCiCoveredSuite(command.argv) : classifyGateCommandPhase(command.argv) === 'slow') {
      slow.push(index);
    } else {
      fast.push(index);
    }
  });
  if (slow.length === 0 || fast.length === 0) {
    return SINGLE_GATE_PHASE_PLAN;
  }
  return { kind: 'two-phase', fast, slow };
}

/** The command indexes one phase covers; every index when the plan is single or the request is `all`. */
export function gatePhaseIndexes(
  plan: GatePhasePlan,
  commandCount: number,
  phase: GatePhaseRequest,
): readonly number[] {
  if (plan.kind === 'single' || phase === 'all') {
    return Array.from({ length: commandCount }, (_, index) => index);
  }
  return phase === 'fast' ? plan.fast : plan.slow;
}

/**
 * The CI-parity commands of each phase, in CI's own order. A phase request
 * carries only its own commands, so the ordered (sequential) treatment of the
 * whole parity set must also apply to each half: `yarn build` still completes
 * before typecheck, lint and lint:arch start.
 */
export const CI_PARITY_FAST_ARGV: readonly (readonly string[])[] = CI_PARITY_GATE_ARGV.filter(
  (argv) => classifyGateCommandPhase(argv) !== 'slow',
);
export const CI_PARITY_SLOW_ARGV: readonly (readonly string[])[] = CI_PARITY_GATE_ARGV.filter(
  (argv) => classifyGateCommandPhase(argv) === 'slow',
);
/** The fast phase when the slow suites are taken from CI: every parity command CI does not run as a whole suite. */
export const CI_PARITY_LOCAL_ARGV: readonly (readonly string[])[] = CI_PARITY_GATE_ARGV.filter(
  (argv) => !isCiCoveredSuite(argv),
);

/** Whether a command list is CI-ordered as a whole or as one phase of the parity set. */
export function isCiOrderedGatePhaseCommandList(commands: readonly GateCommand[]): boolean {
  return (
    isCiOrderedGateCommandList(commands) ||
    [CI_PARITY_FAST_ARGV, CI_PARITY_SLOW_ARGV, CI_PARITY_LOCAL_ARGV].some(
      (set) =>
        commands.length >= set.length &&
        set.every((argv, index) => gateArgvEquals(commands[index].argv, argv)),
    )
  );
}

/** The suites of the second phase that only read the build output, so they may run beside each other. */
const READ_ONLY_SUITE_ARGV: readonly (readonly string[])[] = [
  ['yarn', 'test:bin'],
  ['yarn', 'test:e2e'],
];

/** Whether the list is exactly the slow half of the parity set: the build ended in the phase before it. */
function isSecondPhase(commands: readonly GateCommand[]): boolean {
  return (
    commands.length === CI_PARITY_SLOW_ARGV.length &&
    CI_PARITY_SLOW_ARGV.every((argv, index) => gateArgvEquals(commands[index].argv, argv))
  );
}

/** Whether a command list must run strictly one after another: every CI-ordered list except the bare second phase. */
export function gateCommandsKeepOrder(commands: readonly GateCommand[]): boolean {
  return isCiOrderedGatePhaseCommandList(commands) && !isSecondPhase(commands);
}

/**
 * Whether a command of the second phase must end before the read-only suites start. `yarn test` puts stored
 * build output back into the checkout when it starts, so no other suite may read that output meanwhile.
 * False for every other command list.
 */
export function endsBeforeReadOnlySuites(command: GateCommand, commands: readonly GateCommand[]): boolean {
  return isSecondPhase(commands) && !READ_ONLY_SUITE_ARGV.some((argv) => gateArgvEquals(command.argv, argv));
}

/** First job number of the parts of a split `yarn test`: above every command index, below the retry step of 100. */
export const FIRST_TEST_PART_JOB = 50;

/** Whether a command is the full `yarn test` of a list that is exactly the second phase. */
export function isWholeTestCommandOfSecondPhase(command: GateCommand, commands: readonly GateCommand[]): boolean {
  return isSecondPhase(commands) && gateArgvEquals(command.argv, ['yarn', 'test']);
}
