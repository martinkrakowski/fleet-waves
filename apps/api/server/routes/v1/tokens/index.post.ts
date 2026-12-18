// POST /v1/tokens: create one organisation token.
//
// The scopes and the expiry come from the body, the actor from the presented
// token: a client never decides who acts. The secret is shown once, in this
// answer, and only its digest is stored.
import { defineEventHandler, setResponseStatus } from "h3";
import { readObjectBody } from "../../../wiring/http-input";
import {
  errorEnvelope,
  newOperationId,
  refusedEnvelope,
  successEnvelope,
} from "../../../wiring/operator/errors.js";
import { presentedToken } from "../../../wiring/presented-token.js";
import { getTokenComposition } from "../../../wiring/tokens/token-composition.js";

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const body = await readObjectBody(event);
    const token = presentedToken(event);
    const actor = token.actor ?? token.tokenId;
    const result = await getTokenComposition().createToken(body, actor);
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
