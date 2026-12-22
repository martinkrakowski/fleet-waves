import {
  defineEventHandler,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from "h3";
import type { WatchLaneRunResult } from "@fleet/work-execution";
import { workComposition } from "../../../../wiring/work/composition";
import {
  envelope,
  mapWorkError,
  newOperationId,
} from "../../../../wiring/work/errors";
import { readQueryRecord, routeParam } from "../../../../wiring/http-input";
import { presentedToken } from "../../../../wiring/presented-token";
import { isServiceTokenId } from "../../../../wiring/service-caller";

const CALL_BUDGET_LIMIT = 60;
const CALL_BUDGET_WINDOW_MS = 60_000;
const MAX_TRACKED_CALLERS = 256;
const WATCH_DEADLINE_MS = 5_000;
const CURSOR_PATTERN = /^(?:0|[1-9]\d{0,15})$/;

interface CallerBudget {
  windowStartMs: number;
  count: number;
}

/** A fixed-window caller budget; expired windows are evicted before capacity is checked. */
const callerBudgets = new Map<string, CallerBudget>();

/**
 * Whether `entries`, whose keys start with a token id, has a place for one more. Callers that a service
 * names share half of the places, so that they never use up those of the local ones.
 */
function hasRoom(entries: ReadonlyMap<string, unknown>, key: string, places: number): boolean {
  if (entries.size >= places) {
    return false;
  }
  return !isServiceTokenId(key) || [...entries.keys()].filter(isServiceTokenId).length < places / 2;
}

function chargeCaller(tokenId: string): boolean {
  const now = Date.now();
  for (const [id, entry] of callerBudgets) {
    if (now - entry.windowStartMs >= CALL_BUDGET_WINDOW_MS) {
      callerBudgets.delete(id);
    }
  }

  const current = callerBudgets.get(tokenId);
  if (current !== undefined) {
    if (current.count >= CALL_BUDGET_LIMIT) {
      return false;
    }
    current.count += 1;
    return true;
  }

  if (!hasRoom(callerBudgets, tokenId, MAX_TRACKED_CALLERS)) {
    return false;
  }
  callerBudgets.set(tokenId, { windowStartMs: now, count: 1 });
  return true;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== "string") {
      return false;
    }
  }
  return true;
}

function isUsableWatchResult(result: WatchLaneRunResult): boolean {
  if (typeof result !== "object" || result === null) {
    return false;
  }
  switch (result.outcome) {
    case "ok":
      return (
        result.exitCode === 0 &&
        isStringArray(result.lines) &&
        isNonNegativeSafeInteger(result.nextCursor) &&
        typeof result.eof === "boolean" &&
        isNonNegativeSafeInteger(result.redactedCount)
      );
    case "refused":
      return (
        result.exitCode === 1 &&
        (result.reasonCode === "invalid-request" ||
          result.reasonCode === "invalid-run-id" ||
          result.reasonCode === "invalid-cursor" ||
          result.reasonCode === "invalid-detector")
      );
    case "not-found":
      return result.exitCode === 1;
    case "cursor-expired":
      return (
        result.exitCode === 1 && isNonNegativeSafeInteger(result.earliestCursor)
      );
    case "unavailable":
      return (
        result.exitCode === 1 &&
        (result.reason === "unreadable" ||
          result.reason === "transport-error" ||
          result.reason === "timeout")
      );
    case "budget-exhausted":
      return result.exitCode === 1;
  }
}

/** Project a validated result onto only the known keys for its outcome,
 *  so that extra enumerable fields never reach the API response. */
function toKnownWatchResult(result: WatchLaneRunResult): WatchLaneRunResult {
  switch (result.outcome) {
    case "ok":
      return {
        outcome: "ok",
        exitCode: result.exitCode,
        lines: result.lines,
        nextCursor: result.nextCursor,
        eof: result.eof,
        redactedCount: result.redactedCount,
      };
    case "refused":
      return {
        outcome: "refused",
        exitCode: result.exitCode,
        reasonCode: result.reasonCode,
      };
    case "not-found":
      return { outcome: "not-found", exitCode: result.exitCode };
    case "cursor-expired":
      return {
        outcome: "cursor-expired",
        exitCode: result.exitCode,
        earliestCursor: result.earliestCursor,
      };
    case "unavailable":
      return {
        outcome: "unavailable",
        exitCode: result.exitCode,
        reason: result.reason,
      };
    case "budget-exhausted":
      return { outcome: "budget-exhausted", exitCode: result.exitCode };
  }
}

const TRANSPORT_UNAVAILABLE = {
  outcome: "unavailable",
  exitCode: 1,
  reason: "transport-error",
} as const;

/** The deadline passed before the read answered: a different cause than a transport error. */
const TIMEOUT_UNAVAILABLE = {
  outcome: "unavailable",
  exitCode: 1,
  reason: "timeout",
} as const;

/** A read still in flight counts as abandoned after this long, so a new read may start. */
const READ_ABANDONED_AFTER_MS = 6 * WATCH_DEADLINE_MS;
/** The most marks kept in all: a full map refuses a new read, it never evicts a live mark. */
const MAX_READ_MARKS_TOTAL = 256;

interface ReadMark {
  readonly startedMs: number;
}

/**
 * The reads still in flight, one mark per caller and run. A read the deadline
 * abandoned keeps its mark until the port settles it, so a caller cannot stack
 * further reads of the same run behind one that has not answered. A mark older
 * than `READ_ABANDONED_AFTER_MS` is removed whenever the map is touched, so a
 * port that never settles cannot hold a key or the map for ever; the map holds
 * at most `MAX_READ_MARKS_TOTAL` marks. Each read releases only its own mark
 * (the mark object is its token), so the late settle of a removed mark frees
 * nothing of a newer read.
 */
const readMarks = new Map<string, ReadMark>();

function startRead(key: string, nowMs: number): ReadMark | null {
  for (const [markKey, mark] of readMarks) {
    if (nowMs - mark.startedMs >= READ_ABANDONED_AFTER_MS) {
      readMarks.delete(markKey);
    }
  }
  if (readMarks.has(key) || !hasRoom(readMarks, key, MAX_READ_MARKS_TOTAL)) {
    return null;
  }
  const mark: ReadMark = { startedMs: nowMs };
  readMarks.set(key, mark);
  return mark;
}

function endRead(key: string, mark: ReadMark): void {
  if (readMarks.get(key) === mark) {
    readMarks.delete(key);
  }
}

// GET /v1/runs/:id/watch - one bounded, redacted read of a lane run's output.
// The route owns only HTTP validation, caller budget and the response deadline;
// stream access and sanitization stay in the work use case.
export default defineEventHandler(async (event) => {
  setResponseHeader(event, "cache-control", "no-store");
  const operationId = newOperationId();

  try {
    let runId: string;
    try {
      runId = routeParam(event, "id");
    } catch {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST", {
        outcome: "refused",
        exitCode: 1,
        reasonCode: "invalid-run-id",
      });
    }

    const rawQuery = getQuery(event);
    if (Object.keys(rawQuery).some((key) => key !== "cursor")) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST", {
        outcome: "refused",
        exitCode: 1,
        reasonCode: "invalid-request",
      });
    }

    const query = readQueryRecord(event);
    let cursor: number | undefined;
    if (query.cursor !== undefined) {
      const rawCursor = query.cursor;
      const parsedCursor =
        typeof rawCursor === "string" && CURSOR_PATTERN.test(rawCursor)
          ? Number(rawCursor)
          : Number.NaN;
      if (!isNonNegativeSafeInteger(parsedCursor)) {
        setResponseStatus(event, 400);
        return envelope(operationId, "INVALID_REQUEST", {
          outcome: "refused",
          exitCode: 1,
          reasonCode: "invalid-cursor",
        });
      }
      cursor = parsedCursor;
    }

    const tokenId = presentedToken(event).tokenId;
    if (!chargeCaller(tokenId)) {
      setResponseStatus(event, 429);
      return envelope(operationId, "RATE_LIMITED", {
        outcome: "budget-exhausted",
        exitCode: 1,
      });
    }

    const readKey = `${tokenId}\u0000${runId}`;
    const readMark = startRead(readKey, Date.now());
    if (readMark === null) {
      setResponseStatus(event, 429);
      return envelope(operationId, "RATE_LIMITED", {
        outcome: "budget-exhausted",
        exitCode: 1,
      });
    }

    const request = cursor === undefined ? { runId } : { runId, cursor };
    const portCall = Promise.resolve()
      .then(() => workComposition().watchLaneRun.watchLaneRun(request))
      .then(
        (result) => ({ kind: "result" as const, result }),
        (error: unknown) => ({ kind: "error" as const, error }),
      )
      .finally(() => {
        endRead(readKey, readMark);
      });

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<{ kind: "timeout" }>((resolve) => {
        deadlineTimer = setTimeout(
          () => resolve({ kind: "timeout" }),
          WATCH_DEADLINE_MS,
        );
      });
      const raced = await Promise.race([portCall, deadline]);

      if (raced.kind === "timeout") {
        setResponseStatus(event, 503);
        return envelope(operationId, "UNAVAILABLE", TIMEOUT_UNAVAILABLE);
      }
      if (raced.kind === "error") {
        const mapping = mapWorkError(raced.error);
        if (mapping) {
          setResponseStatus(event, mapping.status);
          return envelope(operationId, mapping.code);
        }
        setResponseStatus(event, 503);
        return envelope(operationId, "UNAVAILABLE", TRANSPORT_UNAVAILABLE);
      }
      if (!isUsableWatchResult(raced.result)) {
        setResponseStatus(event, 503);
        return envelope(operationId, "UNAVAILABLE", TRANSPORT_UNAVAILABLE);
      }

      const known = toKnownWatchResult(raced.result);
      switch (known.outcome) {
        case "ok":
          setResponseStatus(event, 200);
          return envelope(operationId, "OK", known);
        case "refused":
          setResponseStatus(event, 400);
          return envelope(operationId, "INVALID_REQUEST", known);
        case "not-found":
          setResponseStatus(event, 404);
          return envelope(operationId, "NOT_FOUND", known);
        case "cursor-expired":
          setResponseStatus(event, 410);
          return envelope(operationId, "CURSOR_EXPIRED", known);
        case "unavailable":
          setResponseStatus(event, 503);
          return envelope(operationId, "UNAVAILABLE", known);
        case "budget-exhausted":
          setResponseStatus(event, 429);
          return envelope(operationId, "RATE_LIMITED", known);
      }
    } finally {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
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
