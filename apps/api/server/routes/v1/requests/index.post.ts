import { defineEventHandler, setResponseStatus, type H3Event } from "h3";
import { readObjectBody } from "../../../wiring/http-input";
import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  newOperationId,
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
} from "../../../wiring/operator/errors.js";
import { requestView } from "../../../wiring/operator/request-view.js";
import { presentedToken } from "../../../wiring/presented-token.js";
import { isFleetApiRuntimeConfigured } from "../../../wiring/runtime.js";

// POST /v1/requests — opens an orchestrator request for the presenting web
// session. The requester comes only from the presented token; the body carries
// the closed set of immutable fields. A repeated create with the same fields
// answers the stored request without writing.

const BODY_KEYS: ReadonlySet<string> = new Set(["requestId", "kind", "projectId", "target"]);
const NO_SESSION = "orchestrator request create requires a web session";
const EXTRA_FIELDS =
  "orchestrator request create accepts only requestId, kind, projectId and target";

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
    const token = presentedToken(event);
    const sessionId = token.sessionId;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      return respond(event, refusedEnvelope(operationId, NO_SESSION));
    }
    const body = await readObjectBody(event, { keepNowIso: true });
    const extraKeys = Object.keys(body).filter((key) => !BODY_KEYS.has(key));
    if (extraKeys.length > 0) {
      return respond(event, refusedEnvelope(operationId, EXTRA_FIELDS));
    }
    const result = await getOperatorComposition().orchestratorRequestWrites.create(body, {
      via: "web",
      sessionId,
    });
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
