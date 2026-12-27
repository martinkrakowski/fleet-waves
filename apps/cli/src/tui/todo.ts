/**
 * The plain-text body of the read-only To-do screen: counts, notices and the
 * three groups of the owner to-do list. Pure — it never writes and never calls
 * HTTP. Every stored text is stripped of control characters before printing.
 */
import type { OwnerTodoEntry, OwnerTodoList } from '@fleet/work-execution';

import { printable } from './input.js';

function unreadSourceNames(list: OwnerTodoList): string {
  const names = list.sources
    .filter((source) => source.status === 'not-read' && source.reason !== undefined)
    .map((source) => printable(source.source));
  return names.length === 0 ? 'some sources' : names.join(', ');
}

function isUnread(list: OwnerTodoList, source: 'owner-items' | 'questions'): boolean {
  return list.sources.some((reading) => reading.source === source && reading.status === 'not-read');
}

function rowLine(row: OwnerTodoEntry): string {
  const kind = printable(row.kind);
  const subject = row.subject === null ? '(no subject)' : printable(row.subject);
  const project = row.projectId === null ? '-' : printable(row.projectId);
  const closedBy = printable(row.closedBy);
  return `  [${kind}] ${subject} · ${project} · ${row.ageDays}d · ${closedBy}`;
}

function groupLines(title: string, rows: readonly OwnerTodoEntry[]): string[] {
  if (rows.length === 0) return [`${title} (0)`, '  (none)'];
  return [`${title} (${rows.length})`, ...rows.map(rowLine)];
}

/** The To-do screen's lines as plain text; no trailing newline. */
export function todoText(list: OwnerTodoList): string {
  const { total, gating, yours, clearsItself } = list.counts;
  const parks = list.parksWithoutItem;
  const noItemsUnread = isUnread(list, 'owner-items');
  const questionsUnread = isUnread(list, 'questions');
  const lines: string[] = [
    `total ${total} · gating ${gating} · yours ${yours} · clears on its own ${clearsItself}`,
    ...(parks !== null && parks > 0 ? [`${parks} parks without an owner item · see the board`] : []),
    ...(list.complete ? [] : [`unread sources: ${unreadSourceNames(list)}`]),
  ];
  if (list.complete && list.entries.length === 0 && !noItemsUnread && !questionsUnread) {
    lines.push('no owner to-dos recorded');
    return lines.join('\n');
  }
  const open = list.entries.filter((row) => !row.gating);
  lines.push(
    ...groupLines('Blocking lanes', list.entries.filter((row) => row.gating)),
    ...groupLines('Yours to do', open.filter((row) => row.closedBy === 'owner')),
    ...groupLines('Clears on its own', open.filter((row) => row.closedBy !== 'owner')),
  );
  return lines.join('\n');
}
