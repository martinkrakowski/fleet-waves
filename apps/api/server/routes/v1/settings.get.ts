// GET /v1/settings — the read-only settings summary of the installation the
// start-up loaded. The request is not read: a query or a body changes nothing.
import { defineEventHandler, setResponseStatus } from "h3";
import { buildSettingsSummary } from "@fleet/onboarding";
import { getSettingsLoadResult } from "../../wiring/settings/composition";
import { envelope, newOperationId } from "../../wiring/work/errors";

export default defineEventHandler((event) => {
  const operationId = newOperationId();
  const loadResult = getSettingsLoadResult();
  if (loadResult === null) {
    setResponseStatus(event, 501);
    return envelope(operationId, "NOT_IMPLEMENTED", null);
  }
  return envelope(operationId, "OK", buildSettingsSummary(loadResult));
});
