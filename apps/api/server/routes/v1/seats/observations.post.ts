import { defineEventHandler, setResponseStatus, type H3Event } from "h3";
import { workComposition } from "../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId } from "../../../wiring/work/errors";
import { readObjectBody } from "../../../wiring/http-input";

// POST /v1/seats/observations - record one external seat observation. The
// transport (`via`) is set server-side ("mcp") and never read from the body;
// `dryRun` is the only body field the route interprets itself, and it is
// removed before the payload reaches the use case. Every failure path is a
// deterministic typed status and code that never echoes the raw input, a
// path or an internal error message.

const CODE_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function refusalStatus(code: string): { status: number; code: string } {
  switch (code) {
    case "invalid-input":
      return { status: 400, code: "INVALID_REQUEST" };
    case "subject-not-found":
      return { status: 404, code: "NOT_FOUND" };
    case "seat-mismatch":
    case "subject-has-result":
      return { status: 409, code: "CONFLICT" };
    case "not-wired":
      return { status: 501, code: "NOT_IMPLEMENTED" };
    default:
      return { status: 503, code: "STORE_UNAVAILABLE" };
  }
}

/** The status/code of a body-read refusal, or null when the error is not one. */
function bodyReadStatus(error: unknown): { status: number; code: string } | null {
  const status =
    typeof error === "object" && error !== null && "statusCode" in error
      ? (error as { statusCode?: unknown }).statusCode
      : undefined;
  if (status === 400) {
    return { status: 400, code: "INVALID_REQUEST" };
  }
  if (status === 413) {
    return { status: 413, code: "PAYLOAD_TOO_LARGE" };
  }
  return null;
}

export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    let body: Record<string, unknown>;
    try {
      body = await readObjectBody(event, { keepNowIso: true });
    } catch (error) {
      const mapped = bodyReadStatus(error);
      if (mapped === null) {
        throw error;
      }
      setResponseStatus(event, mapped.status);
      return envelope(operationId, mapped.code);
    }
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
      const mapped = refusalStatus(result.code);
      setResponseStatus(event, mapped.status);
      return envelope(operationId, mapped.code, {
        outcome: "refused",
        code: CODE_SHAPE.test(result.code) ? result.code : "unknown",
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
