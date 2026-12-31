import type { H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

/** Keys the query parser drops before the use case can refuse them. */
const RESERVED_KEYS = ["__proto__", "constructor", "prototype"] as const;

function hasReservedKey(event: H3Event): boolean {
  const start = event.path.indexOf("?");
  if (start === -1) {
    return false;
  }
  const keys = new URLSearchParams(event.path.slice(start + 1));
  return RESERVED_KEYS.some((key) => keys.has(key));
}

/** `projectIds` is one query value or a repeated one; absent means every project. */
function projectIdsOf(query: Record<string, unknown>): readonly string[] {
  const value = query.projectIds;
  if (value === undefined) {
    return [];
  }
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value as readonly string[];
  }
  return value as unknown as readonly string[];
}

export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    const request = {
      ...query,
      nowIso: new Date().toISOString(),
      projectIds: projectIdsOf(query),
    };
    if (hasReservedKey(event)) {
      // Restore an own reserved key the parser dropped so the use case refuses it.
      Object.defineProperty(request, "constructor", {
        value: "invalid",
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    const result = await workComposition().readFeatureProgress.readFeatureProgress(request);
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
