import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../../lib/plain-snapshot";
import type {
  OwnerTodoClosedBy,
  OwnerTodoEntry,
  OwnerTodoKind,
  OwnerTodoList,
} from "./todo-wire";

export const TODO_GROUPS = ["blocking", "yours", "clears"] as const;

export type TodoGroup = (typeof TODO_GROUPS)[number];

export const TODO_GROUP_TITLES: Record<TodoGroup, string> = {
  blocking: "Blocking lanes",
  yours: "Yours to do",
  clears: "Clears on its own",
};

export function groupForEntry(entry: OwnerTodoEntry): TodoGroup {
  if (entry.gating) return "blocking";
  if (
    entry.origin === "owner-item" &&
    (entry.kind === "secret" ||
      entry.kind === "backup" ||
      entry.kind === "other")
  ) {
    return "yours";
  }
  return "clears";
}

export function sortTodoEntries(
  entries: readonly OwnerTodoEntry[],
): OwnerTodoEntry[] {
  return [...entries].sort((a, b) => {
    if (a.gating !== b.gating) return a.gating ? -1 : 1;
    if (a.sinceIso !== b.sinceIso) {
      return a.sinceIso < b.sinceIso ? -1 : 1;
    }
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
}

export function groupTodoEntries(
  entries: readonly OwnerTodoEntry[],
): Record<TodoGroup, OwnerTodoEntry[]> {
  const groups: Record<TodoGroup, OwnerTodoEntry[]> = {
    blocking: [],
    yours: [],
    clears: [],
  };
  for (const entry of sortTodoEntries(entries)) {
    groups[groupForEntry(entry)].push(entry);
  }
  return groups;
}

export function todoBadgeCount(list: OwnerTodoList): number {
  return list.counts.total;
}

const CLOSED_BY_TEXT: Record<OwnerTodoClosedBy, string> = {
  owner: "yours to mark done",
  "merge-observed": "clears when the merge is observed",
  "recorded-choice": "clears when the choice is recorded",
  answer: "clears when the question is answered",
};

export interface TodoResolvedNotice {
  readonly subject: string;
  readonly action: "done" | "withdraw";
  readonly outcome: "resolved" | "unchanged";
}

/** The page notice after one successful owner-item write. */
export function todoResolvedText(notice: TodoResolvedNotice): string {
  if (notice.outcome === "unchanged") {
    return "Already resolved, nothing was changed: " + notice.subject;
  }
  return (notice.action === "withdraw" ? "Withdrawn: " : "Recorded as done: ") + notice.subject;
}

export function todoClosedByText(closedBy: OwnerTodoClosedBy): string {
  return CLOSED_BY_TEXT[closedBy];
}

export function todoAgeText(ageDays: number): string {
  if (typeof ageDays !== "number" || !Number.isFinite(ageDays) || ageDays <= 0) {
    return "today";
  }
  if (ageDays === 1) return "1 day";
  return `${ageDays} days`;
}

export function todoRowLabel(entry: OwnerTodoEntry): string {
  if (entry.origin === "question") return "Question";
  return entry.kind.charAt(0).toUpperCase() + entry.kind.slice(1);
}

export function todoRowHref(entry: OwnerTodoEntry): string | null {
  if (entry.origin === "question") return "/questions";
  return null;
}

export function todoUnreadSources(list: OwnerTodoList): string[] {
  return list.sources
    .filter((source) => source.status === "not-read")
    .map((source) => source.source);
}

const ALLOWED_TODO_ENTRY_KEYS = [
  "origin",
  "id",
  "projectId",
  "kind",
  "subject",
  "sinceIso",
  "ageDays",
  "gating",
  "gatesLanes",
  "namesLanes",
  "questionIds",
  "closedBy",
  "commands",
] as const;

const TODO_KINDS: readonly OwnerTodoKind[] = [
  "merge",
  "secret",
  "decision",
  "backup",
  "other",
];
const TODO_KIND_SET: ReadonlySet<string> = new Set(TODO_KINDS);
const CLOSED_BY_VALUES: ReadonlySet<string> = new Set<OwnerTodoClosedBy>([
  "owner",
  "merge-observed",
  "recorded-choice",
  "answer",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function readStringList(value: unknown): readonly string[] | null {
  const items = snapshotPlainArray(value, 1024);
  if (items === null) return null;
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

/** A fresh, validated copy of one wire row, or null when any field is wrong. */
export function readTodoEntry(raw: unknown): OwnerTodoEntry | null {
  const r = snapshotPlainRecord(raw, ALLOWED_TODO_ENTRY_KEYS);
  if (r === null) return null;
  const { origin, id, projectId, kind, subject, sinceIso, ageDays, gating } = r;
  const { closedBy } = r;
  if (origin !== "owner-item" && origin !== "question") return null;
  if (!isNonEmptyString(id) || !isNonEmptyString(sinceIso)) return null;
  if (!isStringOrNull(projectId) || !isStringOrNull(subject)) return null;
  if (typeof kind !== "string" || !TODO_KIND_SET.has(kind)) {
    return null;
  }
  if (typeof ageDays !== "number" || !Number.isFinite(ageDays) || ageDays < 0) {
    return null;
  }
  if (typeof gating !== "boolean") return null;
  if (
    typeof closedBy !== "string" ||
    !CLOSED_BY_VALUES.has(closedBy)
  ) {
    return null;
  }
  const gatesLanes = readStringList(r.gatesLanes);
  const namesLanes = readStringList(r.namesLanes);
  const questionIds = readStringList(r.questionIds);
  const commands = readStringList(r.commands);
  if (
    gatesLanes === null ||
    namesLanes === null ||
    questionIds === null ||
    commands === null
  ) {
    return null;
  }
  return {
    origin,
    id,
    projectId,
    kind: kind as OwnerTodoKind,
    subject,
    sinceIso,
    ageDays,
    gating,
    gatesLanes,
    namesLanes,
    questionIds,
    closedBy: closedBy as OwnerTodoClosedBy,
    commands,
  };
}

export interface TodoFilter {
  readonly project: string;
  readonly kind: OwnerTodoKind | "all";
}

export const DEFAULT_TODO_FILTER: TodoFilter = { project: "all", kind: "all" };

/** A safe filter: anything unreadable falls back to showing everything. */
export function readTodoFilter(raw: unknown): TodoFilter {
  const r = snapshotPlainRecord(raw, ["project", "kind"]);
  if (r === null) return { ...DEFAULT_TODO_FILTER };
  const project = isNonEmptyString(r.project) ? r.project : "all";
  const kind =
    typeof r.kind === "string" && TODO_KIND_SET.has(r.kind)
      ? (r.kind as OwnerTodoKind)
      : "all";
  return { project, kind };
}

export function filterTodoEntries(
  entries: readonly OwnerTodoEntry[],
  filter: unknown,
): OwnerTodoEntry[] {
  const f = readTodoFilter(filter);
  return entries.filter(
    (entry) =>
      (f.project === "all" || entry.projectId === f.project) &&
      (f.kind === "all" || entry.kind === f.kind),
  );
}

export type TodoViewState = "station-empty" | "filtered-empty" | "rows";

export interface TodoViewModel {
  readonly state: TodoViewState;
  readonly unreadable: boolean;
  readonly hiddenCount: number;
  readonly skipped: number;
  readonly groups: Record<TodoGroup, OwnerTodoEntry[]>;
}

function emptyGroups(): Record<TodoGroup, OwnerTodoEntry[]> {
  return { blocking: [], yours: [], clears: [] };
}

export function todoViewModel(
  entries: unknown,
  filter: unknown,
): TodoViewModel {
  const items = snapshotPlainArray(entries);
  if (items === null) {
    return {
      state: "station-empty",
      unreadable: true,
      hiddenCount: 0,
      skipped: 0,
      groups: emptyGroups(),
    };
  }
  const valid: OwnerTodoEntry[] = [];
  let skipped = 0;
  for (const item of items) {
    const entry = readTodoEntry(item);
    if (entry === null) skipped += 1;
    else valid.push(entry);
  }
  if (valid.length === 0 && skipped === 0) {
    return {
      state: "station-empty",
      unreadable: false,
      hiddenCount: 0,
      skipped: 0,
      groups: emptyGroups(),
    };
  }
  const filtered = filterTodoEntries(valid, filter);
  const hiddenCount = valid.length - filtered.length;
  const groups = groupTodoEntries(filtered);
  return {
    state: filtered.length === 0 ? "filtered-empty" : "rows",
    unreadable: false,
    hiddenCount,
    skipped,
    groups,
  };
}

/** Distinct, sorted project ids present in the readable rows. */
export function todoProjectOptions(entries: unknown): string[] {
  const items = snapshotPlainArray(entries);
  if (items === null) return [];
  const ids = new Set<string>();
  for (const item of items) {
    const entry = readTodoEntry(item);
    if (entry !== null && entry.projectId !== null) ids.add(entry.projectId);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export const TODO_KIND_OPTIONS = TODO_KINDS;

export interface TodoListHeader {
  readonly entries: unknown;
  readonly rowCount: number;
  readonly complete: boolean;
  readonly parksWithoutItem: number | null;
  readonly unreadSources: readonly string[];
}

const SOURCE_FIELDS = [
  "source",
  "repository",
  "readAtIso",
  "status",
  "reason",
] as const;

/** Names of the sources whose status is "not-read"; null when the list is unreadable. */
function readUnreadSources(sources: readonly unknown[] | null): string[] | null {
  if (sources === null) return null;
  const unread: string[] = [];
  for (const item of sources) {
    const src = snapshotPlainRecord(item, SOURCE_FIELDS);
    if (src?.status === "not-read" && typeof src.source === "string") {
      unread.push(src.source);
    }
  }
  return unread;
}

/** Reads the list envelope through snapshots; `entries` stays raw for todoViewModel. */
export function readTodoListHeader(list: unknown): TodoListHeader {
  const r = snapshotPlainRecord(list, [
    "schemaVersion",
    "readAtIso",
    "sources",
    "complete",
    "counts",
    "parksWithoutItem",
    "entries",
  ]);
  const unread = readUnreadSources(r === null ? null : snapshotPlainArray(r.sources));
  const entries: unknown = r === null ? undefined : r.entries;
  const rows = snapshotPlainArray(entries);
  const parks = r === null ? null : r.parksWithoutItem;
  return {
    entries,
    rowCount: rows === null ? 0 : rows.length,
    complete: r?.complete === true && unread !== null,
    parksWithoutItem:
      typeof parks === "number" && Number.isFinite(parks) ? parks : null,
    unreadSources: unread ?? [],
  };
}
