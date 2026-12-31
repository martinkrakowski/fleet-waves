import type { H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

/** `projectIds` is one query value or a repeated one; without it the answer holds no project. */
function projectIdsOf(value: unknown): unknown {
  if (value === undefined) {
    return [];
  }
  return typeof value === "string" ? [value] : value;
}

/**
 * GET /v1/progress: the read-only feature progress of the named projects. The use case checks the whole
 * request, so every other query key reaches it and is refused there. The time is always the server's.
 */
export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    const result = await workComposition().readFeatureProgress.execute({
      ...query,
      nowIso: new Date().toISOString(),
      projectIds: projectIdsOf(query.projectIds),
    });
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
