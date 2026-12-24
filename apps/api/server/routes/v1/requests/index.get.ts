import { defineEventHandler, setResponseStatus, type H3Event } from "h3";
import { readQueryRecord } from "../../../wiring/http-input";
import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  newOperationId,
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
} from "../../../wiring/operator/errors.js";
import { requestView } from "../../../wiring/operator/request-view.js";

// GET /v1/requests — the stored orchestrator requests as views. Read-only: a
// refused query is a client error and an unreadable store is unavailable,
// never an empty list.

/** Keys the query parser drops before the use case can refuse them. */
const RESERVED_KEYS = ["__proto__", "constructor", "prototype"];

function hasReservedKey(event: H3Event): boolean {
  const query = event.path.slice(event.path.indexOf("?") + 1);
  const keys = new URLSearchParams(query);
  return RESERVED_KEYS.some((key) => keys.has(key));
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    if (hasReservedKey(event)) {
      const failure = refusedEnvelope(operationId, "invalid orchestrator request list query");
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    const result = await getOperatorComposition().orchestratorRequests.list(
      readQueryRecord(event),
    );
    if (result.outcome === "ok") {
      return successEnvelope(operationId, {
        outcome: result.outcome,
        requests: result.requests.map(requestView),
        truncated: result.truncated,
      });
    }
    const failure =
      result.outcome === "refused"
        ? refusedEnvelope(operationId, result.reason)
        : storeUnavailableEnvelope(operationId);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
