import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import { errorEnvelope, newOperationId, refusedEnvelope, successEnvelope } from "../../../wiring/operator/errors.js";
import { readQueryRecord } from "../../../wiring/http-input";

/** `limit` arrives as text. Only short digit text becomes a number; the use case refuses anything else. */
function withPageSize(query: Record<string, unknown>): Record<string, unknown> {
  const { limit } = query;
  if (typeof limit === "string" && /^\d{1,3}$/.test(limit)) {
    return { ...query, limit: Number(limit) };
  }
  return query;
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const result = await getOperatorComposition().listOwnerQuestions.execute(
      withPageSize(readQueryRecord(event)),
    );
    if (result.page?.outcome === "refused") {
      const refusal = refusedEnvelope(operationId, result.page.reason);
      setResponseStatus(event, refusal.statusCode);
      return refusal.body;
    }
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
