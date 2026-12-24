// GET /v1/settings — the read-only settings summary of the installation the
// start-up loaded. A query or a body changes nothing. The operator token gets
// the whole summary; every other caller gets it without ssh aliases and paths.
import { defineEventHandler, setResponseStatus } from "h3";
import { buildSettingsSummary, withoutSettingsLocations } from "@fleet/onboarding";
import { presentedToken, SHARED_BEARER_TOKEN_ID } from "../../wiring/presented-token.js";
import { getSettingsLoadResult } from "../../wiring/settings/composition";
import { envelope, newOperationId } from "../../wiring/work/errors";

export default defineEventHandler((event) => {
  const operationId = newOperationId();
  const loadResult = getSettingsLoadResult();
  if (loadResult === null) {
    setResponseStatus(event, 501);
    return envelope(operationId, "NOT_IMPLEMENTED", null);
  }
  const summary = buildSettingsSummary(loadResult);
  const operator = presentedToken(event).tokenId === SHARED_BEARER_TOKEN_ID;
  return envelope(operationId, "OK", operator ? summary : withoutSettingsLocations(summary));
});
