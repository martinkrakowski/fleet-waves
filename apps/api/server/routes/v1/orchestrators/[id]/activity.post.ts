// POST /v1/orchestrators/:id/activity: record one bounded tool-call summary for
// an active session registered by the presenting token; nothing is persisted.
import { createError, setResponseStatus } from "h3";

import { readObjectBody, routeParam } from "../../../../wiring/http-input.js";
import { parseActivitySummary, record } from "../../../../wiring/operator/activity-ring.js";
import { getOperatorComposition } from "../../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  forbiddenEnvelope,
  newOperationId,
  notFoundEnvelope,
  refusedEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { holdsScope, presentedToken } from "../../../../wiring/presented-token.js";

const SCOPE_REASON = "the presenting token lacks the orchestrate scope";
const NOT_OWNER_REASON = "this session was registered by another token";
const RETIRED_REASON = "this session is retired";
const MAX_ACTIVITY_BODY_BYTES = 4096;

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const orchestratorId = routeParam(event, "id");
    const token = presentedToken(event);
    if (!holdsScope(token, "orchestrate")) {
      const failure = forbiddenEnvelope(operationId, SCOPE_REASON);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    const { sessions } = await getOperatorComposition().listOrchestratorSessions.listOrchestratorSessions({});
    const found = sessions.find((entry) => entry.session.orchestratorId === orchestratorId);
    if (found === undefined) {
      const failure = notFoundEnvelope(operationId);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    if (found.session.status !== "active") {
      const failure = refusedEnvelope(operationId, RETIRED_REASON);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    if (found.session.registeredByTokenId !== token.tokenId) {
      const failure = forbiddenEnvelope(operationId, NOT_OWNER_REASON);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    const body = await readObjectBody(event, { keepNowIso: true, maxBytes: MAX_ACTIVITY_BODY_BYTES });
    const parsed = parseActivitySummary(body);
    if (!parsed.ok) {
      throw createError({ statusCode: 400, statusMessage: parsed.reason });
    }
    record(orchestratorId, parsed.summary);
    return successEnvelope(operationId, { outcome: "recorded" });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
