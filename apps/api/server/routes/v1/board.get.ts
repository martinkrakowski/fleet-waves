import type { H3Event } from "h3";
import { workComposition } from "../../wiring/work/composition";
import { errorEnvelope, newOperationId, successEnvelope } from "../../wiring/operator/errors";
import { readQueryRecord } from "../../wiring/http-input";

/**
 * GET /v1/board: the read-only work board. The use case checks the whole
 * request, so every other query key reaches it and is refused there. The time
 * is always the server's.
 */
export default defineEventHandler(async (event: H3Event) => {
  const operationId = newOperationId();
  try {
    const query = readQueryRecord(event);
    const result = await workComposition().readWorkBoard.readWorkBoard({
      ...query,
      nowIso: new Date().toISOString(),
    });
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
