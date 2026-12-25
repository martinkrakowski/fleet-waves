import { defineEventHandler, setResponseStatus } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import {
  envelope,
  mapWorkError,
  newOperationId,
} from "../../../wiring/work/errors";
import { readQueryRecord } from "../../../wiring/http-input";

// GET /v1/work-orders — the recorded work orders, newest update first, as
// nine-field views, bounded by ?limit=. Read-only: a rejected query is a
// client error and an unreadable store is unavailable, never an empty list.
const QUERY_NAMES: ReadonlySet<string> = new Set(["projectId", "state", "limit"]);

// The names as sent: the query parser and `readQueryRecord` drop some of them.
function hasUnknownQueryName(path: string): boolean {
  const start = path.indexOf("?");
  const query = start === -1 ? "" : path.slice(start + 1);
  return [...new URLSearchParams(query).keys()].some((name) => !QUERY_NAMES.has(name));
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    // The use case rejects `null`, and unconfigured it still answers 501 first.
    const result = await workComposition().listWorkOrders.execute(
      hasUnknownQueryName(event.path) ? null : readQueryRecord(event),
    );
    if (result.outcome === "listed") {
      return envelope(operationId, "OK", result);
    }
    if (result.outcome === "rejected") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST", result);
    }
    setResponseStatus(event, 503);
    return envelope(operationId, "STORE_UNAVAILABLE", result);
  } catch (error) {
    const mapping = mapWorkError(error);
    if (mapping) {
      setResponseStatus(event, mapping.status);
      return envelope(operationId, mapping.code);
    }
    throw error;
  }
});
