// POST /v1/runner-jobs/:jobId/cancel (runner client token, operate scope): queue a cancel frame for the job.
import { defineEventHandler } from "h3";
import { holdsScope, presentedToken } from "../../../../wiring/presented-token.js";
import { applyRunnerJobAnswer, readRunnerJobId, refuseRunnerJob } from "../../../../wiring/runner/runner-job-route.js";
import { requestRunnerClient } from "../../../../wiring/runner/runner-client-tokens.js";
import { handleCancelRunnerJob } from "../../../../wiring/runner/runner-jobs.js";
import { isFleetApiRuntimeConfigured } from "../../../../wiring/runtime";
import { envelope, newOperationId } from "../../../../wiring/work/errors";

export default defineEventHandler((event) => {
  if (!isFleetApiRuntimeConfigured()) {
    return refuseRunnerJob(event, 501);
  }
  const token = presentedToken(event);
  if (requestRunnerClient(event) === null || !holdsScope(token, "operate")) {
    return refuseRunnerJob(event, 403);
  }
  const jobId = readRunnerJobId(event);
  if (jobId === null) {
    return refuseRunnerJob(event, 400);
  }
  const done = applyRunnerJobAnswer(event, handleCancelRunnerJob(jobId));
  return done.ok ? envelope(newOperationId(), "OK", done.result) : done.refusal;
});
