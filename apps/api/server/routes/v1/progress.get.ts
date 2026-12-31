import type { H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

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
    const result = await workComposition().readFeatureProgress.readFeatureProgress(request);
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
