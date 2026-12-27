import { defineEventHandler, setResponseStatus, type H3Event } from "h3";
import { readObjectBody, routeParam } from "../../../../wiring/http-input";
import { getOperatorComposition } from "../../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  newOperationId,
  notFoundEnvelope,
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { requestView } from "../../../../wiring/operator/request-view.js";
import { isFleetApiRuntimeConfigured } from "../../../../wiring/runtime.js";

// POST /v1/requests/:id/cancel — cancels one orchestrator request under its
// expected revision. The route id and the closed body go to the use case; any
// token with the message scope may cancel, and the answered record is a view.

const BODY_KEYS: ReadonlySet<string> = new Set(["expectedRevision"]);
const EXTRA_FIELDS = "orchestrator request cancel accepts only expectedRevision";

function respond<T extends { readonly statusCode: number; readonly body: unknown }>(
  event: H3Event,
  failure: T,
): T["body"] {
  setResponseStatus(event, failure.statusCode);
  return failure.body;
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    if (!isFleetApiRuntimeConfigured()) {
      return respond(event, {
        statusCode: 501,
        body: { operationId, code: "NOT_IMPLEMENTED", result: null },
      });
    }
    const requestId = routeParam(event, "id");
    const body = await readObjectBody(event, { keepNowIso: true });
    const extraKeys = Object.keys(body).filter((key) => !BODY_KEYS.has(key));
    if (extraKeys.length > 0) {
      return respond(event, refusedEnvelope(operationId, EXTRA_FIELDS));
    }
    const result = await getOperatorComposition().orchestratorRequestWrites.cancel(requestId, body);
    if (result.outcome === "not-found") {
      return respond(event, notFoundEnvelope(operationId));
    }
    if (result.outcome === "refused") {
      return respond(event, refusedEnvelope(operationId, result.reason));
    }
    if (result.outcome === "unknown") {
      return respond(event, storeUnavailableEnvelope(operationId));
    }
    return successEnvelope(operationId, {
      outcome: result.outcome,
      request: requestView(result.request),
    });
  } catch (error) {
    return respond(event, errorEnvelope(operationId, error));
  }
});
