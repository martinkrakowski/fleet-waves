import { readObjectBody } from "../../../wiring/http-input";
import { getOperatorComposition } from "../../../wiring/operator/composition.js";
import {
  refusedEnvelope,
  storeUnavailableEnvelope,
  successEnvelope,
} from "../../../wiring/operator/errors.js";
import { requestView } from "../../../wiring/operator/request-view.js";
import { requestWriteHandler } from "../../../wiring/operator/request-write.js";
import {
  presentedToken,
  SHARED_BEARER_TOKEN_ID,
} from "../../../wiring/presented-token.js";

// POST /v1/requests — opens an orchestrator request for the presenting web
// session, or for the standard shared bearer used by the MCP client. The
// requester comes only from the presented token; the body carries the closed
// set of immutable fields. A repeated create with the same fields answers the
// stored request without writing.

const BODY_KEYS: ReadonlySet<string> = new Set(["requestId", "kind", "projectId", "target"]);
const NO_SESSION = "orchestrator request create requires a web session";
const EXTRA_FIELDS =
  "orchestrator request create accepts only requestId, kind, projectId and target";

export default requestWriteHandler(async (event, operationId) => {
  const token = presentedToken(event);
  const sessionId =
    token.sessionId ??
    (token.tokenId === SHARED_BEARER_TOKEN_ID
      ? SHARED_BEARER_TOKEN_ID
      : undefined);
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    return refusedEnvelope(operationId, NO_SESSION);
  }
  const body = await readObjectBody(event, { keepNowIso: true });
  const extraKeys = Object.keys(body).filter((key) => !BODY_KEYS.has(key));
  if (extraKeys.length > 0) {
    return refusedEnvelope(operationId, EXTRA_FIELDS);
  }
  const result = await getOperatorComposition().orchestratorRequestWrites.create(body, {
    via: "web",
    sessionId,
  });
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
