// POST /v1/runner-jobs (runner client token, operate scope): queue one lane dispatch for the runner the owner-placed registry names.
import { defineEventHandler } from "h3";
import { holdsScope, presentedToken } from "../../../wiring/presented-token.js";
import { applyRunnerJobAnswer, readRunnerJobBody, refuseRunnerJob } from "../../../wiring/runner/runner-job-route.js";
import { requestRunnerClient } from "../../../wiring/runner/runner-client-tokens.js";
import { handleSubmitAttemptJob } from "../../../wiring/runner/runner-job-binding.js";
import { isFleetApiRuntimeConfigured } from "../../../wiring/runtime";
import { envelope, newOperationId } from "../../../wiring/work/errors";

export default defineEventHandler(async (event) => {
  if (!isFleetApiRuntimeConfigured()) {
    return refuseRunnerJob(event, 501);
  }
  const token = presentedToken(event);
  if (requestRunnerClient(event) === null || !holdsScope(token, "operate")) {
    return refuseRunnerJob(event, 403);
  }
  const read = await readRunnerJobBody(event);
  if (!("body" in read)) {
    return refuseRunnerJob(event, read.status);
  }
  const done = applyRunnerJobAnswer(event, await handleSubmitAttemptJob(read.body));
  return done.ok ? envelope(newOperationId(), "OK", done.result) : done.refusal;
});
