import { defineEventHandler, setResponseStatus } from "h3";
import { workComposition } from "../../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../../wiring/work/errors";
import { routeParam } from "../../../../wiring/http-input";

// GET /v1/work-orders/:id/seats - one work order's implementer seat
// assignments and review seats. The read is read-only end to end: the use
// case is wired with read-only store adapters and no attention port, so a
// GET never mutates state and never raises an item. Every failure path is a
// deterministic typed status and code that never echoes the parameter, a
// path or an internal error message.

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    let workOrderId: string;
    try {
      workOrderId = routeParam(event, "id");
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "statusCode" in error
          ? (error as { statusCode?: unknown }).statusCode
          : undefined;
      if (status === 400) {
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST");
      }
      throw error;
    }
    const result = await workComposition().readSeatAssignments.execute({ workOrderId });
    switch (result.outcome) {
      case "found":
        return envelope(operationId, "OK", result);
      case "not-found":
        setResponseStatus(event, 404);
        return envelope(operationId, "NOT_FOUND");
      case "rejected":
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST");
      default:
        setResponseStatus(event, 503);
        return envelope(operationId, "STORE_UNAVAILABLE");
    }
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
