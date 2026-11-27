import type {
  OwnerTodoClosedBy,
  OwnerTodoEntry,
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

export function todoClosedByText(closedBy: OwnerTodoClosedBy): string {
  return CLOSED_BY_TEXT[closedBy];
}

export function todoAgeText(ageDays: number): string {
  if (ageDays <= 0) return "today";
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

export const TODO_KIND_FILTERS = [
  "all",
  "merge",
  "secret",
  "decision",
  "backup",
  "other",
] as const;

export type TodoKindFilter = (typeof TODO_KIND_FILTERS)[number];

export function parseKindFilter(
  value: string | null | undefined,
): TodoKindFilter {
  if (typeof value !== "string") {
    return "all";
  }
  const match = TODO_KIND_FILTERS.find((kind) => kind === value);
  return match ?? "all";
}

export function parseProjectFilter(value: string | null | undefined): string {
  if (typeof value !== "string") {
    return "all";
  }
  const trimmed = value.trim();
  return trimmed === "" ? "all" : trimmed;
}

const NOT_CONFIGURED_FALLBACK = "api boundary is not configured";

export function todoRefreshSource(
  view: "listed" | "empty" | "error" | "not-configured",
  reason?: string,
): { readonly source: "api" | "fixture-fallback"; readonly fallbackReason: string | null } {
  if (view === "not-configured") {
    return {
      source: "fixture-fallback",
      fallbackReason: NOT_CONFIGURED_FALLBACK,
    };
  }
  if (view === "error") {
    return {
      source: "fixture-fallback",
      fallbackReason: reason ?? "api error",
    };
  }
  return { source: "api", fallbackReason: null };
}

/**
 * Safe read of `projectId`: malformed entries and throwing getters are treated
 * as no project instead of breaking the collection.
 */
function safeProjectId(item: unknown): string | null {
  if (typeof item !== "object" || item === null) {
    return null;
  }
  try {
    const value = (item as { projectId?: unknown }).projectId;
    return typeof value === "string" && value.trim() !== ""
      ? value.trim()
      : null;
  } catch {
    return null;
  }
}

export function todoProjects(
  entries: readonly OwnerTodoEntry[],
): string[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const projects = new Set<string>();
  for (const item of entries) {
    const project = safeProjectId(item);
    if (project !== null) {
      projects.add(project);
    }
  }
  return [...projects].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function filterTodoEntries(
  entries: readonly OwnerTodoEntry[],
  filter: { readonly project: string; readonly kind: TodoKindFilter },
): OwnerTodoEntry[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const visible: OwnerTodoEntry[] = [];
  for (const item of entries) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    // Probe all accessors that grouping/sorting later reads (`projectId`,
    // `kind`, `gating`) even when the corresponding filter is "all": a
    // throwing getter marks the entry as malformed, so it is skipped here
    // instead of breaking grouping/rendering downstream.
    let project: unknown;
    let kind: unknown;
    try {
      project = (item as { projectId?: unknown }).projectId;
      kind = (item as { kind?: unknown }).kind;
      void (item as { gating?: unknown }).gating;
    } catch {
      continue;
    }
    if (typeof project !== "string" && project !== null) {
      continue;
    }
    if (typeof project === "string" && project.trim() === "") {
      continue;
    }
    if (typeof kind !== "string") {
      continue;
    }
    const entryProject = typeof project === "string" ? project.trim() : null;
    if (
      filter.project !== "all" &&
      entryProject !== filter.project.trim()
    ) {
      continue;
    }
    if (filter.kind !== "all" && kind !== filter.kind) {
      continue;
    }
    visible.push(item);
  }
  return visible;
}
