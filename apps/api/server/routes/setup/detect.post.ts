// POST /setup/detect: platform and tool detection through the node doctor
// executor (POST because it spawns processes). The request names which
// enabled tools to detect; the engine observes everything else itself.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import {
  boundSetupDetection,
  createNodeDoctorExecutor,
  detectInitEnvironment,
} from "@fleet/onboarding";

import { readObjectBody } from "../../wiring/http-input";
import { MAX_SETUP_BODY_BYTES } from "../../wiring/setup-mode";

function badRequest(event: H3Event, message: string): Record<string, unknown> {
  setResponseStatus(event, 400);
  setResponseHeader(event, "content-type", "application/json");
  return { error: message };
}

export default defineEventHandler(async (event: H3Event) => {
  const body = await readObjectBody(event, { maxBytes: MAX_SETUP_BODY_BYTES });
  let enabledTools: readonly string[] = [];
  if (body.enabledTools !== undefined) {
    if (
      !Array.isArray(body.enabledTools) ||
      body.enabledTools.some((tool) => typeof tool !== "string")
    ) {
      return badRequest(event, "enabledTools must be an array of strings");
    }
    enabledTools = body.enabledTools as readonly string[];
  }
  return boundSetupDetection(await detectInitEnvironment(createNodeDoctorExecutor(), enabledTools));
});
