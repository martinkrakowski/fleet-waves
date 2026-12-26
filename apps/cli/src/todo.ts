/**
 * `fleet-v2 todo`: the owner to-do list in the terminal. It reads the list and,
 * with `--all`, the recently closed and withdrawn owner items. It writes
 * nothing: both reads go through read-only stores, and a damaged state file is
 * reported as not read and left as it is. Writes stay in `owner-items`.
 */

import {
  OWNER_ITEM_KINDS,
  ownerItemLeftAtIso,
  type OwnerItemKindValue,
  type OwnerItemRecord,
} from '@fleet/operator-coordination';
import {
  isOwnerItemSubject,
  isPlainText,
  type OwnerTodoCounts,
  type OwnerTodoEntry,
  type OwnerTodoList,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';
import {
  formatTodoDigest,
  isTodoDigestIncomplete,
  resolveDigestSinceIso,
  SINCE_MAX_CHARS,
} from './todo-digest.js';

export interface TodoCliOptions {
  /** Clock override for tests; production uses the system clock. */
  readonly now?: () => Date;
}

export const TODO_HELP = `Usage: fleet-v2 todo [--project <id>] [--kind <kind>] [--all] [--json] [--digest [--since <iso>]]

The owner to-do list: open owner items and open owner questions, grouped as
blocking lanes, yours to do, and clearing on their own. It writes nothing; a
damaged state file is reported as not read and left as it is. Use 'fleet-v2
owner-items' to add, resolve or withdraw an item. The printed commands do not
carry --state-dir: add it, or set FLEET_STATE_DIR.

  --project <id>  only rows of this project (at most 128 characters); questions
                  have no project, so this hides them
  --kind <kind>   only rows of this kind: ${OWNER_ITEM_KINDS.join(', ')}
  --all           also list items closed or withdrawn in the last 14 days, and
                  count those left out for a missing or future closing time
  --json          print one JSON line
  --digest        print a short plain-text morning summary instead of the table;
                  cannot be combined with --all or --json
  --since <iso>   with --digest, the cutoff for 'New since' (an ISO timestamp
                  with an explicit zone, at most 64 characters); default is 24
                  hours before now

Merge, decision and secret items and every open question count as blocking, so
'Clears on its own' is empty with today's data. The list is incomplete with more
than 200 open items, or more than 10,000 questions (answered ones included), and
with --all with more than 200 closed or 200 withdrawn items in those 14 days;
--all then shows none of the closed and withdrawn items.

Exit codes: 0 all read, 1 not read in full, 2 usage error, no such --state-dir or
an installation file that is not valid.`;

const USAGE_ERROR = 'todo: usage error';
const LIST_UNREADABLE = 'todo: the to-do list could not be read';
const CLOSED_UNREADABLE = 'todo: the closed and withdrawn items could not be read';
const PROJECT_MAX_CHARS = 128;
const RESERVED_PROJECT_IDS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const RECENT_WINDOW_MS = 14 * 86_400_000;
const CLOSED_HEADING = 'Closed and withdrawn (last 14 days)';

const CLEARS: ReadonlyMap<string, string> = new Map([
  ['owner', 'yours to mark done'],
  ['merge-observed', 'clears when the merge is observed'],
  ['recorded-choice', 'clears when the choice is recorded'],
  ['answer', 'clears when the question is answered'],
]);

interface TodoFlags {
  readonly help: boolean;
  readonly all: boolean;
  readonly json: boolean;
  readonly digest: boolean;
  readonly project?: string;
  readonly kind?: OwnerItemKindValue;
  readonly since?: string;
}

interface ClosedRow {
  readonly id: string;
  readonly projectId: string;
  readonly kind: OwnerItemKindValue;
  readonly subject: string | null;
  readonly state: 'closed' | 'withdrawn';
  readonly atIso: string;
}

/** `timed`: the record carries its closing time, not only its creation. */
type ReadRow = ClosedRow & { readonly timed: boolean };

/** `leftOut` counts the rows whose age cannot be told. */
interface RecentClosed {
  readonly rows: readonly ClosedRow[];
  readonly leftOut: number;
}

const SWITCHES: ReadonlyMap<string, 'help' | 'all' | 'json' | 'digest'> = new Map([
  ['--help', 'help'],
  ['-h', 'help'],
  ['--all', 'all'],
  ['--json', 'json'],
  ['--digest', 'digest'],
]);

function isKind(value: unknown): value is OwnerItemKindValue {
  return (OWNER_ITEM_KINDS as readonly unknown[]).includes(value);
}

function isUsableValue(name: 'project' | 'kind' | 'since', value: string | undefined): value is string {
  if (value === undefined || value === '' || value.startsWith('--')) return false;
  if (name === 'kind') return isKind(value);
  if (name === 'since') {
    return value.length <= SINCE_MAX_CHARS && !value.startsWith('-') && !RESERVED_PROJECT_IDS.has(value);
  }
  return value.length <= PROJECT_MAX_CHARS && !RESERVED_PROJECT_IDS.has(value);
}

/** One value flag (`--project`, `--kind` or `--since`) at `index`; tokens used, or null for a usage error. */
function readValueFlag(argv: readonly string[], index: number, flags: Map<string, string | true>): number | null {
  const token = argv[index] as string;
  const equals = token.indexOf('=');
  const flag = equals === -1 ? token : token.slice(0, equals);
  if (flag !== '--project' && flag !== '--kind' && flag !== '--since') return null;
  const name = flag === '--project' ? 'project' : flag === '--kind' ? 'kind' : 'since';
  const value = equals === -1 ? argv[index + 1] : token.slice(equals + 1);
  if (flags.has(name) || !isUsableValue(name, value)) return null;
  flags.set(name, value);
  return equals === -1 ? 2 : 1;
}

/** The one decoder of the command line; null for any usage error. */
function parseFlags(argv: readonly string[]): TodoFlags | null {
  const flags = new Map<string, string | true>();
  let index = 0;
  while (index < argv.length) {
    const name = SWITCHES.get(argv[index] as string);
    if (name === undefined) {
      const used = readValueFlag(argv, index, flags);
      if (used === null) return null;
      index += used;
    } else {
      if (flags.has(name)) return null;
      flags.set(name, true);
      index += 1;
    }
  }
  const project = flags.get('project');
  const kind = flags.get('kind');
  const since = flags.get('since');
  return {
    help: flags.has('help'),
    all: flags.has('all'),
    json: flags.has('json'),
    digest: flags.has('digest'),
    ...(typeof project === 'string' ? { project } : {}),
    ...(isKind(kind) ? { kind } : {}),
    ...(typeof since === 'string' ? { since } : {}),
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isCounts(value: unknown): value is OwnerTodoCounts {
  return (
    isRecord(value) &&
    isCount(value['total']) &&
    isCount(value['gating']) &&
    isCount(value['yours']) &&
    isCount(value['clearsItself'])
  );
}

function isEntry(value: unknown): value is OwnerTodoEntry {
  return (
    isRecord(value) &&
    (value['origin'] === 'owner-item' || value['origin'] === 'question') &&
    typeof value['id'] === 'string' &&
    (value['projectId'] === null || typeof value['projectId'] === 'string') &&
    isKind(value['kind']) &&
    (value['subject'] === null || typeof value['subject'] === 'string') &&
    typeof value['sinceIso'] === 'string' &&
    typeof value['gating'] === 'boolean' &&
    isCount(value['ageDays']) &&
    isStringArray(value['gatesLanes']) &&
    isStringArray(value['namesLanes']) &&
    isStringArray(value['questionIds']) &&
    CLEARS.has(value['closedBy'] as string) &&
    isStringArray(value['commands'])
  );
}

function isSourceReading(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['source'] === 'string' &&
    (value['status'] === 'read' || value['status'] === 'not-read') &&
    (value['reason'] === undefined || typeof value['reason'] === 'string')
  );
}

function isTodoList(value: unknown): value is OwnerTodoList {
  return (
    isRecord(value) &&
    value['schemaVersion'] === 1 &&
    typeof value['readAtIso'] === 'string' &&
    Array.isArray(value['sources']) &&
    value['sources'].every(isSourceReading) &&
    typeof value['complete'] === 'boolean' &&
    isCounts(value['counts']) &&
    (value['parksWithoutItem'] === null || isCount(value['parksWithoutItem'])) &&
    Array.isArray(value['entries']) &&
    value['entries'].every(isEntry)
  );
}

async function readOpenList(runtime: FleetCliRuntime, nowIso: string): Promise<OwnerTodoList | null> {
  try {
    const result = await runtime.execution.readOwnerTodo.readOwnerTodo({ nowIso });
    return result.outcome === 'read' && isTodoList(result.todo) ? result.todo : null;
  } catch {
    return null;
  }
}

function countsOf(rows: readonly OwnerTodoEntry[]): OwnerTodoCounts {
  return {
    total: rows.length,
    gating: rows.filter((row) => row.gating).length,
    yours: rows.filter((row) => row.closedBy === 'owner').length,
    clearsItself: rows.filter((row) => row.closedBy !== 'owner').length,
  };
}

/** Open questions the project filter alone leaves out: a question has no project. */
function questionsHiddenByProject(todo: OwnerTodoList, flags: TodoFlags): number {
  return todo.entries.filter(
    (row) => row.origin === 'question' && row.projectId === null && (flags.kind === undefined || row.kind === flags.kind),
  ).length;
}

/** A new list holding the rows the filters keep, with plain subjects and recounted totals. */
function narrowed(todo: OwnerTodoList, flags: TodoFlags): OwnerTodoList {
  const entries = todo.entries
    .filter((row) => flags.project === undefined || row.projectId === flags.project)
    .filter((row) => flags.kind === undefined || row.kind === flags.kind)
    .map((row) => ({
      ...row,
      subject: typeof row.subject === 'string' && isPlainText(row.subject) ? row.subject : null,
    }));
  return { ...todo, counts: countsOf(entries), entries };
}

function closedRow(listed: unknown, state: ClosedRow['state']): ReadRow | null {
  const item = isRecord(listed) ? listed['item'] : undefined;
  if (!isRecord(item)) return null;
  const { itemId, projectId, kind, subject } = item;
  const closedAt: unknown = ownerItemLeftAtIso(item as unknown as OwnerItemRecord) ?? undefined;
  const atIso = closedAt ?? item['createdAtIso'];
  if (typeof itemId !== 'string' || typeof projectId !== 'string' || !isKind(kind)) return null;
  if (typeof atIso !== 'string' || Number.isNaN(Date.parse(atIso))) return null;
  const plain = isOwnerItemSubject(subject) && isPlainText(subject) ? subject : null;
  return { id: itemId, projectId, kind, subject: plain, state, atIso, timed: closedAt !== undefined };
}

/** Every row of one state that left the open list since `leftSinceIso`, or null when the list was not read in full. */
async function readState(
  runtime: FleetCliRuntime,
  flags: TodoFlags,
  state: ClosedRow['state'],
  leftSinceIso: string,
): Promise<readonly ReadRow[] | null> {
  try {
    const result = await runtime.coordination.listOwnerItemsReadOnly.listOwnerItems({
      state,
      leftSinceIso,
      ...(flags.project === undefined ? {} : { projectId: flags.project }),
      ...(flags.kind === undefined ? {} : { kind: flags.kind }),
    });
    if (result.outcome !== 'listed' || result.truncated !== false || !Array.isArray(result.items)) return null;
    const rows = result.items.map((listed) => closedRow(listed, state));
    return rows.every((row) => row !== null) ? (rows as ReadRow[]) : null;
  } catch {
    return null;
  }
}

async function readRecentClosed(
  runtime: FleetCliRuntime,
  flags: TodoFlags,
  now: Date,
): Promise<RecentClosed | null> {
  const since = new Date(now.getTime() - RECENT_WINDOW_MS).toISOString();
  const closed = await readState(runtime, flags, 'closed', since);
  const withdrawn = await readState(runtime, flags, 'withdrawn', since);
  if (closed === null || withdrawn === null) return null;
  const rows: ClosedRow[] = [];
  let leftOut = 0;
  for (const { timed, ...row } of [...closed, ...withdrawn]) {
    const age = now.getTime() - Date.parse(row.atIso);
    if (age < 0 || (!timed && age > RECENT_WINDOW_MS)) leftOut += 1;
    else if (age <= RECENT_WINDOW_MS) rows.push(row);
  }
  return { rows, leftOut };
}

/** Store-supplied ids and commands reach a terminal, so only plain text is printed. */
function printable(text: string): string {
  return isPlainText(text) ? text : '(unprintable)';
}

function entryLines(row: OwnerTodoEntry): string[] {
  const project = row.projectId === null ? '-' : printable(row.projectId);
  const gates = row.gatesLanes.length === 0 ? '' : `; gates ${row.gatesLanes.map(printable).join(', ')}`;
  return [
    `  ${printable(row.id)}  ${row.kind}  ${project}  ${row.ageDays}d  ${row.subject ?? '(no subject)'}`,
    `    ${CLEARS.get(row.closedBy)}${gates}`,
    ...row.commands.map((command) => `    ${printable(command)}`),
  ];
}

/** `unread`: a source of this group was not read, so an empty group says nothing about it. */
function groupLines(title: string, rows: readonly OwnerTodoEntry[], unread: boolean): string[] {
  const empty = unread ? '  (not read)' : '  (none)';
  const body = rows.length === 0 ? [empty] : rows.flatMap(entryLines);
  return [`${title} (${rows.length})`, ...body];
}

function leftOutLines(leftOut: number): string[] {
  if (leftOut === 0) return [];
  const what = leftOut === 1 ? 'item is' : 'items are';
  return [`${leftOut} closed or withdrawn ${what} not shown: the closing time is missing or in the future`];
}

function closedLines(recent: RecentClosed | null): string[] {
  if (recent === null) return [CLOSED_HEADING, '  (not read)'];
  const { rows } = recent;
  const body = rows.map(
    (row) =>
      `  ${printable(row.id)}  ${row.kind}  ${printable(row.projectId)}  ${row.state} ${row.atIso}  ${row.subject ?? '(no subject)'}`,
  );
  const listed = body.length === 0 ? ['  (none)'] : body;
  return [`${CLOSED_HEADING} (${rows.length})`, ...listed, ...leftOutLines(recent.leftOut)];
}

/** The sources that failed; a source that is never read (no reason given) does not count. */
function unreadNames(todo: OwnerTodoList, closedFailed: boolean): string {
  const names: string[] = todo.sources
    .filter((source) => source.status === 'not-read' && source.reason !== undefined)
    .map((source) => printable(source.source));
  if (closedFailed) names.push('closed and withdrawn items');
  return names.length === 0 ? 'some sources' : names.join(', ');
}

function hiddenLines(hidden: number): string[] {
  if (hidden === 0) return [];
  const what = hidden === 1 ? 'open question is' : 'open questions are';
  return [`${hidden} ${what} not shown: a question has no project`];
}

/** `recent` is undefined without `--all` and null when that read failed. */
function textView(todo: OwnerTodoList, recent: RecentClosed | null | undefined, hidden: number): string {
  const open = todo.entries.filter((row) => !row.gating);
  const failed = new Set(todo.sources.filter((source) => source.status === 'not-read').map((source) => source.source));
  const noItems = failed.has('owner-items');
  const eitherUnread = noItems || failed.has('questions');
  const lines = [
    ...(todo.complete ? [] : [`Incomplete: not read: ${unreadNames(todo, recent === null)}`]),
    ...groupLines('Blocking lanes', todo.entries.filter((row) => row.gating), eitherUnread),
    ...groupLines('Yours to do', open.filter((row) => row.closedBy === 'owner'), noItems),
    ...groupLines('Clears on its own', open.filter((row) => row.closedBy !== 'owner'), eitherUnread),
    ...hiddenLines(hidden),
    ...(recent === undefined ? [] : closedLines(recent)),
  ];
  return lines.join('\n');
}

export async function todoCommand(
  argv: readonly string[],
  io: CliIo,
  openRuntime: () => FleetCliRuntime | null,
  options: TodoCliOptions = {},
): Promise<number> {
  const flags = parseFlags(argv);
  if (flags === null) {
    io.stderr(`${USAGE_ERROR}\n${TODO_HELP}\n`);
    return 2;
  }
  if (flags.help) {
    io.stdout(`${TODO_HELP}\n`);
    return 0;
  }
  const usageError = (): number => {
    io.stderr(`${USAGE_ERROR}\n${TODO_HELP}\n`);
    return 2;
  };
  if (flags.since !== undefined && !flags.digest) return usageError();
  if (flags.digest && (flags.json || flags.all)) return usageError();
  const now = options.now?.() ?? new Date();
  let digestSince: string | undefined;
  if (flags.digest) {
    const resolved = resolveDigestSinceIso(flags.since, now);
    if (resolved === null) return usageError();
    digestSince = resolved;
  }
  // Opened only now, so help and usage errors touch no installation and no state.
  const runtime = openRuntime();
  if (runtime === null) return 2;
  const read = await readOpenList(runtime, now.toISOString());
  if (read === null) {
    io.stderr(`${LIST_UNREADABLE}\n`);
    return 1;
  }
  const recent = flags.all ? await readRecentClosed(runtime, flags, now) : undefined;
  if (recent === null) io.stderr(`${CLOSED_UNREADABLE}\n`);
  const todo = { ...narrowed(read, flags), complete: read.complete && recent !== null };
  if (digestSince !== undefined) {
    io.stdout(`${formatTodoDigest(todo, digestSince)}\n`);
    return isTodoDigestIncomplete(todo) ? 1 : 0;
  }
  const hidden = flags.project === undefined ? undefined : questionsHiddenByProject(read, flags);
  const printed = {
    ...todo,
    ...(recent === undefined ? {} : { recentClosed: recent?.rows ?? null }),
    ...(recent ? { recentClosedLeftOut: recent.leftOut } : {}),
    ...(hidden === undefined ? {} : { questionsHiddenByProject: hidden }),
  };
  io.stdout(`${flags.json ? JSON.stringify(printed) : textView(todo, recent, hidden ?? 0)}\n`);
  return todo.complete ? 0 : 1;
}
