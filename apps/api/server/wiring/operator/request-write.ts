// One handler shape for the orchestrator request writes (POST /v1/requests,
// POST /v1/requests/:id/cancel): an unconfigured runtime answers 501 before
// anything of the request is read, a failure sets its own status, and anything
// thrown goes through the operator error envelope.
import { defineEventHandler, setResponseStatus, type H3Event } from "h3";

import { isFleetApiRuntimeConfigured } from "../runtime.js";
import {
  errorEnvelope,
  newOperationId,
  type OperatorEnvelope,
  type OperatorErrorResponse,
} from "./errors.js";

function respond(event: H3Event, failure: OperatorErrorResponse): OperatorEnvelope {
  setResponseStatus(event, failure.statusCode);
  return failure.body;
}

/** `run` answers either a failure with its status or the success envelope. */
export function requestWriteHandler(
  run: (event: H3Event, operationId: string) => Promise<OperatorErrorResponse | OperatorEnvelope>,
) {
  return defineEventHandler(async (event) => {
    const operationId = newOperationId();
    try {
      if (!isFleetApiRuntimeConfigured()) {
        return respond(event, {
          statusCode: 501,
          body: { operationId, code: "NOT_IMPLEMENTED", result: null },
        });
      }
      const answer = await run(event, operationId);
      return "statusCode" in answer ? respond(event, answer) : answer;
    } catch (error) {
      return respond(event, errorEnvelope(operationId, error));
    }
  });
}
