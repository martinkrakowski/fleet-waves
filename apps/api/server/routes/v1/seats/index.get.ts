import { defineEventHandler, getQuery, setResponseStatus } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../wiring/work/errors";

// GET /v1/seats — the read-only seat catalogue, plan, unhealthy seats and
// rotation policy. The route takes no query: any key is a client error with a
// fixed envelope that never echoes the input. An absent or unreadable catalogue
// is a 200 answer (`absent` / `unknown`), never a defaulted catalogue.
export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    if (Object.keys(getQuery(event)).length > 0) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    const result = await workComposition().readSeatCatalog.execute({});
    if (result.outcome === "unknown" && result.reason === "invalid-request") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    return envelope(operationId, "OK", result);
  } catch (error) {
    const mapping = mapWorkError(error);
    if (mapping) {
      setResponseStatus(event, mapping.status);
      return envelope(operationId, mapping.code);
    }
    setResponseStatus(event, 500);
    return envelope(operationId, "INTERNAL_ERROR");
  }
});
