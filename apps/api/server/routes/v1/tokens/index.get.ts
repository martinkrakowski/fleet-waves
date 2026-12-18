// GET /v1/tokens: the organisation's token list.
//
// The list never carries a secret or a digest: it carries the ids, the scopes
// and the timestamps, so a reader can see which tokens exist without holding
// any of them. The route reads the store and never writes.
import { defineEventHandler, setResponseStatus } from "h3";
import {
  errorEnvelope,
  newOperationId,
  successEnvelope,
} from "../../../wiring/operator/errors.js";
import { getTokenComposition } from "../../../wiring/tokens/token-composition.js";

export default defineEventHandler(async (event) => {
  const operationId = newOperationId();
  try {
    const result = await getTokenComposition().listTokens();
    return successEnvelope(operationId, { tokens: result.tokens });
  } catch (error) {
    const failure = errorEnvelope(operationId, error);
    setResponseStatus(event, failure.statusCode);
    return failure.body;
  }
});
