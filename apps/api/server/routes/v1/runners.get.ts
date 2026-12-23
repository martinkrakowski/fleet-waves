// GET /v1/runners: the age of each runner whose authenticated pull was seen recently and whose
// credential is still listed when the answer is made. The route
// takes no query: any query key is refused with a fixed body that never echoes the key or value.
// Only runner identifiers and ages are returned.
import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from "h3";
import { isFleetApiRuntimeConfigured } from "../../wiring/runtime";
import { getRunnerCredentialPort } from "../../wiring/runner/runner-credentials.js";
import { getRunnerLivenessStore } from "../../wiring/runner/runner-liveness.js";
import { envelope, newOperationId } from "../../wiring/work/errors";

export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");
  const operationId = newOperationId();
  // Security skips authentication while the runtime is unconfigured, so this
  // route must not answer with runner identifiers then: it reports the
  // unconfigured runtime like every other /v1 route instead.
  if (!isFleetApiRuntimeConfigured()) {
    setResponseStatus(event, 501);
    return envelope(operationId, "NOT_IMPLEMENTED", null);
  }
  if (Object.keys(getQuery(event)).length > 0) {
    setResponseStatus(event, 400);
    return { error: "Bad Request" };
  }
  const enrolled = getRunnerCredentialPort()?.runnerIds?.();
  const runners = getRunnerLivenessStore().list().filter(({ runnerId }) => enrolled?.has(runnerId) === true);
  return envelope(operationId, "OK", runners);
});
