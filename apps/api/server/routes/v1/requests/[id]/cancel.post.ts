import { readObjectBody, routeParam } from "../../../../wiring/http-input";
import { getOperatorComposition } from "../../../../wiring/operator/composition.js";
import {
  notFoundEnvelope,
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { requestView } from "../../../../wiring/operator/request-view.js";
import { requestWriteHandler } from "../../../../wiring/operator/request-write.js";

// POST /v1/requests/:id/cancel — cancels one orchestrator request under its
// expected revision. The route id and the closed body go to the use case; any
// token with the message scope may cancel, and the answered record is a view.

const BODY_KEYS: ReadonlySet<string> = new Set(["expectedRevision"]);
const EXTRA_FIELDS = "orchestrator request cancel accepts only expectedRevision";

export default requestWriteHandler(async (event, operationId) => {
  const requestId = routeParam(event, "id");
  const body = await readObjectBody(event, { keepNowIso: true });
  const extraKeys = Object.keys(body).filter((key) => !BODY_KEYS.has(key));
  if (extraKeys.length > 0) {
    return refusedEnvelope(operationId, EXTRA_FIELDS);
  }
  const result = await getOperatorComposition().orchestratorRequestWrites.cancel(requestId, body);
  if (result.outcome === "not-found") {
    return notFoundEnvelope(operationId);
  }
  if (result.outcome === "refused") {
    return refusedEnvelope(operationId, result.reason);
  }
  if (result.outcome === "unknown") {
    return storeUnavailableEnvelope(operationId);
  }
  return successEnvelope(operationId, {
    outcome: result.outcome,
    request: requestView(result.request),
  });
});
