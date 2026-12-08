import { defineEventHandler, setResponseStatus } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../wiring/work/errors";
import { readQueryRecord } from "../../../wiring/http-input";

// GET /v1/seats/next — the advisory seat preview for one (project, role, kind).
// The use case owns the closed query contract and answers every failure as a
// typed refusal; this route only maps the refusal reason to a status. A refusal
// body carries the fixed reason code and never the request, a path or an
// internal error message. The preview reads, never takes a ticket.
const REASON_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function refusalStatus(reason: string): { status: number; code: string } {
  switch (reason) {
    case "invalid-request":
      return { status: 400, code: "INVALID_REQUEST" };
    case "work-order-not-found":
      return { status: 404, code: "NOT_FOUND" };
    case "not-wired":
      return { status: 501, code: "NOT_IMPLEMENTED" };
    default:
      return { status: 503, code: "STORE_UNAVAILABLE" };
  }
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    if (
      typeof query.round === "string" &&
      /^\d+$/.test(query.round) &&
      Number.isSafeInteger(Number(query.round))
    ) {
      query.round = Number(query.round);
    }
    const result = await workComposition().previewSeatSelection.execute(query);
    if (result.outcome === "refused") {
      const mapped = refusalStatus(result.reason);
      setResponseStatus(event, mapped.status);
      return envelope(operationId, mapped.code, {
        outcome: "refused",
        reason: REASON_SHAPE.test(result.reason) ? result.reason : "unknown",
      });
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
