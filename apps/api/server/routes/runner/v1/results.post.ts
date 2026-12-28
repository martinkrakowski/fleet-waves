// POST /runner/v1/results: one result for a lane start granted to this runner. Only reachable through the runner guard.
import { defineEventHandler } from "h3";

import { readBoundedRawBody } from "../../../wiring/http-input";
import { RUNNER_PULL_BODY_MAX_BYTES } from "../../../wiring/runner/runner-limits";
import { answerRunner, refusal, runnerRoute } from "../../../wiring/runner/runner-route-context";
import { handleResult } from "../../../wiring/runner/runner-routes";

export default defineEventHandler(async (event) => {
  const route = runnerRoute(event, "result");
  if (route === null) {
    return refusal(event, 404);
  }
  const raw = await readBoundedRawBody(event, RUNNER_PULL_BODY_MAX_BYTES).catch(() => undefined);
  return answerRunner(event, handleResult(route.identity, raw));
});
