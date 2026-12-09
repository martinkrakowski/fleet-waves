import { defineEventHandler, setResponseStatus } from "h3";
import { workComposition } from "../../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../../wiring/work/errors";
import { routeParam } from "../../../../wiring/http-input";

// GET /v1/work-orders/:id/seats — the seat assignments of one work order: its
// implementer attempts and review rows with cooling, billing and family checks.
// A read: the use case reads through read-only stores and raises no attention item.
function statusErrorOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : null;
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const workOrderId = routeParam(event, "id");
    const result = await workComposition().readSeatAssignments.execute({ workOrderId });
    if (result.outcome === "not-found") {
      setResponseStatus(event, 404);
      return envelope(operationId, "NOT_FOUND");
    }
    if (result.outcome === "rejected") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    if (result.outcome === "unavailable") {
      setResponseStatus(event, 503);
      return envelope(operationId, "STORE_UNAVAILABLE");
    }
    return envelope(operationId, "OK", result);
  } catch (error) {
    if (statusErrorOf(error) === 400) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    const mapping = mapWorkError(error);
    if (mapping) {
      setResponseStatus(event, mapping.status);
      return envelope(operationId, mapping.code);
    }
    setResponseStatus(event, 500);
    return envelope(operationId, "INTERNAL_ERROR");
  }
});
