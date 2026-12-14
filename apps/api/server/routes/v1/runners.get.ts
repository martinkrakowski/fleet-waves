// GET /v1/runners: the age of each runner whose authenticated pull was seen recently. The route
// takes no query: any query key is refused with a fixed body that never echoes the key or value.
// Only runner identifiers and ages are returned.
import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from "h3";
import { getRunnerLivenessStore } from "../../wiring/runner/runner-liveness.js";
import { envelope, newOperationId } from "../../wiring/work/errors";

export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");
  if (Object.keys(getQuery(event)).length > 0) {
    setResponseStatus(event, 400);
    return { error: "Bad Request" };
  }
  return envelope(newOperationId(), "OK", getRunnerLivenessStore().list());
});
