// POST /runner/v1/jobs/<jobId>/frames: ndjson frames from a runner holding that job's token.
// Only reachable through the runner guard, which has already verified the token for this job.
import { defineEventHandler, getRequestHeader } from "h3";

import { readBoundedRawBody } from "../../../../../wiring/http-input";
import { jobIdOfRunnerPath, readBearerToken } from "../../../../../wiring/runner/runner-credentials";
import { RUNNER_JOB_BODY_MAX_BYTES } from "../../../../../wiring/runner/runner-limits";
import { answerRunner, refusal, runnerRoute } from "../../../../../wiring/runner/runner-route-context";
import { handleFrames } from "../../../../../wiring/runner/runner-routes";

export default defineEventHandler(async (event) => {
  const jobId = runnerRoute(event, "job") === null ? null : jobIdOfRunnerPath(event.path);
  // The guard accepts any well-formed job subpath; this route serves exactly `.../frames`.
  if (jobId === null || !/\/frames(\?.*)?$/.test(event.path)) {
    return refusal(event, 404);
  }
  const raw = await readBoundedRawBody(event, RUNNER_JOB_BODY_MAX_BYTES).catch(() => undefined);
  return answerRunner(event, handleFrames(jobId, readBearerToken(getRequestHeader(event, "authorization")), raw));
});
