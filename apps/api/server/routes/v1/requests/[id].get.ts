import { defineEventHandler, setResponseStatus } from "h3";
import type { OrchestratorRequestsGetResult } from "@fleet/operator-coordination";
import { routeParam } from "../../../wiring/http-input";
import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  newOperationId,
  notFoundEnvelope,
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
  type OperatorErrorResponse,
} from "../../../wiring/operator/errors.js";
import { requestView } from "../../../wiring/operator/request-view.js";

// GET /v1/requests/:id — one stored orchestrator request as a view.

type GetFailure = Exclude<OrchestratorRequestsGetResult, { outcome: "found" }>;

function failureOf(operationId: string, result: GetFailure): OperatorErrorResponse {
  if (result.outcome === "not-found") {
    return notFoundEnvelope(operationId);
  }
  if (result.outcome === "unknown") {
    return storeUnavailableEnvelope(operationId);
  }
  if (result.code === "invalid-input") {
    return { statusCode: 400, body: { operationId, code: "BAD_REQUEST", result: null } };
  }
  return refusedEnvelope(operationId, result.reason);
}

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const requestId = routeParam(event, "id");
    const result = await getOperatorComposition().orchestratorRequests.get(requestId);
    if (result.outcome === "found") {
      return successEnvelope(operationId, {
        outcome: result.outcome,
        request: requestView(result.request),
      });
    }
    const failure = failureOf(operationId, result);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
