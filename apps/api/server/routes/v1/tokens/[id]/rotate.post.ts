// POST /v1/tokens/[id]/rotate: replace one token's secret.
//
// The rotation revokes the token it replaces and mints a successor with the
// same scopes and the same expiry: the secret changes, the authority behind
// it does not. The successor's secret is shown once, in this answer.
import { defineEventHandler, setResponseStatus } from "h3";
import { routeParam } from "../../../../wiring/http-input";
import {
  errorEnvelope,
  newOperationId,
  notFoundEnvelope,
  refusedEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { presentedToken } from "../../../../wiring/presented-token.js";
import { getTokenComposition } from "../../../../wiring/tokens/token-composition.js";

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const tokenId = routeParam(event, "id");
    const token = presentedToken(event);
    const actor = token.actor ?? token.tokenId;
    const result = await getTokenComposition().rotateToken(tokenId, actor);
    if (result.outcome === "not-found") {
      const failure = notFoundEnvelope(operationId);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    if (result.outcome === "refused") {
      const failure = refusedEnvelope(operationId, result.reason);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    return successEnvelope(operationId, {
      id: result.id,
      secret: result.secret,
      expiresAt: result.expiresAt,
    });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
