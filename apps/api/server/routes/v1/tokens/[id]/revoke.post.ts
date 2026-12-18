// POST /v1/tokens/[id]/revoke: revoke one organisation token.
//
// The revocation marks the token as revoked and answers with the moment of
// the revocation. It never shows a secret: a revoked token has none to show.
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
    const result = await getTokenComposition().revokeToken(tokenId, actor);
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
      revokedAt: result.revokedAt,
    });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
