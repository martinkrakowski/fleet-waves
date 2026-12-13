// POST /runner/v1/leases: lease pull for an authenticated runner. Only reachable through the runner guard.
import { defineEventHandler } from "h3";

import { readBoundedRawBody } from "../../../wiring/http-input";
import { RUNNER_PULL_BODY_MAX_BYTES } from "../../../wiring/runner/runner-limits";
import { answerRunner, refusal, runnerRoute } from "../../../wiring/runner/runner-route-context";
import { handlePull } from "../../../wiring/runner/runner-routes";

export default defineEventHandler(async (event) => {
  const route = runnerRoute(event, "pull");
  if (route === null) {
    return refusal(event, 404);
  }
  const raw = await readBoundedRawBody(event, RUNNER_PULL_BODY_MAX_BYTES).catch(() => undefined);
  return answerRunner(event, handlePull(route.identity, raw));
});
