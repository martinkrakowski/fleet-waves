import { defineEventHandler } from "h3";
import { readObjectBody } from "../../wiring/http-input";
import { presentedToken } from "../../wiring/presented-token";
import {
  KillallStoreError,
  workComposition,
} from "../../wiring/work/composition";
import { envelope } from "../../wiring/work/errors";
import {
  busyResponse,
  failureResponse,
  refusedResponse,
  resolveOperationId,
} from "../../wiring/work/run-control-response";

/** The halt request is parameterless apart from transport metadata. */
function isKillallRequestBody(body: Record<string, unknown>): boolean {
  const onlyOperationId = Object.keys(body).every((key) => key === "operationId");
  if (!onlyOperationId) {
    return false;
  }
  return body.operationId === undefined || typeof body.operationId === "string";
}

export default defineEventHandler(async (event) => {
  // keepNowIso leaves nowIso visible so this closed request refuses it as an
  // unknown key instead of silently dropping a caller-supplied timestamp.
  const body = await readObjectBody(event, { keepNowIso: true });
  const operationId = resolveOperationId(body, event);
  if (!isKillallRequestBody(body)) {
    return refusedResponse(event, operationId, { reason: "invalid-request" });
  }
  try {
    const composition = workComposition();
    // The verified caller names the audit event; unusable ones fall back to web-api.
    const caller = presentedToken(event).actor;
    const ran = await composition.killallLimiter.run("killall", () =>
      composition.killall.halt(caller),
    );
    if (!ran.ok) {
      return busyResponse(event, operationId, ran.reason);
    }
    return envelope(operationId, "OK", ran.value);
  } catch (error: unknown) {
    const storeReason =
      error instanceof KillallStoreError ? error.reason : "killall-unavailable";
    return failureResponse(event, operationId, error, storeReason);
  }
});
