/**
 * The proof commands a fix lane is told to run: the frozen commands without the
 * slow suites, plus the test files that belong to the unit. The gate and the
 * acceptance keep running the whole frozen list; only the handover text changes.
 * The slow class is the gate's own (`classifyGateCommandPhase`).
 * Pure: no I/O, no clock; never throws on typed input.
 */

import { classifyGateCommandPhase } from './gate-phases.js';
import { isRenderableHandoverPath } from './lane-run-handover.js';
import { isShellTestRunnerArgv } from './value-objects/AcceptanceSpec.vo.js';

/** At most this many test files are named; the gate runs every other one. Keeps each argv under the renderer's cap. */
export const MAX_FIX_TEST_FILES = 40;
/** Above this many touched packages the fallback checks run at the repository root. */
const MAX_FALLBACK_PACKAGES = 4;
/** The handover renderer's cap on one argv element. */
const MAX_ARGUMENT_CHARACTERS = 200;

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** This platform's end-to-end tests: run by name they skip themselves, so such a command would prove nothing. */
const SELF_SKIPPING_TEST = /^apps\/cli\/src\/__tests__\/e2e\//;
const PACKAGE_FILE = /^((?:packages|apps)\/[A-Za-z0-9_][A-Za-z0-9_.-]*)\/(.+)$/;

export interface FixProofCommandsInput {
  /** The frozen acceptance commands, in order. */
  readonly commands: readonly (readonly string[])[];
  /** The failing files the gate recorded at the failed head. */
  readonly failingFiles: readonly string[];
  /** The files the handed-over findings name. */
  readonly findingFiles: readonly string[];
  readonly ownedPaths: readonly string[];
  /** The files the lane changed since its base; null when unknown. */
  readonly changedFiles: readonly string[] | null;
  /** The files tracked at the failed head; null when unknown (no file is then dropped as absent). */
  readonly trackedFiles: readonly string[] | null;
  /** The project's shell test runner opt-in; without it no `sh tests/<name>.test.sh` command is added. */
  readonly shellTestRunner: boolean;
}

export interface FixProofCommands {
  /** Never empty when `commands` is not. */
  readonly commands: readonly (readonly string[])[];
  /** Whether a suite was left out, so the handover must say that it runs at the gate. */
  readonly suitesLeftToGate: boolean;
}

/** A package test run that names no test file (`yarn workspace <pkg> test`): a whole suite the gate does not classify. */
function isWholePackageTest(argv: readonly string[]): boolean {
  return (
    classifyGateCommandPhase(argv) === undefined &&
    argv[0] !== 'node' &&
    argv.some((entry) => entry === 'test' || entry === 'vitest') &&
    !argv.some((entry) => TEST_FILE.test(entry))
  );
}

/** The yarn front the frozen commands use, or null: without one no command can be built. */
function yarnFrontOf(commands: readonly (readonly string[])[]): readonly string[] | null {
  for (const argv of commands) {
    if (argv[0] === 'yarn') {
      return ['yarn'];
    }
    if (argv[0] === 'corepack' && argv[1] === 'yarn') {
      return ['corepack', 'yarn'];
    }
  }
  return null;
}

/** Whether a kept `yarn workspace <pkg> test <file>` command already runs this file. */
function isAlreadyNamed(kept: readonly (readonly string[])[], packageDir: string, file: string): boolean {
  const directoryName = packageDir.slice(packageDir.indexOf('/') + 1);
  return kept.some((argv) => {
    const at = argv.indexOf('workspace');
    return at !== -1 && argv[at + 1]?.split('/').pop() === directoryName && argv.includes(file);
  });
}

/** The unit's own test files, most relevant first, without duplicates, absent files or files a command cannot name. */
function unitTestFilesOf(input: FixProofCommandsInput): readonly string[] {
  const tracked = input.trackedFiles === null ? null : new Set(input.trackedFiles);
  const files = new Set([...input.failingFiles, ...input.findingFiles, ...input.ownedPaths, ...(input.changedFiles ?? [])]);
  return [...files].filter(
    (file) =>
      (TEST_FILE.test(file) || (input.shellTestRunner && isShellTestRunnerArgv(['sh', file]))) &&
      !SELF_SKIPPING_TEST.test(file) &&
      file.length <= MAX_ARGUMENT_CHARACTERS &&
      isRenderableHandoverPath(file) &&
      (tracked === null || tracked.has(file)),
  );
}

/** One command per package for the vitest files, then one per shell test. A test file outside a package is left to the gate. */
function unitTestCommandsOf(
  files: readonly string[],
  kept: readonly (readonly string[])[],
  yarn: readonly string[],
): readonly (readonly string[])[] {
  const byPackage = new Map<string, string[]>();
  const shell: string[][] = [];
  let count = 0;
  for (const path of files) {
    if (count >= MAX_FIX_TEST_FILES) {
      break;
    }
    const match = PACKAGE_FILE.exec(path);
    if (match === null) {
      const argv = ['sh', path];
      if (isShellTestRunnerArgv(argv) && !kept.some((command) => command.includes(path))) {
        shell.push(argv);
        count += 1;
      }
      continue;
    }
    const [, packageDir, file] = match as unknown as readonly [string, string, string];
    // A leading dash would be read as an option of the test runner.
    if (file.startsWith('-') || isAlreadyNamed(kept, packageDir, file)) {
      continue;
    }
    byPackage.set(packageDir, [...(byPackage.get(packageDir) ?? []), file]);
    count += 1;
  }
  return [...[...byPackage].map(([packageDir, names]) => [...yarn, '--cwd', packageDir, 'test', ...names]), ...shell];
}

/** Whether a command runs a test by name. */
function namesATest(argv: readonly string[]): boolean {
  return isShellTestRunnerArgv(argv) || argv.some((entry) => TEST_FILE.test(entry));
}

/** Typecheck and lint of the touched packages, or of the repository when they are unknown or many. */
function fallbackChecksOf(input: FixProofCommandsInput, yarn: readonly string[]): readonly (readonly string[])[] {
  const packages = new Set<string>();
  for (const path of [...input.ownedPaths, ...(input.changedFiles ?? [])]) {
    const packageDir = PACKAGE_FILE.exec(path)?.[1];
    if (packageDir !== undefined && isRenderableHandoverPath(packageDir) && packageDir.length <= MAX_ARGUMENT_CHARACTERS) {
      packages.add(packageDir);
    }
  }
  const scopes = packages.size === 0 || packages.size > MAX_FALLBACK_PACKAGES ? [[]] : [...packages].map((dir) => ['--cwd', dir]);
  return scopes.flatMap((scope) => ['typecheck', 'lint'].map((script) => [...yarn, ...scope, script]));
}

/**
 * The fix lane's proof commands. Slow suites and whole-package test runs are left to the gate; the unit's own test
 * files (failing, named by a finding, owned, changed) are added by name. When no frozen command remains, typecheck
 * and lint stand in. A list that would hold no test by name is handed over whole, suites included, so that a fix
 * lane always runs a test when the frozen list has one.
 */
export function fixProofCommandsOf(input: FixProofCommandsInput): FixProofCommands {
  const kept = input.commands.filter((argv) => classifyGateCommandPhase(argv) !== 'slow' && !isWholePackageTest(argv));
  const yarn = yarnFrontOf(input.commands);
  const unitTests = yarn === null ? [] : unitTestCommandsOf(unitTestFilesOf(input), kept, yarn);
  if (unitTests.length === 0 && !kept.some(namesATest)) {
    return { commands: input.commands, suitesLeftToGate: false };
  }
  const checks = kept.length === 0 && yarn !== null ? fallbackChecksOf(input, yarn) : kept;
  return { commands: [...checks, ...unitTests], suitesLeftToGate: kept.length < input.commands.length };
}
