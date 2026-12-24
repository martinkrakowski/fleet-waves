// POST /setup/recommend: the seat recommender over detected tools and models.
// Every field type is refused before the engine runs; the engine's own
// refusals come back as the recommender's `no-valid-catalogue` outcome.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { boundSetupRecommendation } from "@fleet/onboarding";
import { recommendSeats } from "@fleet/tooling";
import type { AllowedRouteRule, DetectedTool, ModelInfoList, RecommendPolicy } from "@fleet/tooling";

import { isPlainObject, readObjectBody } from "../../wiring/http-input";
import { MAX_SETUP_BODY_BYTES } from "../../wiring/setup-mode";

function badRequest(event: H3Event, message: string): Record<string, unknown> {
  setResponseStatus(event, 400);
  setResponseHeader(event, "content-type", "application/json");
  return { error: message };
}

export default defineEventHandler(async (event: H3Event) => {
  const body = await readObjectBody(event, { maxBytes: MAX_SETUP_BODY_BYTES });
  if (!Array.isArray(body.tools)) {
    return badRequest(event, "tools must be an array");
  }
  if (!isPlainObject(body.models)) {
    return badRequest(event, "models must be a JSON object");
  }
  if (body.policy !== undefined && !isPlainObject(body.policy)) {
    return badRequest(event, "policy must be a JSON object");
  }
  if (body.allowedRoutes !== undefined && !Array.isArray(body.allowedRoutes)) {
    return badRequest(event, "allowedRoutes must be an array");
  }
  if (
    body.agyMode !== undefined &&
    body.agyMode !== "edit-only" &&
    body.agyMode !== "full"
  ) {
    return badRequest(event, 'agyMode must be "edit-only" or "full"');
  }
  const recommended = recommendSeats({
    tools: body.tools as readonly DetectedTool[],
    models: body.models as Readonly<Partial<Record<string, ModelInfoList>>>,
    policy: (body.policy ?? {}) as RecommendPolicy,
    allowedRoutes: body.allowedRoutes as readonly AllowedRouteRule[] | undefined,
    // The caller names the agy lane mode it intends; `full` means every agy
    // lane-runner host declares it, which is what the recommender ranks for.
    allAgyHostsFull: body.agyMode === "full",
  });
  return boundSetupRecommendation(recommended);
});
