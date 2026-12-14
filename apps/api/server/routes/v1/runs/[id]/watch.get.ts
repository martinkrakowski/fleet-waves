import {
  defineEventHandler,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from "h3";
import { workComposition } from "../../../../wiring/work/composition";
import { envelope, mapWorkError, newOperationId, type ApiEnvelope } from "../../../../wiring/work/errors";
import { readQueryRecord, routeParam } from "../../../../wiring/http-input";

// AW4: GET /v1/runs/:id/watch — one bounded, read-only cursor-polling read of
// a lane run's redacted output stream. The id is validated by the use case, so
// a malformed id is a 400 INVALID_REQUEST; the query is a closed whitelist of
// `cursor` alone, and no rejected key or value is ever echoed.

const CURSOR_PATTERN = /^(?:0|[1-9]\d{0,15})$/;

function statusErrorOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : null;
}

function refused(
  event: Parameters<Parameters<typeof defineEventHandler>[0]>[0],
  operationId: string,
  reasonCode: string,
): ApiEnvelope {
  setResponseStatus(event, 400);
  return envelope(operationId, "INVALID_REQUEST", {
    outcome: "refused",
    exitCode: 1,
    reasonCode,
  });
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  setResponseHeader(event, "cache-control", "no-store");
  try {
    let runId: string;
    try {
      runId = routeParam(event, "id");
    } catch (error) {
      if (statusErrorOf(error) === 400) {
        return refused(event, operationId, "invalid-run-id");
      }
      throw error;
    }

    // The whitelist reads the RAW query, not `readQueryRecord`: that helper
    // strips `nowIso` before returning, and a request naming it must still be
    // refused like any other key.
    const rawKeys = Object.keys(getQuery(event) as Record<string, unknown>);
    if (rawKeys.some((key) => key !== "cursor")) {
      return refused(event, operationId, "invalid-request");
    }
    const query = readQueryRecord(event);
    let cursor: number | undefined;
    if (query.cursor !== undefined) {
      const raw = query.cursor;
      if (typeof raw !== "string" || !CURSOR_PATTERN.test(raw)) {
        return refused(event, operationId, "invalid-cursor");
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return refused(event, operationId, "invalid-cursor");
      }
      cursor = parsed;
    }

    const result = await workComposition().watchLaneRun.watchLaneRun(
      cursor === undefined ? { runId } : { runId, cursor },
    );
    switch (result.outcome) {
      case "ok":
        setResponseStatus(event, 200);
        return envelope(operationId, "OK", result);
      case "refused":
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST", result);
      case "not-found":
        setResponseStatus(event, 404);
        return envelope(operationId, "NOT_FOUND", result);
      case "cursor-expired":
        setResponseStatus(event, 410);
        return envelope(operationId, "CURSOR_EXPIRED", result);
      case "unavailable":
        setResponseStatus(event, 503);
        return envelope(operationId, "STREAM_UNAVAILABLE", result);
      case "budget-exhausted":
        setResponseStatus(event, 429);
        return envelope(operationId, "RATE_LIMITED", result);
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
