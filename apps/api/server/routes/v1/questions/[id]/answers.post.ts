import { defineEventHandler, setResponseStatus } from "h3";
import { getOperatorComposition } from "../../../../wiring/operator/composition.js";
import {
  errorEnvelope,
  newOperationId,
  refusedEnvelope,
  successEnvelope,
} from "../../../../wiring/operator/errors.js";
import { readObjectBody, routeParam } from "../../../../wiring/http-input";
import { presentedToken } from "../../../../wiring/presented-token.js";

export default defineEventHandler(async (event) => {
  const questionId = routeParam(event, "id");
  const operationId = newOperationId();
  try {
    const body = await readObjectBody(event);
    // No answeredVia and no sessionId in a body is ever accepted: both are
    // stripped and derived exclusively from the presented token. A
    // session-minted token with a non-empty sessionId answers via the web
    // session; the shared bearer (or a token without a usable sessionId)
    // answers via the CLI.
    delete body.answeredVia;
    delete body.sessionId;
    const token = presentedToken(event);
    const webSessionId =
      typeof token.sessionId === "string" && token.sessionId.trim().length > 0
        ? token.sessionId
        : null;
    const attribution =
      webSessionId !== null
        ? { answeredVia: "web" as const, sessionId: webSessionId }
        : { answeredVia: "cli" as const };
    const result = await getOperatorComposition().answerOwnerQuestion.execute({
      ...body,
      questionId,
      ...attribution,
    });
    if (result.outcome === "refused") {
      const failure = refusedEnvelope(operationId, result.reason);
      setResponseStatus(event, failure.statusCode);
      return failure.body;
    }
    return successEnvelope(operationId, result);
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
