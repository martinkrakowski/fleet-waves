/**
 * The plain-text morning digest of `fleet-v2 todo --digest`: a short, stable
 * summary built from the same read and shape check as the table. Pure — no
 * clock, no store, no writes. All stored text is printed only when it is plain
 * text, and no markdown or links are emitted.
 */

import { isPlainText, type OwnerTodoEntry, type OwnerTodoList } from '@fleet/work-execution';

import { ISO_WITH_ZONE } from './commands/payload.js';

/** The longest accepted `--since` value, checked before parsing it. */
export const SINCE_MAX_CHARS = 64;
/** The default look-back window for `New since`. */
export const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000;
const LISTED_ROWS = 5;
const RESERVED_VALUES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const CLEARS: ReadonlyMap<string, string> = new Map([
  ['owner', 'yours to mark done'],
  ['merge-observed', 'clears when the merge is observed'],
  ['recorded-choice', 'clears when the choice is recorded'],
  ['answer', 'clears when the question is answered'],
]);

function printable(text: string): string {
  return isPlainText(text) ? text : '(unprintable)';
}

/**
 * The `New since` cutoff: 24 hours before `now` when no flag was given, or the
 * given timestamp when it is plain ISO with an explicit zone and a parsable
 * instant. Null is a usage error for the caller to report.
 */
export function resolveDigestSinceIso(flag: string | undefined, now: Date): string | null {
  if (flag === undefined) return new Date(now.getTime() - DEFAULT_SINCE_MS).toISOString();
  if (flag.length === 0 || flag.length > SINCE_MAX_CHARS) return null;
  if (RESERVED_VALUES.has(flag)) return null;
  if (!ISO_WITH_ZONE.test(flag) || Number.isNaN(Date.parse(flag))) return null;
  return flag;
}

/** True when the digest must open with its INCOMPLETE line (and exit 1). */
export function isTodoDigestIncomplete(list: OwnerTodoList): boolean {
  return !list.complete || list.sources.some((source) => source.status === 'not-read');
}

function unreadNames(list: OwnerTodoList): string {
  const names = list.sources
    .filter((source) => source.status === 'not-read')
    .map((source) => printable(source.source));
  return names.length === 0 ? 'some sources' : names.join(', ');
}

function sinceOf(row: OwnerTodoEntry): string {
  return typeof row.sinceIso === 'string' ? row.sinceIso : '';
}

/** Oldest first by `sinceIso`, then by `id`; code-unit order for stability. */
function compareRows(a: OwnerTodoEntry, b: OwnerTodoEntry): number {
  const aSince = sinceOf(a);
  const bSince = sinceOf(b);
  if (aSince !== bSince) return aSince < bSince ? -1 : 1;
  const aId = printable(a.id);
  const bId = printable(b.id);
  if (aId !== bId) return aId < bId ? -1 : 1;
  return 0;
}

function rowLine(row: OwnerTodoEntry): string {
  const project = row.projectId === null ? '-' : printable(row.projectId);
  const subject = row.subject === null ? '(no subject)' : printable(row.subject);
  const gates = row.gatesLanes.length === 0 ? '' : `; gates ${row.gatesLanes.map(printable).join(', ')}`;
  const clears = CLEARS.get(row.closedBy) ?? '(unknown)';
  return `  ${printable(row.id)}  ${row.kind}  ${project}  ${row.ageDays}d  ${subject}  ${clears}${gates}`;
}

function sectionLines(title: string, rows: readonly OwnerTodoEntry[]): string[] {
  const body = rows.length === 0 ? ['  (none)'] : rows.map(rowLine);
  return [title, ...body];
}

function showingLines(title: string, rows: readonly OwnerTodoEntry[]): string[] {
  const heading = rows.length > LISTED_ROWS ? `${title} (showing ${LISTED_ROWS} of ${rows.length})` : `${title} (${rows.length})`;
  return sectionLines(heading, rows.slice(0, LISTED_ROWS));
}

function isNewSince(row: OwnerTodoEntry, sinceMs: number): boolean {
  if (Number.isNaN(sinceMs)) return false;
  const sinceIso = row.sinceIso;
  if (typeof sinceIso !== 'string') return false;
  const rowMs = Date.parse(sinceIso);
  return !Number.isNaN(rowMs) && rowMs >= sinceMs;
}

/** The whole digest as one plain-text string, without a trailing newline. */
export function formatTodoDigest(list: OwnerTodoList, sinceIso: string): string {
  const readAt = typeof list.readAtIso === 'string' ? printable(list.readAtIso) : '(unknown)';
  const { total, gating, yours, clearsItself } = list.counts;
  const gatingRows = list.entries.filter((row) => row.gating);
  const open = list.entries.filter((row) => !row.gating);
  const ownerRows = open.filter((row) => row.closedBy === 'owner').slice().sort(compareRows);
  const otherRows = open.filter((row) => row.closedBy !== 'owner').slice().sort(compareRows);
  const sinceMs = Date.parse(sinceIso);
  const newRows = list.entries.filter((row) => isNewSince(row, sinceMs)).slice().sort(compareRows);
  const parks = list.parksWithoutItem;
  const lines = [
    ...(isTodoDigestIncomplete(list) ? [`INCOMPLETE: unread sources: ${unreadNames(list)}`] : []),
    `To-do list at ${readAt}: total ${total}, gating ${gating}, yours ${yours}, clears on its own ${clearsItself}`,
    ...(parks !== null && parks > 0 ? [`Parks without an owner item: ${parks}`] : []),
    ...sectionLines(`Gating (${gatingRows.length})`, gatingRows),
    ...showingLines('Yours to do', ownerRows),
    ...showingLines('Clears on its own', otherRows),
    ...sectionLines(`New since ${sinceIso}`, newRows),
  ];
  return lines.join('\n');
}
