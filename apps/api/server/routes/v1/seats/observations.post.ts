import { defineEventHandler, setResponseStatus } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import {
  envelope,
  mapWorkError,
  newOperationId,
  type ApiErrorMapping,
} from "../../../wiring/work/errors";
import { readObjectBody } from "../../../wiring/http-input";

// POST /v1/seats/observations — records one cooling observation for a seat seen
// outside fleet's runner. `via` is fixed to "mcp" here and is never read from the
// body; `dryRun` is the only transport flag and must be a boolean. The use case
// owns the subject, window and store checks, and every refusal maps by its code to
// a fixed status. No input, path or internal message is echoed.
const REFUSAL_MAPPINGS: Readonly<Record<string, ApiErrorMapping>> = {
  "invalid-input": { status: 400, code: "INVALID_REQUEST" },
  "subject-not-found": { status: 404, code: "NOT_FOUND" },
  "seat-mismatch": { status: 409, code: "CONFLICT" },
  "subject-has-result": { status: 409, code: "CONFLICT" },
  "not-wired": { status: 501, code: "NOT_IMPLEMENTED" },
  "store-error": { status: 503, code: "STORE_UNAVAILABLE" },
  "clock-error": { status: 503, code: "STORE_UNAVAILABLE" },
};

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
    const body = await readObjectBody(event, { keepNowIso: true });
    if (Object.hasOwn(body, "dryRun") && typeof body.dryRun !== "boolean") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    const dryRun = body.dryRun === true;
    const payload = { ...body };
    delete payload.dryRun;
    const result = await workComposition().recordSeatObservation.execute(payload, "mcp", {
      dryRun,
    });
    if (result.outcome === "refused") {
      const mapping = REFUSAL_MAPPINGS[result.code];
      if (mapping === undefined) {
        setResponseStatus(event, 500);
        return envelope(operationId, "INTERNAL_ERROR");
      }
      setResponseStatus(event, mapping.status);
      return envelope(operationId, mapping.code, { outcome: "refused", code: result.code });
    }
    return envelope(operationId, "OK", result);
  } catch (error) {
    const status = statusErrorOf(error);
    if (status === 400 || status === 413) {
      setResponseStatus(event, status);
      return envelope(operationId, status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST");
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
