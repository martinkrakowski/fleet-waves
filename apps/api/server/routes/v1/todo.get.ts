import type { H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../wiring/work/errors";
import { readQueryRecord } from "../../wiring/http-input";

// TD4: GET /v1/todo — the owner's to-do read model. The route owns the closed
// query contract (project, kind, group) and the entry filtering; the use case
// owns the derivation. A refused query is a client error with a fixed message
// that never echoes the raw input; an incomplete read (a source that could not
// be read) keeps `complete: false` in the response, never an empty complete
// list.
const TODO_KINDS = new Set(["merge", "secret", "decision", "backup", "other"]);
const TODO_GROUPS = new Set(["gating", "yours", "clears-itself"]);
const ALLOWED_QUERY_KEYS = new Set(["project", "kind", "group"]);

/** True when `value` holds a C0 control character or DEL (checked by code point). */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index) as number;
    if (codePoint < 0x20 || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}

/** The query's single string field, or null when it is absent, not a plain string, or control-bearing. */
function singleStringQuery(
  query: Record<string, unknown>,
  key: string,
): { ok: true; value?: string } | { ok: false } {
  const raw = query[key];
  if (raw === undefined) {
    return { ok: true };
  }
  if (typeof raw !== "string") {
    return { ok: false };
  }
  if (hasControlCharacter(raw)) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

function filterEntry(
  entry: {
    projectId: string | null;
    kind: string;
    gating: boolean;
    closedBy: string;
  },
  project: string | undefined,
  kind: string | undefined,
  group: string | undefined,
): boolean {
  if (project !== undefined && entry.projectId !== project) {
    return false;
  }
  if (kind !== undefined && entry.kind !== kind) {
    return false;
  }
  if (group === "gating" && !entry.gating) {
    return false;
  }
  if (group === "yours" && entry.closedBy !== "owner") {
    return false;
  }
  if (group === "clears-itself" && entry.closedBy === "owner") {
    return false;
  }
  return true;
}

export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    for (const key of Object.keys(query)) {
      if (!ALLOWED_QUERY_KEYS.has(key)) {
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST");
      }
    }
    const project = singleStringQuery(query, "project");
    const kind = singleStringQuery(query, "kind");
    const group = singleStringQuery(query, "group");
    if (
      !project.ok ||
      !kind.ok ||
      !group.ok ||
      (kind.value !== undefined && !TODO_KINDS.has(kind.value)) ||
      (group.value !== undefined && !TODO_GROUPS.has(group.value))
    ) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }

    const result = await workComposition().readOwnerTodo.execute({
      nowIso: new Date().toISOString(),
    });
    if (result.outcome === "refused") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    const todo = result.todo;
    const entries = todo.entries.filter((entry) =>
      filterEntry(entry, project.value, kind.value, group.value),
    );
    const counts = {
      total: entries.length,
      gating: entries.filter((entry) => entry.gating).length,
      yours: entries.filter((entry) => entry.closedBy === "owner").length,
      clearsItself: entries.filter((entry) => entry.closedBy !== "owner").length,
    };
    return envelope(operationId, "OK", {
      schemaVersion: todo.schemaVersion,
      readAtIso: todo.readAtIso,
      sources: todo.sources,
      complete: todo.complete,
      counts,
      parksWithoutItem: todo.parksWithoutItem,
      entries,
    });
  } catch (error) {
    const refused = mapWorkError(error);
    if (refused) {
      setResponseStatus(event, refused.status);
      return envelope(operationId, refused.code);
    }
    setResponseStatus(event, 500);
    return envelope(operationId, "INTERNAL_ERROR");
  }
});
