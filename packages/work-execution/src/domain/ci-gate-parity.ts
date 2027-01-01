// Unit GATE1: the pure CI-parity conducted gate command set.
/**
 * CI's required `gate` job passes only when `build-test`, `sync`, `shell` and
 * `e2e` all succeed. A conducted lane gate must run the same checks, so this
 * module owns the canonical ordered command set and the pure augmentation
 * that brings a brief's frozen `acceptanceSpec` (and its 1:1
 * `acceptanceChecks`) up to it. Everything here is pure data and pure
 * functions: no I/O, no process access, no environment reads.
 *
 * Every command is a fixed argv whose `argv[0]` is a program the
 * `AcceptanceSpec` shell-basename guard accepts (`yarn`, `node`); the CI
 * shell-invoked checks are exposed as root `package.json` scripts
 * (`check:model-family-fixtures`, `check:turbo-env`, `test:e2e`) so they can
 * be frozen as `['yarn', '<script>']` without ever naming a shell.
 */

import { sameRepository, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import { AcceptanceSpec, MAX_GATE_COMMANDS } from './value-objects/AcceptanceSpec.vo.js';
import type { AcceptanceSpecOptions, GateCommand } from './value-objects/AcceptanceSpec.vo.js';

/**
 * The canonical ordered CI-parity gate commands, in CI's own order: the
 * build-test job's pre-build checks, then build, typecheck, lint, lint:arch,
 * the sync job's sync:check, the build-test job's full test, the shell job's
 * test:bin, and the e2e job's test:e2e. `yarn test` is the full `turbo test`
 * — a filtered `--filter=...` variant is upgraded to it, never kept.
 */
export const BASE_SCOPED_GATE_SCRIPTS: readonly string[] = [
  'scripts/check-duplication.mjs',
  'scripts/check-matcherless-expect.mjs',
];

/**
 * Whether one argv is exactly a base-scoped gate script with no arguments: the gate appends
 * `--base <the lane's base commit>` when it runs it, so the check covers only the lane's own
 * changes. Any other argv (including one that already carries arguments) is left untouched.
 */
export function isBaseScopedGateCommand(argv: readonly string[]): boolean {
  return argv.length === 2 && argv[0] === 'node' && BASE_SCOPED_GATE_SCRIPTS.includes(argv[1]);
}

export const CI_PARITY_GATE_ARGV: readonly (readonly string[])[] = [
  ['yarn', 'check:model-family-fixtures'],
  ['node', 'scripts/check-turbo-env.mjs'],
  ['node', 'scripts/check-hostile-input-ratchet.mjs'],
  // SonarCloud-gate parity at round 0: duplicated-lines density of the new code and
  // matcherless `expect(x)` calls, both over the lane's own changes since its base commit.
  ['node', 'scripts/check-duplication.mjs'],
  ['node', 'scripts/check-matcherless-expect.mjs'],
  ['yarn', 'build'],
  ['yarn', 'typecheck'],
  ['yarn', 'lint'],
  ['yarn', 'lint:arch'],
  ['yarn', 'sync:check'],
  ['yarn', 'test'],
  ['yarn', 'test:bin'],
  ['yarn', 'test:e2e'],
];

/**
 * The gate set frozen into runs started before the two Sonar-parity commands were added. A run's
 * frozen spec is never rewritten, so its gate must keep CI-ordered (sequential) treatment; only
 * runs frozen after the change carry the current set.
 */
export const CI_PARITY_GATE_ARGV_V1: readonly (readonly string[])[] = CI_PARITY_GATE_ARGV.filter(
  (argv) => !isBaseScopedGateCommand(argv),
);

/** The fixed refusal when the parity set cannot fit under the command cap. */
export const CI_PARITY_LIMIT_REASON =
  'acceptanceSpec commands would exceed the ' +
  String(MAX_GATE_COMMANDS) +
  '-command limit once the CI-parity gate commands are included';

/**
 * Whether a project's repository is this platform's own: the CI-parity set
 * names scripts that exist only in this repository, so any other project's
 * conducted gate keeps its declared commands. `sameRepository` decides which
 * spellings and which earlier name are that repository.
 */
const PLATFORM_REPOSITORY = 'martinkrakowski/fleet-waves';

export function isPlatformRepository(repository: string): boolean {
  return sameRepository(repository, PLATFORM_REPOSITORY);
}

/** Byte-identical argv comparison, order-sensitive. */
export function gateArgvEquals(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/** Package-runner tokens that may be followed by a package script name. */
const PACKAGE_RUNNER_TOKENS: readonly string[] = ['yarn', 'npm', 'pnpm', 'bun', 'npx', 'turbo', 'corepack'];

/**
 * The index of the package-script position in one argv, or -1 when argv[0]
 * (or argv[1] behind a `corepack` front) is not a package runner. The script
 * follows the runner directly, optionally through `run`; a script name
 * anywhere else in the argv is an argument of another command, never the
 * script.
 */
function packageScriptIndex(argv: readonly string[]): number {
  let runnerIndex = 0;
  if (argv[0] === 'corepack' && PACKAGE_RUNNER_TOKENS.includes(argv[1] ?? '')) {
    runnerIndex = 1;
  }
  if (!PACKAGE_RUNNER_TOKENS.includes(argv[runnerIndex] ?? '')) {
    return -1;
  }
  return argv[runnerIndex + 1] === 'run' ? runnerIndex + 2 : runnerIndex + 1;
}

/**
 * Whether one argv invokes the named package script at the script position.
 * The script may sit behind a chain of package runners — e.g.
 * `yarn turbo run test` runs the `turbo` package script, which itself is a
 * runner taking `run test` — so the position is walked through nested runner
 * tokens (each with an optional `run`) until a terminal script token.
 */
export function invokesPackageScript(argv: readonly string[], script: string): boolean {
  let index = packageScriptIndex(argv);
  if (index < 0) {
    return false;
  }
  while (index < argv.length) {
    const token = argv[index] ?? '';
    if (token === script) {
      return true;
    }
    if (!PACKAGE_RUNNER_TOKENS.includes(token)) {
      return false;
    }
    // The token is a nested package runner (e.g. `yarn turbo …`): the script
    // follows it, optionally through `run`.
    index += 1;
    if (argv[index] === 'run') {
      index += 1;
    }
  }
  return false;
}

/**
 * The root package-runner scripts a conducted gate already runs through the
 * CI-parity set (or through the install the gate's host performs before it):
 * any brief command invoking one of these at root scope is a duplicate.
 */
const CI_PARITY_COVERED_ROOT_SCRIPTS: readonly string[] = [
  'install',
  'build',
  'typecheck',
  'lint',
  'lint:arch',
  'sync:check',
  'test',
  'test:bin',
  'test:e2e',
  'check:model-family-fixtures',
];

/**
 * The workspace scripts the parity set already covers for every workspace:
 * the root build, typecheck, lint and lint:arch run the same checks a
 * per-workspace invocation would, so a `yarn workspace <pkg> <script>` form
 * of these is a duplicate too. Workspace `test` is NOT covered: the parity
 * set runs the full suite, and a targeted workspace test stays.
 */
const CI_PARITY_COVERED_WORKSPACE_SCRIPTS: readonly string[] = [
  'install',
  'build',
  'typecheck',
  'lint',
  'lint:arch',
];

/**
 * Whether one argv is a bare package-runner install: `yarn` or
 * `corepack yarn` carrying only flags — or nothing at all — which is an
 * implicit install the gate's host already performed. A `yarn run` /
 * `corepack yarn run` form is an explicit script runner, never an install.
 */
function isBareInstallCommand(argv: readonly string[]): boolean {
  let runnerIndex = 0;
  if (argv[0] === 'corepack' && argv[1] === 'yarn') {
    runnerIndex = 1;
  }
  if (argv[runnerIndex] !== 'yarn') {
    return false;
  }
  const rest = argv.slice(runnerIndex + 1);
  // `run` is an explicit script runner, never an install form: a bare
  // `yarn run` (or `corepack yarn run`) — with or without flags after it —
  // stays uncovered, so an uncovered brief command is never dropped here.
  return rest.length === 0 || rest.every((token) => token.startsWith('-'));
}

/**
 * The index of the workspace script one argv invokes through
 * `yarn workspace <pkg> [run] <script>` (or the `corepack yarn` form), or -1
 * when argv is not such a workspace command.
 */
function workspaceScriptIndex(argv: readonly string[]): number {
  let runnerIndex = 0;
  if (argv[0] === 'corepack' && argv[1] === 'yarn') {
    runnerIndex = 1;
  }
  if (argv[runnerIndex] !== 'yarn' || argv[runnerIndex + 1] !== 'workspace') {
    return -1;
  }
  const pkg = argv[runnerIndex + 2];
  if (pkg === undefined || pkg.startsWith('-')) {
    return -1;
  }
  let scriptIndex = runnerIndex + 3;
  if (argv[scriptIndex] === 'run') {
    scriptIndex += 1;
  }
  return scriptIndex;
}

/**
 * The workspace script one argv invokes through
 * `yarn workspace <pkg> [run] <script>` (or the `corepack yarn` form), or
 * `null` when argv is not such a workspace command.
 */
function invokedWorkspaceScript(argv: readonly string[]): string | null {
  const scriptIndex = workspaceScriptIndex(argv);
  return scriptIndex < 0 ? null : argv[scriptIndex] ?? null;
}

/** A named test file: a `.test` or `.spec` file with a JavaScript or TypeScript extension. */
const NAMED_TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * The named test files of a `yarn workspace <pkg> [run] test ...` command, or
 * an empty list when argv names no such command. A named test file is an
 * argument after `test` that is not an option and names a test file; every
 * other argument (a flag, a folder, a whole-suite selector, the value of
 * `--exclude`) names none.
 */
export function workspaceTestFiles(argv: readonly string[]): readonly string[] {
  const scriptIndex = workspaceScriptIndex(argv);
  if (scriptIndex < 0 || argv[scriptIndex] !== 'test') {
    return [];
  }
  return argv
    .slice(scriptIndex + 1)
    .filter((arg, index, rest) => rest[index - 1] !== '--exclude' && !arg.startsWith('-') && NAMED_TEST_FILE.test(arg));
}

/**
 * A test file named by its repository path (`packages/<name>/…` or
 * `apps/<name>/…`, optionally behind `./`): the runner reads the file from
 * the package folder, where that path names no file. The path must start
 * with it, so a folder named `packages` deeper in a path inside the package
 * stays a path inside the package. The capture is the path inside the
 * package, the one the runner can read.
 */
const REPOSITORY_TEST_PATH = /^(?:\.\/)?(?:packages|apps)\/[^/]+\/(.+)$/;

/** The longest refusal reason the start of a run keeps; a longer reason ends after its fixed words. */
const MAX_REASON_CHARACTERS = 200;

/**
 * The path inside the package a named test file names when it is written as a
 * repository path, or null when the path is not one.
 */
function packageRelativeTestPath(path: string): string | null {
  return REPOSITORY_TEST_PATH.exec(path)?.[1] ?? null;
}

/**
 * The refusal reason for a command that names its test file by its repository
 * path: the command's number and the path that works inside the package. The
 * whole reason must fit the length the start of a run keeps; one that does not
 * ends after its fixed words.
 */
function repositoryPathReason(commandNumber: number, insidePath: string): string {
  const head = 'acceptanceSpec command ' + String(commandNumber) + ' names a test file by its repository path';
  const whole = head + '; use ' + insidePath;
  return whole.length > MAX_REASON_CHARACTERS ? head : whole;
}

/**
 * The refusal reason for a command list that names a test file by its
 * repository path, or null when no command does. The command number counts
 * the commands of the list from 1.
 */
function repositoryPathRefusal(commands: readonly GateCommand[]): string | null {
  for (let index = 0; index < commands.length; index += 1) {
    for (const path of workspaceTestFiles(commands[index].argv)) {
      const insidePath = packageRelativeTestPath(path);
      if (insidePath !== null) {
        return repositoryPathReason(index + 1, insidePath);
      }
    }
  }
  return null;
}

/**
 * Whether a brief command is already covered by the CI-parity gate set: it
 * invokes one of the covered root scripts through any package runner
 * (`yarn build`, `yarn run build`, `corepack yarn build`, `turbo build`, …),
 * is a bare install (`yarn`, `corepack yarn --frozen-lockfile`), or invokes
 * one of the covered scripts per-workspace (`yarn workspace <pkg> build`).
 * A targeted workspace test command and any custom `node` or script command
 * are never covered.
 */
export function isCoveredByCiParity(argv: readonly string[]): boolean {
  if (CI_PARITY_COVERED_ROOT_SCRIPTS.some((script) => invokesPackageScript(argv, script))) {
    return true;
  }
  if (isBareInstallCommand(argv)) {
    return true;
  }
  const workspaceScript = invokedWorkspaceScript(argv);
  return workspaceScript !== null && CI_PARITY_COVERED_WORKSPACE_SCRIPTS.includes(workspaceScript);
}

/**
 * A test command narrowed by a `--filter` argument (`yarn test --filter=…`,
 * `turbo test --filter=…`, `yarn turbo run test --filter=…`): CI's
 * build-test job always runs the full `turbo test`, so a conducted gate
 * never accepts the narrow variant.
 */
export function isFilteredTestCommand(argv: readonly string[]): boolean {
  return invokesPackageScript(argv, 'test') && argv.some((entry) => typeof entry === 'string' && entry.startsWith('--filter'));
}

/**
 * Whether a command list opens with the whole CI-parity set in its canonical
 * order (the required commands first, any additional commands after). Such a
 * list is CI-ordered: `yarn build` completes before typecheck, lint,
 * lint:arch, sync:check, test, test:bin and test:e2e run, so the gate must
 * run it sequentially even when the host declares more than one slot.
 */
export function isCiOrderedGateCommandList(commands: readonly GateCommand[]): boolean {
  return [CI_PARITY_GATE_ARGV, CI_PARITY_GATE_ARGV_V1].some(
    (set) =>
      commands.length >= set.length && set.every((argv, index) => gateArgvEquals(commands[index].argv, argv)),
  );
}

export interface CiGateParityInput {
  /** The untyped `acceptanceSpec` a brief request carries. */
  readonly acceptanceSpec: unknown;
  /** The optional `acceptanceChecks` the brief request carries. */
  readonly acceptanceChecks?: readonly string[];
}

export type CiGateParityResult =
  | {
      readonly ok: true;
      /** The validated, augmented spec as plain props (fresh arrays). */
      readonly spec: ReturnType<AcceptanceSpec['toJSON']>;
      /** The checks rebuilt 1:1 with the augmented commands, when declared. */
      readonly acceptanceChecks?: readonly string[];
      /** Whether the augmentation changed anything. */
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * The keys a hostile input may carry to pollute prototypes. `snapshotPlainData`
 * deliberately accepts them as own keys (its output objects are
 * `Object.create(null)` and each key is re-added with `defineProperty`, so the
 * snapshot itself is safe), which is why the parity gate checks the snapshot
 * for them itself and refuses closed.
 */
const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * Whether any object reachable in a plain snapshot carries one of the
 * prototype-polluting keys as an own key. The snapshot is frozen plain data
 * produced by `snapshotPlainData`, so the walk reads only own enumerable
 * keys of plain records and dense arrays, bounded by the snapshot's limits.
 */
function containsPrototypePollutingKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(containsPrototypePollutingKey);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => PROTOTYPE_POLLUTING_KEYS.includes(key))) {
    return true;
  }
  return Object.values(record).some(containsPrototypePollutingKey);
}

/**
 * The fixed refusal when the snapshot carries a prototype-polluting key. The
 * key names are fixed above, so the reason never echoes input text.
 */
export const PROTOTYPE_POLLUTING_REASON =
  'acceptanceSpec input carries a prototype-polluting key (__proto__, constructor or prototype)';

const CHECK_NAME_PREFIX = 'ci-gate ';

/**
 * Validate and augment a brief's acceptance spec so every CI-parity gate
 * command is present, in the canonical order, deduplicating identical argv
 * entries, upgrading a filtered `test` command to the full `yarn test`, and
 * refusing when the merged list would exceed `MAX_GATE_COMMANDS`. A command
 * that names a test file by its repository path is refused before the merge,
 * with the path that works inside the package. When `acceptanceChecks` is
 * declared it is rebuilt to name one check per augmented command, in order,
 * keeping each declared name on its own command and generating distinct
 * `ci-gate <argv>` names for the inserted ones.
 *
 * Pure: the untrusted `input` is read once through `snapshotPlainData`
 * (with the caller-supplied `isProxy` detector, defaulting to one that
 * detects nothing for pure callers) and `AcceptanceSpec.create` does the
 * validation; neither throws.
 */
export function applyCiGateParity(
  input: CiGateParityInput,
  isProxy: IsProxy = () => false,
  specOptions?: AcceptanceSpecOptions,
): CiGateParityResult {
  // Read the untrusted input ONCE, before touching `acceptanceSpec` or
  // `acceptanceChecks`: the snapshot deep-copies plain data and refuses any
  // Proxy, accessor, sparse array, hostile key or bound overflow up front.
  const snapshot = snapshotPlainData(input, isProxy);
  if (
    !snapshot.ok ||
    typeof snapshot.value !== 'object' ||
    snapshot.value === null ||
    Array.isArray(snapshot.value)
  ) {
    return {
      ok: false,
      reason: snapshot.ok
        ? 'acceptanceSpec input is not a plain record'
        : 'acceptanceSpec input is not plain data: ' + snapshot.reason,
    };
  }
  const plain = snapshot.value as CiGateParityInput;
  // `snapshotPlainData` accepts prototype-polluting keys as own keys (its
  // output is prototype-free and `defineProperty`-built), so the gate refuses
  // them here, before any value is read into the spec.
  if (containsPrototypePollutingKey(snapshot.value)) {
    return { ok: false, reason: PROTOTYPE_POLLUTING_REASON };
  }
  const created = AcceptanceSpec.create(plain.acceptanceSpec, specOptions);
  if (!created.success || created.value === undefined) {
    return { ok: false, reason: created.error?.message ?? 'acceptanceSpec is invalid' };
  }
  const original = created.value.getCommands();

  // KF-13a: declared acceptance checks must be non-empty distinct strings
  // naming one check per command, in order. The same rules as the prepare's
  // own validation, applied to the input before any augmentation.
  const declaredChecks = plain.acceptanceChecks;
  if (
    declaredChecks !== undefined &&
    (!Array.isArray(declaredChecks) ||
      declaredChecks.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))
  ) {
    return { ok: false, reason: 'acceptanceChecks must name one check per acceptanceSpec command, in order' };
  }
  if (
    declaredChecks !== undefined &&
    new Set(declaredChecks.map((entry) => entry.trim())).size !== declaredChecks.length
  ) {
    return { ok: false, reason: 'acceptanceChecks must be distinct names' };
  }
  if (declaredChecks !== undefined && declaredChecks.length > 0 && declaredChecks.length !== original.length) {
    return { ok: false, reason: 'acceptanceChecks must name one check per acceptanceSpec command, in order' };
  }

  // A workspace test command that names its test file by the repository path
  // proves nothing: the runner reads the file from the package folder, where
  // that path names no file. The refusal comes before the merge, so nothing is
  // registered, and it names the path that works inside the package.
  const repositoryPath = repositoryPathRefusal(original);
  if (repositoryPath !== null) {
    return { ok: false, reason: repositoryPath };
  }

  const byArgv = new Map<string, number>();
  original.forEach((command, index) => {
    const key = command.argv.join('\u0000');
    if (!byArgv.has(key)) {
      byArgv.set(key, index);
    }
  });

  const merged: { readonly command: GateCommand; readonly source: number | null }[] = [];
  const mergedKeys = new Set<string>();
  const usedSources = new Set<number>();
  for (const argv of CI_PARITY_GATE_ARGV) {
    const key = argv.join('\u0000');
    const source = byArgv.get(key);
    if (source !== undefined) {
      merged.push({ command: original[source], source });
      usedSources.add(source);
    } else {
      merged.push({ command: { argv }, source: null });
    }
    mergedKeys.add(key);
  }
  for (let index = 0; index < original.length; index += 1) {
    if (usedSources.has(index)) {
      continue;
    }
    const command = original[index];
    // A filtered test command is upgraded away: the required full `yarn test`
    // above covers it, and the narrow variant never runs on a conducted gate.
    // A command already covered by the parity set through another runner form
    // (`yarn run build`, `corepack yarn build`, `turbo build`, a bare
    // `yarn` install, `yarn workspace <pkg> build`, …) is dropped for the
    // same reason: it would run the same checks a second time.
    if (isFilteredTestCommand(command.argv) || isCoveredByCiParity(command.argv)) {
      continue;
    }
    const key = command.argv.join('\u0000');
    if (mergedKeys.has(key)) {
      continue;
    }
    if (merged.length >= MAX_GATE_COMMANDS) {
      return { ok: false, reason: CI_PARITY_LIMIT_REASON };
    }
    merged.push({ command, source: index });
    mergedKeys.add(key);
  }

  const commands: GateCommand[] = merged.map((entry) => entry.command);
  const changed =
    commands.length !== original.length ||
    commands.some((command, index) => !gateArgvEquals(command.argv, original[index].argv));

  let acceptanceChecks: readonly string[] | undefined;
  if (declaredChecks !== undefined && declaredChecks.length > 0) {
    const taken = new Set<string>();
    const rebuilt: string[] = [];
    // KF-13a fix: names must follow merged-command order — a declared name
    // sits on its own command's index, a generated name on an inserted
    // command's index — so receipt recording pairs each name with its own
    // check's result.
    for (const entry of merged) {
      if (entry.source !== null) {
        const name = declaredChecks[entry.source];
        rebuilt.push(name);
        taken.add(name);
        continue;
      }
      const base = CHECK_NAME_PREFIX + entry.command.argv.join(' ');
      let candidate = base;
      let suffix = 2;
      while (taken.has(candidate)) {
        candidate = base + ' (' + String(suffix) + ')';
        suffix += 1;
      }
      rebuilt.push(candidate);
      taken.add(candidate);
    }
    acceptanceChecks = rebuilt;
  }

  const rebuilt = AcceptanceSpec.create({ commitRequired: true, diffCheck: true, commands }, specOptions);
  if (!rebuilt.success || rebuilt.value === undefined) {
    // Unreachable for commands that came from a validated spec plus the fixed
    // parity argv; refuse closed rather than freeze anything unvalidated.
    return { ok: false, reason: rebuilt.error?.message ?? 'acceptanceSpec is invalid' };
  }
  return { ok: true, spec: rebuilt.value.toJSON(), acceptanceChecks, changed };
}
