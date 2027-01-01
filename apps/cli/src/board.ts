/**
 * The `board` command group: the read-only work board, and one lane card of
 * it, over the composed `ReadWorkBoardUseCase`. It decodes its flags once at the boundary, calls the
 * use case once and prints the typed result. It performs no write and never
 * calls a forge: stored forge observations reach the board through the
 * read-only observation store. Every source that could not be read is named,
 * and any source not read for a reason other than `not-configured` exits 1.
 * `board lane --tree` derives the lane's transitive waits-for tree with the
 * pure `deriveLaneWaits` of `@fleet/work-execution` and prints it indented.
 */

import { resolveBoardPolicy } from '@fleet/installation';
import {
  BOARD_COLUMNS,
  WORK_BOARD_SCHEMA_VERSION,
  deriveLaneWaits,
  isPlainText,
  isZonedIsoDateTime,
  type BoardColumn,
  type BoardLaneCard,
  type BoardOwnerEntry,
  type LaneGlance,
  type LaneWaitsView,
  type ReadWorkBoardPort,
  type SourceReading,
  type WaitGuard,
  type WaitNode,
  type WaitNodeStop,
  type WorkBoard,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';
import { CliUsageError } from './commands/payload.js';
import { terminalJson } from './terminal-json.js';

const BOARD_HELP = `Usage: fleet-v2 board [--project <id>] [--column done|in-flight|queued|waiting] [--plan <id>] [--package <name>] [--tier 0|1|2] [--since <iso>] [--json]
       fleet-v2 board lane <ref> [--tree] [--json]

The read-only work board: one line per source reading, then the four columns
(Done, Waiting, In flight, Queued). Stored forge observations are printed with
the other sources; the command writes nothing and never calls a forge.
'board lane' prints one lane card with its waits-on lines; with --tree it
prints the lane's transitive waits-for tree as well.

  --project <id>    only this project's board
  --column <name>   only lanes in done, in-flight, queued or waiting
  --plan <id>       only lanes of this plan
  --package <name>  only lanes owning this package
  --tier <n>        only lanes of tier 0, 1 or 2
  --since <iso>     show Done merges at or after this zoned ISO instant
  --json            print one JSON line
  --tree            with 'board lane', print the transitive waits-for tree
  lane <ref>        one lane by full key, wo:<id>, unique label or plan/label

Exit codes: 0 read, 1 refused, unknown lane or a source not read, 2 usage error.`;

const MAX_VALUE_BYTES = 256;
const RESERVED_VALUES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--project',
  '--column',
  '--plan',
  '--package',
  '--tier',
  '--since',
]);
const TIERS: ReadonlyMap<string, 0 | 1 | 2> = new Map([['0', 0], ['1', 1], ['2', 2]]);

/** The message never echoes what was typed. */
function usageError(problem: string): never {
  throw new CliUsageError(`board: ${problem}; see 'fleet-v2 board --help'`);
}

/** Bounded before anything is matched against the value. */
function checkedValue(name: string, raw: string | undefined): string {
  if (raw === undefined) usageError(`${name} requires a value`);
  if (Buffer.byteLength(raw, 'utf8') > MAX_VALUE_BYTES) usageError(`${name} is too long`);
  if (raw.trim() === '' || raw.startsWith('-')) usageError(`${name} requires a value`);
  if (RESERVED_VALUES.has(raw)) usageError(`${name} is a reserved name`);
  return raw;
}

interface DecodedArguments {
  readonly help: boolean;
  readonly json: boolean;
  readonly tree: boolean;
  readonly values: ReadonlyMap<string, string>;
}

/** The one positional of `board lane`, kept beside the flag values. */
const LANE_REF = 'the lane reference';

function decodeArguments(argv: readonly string[], command: 'board' | 'lane'): DecodedArguments {
  const switches = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === '--json' || token === '--help' || token === '-h') {
      if (switches.has(token)) usageError(`${token} is given twice`);
      switches.add(token);
      continue;
    }
    if (command === 'lane') {
      if (token === '--tree') {
        if (switches.has(token)) usageError(`${token} is given twice`);
        switches.add(token);
        continue;
      }
      if (token.startsWith('-') || values.has(LANE_REF)) usageError('unknown option or extra argument');
      values.set(LANE_REF, checkedValue(LANE_REF, token));
      continue;
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    if (!VALUE_FLAGS.has(name)) usageError('unknown option or extra argument');
    if (values.has(name)) usageError(`${name} is given twice`);
    if (equals === -1) index += 1;
    values.set(name, checkedValue(name, equals === -1 ? argv[index] : token.slice(equals + 1)));
  }
  return {
    help: switches.has('--help') || switches.has('-h'),
    json: switches.has('--json'),
    tree: switches.has('--tree'),
    values,
  };
}

interface BoardFilters {
  readonly plan?: string;
  readonly packageName?: string;
  readonly tier?: 0 | 1 | 2;
  readonly column?: BoardColumn;
}

/** What the use case narrows itself. */
interface BoardSelection {
  readonly projectId?: string;
  readonly sinceIso?: string;
}

function decodeFilters(values: ReadonlyMap<string, string>): BoardFilters {
  const plan = values.get('--plan');
  const packageName = values.get('--package');
  const tierText = values.get('--tier');
  const columnText = values.get('--column');
  const tier = tierText === undefined ? undefined : TIERS.get(tierText);
  if (tierText !== undefined && tier === undefined) usageError('--tier must be 0, 1 or 2');
  const column = BOARD_COLUMNS.find((name) => name === columnText);
  if (columnText !== undefined && column === undefined) {
    usageError(`--column must be one of ${BOARD_COLUMNS.join(', ')}`);
  }
  return {
    ...(plan !== undefined ? { plan } : {}),
    ...(packageName !== undefined ? { packageName } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

function decodeSelection(values: ReadonlyMap<string, string>): BoardSelection {
  const projectId = values.get('--project');
  const since = values.get('--since');
  let sinceIso: string | undefined;
  if (since !== undefined) {
    sinceIso = isZonedIsoDateTime(since) ? new Date(since).toISOString() : undefined;
    // An offset can move the first or last four-digit year out of the form the use case takes.
    if (sinceIso === undefined || !/^\d{4}-/.test(sinceIso)) {
      usageError('--since must be an ISO time with an explicit zone');
    }
  }
  return {
    ...(projectId !== undefined ? { projectId } : {}),
    ...(sinceIso !== undefined ? { sinceIso } : {}),
  };
}

/** Store-supplied text reaches a terminal, so only plain text is printed. */
function printable(text: string): string {
  return isPlainText(text) ? text : '(unprintable)';
}

function printableList(names: readonly string[]): string {
  return names.map(printable).join(',');
}

function sourceLine(reading: SourceReading): string {
  const repository = reading.repository === null ? '' : ` ${printable(reading.repository)}`;
  const state =
    reading.status === 'read'
      ? `read at ${printable(reading.readAtIso ?? '-')}`
      : `not read (${printable(reading.reason ?? 'unknown')})`;
  return `${printable(reading.source)}${repository}: ${state}`;
}

function cardLine(card: BoardLaneCard): string {
  return [
    `  ${printable(card.key)}`,
    printable(card.label),
    printable(card.placement),
    `tier ${card.tier ?? '-'}`,
    `packages ${printableList(card.packages) || '-'}`,
    ...(card.stepText === null ? [] : [printable(card.stepText)]),
    ...(card.summary === '' ? [] : [printable(card.summary)]),
  ].join('  ');
}

function ownerLine(entry: BoardOwnerEntry): string {
  return [
    `  ${printable(entry.origin === 'owner-item' ? 'owner' : entry.origin)} ${printable(entry.id)}`,
    printable(entry.kind),
    entry.subject === null ? '(no subject)' : printable(entry.subject),
    `since ${printable(entry.sinceIso)}`,
    ...(entry.gatesLanes.length === 0 ? [] : [`gates ${printableList(entry.gatesLanes)}`]),
  ].join('  ');
}

function guardLine(guard: WaitGuard): string {
  return [
    `    ${printable(guard.reason)}`,
    printable(guard.state),
    printable(guard.clearedByText),
    ...(guard.unreadBeside.length === 0 ? [] : [`not read beside: ${printableList(guard.unreadBeside)}`]),
  ].join('  ');
}

/** One card with its waits; a source that could not be read is named, since it makes the exit code 1. */
function laneText(card: BoardLaneCard, sources: readonly SourceReading[]): string {
  const waits =
    card.waitsOn.length === 0
      ? ['  waits on: none']
      : [`  waits on (${card.waitsOn.length}):`, ...card.waitsOn.map(guardLine)];
  return [cardLine(card), ...waits, ...sources.filter(isUnread).map(sourceLine)].join('\n');
}

// --- The transitive waits-for tree of `board lane --tree` --------------------

const TREE_STOP_MARKS: Readonly<Record<WaitNodeStop, string>> = {
  expanded: '',
  leaf: '  [leaf]',
  deduplicated: '  [deduplicated]',
  cycle: '  [cycle]',
  cap: '  [cap]',
};

function glanceLine(lane: LaneGlance): string {
  const column = lane.column === 'in-flight' ? 'in flight' : lane.column;
  const step = lane.step === undefined ? '' : `, ${printable(lane.step)}`;
  return `${printable(lane.label)} (${printable(column)}${step})`;
}

/** One edge of the tree: the guard, the lane it points at when it names one, and its stop mark. */
function treeGuardLine(guard: WaitGuard, stop: WaitNodeStop): string {
  const beside = guard.unreadBeside.length === 0 ? [] : [`not read beside: ${printableList(guard.unreadBeside)}`];
  const subject = guard.subject.kind === 'lane' ? [`-> ${glanceLine(guard.subject.lane)}`] : [];
  return `${[printable(guard.reason), printable(guard.state), printable(guard.clearedByText), ...beside, ...subject].join('  ')}${TREE_STOP_MARKS[stop]}`;
}

/** Indented walk of the waits-for tree; every text field passes through `printable`. */
function treeLines(node: WaitNode, indent: string, lines: string[]): void {
  lines.push(`${indent}${glanceLine(node.lane)}`);
  for (const child of node.children) {
    lines.push(`${indent}  ${treeGuardLine(child.guard, child.stop)}`);
    if (child.node !== null) treeLines(child.node, `${indent}    `, lines);
  }
}

/** One card with its verdict line, its waits-for tree, its unblocks and its unread sources. */
function laneWaitsText(view: LaneWaitsView, sources: readonly SourceReading[]): string {
  const lines: string[] = [cardLine(view.card)];
  if (view.waits === null) {
    lines.push(`  waits on: none (${printable(view.noWaits ?? '-')})`);
  } else {
    lines.push(`  waits-for verdict: ${printable(view.waits.verdict)}`);
    if (view.waits.truncated.nodeCap) lines.push('  waits-for tree truncated at the node cap');
    lines.push('  waits-for tree:');
    treeLines(view.waits.tree, '    ', lines);
  }
  if (view.unblocks.length > 0) {
    lines.push(`  unblocks (${view.unblocks.length}):`);
    for (const lane of view.unblocks) lines.push(`    ${glanceLine(lane)}`);
  }
  lines.push(...sources.filter(isUnread).map(sourceLine));
  return lines.join('\n');
}

const ownerKey = (entry: { readonly origin: string; readonly id: string }): string =>
  `${entry.origin}:${entry.id}`;

function boardText(board: WorkBoard, only: BoardColumn | undefined): string {
  const cards = new Map(board.lanes.map((card) => [card.key, cardLine(card)]));
  const owners = new Map(board.ownerItems.map((entry) => [ownerKey(entry), ownerLine(entry)]));
  const laneLine = (key: string): string => cards.get(key) ?? `  ${printable(key)}`;
  const { done, waiting, inFlight, queued } = board.columns;
  const hidden = done.hiddenByWindow === 0 ? '' : `, ${done.hiddenByWindow} hidden by the window`;
  const columns: readonly (readonly [BoardColumn, string, readonly string[], string])[] = [
    [
      'done',
      'Done',
      done.entries.map((entry) =>
        entry.kind === 'lane'
          ? laneLine(entry.key)
          : `  merge ${printable(entry.repository)}#${entry.number}  merged ${printable(entry.mergedAtIso)}  (unlinked)`,
      ),
      hidden,
    ],
    [
      'waiting',
      'Waiting',
      waiting.entries.map((entry) =>
        entry.kind === 'lane'
          ? laneLine(entry.key)
          : (owners.get(ownerKey(entry)) ?? `  ${printable(entry.origin)} ${printable(entry.id)}`),
      ),
      '',
    ],
    ['in-flight', 'In flight', inFlight.keys.map(laneLine), ''],
    ['queued', 'Queued', queued.keys.map(laneLine), ''],
  ];
  const lines = board.sources.map(sourceLine);
  for (const [column, title, entries, note] of columns) {
    // A column the filter left out was not empty on the board, so it is not printed as empty.
    if (only !== undefined && only !== column) {
      lines.push('', `${title} (left out by --column)`);
    } else {
      lines.push('', `${title} (${entries.length}${note})`, ...(entries.length === 0 ? ['  (none)'] : entries));
    }
  }
  return lines.join('\n');
}

/**
 * Narrows the returned board. `sources`, `complete` and `hiddenByWindow` stay
 * those of the whole read. An owner entry stays when it gates or names a lane
 * of the chosen plan, package and tier, whichever column that lane is in; an
 * unlinked merge has none of the three, so those filters drop it.
 */
function filterBoard(board: WorkBoard, filters: BoardFilters): WorkBoard {
  const { plan, packageName, tier, column } = filters;
  const byLane = plan !== undefined || packageName !== undefined || tier !== undefined;
  const shows = (name: BoardColumn): boolean => column === undefined || column === name;
  const matching = board.lanes.filter(
    (card) =>
      (plan === undefined || card.planId === plan) &&
      (packageName === undefined || card.packages.includes(packageName)) &&
      (tier === undefined || card.tier === tier),
  );
  const keys = new Set(matching.map((card) => card.key));
  const ownerItems = board.ownerItems.filter(
    (entry) =>
      shows('waiting') &&
      (!byLane || [...entry.gatesLanes, ...entry.namesLanes].some((key) => keys.has(key))),
  );
  const owners = new Set(ownerItems.map(ownerKey));
  const { done, waiting, inFlight, queued } = board.columns;
  return {
    ...board,
    lanes: matching.filter((card) => column === undefined || card.placement === column),
    ownerItems,
    columns: {
      done: {
        ...done,
        entries: done.entries.filter(
          (entry) => shows('done') && (entry.kind === 'lane' ? keys.has(entry.key) : !byLane),
        ),
      },
      waiting: {
        ...waiting,
        entries: waiting.entries.filter(
          (entry) =>
            shows('waiting') &&
            (entry.kind === 'lane' ? keys.has(entry.key) : owners.has(ownerKey(entry))),
        ),
      },
      inFlight: { ...inFlight, keys: inFlight.keys.filter((key) => shows('in-flight') && keys.has(key)) },
      queued: { ...queued, keys: queued.keys.filter((key) => shows('queued') && keys.has(key)) },
    },
  };
}

type Fields = Readonly<Record<string, unknown>>;

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): boolean => value === null || isText(value);
const isListOf = (value: unknown, check: (item: unknown) => boolean): boolean =>
  Array.isArray(value) && value.every(check);
const isRecordWith = (value: unknown, check: (fields: Fields) => boolean): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && check(value as Fields);

const isReading = (value: unknown): boolean =>
  isRecordWith(
    value,
    (reading) =>
      isText(reading['source']) &&
      isTextOrNull(reading['repository']) &&
      isTextOrNull(reading['readAtIso']) &&
      (reading['status'] === 'read' || reading['status'] === 'not-read') &&
      (reading['reason'] === undefined || isText(reading['reason'])),
  );

const isGuard = (value: unknown): boolean =>
  isRecordWith(
    value,
    (guard) =>
      isText(guard['reason']) &&
      isText(guard['state']) &&
      isText(guard['clearedByText']) &&
      isListOf(guard['unreadBeside'], isText),
  );

const isCard = (value: unknown): boolean =>
  isRecordWith(
    value,
    (card) =>
      isText(card['key']) &&
      isText(card['label']) &&
      isTextOrNull(card['planId']) &&
      isText(card['placement']) &&
      (card['tier'] === null || [0, 1, 2].includes(card['tier'] as number)) &&
      isListOf(card['packages'], isText) &&
      isListOf(card['workOrderIds'], isText) &&
      isTextOrNull(card['stepText']) &&
      isListOf(card['waitsOn'], isGuard) &&
      isText(card['summary']),
  );

const isOwnerEntry = (value: unknown): boolean =>
  isRecordWith(
    value,
    (entry) =>
      isText(entry['origin']) &&
      isText(entry['id']) &&
      isText(entry['kind']) &&
      isTextOrNull(entry['subject']) &&
      isText(entry['sinceIso']) &&
      isListOf(entry['gatesLanes'], isText) &&
      isListOf(entry['namesLanes'], isText),
  );

const isLaneEntry = (entry: Fields): boolean => entry['kind'] === 'lane' && isText(entry['key']);

const isDoneEntry = (value: unknown): boolean =>
  isRecordWith(
    value,
    (entry) =>
      isLaneEntry(entry) ||
      (entry['kind'] === 'unlinked-merge' &&
        isText(entry['repository']) &&
        typeof entry['number'] === 'number' &&
        isText(entry['mergedAtIso'])),
  );

const isWaitingEntry = (value: unknown): boolean =>
  isRecordWith(
    value,
    (entry) =>
      isLaneEntry(entry) ||
      (entry['kind'] === 'owner' && isText(entry['origin']) && isText(entry['id'])),
  );

const isColumns = (value: unknown): boolean =>
  isRecordWith(
    value,
    (columns) =>
      isRecordWith(
        columns['done'],
        (done) => isListOf(done['entries'], isDoneEntry) && typeof done['hiddenByWindow'] === 'number',
      ) &&
      isRecordWith(columns['waiting'], (waiting) => isListOf(waiting['entries'], isWaitingEntry)) &&
      isRecordWith(columns['inFlight'], (inFlight) => isListOf(inFlight['keys'], isText)) &&
      isRecordWith(columns['queued'], (queued) => isListOf(queued['keys'], isText)),
  );

/** Checks every field this command filters by or prints, so a malformed answer is refused whole. */
function isWorkBoard(value: unknown): value is WorkBoard {
  return isRecordWith(
    value,
    (board) =>
      board['schemaVersion'] === WORK_BOARD_SCHEMA_VERSION &&
      isText(board['readAtIso']) &&
      isListOf(board['sources'], isReading) &&
      isListOf(board['lanes'], isCard) &&
      isListOf(board['ownerItems'], isOwnerEntry) &&
      isColumns(board['columns']),
  );
}

const NOT_CONFIGURED = {
  code: 'board-not-configured',
  reason: 'board-not-configured: the board read is not configured',
} as const;
const UNREADABLE = { code: 'board-unreadable', reason: 'the board could not be read' } as const;

interface Refusal {
  readonly code: string;
  readonly reason: string;
}

type BoardRead =
  | { readonly ok: true; readonly board: WorkBoard }
  | { readonly ok: false; readonly refusal: Refusal };

/** One read. A refused, thrown or malformed answer is one fixed refusal that carries no detail. */
async function readBoard(runtime: FleetCliRuntime, selection: BoardSelection): Promise<BoardRead> {
  const useCase: ReadWorkBoardPort | undefined = runtime.execution.readWorkBoard;
  if (typeof useCase?.readWorkBoard !== 'function') return { ok: false, refusal: NOT_CONFIGURED };
  const { forgeStaleMinutes, declarationTtlMinutes, doneWindowDays } = resolveBoardPolicy(
    runtime.installation?.policy,
  );
  try {
    const result = await useCase.readWorkBoard({
      policy: { forgeStaleMinutes, declarationTtlMinutes, doneWindowDays },
      ...selection,
    });
    if (result.outcome === 'read' && isWorkBoard(result.board)) {
      return { ok: true, board: result.board };
    }
  } catch {
    // A thrown read is the same fixed refusal as a refused one.
  }
  return { ok: false, refusal: UNREADABLE };
}

function printRefusal(refusal: Refusal, json: boolean, io: CliIo): number {
  if (json) {
    io.stdout(`${terminalJson({ outcome: 'refused', ...refusal })}\n`);
  } else {
    io.stderr(`board: ${refusal.reason}\n`);
  }
  return 1;
}

function isUnread(reading: SourceReading): boolean {
  return reading.status === 'not-read' && reading.reason !== 'not-configured';
}

/** Judged on the whole read, so a filter never hides a source that could not be read. */
function exitCodeOf(board: WorkBoard): number {
  return board.sources.some(isUnread) ? 1 : 0;
}

const LANE_NOT_FOUND = { code: 'lane-not-found', reason: 'the lane is not on the board' } as const;
const LANE_AMBIGUOUS = {
  code: 'lane-ambiguous',
  reason: 'the lane reference matches more than one lane',
} as const;
const TREE_UNREADABLE = {
  code: 'lane-waits-unreadable',
  reason: 'the waits-for tree could not be derived',
} as const;

/**
 * The lane is not on the board; the sources that were not read are named,
 * since one of them may hold the lane that was looked for. A source that is
 * not configured is not named.
 */
function unreadSourcesRefusal(sources: readonly SourceReading[]): Refusal {
  const names = [...new Set(sources.filter(isUnread).map((reading) => printable(reading.source)))];
  if (names.length === 0) return LANE_NOT_FOUND;
  return {
    code: LANE_NOT_FOUND.code,
    reason: `${LANE_NOT_FOUND.reason}; not read: ${names.join(', ')}`,
  };
}

/** The lanes of the first reading of `ref` that matches any: the full key, `wo:<id>`, a label, `plan/label`. */
function lanesNamed(lanes: readonly BoardLaneCard[], ref: string): readonly BoardLaneCard[] {
  const readings: readonly ((card: BoardLaneCard) => boolean)[] = [
    (card) => card.key === ref,
    (card) => ref.startsWith('wo:') && card.workOrderIds.includes(ref.slice('wo:'.length)),
    (card) => card.label === ref,
    (card) => card.planId !== null && `${card.planId}/${card.label}` === ref,
  ];
  for (const matches of readings) {
    const named = lanes.filter(matches);
    if (named.length > 0) return named;
  }
  return [];
}

async function printLane(
  { json, tree, values }: DecodedArguments,
  io: CliIo,
  openRuntime: () => FleetCliRuntime | null,
): Promise<number> {
  const ref = values.get(LANE_REF);
  if (ref === undefined) usageError('lane requires a lane reference');
  const runtime = openRuntime();
  if (runtime === null) return 2;
  const read = await readBoard(runtime, {});
  if (!read.ok) return printRefusal(read.refusal, json, io);
  const { lanes, readAtIso, sources } = read.board;
  const [card, ...others] = lanesNamed(lanes, ref);
  if (card === undefined) return printRefusal(unreadSourcesRefusal(sources), json, io);
  if (others.length > 0) return printRefusal(LANE_AMBIGUOUS, json, io);
  let text: string;
  if (tree) {
    const view = deriveLaneWaits(read.board, card.ref);
    if (!view.ok) {
      return printRefusal(
        view.reason === 'lane-not-on-board' ? unreadSourcesRefusal(sources) : TREE_UNREADABLE,
        json,
        io,
      );
    }
    text = json
      ? terminalJson({ outcome: 'read', card, waits: view.waits, noWaits: view.noWaits, unblocks: view.unblocks, readAtIso, sources })
      : laneWaitsText(view, sources);
  } else {
    text = json ? terminalJson({ outcome: 'read', card, readAtIso, sources }) : laneText(card, sources);
  }
  io.stdout(`${text}\n`);
  return exitCodeOf(read.board);
}

export async function boardCommand(
  argv: readonly string[],
  io: CliIo,
  openRuntime: () => FleetCliRuntime | null,
): Promise<number> {
  const lane = argv[0] === 'lane';
  const rest = lane ? argv.slice(1) : argv;
  const decoded = decodeArguments(
    rest.length === 1 && rest[0] === 'help' ? ['--help'] : rest,
    lane ? 'lane' : 'board',
  );
  if (decoded.help) {
    io.stdout(`${BOARD_HELP}\n`);
    return 0;
  }
  if (lane) return printLane(decoded, io, openRuntime);
  const filters = decodeFilters(decoded.values);
  const selection = decodeSelection(decoded.values);
  // Opened only now, so help and usage errors touch no installation and no state.
  const runtime = openRuntime();
  if (runtime === null) return 2;
  const read = await readBoard(runtime, selection);
  if (!read.ok) return printRefusal(read.refusal, decoded.json, io);
  const board = filterBoard(read.board, filters);
  io.stdout(
    `${decoded.json ? terminalJson({ outcome: 'read', board }) : boardText(board, filters.column)}\n`,
  );
  return exitCodeOf(read.board);
}
