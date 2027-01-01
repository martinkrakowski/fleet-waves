/**
 * The measured rules of a brief: how large its files are, whether its new tests are run by a gate command, whether it
 * has a break-and-restore step, whether its dependency lists agree and resolve, and whether a platform-gated brief's
 * lane commands run whole-repository or dependents-wide tests. Pure: the facts are read by the caller, and nothing
 * here does I/O, throws or mutates its input.
 *
 * The input is read exactly once, through `snapshotPlainData` with the bounds below; every later read is of that
 * frozen snapshot. Every refusal is the fixed result `{ ok: false, reason: 'invalid-input' }`, with no input echoed.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { byCodeUnit } from './value-objects/BriefPackage.vo.js';
import { validateWorktreeRelativePath } from './worktree-path.js';

export type MeasuredBriefRule =
  | 'id-length'
  | 'owned-cap'
  | 'size-estimate'
  | 'gate-tests'
  | 'break-restore'
  | 'notes-missing'
  | 'depends-mismatch'
  | 'depends-unresolved'
  | 'wide-test-command';

export type MeasuredBriefRuleMode = 'warn' | 'enforce';

export interface MeasuredBriefFinding {
  readonly rule: MeasuredBriefRule;
  readonly mode: MeasuredBriefRuleMode;
  /** The unit id, test path or dependency id the finding is about; `null` when it is about the whole brief. */
  readonly subject: string | null;
}

export type MeasuredBriefRulesResult =
  | { readonly ok: true; readonly refused: boolean; readonly findings: readonly MeasuredBriefFinding[] }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const MAX_LIST_ITEMS = 64;
const MAX_GATE_COMMANDS = 32;
const MAX_COMMAND_LENGTH = 1_024;
const MAX_ID_LENGTH = 128;

/** An id of this many characters or more is reported. */
const LONG_ID_LENGTH = 20;
const MAX_OWNED_FILES = 6;
const MAX_KNOWN_LINES = 6_000;

const INPUT_KEYS: readonly string[] = [
  'unitId',
  'owned',
  'addedTests',
  'gateCommands',
  'hasBreakAndRestoreStep',
  'briefDepends',
  'resolvedUnitIds',
  'notesDepends',
  'splitWaiver',
  'modes',
];
const OPTIONAL_INPUT_KEYS: readonly string[] = ['laneCommands', 'platformGate'];
const OWNED_KEYS: readonly string[] = ['path', 'isNew', 'lineCountAtBase'];

/** The values the root carries: the lists, the modes record and the scalars. */
const ROOT_VALUE_COUNT = INPUT_KEYS.length + OPTIONAL_INPUT_KEYS.length;
/** The lists of paths and ids, each of at most `MAX_LIST_ITEMS` strings; `owned` holds records, not strings. */
const ID_LIST_COUNT = 4;
/**
 * The nodes of the largest input the shape allows: the root, one node per root value, the 64 owned records of
 * three facts each, the four lists of 64 strings, the 64 commands and the modes with one value per entry. The
 * count is derived from the declared limits of the shape, so it follows the shape it bounds.
 */
const MAX_VALID_NODES =
  1
  + ROOT_VALUE_COUNT
  + MAX_LIST_ITEMS * (1 + OWNED_KEYS.length)
  + ID_LIST_COUNT * MAX_LIST_ITEMS
  + 2 * MAX_GATE_COMMANDS
  + ROOT_VALUE_COUNT;
/**
 * The node cap: the largest valid input plus one list of nodes of headroom, so a brief at its declared limits is
 * never refused by the node bound and a later growth of the shape does not reach the cap at once.
 */
const MAX_NODES = MAX_VALID_NODES + MAX_LIST_ITEMS;

const SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: ROOT_VALUE_COUNT,
  maxArrayLength: MAX_LIST_ITEMS,
  maxNodes: MAX_NODES,
  maxStringLength: MAX_COMMAND_LENGTH,
});

const INVALID: MeasuredBriefRulesResult = Object.freeze({ ok: false, reason: 'invalid-input' });

const PLAIN_ID = /^[A-Za-z0-9._-]+$/;
/** Shell syntax or a comment mark, or white space other than a space: such a command is never read as running a named test. */
const NOT_A_PLAIN_COMMAND = /['"`\\$;|&<>#]|[^\S ]/;
const SHELLS: readonly string[] = ['sh', 'dash', 'bash', 'zsh'];

interface OwnedFile {
  readonly lineCountAtBase: number | null;
}

type RuleModes = Readonly<Partial<Record<MeasuredBriefRule, MeasuredBriefRuleMode>>>;

interface BriefMeasurements {
  readonly unitId: string;
  readonly owned: readonly OwnedFile[];
  readonly addedTests: readonly string[];
  readonly gateCommands: readonly string[];
  readonly laneCommands: readonly string[];
  readonly hasBreakAndRestoreStep: boolean;
  readonly platformGate: boolean;
  readonly briefDepends: readonly string[];
  readonly resolvedUnitIds: readonly string[];
  readonly notesDepends: readonly string[] | null;
  readonly splitWaiver: boolean;
  readonly modes: RuleModes;
}

/** The subjects one rule reports, in any order and possibly repeated; empty when the brief keeps the rule. */
type RuleCheck = (brief: BriefMeasurements) => readonly (string | null)[];

const WHOLE_BRIEF: readonly null[] = [null];

function checkId({ unitId }: BriefMeasurements): readonly string[] {
  return unitId.length >= LONG_ID_LENGTH || !PLAIN_ID.test(unitId) ? [unitId] : [];
}

function checkOwnedCap({ owned }: BriefMeasurements): readonly null[] {
  return owned.length > MAX_OWNED_FILES ? WHOLE_BRIEF : [];
}

function checkSize({ owned }: BriefMeasurements): readonly null[] {
  const known = owned.reduce((sum, file) => sum + (file.lineCountAtBase ?? 0), 0);
  return known > MAX_KNOWN_LINES ? WHOLE_BRIEF : [];
}

/** The tokens after a leading `yarn workspace <name>`, `yarn` or `npx`, and whether a workspace was named. */
function stripLauncher(tokens: readonly string[]): { readonly rest: readonly string[]; readonly inWorkspace: boolean } {
  if (tokens[0] === 'yarn' && tokens[1] === 'workspace') {
    return { rest: tokens.slice(3), inWorkspace: true };
  }
  const launched = tokens[0] === 'yarn' || tokens[0] === 'npx';
  return { rest: launched ? tokens.slice(1) : tokens, inWorkspace: false };
}

/** The arguments a test-runner command passes on; empty when the command is not one of the accepted forms. */
function testRunnerArguments(tokens: readonly string[]): readonly string[] {
  const { rest, inWorkspace } = stripLauncher(tokens);
  const [program = '', subcommand] = rest;
  if (inWorkspace && program === 'test') {
    return rest.slice(1);
  }
  const isVitest = program === 'vitest' || program.endsWith('/vitest');
  return isVitest && subcommand === 'run' ? rest.slice(2) : [];
}

function namesTest(argument: string, path: string): boolean {
  return !argument.startsWith('-') && (argument === path || path.endsWith(`/${argument}`));
}

function runsTest(tokens: readonly string[], path: string): boolean {
  if (path.endsWith('.test.sh')) {
    return SHELLS.includes(tokens[0] ?? '') && tokens.includes(path);
  }
  return testRunnerArguments(tokens).some((argument) => namesTest(argument, path));
}

function checkGateTests({ addedTests, gateCommands }: BriefMeasurements): readonly string[] {
  const commands = gateCommands
    .filter((command) => !NOT_A_PLAIN_COMMAND.test(command))
    .map((command) => command.split(' ').filter((token) => token !== ''));
  return addedTests.filter((path) => !commands.some((tokens) => runsTest(tokens, path)));
}

function checkBreakRestore({ addedTests, hasBreakAndRestoreStep }: BriefMeasurements): readonly null[] {
  return addedTests.length > 0 && !hasBreakAndRestoreStep ? WHOLE_BRIEF : [];
}

function checkNotes({ notesDepends }: BriefMeasurements): readonly null[] {
  return notesDepends === null ? WHOLE_BRIEF : [];
}

function checkDependsMismatch({ briefDepends, notesDepends }: BriefMeasurements): readonly string[] {
  if (notesDepends === null) {
    return [];
  }
  return [
    ...briefDepends.filter((id) => !notesDepends.includes(id)),
    ...notesDepends.filter((id) => !briefDepends.includes(id)),
  ];
}

function checkDependsUnresolved({ briefDepends, notesDepends, resolvedUnitIds }: BriefMeasurements): readonly string[] {
  return [...briefDepends, ...(notesDepends ?? [])].filter((id) => !resolvedUnitIds.includes(id));
}

/** Whether one command segment runs whole-repository or dependents-wide tests. */
function runsWideTest(tokens: readonly string[]): boolean {
  const launcher = tokens[0];
  const { rest, inWorkspace } = stripLauncher(tokens);
  const [program, subcommand, task] = rest;
  // A `yarn workspace <name> test ...` command is scoped to one package, never wide; a Turbo task run from a
  // workspace still runs across the repository and its dependents.
  if (!inWorkspace && launcher === 'yarn' && (program === 'test' || program === 'test:bin' || program === 'test:e2e')) {
    return true;
  }
  return program === 'turbo' && subcommand === 'run' && task === 'test';
}

/**
 * Warn on lane commands that run the whole repository's or dependents-wide test suites in a platform-gated unit:
 * the platform gate already runs those suites at acceptance, so a lane repeating them wastes the host's test budget.
 * Only `laneCommands` are inspected; the gate's own `gateCommands` may legitimately run everything.
 */
function checkWideTestCommand({ platformGate, laneCommands }: BriefMeasurements): readonly string[] {
  if (!platformGate) {
    return [];
  }
  return laneCommands.filter((command) =>
    command
      .split(/&&|;/)
      .some((segment) => runsWideTest(segment.trim().split(/\s+/).filter((token) => token !== ''))),
  );
}

/** Every rule, in the order its findings are reported. */
const RULE_CHECKS: readonly (readonly [MeasuredBriefRule, RuleCheck])[] = [
  ['id-length', checkId],
  ['owned-cap', checkOwnedCap],
  ['size-estimate', checkSize],
  ['gate-tests', checkGateTests],
  ['break-restore', checkBreakRestore],
  ['notes-missing', checkNotes],
  ['depends-mismatch', checkDependsMismatch],
  ['depends-unresolved', checkDependsUnresolved],
  ['wide-test-command', checkWideTestCommand],
];
const RULE_NAMES: readonly string[] = RULE_CHECKS.map(([rule]) => rule);
/** The rules a split waiver turns into warnings, whatever their mode. */
const WAIVED_RULES: readonly MeasuredBriefRule[] = ['owned-cap', 'size-estimate'];

function modeOf(rule: MeasuredBriefRule, brief: BriefMeasurements): MeasuredBriefRuleMode {
  if (brief.splitWaiver && WAIVED_RULES.includes(rule)) {
    return 'warn';
  }
  if (rule === 'wide-test-command') {
    return brief.modes[rule] ?? 'warn';
  }
  return brief.modes[rule] ?? 'enforce';
}

/** A record of the snapshot; `null` for a primitive or a list. */
function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function asExactRecord(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | null {
  const record = asRecord(value);
  if (record === null || Object.keys(record).length !== keys.length) {
    return null;
  }
  return keys.every((key) => Object.hasOwn(record, key)) ? record : null;
}

/** The root record: the required keys and any subset of the optional keys, and nothing else. */
function asInputRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.length < INPUT_KEYS.length || keys.length > INPUT_KEYS.length + OPTIONAL_INPUT_KEYS.length) {
    return null;
  }
  return keys.every((key) => INPUT_KEYS.includes(key) || OPTIONAL_INPUT_KEYS.includes(key))
    && INPUT_KEYS.every((key) => Object.hasOwn(record, key))
    ? record
    : null;
}

function readList<T>(value: unknown, cap: number, isItem: (item: unknown) => item is T): readonly T[] | null {
  if (!Array.isArray(value) || value.length > cap) {
    return null;
  }
  const items: readonly unknown[] = value;
  return items.every(isItem) ? items : null;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isCommand(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_COMMAND_LENGTH;
}

function isRelativePath(value: unknown): value is string {
  return validateWorktreeRelativePath(value) === null;
}

function isLineCount(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function isOwnedFile(value: unknown): value is OwnedFile {
  const record = asExactRecord(value, OWNED_KEYS);
  return (
    record !== null
    && isRelativePath(record.path)
    && typeof record.isNew === 'boolean'
    && isLineCount(record.lineCountAtBase)
  );
}

function readModes(value: unknown): RuleModes | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  const known = Object.entries(record).every(
    ([rule, mode]) => RULE_NAMES.includes(rule) && (mode === 'warn' || mode === 'enforce'),
  );
  return known ? (record as RuleModes) : null;
}

function readLists(
  record: Readonly<Record<string, unknown>>,
): Omit<
  BriefMeasurements,
  'unitId' | 'hasBreakAndRestoreStep' | 'platformGate' | 'splitWaiver' | 'modes'
> | null {
  const owned = readList(record.owned, MAX_LIST_ITEMS, isOwnedFile);
  const addedTests = readList(record.addedTests, MAX_LIST_ITEMS, isRelativePath);
  const gateCommands = readList(record.gateCommands, MAX_GATE_COMMANDS, isCommand);
  const laneCommands = readList(
    record.laneCommands === undefined ? [] : record.laneCommands,
    MAX_GATE_COMMANDS,
    isCommand,
  );
  const briefDepends = readList(record.briefDepends, MAX_LIST_ITEMS, isId);
  const resolvedUnitIds = readList(record.resolvedUnitIds, MAX_LIST_ITEMS, isId);
  const notesDepends = readList(record.notesDepends, MAX_LIST_ITEMS, isId);
  if (owned === null || addedTests === null || gateCommands === null || laneCommands === null) {
    return null;
  }
  if (briefDepends === null || resolvedUnitIds === null) {
    return null;
  }
  // Only an explicit `null` means that there are no notes; a malformed list is refused.
  if (notesDepends === null && record.notesDepends !== null) {
    return null;
  }
  return { owned, addedTests, gateCommands, laneCommands, briefDepends, resolvedUnitIds, notesDepends };
}

function readMeasurements(value: unknown): BriefMeasurements | null {
  const record = asInputRecord(value);
  if (record === null) {
    return null;
  }
  const { unitId, hasBreakAndRestoreStep, platformGate, splitWaiver } = record;
  if (!isId(unitId) || typeof hasBreakAndRestoreStep !== 'boolean' || typeof splitWaiver !== 'boolean') {
    return null;
  }
  if (platformGate !== undefined && typeof platformGate !== 'boolean') {
    return null;
  }
  const lists = readLists(record);
  const modes = readModes(record.modes);
  return lists === null || modes === null
    ? null
    : { ...lists, unitId, hasBreakAndRestoreStep, platformGate: platformGate ?? false, splitWaiver, modes };
}

/** Findings are ordered by rule, then by subject in code-unit order, with one finding per distinct subject. */
export function checkMeasuredBriefRules(input: unknown, isProxy: IsProxy): MeasuredBriefRulesResult {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  const brief = snapshot.ok ? readMeasurements(snapshot.value) : null;
  if (brief === null) {
    return INVALID;
  }
  const findings = RULE_CHECKS.flatMap(([rule, subjectsOf]) => {
    const mode = modeOf(rule, brief);
    const subjects = [...new Set(subjectsOf(brief))].sort((left, right) => byCodeUnit(left ?? '', right ?? ''));
    return subjects.map((subject): MeasuredBriefFinding => ({ rule, mode, subject }));
  });
  return { ok: true, refused: findings.some((finding) => finding.mode === 'enforce'), findings };
}
